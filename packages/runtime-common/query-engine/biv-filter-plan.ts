// Narrow `card_meta` + `boxel_index_values` filter & projection CTE builder.
//
// Compiles a conjunctive filter (`type` + `every` of `eq` / `in` / `range` /
// `exists` / `not(eq)`) into pure Index-Only Scans over `card_meta` and
// `boxel_index_values` (`idx_biv_realm_path_num` and
// `boxel_index_values_realm_path_txt_idx`) — zero `boxel_index.search_doc`
// heap/TOAST reads.
//
// Shared by:
//   - `plan-operators.ts` (`tryExecuteBivAlgebraicPlanPostgres`) for fast
//     `sort.blend` / `sort.expression` / `collapse` over narrow numeric/text
//     columns with late PK join to `boxel_index` only for winning page rows.
//   - `facets-card-meta.ts` (`executeFacetsPostgres`) so filtered facet queries
//     stay on `boxel_index_values` instead of falling back to `boxel_index`.
//
// Any unsupported filter operator (`any`, `matches`, `text`, `near`, `links`,
// `pattern`, `contains`, `not` of non-`eq`, etc.) or unindexed path returns
// `null` cleanly so callers fall back to the full `boxel_index` executor.

import type { DBAdapter } from '../index.ts';
import type { CodeRef } from '../code-ref.ts';
import type { Filter } from '../query.ts';
import { ungatedRenderErrorSQL } from '../error.ts';
import {
  BIV_CARDS_JOIN_SQL,
  lookupBivPathIds,
  lookupBivRealmId,
  probeBivTxtSelectivity,
  resolveConcretePrimaryTypes,
} from './biv-catalog.ts';

const SAFE_PATH_RE = /^[A-Za-z_][A-Za-z0-9_.]*$/;
const BIV_MAX_DEPTH = 6;
const BIV_MAX_TXT_LEN = 512;
const RESERVED_PATHS = new Set([
  'id',
  '_cardType',
  'cardType',
  'primaryType',
  'primary_type',
  '_type',
  '_realm',
  'realm',
  'lastModified',
  'resourceCreatedAt',
  '_isCardInstanceFile',
]);

export interface BivFilterPredicates {
  typeRefs: CodeRef[];
  eqTxt: Array<{ path: string; value: string }>;
  eqNum: Array<{ path: string; value: number }>;
  inTxt: Array<{ path: string; values: string[] }>;
  inNum: Array<{ path: string; values: number[] }>;
  rangeNum: Array<{
    path: string;
    gte?: number;
    gt?: number;
    lte?: number;
    lt?: number;
  }>;
  rangeTxt: Array<{
    path: string;
    gte?: string;
    gt?: string;
    lte?: string;
    lt?: string;
  }>;
  existsPaths: string[];
  notEqTxt: Array<{ path: string; value: string }>;
  notEqNum: Array<{ path: string; value: number }>;
}

function isSimplePath(path: string): boolean {
  if (!SAFE_PATH_RE.test(path) || RESERVED_PATHS.has(path)) return false;
  // `extract_search_doc_values` stops indexing beyond depth 6; deeper paths
  // must fall back to exact `boxel_index` JSONB evaluation.
  return path.split('.').length <= BIV_MAX_DEPTH;
}

function isExactBivText(val: string): boolean {
  // `boxel_index_values.txt` stores `left(val, 512)`. Any `< 512`-char literal
  // cannot collide with a truncated 512-char entry; `>= 512`-char literals
  // must fall back to exact `boxel_index` evaluation.
  return val.length < BIV_MAX_TXT_LEN;
}

function isCodeRef(v: unknown): v is CodeRef {
  return (
    Boolean(v) &&
    typeof v === 'object' &&
    typeof (v as Record<string, unknown>).module === 'string' &&
    typeof (v as Record<string, unknown>).name === 'string'
  );
}

/**
 * Extracts a flat conjunction of `boxel_index_values`-compatible leaf
 * predicates from a `Filter`. Returns `null` if any node requires the full
 * `boxel_index` engine.
 */
