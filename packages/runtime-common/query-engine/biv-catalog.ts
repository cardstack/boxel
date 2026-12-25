// Shared catalog helpers for `card_meta` concrete-type expansion and
// `boxel_index_values` lookups.
//
// Centralizes the cross-cutting lookup & join primitives shared by
// `facets-card-meta.ts` and `narrow-search-plan.ts`:
//   1. `rewriteTypesToConcretePrimaryTypes`: expands polymorphic
//      `i.types @> $N::text[]` into `i.primary_type = ANY($N::text[])` using
//      the exact concrete `primary_type` set in that realm (preserving full
//      polymorphism including subclasses like VideoMoment -> Moment) to unlock
//      100% Index-Only Scans on `card_meta_realm_primary_type_cover_idx`.
//   2. `lookupBivPathIds`: positive-only cache of `boxel_index_value_paths`.
//   3. `lookupBivSortPath`: positive-only cache of `(realmId, pathId, num|txt)`
//      for single-field Top-N sorting via `boxel_index_values`.
//   4. `BIV_CARDS_JOIN_SQL`: canonical `COLLATE "C"` hash-join bridge from
//      `card_meta AS i` to `boxel_index_value_cards AS c`.

import type { DBAdapter, PgPrimitive } from '../index.ts';

export const BIV_CARDS_JOIN_SQL =
  'FROM card_meta AS i JOIN boxel_index_value_cards AS c ON c.realm_url = i.realm_url::text COLLATE "C" AND c.url = i.url::text COLLATE "C"';

/**
 * Returns true only when the outer `FROM` clause (before `WHERE`) contains a
 * potentially row-multiplying table-valued join (`CROSS JOIN`,
 * `jsonb_array_elements`, `json_tree`). A 1:1 primary-key `LEFT JOIN` to
 * `prerendered_html` or a `JOIN` inside a `WHERE EXISTS (...)` subquery cannot
 * duplicate outer `(i.url, i.type)` rows, so `DISTINCT ON` is unnecessary.
 */
export function hasOuterMultiRowJoin(fromAndWhereSql: string): boolean {
  let whereIdx = fromAndWhereSql.search(/\bWHERE\b/i);
  let fromClause =
    whereIdx >= 0 ? fromAndWhereSql.slice(0, whereIdx) : fromAndWhereSql;
  return /\bCROSS\s+JOIN\b|\bjsonb_array_elements\b|\bjson_tree\b/i.test(
    fromClause,
  );
}

class BoundedCache<V> {
  #map = new Map<string, { value: V; expiresAt: number }>();
  #maxSize: number;
  #ttlMs: number;

  constructor(maxSize: number, ttlMs = 0) {
    this.#maxSize = maxSize;
    this.#ttlMs = ttlMs;
  }

  get(key: string): V | undefined {
    let entry = this.#map.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt > 0 && entry.expiresAt <= Date.now()) {
      this.#map.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: V): void {
    if (!this.#map.has(key) && this.#map.size >= this.#maxSize) {
      let oldest = this.#map.keys().next().value;
      if (oldest !== undefined) this.#map.delete(oldest);
    }
    this.#map.set(key, {
      value,
      expiresAt: this.#ttlMs > 0 ? Date.now() + this.#ttlMs : 0,
    });
  }
}

// Numeric catalog IDs are local to a database. A process can host multiple
// adapters whose catalogs assign different IDs to the same path or realm.
function perAdapter<V>(limit: number, ttlMs = 0) {
  let caches = new WeakMap<DBAdapter, BoundedCache<V>>();
  return (adapter: DBAdapter) => {
    let cache = caches.get(adapter);
    if (!cache) {
      cache = new BoundedCache<V>(limit, ttlMs);
      caches.set(adapter, cache);
    }
    return cache;
  };
}

const bivPathIdCache = perAdapter<number>(4_096);
const bivRealmIdCache = perAdapter<number>(2_048);
const bivSelectivityCache = perAdapter<boolean>(2_048, 60_000);

export const GIN_SELECTIVITY_THRESHOLD = 500;

/**
 * Bounded Index-Only selectivity probe against `boxel_index_values`.
 * Checks whether `(realm_id, path_id, txt IN values)` matches
 * at most `GIN_SELECTIVITY_THRESHOLD` (500) rows (`LIMIT 501`, `< 0.5 ms` on
 * `boxel_index_values_txt_idx` / `boxel_index_values_realm_path_txt_idx`).
 *
 * Returns `true` (selective -> prefer `gin_path_ops`), `false` (broad ->
 * prefer `biv-filter-plan`), or `null` if the probe could not run.
 */
