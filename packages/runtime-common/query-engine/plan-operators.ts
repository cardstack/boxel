// Algebraic plan operators (`collapse`, `let`, `blend` RRF/weighted sort,
// `near` vector sort, and BXL score `expression` sort) for Postgres.
//
// Each operator is a pure composable SQL/AST transform over the filtered
// candidate set produced by `IndexQueryEngine`:
//   - `resolveLetBindings`: evaluates up to 4 non-nested subqueries in parallel
//     and substitutes `$name` (list) and `$name.path` (scalar) into `filter`.
//   - `compileScoreExpressionSql` (in `./score-expression-sql.ts`): compiles
//     safe numeric BXL score expressions over card fields.
//   - `executeAlgebraicPlanPostgres`: executes `blend` (RRF / weighted) window
//     scoring and `collapse` (top-K per group) in one single Postgres CTE query.

import type { DBAdapter } from '../index.ts';
import { InvalidQueryError } from '../invalid-query-error.ts';
import type {
  BlendSortExpression,
  CollapseSpec,
  ExpressionSortExpression,
  LetBinding,
  Query,
} from '../query.ts';
import { recordQueryPlanObservation } from './query-plan-guard.ts';
import {
  isLetVectorRef,
  MAX_NEAR_DIMS,
  type LetVectorRef,
} from './retrieval-operators.ts';
import { hasOuterMultiRowJoin, lookupBivSortPath } from './biv-catalog.ts';
import { tryBuildBivMatchedCte } from './biv-filter-plan.ts';
import {
  compileScoreExpressionSql,
  tokenizeScore,
} from './score-expression-sql.ts';

export { compileScoreExpressionSql };

export const MAX_LET_BINDINGS = 4;
export const MAX_LET_ROWS = 1_000;
export const DEFAULT_RRF_K = 60;
export const MAX_COLLAPSE_PER_GROUP = 50;
export const MAX_SORT_ENTRIES = 8;
export const MAX_BLEND_SIGNALS = 8;

function safeDirection(
  dir: unknown,
  fallback: 'ASC' | 'DESC' = 'DESC',
): 'ASC' | 'DESC' {
  if (dir === undefined || dir === null) return fallback;
  if (typeof dir === 'string') {
    let upper = dir.toUpperCase();
    if (upper === 'ASC' || upper === 'DESC') return upper;
  }
  throw new InvalidQueryError(`Invalid sort direction "${String(dir)}"`);
}

const CARD_META_GROUP_COLUMNS: Record<string, string> = {
  _realm: 'm.realm_url',
  realm: 'm.realm_url',
  _cardType: "(m.search_doc ->> '_cardType')",
  cardType: "(m.search_doc ->> '_cardType')",
  primaryType: '(m.types ->> 0)',
  primary_type: '(m.types ->> 0)',
  type: 'm.type',
};

function readPath(obj: unknown, path: string): unknown {
  let cur: any = obj;
  for (let seg of path.split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[seg];
  }
  return cur;
}

/**
 * Evaluates `query.let` bindings in parallel and substitutes `"$name"` (list)
 * and `"$name.path"` (scalar) references throughout `query.filter`.
 */