export function extractBivFilterPredicates(
  filter: Filter | undefined,
): BivFilterPredicates | null {
  let out: BivFilterPredicates = {
    typeRefs: [],
    eqTxt: [],
    eqNum: [],
    inTxt: [],
    inNum: [],
    rangeNum: [],
    rangeTxt: [],
    existsPaths: [],
    notEqTxt: [],
    notEqNum: [],
  };
  if (!filter) return out;

  let visit = (node: unknown): boolean => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
    let rec = node as Record<string, unknown>;
    let keys = Object.keys(rec);
    if (keys.length === 0) return true;

    // Allowed wrapper keys alongside an operator: `on` (type scope).
    if ('on' in rec) {
      if (!isCodeRef(rec.on)) return false;
      out.typeRefs.push(rec.on);
    }

    if ('type' in rec) {
      if (!isCodeRef(rec.type)) return false;
      out.typeRefs.push(rec.type);
      return keys.every((k) => k === 'type' || k === 'on');
    }
    if ('every' in rec) {
      if (!Array.isArray(rec.every)) return false;
      if (!keys.every((k) => k === 'every' || k === 'on')) return false;
      return rec.every.every(visit);
    }
    if ('eq' in rec) {
      if (!keys.every((k) => k === 'eq' || k === 'on')) return false;
      let eq = rec.eq;
      if (!eq || typeof eq !== 'object' || Array.isArray(eq)) return false;
      for (let [path, val] of Object.entries(eq as Record<string, unknown>)) {
        if (!isSimplePath(path)) return false;
        if (typeof val === 'number' && Number.isFinite(val)) {
          out.eqNum.push({ path, value: val });
        } else if (typeof val === 'string') {
          if (!isExactBivText(val)) return false;
          out.eqTxt.push({ path, value: val });
        } else if (typeof val === 'boolean') {
          out.eqTxt.push({ path, value: val ? 'true' : 'false' });
        } else {
          return false;
        }
      }
      return true;
    }
    if ('in' in rec) {
      if (!keys.every((k) => k === 'in' || k === 'on')) return false;
      let inObj = rec.in;
      if (!inObj || typeof inObj !== 'object' || Array.isArray(inObj)) {
        return false;
      }
      for (let [path, rawVals] of Object.entries(
        inObj as Record<string, unknown>,
      )) {
        if (
          !isSimplePath(path) ||
          !Array.isArray(rawVals) ||
          rawVals.length === 0
        ) {
          return false;
        }
        if (rawVals.every((v) => typeof v === 'number' && Number.isFinite(v))) {
          out.inNum.push({
            path,
            values: Array.from(new Set(rawVals as number[])),
          });
        } else if (
          rawVals.every((v) => typeof v === 'string' || typeof v === 'boolean')
        ) {
          let txtVals = Array.from(
            new Set(
              rawVals.map((v) =>
                typeof v === 'boolean' ? (v ? 'true' : 'false') : (v as string),
              ),
            ),
          );
          if (!txtVals.every(isExactBivText)) return false;
          out.inTxt.push({
            path,
            values: txtVals,
          });
        } else {
          return false;
        }
      }
      return true;
    }
    if ('range' in rec) {
      if (!keys.every((k) => k === 'range' || k === 'on')) return false;
      let rangeObj = rec.range;
      if (
        !rangeObj ||
        typeof rangeObj !== 'object' ||
        Array.isArray(rangeObj)
      ) {
        return false;
      }
      for (let [path, bounds] of Object.entries(
        rangeObj as Record<string, unknown>,
      )) {
        if (
          !isSimplePath(path) ||
          !bounds ||
          typeof bounds !== 'object' ||
          Array.isArray(bounds)
        ) {
          return false;
        }
        let b = bounds as Record<string, unknown>;
        let vals = [b.gte, b.gt, b.lte, b.lt].filter((v) => v !== undefined);
        if (vals.length === 0) return false;
        if (vals.every((v) => typeof v === 'number' && Number.isFinite(v))) {
          out.rangeNum.push({
            path,
            ...(b.gte !== undefined ? { gte: b.gte as number } : {}),
            ...(b.gt !== undefined ? { gt: b.gt as number } : {}),
            ...(b.lte !== undefined ? { lte: b.lte as number } : {}),
            ...(b.lt !== undefined ? { lt: b.lt as number } : {}),
          });
        } else if (vals.every((v) => typeof v === 'string')) {
          if (!(vals as string[]).every(isExactBivText)) return false;
          out.rangeTxt.push({
            path,
            ...(b.gte !== undefined ? { gte: b.gte as string } : {}),
            ...(b.gt !== undefined ? { gt: b.gt as string } : {}),
            ...(b.lte !== undefined ? { lte: b.lte as string } : {}),
            ...(b.lt !== undefined ? { lt: b.lt as string } : {}),
          });
        } else {
          return false;
        }
      }
      return true;
    }
    if ('not' in rec) {
      if (!keys.every((k) => k === 'not' || k === 'on')) return false;
      let inner = rec.not;
      if (!inner || typeof inner !== 'object' || Array.isArray(inner)) {
        return false;
      }
      let irec = inner as Record<string, unknown>;
      let ikeys = Object.keys(irec);
      // Support `not: { eq: { path: null } }` (the desugared form of `exists: path`)
      // and `not: { eq: { path: scalar } }`.
      if (
        'eq' in irec &&
        ikeys.every((k) => k === 'eq' || k === 'on') &&
        irec.eq &&
        typeof irec.eq === 'object' &&
        !Array.isArray(irec.eq)
      ) {
        // If `not` carries its own `on` type scope, only lower it when it
        // matches an outer type anchor; otherwise negating the conjunction
        // requires the full `boxel_index` path.
        if (irec.on !== undefined) {
          if (!isCodeRef(irec.on)) return false;
          let innerOn = irec.on as { module: string; name: string };
          let matchesOuter = out.typeRefs.some((t) => {
            let tr = t as { module?: string; name?: string };
            return tr.module === innerOn.module && tr.name === innerOn.name;
          });
          if (!matchesOuter) return false;
        }
        let entries = Object.entries(irec.eq as Record<string, unknown>);
        if (entries.length !== 1) return false;
        let [path, val] = entries[0];
        if (!isSimplePath(path)) return false;
        if (val === null) {
          out.existsPaths.push(path);
          return true;
        }
        if (typeof val === 'number' && Number.isFinite(val)) {
          out.notEqNum.push({ path, value: val });
          return true;
        }
        if (typeof val === 'string') {
          if (!isExactBivText(val)) return false;
          out.notEqTxt.push({ path, value: val });
          return true;
        }
        if (typeof val === 'boolean') {
          out.notEqTxt.push({ path, value: val ? 'true' : 'false' });
          return true;
        }
      }
      return false;
    }

    return false;
  };

  if (!visit(filter)) return null;
  return out;
}

