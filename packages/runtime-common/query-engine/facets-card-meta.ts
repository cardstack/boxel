// Algebraic facets compiler (`card_meta`, `boxel_index_values`, and `search_doc` fallback).
//
// Compiles `facets: [{ by, limit?, missing? }]` into a single Postgres
// `WITH matched AS (...) SELECT ... UNION ALL ...` statement:
//   - Evaluates the filtered candidate set ONCE in `matched`.
//   - Metadata facets (`_realm`, `_cardType`, `primaryType`, `type`) read
//     directly from the narrow `card_meta` table whenever the filter rewrites
//     to `card_meta` (zero `boxel_index` heap reads).
//   - Arbitrary card field facets (`culture`, `tags`, `origin.country`) read
//     from `matched.search_doc` JSONB, automatically unnesting JSON arrays so
//     multi-value tag fields count each element cleanly.

import type { DBAdapter } from '../index.ts';
import type {
  FacetBucket,
  FacetRequest,
  FacetResult,
  FacetStats,
  Filter,
} from '../query.ts';
import { ungatedRenderErrorSQL } from '../error.ts';
import {
  isCardMetaRoutingDisabled,
  tryRewriteSqlToCardMetaWithValues,
} from './narrow-meta-rewrite.ts';
import {
  BIV_CARDS_JOIN_SQL,
  hasOuterMultiRowJoin,
  lookupBivPathIds,
  rewriteTypesToConcretePrimaryTypes,
} from './biv-catalog.ts';
import { tryBuildBivMatchedCte } from './biv-filter-plan.ts';
import { recordQueryPlanObservation } from './query-plan-guard.ts';

interface RawFacetRow {
  facet_idx: number;
  bucket_val: string | null;
  bucket_label?: string | null;
  bucket_count: number;
}

function extractStatsFromRows(
  rows: readonly RawFacetRow[],
): Map<number, FacetStats> {
  let statsByIdx = new Map<number, FacetStats>();
  for (let r of rows) {
    if (r.facet_idx < 0 && r.bucket_label) {
      let targetIdx = -r.facet_idx - 1;
      let parsed = JSON.parse(r.bucket_label) as {
        count: number;
        min: number | null;
        max: number | null;
        sum: number | null;
        avg: number | null;
      };
      statsByIdx.set(targetIdx, {
        count: Number(parsed.count ?? 0),
        ...(parsed.min != null ? { min: Number(parsed.min) } : {}),
        ...(parsed.max != null ? { max: Number(parsed.max) } : {}),
        ...(parsed.sum != null ? { sum: Number(parsed.sum) } : {}),
        ...(parsed.avg != null ? { avg: Number(parsed.avg) } : {}),
      });
    }
  }
  return statsByIdx;
}

function assembleFacetResults(
  facets: FacetRequest[],
  rows: readonly RawFacetRow[],
  statsByIdx?: Map<number, FacetStats>,
): FacetResult[] {
  let grouped = new Map<number, FacetBucket[]>();
  for (let r of rows) {
    if (r.facet_idx < 0) continue;
    let list = grouped.get(r.facet_idx) ?? [];
    let f = facets[r.facet_idx];
    let isTypeFacet =
      f?.by === '_type' || f?.by === 'primaryType' || f?.by === 'primary_type';
    let label =
      r.bucket_label ??
      (isTypeFacet &&
      typeof r.bucket_val === 'string' &&
      r.bucket_val.includes('/')
        ? r.bucket_val.slice(r.bucket_val.lastIndexOf('/') + 1)
        : undefined);
    list.push({
      value: r.bucket_val,
      count: Number(r.bucket_count),
      ...(label ? { label } : {}),
    });
    grouped.set(r.facet_idx, list);
  }
  return facets.map((f, idx) => {
    let limit = normalizeFacetLimit(f.limit);
    let raw = grouped.get(idx) ?? [];
    let hasMore = raw.length > limit;
    let stats = statsByIdx?.get(idx);
    return {
      by: f.by,
      buckets: hasMore ? raw.slice(0, limit) : raw,
      ...(hasMore ? { hasMore: true } : {}),
      ...(stats ? { stats } : {}),
    };
  });
}

export const DEFAULT_FACET_LIMIT = 25;
export const MAX_FACET_LIMIT = 200;
export const CAPPED_TOTAL_LIMIT = 10_000;

const CARD_META_FACET_COLUMNS: Record<
  string,
  { cardMeta: string; boxelIndex: string }