export async function resolveLetBindings(
  query: Query,
  runBinding: (
    bindingQuery: Query,
    bindingName?: string,
  ) => Promise<Array<{ url: string; search_doc?: Record<string, unknown> }>>,
): Promise<Query> {
  let bindings = query.let;
  if (!bindings || Object.keys(bindings).length === 0) {
    return query;
  }
  let entries = Object.entries(bindings);
  if (entries.length > MAX_LET_BINDINGS) {
    throw new InvalidQueryError(
      `let supports at most ${MAX_LET_BINDINGS} bindings (got ${entries.length})`,
    );
  }

  let resolved = new Map<string, unknown>();
  await Promise.all(
    entries.map(async ([name, spec]: [string, LetBinding]) => {
      if (!name.startsWith('$') || name.length < 2) {
        throw new InvalidQueryError(
          `let binding "${name}" must start with "$"`,
        );
      }
      if (spec.from.let) {
        throw new InvalidQueryError(
          `let binding "${name}" cannot declare nested let bindings`,
        );
      }
      let pageSize = spec.one
        ? 1
        : Math.max(1, Math.min(spec.from.page?.size ?? 1000, MAX_LET_ROWS));
      let rows = await runBinding(
        {
          ...spec.from,
          page: { ...spec.from.page, size: pageSize },
        },
        name,
      );
      if (spec.one) {
        let first = rows[0];
        resolved.set(
          name,
          first ? { id: first.url, ...(first.search_doc ?? {}) } : null,
        );
      } else {
        let vals: unknown[] = [];
        for (let r of rows) {
          let v = spec.select
            ? spec.select === 'id'
              ? (readPath(r.search_doc, 'id') ?? r.url.replace(/\.json$/i, ''))
              : readPath(r.search_doc, spec.select)
            : r.url.replace(/\.json$/i, '');
          if (Array.isArray(v)) {
            vals.push(...v.filter((x) => x != null));
          } else if (v != null) {
            vals.push(v);
          }
        }
        resolved.set(name, [...new Set(vals)]);
      }
    }),
  );

  let substituteExpression = (expr: string): string => {
    return expr.replace(
      /(\$[A-Za-z_][A-Za-z0-9_]*)(?:\.([A-Za-z0-9_.]+))?/g,
      (match, head: string, tail: string | undefined) => {
        if (!resolved.has(head)) return match;
        let val = tail
          ? readPath(resolved.get(head), tail)
          : resolved.get(head);
        if (val === undefined || val === null) return 'null';
        if (Array.isArray(val) || typeof val === 'object') {
          throw new InvalidQueryError(
            `let binding "${match}" resolved to a non-scalar value and cannot be interpolated into a BXL scalar expression`,
          );
        }
        if (typeof val === 'number' || typeof val === 'boolean') {
          return String(val);
        }
        return JSON.stringify(val);
      },
    );
  };

  let substitute = (node: unknown, parentKey?: string): unknown => {
    if (typeof node === 'string') {
      if (parentKey === 'expression' || parentKey === '$bxl') {
        return substituteExpression(node);
      }
      if (node.startsWith('$')) {
        if (resolved.has(node)) {
          return resolved.get(node);
        }
        let dot = node.indexOf('.');
        if (dot > 1) {
          let head = node.slice(0, dot);
          let tail = node.slice(dot + 1);
          if (resolved.has(head)) {
            let val = readPath(resolved.get(head), tail);
            return val === undefined ? null : val;
          }
        }
      }
      return node;
    }
    if (Array.isArray(node)) {
      return node.map((item) => substitute(item));
    }
    if (node && typeof node === 'object') {
      let out: Record<string, unknown> = {};
      for (let [k, v] of Object.entries(node)) {
        out[k] = substitute(v, k);
      }
      return out;
    }
    return node;
  };

  let { let: _stripped, ...rest } = query;
  return {
    ...rest,
    ...(rest.filter
      ? { filter: substitute(rest.filter) as Query['filter'] }
      : {}),
    ...(rest.sort ? { sort: substitute(rest.sort) as Query['sort'] } : {}),
  } as Query;
}

export function isAlgebraicPlanQuery(query: Query): boolean {
  if (query.collapse) return true;
  if (Array.isArray(query.sort)) {
    return query.sort.some(
      (s) => 'expression' in s || 'blend' in s || 'near' in s,
    );
  }
  return false;
}

