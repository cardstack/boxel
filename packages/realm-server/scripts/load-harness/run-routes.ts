#!/usr/bin/env node
// Measures what a page request costs on each kind of host route: a fixed
// route as the baseline, and each dynamic form, which runs a load by id or
// an indexed search per level, plus one for each sibling that missed first.
//
//   node run-routes.ts --site <host URL> --manifest ./blog.manifest.json
//   node run-routes.ts --site … --manifest … --mode concurrent \
//     --concurrency 1,8,32 --duration 30
//
// `blog-routes/generate-realm.ts` writes a realm and its manifest, and
// `blog-routes/mount-site.ts` serves the realm at a host URL. A manifest
// names each scenario's request paths and the status a correct answer has.
//
// `serial` sends one request at a time per scenario: the time a route adds
// with no contention. `concurrent` runs every scenario at once from a pool
// of closed-loop clients for each concurrency level: how the time grows, and
// what the server and the database do, as the request rate rises.
//
// Requests ask for HTML, as a browser's navigation does, and carry no
// credentials, as a visitor on a host URL is anonymous. Each picks a path at
// random from its scenario, so the run spreads over the realm's cards rather
// than asking one question again.
//
// `--psql` names a command that runs `psql` against the realm server's
// database, for example `"docker exec -i boxel-pg psql -U postgres -d
// boxel"`. The run then reads the database's statement and row counters
// before and after each phase and reports them per request. They count the
// whole database, so another client's work in the same window is counted
// too: read them on a quiet stack, and against an idle window of the same
// length (`--idle-window`). `--server-pid` samples the realm server
// process's CPU and memory during each phase; it works only where the
// driver runs on the same machine as the server.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import {
  ensureTrailingSlash,
  exitIfProduction,
  parseArgsOrExit,
  percentile,
} from './lib/common.ts';

let args = parseArgsOrExit(process.argv.slice(2), {
  site: '',
  manifest: '',
  mode: 'serial',
  // Comma-separated scenario names; all of the manifest's by default.
  scenarios: '',
  // serial: timed requests per scenario, after the warm-up ones.
  requests: 200,
  warmup: 20,
  // concurrent: client counts, and seconds per level.
  concurrency: '1,8,32',
  duration: 30,
  // concurrent: seconds at the start of each level left out of the figures,
  // while sockets open and the pool fills.
  settle: 3,
  psql: '',
  serverPid: 0,
  // Seconds of no requests whose database counters are reported beside the
  // first phase's, as the background the stack produces on its own.
  idleWindow: 0,
  seed: 1,
});

if (!args.site || !args.manifest) {
  console.error('--site <host URL> and --manifest <file> are required');
  process.exit(1);
}
let site = ensureTrailingSlash(args.site);
exitIfProduction(site);

interface Scenario {
  describe: string;
  expect: number;
  paths: string[];
  // The scenario serving the same type of card through a fixed route, whose
  // p50 this one's is read against.
  baseline?: string;
}
let manifest = JSON.parse(readFileSync(args.manifest, 'utf8')) as {
  scenarios: Record<string, Scenario>;
};
let names = args.scenarios
  ? args.scenarios.split(',').map((s) => s.trim())
  : Object.keys(manifest.scenarios);
for (let name of names) {
  if (!manifest.scenarios[name]) {
    console.error(`The manifest has no scenario ${name}`);
    process.exit(1);
  }
}

// A seeded generator, so two runs with the same seed ask for the same paths
// in the same order.
let state = args.seed >>> 0 || 1;
function random(): number {
  state ^= state << 13;
  state ^= state >>> 17;
  state ^= state << 5;
  return (state >>> 0) / 0x100000000;
}
function pick<T>(list: T[]): T {
  return list[Math.floor(random() * list.length)];
}

interface Sample {
  ms: number;
  status: number;
  bytes: number;
}