> = {
  _realm: { cardMeta: 'i.realm_url', boxelIndex: 'i.realm_url' },
  realm: { cardMeta: 'i.realm_url', boxelIndex: 'i.realm_url' },
  _cardType: {
    cardMeta: 'i.card_type',
    boxelIndex: "(i.search_doc ->> '_cardType')",
  },
  cardType: {
    cardMeta: 'i.card_type',
    boxelIndex: "(i.search_doc ->> '_cardType')",
  },
  primaryType: {
    cardMeta: 'i.primary_type',
    boxelIndex: '(i.types ->> 0)',
  },
  _type: {
    cardMeta: 'i.primary_type',
    boxelIndex: '(i.types ->> 0)',
  },
  primary_type: {
    cardMeta: 'i.primary_type',
    boxelIndex: '(i.types ->> 0)',
  },
  type: { cardMeta: 'i.type', boxelIndex: 'i.type' },
};

export function isCardMetaFacetKey(by: string): boolean {
  return Object.hasOwn(CARD_META_FACET_COLUMNS, by);
}

/**
 * Batched multi-realm federated `card_meta` facets + totals.
 *
 * Coalesces N per-realm federated facet/count queries into ONE single
 * `WHERE i.realm_url = ANY($1::text[])` Index-Only Scan over
 * `card_meta_live_cover_idx` whenever the federated query has no card-level
 * filter and every requested facet targets a `card_meta` column (`_realm`,
 * `_cardType`, `primaryType`, `type`).
 */
export async function executeFederatedCardMetaFacetsPostgres(
  dbAdapter: DBAdapter,
  realmUrls: string[],
  facets: FacetRequest[],
  includeErrors = false,
  instanceErrorState: 'index' | 'effective' = 'effective',
): Promise<{
  facets: FacetResult[];
  realmTotals: Record<string, number>;
  total: number;
}> {
  if (realmUrls.length === 0) {
    return { facets: [], realmTotals: {}, total: 0 };
  }
  let values: unknown[] = [realmUrls];
  let errorCond = includeErrors
    ? ''
    : instanceErrorState === 'effective'
      ? ` AND i.has_error = FALSE AND NOT EXISTS (SELECT 1 FROM prerendered_html AS ph_err WHERE ph_err.realm_url = i.realm_url AND ph_err.url = i.url AND ph_err.type = i.type AND ph_err.error_doc IS NOT NULL AND ph_err.generation >= i.generation AND NOT (${ungatedRenderErrorSQL('ph_err')}))`
      : ' AND i.has_error = FALSE';
  let branches: string[] = [
    `(SELECT -1::int AS facet_idx, m.realm_url::text AS bucket_val, COUNT(*)::int AS bucket_count FROM matched AS m GROUP BY m.realm_url)`,
  ];
  for (let idx = 0; idx < facets.length; idx++) {
    let f = facets[idx];
    let colSpec = CARD_META_FACET_COLUMNS[f.by];
    if (!colSpec) continue;
    let limit = normalizeFacetLimit(f.limit);
    let fetchLimit = limit + 1;
    let colRef = colSpec.cardMeta.replace(/\bi\./g, 'm.');
    let nullFilter = f.missing ? '' : `WHERE ${colRef} IS NOT NULL`;
    branches.push(
      `(SELECT ${idx}::int AS facet_idx, ${colRef}::text AS bucket_val, COUNT(*)::int AS bucket_count FROM matched AS m ${nullFilter} GROUP BY ${colRef} ORDER BY bucket_count DESC, bucket_val ASC NULLS LAST LIMIT ${fetchLimit})`,
    );
  }
  let sql = `WITH matched AS (SELECT i.realm_url, i.card_type, i.primary_type, i.type FROM card_meta AS i WHERE i.realm_url = ANY($1::text[]) AND i.type = 'instance' AND i.is_deleted = FALSE AND i.is_card_instance_file = FALSE${errorCond}) SELECT facet_idx, bucket_val, bucket_count FROM (${branches.join(' UNION ALL ')}) AS f ORDER BY facet_idx ASC, bucket_count DESC, bucket_val ASC NULLS LAST`;
  let t0 = performance.now();
  let rows = (await dbAdapter.execute(sql, {
    bind: values as any[],
  })) as unknown as RawFacetRow[];
  let durationMs = performance.now() - t0;

  let realmTotals: Record<string, number> = {};
  for (let r of realmUrls) realmTotals[r] = 0;
  let total = 0;
  for (let r of rows) {
    if (r.facet_idx === -1) {
      let cnt = Number(r.bucket_count);
      if (r.bucket_val) realmTotals[r.bucket_val] = cnt;
      total += cnt;
    }
  }

  recordQueryPlanObservation({
    kind: 'facets',
    sql,
    durationMs,
    rowCount: rows.length,
    totalCount: total,
  });

  return {
    facets: assembleFacetResults(facets, rows),
    realmTotals,
    total,
  };
}

