// Narrow Top-N late materialization (`card_meta` + `boxel_index_values`).
//
// When a standard Postgres `_search` query's filter rewrites cleanly to
// `card_meta` or lowers into a `boxel_index_values` Index-Only CTE, and its
// `ORDER BY` is either:
//   (A) default (`url ASC`) or a native `card_meta` column (`lastModified`,
//       `createdAt`, `resourceCreatedAt`, `cardTitle`, `_title`), OR
//   (B) a single scalar field present in `boxel_index_values` (`rating`,
//       `price`, `hnScore`, `productType`, etc.),
// we pick the winning `page.size` `(url, realm_url, type)` rows AND compute the
// exact `COUNT(*) OVER ()` total inside `card_meta` (+ `boxel_index_values`),
// then PK-join `boxel_index` and `prerendered_html` ONLY for the winning page
// rows. This avoids `boxel_index` heap/TOAST scans and `prerendered_html`
// joins across non-winning rows, and eliminates the separate count round-trip.

import type { DBAdapter, PgPrimitive } from '../index.ts';
import type { Filter, Sort } from '../query.ts';
import {
  isCardMetaRoutingDisabled,
  tryRewriteSqlToCardMetaWithValues,
} from './narrow-meta-rewrite.ts';
import {
  BIV_CARDS_JOIN_SQL,
  lookupBivSortPath,
  rewriteTypesToConcretePrimaryTypes,
} from './biv-catalog.ts';
import {
  extractBivFilterPredicates,
  tryBuildBivMatchedCte,
} from './biv-filter-plan.ts';
import { recordQueryPlanObservation } from './query-plan-guard.ts';

const CARD_META_NATIVE_SORT_COLUMNS: Record<string, string> = {
  lastModified: 'i.last_modified',
  createdAt: 'i.resource_created_at',
  resourceCreatedAt: 'i.resource_created_at',
  cardTitle: 'i.title_sort',
  _title: 'i.title_sort',
  title: 'i.title_sort',
  url: 'i.url COLLATE "POSIX"',
};

const BIV_MATCHED_NATIVE_SORT_COLUMNS: Record<string, string> = {
  lastModified: 'i.last_modified',
  createdAt: 'i.resource_created_at',
  resourceCreatedAt: 'i.resource_created_at',
  url: 'i.url COLLATE "POSIX"',
};

/**
 * Unwraps top-level `ANY_VALUE(...)` aggregate wrappers from a `SELECT ...`
 * clause using balanced parentheses so the projection can run directly over
 * unique PK-joined winning rows without `GROUP BY`.
 */
export function unwrapAnyValueSelect(selectSql: string): string {
  let out = '';
  let i = 0;
  let upper = selectSql.toUpperCase();
  while (i < selectSql.length) {
    if (upper.startsWith('ANY_VALUE(', i)) {
      let start = i + 'ANY_VALUE('.length;
      let depth = 1;
      let j = start;
      while (j < selectSql.length && depth > 0) {
        let ch = selectSql[j];
        if (ch === '(') depth++;
        else if (ch === ')') depth--;
        j++;
      }
      if (depth === 0) {
        out += selectSql.slice(start, j - 1);
        i = j;
        continue;
      }
    }
    out += selectSql[i];
    i++;
  }
  return out;
}

export interface NarrowSearchPlanResult {
  rows: Record<string, unknown>[];
  total: number;
}

/**
 * Attempts to execute a standard paginated Postgres `_search` query via
 * `card_meta` (+ `boxel_index_values` for single-field sort) with single-pass
 * `COUNT(*) OVER ()` and PK late-materialization onto `boxel_index` and
 * `prerendered_html` for only the winning page rows.
 *
 * Returns `null` if the query is not eligible (caller falls back cleanly to
 * the standard `boxel_index` query path).
 */
