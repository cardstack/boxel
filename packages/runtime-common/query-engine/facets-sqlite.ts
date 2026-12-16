// SQLite Facets executor for Query 2.2 parity:
// Supports terms (`GROUP BY json_extract`), numeric `ranges`, `missing` buckets,
// `limit` / `hasMore`, and numeric `stats` (`min`, `max`, `sum`, `avg`, `count`).

import type { DBAdapter } from '../db.ts';
import type { PgPrimitive } from '../expression.ts';
import type {
  FacetBucket,
  FacetRequest,
  FacetResult,
  FacetStats,
} from '../query.ts';

function facetJsonPath(by: string): string {
  return `$.${by.replace(/^\./, '')}`;
}

function facetValueSql(by: string): string {
  if (by === '_cardType') return `json_extract(i.types, '$[0]')`;
  if (by === '_title') {
    return `COALESCE(json_extract(i.search_doc, '$._title'), json_extract(i.search_doc, '$.title'))`;
  }
  if (by === 'lastModified') return `i.last_modified`;
  if (by === 'createdAt') return `i.resource_created_at`;
  return `json_extract(i.search_doc, '${facetJsonPath(by).replace(/'/g, "''")}')`;
}

export async function executeFacetsSqlite(
  dbAdapter: DBAdapter,
  facets: FacetRequest[],
  fromWhereSql: string,
  bindValues: PgPrimitive[],
): Promise<FacetResult[]> {
  let results: FacetResult[] = [];

  for (let facet of facets) {
    let valExpr = facetValueSql(facet.by);
    let limit = facet.limit ?? 20;

    let buckets: FacetBucket[] = [];
    let hasMore = false;

    if (facet.ranges && facet.ranges.length > 0) {
      for (let r of facet.ranges) {
        let rangeConds: string[] = [`${valExpr} IS NOT NULL`];
        let extraBinds: PgPrimitive[] = [];
        if (r.from !== undefined) {
          extraBinds.push(r.from);
          let p = `$${bindValues.length + extraBinds.length}`;
          rangeConds.push(
            typeof r.from === 'number'
              ? `CAST(${valExpr} AS REAL) >= CAST(${p} AS REAL)`
              : `CAST(${valExpr} AS TEXT) >= ${p}`,
          );
        }
        if (r.to !== undefined) {
          extraBinds.push(r.to);
          let p = `$${bindValues.length + extraBinds.length}`;
          rangeConds.push(
            typeof r.to === 'number'
              ? `CAST(${valExpr} AS REAL) < CAST(${p} AS REAL)`
              : `CAST(${valExpr} AS TEXT) < ${p}`,
          );
        }
        let sql = `SELECT COUNT(DISTINCT i.url) AS cnt ${fromWhereSql} AND (${rangeConds.join(' AND ')})`;
        let rows = (await dbAdapter.execute(sql, {
          bind: [...bindValues, ...extraBinds],
        })) as Array<{ cnt: number }>;
        let count = Number(rows[0]?.cnt ?? 0);
        buckets.push({
          value: r.key ?? r.label ?? `${r.from ?? ''}..${r.to ?? ''}`,
          count,
          ...(r.label ? { label: r.label } : {}),
        });
      }
    } else {
      let whereExtra = facet.missing ? '' : ` AND ${valExpr} IS NOT NULL`;
      let sql = `SELECT ${valExpr} AS val, COUNT(DISTINCT i.url) AS cnt ${fromWhereSql}${whereExtra} GROUP BY ${valExpr} ORDER BY cnt DESC, val ASC LIMIT ${limit + 1}`;
      let rows = (await dbAdapter.execute(sql, { bind: bindValues })) as Array<{
        val: string | number | boolean | null;
        cnt: number;
      }>;

      hasMore = rows.length > limit;
      let sliced = hasMore ? rows.slice(0, limit) : rows;
      buckets = sliced.map((r) => ({
        value: r.val ?? null,
        count: Number(r.cnt ?? 0),
      }));
    }

    let stats: FacetStats | undefined;
    if (facet.stats) {
      let statsSql = `SELECT MIN(CAST(${valExpr} AS REAL)) AS min_v, MAX(CAST(${valExpr} AS REAL)) AS max_v, SUM(CAST(${valExpr} AS REAL)) AS sum_v, AVG(CAST(${valExpr} AS REAL)) AS avg_v, COUNT(${valExpr}) AS cnt_v ${fromWhereSql} AND ${valExpr} IS NOT NULL`;
      let sRows = (await dbAdapter.execute(statsSql, {
        bind: bindValues,
      })) as Array<{
        min_v: number | null;
        max_v: number | null;
        sum_v: number | null;
        avg_v: number | null;
        cnt_v: number;
      }>;
      let s = sRows[0];
      stats = {
        count: Number(s?.cnt_v ?? 0),
        ...(s?.min_v != null ? { min: Number(s.min_v) } : {}),
        ...(s?.max_v != null ? { max: Number(s.max_v) } : {}),
        ...(s?.sum_v != null ? { sum: Number(s.sum_v) } : {}),
        ...(s?.avg_v != null ? { avg: Number(s.avg_v) } : {}),
      };
    }

    results.push({
      by: facet.by,
      buckets,
      ...(hasMore ? { hasMore } : {}),
      ...(stats ? { stats } : {}),
    });
  }

  return results;
}
