// Reading the measurements back: percentiles, the telemetry lines from Loki,
// and EFS and load balancer metrics from CloudWatch.

import { aws } from './target.ts';

export function percentile(values: number[], p: number): number | undefined {
  if (values.length === 0) return undefined;
  let sorted = [...values].sort((a, b) => a - b);
  let index = Math.min(
    sorted.length - 1,
    Math.ceil((p / 100) * sorted.length) - 1,
  );
  return sorted[Math.max(0, index)];
}

export function summary(values: number[]) {
  return {
    n: values.length,
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    p99: percentile(values, 99),
    max: values.length ? Math.max(...values) : undefined,
  };
}

export interface LokiLine {
  ts: number; // ms
  labels: Record<string, string>;
  line: string;
}

export interface Loki {
  query(logql: string, startMs: number, endMs: number): Promise<LokiLine[]>;
}

// Loki over its HTTP API, with the token and URL tail-logs.sh reads from SSM.
// Pages forward through the window, since one response holds at most 5000
// lines.
export async function openLoki(
  env: 'local' | 'staging',
  awsProfile: string,
): Promise<Loki> {
  let base = 'http://localhost:3100/loki';
  let headers: Record<string, string> = {};
  if (env === 'staging') {
    let token = (
      await aws(awsProfile, [
        'ssm',
        'get-parameter',
        '--name',
        '/staging/loki/auth_token',
        '--with-decryption',
        '--query',
        'Parameter.Value',
        '--output',
        'text',
      ])
    ).trim();
    base = (
      await aws(awsProfile, [
        'ssm',
        'get-parameter',
        '--name',
        '/staging/loki/public_url',
        '--query',
        'Parameter.Value',
        '--output',
        'text',
      ])
    ).trim();
    headers.Authorization = `Bearer ${token}`;
  }
  return {
    async query(logql, startMs, endMs) {
      let lines: LokiLine[] = [];
      // Staging's Loki times out (504) on a range much over an hour, so
      // the range is read in 15-minute chunks.
      for (let chunk = startMs; chunk < endMs; chunk += LOKI_CHUNK_MS) {
        lines.push(
          ...(await queryChunk(
            logql,
            chunk,
            Math.min(chunk + LOKI_CHUNK_MS, endMs),
          )),
        );
      }
      return lines;
    },
  };

  async function queryChunk(
    logql: string,
    startMs: number,
    endMs: number,
  ): Promise<LokiLine[]> {
    let lines: LokiLine[] = [];
    let startNs = BigInt(startMs) * 1_000_000n;
    // Chunks share boundaries, so each ends just before the next starts.
    let endNs = BigInt(endMs) * 1_000_000n - 1n;
    for (;;) {
      let url = new URL(`${base}/api/v1/query_range`);
      url.searchParams.set('query', logql);
      url.searchParams.set('start', String(startNs));
      url.searchParams.set('end', String(endNs));
      url.searchParams.set('limit', '5000');
      url.searchParams.set('direction', 'forward');
      let response = await fetch(url, { headers });
      if (!response.ok) {
        throw new Error(
          `Loki answered ${response.status}: ${await response.text()}`,
        );
      }
      let body = (await response.json()) as {
        data: {
          result: {
            stream: Record<string, string>;
            values: [string, string][];
          }[];
        };
      };
      let batch: {
        ns: bigint;
        labels: Record<string, string>;
        line: string;
      }[] = [];
      for (let stream of body.data.result) {
        for (let [ns, line] of stream.values) {
          batch.push({ ns: BigInt(ns), labels: stream.stream, line });
        }
      }
      batch.sort((a, b) => (a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : 0));
      for (let entry of batch) {
        lines.push({
          ts: Number(entry.ns / 1_000_000n),
          labels: entry.labels,
          line: entry.line,
        });
      }
      if (batch.length < 5000) break;
      startNs = batch[batch.length - 1].ns + 1n;
    }
    return lines;
  }
}

const LOKI_CHUNK_MS = 15 * 60_000;

// The JSON records of one telemetry channel. A record's JSON may sit after a
// logger prefix, so the parse starts at the first brace.
export async function channelRecords<T = Record<string, unknown>>(
  loki: Loki,
  env: 'local' | 'staging',
  service: string,
  channel: string,
  startMs: number,
  endMs: number,
): Promise<(T & { ts: number })[]> {
  let lines = await loki.query(
    `{env="${env}", service="${service}"} |= "${channel}"`,
    startMs,
    endMs,
  );
  let records: (T & { ts: number })[] = [];
  for (let { ts, line } of lines) {
    try {
      // Deployed lines are FireLens's wrapper, with the logged line in `log`.
      let wrapped = JSON.parse(line);
      if (typeof wrapped?.log === 'string') line = wrapped.log;
    } catch {
      // a bare line
    }
    let brace = line.indexOf('{');
    if (brace === -1) continue;
    try {
      let record = JSON.parse(line.slice(brace));
      if (record.channel === channel) {
        records.push({ ...record, ts });
      }
    } catch {
      // not a record
    }
  }
  return records;
}

export interface MetricPoint {
  t: string;
  value: number;
}

export async function cloudwatch(
  awsProfile: string,
  namespace: string,
  metric: string,
  dimensions: Record<string, string>,
  stat: string,
  startMs: number,
  endMs: number,
  periodSeconds = 60,
): Promise<MetricPoint[]> {
  let out = await aws(awsProfile, [
    'cloudwatch',
    'get-metric-statistics',
    '--namespace',
    namespace,
    '--metric-name',
    metric,
    '--dimensions',
    ...Object.entries(dimensions).map(
      ([Name, Value]) => `Name=${Name},Value=${Value}`,
    ),
    '--start-time',
    new Date(startMs).toISOString(),
    '--end-time',
    new Date(endMs).toISOString(),
    '--period',
    String(periodSeconds),
    ...(stat.startsWith('p')
      ? ['--extended-statistics', stat]
      : ['--statistics', stat]),
    '--output',
    'json',
  ]);
  let points = JSON.parse(out).Datapoints as Record<string, unknown>[];
  return points
    .map((p) => ({
      t: p.Timestamp as string,
      value: stat.startsWith('p')
        ? ((p.ExtendedStatistics as Record<string, number>)[stat] ?? NaN)
        : (p[stat] as number),
    }))
    .sort((a, b) => a.t.localeCompare(b.t));
}