export function normalizeFacetLimit(limit?: number): number {
  if (limit === undefined) return DEFAULT_FACET_LIMIT;
  return Math.max(1, Math.min(MAX_FACET_LIMIT, Math.floor(limit)));
}

const UNUSED_PH_JOIN_RE =
  /\s+LEFT\s+JOIN\s+prerendered_html\s+AS\s+ph\s+ON\s+ph\.url\s*=\s*i\.url\s+AND\s+ph\.realm_url\s*=\s*i\.realm_url\s+AND\s+ph\.type\s*=\s*i\.type\b/i;

function stripUnusedPrerenderedJoin(fromAndWhereSql: string): string {
  let whereIdx = fromAndWhereSql.search(/\bWHERE\b/i);
  if (whereIdx < 0) return fromAndWhereSql;
  let wherePart = fromAndWhereSql.slice(whereIdx);
  if (/\bph\./.test(wherePart)) return fromAndWhereSql;
  return fromAndWhereSql.replace(UNUSED_PH_JOIN_RE, '');
}

/**
 * Executes all requested facets in one Postgres round-trip over the exact
 * `FROM boxel_index AS i WHERE ...` clause produced by `IndexQueryEngine`.
 * When every facet targets a `card_meta` column and the base WHERE clause
 * rewrites cleanly to `card_meta`, the entire query executes on `card_meta`.
 */