export async function probeBivTxtSelectivity(
  dbAdapter: DBAdapter,
  realmId: number,
  pathId: number,
  values: string[],
): Promise<boolean | null> {
  if (values.length === 0) return true;
  let cacheKey = `${realmId}\0${pathId}\0${values.join('\0')}`;
  let cached = bivSelectivityCache(dbAdapter).get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  try {
    let bind: unknown[] = [realmId, pathId];
    let valCond: string;
    if (values.length === 1) {
      bind.push(values[0]);
      valCond = `txt = $${bind.length}::text`;
    } else {
      bind.push(values);
      valCond = `txt = ANY($${bind.length}::text[])`;
    }
    let rows = (await dbAdapter.execute(
      `SELECT COUNT(*)::int AS cnt FROM (SELECT 1 FROM boxel_index_values WHERE realm_id = $1 AND path_id = $2::int AND txt IS NOT NULL AND ${valCond} LIMIT ${GIN_SELECTIVITY_THRESHOLD + 1}) AS s`,
      { bind: bind as PgPrimitive[] },
    )) as Array<{ cnt?: number }>;
    if (!rows[0] || rows[0].cnt === undefined) return null;
    let isSelective = Number(rows[0].cnt) <= GIN_SELECTIVITY_THRESHOLD;
    bivSelectivityCache(dbAdapter).set(cacheKey, isSelective);
    return isSelective;
  } catch {
    return null;
  }
}

export interface BivSortPathMeta {
  realmId: number;
  pathId: number;
  kind: 'num' | 'txt';
}

const bivSortPathCache = perAdapter<BivSortPathMeta>(2_048, 60_000);

export async function resolveConcretePrimaryTypes(
  dbAdapter: DBAdapter,
  realmUrl: string,
  targetTypes: string[],
): Promise<string[] | null> {
  if (targetTypes.length === 0) return null;
  // A write can introduce a new concrete subtype before the next query.
  // Never reuse a previous query's list as an exhaustive membership test.
  try {
    let rows = (await dbAdapter.execute(
      `SELECT DISTINCT primary_type
         FROM card_meta
        WHERE realm_url = $1
          AND type = 'instance'
          AND is_deleted = FALSE
          AND is_card_instance_file = FALSE
          AND types @> $2::text[]
          AND primary_type IS NOT NULL`,
      { bind: [realmUrl, targetTypes as unknown as string] },
    )) as Array<{ primary_type: string }>;
    let types = rows.map((r) => r.primary_type).filter(Boolean);
    if (types.length === 0) {
      return null;
    }
    return types;
  } catch {
    return null;
  }
}

const CARD_META_TYPES_CONTAINS_RE = /\bi\.types\s*@>\s*\$(\d+)::text\[\]/g;

/**
 * Rewrites bare `i.types @> $N::text[]` predicates in a `card_meta` SQL
 * fragment to `i.primary_type = ANY($N::text[])` whenever the exact set of
 * matching concrete `primary_type` values in `realmUrl` is non-empty.
 */