function parseNearVector(raw: unknown): number[] | null {
  let candidate = raw;
  if (
    candidate &&
    typeof candidate === 'object' &&
    !Array.isArray(candidate) &&
    'vector' in candidate
  ) {
    candidate = (candidate as Record<string, unknown>).vector;
  }
  if (Array.isArray(candidate)) {
    if (candidate.length === 0 || candidate.length > MAX_NEAR_DIMS) return null;
    let nums = candidate.map((x) => Number(x));
    return nums.every((n) => Number.isFinite(n)) ? nums : null;
  }
  if (typeof candidate === 'string' && candidate.startsWith('vec:[')) {
    try {
      let arr = JSON.parse(candidate.slice(4));
      if (Array.isArray(arr) && arr.length > 0 && arr.length <= MAX_NEAR_DIMS) {
        let nums = arr.map((x) => Number(x));
        if (nums.every((n) => Number.isFinite(n))) return nums;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function extractLetVectorRef(
  raw: unknown,
): LetVectorRef['__letVectorRef'] | null {
  if (isLetVectorRef(raw)) return raw.__letVectorRef;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    let vec = (raw as Record<string, unknown>).vector;
    if (isLetVectorRef(vec)) return vec.__letVectorRef;
  }
  return null;
}

function nearDistanceSql(
  by: string,
  rawNear: unknown,
  alias: string,
  values: unknown[],
  nearJoins?: string[],
  realmUrl?: string,
): string {
  let fieldPath = by.replace(/^item\./, '');
  let model =
    rawNear &&
    typeof rawNear === 'object' &&
    !Array.isArray(rawNear) &&
    typeof (rawNear as Record<string, unknown>).model === 'string' &&
    ((rawNear as Record<string, unknown>).model as string).length > 0
      ? ((rawNear as Record<string, unknown>).model as string)
      : 'default';
  let vecRef = extractLetVectorRef(rawNear);
  if (vecRef) {
    if (realmUrl && vecRef.realmUrl !== realmUrl) {
      throw new InvalidQueryError(
        'near vector reference cannot cross realm boundaries',
      );
    }
    values.push(
      vecRef.realmUrl,
      vecRef.url,
      vecRef.fieldPath,
      fieldPath,
      model,
    );
    let rParam = `$${values.length - 4}::text`;
    let uParam = `$${values.length - 3}::text`;
    let refFpParam = `$${values.length - 2}::text`;
    let fpParam = `$${values.length - 1}::text`;
    let modelParam = `$${values.length}::text`;
    if (nearJoins) {
      let idx = nearJoins.length;
      let refAlias = `_ce_ref_${idx}`;
      let ceAlias = `_ce_${idx}`;
      nearJoins.push(
        `LEFT JOIN card_embeddings AS ${refAlias} ON ${refAlias}.realm_url = ${rParam} AND ${refAlias}.url = ${uParam} AND ${refAlias}.type = 'instance' AND ${refAlias}.field_path = ${refFpParam} AND ${refAlias}.model = ${modelParam} AND ${refAlias}.vec_pg IS NOT NULL`,
      );
      nearJoins.push(
        `LEFT JOIN card_embeddings AS ${ceAlias} ON ${ceAlias}.realm_url = ${alias}.realm_url AND ${ceAlias}.url = ${alias}.url AND ${ceAlias}.type = ${alias}.type AND ${ceAlias}.field_path = ${fpParam} AND ${ceAlias}.model = ${modelParam} AND ${ceAlias}.dims = ${refAlias}.dims AND ${ceAlias}.vec_pg IS NOT NULL`,
      );
      return `cosine_distance(${ceAlias}.vec_pg, ${refAlias}.vec_pg)::double precision`;
    }
    return `(SELECT cosine_distance(ce.vec_pg, ce_ref.vec_pg)::double precision FROM card_embeddings AS ce JOIN card_embeddings AS ce_ref ON ce_ref.realm_url = ${rParam} AND ce_ref.url = ${uParam} AND ce_ref.type = 'instance' AND ce_ref.field_path = ${refFpParam} AND ce_ref.model = ${modelParam} AND ce_ref.vec_pg IS NOT NULL WHERE ce.realm_url = ${alias}.realm_url AND ce.url = ${alias}.url AND ce.type = ${alias}.type AND ce.field_path = ${fpParam} AND ce.model = ${modelParam} AND ce.dims = ce_ref.dims AND ce.vec_pg IS NOT NULL LIMIT 1)`;
  }
  let vec = parseNearVector(rawNear);
  if (!vec) {
    return 'NULL::double precision';
  }
  values.push(JSON.stringify(vec));
  let vecParam = `boxel_query_vector($${values.length}::text)`;
  values.push(fieldPath);
  let fpParam = `$${values.length}::text`;
  values.push(model);
  let modelParam = `$${values.length}::text`;
  if (nearJoins) {
    // Non-correlated LEFT JOIN against `card_embeddings` (keyed on PK
    // `(realm_url, url, type, field_path, model)`) so Postgres executes a
    // single hash/merge join instead of N correlated subqueries per row.
    let ceAlias = `_ce_${nearJoins.length}`;
    nearJoins.push(
      `LEFT JOIN card_embeddings AS ${ceAlias} ON ${ceAlias}.realm_url = ${alias}.realm_url AND ${ceAlias}.url = ${alias}.url AND ${ceAlias}.type = ${alias}.type AND ${ceAlias}.field_path = ${fpParam} AND ${ceAlias}.model = ${modelParam} AND ${ceAlias}.dims = ${vec.length} AND ${ceAlias}.vec_pg IS NOT NULL`,
    );
    return `cosine_distance(${ceAlias}.vec_pg, ${vecParam})::double precision`;
  }
  return `(SELECT cosine_distance(ce.vec_pg, ${vecParam})::double precision FROM card_embeddings AS ce WHERE ce.realm_url = ${alias}.realm_url AND ce.url = ${alias}.url AND ce.type = ${alias}.type AND ce.field_path = ${fpParam} AND ce.model = ${modelParam} AND ce.dims = ${vec.length} AND ce.vec_pg IS NOT NULL LIMIT 1)`;
}

function fieldSortExpr(
  by: string,
  alias: string,
  values: unknown[],
  numColMap?: ReadonlyMap<string, string>,
): string {
  let clean = by.replace(/^item\./, '');
  if (clean === 'lastModified') return `${alias}.last_modified`;
  if (clean === 'createdAt') return `${alias}.resource_created_at`;
  if (clean === 'cardURL') return `${alias}.url COLLATE "POSIX"`;
  if (clean === '_title') return `(${alias}.search_doc ->> '_title')`;
  let mapped = numColMap?.get(clean);
  if (mapped) return `${alias}.${mapped}`;
  let segments = clean.replace(/^\./, '').split('.').filter(Boolean);
  values.push(segments);
  let p = `$${values.length}::text[]`;
  return `(CASE WHEN jsonb_typeof(${alias}.search_doc #> ${p}) = 'number' THEN (${alias}.search_doc #>> ${p})::double precision WHEN jsonb_typeof(${alias}.search_doc #> ${p}) = 'string' AND (${alias}.search_doc #>> ${p}) ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' THEN EXTRACT(EPOCH FROM (${alias}.search_doc #>> ${p})::timestamptz) ELSE NULL END)`;
}

function buildScoredSelectAndOrder(
  sort: Query['sort'],
  alias: string,
  values: unknown[],
  includeExplain = false,
  numColMap?: ReadonlyMap<string, string>,
  realmUrl?: string,
): {
  scoreCols: string[];
  orderBy: string;
  hasExplain: boolean;
  nearJoins: string[];
} {
  if (!sort || sort.length === 0) {
    return {
      scoreCols: [],
      orderBy: `${alias}.url COLLATE "POSIX" ASC`,
      hasExplain: false,
      nearJoins: [],
    };
  }
  if (sort.length > MAX_SORT_ENTRIES) {
    throw new InvalidQueryError(
      `sort supports at most ${MAX_SORT_ENTRIES} entries`,
    );
  }
  let scoreCols: string[] = [];
  let parts: string[] = [];
  let nearJoins: string[] = [];
  let hasExplain = false;
  let idx = 0;
  for (let entry of sort) {
    let colName = `_ord_${idx++}`;
    if ('blend' in entry) {
      let b = entry as BlendSortExpression;
      if (b.blend.length > MAX_BLEND_SIGNALS) {
        throw new InvalidQueryError(
          `blend supports at most ${MAX_BLEND_SIGNALS} signals`,
        );
      }
      let method = b.method ?? 'rrf';
      let k = b.k ?? DEFAULT_RRF_K;
      if (typeof k !== 'number' || !Number.isFinite(k) || k <= 0) {
        throw new InvalidQueryError(
          `blend.k must be a finite positive number, got ${JSON.stringify(k)}`,
        );
      }
      let dir = safeDirection(b.direction, 'DESC');
      let explainSignalExprs: string[] = [];
      let terms = b.blend.map((sig) => {
        let w = sig.weight ?? 1;
        if (typeof w !== 'number' || !Number.isFinite(w)) {
          throw new InvalidQueryError(
            `blend[].weight must be a finite number, got ${JSON.stringify(w)}`,
          );
        }
        let sigWithNear = sig as BlendSortExpression['blend'][number] & {
          near?: unknown;
        };
        let sigDir = safeDirection(
          sig.direction,
          sigWithNear.near !== undefined ? 'ASC' : 'DESC',
        );
        let sigExpr =
          sigWithNear.near !== undefined
            ? nearDistanceSql(
                sig.by ?? 'embedding',
                sigWithNear.near,
                'm',
                values,
                nearJoins,
                realmUrl,
              )
            : sig.expression
              ? compileScoreExpressionSql(
                  sig.expression,
                  'm',
                  values,
                  numColMap,
                )
              : fieldSortExpr(sig.by ?? 'lastModified', 'm', values, numColMap);
        values.push(w);
        let wParam = `$${values.length}::double precision`;
        let rankExpr = `RANK() OVER (ORDER BY ${sigExpr} ${sigDir} NULLS LAST)`;
        if (includeExplain && !hasExplain) {
          explainSignalExprs.push(
            `jsonb_build_object('rank', ${rankExpr}, 'weight', ${wParam})`,
          );
        }
        if (method === 'weighted') {
          return `(${wParam} * COALESCE(${sigExpr}, 0))`;
        }
        values.push(k);
        let kParam = `$${values.length}::double precision`;
        return `(${wParam} / (${kParam} + ${rankExpr}))`;
      });
      scoreCols.push(`(${terms.join(' + ')}) AS ${colName}`);
      if (includeExplain && !hasExplain) {
        values.push(k);
        let kExplainParam = `$${values.length}::double precision`;
        scoreCols.push(
          `jsonb_build_object('k', ${kExplainParam}, 'signals', jsonb_build_array(${explainSignalExprs.join(', ')})) AS _explain`,
        );
        hasExplain = true;
      }
      parts.push(`${alias}.${colName} ${dir} NULLS LAST`);
    } else if ('expression' in entry) {
      let e = entry as ExpressionSortExpression;
      let dir = safeDirection(e.direction, 'DESC');
      let exprSql: string;
      let savedValuesLen = values.length;
      try {
        exprSql = compileScoreExpressionSql(
          e.expression,
          'm',
          values,
          numColMap,
        );
      } catch {
        // Restore `values` so a partially-parsed expression never leaves
        // orphaned `$N` bind parameters behind.
        values.length = savedValuesLen;
        // Complex rerank expressions (e.g. compare/stats formulas) degrade
        // gracefully to NULL so downstream sort keys still order the results.
        exprSql = 'NULL::double precision';
      }
      scoreCols.push(`${exprSql} AS ${colName}`);
      parts.push(`${alias}.${colName} ${dir} NULLS LAST`);
    } else if ('near' in entry) {
      let nearEntry = entry as {
        by?: string;
        near?: unknown;
        direction?: 'asc' | 'desc';
      };
      let dir = safeDirection(nearEntry.direction, 'ASC');
      let distExpr = nearDistanceSql(
        nearEntry.by ?? 'embedding',
        nearEntry.near,
        'm',
        values,
        nearJoins,
        realmUrl,
      );
      scoreCols.push(`${distExpr} AS ${colName}`);
      parts.push(`${alias}.${colName} ${dir} NULLS LAST`);
    } else {
      let dir = safeDirection(entry.direction, 'ASC');
      let colExpr = fieldSortExpr(entry.by, 'm', values, numColMap);
      scoreCols.push(`${colExpr} AS ${colName}`);
      parts.push(`${alias}.${colName} ${dir} NULLS LAST`);
    }
  }
  parts.push(`${alias}.url COLLATE "POSIX" ASC`);
  return { scoreCols, orderBy: parts.join(', '), hasExplain, nearJoins };
}

function groupExpressionForCollapse(
  collapse: CollapseSpec,
  values: unknown[],
  txtColMap?: ReadonlyMap<string, string>,
): string {
  if (Object.hasOwn(CARD_META_GROUP_COLUMNS, collapse.by)) {
    return CARD_META_GROUP_COLUMNS[collapse.by].replace(/\bm\./g, 's.');
  }
  let clean = collapse.by.replace(/^\./, '');
  let mapped = txtColMap?.get(clean);
  if (mapped) {
    return `s.${mapped}`;
  }
  let segments = clean.split('.').filter(Boolean);
  values.push(segments);
  return `(s.search_doc #>> $${values.length}::text[])`;
}

const RESERVED_SORT_FIELDS = new Set([
  'lastModified',
  'createdAt',
  'cardURL',
  '_title',
]);

/**
 * Extracts all numeric field paths referenced by `query.sort` (blend/expression/by)
 * and the optional text field path referenced by `query.collapse.by`.
 * Returns `null` if any sort entry uses a construct that requires `search_doc`
 * directly (e.g., `_title`, `DAYS(...)`, or boolean `IF(field, ...)`).
 */
function collectBivAlgebraicFields(query: Query): {
  numPaths: string[];
  txtPaths: string[];
} | null {
  let numPaths = new Set<string>();
  let txtPaths = new Set<string>();

  let collectFromExpr = (expr: string): boolean => {
    try {
      let toks = tokenizeScore(expr);
      for (let i = 0; i < toks.length; i++) {
        let t = toks[i];
        if (t.kind !== 'ident') continue;
        let nextTok = toks[i + 1];
        if (nextTok?.kind === 'lparen') {
          let fn = t.value.toUpperCase();
          // `DAYS` / `IF` inspect dates or booleans on `search_doc`.
          if (fn === 'DAYS' || fn === 'IF') return false;
          continue;
        }
        let clean = t.value.replace(/^\./, '');
        if (!clean || RESERVED_SORT_FIELDS.has(clean)) return false;
        numPaths.add(clean);
      }
      return true;
    } catch {
      return false;
    }
  };

  for (let entry of query.sort ?? []) {
    if ('blend' in entry) {
      for (let sig of (entry as BlendSortExpression).blend) {
        let sigWithNear = sig as BlendSortExpression['blend'][number] & {
          near?: unknown;
        };
        if (sigWithNear.near !== undefined) continue;
        if (sig.expression) {
          if (!collectFromExpr(sig.expression)) return null;
        } else {
          let by = (sig.by ?? 'lastModified').replace(/^item\./, '');
          if (by === '_title') return null;
          if (!RESERVED_SORT_FIELDS.has(by)) numPaths.add(by);
        }
      }
    } else if ('expression' in entry) {
      if (!collectFromExpr((entry as ExpressionSortExpression).expression)) {
        return null;
      }
    } else if ('near' in entry) {
      continue;
    } else {
      let by = entry.by.replace(/^item\./, '');
      if (by === '_title') return null;
      if (!RESERVED_SORT_FIELDS.has(by)) numPaths.add(by);
    }
  }

  if (query.collapse) {
    if (Object.hasOwn(CARD_META_GROUP_COLUMNS, query.collapse.by)) {
      if (
        query.collapse.by === '_cardType' ||
        query.collapse.by === 'cardType' ||
        query.collapse.by === 'primaryType' ||
        query.collapse.by === 'primary_type'
      ) {
        return null;
      }
    } else {
      let clean = query.collapse.by.replace(/^\./, '');
      if (!clean) return null;
      txtPaths.add(clean);
    }
  }

  return {
    numPaths: Array.from(numPaths),
    txtPaths: Array.from(txtPaths),
  };
}

/**
 * Executes a Postgres query using `collapse` and/or `blend` / `expression`
 * sort in one composable CTE statement, returning the ordered page rows and
 * exact total count (post-collapse when `collapse` is set).
 */
export async function executeAlgebraicPlanPostgres(
  dbAdapter: DBAdapter,
  selectColumnsSql: string,
  fromAndWhereSql: string,
  baseValues: unknown[],
  query: Query,
  prerenderedTable = 'prerendered_html',
  realmUrl?: string,
  includeErrors = false,
  sourceTableOverride?: string,
  instanceErrorState: 'index' | 'effective' = 'effective',
  hasCardUrls = false,
  entryType: 'instance' | 'file' | 'all' = 'instance',
): Promise<{ rows: Record<string, unknown>[]; total: number }> {
  let pageSize = query.page?.size;
  let pageNumber = query.page?.number ?? 0;
  if (
    pageSize !== undefined &&
    (!Number.isFinite(Number(pageSize)) || Number(pageSize) < 0)
  ) {
    throw new InvalidQueryError(
      `page.size must be a finite non-negative number`,
    );
  }
  if (!Number.isFinite(Number(pageNumber)) || Number(pageNumber) < 0) {
    throw new InvalidQueryError(
      `page.number must be a finite non-negative number`,
    );
  }
  let flooredPageSize =
    pageSize !== undefined ? Math.max(0, Math.floor(Number(pageSize))) : null;
  let limitSql =
    flooredPageSize !== null
      ? `LIMIT ${flooredPageSize} OFFSET ${Math.max(0, Math.floor(Number(pageNumber)) * flooredPageSize)}`
      : '';

  let scoreColNames: string[] = [];
  for (let i = 0; i < (query.sort?.length ?? 0); i++) {
    scoreColNames.push(`_ord_${i}`);
  }
  let sourceTable = sourceTableOverride;
  if (!sourceTable) {
    let sourceTableMatch = /\bFROM\s+([a-zA-Z0-9_."]+)\s+AS\s+i\b/i.exec(
      fromAndWhereSql,
    );
    sourceTable = sourceTableMatch?.[1] ?? 'boxel_index';
  }

  // Narrow `card_meta` + `boxel_index_values` fast path: when the filter and
  // sort/collapse fields are all satisfied by Index-Only Scans on
  // `boxel_index_values`, score and page strictly over narrow rows and
  // late-join `boxel_index` only for the winning page rows.
  let bivPlan =
    realmUrl &&
    sourceTable === 'boxel_index' &&
    entryType !== 'file' &&
    !hasCardUrls
      ? await (async () => {
          let fields = collectBivAlgebraicFields(query);
          if (!fields) return null;
          // Dates are stored as text. The numeric projection would rank all
          // dates equally, so use the JSON timestamp expression for that case.
          let sortPaths = await Promise.all(
            fields.numPaths.map((path) =>
              lookupBivSortPath(dbAdapter, realmUrl, path),
            ),
          );
          if (sortPaths.some((path) => path?.kind !== 'num')) return null;
          let bivValues: unknown[] = [];
          let res = await tryBuildBivMatchedCte(
            dbAdapter,
            realmUrl,
            query.filter,
            fields.numPaths,
            fields.txtPaths,
            bivValues,
            includeErrors,
            instanceErrorState,
            hasCardUrls,
            entryType,
          );
          return res ? { ...res, values: bivValues } : null;
        })()
      : null;

  let values = bivPlan ? bivPlan.values : [...baseValues];
  let { scoreCols, orderBy, hasExplain, nearJoins } = buildScoredSelectAndOrder(
    query.sort,
    's',
    values,
    Boolean(query.explain),
    bivPlan?.numColAlias,
    realmUrl,
  );

  let distinctClause = hasOuterMultiRowJoin(fromAndWhereSql)
    ? 'DISTINCT ON (i.url, i.type) '
    : '';

  // Slim matched CTE: never drag multi-KB TOASTed `pristine_doc`, `error_doc`,
  // or `generation` through window sorts (`RANK() OVER`, `ROW_NUMBER() OVER`).
  // Late-materialize them by primary key ONLY for the winning page rows.
  let baseCte = bivPlan
    ? bivPlan.cteSql
    : `matched AS (SELECT ${distinctClause}i.url, i.type, i.realm_url, i.search_doc${query.collapse ? ', i.types' : ''}, i.last_modified, i.resource_created_at ${fromAndWhereSql})`;
  let matchedAlias = bivPlan ? 'matched_cards' : 'matched';
  let collapseTxtCol =
    bivPlan && query.collapse
      ? bivPlan.txtColAlias.get(query.collapse.by.replace(/^\./, ''))
      : undefined;
  let scoredBaseCols = query.collapse
    ? bivPlan
      ? `m.url, m.type, m.realm_url, m.last_modified, m.resource_created_at${collapseTxtCol ? `, m.${collapseTxtCol}` : ''}`
      : 'm.url, m.type, m.realm_url, m.search_doc, m.types, m.last_modified, m.resource_created_at'
    : 'm.url, m.type, m.realm_url';
  let nearJoinSql = nearJoins.length ? ` ${nearJoins.join(' ')}` : '';
  let scoredCte = `scored AS (SELECT ${scoredBaseCols}${scoreCols.length ? `, ${scoreCols.join(', ')}` : ''} FROM ${matchedAlias} AS m${nearJoinSql})`;

  let finalCte: string;
  if (query.collapse) {
    let perGroup = Math.max(
      1,
      Math.min(
        MAX_COLLAPSE_PER_GROUP,
        Math.floor(query.collapse.perGroup ?? 1),
      ),
    );
    let groupExpr = groupExpressionForCollapse(
      query.collapse,
      values,
      bivPlan?.txtColAlias,
    );
    finalCte = `ranked AS (SELECT s.*, ROW_NUMBER() OVER (PARTITION BY ${groupExpr} ORDER BY ${orderBy}) AS _grp_rn FROM scored AS s), final_set AS (SELECT * FROM ranked WHERE _grp_rn <= ${perGroup})`;
  } else {
    finalCte = `final_set AS (SELECT s.* FROM scored AS s)`;
  }

  let pagedCols = [
    's.url',
    's.type',
    's.realm_url',
    ...scoreColNames.map((c) => `s.${c}`),
    ...(hasExplain ? ['s._explain'] : []),
    'COUNT(*) OVER ()::int AS _total_count',
  ].join(', ');
  let pagedCte = `paged AS (SELECT ${pagedCols} FROM final_set AS s ORDER BY ${orderBy} ${limitSql})`;
  let pagedOrderBy = orderBy.replace(/\bs\./g, 'p.');
  let effectiveSelect = hasExplain
    ? `${selectColumnsSql}, p._explain, p._total_count`
    : `${selectColumnsSql}, p._total_count`;

  let latePhJoin = /\bph\./.test(selectColumnsSql)
    ? ` LEFT JOIN ${prerenderedTable} AS ph ON ph.url = p.url AND ph.realm_url = p.realm_url AND ph.type = p.type`
    : '';
  let dataSql = `WITH ${baseCte}, ${scoredCte}, ${finalCte}, ${pagedCte} SELECT ${effectiveSelect} FROM paged AS p JOIN ${sourceTable} AS m ON m.url = p.url AND m.realm_url = p.realm_url AND m.type = p.type${latePhJoin} ORDER BY ${pagedOrderBy}`;

  let t0 = performance.now();
  let rawRows = (await dbAdapter.execute(dataSql, {
    bind: values as any[],
  })) as Record<string, unknown>[];
  let durationMs = performance.now() - t0;

  let total: number;
  if (rawRows.length > 0) {
    total = Number(rawRows[0]._total_count ?? 0);
    for (let r of rawRows) {
      delete r._total_count;
    }
  } else if (pageNumber > 0 || flooredPageSize === 0) {
    let countSql = `WITH ${baseCte}, ${scoredCte}, ${finalCte} SELECT COUNT(*)::int AS total FROM final_set`;
    let countRows = await dbAdapter.execute(countSql, {
      bind: values as any[],
    });
    total = Number((countRows[0] as { total: number })?.total ?? 0);
  } else {
    total = 0;
  }

  recordQueryPlanObservation({
    kind: 'algebraic',
    sql: dataSql,
    durationMs,
    rowCount: rawRows.length,
    totalCount: total,
  });

  return {
    rows: rawRows,
    total,
  };
}

function compileLogEntryFilter(
  filter: unknown,
  values: unknown[],
): string | null {
  if (!filter || typeof filter !== 'object' || Array.isArray(filter)) {
    return null;
  }
  let rec = filter as Record<string, unknown>;
  if (Array.isArray(rec.every)) {
    let parts = rec.every
      .map((c) => compileLogEntryFilter(c, values))
      .filter((s): s is string => Boolean(s));
    return parts.length ? `(${parts.join(' AND ')})` : null;
  }
  if (Array.isArray(rec.any)) {
    let parts = rec.any
      .map((c) => compileLogEntryFilter(c, values))
      .filter((s): s is string => Boolean(s));
    return parts.length ? `(${parts.join(' OR ')})` : null;
  }
  if (rec.not) {
    let inner = compileLogEntryFilter(rec.not, values);
    return inner ? `(NOT (${inner}))` : null;
  }
  if (rec.eq && typeof rec.eq === 'object' && !Array.isArray(rec.eq)) {
    let conds: string[] = [];
    for (let [path, val] of Object.entries(rec.eq as Record<string, unknown>)) {
      if (path === 'actor') {
        values.push(String(val));
        conds.push(`actor = $${values.length}::text`);
      } else {
        let segs = path.split('.').filter(Boolean);
        values.push(segs);
        let pParam = `$${values.length}::text[]`;
        if (val === null) {
          conds.push(`(entry #>> ${pParam}) IS NULL`);
        } else {
          values.push(String(val));
          conds.push(`(entry #>> ${pParam}) = $${values.length}::text`);
        }
      }
    }
    return conds.length ? `(${conds.join(' AND ')})` : null;
  }
  if (rec.in && typeof rec.in === 'object' && !Array.isArray(rec.in)) {
    let conds: string[] = [];
    for (let [path, arr] of Object.entries(rec.in as Record<string, unknown>)) {
      if (!Array.isArray(arr) || arr.length === 0) {
        conds.push('FALSE');
        continue;
      }
      let strVals = arr.map((v) => String(v));
      if (path === 'actor') {
        values.push(strVals);
        conds.push(`actor = ANY($${values.length}::text[])`);
      } else {
        let segs = path.split('.').filter(Boolean);
        values.push(segs);
        let pParam = `$${values.length}::text[]`;
        values.push(strVals);
        conds.push(`(entry #>> ${pParam}) = ANY($${values.length}::text[])`);
      }
    }
    return conds.length ? `(${conds.join(' AND ')})` : null;
  }
  return null;
}

/**
 * Evaluates a `let` binding whose `from` targets `log` / `logs` against
 * Postgres `boxel_log_lines`, strictly scoped by `realm_url`.
 */
export async function executeLogLetBindingPostgres(
  dbAdapter: DBAdapter,
  realmURL: URL,
  from: LetBinding['from'],
): Promise<Array<{ url: string; search_doc?: Record<string, unknown> }>> {
  let values: unknown[] = [realmURL.href];
  let conds: string[] = ['realm_url = $1'];
  let resolveUrl = (raw: string) => {
    try {
      return new URL(raw, realmURL).href;
    } catch {
      return raw;
    }
  };
  if (typeof from.log === 'string') {
    values.push(resolveUrl(from.log));
    conds.push(`url = $${values.length}::text`);
  } else if (Array.isArray(from.logs)) {
    let urls = from.logs.map(resolveUrl);
    if (urls.length === 0) return [];
    values.push(urls);
    conds.push(`url = ANY($${values.length}::text[])`);
  } else if (
    from.logs &&
    typeof from.logs === 'object' &&
    'under' in from.logs
  ) {
    let prefix = resolveUrl(from.logs.under);
    values.push(`${prefix.replace(/[%_\\]/g, '\\$&')}%`);
    conds.push(`url LIKE $${values.length}::text ESCAPE '\\'`);
  }
  if (from.filter) {
    let filterSql = compileLogEntryFilter(from.filter, values);
    if (filterSql) conds.push(filterSql);
  }
  let limit = Math.max(
    1,
    Math.min(Number(from.page?.size ?? MAX_LET_ROWS), MAX_LET_ROWS),
  );
  let sql = `SELECT url, entry AS search_doc FROM boxel_log_lines WHERE ${conds.join(' AND ')} ORDER BY at DESC NULLS LAST, line_no DESC LIMIT ${limit}`;
  let rows = (await dbAdapter.execute(sql, {
    bind: values as any[],
  })) as Array<{
    url: string;
    search_doc?: Record<string, unknown>;
  }>;
  return rows;
}
