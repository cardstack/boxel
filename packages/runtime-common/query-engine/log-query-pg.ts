// Standalone log-line query engine for Query 2.2 (`QUERY /_search` with
// `from: { log | logs }`). Reads directly from Postgres `boxel_log_lines`
// (strictly tenant-isolated by `realm_url = $1`) with filtering, sorting,
// grouping, facets, and pagination.

import type { DBAdapter } from '../index.ts';
import { InvalidQueryError } from '../invalid-query-error.ts';

export interface LogQueryFrom {
  log?: string;
  logs?: string[] | { under: string };
}

export interface LogGroupSpec {
  by: string | string[];
  aggregates?: Record<
    string,
    {
      count?: boolean;
      latest?: string;
      sum?: string;
      min?: string;
      max?: string;
    }
  >;
}

export interface LogQueryPayload {
  from: LogQueryFrom;
  filter?: Record<string, unknown>;
  sort?: Array<{ by: string; direction?: 'asc' | 'desc' }>;
  group?: LogGroupSpec;
  groupBy?: string | string[] | Record<string, unknown>;
  aggregate?: Record<string, unknown>;
  facets?: Array<{ by: string; limit?: number; size?: number }>;
  page?: {
    size?: number;
    number?: number;
    total?: 'exact' | 'capped' | 'none';
  };
  timeZone?: string;
}

export interface LogRow {
  line?: number;
  file?: string;
  at?: string;
  actor?: string;
  entry?: Record<string, unknown>;
  group?: Record<string, unknown>;
  [aggregate: string]: unknown;
}

export interface LogQueryResult {
  data: LogRow[];
  meta: {
    page: { total: number; hasMore: boolean };
    facets?: Record<string, Array<{ value: string | null; count: number }>>;
  };
}

const MAX_LOG_PAGE_SIZE = 10_000;

function resolveLogUrl(raw: string, realmURL: URL): string {
  try {
    return new URL(raw, realmURL).href;
  } catch {
    return raw;
  }
}

function logFieldExpr(path: string, values: unknown[]): string {
  if (path === 'at') return 'at::text';
  if (path === 'actor') return 'actor';
  if (path === 'file' || path === 'url') return 'url';
  if (path === 'line' || path === 'line_no') return 'line_no::text';
  let segs = path
    .replace(/^entry\./, '')
    .split('.')
    .filter(Boolean);
  values.push(segs);
  return `(entry #>> $${values.length}::text[])`;
}

function compileLogFilter(filter: unknown, values: unknown[]): string | null {
  if (!filter || typeof filter !== 'object' || Array.isArray(filter)) {
    return null;
  }
  let rec = filter as Record<string, unknown>;
  if (Array.isArray(rec.every)) {
    let parts = rec.every
      .map((c) => compileLogFilter(c, values))
      .filter((s): s is string => Boolean(s));
    return parts.length ? `(${parts.join(' AND ')})` : null;
  }
  if (Array.isArray(rec.any)) {
    let parts = rec.any
      .map((c) => compileLogFilter(c, values))
      .filter((s): s is string => Boolean(s));
    return parts.length ? `(${parts.join(' OR ')})` : null;
  }
  if (rec.not) {
    let inner = compileLogFilter(rec.not, values);
    return inner ? `(NOT (${inner}))` : null;
  }
  if (rec.eq && typeof rec.eq === 'object' && !Array.isArray(rec.eq)) {
    let conds: string[] = [];
    for (let [path, val] of Object.entries(rec.eq as Record<string, unknown>)) {
      let expr = logFieldExpr(path, values);
      if (val === null) {
        conds.push(`${expr} IS NULL`);
      } else {
        values.push(String(val));
        conds.push(`${expr} = $${values.length}::text`);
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
      let expr = logFieldExpr(path, values);
      values.push(arr.map((v) => String(v)));
      conds.push(`${expr} = ANY($${values.length}::text[])`);
    }
    return conds.length ? `(${conds.join(' AND ')})` : null;
  }
  if (rec.range && typeof rec.range === 'object' && !Array.isArray(rec.range)) {
    let conds: string[] = [];
    for (let [path, bounds] of Object.entries(
      rec.range as Record<string, unknown>,
    )) {
      if (!bounds || typeof bounds !== 'object' || Array.isArray(bounds)) {
        continue;
      }
      let b = bounds as Record<string, unknown>;
      let expr = path === 'at' ? 'at' : logFieldExpr(path, values);
      let cast = path === 'at' ? '::timestamptz' : '::text';
      if (b.gte !== undefined) {
        values.push(String(b.gte));
        conds.push(`${expr} >= $${values.length}${cast}`);
      }
      if (b.gt !== undefined) {
        values.push(String(b.gt));
        conds.push(`${expr} > $${values.length}${cast}`);
      }
      if (b.lte !== undefined) {
        values.push(String(b.lte));
        conds.push(`${expr} <= $${values.length}${cast}`);
      }
      if (b.lt !== undefined) {
        values.push(String(b.lt));
        conds.push(`${expr} < $${values.length}${cast}`);
      }
    }
    return conds.length ? `(${conds.join(' AND ')})` : null;
  }
  return null;
}

export function isLogQueryPayload(
  payload: unknown,
): payload is LogQueryPayload {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return false;
  }
  let from = (payload as Record<string, unknown>).from;
  if (!from || typeof from !== 'object' || Array.isArray(from)) {
    return false;
  }
  let f = from as Record<string, unknown>;
  return 'log' in f || 'logs' in f;
}