export interface BivMatchedCteResult {
  /** Comma-separated CTE definitions ending with `matched_cards AS (...)`. */
  cteSql: string;
  /** `realmId` in `boxel_index_value_realms`. */
  realmId: number;
  /** Map of projected numeric path -> column alias on `matched_cards` (e.g. `_n0`). */
  numColAlias: Map<string, string>;
  /** Map of projected text path -> column alias on `matched_cards` (e.g. `_t0`). */
  txtColAlias: Map<string, string>;
}

function typeRefToInternalKey(ref: CodeRef, realmUrl: string): string | null {
  if ('type' in ref) return null;
  let mod = ref.module.replace(/\.(g?[jt]s)$/i, '');
  if (mod.startsWith('./')) {
    let base = realmUrl.endsWith('/') ? realmUrl : `${realmUrl}/`;
    return `${base}${mod.slice(2)}/${ref.name}`;
  }
  if (mod.startsWith('.')) return null;
  return `${mod}/${ref.name}`;
}

export function isBivFilterPlanDisabled(): boolean {
  let flag =
    typeof process !== 'undefined'
      ? process.env?.BIV_FILTER_PLAN_DISABLED
      : undefined;
  return flag === '1' || flag === 'true';
}

const LOW_SELECTIVITY_TXT_VALUES = new Set([
  'true',
  'false',
  'active',
  'published',
]);

/**
 * Fallback heuristic used only when the live bounded `LIMIT 501` selectivity
 * probe (`probeBivTxtSelectivity`) cannot execute.
 */
