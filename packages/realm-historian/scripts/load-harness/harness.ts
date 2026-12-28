// The realm history load harness: production-shaped write load against
// test realms it creates, and the measurements Gate 2 reads back. See
// README.md for the procedure and what each measurement answers.
//
//   node harness.ts setup    --env staging --profile @me:stack.cards --realms 6
//   node harness.ts load     --state <file> --duration 30m [workload flags]
//   node harness.ts scan     --state <file> [--files 300 --bytes 2000]
//   node harness.ts probe    --state <file> --duration 30m [--url <file url> ...]
//   node harness.ts collect  --state <file> --from <iso> --to <iso>
//   node harness.ts teardown --state <file>

import { parseArgs } from 'node:util';
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Boxel, DEFAULT_BOXEL_CLI, type WriteOutcome } from './lib/boxel.ts';
import { aws, localTarget, stagingTarget, type Target } from './lib/target.ts';
import {
  channelRecords,
  cloudwatch,
  openLoki,
  summary,
} from './lib/measure.ts';

// Telemetry records are read loosely: each kind has its own fields.

type Rec = Record<string, any>;

interface State {
  env: 'local' | 'staging';
  profile: string;
  runId: string;
  out: string;
  realms: { url: string; enabled: boolean }[];
  createdAt: string;
}

let [command, ...argv] = process.argv.slice(2);
let { values: args } = parseArgs({
  args: argv,
  options: {
    env: { type: 'string', default: 'staging' },
    profile: { type: 'string' },
    boxelCli: { type: 'string', default: DEFAULT_BOXEL_CLI },
    awsProfile: { type: 'string', default: 'cardstack-mfa' },
    readAwsProfile: { type: 'string', default: 'claude-staging' },
    checkout: { type: 'string', default: process.cwd() },
    realmsRoot: { type: 'string' },
    state: { type: 'string' },
    out: { type: 'string' },
    realms: { type: 'string', default: '6' },
    control: { type: 'string', default: '1' },
    duration: { type: 'string', default: '10m' },
    // Workload rates. 0 turns a workload off.
    editors: { type: 'string', default: '2' }, // autosave editors per realm
    burstWrites: { type: 'string', default: '12' },
    burstIntervalMs: { type: 'string', default: '400' },
    burstGapS: { type: 'string', default: '20' },
    contentionEveryS: { type: 'string', default: '60' },
    appendEveryMs: { type: 'string', default: '2000' },
    appendBytes: { type: 'string', default: '512' },
    binaryEveryS: { type: 'string', default: '300' },
    binaryMB: { type: 'string', default: '5,20,50' },
    pushEveryS: { type: 'string', default: '600' },
    pushFiles: { type: 'string', default: '300' },
    pushChanged: { type: 'string', default: '60' },
    files: { type: 'string', default: '300' },
    bytes: { type: 'string', default: '2000' },
    url: { type: 'string', multiple: true },
    intervalMs: { type: 'string', default: '2000' },
    from: { type: 'string' },
    to: { type: 'string' },
    efs: { type: 'string' },
    targetGroup: { type: 'string' },
    loadBalancer: { type: 'string' },
    name: { type: 'string' },
    off: { type: 'boolean', default: false },
  },
  strict: true,
});

function durationMs(value: string): number {
  let match = /^(\d+)(s|m|h)$/.exec(value);
  if (!match) throw new Error(`bad duration ${value}`);
  return (
    Number(match[1]) *
    { s: 1000, m: 60_000, h: 3_600_000 }[match[2] as 's' | 'm' | 'h']
  );
}

function loadState(): State {
  if (!args.state) throw new Error('--state is required');
  return JSON.parse(readFileSync(args.state, 'utf8')) as State;
}

function targetFor(env: string): Target {
  if (env === 'staging') return stagingTarget({ awsProfile: args.awsProfile! });
  if (!args.realmsRoot) throw new Error('--realmsRoot is required locally');
  return localTarget({
    checkout: resolve(args.checkout!),
    realmsRoot: resolve(args.realmsRoot),
  });
}