export async function executeFacetsPostgres(
  dbAdapter: DBAdapter,
  facets: FacetRequest[],
  fromAndWhereSql: string,
  baseValues: any[],
  realmUrl?: string,
  filter?: Filter,
  includeErrors = false,
  instanceErrorState: 'index' | 'effective' = 'effective',
  hasCardUrls = false,
  entryType: 'instance' | 'file' | 'all' = 'instance',
): Promise<FacetResult[]> {
  if (facets.length === 0) return [];

  let allCardMeta = facets.every(
    (f) => isCardMetaFacetKey(f.by) && !f.stats && !f.ranges?.length,
  );
  let values = [...baseValues];
  let cleanedFromWhere = stripUnusedPrerenderedJoin(fromAndWhereSql);
  let effectiveFromWhere = cleanedFromWhere;
  let usingCardMeta = false;
  let cardMetaRewrite: { text: string; values: any[] } | null = null;

  if (!isCardMetaRoutingDisabled()) {
    let probe = `SELECT i.url ${cleanedFromWhere}`;
    cardMetaRewrite = tryRewriteSqlToCardMetaWithValues(probe, values);
    if (allCardMeta && cardMetaRewrite) {
      effectiveFromWhere = cardMetaRewrite.text.slice('SELECT i.url '.length);
      values = cardMetaRewrite.values;
      usingCardMeta = true;
    }
  }

  // Covering-index fast path (`card_meta` + `boxel_index_values`):
  // When the filter rewrites cleanly to `card_meta` and every non-`card_meta`
  // facet is a scalar value or numeric range facet present in
  // `boxel_index_value_paths` (not a link-object field with `<by>.id`),
  // answer all facets via Index-Only Scans on `boxel_index_values` with zero
  // `boxel_index.search_doc` heap/TOAST reads.
  let realmParamMatch = cardMetaRewrite
    ? /\bi\.realm_url\s*=\s*\$(\d+)\b/i.exec(cardMetaRewrite.text)
    : null;
  let realmUrlForBiv =
    (realmParamMatch &&
    typeof cardMetaRewrite!.values[Number(realmParamMatch[1]) - 1] === 'string'
      ? (cardMetaRewrite!.values[Number(realmParamMatch[1]) - 1] as string)
      : undefined) ?? realmUrl;
  let isLiveBoxelIndex = /^FROM\s+boxel_index\s+AS\s+i\b/i.test(
    cleanedFromWhere,
  );

  if (
    !usingCardMeta &&
    !isCardMetaRoutingDisabled() &&
    realmUrlForBiv &&
    (cardMetaRewrite || (isLiveBoxelIndex && filter))
  ) {
    let nonMetaPaths = facets
      .filter((f) => !isCardMetaFacetKey(f.by))
      .map((f) => f.by);
    let probePaths = Array.from(
      new Set(nonMetaPaths.flatMap((p) => [p, `${p}.id`])),
    );
    let pathIds = await lookupBivPathIds(dbAdapter, probePaths);
    let allEligibleBiv = facets
      .filter((f) => !isCardMetaFacetKey(f.by))
      .every((f) =>
        f.ranges && f.ranges.length > 0
          ? pathIds.has(f.by)
          : pathIds.has(f.by) || pathIds.has(`${f.by}.id`),
      );
    if (allEligibleBiv) {
      let bivValues: any[] = [];
      let matchedCardsCte: string | null = null;
      if (cardMetaRewrite) {
        let rawCmFromWhere = cardMetaRewrite.text.slice('SELECT i.url '.length);
        let expandedBiv = await rewriteTypesToConcretePrimaryTypes(
          dbAdapter,
          realmUrlForBiv,
          rawCmFromWhere,
          cardMetaRewrite.values,
        );
        bivValues = [...expandedBiv.values];
        let cmFromWhere = expandedBiv.sql;
        let cmDistinct = hasOuterMultiRowJoin(cmFromWhere)
          ? 'DISTINCT ON (i.url, i.type) '
          : '';
        let cmTypeSelect = /\bi\.type\s*=\s*'instance'/i.test(cmFromWhere)
          ? "'instance'::text AS type"
          : 'i.type';
        matchedCardsCte = `matched_cards AS MATERIALIZED (SELECT ${cmDistinct}i.realm_url, i.card_type, i.primary_type, ${cmTypeSelect}, c.id AS card_id ${cmFromWhere.replace(/^FROM card_meta AS i\b/i, BIV_CARDS_JOIN_SQL)})`;
      } else if (filter && entryType !== 'file') {
        let bivMatched = await tryBuildBivMatchedCte(
          dbAdapter,
          realmUrlForBiv,
          filter,
          [],
          [],
          bivValues,
          includeErrors,
          instanceErrorState,
          hasCardUrls,
          entryType,
        );
        if (bivMatched) {
          matchedCardsCte = bivMatched.cteSql;
        }
      }

      if (matchedCardsCte) {
        bivValues.push(realmUrlForBiv);
        let realmParam = `$${bivValues.length}::text`;
        let bivBranches: string[] = [];

        for (let idx = 0; idx < facets.length; idx++) {
          let f = facets[idx];
          let limit = normalizeFacetLimit(f.limit);
          let fetchLimit = limit + 1;
          let colSpec = Object.hasOwn(CARD_META_FACET_COLUMNS, f.by)
            ? CARD_META_FACET_COLUMNS[f.by]
            : undefined;
          if (colSpec) {
            let colRef = colSpec.cardMeta.replace(/\bi\./g, 'm.');
            let nullFilter = f.missing ? '' : `WHERE ${colRef} IS NOT NULL`;
            bivBranches.push(
              `(SELECT ${idx}::int AS facet_idx, ${colRef}::text AS bucket_val, NULL::text AS bucket_label, COUNT(*)::int AS bucket_count FROM matched_cards AS m ${nullFilter} GROUP BY ${colRef} ORDER BY bucket_count DESC, bucket_val ASC NULLS LAST LIMIT ${fetchLimit})`,
            );
          } else if (f.ranges && f.ranges.length > 0) {
            let pathId = pathIds.get(f.by)!;
            bivValues.push(pathId);
            let pathIdParam = `$${bivValues.length}::int`;
            let isNumericRange = f.ranges.some(
              (r) => typeof r.from === 'number' || typeof r.to === 'number',
            );
            let valCol = isNumericRange ? 'v.num' : 'v.txt';
            let valCast = isNumericRange ? 'numeric' : 'text';
            let filterAggs: string[] = [];
            let unpivotRows: string[] = [];
            for (let rIdx = 0; rIdx < f.ranges.length; rIdx++) {
              let r = f.ranges[rIdx];
              let bucketKey =
                r.key ?? r.label ?? `${r.from ?? '*'}..${r.to ?? '*'}`;
              bivValues.push(bucketKey);
              let keyParam = `$${bivValues.length}::text`;
              let labelParam = r.label
                ? (() => {
                    bivValues.push(r.label);
                    return `$${bivValues.length}::text`;
                  })()
                : 'NULL::text';
              let conds: string[] = [];
              if (r.from !== undefined) {
                bivValues.push(isNumericRange ? r.from : String(r.from));
                conds.push(`${valCol} >= $${bivValues.length}::${valCast}`);
              }
              if (r.to !== undefined) {
                bivValues.push(isNumericRange ? r.to : String(r.to));
                conds.push(`${valCol} < $${bivValues.length}::${valCast}`);
              }
              let condSql = conds.length > 0 ? conds.join(' AND ') : 'TRUE';
              filterAggs.push(
                `COUNT(DISTINCT v.card_id) FILTER (WHERE ${condSql})::int AS c_${rIdx}`,
              );
              unpivotRows.push(`(${keyParam}, ${labelParam}, agg.c_${rIdx})`);
            }
            bivBranches.push(
              `(SELECT ${idx}::int AS facet_idx, u.bucket_val, u.bucket_label, u.bucket_count FROM (SELECT ${filterAggs.join(', ')} FROM boxel_index_values AS v JOIN matched_cards AS m ON m.card_id = v.card_id WHERE v.realm_id = (SELECT id FROM boxel_index_value_realms WHERE realm_url = ${realmParam}) AND v.path_id = ${pathIdParam} AND ${valCol} IS NOT NULL) AS agg CROSS JOIN LATERAL (VALUES ${unpivotRows.join(', ')}) AS u(bucket_val, bucket_label, bucket_count))`,
            );
            if (f.stats === true) {
              bivBranches.push(
                `(SELECT ${-(idx + 1)}::int AS facet_idx, NULL::text AS bucket_val, json_build_object('count', COUNT(v.num)::int, 'min', MIN(v.num)::double precision, 'max', MAX(v.num)::double precision, 'sum', SUM(v.num)::double precision, 'avg', AVG(v.num)::double precision)::text AS bucket_label, COUNT(v.num)::int AS bucket_count FROM boxel_index_values AS v JOIN matched_cards AS m ON m.card_id = v.card_id WHERE v.realm_id = (SELECT id FROM boxel_index_value_realms WHERE realm_url = ${realmParam}) AND v.path_id = ${pathIdParam} AND v.num IS NOT NULL)`,
              );
            }
          } else {
            let scalarPathId = pathIds.get(f.by);
            let linkIdPathId = pathIds.get(`${f.by}.id`);
            let pathPredicate: string;
            if (linkIdPathId !== undefined) {
              if (scalarPathId !== undefined) {
                bivValues.push(scalarPathId, linkIdPathId);
                pathPredicate = `v.path_id IN ($${bivValues.length - 1}::int, $${bivValues.length}::int)`;
              } else {
                bivValues.push(linkIdPathId);
                pathPredicate = `v.path_id = $${bivValues.length}::int`;
              }
              bivBranches.push(
                `(SELECT ${idx}::int AS facet_idx, agg.bucket_val, lbl.title::text AS bucket_label, agg.bucket_count FROM (SELECT v.txt AS bucket_val, COUNT(DISTINCT v.card_id)::int AS bucket_count FROM boxel_index_values AS v JOIN matched_cards AS m ON m.card_id = v.card_id WHERE v.realm_id = (SELECT id FROM boxel_index_value_realms WHERE realm_url = ${realmParam}) AND ${pathPredicate} AND v.txt IS NOT NULL GROUP BY v.txt ORDER BY bucket_count DESC, bucket_val ASC NULLS LAST LIMIT ${fetchLimit}) AS agg LEFT JOIN LATERAL (SELECT cm.title FROM card_meta AS cm WHERE cm.realm_url = ${realmParam} AND cm.url IN ((agg.bucket_val COLLATE "default"), (agg.bucket_val COLLATE "default") || '.json') AND cm.type = 'instance' AND cm.is_deleted = FALSE AND cm.is_card_instance_file = FALSE AND cm.has_error = FALSE LIMIT 1) AS lbl ON TRUE)`,
              );
            } else {
              bivValues.push(scalarPathId!);
              let pathIdParam = `$${bivValues.length}::int`;
              pathPredicate = `v.path_id = ${pathIdParam}`;
              bivBranches.push(
                `(SELECT ${idx}::int AS facet_idx, COALESCE(v.txt, v.num::text) AS bucket_val, NULL::text AS bucket_label, COUNT(DISTINCT v.card_id)::int AS bucket_count FROM boxel_index_values AS v JOIN matched_cards AS m ON m.card_id = v.card_id WHERE v.realm_id = (SELECT id FROM boxel_index_value_realms WHERE realm_url = ${realmParam}) AND ${pathPredicate} AND (v.txt IS NOT NULL OR v.num IS NOT NULL) GROUP BY COALESCE(v.txt, v.num::text) ORDER BY bucket_count DESC, bucket_val ASC NULLS LAST LIMIT ${fetchLimit})`,
              );
              if (f.stats === true) {
                bivBranches.push(
                  `(SELECT ${-(idx + 1)}::int AS facet_idx, NULL::text AS bucket_val, json_build_object('count', COUNT(v.num)::int, 'min', MIN(v.num)::double precision, 'max', MAX(v.num)::double precision, 'sum', SUM(v.num)::double precision, 'avg', AVG(v.num)::double precision)::text AS bucket_label, COUNT(v.num)::int AS bucket_count FROM boxel_index_values AS v JOIN matched_cards AS m ON m.card_id = v.card_id WHERE v.realm_id = (SELECT id FROM boxel_index_value_realms WHERE realm_url = ${realmParam}) AND ${pathPredicate} AND v.num IS NOT NULL)`,
                );
              }
            }
            if (f.missing) {
              bivBranches.push(
                `(SELECT ${idx}::int AS facet_idx, NULL::text AS bucket_val, NULL::text AS bucket_label, miss.cnt AS bucket_count FROM (SELECT ((SELECT COUNT(*)::int FROM matched_cards) - (SELECT COUNT(DISTINCT v.card_id)::int FROM boxel_index_values AS v JOIN matched_cards AS m ON m.card_id = v.card_id WHERE v.realm_id = (SELECT id FROM boxel_index_value_realms WHERE realm_url = ${realmParam}) AND ${pathPredicate} AND (v.txt IS NOT NULL OR v.num IS NOT NULL)))::int AS cnt) AS miss WHERE miss.cnt > 0)`,
              );
            }
          }
        }

        let bivSql = `WITH ${matchedCardsCte} SELECT facet_idx, bucket_val, bucket_label, bucket_count FROM (${bivBranches.join(' UNION ALL ')}) AS f ORDER BY facet_idx ASC, bucket_count DESC, bucket_val ASC NULLS LAST`;
        let t0 = performance.now();
        let bivRows = (await dbAdapter.execute(bivSql, {
          bind: bivValues,
        })) as unknown as RawFacetRow[];
        recordQueryPlanObservation({
          kind: 'facets',
          sql: bivSql,
          durationMs: performance.now() - t0,
          rowCount: bivRows.length,
          realmUrl: realmUrlForBiv,
        });
        return assembleFacetResults(
          facets,
          bivRows,
          extractStatsFromRows(bivRows),
        );
      }
    }
  }

  let facetDistinct = hasOuterMultiRowJoin(effectiveFromWhere)
    ? 'DISTINCT ON (i.url, i.type) '
    : '';
  let matchedSelect = usingCardMeta
    ? `SELECT ${facetDistinct}i.realm_url, i.card_type, i.primary_type, i.type`
    : `SELECT ${facetDistinct}i.realm_url, i.type, i.types, i.search_doc`;

  let branches: string[] = [];
  for (let idx = 0; idx < facets.length; idx++) {
    let f = facets[idx];
    let limit = normalizeFacetLimit(f.limit);
    let fetchLimit = limit + 1;
    let colSpec = Object.hasOwn(CARD_META_FACET_COLUMNS, f.by)
      ? CARD_META_FACET_COLUMNS[f.by]
      : undefined;

    if (f.ranges && f.ranges.length > 0) {
      // Single-pass range faceting: extract & cast the field ONCE per row via
      // LATERAL, count all K buckets in one aggregate pass with `COUNT(*) FILTER`,
      // and unpivot the K counts with `CROSS JOIN LATERAL (VALUES ...)`.
      let pathSegments = f.by.split('.').filter(Boolean);
      values.push(pathSegments);
      let pathParam = `$${values.length}::text[]`;
      let isNumericFacet = f.ranges.some(
        (r) => typeof r.from === 'number' || typeof r.to === 'number',
      );
      let valExpr = isNumericFacet
        ? `CASE WHEN jsonb_typeof(m.search_doc #> ${pathParam}) = 'number' THEN (m.search_doc #>> ${pathParam})::double precision WHEN (m.search_doc #>> ${pathParam}) ~ '^-?[0-9]+(\\.[0-9]+)?([eE][+-]?[0-9]+)?$' THEN (m.search_doc #>> ${pathParam})::double precision ELSE NULL END`
        : `(m.search_doc #>> ${pathParam})`;

      let filterAggs: string[] = [];
      let unpivotRows: string[] = [];
      for (let rIdx = 0; rIdx < f.ranges.length; rIdx++) {
        let r = f.ranges[rIdx];
        let bucketKey = r.key ?? r.label ?? `${r.from ?? '*'}..${r.to ?? '*'}`;
        values.push(bucketKey);
        let keyParam = `$${values.length}::text`;
        let labelParam = r.label
          ? (() => {
              values.push(r.label);
              return `$${values.length}::text`;
            })()
          : 'NULL::text';
        let conds: string[] = [];
        if (isNumericFacet) {
          if (typeof r.from === 'number') {
            values.push(r.from);
            conds.push(`nv.v >= $${values.length}::double precision`);
          }
          if (typeof r.to === 'number') {
            values.push(r.to);
            conds.push(`nv.v < $${values.length}::double precision`);
          }
        } else {
          if (r.from !== undefined) {
            values.push(String(r.from));
            conds.push(`nv.v >= $${values.length}::text`);
          }
          if (r.to !== undefined) {
            values.push(String(r.to));
            conds.push(`nv.v < $${values.length}::text`);
          }
        }
        let colAlias = `c_${rIdx}`;
        let filterClause =
          conds.length > 0 ? ` FILTER (WHERE ${conds.join(' AND ')})` : '';
        filterAggs.push(`COUNT(*)${filterClause}::int AS ${colAlias}`);
        unpivotRows.push(`(${keyParam}, ${labelParam}, agg.${colAlias})`);
      }
      branches.push(
        `(SELECT ${idx}::int AS facet_idx, u.bucket_val, u.bucket_label, u.bucket_count FROM (SELECT ${filterAggs.join(', ')} FROM matched AS m CROSS JOIN LATERAL (SELECT ${valExpr} AS v) AS nv) AS agg CROSS JOIN LATERAL (VALUES ${unpivotRows.join(', ')}) AS u(bucket_val, bucket_label, bucket_count))`,
      );
    } else if (colSpec) {
      let expr = usingCardMeta
        ? colSpec.cardMeta.replace(/^i\./, 'm.')
        : colSpec.boxelIndex.replace(/\bi\./g, 'm.');
      let isTypeFacet =
        f.by === '_type' || f.by === 'primaryType' || f.by === 'primary_type';
      let labelExpr = isTypeFacet
        ? usingCardMeta
          ? 'MAX(m.card_type)::text'
          : "MAX(m.search_doc ->> '_cardType')::text"
        : 'NULL::text';
      let nullFilter = f.missing ? '' : `WHERE ${expr} IS NOT NULL`;
      branches.push(
        `(SELECT ${idx}::int AS facet_idx, ${expr}::text AS bucket_val, ${labelExpr} AS bucket_label, COUNT(*)::int AS bucket_count FROM matched AS m ${nullFilter} GROUP BY ${expr} ORDER BY bucket_count DESC, bucket_val ASC NULLS LAST LIMIT ${fetchLimit})`,
      );
    } else {
      let pathSegments = f.by.split('.').filter(Boolean);
      values.push(pathSegments);
      let pathParam = `$${values.length}::text[]`;
      let nullFilter = f.missing ? '' : 'WHERE fv.val IS NOT NULL';
      // When a faceted field is a `linksTo` / `linksToMany` searchable link,
      // `search_doc #> path` holds a JSONB card object `{ id, cardTitle, name, ... }`
      // (or an array of them). Extract `id` as the bucket value so link-cut
      // filters (`in: { 'brand.id': [bucket.value] }`) match, and extract
      // `cardTitle` / `title` / `name` as the human-readable bucket label.
      let nodeExpr = `(m.search_doc #> ${pathParam})`;
      branches.push(
        `(SELECT ${idx}::int AS facet_idx, fv.val AS bucket_val, MAX(fv.lbl)::text AS bucket_label, COUNT(*)::int AS bucket_count FROM matched AS m LEFT JOIN LATERAL (SELECT CASE WHEN jsonb_typeof(elem) = 'object' AND elem ? 'id' THEN elem ->> 'id' ELSE elem #>> '{}' END AS val, CASE WHEN jsonb_typeof(elem) = 'object' AND elem ? 'id' THEN COALESCE(elem ->> 'cardTitle', elem ->> 'title', elem ->> 'name') ELSE NULL END AS lbl FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${nodeExpr}) = 'array' THEN ${nodeExpr} ELSE '[]'::jsonb END) AS elem UNION ALL SELECT CASE WHEN jsonb_typeof(${nodeExpr}) = 'object' AND ${nodeExpr} ? 'id' THEN ${nodeExpr} ->> 'id' ELSE m.search_doc #>> ${pathParam} END AS val, CASE WHEN jsonb_typeof(${nodeExpr}) = 'object' AND ${nodeExpr} ? 'id' THEN COALESCE(${nodeExpr} ->> 'cardTitle', ${nodeExpr} ->> 'title', ${nodeExpr} ->> 'name') ELSE NULL END AS lbl WHERE jsonb_typeof(${nodeExpr}) IS DISTINCT FROM 'array') AS fv ON TRUE ${nullFilter} GROUP BY fv.val ORDER BY bucket_count DESC, bucket_val ASC NULLS LAST LIMIT ${fetchLimit})`,
      );
    }
    if (f.stats === true && !usingCardMeta) {
      let pathSegments = f.by.split('.').filter(Boolean);
      values.push(pathSegments);
      let pathParam = `$${values.length}::text[]`;
      branches.push(
        `(SELECT ${-(idx + 1)}::int AS facet_idx, NULL::text AS bucket_val, json_build_object('count', COUNT(nv.num)::int, 'min', MIN(nv.num)::double precision, 'max', MAX(nv.num)::double precision, 'sum', SUM(nv.num)::double precision, 'avg', AVG(nv.num)::double precision)::text AS bucket_label, COUNT(nv.num)::int AS bucket_count FROM matched AS m CROSS JOIN LATERAL (SELECT CASE WHEN jsonb_typeof(m.search_doc #> ${pathParam}) = 'number' THEN (m.search_doc #>> ${pathParam})::double precision WHEN (m.search_doc #>> ${pathParam}) ~ '^-?[0-9]+(\\.[0-9]+)?([eE][+-]?[0-9]+)?$' THEN (m.search_doc #>> ${pathParam})::double precision ELSE NULL END AS num) AS nv WHERE nv.num IS NOT NULL)`,
      );
    }
  }

  let sql = `WITH matched AS (${matchedSelect} ${effectiveFromWhere}) SELECT facet_idx, bucket_val, bucket_label, bucket_count FROM (${branches.join(' UNION ALL ')}) AS f ORDER BY facet_idx ASC, bucket_count DESC, bucket_val ASC NULLS LAST`;
  let tMain = performance.now();
  let rows = (await dbAdapter.execute(sql, {
    bind: values,
  })) as unknown as RawFacetRow[];
  recordQueryPlanObservation({
    kind: 'facets',
    sql,
    durationMs: performance.now() - tMain,
    rowCount: rows.length,
    realmUrl: realmUrlForBiv,
  });

  return assembleFacetResults(facets, rows, extractStatsFromRows(rows));
}