export async function tryExecuteNarrowSearchPostgres(opts: {
  dbAdapter: DBAdapter;
  coerceTypes: Readonly<Record<string, 'JSON' | 'BOOLEAN' | 'VARCHAR'>>;
  selectSql: string;
  fromAndWhereSql: string;
  baseValues: PgPrimitive[];
  sort: Sort | undefined;
  filter?: Filter;
  entryType?: 'instance' | 'file' | 'all';
  includeErrors?: boolean;
  instanceErrorState?: 'index' | 'effective';
  hasCardUrls?: boolean;
  conditionalLiveDoc?: boolean;
  pageSize: number;
  pageNumber: number;
  realmUrl: string;
  sourceTable: string;
  prerenderedTable: string;
  isCappedRequest: boolean;
  cappedTotalLimit: number;
}): Promise<NarrowSearchPlanResult | null> {
  if (isCardMetaRoutingDisabled()) return null;
  if (opts.sourceTable !== 'boxel_index') return null;

  let sortEntries = opts.sort ?? [];
  if (sortEntries.length > 1) return null;

  // Reject `blend`, `expression`, `relevance`, or `missing` custom modes here;
  // those are handled by `executeAlgebraicPlanPostgres` or standard path.
  let singleSort = sortEntries[0];
  let sortFieldPath: string | undefined;
  let sortDir: 'ASC' | 'DESC' = 'ASC';
  if (singleSort) {
    if (
      !('by' in singleSort) ||
      typeof singleSort.by !== 'string' ||
      'blend' in singleSort ||
      'expression' in singleSort ||
      'relevance' in singleSort ||
      ('missing' in singleSort && singleSort.missing)
    ) {
      return null;
    }
    sortFieldPath = singleSort.by.replace(/^item\./, '');
    sortDir = singleSort.direction === 'desc' ? 'DESC' : 'ASC';
  }

  let limit = Math.max(0, Math.floor(opts.pageSize));
  let offset = Math.max(0, Math.floor(opts.pageNumber) * limit);

  let probe = `SELECT i.url ${opts.fromAndWhereSql}`;
  let rewritten = tryRewriteSqlToCardMetaWithValues(probe, opts.baseValues);

  let winnersCte: string;
  let outerOrderBy: string;
  let values: PgPrimitive[];
  let countSql: string;
  let countValues: PgPrimitive[];

  if (rewritten) {
    let rawCmFromWhere = rewritten.text.slice('SELECT i.url '.length);
    let concreteExpanded = await rewriteTypesToConcretePrimaryTypes(
      opts.dbAdapter,
      opts.realmUrl,
      rawCmFromWhere,
      rewritten.values as PgPrimitive[],
    );
    let cmFromWhere = concreteExpanded.sql;
    values = [...concreteExpanded.values];
    countSql = `SELECT COUNT(*)::int AS total FROM (SELECT i.url ${cmFromWhere}${opts.isCappedRequest ? ` LIMIT ${opts.cappedTotalLimit + 1}` : ''}) AS t`;
    countValues = concreteExpanded.values;
    // Mixed scopes can select both rows for a single URL. Preserve the
    // winner's type so the late join hydrates the correct primary key.
    let typeColExpr =
      opts.entryType === 'instance' ? "'instance'::text AS type" : 'i.type';

    if (!sortFieldPath) {
      // Case A1: Default url order on `card_meta`
      winnersCte = `WITH winners AS (SELECT i.url, i.realm_url, ${typeColExpr}, COUNT(*) OVER ()::int AS _total_count ${cmFromWhere} ORDER BY i.url COLLATE "POSIX" ASC, i.type ASC LIMIT ${limit} OFFSET ${offset})`;
      outerOrderBy = `w.url COLLATE "POSIX" ASC, w.type ASC`;
    } else if (Object.hasOwn(CARD_META_NATIVE_SORT_COLUMNS, sortFieldPath)) {
      // Case A2: Native `card_meta` column sort (`lastModified`, `createdAt`, `cardTitle`, etc.)
      let colExpr = CARD_META_NATIVE_SORT_COLUMNS[sortFieldPath];
      // `title_sort` is prefix-bounded to 256 chars for B-tree tuple safety;
      // break prefix ties with full `LOWER(i.title)` so sorting stays exact.
      let isTitleSort = colExpr === 'i.title_sort';
      let tieSelect = isTitleSort ? ', LOWER(i.title) AS _s1' : '';
      let innerTieOrder = isTitleSort
        ? `, LOWER(i.title) ${sortDir} NULLS LAST`
        : '';
      let outerTieOrder = isTitleSort ? `, w._s1 ${sortDir} NULLS LAST` : '';
      winnersCte = `WITH winners AS (SELECT i.url, i.realm_url, ${typeColExpr}, ${colExpr} AS _s0${tieSelect}, COUNT(*) OVER ()::int AS _total_count ${cmFromWhere} ORDER BY ${colExpr} ${sortDir} NULLS LAST${innerTieOrder}, i.url COLLATE "POSIX" ASC, i.type ASC LIMIT ${limit} OFFSET ${offset})`;
      outerOrderBy = `w._s0 ${sortDir} NULLS LAST${outerTieOrder}, w.url COLLATE "POSIX" ASC, w.type ASC`;
    } else {
      // Case B: Single scalar field sort driven by `boxel_index_values`
      let bivMeta = await lookupBivSortPath(
        opts.dbAdapter,
        opts.realmUrl,
        sortFieldPath,
      );
      if (!bivMeta) return null;

      values.push(bivMeta.realmId);
      let realmIdParam = `$${values.length}::int`;
      values.push(bivMeta.pathId);
      let pathIdParam = `$${values.length}::int`;
      let valCol = bivMeta.kind === 'num' ? 'num' : 'txt';
      let aggFn = sortDir === 'DESC' ? 'MAX' : 'MIN';

      let cmWithCards = cmFromWhere.replace(
        /^FROM card_meta AS i\b/i,
        `${BIV_CARDS_JOIN_SQL} LEFT JOIN biv ON biv.card_id = c.id`,
      );
      winnersCte = `WITH biv AS MATERIALIZED (SELECT card_id, ${aggFn}(${valCol}) AS sort_val FROM boxel_index_values WHERE realm_id = ${realmIdParam} AND path_id = ${pathIdParam} AND ${valCol} IS NOT NULL GROUP BY card_id), winners AS (SELECT i.url, i.realm_url, ${typeColExpr}, biv.sort_val AS _s0, COUNT(*) OVER ()::int AS _total_count ${cmWithCards} ORDER BY biv.sort_val ${sortDir} NULLS LAST, i.url COLLATE "POSIX" ASC, i.type ASC LIMIT ${limit} OFFSET ${offset})`;
      outerOrderBy = `w._s0 ${sortDir} NULLS LAST, w.url COLLATE "POSIX" ASC, w.type ASC`;
    }
  } else if (opts.filter && opts.entryType !== 'file' && !opts.hasCardUrls) {
    // Filtered search lowered into `boxel_index_values` Index-Only CTEs
    // (`matched_cards`). When `entryType === 'all'`, require a concrete type
    // anchor (which `resolveConcretePrimaryTypes` verifies against `card_meta`
    // `type = 'instance'` rows) so untyped queries that might match `file` rows
    // never drop file results. Selective string eq/in filters bail out inside
    // `tryBuildBivMatchedCte` to keep `gin_path_ops` fast; broad boolean/range
    // conjunctions avoid `boxel_index` heap scans entirely.
    if (opts.entryType === 'all') {
      let preds = extractBivFilterPredicates(opts.filter);
      if (!preds || preds.typeRefs.length === 0) return null;
    }
    let numSortPaths: string[] = [];
    let txtSortPaths: string[] = [];
    let bivSortExpr: string | undefined;

    if (sortFieldPath) {
      if (Object.hasOwn(BIV_MATCHED_NATIVE_SORT_COLUMNS, sortFieldPath)) {
        bivSortExpr = BIV_MATCHED_NATIVE_SORT_COLUMNS[sortFieldPath];
      } else if (Object.hasOwn(CARD_META_NATIVE_SORT_COLUMNS, sortFieldPath)) {
        return null;
      } else {
        let bivMeta = await lookupBivSortPath(
          opts.dbAdapter,
          opts.realmUrl,
          sortFieldPath,
        );
        if (!bivMeta) return null;
        if (bivMeta.kind === 'num') {
          numSortPaths.push(sortFieldPath);
        } else {
          txtSortPaths.push(sortFieldPath);
        }
      }
    }

    let bivValues: unknown[] = [];
    let bivPlan = await tryBuildBivMatchedCte(
      opts.dbAdapter,
      opts.realmUrl,
      opts.filter,
      numSortPaths,
      txtSortPaths,
      bivValues,
      Boolean(opts.includeErrors),
      opts.instanceErrorState ?? 'effective',
      Boolean(opts.hasCardUrls),
      opts.entryType ?? 'instance',
    );
    if (!bivPlan) return null;

    if (sortFieldPath && !bivSortExpr) {
      let colAlias =
        bivPlan.numColAlias.get(sortFieldPath) ??
        bivPlan.txtColAlias.get(sortFieldPath);
      if (!colAlias) return null;
      bivSortExpr = `i.${colAlias}`;
    }

    values = bivValues as PgPrimitive[];
    countValues = values;
    countSql = `WITH ${bivPlan.cteSql} SELECT COUNT(*)::int AS total FROM (SELECT url FROM matched_cards${opts.isCappedRequest ? ` LIMIT ${opts.cappedTotalLimit + 1}` : ''}) AS t`;

    if (!bivSortExpr) {
      winnersCte = `WITH ${bivPlan.cteSql}, winners AS (SELECT i.url, i.realm_url, i.type, COUNT(*) OVER ()::int AS _total_count FROM matched_cards AS i ORDER BY i.url COLLATE "POSIX" ASC LIMIT ${limit} OFFSET ${offset})`;
      outerOrderBy = `w.url COLLATE "POSIX" ASC`;
    } else {
      winnersCte = `WITH ${bivPlan.cteSql}, winners AS (SELECT i.url, i.realm_url, i.type, ${bivSortExpr} AS _s0, COUNT(*) OVER ()::int AS _total_count FROM matched_cards AS i ORDER BY ${bivSortExpr} ${sortDir} NULLS LAST, i.url COLLATE "POSIX" ASC LIMIT ${limit} OFFSET ${offset})`;
      outerOrderBy = `w._s0 ${sortDir} NULLS LAST, w.url COLLATE "POSIX" ASC`;
    }
  } else {
    return null;
  }

  let plainSelect = unwrapAnyValueSelect(opts.selectSql).trim();
  if (!/^SELECT\s+/i.test(plainSelect)) return null;
  let selectCols = plainSelect.slice('SELECT '.length);
  let needsPh = /\bph\./i.test(selectCols);
  let latePhJoin = needsPh
    ? ` LEFT JOIN ${opts.prerenderedTable} AS ph ON ph.url = w.url AND ph.realm_url = w.realm_url AND ph.type = w.type`
    : '';

  let innerSql = opts.conditionalLiveDoc
    ? `SELECT ${selectCols}, w._total_count, ROW_NUMBER() OVER (ORDER BY ${outerOrderBy}) AS _win_ord FROM winners AS w JOIN ${opts.sourceTable} AS i ON i.url = w.url AND i.realm_url = w.realm_url AND i.type = w.type${latePhJoin}`
    : `SELECT ${selectCols}, w._total_count FROM winners AS w JOIN ${opts.sourceTable} AS i ON i.url = w.url AND i.realm_url = w.realm_url AND i.type = w.type${latePhJoin} ORDER BY ${outerOrderBy}`;
  let finalSql = opts.conditionalLiveDoc
    ? `${winnersCte} SELECT sub.*, CASE WHEN sub.html IS NULL THEN sub.pristine_doc_fallback END AS pristine_doc FROM (${innerSql}) AS sub ORDER BY sub._win_ord ASC`
    : `${winnersCte} ${innerSql}`;

  let t0 = performance.now();
  let rows = (await opts.dbAdapter.execute(finalSql, {
    coerceTypes: opts.coerceTypes,
    bind: values,
  })) as Record<string, unknown>[];
  let durationMs = performance.now() - t0;

  let total: number;
  if (rows.length > 0) {
    total = Number(rows[0]._total_count ?? 0);
    for (let r of rows) {
      delete r._total_count;
      if ('_win_ord' in r) delete r._win_ord;
    }
  } else if (opts.pageNumber > 0 || limit === 0) {
    let countRows = (await opts.dbAdapter.execute(countSql, {
      bind: countValues,
    })) as Array<{ total: number }>;
    total = Number(countRows[0]?.total ?? 0);
  } else {
    total = 0;
  }

  recordQueryPlanObservation({
    kind: 'search',
    sql: finalSql,
    durationMs,
    rowCount: rows.length,
    totalCount: total,
    realmUrl: opts.realmUrl,
  });

  return { rows, total };
}