function log(message: string): void {
  console.log(`${new Date().toISOString()} ${message}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function cardJson(title: string, notes: string): string {
  return JSON.stringify(
    {
      data: {
        type: 'card',
        attributes: { cardInfo: { name: title, summary: title, notes } },
        meta: {
          adoptsFrom: {
            module: 'https://cardstack.com/base/card-api',
            name: 'CardDef',
          },
        },
      },
    },
    null,
    2,
  );
}

function text(bytes: number): string {
  return randomBytes(Math.ceil(bytes / 2))
    .toString('hex')
    .slice(0, bytes);
}

// ---------------------------------------------------------------- setup

async function setup(): Promise<void> {
  if (!args.profile) throw new Error('--profile is required');
  let boxel = await Boxel.open(args.profile, args.boxelCli!);
  let target = targetFor(args.env!);
  let runId = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
  let out = resolve(args.out ?? join(process.cwd(), `rh-load-${runId}`));
  mkdirSync(out, { recursive: true });
  let enabledCount = Number(args.realms);
  let controlCount = Number(args.control);
  let state: State = {
    env: args.env as State['env'],
    profile: args.profile,
    runId,
    out,
    realms: [],
    createdAt: new Date().toISOString(),
  };
  for (let i = 0; i < enabledCount + controlCount; i++) {
    let enabled = i < enabledCount;
    let name = `rh-load-${runId}-${enabled ? 'r' : 'control'}${i}`;
    log(`creating ${name}`);
    let url = await boxel.createRealm(name, `History load ${runId} ${i}`);
    // Seed: cards for the editors, a small log that grows below the size
    // threshold, and one just under it that appends push past it.
    for (let c = 0; c < 20; c++) {
      await mustWrite(
        boxel.writeSource(
          url,
          `Cards/card-${c}.json`,
          cardJson(`Card ${c}`, text(2000)),
        ),
        `seed card ${c}`,
      );
    }
    await mustWrite(
      boxel.writeSource(url, 'logs/small.txt', 'start\n'),
      'seed small log',
    );
    await mustWrite(
      boxel.writeSource(url, 'logs/large.txt', text(4_800_000) + '\n'),
      'seed large log',
    );
    if (enabled) {
      log(
        await target.sh(
          `NODE_NO_WARNINGS=1 node scripts/enable.ts '${url}' on`,
        ),
      );
    }
    state.realms.push({ url, enabled });
  }
  let statePath = join(out, 'state.json');
  writeFileSync(statePath, JSON.stringify(state, null, 2));
  log(`state written to ${statePath}`);
}

async function mustWrite(
  pending: Promise<WriteOutcome>,
  what: string,
): Promise<void> {
  let outcome = await pending;
  if (!outcome.ok)
    throw new Error(`${what} failed: ${outcome.status} ${outcome.error}`);
}

// ---------------------------------------------------------------- load

async function load(): Promise<void> {
  let state = loadState();
  let boxel = await Boxel.open(state.profile, args.boxelCli!);
  let until = Date.now() + durationMs(args.duration!);
  let file = join(
    state.out,
    `writes-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`,
  );
  let record = (
    kind: string,
    realm: string,
    path: string,
    outcome: WriteOutcome,
    extra = {},
  ) =>
    appendFileSync(
      file,
      JSON.stringify({
        t: Date.now(),
        kind,
        realm,
        enabled: state.realms.find((r) => r.url === realm)?.enabled,
        path,
        ...outcome,
        ...extra,
      }) + '\n',
    );
  let running = () => Date.now() < until;
  // A loop's pause ends with the run, so the process exits when it does.
  let pause = (ms: number) =>
    sleep(Math.max(0, Math.min(ms, until - Date.now())));
  let loops: Promise<void>[] = [];

  for (let { url } of state.realms) {
    // Autosave editors: bursts of writes to one card, the way the host saves
    // while someone types, then a pause.
    for (let e = 0; e < Number(args.editors); e++) {
      loops.push(
        (async () => {
          await pause(Math.random() * Number(args.burstGapS) * 1000);
          let n = 0;
          while (running()) {
            let path = `Cards/card-${e * 5 + (n++ % 5)}.json`;
            let content = text(2000);
            for (let w = 0; w < Number(args.burstWrites) && running(); w++) {
              content = content.slice(0, -40) + text(40);
              record(
                'autosave',
                url,
                path,
                await boxel.writeSource(
                  url,
                  path,
                  cardJson(`Card ${path}`, content),
                ),
              );
              await pause(Number(args.burstIntervalMs));
            }
            await pause(Number(args.burstGapS) * 1000 * (0.5 + Math.random()));
          }
        })(),
      );
    }
    // Contention: two writers on one path at once, the second as the AI
    // assistant, so it is a different group and the first can be superseded.
    if (Number(args.contentionEveryS) > 0) {
      loops.push(
        (async () => {
          while (running()) {
            await pause(
              Number(args.contentionEveryS) * 1000 * (0.5 + Math.random()),
            );
            let path = 'Cards/contended.json';
            let [a, b] = await Promise.all([
              boxel.writeSource(url, path, cardJson('host', text(1500))),
              sleep(20).then(() =>
                boxel.writeSource(url, path, cardJson('ai', text(1500)), {
                  'X-Boxel-Write-Channel': 'ai-assistant',
                  'X-Boxel-Write-Tool-Call': randomUUID(),
                }),
              ),
            ]);
            record('contention-host', url, path, a);
            record('contention-ai', url, path, b);
          }
        })(),
      );
    }
    // Append-only files: one below the size threshold, one crossing it.
    if (Number(args.appendEveryMs) > 0) {
      loops.push(
        (async () => {
          let i = 0;
          while (running()) {
            let path = i++ % 2 ? 'logs/large.txt' : 'logs/small.txt';
            record(
              'append',
              url,
              path,
              await boxel.appendLine(url, path, text(Number(args.appendBytes))),
            );
            await pause(Number(args.appendEveryMs));
          }
        })(),
      );
    }
    // Binary replacement at the file limits.
    if (Number(args.binaryEveryS) > 0) {
      let sizes = args.binaryMB!.split(',').map(Number);
      let names: Record<number, string> = {
        5: 'media/image.png',
        20: 'media/audio.mp3',
        50: 'media/video.mp4',
      };
      loops.push(
        (async () => {
          let i = 0;
          await pause(Math.random() * Number(args.binaryEveryS) * 1000);
          while (running()) {
            let mb = sizes[i++ % sizes.length];
            let path = names[mb] ?? `media/blob-${mb}mb.bin`;
            let bytes = randomBytes(mb * 1024 * 1024 - 1024);
            record(
              'binary',
              url,
              path,
              await boxel.writeBinary(url, path, bytes),
              { bytes: bytes.length },
            );
            await pause(Number(args.binaryEveryS) * 1000);
          }
        })(),
      );
    }
    // Bulk pushes: `boxel realm push` of a directory with some files changed.
    if (Number(args.pushEveryS) > 0) {
      loops.push(
        (async () => {
          let dir = join(
            tmpdir(),
            `rh-push-${state.runId}-${new URL(url).pathname.split('/').at(-2)}`,
          );
          mkdirSync(join(dir, 'pushed'), { recursive: true });
          let first = true;
          await pause(Math.random() * Number(args.pushEveryS) * 1000);
          while (running()) {
            let files = Number(args.pushFiles);
            let changed = first ? files : Number(args.pushChanged);
            for (let i = 0; i < changed; i++) {
              let n = first ? i : Math.floor(Math.random() * files);
              writeFileSync(
                join(dir, 'pushed', `doc-${n}.md`),
                `# ${n}\n\n${text(1500)}\n`,
              );
            }
            first = false;
            let result = await boxel.runCli(['realm', 'push', dir, url]);
            record(
              'push',
              url,
              'pushed/',
              {
                ok: result.code === 0,
                status: result.code,
                ms: result.ms,
                error: result.code ? result.stderr.slice(-300) : undefined,
              },
              { files: changed },
            );
            await pause(Number(args.pushEveryS) * 1000);
          }
        })(),
      );
    }
  }
  log(`load running until ${new Date(until).toISOString()}, writing ${file}`);
  await Promise.all(loops);
  log(`load done`);
  printWriteSummary(file);
}