async function request(path: string): Promise<Sample> {
  let url = new URL(path.replace(/^\//, ''), site).href;
  let start = performance.now();
  let status = 0;
  let bytes = 0;
  try {
    let response = await fetch(url, {
      headers: { Accept: 'text/html' },
      redirect: 'manual',
    });
    status = response.status;
    bytes = (await response.arrayBuffer()).byteLength;
  } catch {
    status = 0;
  }
  return { ms: performance.now() - start, status, bytes };
}

function stats(samples: Sample[]) {
  let ms = samples.map((s) => s.ms).sort((a, b) => a - b);
  let mean = ms.reduce((a, b) => a + b, 0) / (ms.length || 1);
  return {
    n: ms.length,
    p50: percentile(ms, 50),
    p90: percentile(ms, 90),
    p99: percentile(ms, 99),
    mean,
  };
}

function statusTally(samples: Sample[], expect: number): string {
  let tally = new Map<number, number>();
  for (let s of samples) {
    tally.set(s.status, (tally.get(s.status) ?? 0) + 1);
  }
  let wrong = samples.filter((s) => s.status !== expect).length;
  let parts = [...tally].map(([status, count]) => `${status}×${count}`);
  return `${parts.join(' ')}${wrong ? ` (${wrong} not ${expect})` : ''}`;
}

const ms = (n: number) => `${Math.round(n)}`.padStart(6);

// Database counters, summed over the database. `pg_stat_database` and
// `pg_stat_user_tables` are cumulative, so a phase's work is the difference.
const DB_COUNTERS_SQL = `
select json_build_object(
  'xact', (select xact_commit + xact_rollback from pg_stat_database where datname = current_database()),
  'tupReturned', (select tup_returned from pg_stat_database where datname = current_database()),
  'tupFetched', (select tup_fetched from pg_stat_database where datname = current_database()),
  'blksHit', (select blks_hit from pg_stat_database where datname = current_database()),
  'blksRead', (select blks_read from pg_stat_database where datname = current_database()),
  'indexSeqScan', (select coalesce(sum(seq_scan), 0) from pg_stat_user_tables where relname = 'boxel_index'),
  'indexIdxScan', (select coalesce(sum(idx_scan), 0) from pg_stat_user_tables where relname = 'boxel_index'),
  'active', (select count(*) from pg_stat_activity where datname = current_database() and state = 'active')
)`;
type DbCounters = Record<string, number>;

const run = promisify(execFile);

// Asynchronous, so a read taken while clients run doesn't stall them.
async function readDb(): Promise<DbCounters | undefined> {
  if (!args.psql) {
    return undefined;
  }
  // pg_stat counters are read through a snapshot cached per transaction;
  // clearing it makes the read current.
  let sql = `select pg_stat_clear_snapshot(); ${DB_COUNTERS_SQL.replace(/\n/g, ' ')};`;
  let stdout: string;
  try {
    ({ stdout } = await run('sh', ['-c', `${args.psql} -AtX -c "${sql}"`]));
  } catch (e) {
    console.error(`psql failed: ${e instanceof Error ? e.message : e}`);
    return undefined;
  }
  let line = stdout.trim().split('\n').pop() ?? '';
  return { ...(JSON.parse(line) as DbCounters), at: performance.now() };
}

// The database's own rate of each counter per second while this driver
// sends nothing, from `--idle-window`. Each phase's figures have it taken
// off, so what is left is the work the requests caused.
let background: DbCounters | undefined;

// A backend reports its counters at most once a second, so a read right
// after the last request can miss that request's work.
async function statsFlush(): Promise<void> {
  if (args.psql) {
    await new Promise((r) => setTimeout(r, 1500));
  }
}

function dbDelta(before?: DbCounters, after?: DbCounters) {
  if (!before || !after) {
    return undefined;
  }
  let seconds = (after.at - before.at) / 1000;
  let out: DbCounters = {};
  for (let key of Object.keys(after)) {
    if (key !== 'active' && key !== 'at') {
      let raw = Number(after[key]) - Number(before[key]);
      out[key] = Math.max(0, raw - (background?.[key] ?? 0) * seconds);
    }
  }
  return out;
}

function describeDb(delta: DbCounters | undefined, requests: number): string {
  if (!delta) {
    return '';
  }
  let per = (key: string) =>
    requests ? (delta[key] / requests).toFixed(1) : '-';
  let net = background ? ', idle rate taken off' : '';
  return (
    `  db${net}: ${Math.round(delta.xact)} transactions (${per('xact')}/req), ` +
    `boxel_index scans ${Math.round(delta.indexIdxScan)} by index (${per('indexIdxScan')}/req) ` +
    `and ${Math.round(delta.indexSeqScan)} sequential (${per('indexSeqScan')}/req), ` +
    `rows returned ${Math.round(delta.tupReturned)} (${per('tupReturned')}/req), ` +
    `buffer hits ${Math.round(delta.blksHit)} (${per('blksHit')}/req), reads ${Math.round(delta.blksRead)}`
  );
}

// CPU and resident memory of the realm server process, sampled every
// second while a phase runs.
function sampleServer(): () => string {
  if (!args.serverPid) {
    return () => '';
  }
  let cpu: number[] = [];
  let rss: number[] = [];
  let active: number[] = [];
  let timer = setInterval(async () => {
    try {
      let { stdout } = await run('ps', [
        '-o',
        '%cpu=,rss=',
        '-p',
        String(args.serverPid),
      ]);
      let [c, r] = stdout.trim().split(/\s+/).map(Number);
      if (Number.isFinite(c)) {
        cpu.push(c);
        rss.push(r / 1024);
      }
    } catch {
      // The process is gone; the summary says there were no samples.
    }
    let db = await readDb();
    if (db) {
      active.push(Number(db.active));
    }
  }, 1000);
  return () => {
    clearInterval(timer);
    if (!cpu.length) {
      return '  server: no samples';
    }
    let sorted = [...cpu].sort((a, b) => a - b);
    let mean = cpu.reduce((a, b) => a + b, 0) / cpu.length;
    let line =
      `  server: CPU mean ${Math.round(mean)}% p90 ${Math.round(percentile(sorted, 90))}% ` +
      `(100% = one core), RSS max ${Math.round(Math.max(...rss))} MB`;
    if (active.length) {
      line += `, db active connections max ${Math.max(...active)}`;
    }
    return line;
  };
}

function header(): void {
  console.log(`Site: ${site}`);
  console.log(`Mode: ${args.mode}  scenarios: ${names.join(', ')}`);
  for (let name of names) {
    let s = manifest.scenarios[name];
    console.log(`  ${name}: ${s.describe} (${s.paths.length} paths)`);
  }
  console.log(
    'Times are end to end from this driver, in ms, including the page body.',
  );
}

async function idleWindow(): Promise<void> {
  if (!args.idleWindow || !args.psql) {
    return;
  }
  let before = await readDb();
  await new Promise((r) => setTimeout(r, args.idleWindow * 1000));
  let after = await readDb();
  let delta = dbDelta(before, after);
  if (delta && before && after) {
    let seconds = (after.at - before.at) / 1000;
    background = {};
    for (let [key, value] of Object.entries(delta)) {
      background[key] = value / seconds;
    }
    console.log(
      `\nIdle window, ${args.idleWindow}s with no requests from this driver, per second:`,
    );
    console.log(
      `  ${Object.entries(background)
        .map(([key, value]) => `${key} ${value.toFixed(1)}`)
        .join(', ')}`,
    );
  }
}

// The p50 a scenario adds over its baseline's, for a baseline measured in
// the same phase.
function overBaseline(
  scenario: Scenario,
  p50: number,
  p50s: Map<string, number>,
): string {
  let base = scenario.baseline ? p50s.get(scenario.baseline) : undefined;
  let text =
    base === undefined
      ? ''
      : `${p50 - base >= 0 ? '+' : ''}${Math.round(p50 - base)} vs ${scenario.baseline}`;
  return text.padEnd(17);
}

async function runSerial(): Promise<void> {
  console.log(
    `\n${'scenario'.padEnd(18)}     n    p50    p90    p99   mean  p50 over baseline  statuses`,
  );
  let p50s = new Map<string, number>();
  for (let name of names) {
    let scenario = manifest.scenarios[name];
    for (let i = 0; i < args.warmup; i++) {
      await request(pick(scenario.paths));
    }
    let before = await readDb();
    let done = sampleServer();
    let samples: Sample[] = [];
    for (let i = 0; i < args.requests; i++) {
      samples.push(await request(pick(scenario.paths)));
    }
    let server = done();
    await statsFlush();
    let after = await readDb();
    let s = stats(samples);
    p50s.set(name, s.p50);
    console.log(
      `${name.padEnd(18)} ${String(s.n).padStart(5)} ${ms(s.p50)} ${ms(s.p90)} ${ms(s.p99)} ${ms(s.mean)}  ${overBaseline(scenario, s.p50, p50s)}  ${statusTally(samples, scenario.expect)}`,
    );
    let db = describeDb(dbDelta(before, after), samples.length);
    if (db) {
      console.log(db);
    }
    if (server) {
      console.log(server);
    }
  }
}

async function runConcurrent(): Promise<void> {
  let levels = args.concurrency
    .split(',')
    .map((n) => Number(n.trim()))
    .filter((n) => n > 0);
  for (let clients of levels) {
    let samples = new Map<string, Sample[]>(names.map((n) => [n, []]));
    let settleUntil = performance.now() + args.settle * 1000;
    let stopAt = settleUntil + args.duration * 1000;
    let before: DbCounters | undefined;
    let done: (() => string) | undefined;
    let settleTimer = setTimeout(async () => {
      done = sampleServer();
      before = await readDb();
    }, args.settle * 1000);
    let worker = async (index: number) => {
      // Each client walks the scenarios in turn, from its own offset, so
      // every level asks for an even mix.
      let turn = index;
      while (performance.now() < stopAt) {
        let name = names[turn++ % names.length];
        let sample = await request(pick(manifest.scenarios[name].paths));
        if (performance.now() - sample.ms >= settleUntil) {
          samples.get(name)!.push(sample);
        }
      }
    };
    await Promise.all(Array.from({ length: clients }, (_, i) => worker(i)));
    clearTimeout(settleTimer);
    let server = done?.() ?? '';
    await statsFlush();
    let delta = dbDelta(before, await readDb());
    let total = [...samples.values()].reduce((a, s) => a + s.length, 0);
    console.log(
      `\n${clients} concurrent clients, ${args.duration}s: ${total} requests, ${(total / args.duration).toFixed(1)}/s`,
    );
    console.log(
      `${'scenario'.padEnd(18)}     n    p50    p90    p99   mean  p50 over baseline  statuses`,
    );
    let p50s = new Map<string, number>(
      names.map((name) => [name, stats(samples.get(name)!).p50]),
    );
    for (let name of names) {
      let list = samples.get(name)!;
      let s = stats(list);
      let scenario = manifest.scenarios[name];
      console.log(
        `${name.padEnd(18)} ${String(s.n).padStart(5)} ${ms(s.p50)} ${ms(s.p90)} ${ms(s.p99)} ${ms(s.mean)}  ${overBaseline(scenario, s.p50, p50s)}  ${statusTally(list, scenario.expect)}`,
      );
    }
    let db = describeDb(delta, total);
    if (db) {
      console.log(db);
    }
    if (server) {
      console.log(server);
    }
  }
}

header();
await idleWindow();
if (args.mode === 'serial') {
  await runSerial();
} else if (args.mode === 'concurrent') {
  await runConcurrent();
} else {
  console.error(`--mode is serial or concurrent, not ${args.mode}`);
  process.exit(1);
}