export async function executeLogQueryPostgres(
  dbAdapter: DBAdapter,
  realmURL: URL,
  payload: LogQueryPayload,
): Promise<LogQueryResult> {
  if (dbAdapter.kind !== 'pg') {
    return { data: [], meta: { page: { total: 0, hasMore: false } } };
  }

  let values: unknown[] = [realmURL.href];
  let conds: string[] = ['realm_url = $1'];
  let from = payload.from;

  if (typeof from.log === 'string') {
    values.push(resolveLogUrl(from.log, realmURL));
    conds.push(`url = $${values.length}::text`);
  } else if (Array.isArray(from.logs)) {
    if (from.logs.length === 0) {
      return { data: [], meta: { page: { total: 0, hasMore: false } } };
    }
    values.push(from.logs.map((l) => resolveLogUrl(String(l), realmURL)));
    conds.push(`url = ANY($${values.length}::text[])`);
  } else if (
    from.logs &&
    typeof from.logs === 'object' &&
    'under' in from.logs &&
    typeof from.logs.under === 'string'
  ) {
    let prefix = resolveLogUrl(from.logs.under, realmURL);
    values.push(`${prefix.replace(/[%_\\]/g, '\\$&')}%`);
    conds.push(`url LIKE $${values.length}::text ESCAPE '\\'`);
  } else {
    throw new InvalidQueryError(
      'from: log query requires "log" string or "logs" array / { under }',
    );
  }

  if (payload.filter) {
    let filterSql = compileLogFilter(payload.filter, values);
    if (filterSql) conds.push(filterSql);
  }

  let whereSql = `WHERE ${conds.join(' AND ')}`;
  let size = Math.max(
    0,
    Math.min(Number(payload.page?.size ?? 50), MAX_LOG_PAGE_SIZE),
  );
  let pageNumber = Math.max(0, Math.floor(Number(payload.page?.number ?? 0)));
  let offset = pageNumber * size;

  if (payload.group && payload.group.by) {
    let byList = Array.isArray(payload.group.by)
      ? payload.group.by
      : [payload.group.by];
    let groupExprs = byList.map((k) => logFieldExpr(k, values));
    let selectParts = groupExprs.map((expr, idx) => `${expr} AS _g${idx}`);
    let aggEntries = Object.entries(payload.group.aggregates ?? {});
    for (let i = 0; i < aggEntries.length; i++) {
      let [, spec] = aggEntries[i];
      if (spec.count) {
        selectParts.push(`COUNT(*)::int AS _a${i}`);
      } else if (typeof spec.latest === 'string') {
        let expr = logFieldExpr(spec.latest, values);
        selectParts.push(
          `(ARRAY_AGG(${expr} ORDER BY at DESC NULLS LAST, line_no DESC))[1] AS _a${i}`,
        );
      } else if (typeof spec.sum === 'string') {
        let expr = logFieldExpr(spec.sum, values);
        selectParts.push(
          `SUM(CASE WHEN ${expr} ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (${expr})::double precision ELSE 0 END) AS _a${i}`,
        );
      } else if (typeof spec.min === 'string') {
        let expr = logFieldExpr(spec.min, values);
        selectParts.push(`MIN(${expr}) AS _a${i}`);
      } else if (typeof spec.max === 'string') {
        let expr = logFieldExpr(spec.max, values);
        selectParts.push(`MAX(${expr}) AS _a${i}`);
      }
    }
    let groupBySql = groupExprs.join(', ');
    if (size === 0) {
      return {
        data: [],
        meta: {
          page: {
            total: 0,
            hasMore: false,
          },
        },
      };
    }
    let groupedSql = `SELECT ${selectParts.join(', ')} FROM boxel_log_lines ${whereSql} GROUP BY ${groupBySql} ORDER BY _g0 ASC NULLS LAST LIMIT ${size + 1} OFFSET ${offset}`;
    let gRows: Array<Record<string, unknown>>;
    try {
      gRows = (await dbAdapter.execute(groupedSql, {
        bind: values as any[],
      })) as Array<Record<string, unknown>>;
    } catch (err: any) {
      if (err?.code === '42P01') {
        throw new InvalidQueryError(
          'Log query storage (boxel_log_lines) is not provisioned in this environment',
        );
      }
      throw err;
    }
    let hasMore = gRows.length > size;
    let slice = hasMore ? gRows.slice(0, size) : gRows;
    let data: LogRow[] = slice.map((r) => {
      let groupObj: Record<string, unknown> = {};
      byList.forEach((k, idx) => {
        groupObj[k] = r[`_g${idx}`];
      });
      let out: LogRow = { group: groupObj };
      aggEntries.forEach(([name], idx) => {
        out[name] = r[`_a${idx}`];
      });
      return out;
    });
    return {
      data,
      meta: {
        page: {
          total: offset + data.length + (hasMore ? 1 : 0),
          hasMore,
        },
      },
    };
  }

  // Snapshot WHERE bind values before appending ORDER BY expressions so
  // COUNT(*) and facet queries never receive extra sort placeholders.
  let whereValues = [...values];
  let sortValues = [...whereValues];
  let orderParts: string[] = [];
  if (Array.isArray(payload.sort) && payload.sort.length > 0) {
    for (let s of payload.sort) {
      let dir = s.direction?.toLowerCase() === 'asc' ? 'ASC' : 'DESC';
      if (s.by === 'at') orderParts.push(`at ${dir} NULLS LAST`);
      else if (s.by === 'line' || s.by === 'line_no')
        orderParts.push(`line_no ${dir}`);
      else if (s.by === 'actor') orderParts.push(`actor ${dir} NULLS LAST`);
      else if (s.by === 'file' || s.by === 'url') orderParts.push(`url ${dir}`);
      else {
        let expr = logFieldExpr(s.by, sortValues);
        orderParts.push(`${expr} ${dir} NULLS LAST`);
      }
    }
  }
  orderParts.push('at DESC NULLS LAST', 'line_no DESC');

  let rows: Array<{
    line_no: number;
    url: string;
    at: Date | string | null;
    actor: string | null;
    entry: Record<string, unknown>;
  }>;
  let countRows: Array<{ total: number }>;
  try {
    [rows, countRows] = await Promise.all([
      size > 0
        ? (dbAdapter.execute(
            `SELECT line_no, url, at, actor, entry FROM boxel_log_lines ${whereSql} ORDER BY ${orderParts.join(', ')} LIMIT ${size} OFFSET ${offset}`,
            { bind: sortValues as any[] },
          ) as Promise<
            Array<{
              line_no: number;
              url: string;
              at: Date | string | null;
              actor: string | null;
              entry: Record<string, unknown>;
            }>
          >)
        : Promise.resolve([]),
      payload.page?.total === 'none'
        ? Promise.resolve([{ total: 0 }])
        : (dbAdapter.execute(
            `SELECT COUNT(*)::int AS total FROM boxel_log_lines ${whereSql}`,
            { bind: whereValues as any[] },
          ) as Promise<Array<{ total: number }>>),
    ]);
  } catch (err: any) {
    if (err?.code === '42P01') {
      throw new InvalidQueryError(
        'Log query storage (boxel_log_lines) is not provisioned in this environment',
      );
    }
    throw err;
  }

  let total = Number(countRows[0]?.total ?? rows.length);
  let data: LogRow[] = rows.map((r) => ({
    line: r.line_no,
    file: r.url,
    at: r.at instanceof Date ? r.at.toISOString() : (r.at ?? undefined),
    actor: r.actor ?? undefined,
    entry: r.entry,
  }));

  let wireFacets:
    | Record<string, Array<{ value: string | null; count: number }>>
    | undefined;
  if (Array.isArray(payload.facets) && payload.facets.length > 0) {
    wireFacets = {};
    for (let f of payload.facets) {
      let fValues = [...whereValues];
      let fExpr = logFieldExpr(f.by, fValues);
      let fLimit = Math.max(1, Math.min(Number(f.limit ?? f.size ?? 25), 200));
      let fRows = (await dbAdapter.execute(
        `SELECT ${fExpr} AS val, COUNT(*)::int AS cnt FROM boxel_log_lines ${whereSql} AND ${fExpr} IS NOT NULL GROUP BY ${fExpr} ORDER BY cnt DESC, val ASC LIMIT ${fLimit}`,
        { bind: fValues as any[] },
      )) as Array<{ val: string | null; cnt: number }>;
      wireFacets[f.by] = fRows.map((fr) => ({
        value: fr.val,
        count: Number(fr.cnt),
      }));
    }
  }

  return {
    data,
    meta: {
      page: {
        total,
        hasMore: size > 0 ? offset + data.length < total : false,
      },
      ...(wireFacets ? { facets: wireFacets } : {}),
    },
  };
}