function printWriteSummary(file: string): void {
  let rows = readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  let groups = new Map<string, number[]>();
  let failures = new Map<string, number>();
  for (let row of rows) {
    let key = `${row.kind} ${row.enabled ? 'recorded' : 'control'}`;
    if (!row.ok) failures.set(key, (failures.get(key) ?? 0) + 1);
    else groups.set(key, [...(groups.get(key) ?? []), row.ms]);
  }
  console.table(
    [...groups].map(([key, ms]) => ({
      key,
      ...summary(ms),
      failed: failures.get(key) ?? 0,
    })),
  );
}

// ---------------------------------------------------------------- scan

async function scan(): Promise<void> {
  let state = loadState();
  let target = targetFor(state.env);
  for (let realm of state.realms.filter((r) => r.enabled)) {
    let result = await target.remote([
      'deploy-scan',
      realm.url,
      args.files!,
      args.bytes!,
    ]);
    log(JSON.stringify(result));
    appendFileSync(
      join(state.out, 'scans.jsonl'),
      JSON.stringify({ t: Date.now(), ...(result as object) }) + '\n',
    );
  }
}

// ---------------------------------------------------------------- probe

// Realm-serving latency while something else loads EFS: a read every
// interval of each URL, timed from here.
async function probe(): Promise<void> {
  let state = loadState();
  let boxel = await Boxel.open(state.profile, args.boxelCli!);
  let urls =
    args.url ??
    state.realms
      .filter((r) => !r.enabled)
      .map((r) => `${r.url}Cards/card-0.json`);
  let until = Date.now() + durationMs(args.duration!);
  let file = join(
    state.out,
    `probe-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`,
  );
  log(
    `probing ${urls.length} URLs until ${new Date(until).toISOString()} into ${file}`,
  );
  while (Date.now() < until) {
    for (let url of urls) {
      let split = url.lastIndexOf('/', url.length - 2);
      let outcome = await boxel.read(
        url.slice(0, split + 1),
        url.slice(split + 1),
      );
      appendFileSync(
        file,
        JSON.stringify({ t: Date.now(), url, ...outcome }) + '\n',
      );
    }
    await sleep(Number(args.intervalMs));
  }
}