export async function rewriteTypesToConcretePrimaryTypes<T>(
  dbAdapter: DBAdapter,
  realmUrl: string,
  sql: string,
  values: T[],
): Promise<{ sql: string; values: T[] }> {
  // Only safe when the query is restricted to `type = 'instance'`; under
  // `entryType = 'all'` or `'file'`, `resolveConcretePrimaryTypes` excludes
  // `file` rows and rewriting would silently drop matching file entries.
  if (!/\bi\.type\s*=\s*'instance'/i.test(sql)) {
    return { sql, values };
  }
  let matches = [...sql.matchAll(CARD_META_TYPES_CONTAINS_RE)];
  if (matches.length === 0) {
    return { sql, values };
  }
  let nextValues = values.slice();
  let nextSql = sql;
  for (let m of matches) {
    // Never rewrite inside a negated `NOT (...)` / `COALESCE(i.types @> ...)`
    // predicate where narrowing to currently known concrete subclasses would
    // invert semantics for newly indexed subclasses.
    let prefix = sql.slice(Math.max(0, (m.index ?? 0) - 24), m.index ?? 0);
    if (/\b(?:NOT|COALESCE)\s*\(\s*$/i.test(prefix)) {
      continue;
    }
    let idx = Number(m[1]) - 1;
    let raw = nextValues[idx];
    if (!Array.isArray(raw) || !raw.every((x) => typeof x === 'string')) {
      continue;
    }
    let concrete = await resolveConcretePrimaryTypes(
      dbAdapter,
      realmUrl,
      raw as string[],
    );
    if (!concrete || concrete.length === 0) {
      continue;
    }
    nextValues[idx] = concrete as unknown as T;
    nextSql = nextSql.replace(m[0], `i.primary_type = ANY($${m[1]}::text[])`);
  }
  return { sql: nextSql, values: nextValues };
}

/**
 * Positive-only lookup of `boxel_index_value_realms` (`realm_url -> realm_id`).
 */
export async function lookupBivRealmId(
  dbAdapter: DBAdapter,
  realmUrl: string,
): Promise<number | null> {
  let cached = bivRealmIdCache(dbAdapter).get(realmUrl);
  if (cached !== undefined) return cached;
  try {
    let rows = (await dbAdapter.execute(
      `SELECT id FROM boxel_index_value_realms WHERE realm_url = $1`,
      { bind: [realmUrl] },
    )) as Array<{ id: number }>;
    let row = rows[0];
    if (!row) return null;
    let id = Number(row.id);
    bivRealmIdCache(dbAdapter).set(realmUrl, id);
    return id;
  } catch {
    return null;
  }
}

/**
 * Positive-only lookup of `boxel_index_value_paths` (`path -> path_id`).
 * Never caches misses permanently so newly indexed fields are discovered immediately.
 */
export async function lookupBivPathIds(
  dbAdapter: DBAdapter,
  paths: string[],
): Promise<Map<string, number>> {
  let result = new Map<string, number>();
  let missing: string[] = [];
  for (let p of paths) {
    let cached = bivPathIdCache(dbAdapter).get(p);
    if (cached !== undefined) {
      result.set(p, cached);
    } else {
      missing.push(p);
    }
  }
  if (missing.length > 0) {
    try {
      let rows = (await dbAdapter.execute(
        `SELECT path, id FROM boxel_index_value_paths WHERE path = ANY($1::text[])`,
        { bind: [missing] },
      )) as Array<{ path: string; id: number }>;
      for (let r of rows) {
        let id = Number(r.id);
        bivPathIdCache(dbAdapter).set(r.path, id);
        result.set(r.path, id);
      }
    } catch {
      return new Map();
    }
  }
  return result;
}

/**
 * Positive-only lookup of `(realmId, pathId, 'num' | 'txt')` for single-field
 * Top-N sorting via `boxel_index_values`. Returns `null` for mixed or absent paths.
 */
export async function lookupBivSortPath(
  dbAdapter: DBAdapter,
  realmUrl: string,
  fieldPath: string,
): Promise<BivSortPathMeta | null> {
  let key = `${realmUrl}\0${fieldPath}`;
  let cached = bivSortPathCache(dbAdapter).get(key);
  if (cached) return cached;
  try {
    let rows = (await dbAdapter.execute(
      `SELECT r.id AS realm_id, p.id AS path_id,
              EXISTS(SELECT 1 FROM boxel_index_values v WHERE v.realm_id = r.id AND v.path_id = p.id AND v.num IS NOT NULL) AS has_num,
              EXISTS(SELECT 1 FROM boxel_index_values v WHERE v.realm_id = r.id AND v.path_id = p.id AND v.txt IS NOT NULL) AS has_txt
         FROM boxel_index_value_realms r
         JOIN boxel_index_value_paths p ON p.path = $2
        WHERE r.realm_url = $1`,
      { bind: [realmUrl, fieldPath] },
    )) as Array<{
      realm_id: number;
      path_id: number;
      has_num: boolean;
      has_txt: boolean;
    }>;
    let row = rows[0];
    if (!row) return null;
    if (row.has_num && !row.has_txt) {
      let meta: BivSortPathMeta = {
        realmId: Number(row.realm_id),
        pathId: Number(row.path_id),
        kind: 'num',
      };
      bivSortPathCache(dbAdapter).set(key, meta);
      return meta;
    }
    if (row.has_txt && !row.has_num) {
      let meta: BivSortPathMeta = {
        realmId: Number(row.realm_id),
        pathId: Number(row.path_id),
        kind: 'txt',
      };
      bivSortPathCache(dbAdapter).set(key, meta);
      return meta;
    }
    return null;
  } catch {
    return null;
  }
}