export function hasSelectiveGinPredicate(preds: BivFilterPredicates): boolean {
  if (
    preds.eqTxt.some(
      (p) => !LOW_SELECTIVITY_TXT_VALUES.has(p.value.toLowerCase()),
    )
  ) {
    return true;
  }
  if (
    preds.inTxt.some(
      (p) =>
        p.values.length <= 16 &&
        p.values.every((v) => !LOW_SELECTIVITY_TXT_VALUES.has(v.toLowerCase())),
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Builds a narrow `WITH` CTE chain ending in `matched_cards` containing:
 * `(card_id, realm_url, card_type, primary_type, type, url, last_modified, resource_created_at, ...projectedCols)`
 * using 100% Index-Only Scans on `card_meta` and `boxel_index_values`.
 *
 * Returns `null` if `BIV_FILTER_PLAN_DISABLED=1`, if any predicate or projected
 * path cannot be answered cleanly from `boxel_index_values`, or if a bounded
 * `LIMIT 501` selectivity probe confirms a `gin_path_ops` predicate matches
 * `<= 500` rows.
 */
export async function tryBuildBivMatchedCte(
  dbAdapter: DBAdapter,
  realmUrl: string,
  filter: Filter | undefined,
  extraNumPaths: string[],
  extraTxtPaths: string[],
  values: unknown[],
  includeErrors = false,
  instanceErrorState: 'index' | 'effective' = 'effective',
  hasCardUrls = false,
  entryType: 'instance' | 'file' | 'all' = 'instance',
): Promise<BivMatchedCteResult | null> {
  if (isBivFilterPlanDisabled()) return null;
  if (hasCardUrls || entryType === 'file') return null;
  let preds = extractBivFilterPredicates(filter);
  if (!preds) return null;
  if (entryType === 'all' && preds.typeRefs.length === 0) return null;

  let realmId = await lookupBivRealmId(dbAdapter, realmUrl);
  if (realmId === null) return null;

  // Collect all paths needed across filter + projections.
  let allNumPaths = new Set<string>(extraNumPaths);
  let allTxtPaths = new Set<string>(extraTxtPaths);
  for (let p of preds.eqNum) allNumPaths.add(p.path);
  for (let p of preds.inNum) allNumPaths.add(p.path);
  for (let p of preds.rangeNum) allNumPaths.add(p.path);
  for (let p of preds.notEqNum) allNumPaths.add(p.path);
  for (let p of preds.eqTxt) allTxtPaths.add(p.path);
  for (let p of preds.inTxt) allTxtPaths.add(p.path);
  for (let p of preds.rangeTxt) allTxtPaths.add(p.path);
  for (let p of preds.notEqTxt) allTxtPaths.add(p.path);

  let lookupPaths = Array.from(
    new Set([...allNumPaths, ...allTxtPaths, ...preds.existsPaths]),
  );
  let pathIds =
    lookupPaths.length > 0
      ? await lookupBivPathIds(dbAdapter, lookupPaths)
      : new Map<string, number>();
  for (let p of lookupPaths) {
    if (!pathIds.has(p)) return null;
  }

  // Restrict the base card set to the requested type and its descendants.
  let concreteTypes: string[] | null = null;
  if (preds.typeRefs.length > 0) {
    let rawKeys = preds.typeRefs.map((ref) =>
      typeRefToInternalKey(ref, realmUrl),
    );
    if (rawKeys.some((k) => k === null)) return null;
    let targetKeys = Array.from(new Set(rawKeys as string[]));
    concreteTypes = await resolveConcretePrimaryTypes(
      dbAdapter,
      realmUrl,
      targetKeys,
    );
    if (!concreteTypes || concreteTypes.length === 0) return null;
  }

  // Cost-based selectivity gate: probe each positive `eq` / bounded `in` text
  // predicate with `LIMIT 501` (`< 0.5 ms`, 60s cached). If any predicate
  // matches `<= 500` rows, the partial `jsonb_path_ops` GIN index beats
  // `biv-filter-plan`'s materialization floor.
  let probeCandidates: Array<{ pathId: number; vals: string[] }> = [];
  for (let eq of preds.eqTxt) {
    probeCandidates.push({ pathId: pathIds.get(eq.path)!, vals: [eq.value] });
  }
  for (let inp of preds.inTxt) {
    if (inp.values.length <= 16) {
      probeCandidates.push({
        pathId: pathIds.get(inp.path)!,
        vals: inp.values,
      });
    }
  }
  if (probeCandidates.length > 0) {
    let probeResults = await Promise.all(
      probeCandidates.map((c) =>
        probeBivTxtSelectivity(dbAdapter, realmId, c.pathId, c.vals),
      ),
    );
    if (probeResults.some((r) => r === true)) {
      return null;
    }
    if (
      probeResults.every((r) => r === null) &&
      hasSelectiveGinPredicate(preds)
    ) {
      return null;
    }
  }

  values.push(realmUrl);
  let realmUrlParam = `$${values.length}::text`;
  let cachedRealmIdParam: string | null = null;
  let realmIdParam = (): string => {
    if (!cachedRealmIdParam) {
      values.push(realmId);
      cachedRealmIdParam = `$${values.length}::int`;
    }
    return cachedRealmIdParam;
  };

  let ctes: string[] = [];

  // 1. Base live card set from `card_meta` + `boxel_index_value_cards`.
  let baseWhere = [
    `i.realm_url = ${realmUrlParam}`,
    `i.type = 'instance'`,
    `i.is_deleted = FALSE`,
    `i.is_card_instance_file = FALSE`,
  ];
  if (concreteTypes) {
    values.push(concreteTypes);
    baseWhere.push(`i.primary_type = ANY($${values.length}::text[])`);
  }
  if (!includeErrors) {
    baseWhere.push(`i.has_error = FALSE`);
    if (instanceErrorState === 'effective') {
      baseWhere.push(
        `NOT EXISTS (SELECT 1 FROM prerendered_html AS ph_err WHERE ph_err.realm_url = i.realm_url AND ph_err.url = i.url AND ph_err.type = i.type AND ph_err.error_doc IS NOT NULL AND ph_err.generation >= i.generation AND NOT (${ungatedRenderErrorSQL('ph_err')}))`,
      );
    }
  }
  ctes.push(
    `biv_base AS MATERIALIZED (SELECT c.id AS card_id, i.realm_url, i.card_type, i.primary_type, 'instance'::text AS type, i.url, i.last_modified, i.resource_created_at ${BIV_CARDS_JOIN_SQL} WHERE ${baseWhere.join(' AND ')})`,
  );

  let joins: string[] = [];
  let finalWheres: string[] = [];
  let extraSelects: string[] = [];
  let filterIdx = 0;

  // 2. Selective positive `eq` / `in` / `range` on text paths via
  //    `boxel_index_values_realm_path_txt_idx` (Index-Only Scan).
  for (let eq of preds.eqTxt) {
    let pid = pathIds.get(eq.path)!;
    let rid = realmIdParam();
    values.push(pid, eq.value);
    let alias = `bt_${filterIdx++}`;
    ctes.push(
      `${alias} AS MATERIALIZED (SELECT DISTINCT v.card_id FROM boxel_index_values AS v WHERE v.realm_id = ${rid} AND v.path_id = $${values.length - 1}::int AND v.txt IS NOT NULL AND v.txt = $${values.length}::text)`,
    );
    joins.push(`JOIN ${alias} ON ${alias}.card_id = b.card_id`);
  }
  for (let inp of preds.inTxt) {
    let pid = pathIds.get(inp.path)!;
    let rid = realmIdParam();
    values.push(pid, inp.values);
    let alias = `bt_${filterIdx++}`;
    ctes.push(
      `${alias} AS MATERIALIZED (SELECT DISTINCT v.card_id FROM boxel_index_values AS v WHERE v.realm_id = ${rid} AND v.path_id = $${values.length - 1}::int AND v.txt IS NOT NULL AND v.txt = ANY($${values.length}::text[]))`,
    );
    joins.push(`JOIN ${alias} ON ${alias}.card_id = b.card_id`);
  }
  for (let rt of preds.rangeTxt) {
    let pid = pathIds.get(rt.path)!;
    let rid = realmIdParam();
    values.push(pid);
    let pidParam = `$${values.length}::int`;
    let conds: string[] = [
      `v.realm_id = ${rid}`,
      `v.path_id = ${pidParam}`,
      `v.txt IS NOT NULL`,
    ];
    if (rt.gte !== undefined) {
      values.push(rt.gte);
      conds.push(`v.txt >= $${values.length}::text`);
    }
    if (rt.gt !== undefined) {
      values.push(rt.gt);
      conds.push(`v.txt > $${values.length}::text`);
    }
    if (rt.lte !== undefined) {
      values.push(rt.lte);
      conds.push(`v.txt <= $${values.length}::text`);
    }
    if (rt.lt !== undefined) {
      values.push(rt.lt);
      conds.push(`v.txt < $${values.length}::text`);
    }
    let alias = `bt_${filterIdx++}`;
    ctes.push(
      `${alias} AS MATERIALIZED (SELECT DISTINCT v.card_id FROM boxel_index_values AS v WHERE ${conds.join(' AND ')})`,
    );
    joins.push(`JOIN ${alias} ON ${alias}.card_id = b.card_id`);
  }

  // 3. `exists` predicates: card has any indexed value (num or txt) for `path`.
  for (let path of preds.existsPaths) {
    let pid = pathIds.get(path)!;
    let rid = realmIdParam();
    values.push(pid);
    let pidParam = `$${values.length}::int`;
    let alias = `be_${filterIdx++}`;
    ctes.push(
      `${alias} AS MATERIALIZED (SELECT DISTINCT card_id FROM (SELECT v.card_id FROM boxel_index_values AS v WHERE v.realm_id = ${rid} AND v.path_id = ${pidParam} AND v.num IS NOT NULL UNION ALL SELECT v.card_id FROM boxel_index_values AS v WHERE v.realm_id = ${rid} AND v.path_id = ${pidParam} AND v.txt IS NOT NULL) AS u)`,
    );
    joins.push(`JOIN ${alias} ON ${alias}.card_id = b.card_id`);
  }

  // 4. `not(eq)` anti-joins (index-only scan of the excluded value).
  for (let ne of preds.notEqTxt) {
    let pid = pathIds.get(ne.path)!;
    let rid = realmIdParam();
    values.push(pid, ne.value);
    finalWheres.push(
      `b.card_id NOT IN (SELECT v.card_id FROM boxel_index_values AS v WHERE v.realm_id = ${rid} AND v.path_id = $${values.length - 1}::int AND v.txt IS NOT NULL AND v.txt = $${values.length}::text)`,
    );
  }
  for (let ne of preds.notEqNum) {
    let pid = pathIds.get(ne.path)!;
    let rid = realmIdParam();
    values.push(pid, ne.value);
    finalWheres.push(
      `b.card_id NOT IN (SELECT v.card_id FROM boxel_index_values AS v WHERE v.realm_id = ${rid} AND v.path_id = $${values.length - 1}::int AND v.num IS NOT NULL AND v.num = $${values.length}::numeric)`,
    );
  }

  // 5. Single batched Index-Only Scan on `idx_biv_realm_path_num` for all
  //    numeric filter predicates + numeric sort/expression projections.
  let numColAlias = new Map<string, string>();
  let numPathList = Array.from(allNumPaths);
  let hasRequiredNumFilter =
    preds.eqNum.length > 0 ||
    preds.inNum.length > 0 ||
    preds.rangeNum.length > 0;
  if (numPathList.length > 0) {
    let numPathIdList = numPathList.map((p) => pathIds.get(p)!);
    values.push(numPathIdList);
    let numIdsParam = `$${values.length}::int[]`;
    let aggCols: string[] = [];
    for (let i = 0; i < numPathList.length; i++) {
      let p = numPathList[i];
      let alias = `_n${i}`;
      numColAlias.set(p, alias);
      aggCols.push(
        `MAX(v.num) FILTER (WHERE v.path_id = ${numPathIdList[i]})::double precision AS ${alias}`,
      );
      if (extraNumPaths.includes(p)) {
        extraSelects.push(`bn.${alias}`);
      }
    }
    let havingConds: string[] = [];
    for (let eq of preds.eqNum) {
      values.push(eq.value);
      let pid = pathIds.get(eq.path)!;
      havingConds.push(
        `BOOL_OR(v.path_id = ${pid} AND v.num = $${values.length}::numeric)`,
      );
    }
    for (let inp of preds.inNum) {
      values.push(inp.values);
      let pid = pathIds.get(inp.path)!;
      havingConds.push(
        `BOOL_OR(v.path_id = ${pid} AND v.num = ANY($${values.length}::numeric[]))`,
      );
    }
    for (let rn of preds.rangeNum) {
      let pid = pathIds.get(rn.path)!;
      // Evaluate all bounds of a numeric range on the SAME `v.num` element via
      // `BOOL_OR` so both scalar fields and multi-valued numeric arrays
      // (`[1, 100]` tested against `10..50`) match `boxel_index` semantics.
      let elemConds: string[] = [`v.path_id = ${pid}`];
      if (rn.gte !== undefined) {
        values.push(rn.gte);
        elemConds.push(`v.num >= $${values.length}::numeric`);
      }
      if (rn.gt !== undefined) {
        values.push(rn.gt);
        elemConds.push(`v.num > $${values.length}::numeric`);
      }
      if (rn.lte !== undefined) {
        values.push(rn.lte);
        elemConds.push(`v.num <= $${values.length}::numeric`);
      }
      if (rn.lt !== undefined) {
        values.push(rn.lt);
        elemConds.push(`v.num < $${values.length}::numeric`);
      }
      havingConds.push(`BOOL_OR(${elemConds.join(' AND ')})`);
    }
    let havingSql =
      havingConds.length > 0 ? ` HAVING ${havingConds.join(' AND ')}` : '';
    let rid = realmIdParam();
    ctes.push(
      `biv_num AS MATERIALIZED (SELECT v.card_id, ${aggCols.join(', ')} FROM boxel_index_values AS v WHERE v.realm_id = ${rid} AND v.path_id = ANY(${numIdsParam}) AND v.num IS NOT NULL GROUP BY v.card_id${havingSql})`,
    );
    joins.push(
      hasRequiredNumFilter
        ? `JOIN biv_num AS bn ON bn.card_id = b.card_id`
        : `LEFT JOIN biv_num AS bn ON bn.card_id = b.card_id`,
    );
  }

  // 6. Optional text projections (e.g., `collapse.by = 'productType'`).
  let txtColAlias = new Map<string, string>();
  if (extraTxtPaths.length > 0) {
    let txtPathIdList = extraTxtPaths.map((p) => pathIds.get(p)!);
    values.push(txtPathIdList);
    let txtIdsParam = `$${values.length}::int[]`;
    let aggCols: string[] = [];
    for (let i = 0; i < extraTxtPaths.length; i++) {
      let p = extraTxtPaths[i];
      let alias = `_t${i}`;
      txtColAlias.set(p, alias);
      aggCols.push(
        `MAX(v.txt) FILTER (WHERE v.path_id = ${txtPathIdList[i]}) AS ${alias}`,
      );
      extraSelects.push(`btx.${alias}`);
    }
    let rid = realmIdParam();
    ctes.push(
      `biv_txt_proj AS MATERIALIZED (SELECT v.card_id, ${aggCols.join(', ')} FROM boxel_index_values AS v WHERE v.realm_id = ${rid} AND v.path_id = ANY(${txtIdsParam}) AND v.txt IS NOT NULL GROUP BY v.card_id)`,
    );
    joins.push(`LEFT JOIN biv_txt_proj AS btx ON btx.card_id = b.card_id`);
  }

  let whereSql =
    finalWheres.length > 0 ? ` WHERE ${finalWheres.join(' AND ')}` : '';
  let extraSelSql =
    extraSelects.length > 0 ? `, ${extraSelects.join(', ')}` : '';
  ctes.push(
    `matched_cards AS MATERIALIZED (SELECT b.card_id, b.realm_url, b.card_type, b.primary_type, b.type, b.url, b.last_modified, b.resource_created_at${extraSelSql} FROM biv_base AS b ${joins.join(' ')}${whereSql})`,
  );

  return {
    cteSql: ctes.join(', '),
    realmId,
    numColAlias,
    txtColAlias,
  };
}