// ---------------------------------------------------------------- horizon

// What holds the visibility horizon back during a run: the transactions
// older than a second, every --intervalMs, into horizon-*.jsonl.
async function horizon(): Promise<void> {
  let state = loadState();
  let until = Date.now() + durationMs(args.duration!);
  let file = join(
    state.out,
    `horizon-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`,
  );
  let total = 0;
  // One ECS Exec session per five minutes, since a long session can drop;
  // each chunk's rows are appended as soon as it ends.
  while (Date.now() < until) {
    let seconds = Math.min(300, Math.ceil((until - Date.now()) / 1000));
    let output: string;
    try {
      output = await targetFor(state.env).remoteOutput([
        'watch-horizon',
        String(seconds),
        args.intervalMs!,
      ]);
    } catch (error) {
      // A dropped session still carries what it printed.
      output = String(error);
    }
    let rows = output
      .split(/\r?\n/)
      .map((l) => l.slice(l.indexOf('RH-HORIZON ')))
      .filter((l) => l.startsWith('RH-HORIZON '))
      .map((l) => l.slice('RH-HORIZON '.length));
    if (rows.length) appendFileSync(file, rows.join('\n') + '\n');
    total += rows.length;
  }
  log(`${total} long transactions seen, written to ${file}`);
}

// ---------------------------------------------------------------- outage