/**
 * Merges per-realm facet results in federated search by summing counts for
 * identical `(by, value)` buckets, sorting `count DESC, value ASC`, and
 * enforcing each facet's requested `limit`.
 */
export function mergeFacetResults(
  perRealmFacets: FacetResult[][],
  requests?: FacetRequest[],
): FacetResult[] {
  if (perRealmFacets.length === 0) return [];
  let order: string[] = requests
    ? requests.map((r) => r.by)
    : [...new Set(perRealmFacets.flatMap((list) => list.map((f) => f.by)))];

  let byKey = new Map<
    string,
    {
      counts: Map<string | number | boolean | null, number>;
      labels: Map<string | number | boolean | null, string>;
      hasMore: boolean;
      stats?: FacetStats;
    }
  >();
  for (let key of order) {
    byKey.set(key, { counts: new Map(), labels: new Map(), hasMore: false });
  }
  for (let list of perRealmFacets) {
    for (let f of list) {
      let acc = byKey.get(f.by);
      if (!acc) {
        acc = { counts: new Map(), labels: new Map(), hasMore: false };
        byKey.set(f.by, acc);
        order.push(f.by);
      }
      if (f.hasMore) acc.hasMore = true;
      for (let b of f.buckets) {
        acc.counts.set(b.value, (acc.counts.get(b.value) ?? 0) + b.count);
        if (b.label && !acc.labels.has(b.value)) {
          acc.labels.set(b.value, b.label);
        }
      }
      if (f.stats) {
        if (!acc.stats) {
          acc.stats = { ...f.stats };
        } else {
          let prev = acc.stats;
          let count = prev.count + f.stats.count;
          let min =
            prev.min !== undefined && f.stats.min !== undefined
              ? Math.min(prev.min, f.stats.min)
              : (prev.min ?? f.stats.min);
          let max =
            prev.max !== undefined && f.stats.max !== undefined
              ? Math.max(prev.max, f.stats.max)
              : (prev.max ?? f.stats.max);
          let sum =
            prev.sum !== undefined || f.stats.sum !== undefined
              ? (prev.sum ?? 0) + (f.stats.sum ?? 0)
              : undefined;
          acc.stats = {
            count,
            ...(min !== undefined ? { min } : {}),
            ...(max !== undefined ? { max } : {}),
            ...(sum !== undefined ? { sum } : {}),
            ...(sum !== undefined && count > 0 ? { avg: sum / count } : {}),
          };
        }
      }
    }
  }

  return order.map((by, idx) => {
    let acc = byKey.get(by)!;
    let limit = normalizeFacetLimit(requests?.[idx]?.limit);
    let sorted: FacetBucket[] = Array.from(acc.counts.entries())
      .map(([value, count]) => {
        let label = acc.labels.get(value);
        return { value, count, ...(label ? { label } : {}) };
      })
      .sort((a, b) => {
        if (b.count !== a.count) return b.count - a.count;
        if (a.value === null) return 1;
        if (b.value === null) return -1;
        return String(a.value).localeCompare(String(b.value));
      });
    let truncated = sorted.length > limit;
    let hasMore = acc.hasMore || truncated;
    return {
      by,
      buckets: truncated ? sorted.slice(0, limit) : sorted,
      ...(hasMore ? { hasMore: true } : {}),
      ...(acc.stats ? { stats: acc.stats } : {}),
    };
  });
}