// Catch-up after an outage: stops the staging historian service for
// --duration, starts it again, and polls each recorded realm's backlog every
// --intervalMs until every realm's oldest unrecorded event is younger than
// 30 s, writing each poll to outage-*.jsonl. Staging only.
async function outage(): Promise<void> {
  let state = loadState();
  if (state.env !== 'staging') throw new Error('outage runs on staging only');
  let urls = state.realms.filter((r) => r.enabled).map((r) => r.url);
  let file = join(
    state.out,
    `outage-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`,
  );
  let note = (entry: Rec) => {
    appendFileSync(file, JSON.stringify({ t: Date.now(), ...entry }) + '\n');
    log(JSON.stringify(entry));
  };
  let scale = (count: number) =>
    aws(args.awsProfile!, [
      'ecs',
      'update-service',
      '--cluster',
      'staging',
      '--service',
      'boxel-realm-historian-staging',
      '--desired-count',
      String(count),
      '--query',
      'service.desiredCount',
      '--output',
      'text',
    ]);
  let running = async () =>
    Number(
      (
        await aws(args.awsProfile!, [
          'ecs',
          'describe-services',
          '--cluster',
          'staging',
          '--services',
          'boxel-realm-historian-staging',
          '--query',
          'services[0].runningCount',
          '--output',
          'text',
        ])
      ).trim(),
    );
  note({ step: 'stop', desired: (await scale(0)).trim() });
  while ((await running()) > 0) await sleep(5000);
  note({ step: 'stopped' });
  await sleep(durationMs(args.duration!));
  note({ step: 'start', desired: (await scale(1)).trim() });
  let target = targetFor('staging');
  let started = Date.now();
  for (;;) {
    await sleep(Number(args.intervalMs));
    let rows: Rec[];
    try {
      rows = await target.remote<Rec[]>(['state', ...urls]);
    } catch (error) {
      note({ step: 'poll-failed', error: String(error).slice(0, 200) });
      continue;
    }
    let realms = rows.map((r) => ({
      realm: r.url.split('/').at(-2),
      status: r.status,
      events: r.backlog.events,
      oldestMs: r.backlog.oldest_ms,
    }));
    note({ step: 'poll', sinceStartMs: Date.now() - started, realms });
    let caughtUp = realms.every(
      (r) => r.status === 'stalled' || (r.oldestMs ?? 0) < 30_000,
    );
    if (caughtUp) {
      note({ step: 'caught-up', sinceStartMs: Date.now() - started });
      return;
    }
  }
}

// ---------------------------------------------------------------- collect

async function collect(): Promise<void> {
  let state = loadState();
  let from = args.from ? Date.parse(args.from) : Date.parse(state.createdAt);
  let to = args.to ? Date.parse(args.to) : Date.now();
  let results: Record<string, unknown> = {
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
  };
  let target = targetFor(state.env);
  let urls = state.realms.filter((r) => r.enabled).map((r) => r.url);

  let loki = await openLoki(state.env, args.readAwsProfile!);
  let history = await channelRecords<Rec>(
    loki,
    state.env,
    'realm-historian',
    'boxel:realm-history',
    from,
    to,
  );
  let mine = (r: Rec) => !r.realm || urls.includes(r.realm);
  let revisions = history.filter((r) => r.kind === 'revision' && mine(r));
  let allRevisions = history.filter((r) => r.kind === 'revision');
  results.revisions = {
    count: revisions.length,
    countAllRealms: allRevisions.length,
    lagMs: summary(revisions.map((r) => r.lagMs).filter(Number.isFinite)),
    captureMsMax: summary(
      revisions.map((r) => r.captureMsMax).filter(Number.isFinite),
    ),
    commitMs: summary(revisions.map((r) => r.commitMs)),
    eventsPerRevision: summary(revisions.map((r) => r.events)),
    writes: revisions.reduce((n, r) => n + r.events, 0),
    supersededPaths: revisions.reduce((n, r) => n + (r.superseded ?? 0), 0),
    sizeOnly: revisions.reduce((n, r) => n + (r.sizeOnly ?? 0), 0),
    bySubject: countBy(revisions, (r) => r.subject),
    byClosedBy: countBy(revisions, (r) => r.closedBy ?? 'none'),
  };
  results.revisionRecords = revisions;
  let samples = history.filter((r) => r.kind === 'sample');
  results.sampleRecords = samples;
  results.samples = {
    horizonAgeMs: summary(samples.map((r) => r.horizonAgeMs)),
    backlogEvents: summary(samples.map((r) => r.backlogEvents)),
    oldestUnrecordedMs: summary(samples.map((r) => r.oldestUnrecordedMs)),
    starts: history
      .filter((r) => r.kind === 'start')
      .map((r) => new Date(r.ts).toISOString()),
  };
  for (let kind of [
    'maintenance',
    'sweep',
    'reconcile',
    'background',
    'stalled',
  ]) {
    let records = history.filter((r) => r.kind === kind);
    results[kind] = {
      count: records.length,
      durationMs: summary(
        records.map((r) => r.durationMs ?? r.totalMs).filter(Number.isFinite),
      ),
      ...(kind === 'background'
        ? { byJob: countBy(records, (r) => `${r.job}:${r.outcome}`) }
        : {}),
      last: records.slice(-5),
    };
  }
  let journal = await channelRecords<Rec>(
    loki,
    state.env,
    'realm-server',
    'boxel:change-journal',
    from,
    to,
  );
  results.journalInsert = {
    byOutcome: countBy(journal, (r) => r.outcome),
    // `written` inserts are the cost recording adds to a write; `skipped`
    // ones are the flag check every write to a realm that doesn't record
    // pays.
    writtenMs: summary(
      journal.filter((r) => r.outcome === 'written').map((r) => r.durationMs),
    ),
    skippedMs: summary(
      journal.filter((r) => r.outcome === 'skipped').map((r) => r.durationMs),
    ),
  };

  // Recording lag as the spec defines it, from the repos themselves.
  let lag: number[] = [];
  for (let url of urls) {
    let { revisions: revs } = await target.remote<{
      revisions: { at: number; ct: number }[];
    }>(['lag', url, String(Math.floor(from / 1000))]);
    lag.push(...revs.map((r) => (r.ct - r.at) * 1000));
  }
  results.lagAfterLastWriteMs = summary(lag);
  results.repos = await target.remote(['repo-stats', ...urls]);

  if (state.env === 'staging') {
    if (args.efs) {
      let dims = { FileSystemId: args.efs };
      let metric = (name: string, stat = 'Average') =>
        cloudwatch(args.readAwsProfile!, 'AWS/EFS', name, dims, stat, from, to);
      results.efs = {
        burstCreditBalance: await metric('BurstCreditBalance', 'Minimum'),
        percentIOLimit: await metric('PercentIOLimit', 'Maximum'),
        permittedThroughput: await metric('PermittedThroughput', 'Minimum'),
        meteredIOBytes: await metric('MeteredIOBytes', 'Sum'),
      };
    }
    if (args.targetGroup && args.loadBalancer) {
      let dims = {
        TargetGroup: args.targetGroup,
        LoadBalancer: args.loadBalancer,
      };
      results.alb = {
        p50: await cloudwatch(
          args.readAwsProfile!,
          'AWS/ApplicationELB',
          'TargetResponseTime',
          dims,
          'p50',
          from,
          to,
        ),
        p95: await cloudwatch(
          args.readAwsProfile!,
          'AWS/ApplicationELB',
          'TargetResponseTime',
          dims,
          'p95',
          from,
          to,
        ),
      };
    }
  }
  let file = join(
    state.out,
    `results-${new Date(from).toISOString().replace(/[:.]/g, '-')}.json`,
  );
  writeFileSync(file, JSON.stringify(results, null, 2));
  log(`results written to ${file}`);
  console.log(
    JSON.stringify(
      {
        revisions: results.revisions,
        lagAfterLastWriteMs: results.lagAfterLastWriteMs,
        samples: results.samples,
        journalInsert: results.journalInsert,
      },
      null,
      2,
    ),
  );
}

function countBy<T>(
  items: T[],
  key: (item: T) => string,
): Record<string, number> {
  let counts: Record<string, number> = {};
  for (let item of items) counts[key(item)] = (counts[key(item)] ?? 0) + 1;
  return counts;
}

// ---------------------------------------------------------------- query

// A named SELECT from queries.sql, run read-only where realm-historian runs.
async function queryCommand(): Promise<void> {
  if (!args.name) throw new Error('--name is required');
  let sql = readFileSync(join(import.meta.dirname, 'queries.sql'), 'utf8');
  let start = sql.indexOf(`-- name: ${args.name}\n`);
  if (start === -1) throw new Error(`queries.sql has no query ${args.name}`);
  let next = sql.indexOf('-- name: ', start + 1);
  let body = sql.slice(start, next === -1 ? undefined : next);
  let rows = await targetFor(args.env!).remote<Rec[]>([
    'query',
    Buffer.from(body).toString('base64'),
  ]);
  console.table(rows);
}

// ---------------------------------------------------------------- enable

// Turns recording on (or off, with --off) for named existing realms, such as
// the large realms whose backfill is measured, and records them in a state
// file `collect` can read. Only after their owner-side approval.
async function enable(): Promise<void> {
  if (!args.profile) throw new Error('--profile is required');
  if (!args.url?.length) throw new Error('--url is required');
  let target = targetFor(args.env!);
  let out = resolve(args.out ?? join(process.cwd(), 'rh-backfill'));
  mkdirSync(out, { recursive: true });
  let statePath = args.state ?? join(out, 'state.json');
  let state: State = existsSync(statePath)
    ? (JSON.parse(readFileSync(statePath, 'utf8')) as State)
    : {
        env: args.env as State['env'],
        profile: args.profile,
        runId: 'backfill',
        out,
        realms: [],
        createdAt: new Date().toISOString(),
      };
  for (let url of args.url) {
    log(
      await target.sh(
        `NODE_NO_WARNINGS=1 node scripts/enable.ts '${url}' ${args.off ? 'off' : 'on'}`,
      ),
    );
    if (!state.realms.some((r) => r.url === url)) {
      state.realms.push({ url, enabled: true });
    }
  }
  writeFileSync(statePath, JSON.stringify(state, null, 2));
  log(`state written to ${statePath}`);
}

// ---------------------------------------------------------------- teardown

// Deleting a realm appends its delete-realm event, so realm-historian
// removes its history too.
async function teardown(): Promise<void> {
  let state = loadState();
  let boxel = await Boxel.open(state.profile, args.boxelCli!);
  for (let { url } of state.realms) {
    if (!new URL(url).pathname.includes('/rh-load-'))
      throw new Error(`refusing to remove ${url}`);
    let result = await boxel.runCli(['realm', 'remove', url, '--yes']);
    log(`remove ${url}: exit ${result.code} ${result.stderr.slice(-200)}`);
  }
}

let commands: Record<string, () => Promise<void>> = {
  setup,
  load,
  scan,
  probe,
  collect,
  horizon,
  outage,
  query: queryCommand,
  enable,
  teardown,
};
if (!commands[command]) {
  console.error(
    `usage: node harness.ts ${Object.keys(commands).join('|')} [options]`,
  );
  process.exit(2);
}
if (command !== 'setup' && args.state && !existsSync(args.state)) {
  throw new Error(`no state file at ${args.state}`);
}
await commands[command]();
process.exit(0);
