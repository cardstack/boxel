// Maintenance of a realm's repo. The recorder writes every object loose and
// captures every write, including the intermediate states a coalesced
// revision drops, so a repo collects loose files that no revision uses. A
// maintenance pass starts only while the realm's recorder holds nothing
// captured, and then runs alongside the realm's events, so the realm records
// on through a repack that takes minutes (`BackgroundJob.removesObjects`):
//
// 1. `git repack -d` packs the loose objects HEAD reaches into a new pack and
//    removes their loose copies. It packs nothing HEAD doesn't reach, so the
//    captured objects no revision uses stay loose for step 3. A repo with
//    `consolidateAtPacks` packs or more is repacked with `-A`, into one pack.
//    Where `-a` would drop an object of an old pack that HEAD doesn't
//    reach, `-A` leaves it loose for step 3, since a pack written for a
//    revision that hadn't committed when the repack began may hold one. A
//    pack older than the prune expiry has its objects dropped instead
//    (`--unpack-unreachable`), since step 3 would remove them. A revision that
//    commits during the repack keeps its objects loose until the next pass.
//    `--geometric` would bound the pack count too, but it packs loose objects
//    whether or not anything reaches them, where prune never removes them.
//    A `git pack-objects` that outlives its `git repack`, as one does when
//    the repack is killed, leaves its pack under a temporary name
//    (`objects/pack/.tmp-*`). Git reads that pack, but a dumb HTTP clone
//    doesn't. Once the pack is an hour old, the next pass repacks with `-A`,
//    which puts its objects in a pack of a regular name, then removes it.
// 2. `git commit-graph write --reachable --split --changed-paths` adds the
//    commits since the last write to the commit-graph, with changed-path
//    Bloom filters, so a path-filtered `git log` reads one file instead of a
//    tree per commit. It also runs on its own after every
//    `COMMIT_GRAPH_EVERY` revisions, so a busy realm's graph stays current
//    between passes. The filters are version 2, and a chain with a layer of
//    another version is rewritten whole (`writeCommitGraph`).
// 3. The prune removes the loose objects HEAD doesn't reach that are older
//    than the prune expiry. `git prune -n` lists them, and the pass removes
//    each one only if no write in the task has used it since the pass began
//    (`beginObjectRemoval`): a revision about to commit may use an object
//    whatever its age. The expiry protects an object another task is
//    writing for a commit it hasn't made yet, as two tasks can during a
//    lease handover. Captured objects younger than the expiry survive the
//    pass, and the pass reports how many are left.
// 4. `git update-server-info` writes `info/refs` and `objects/info/packs`,
//    the files a clone over git's dumb HTTP protocol reads, so a repo can be
//    cloned read-only from a static file server. Written last, `info/refs`
//    also records the HEAD when the last pass completed.
//
// On one host, a reader never misses an object during a pass: repack
// removes a loose copy only once its pack is in place, prune removes only
// objects HEAD doesn't reach, and a reader that finds an object missing
// looks for its packs again before it gives up. A reader on another host of
// the shared file system can go on seeing a cached listing of the pack
// directory, or a pack that a `-A` repack removed, for as long as its client
// caches them. Whether reads there stay whole through a pass is measured on
// the deployed file system, not assumed here.
//
// `maintenanceKinds` schedules the work as background work on each realm
// (`background.ts`):
//
// * `maintain` runs a pass once a realm has committed nothing for `quietMs`
//   after committing a revision, and when the task loads the realm, so a
//   repo a crash left unmaintained gets its pass. It also comes due every
//   `everyMs`, so a realm that commits more often than `quietMs` all day
//   still gets a pass, in a moment between its revisions. Its check skips a
//   realm whose `info/refs` already names HEAD. A pass that leaves loose objects
//   younger than the prune expiry runs again once they have passed it, so a
//   realm that goes quiet after a burst doesn't keep its captures. The pass
//   records when in the repo (`realm-historian-prune-after`), so the rerun
//   survives a restart and a handover of the realm to another task.
// * `commit-graph` writes the commit-graph after every `COMMIT_GRAPH_EVERY`
//   revisions, so a busy realm's path-filtered reads stay fast between
//   passes.
//
// Each pass logs one line of `key=value` fields (`passLogLine`): the realm,
// what made it due, how it ended, each step's duration, and the object
// counts before and after. It also writes a `maintenance` record
// (`telemetry.ts`) with the same durations, the repo's object counts and
// sizes after the pass, and the revisions the commit-graph lacked before it.

import { execFile } from 'node:child_process';
import {
  open,
  readdir,
  readFile,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { logger } from '@cardstack/runtime-common';
import { beginObjectRemoval, type ObjectRemoval } from './git-objects.ts';
import { MAIN_REF, readMain, repoPath, runGit } from './repo-format.ts';
import type { BackgroundKind } from './background.ts';
import { emitRealmHistory } from './telemetry.ts';

const log = logger('realm-historian:maintenance');
const execFileAsync = promisify(execFile);

// How old an object HEAD doesn't reach must be before prune removes it.
export const DEFAULT_PRUNE_EXPIRY_MS = 60 * 60_000;

// How many revisions a busy realm records before its commit-graph is
// written again, outside a pass.
export const COMMIT_GRAPH_EVERY = 100;

// The pack count at which a pass repacks everything into one pack.
export const DEFAULT_CONSOLIDATE_AT_PACKS = 32;

// How long a realm commits nothing, after committing a revision, before a
// pass runs on it.
export const DEFAULT_MAINTAIN_AFTER_QUIET_MS = 5 * 60_000;

// How long after its last pass a realm that never goes quiet gets another.
export const DEFAULT_MAINTAIN_EVERY_MS = 60 * 60_000;

// Git holds the commit-graph's lock for the length of one write, and a
// pack's temporary name for the length of one repack. A lock or a temporary
// pack older than this was left by a git that was killed, or that outlived
// the git that ran it. A lock left behind would fail every later write.
const STALE_AFTER_MS = 60 * 60_000;

// The file in a repo's directory recording when the captures its last pass
// kept pass the prune expiry. Git reads no file of this name, and a clone
// doesn't copy it.
const PRUNE_AFTER_FILE = 'realm-historian-prune-after';

// The changed-path Bloom filter version the commit-graph is written with.
export const BLOOM_FILTER_VERSION = 2;

// The files of a pack other than its index, which repack renames to their
// final names before the index.
const INDEXED_PACK_EXTENSIONS = [
  '.pack',
  '.rev',
  '.mtimes',
  '.bitmap',
  '.promisor',
];

const COMMIT_GRAPH_LOCK = [
  'objects',
  'info',
  'commit-graphs',
  'commit-graph-chain.lock',
];

export interface MaintenanceOptions {
  // Aborting it ends the pass with an `AbortError`, and leaves a repo the
  // next pass maintains. The step in progress stops at once, a repack with
  // the `git pack-objects` it runs (`runGit`). The temporary files a stopped
  // `pack-objects` leaves are pruned once they pass the prune expiry.
  signal?: AbortSignal;
  // The removal the prune step removes objects through. One begun when the
  // realm last held nothing uncommitted protects every capture since; without
  // one, the pass begins its own at the prune step.
  removal?: ObjectRemoval;
  pruneExpiryMs?: number;
  consolidateAtPacks?: number;
}

// What `git count-objects -v` reports, with sizes in bytes.
export interface ObjectCounts {
  looseObjects: number;
  looseBytes: number;
  packs: number;
  packedObjects: number;
  packBytes: number;
}

export interface MaintenanceResult {
  before: ObjectCounts;
  after: ObjectCounts;
  // Whether the repack put every pack into one.
  consolidated: boolean;
  // The loose objects HEAD doesn't reach that the pass removed.
  pruned: number;
  // Whether the pass left captures or temporary files younger than the
  // prune expiry, which a later pass removes once they pass it.
  pruneRerun: boolean;
  // How long each step took, in milliseconds.
  durations: {
    repack: number;
    commitGraph: number;
    prune: number;
    updateServerInfo: number;
    total: number;
  };
}

export interface MaintenanceKindsOptions {
  historyRoot: string;
  pruneExpiryMs?: number;
  consolidateAtPacks?: number;
  quietMs?: number;
  everyMs?: number;
  commitGraphEvery?: number;
}

// What made a pass due: HEAD has moved since the last complete pass, or the
// last pass left loose objects the prune expiry kept.
export type PassTrigger = 'head-moved' | 'prune-rerun';

export type PassOutcome = 'done' | 'failed' | 'aborted';

// The background work that maintains each realm's repo.
export function maintenanceKinds({
  historyRoot,
  pruneExpiryMs = DEFAULT_PRUNE_EXPIRY_MS,
  consolidateAtPacks = DEFAULT_CONSOLIDATE_AT_PACKS,
  quietMs = DEFAULT_MAINTAIN_AFTER_QUIET_MS,
  everyMs = DEFAULT_MAINTAIN_EVERY_MS,
  commitGraphEvery = COMMIT_GRAPH_EVERY,
}: MaintenanceKindsOptions): BackgroundKind[] {
  return [
    {
      name: 'maintain',
      atStart: true,
      removesObjects: true,
      afterCommits: 1,
      quietMs,
      everyMs,
      isDue: (realm) => needsMaintenance(repoPath(historyRoot, realm.id)),
      run: async (realm, { gitDir, head, signal, removal }) => {
        let trigger: PassTrigger =
          head !== undefined && head === (await maintainedHead(gitDir))
            ? 'prune-rerun'
            : 'head-moved';
        let result: MaintenanceResult;
        // For the record only, so failing to count leaves the pass to run.
        let pastCommitGraph: number | undefined;
        try {
          pastCommitGraph = await revisionsPastCommitGraph(gitDir, signal);
        } catch (error) {
          log.warn(
            `couldn't count the revisions past the commit-graph of ${realm.url}: ${String(error)}`,
          );
        }
        try {
          result = await maintainRepo(gitDir, {
            signal,
            removal,
            pruneExpiryMs,
            consolidateAtPacks,
          });
        } catch (error) {
          let outcome: PassOutcome = signal.aborted ? 'aborted' : 'failed';
          log.warn(
            passLogLine({ realm: realm.url, head, trigger, outcome, error }),
          );
          emitRealmHistory({
            kind: 'maintenance',
            realm: realm.url,
            trigger,
            outcome,
            ...(pastCommitGraph !== undefined
              ? { revisionsPastCommitGraph: pastCommitGraph }
              : {}),
            error: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
        let { after, durations } = result;
        emitRealmHistory({
          kind: 'maintenance',
          realm: realm.url,
          trigger,
          outcome: 'done',
          totalMs: Math.round(durations.total),
          repackMs: Math.round(durations.repack),
          commitGraphMs: Math.round(durations.commitGraph),
          pruneMs: Math.round(durations.prune),
          updateServerInfoMs: Math.round(durations.updateServerInfo),
          pruned: result.pruned,
          consolidated: result.consolidated,
          looseObjects: after.looseObjects,
          looseBytes: after.looseBytes,
          packs: after.packs,
          packBytes: after.packBytes,
          revisionsPastCommitGraph: pastCommitGraph,
        });
        log.info(
          passLogLine({
            realm: realm.url,
            head,
            trigger,
            outcome: 'done',
            result,
          }),
        );
        return result.pruneRerun ? { againAfterMs: pruneExpiryMs } : undefined;
      },
    },
    {
      name: 'commit-graph',
      afterCommits: commitGraphEvery,
      // A write only adds commit-graph files, so the realm records on
      // alongside it.
      outsideQueue: true,
      run: async (realm, { gitDir, head, signal }) => {
        let started = performance.now();
        await writeCommitGraph(gitDir, { signal });
        log.info(
          logfmt('commit-graph written', {
            realm: realm.url,
            head,
            totalMs: performance.now() - started,
          }),
        );
      },
    },
  ];
}

// One pass as a line of `key=value` fields: sizes in bytes, durations in
// whole milliseconds, and `before`/`after` the object counts either side of
// the pass.
export function passLogLine({
  realm,
  head,
  trigger,
  outcome,
  result,
  error,
}: {
  realm: string;
  head: string | undefined;
  trigger: PassTrigger;
  outcome: PassOutcome;
  result?: MaintenanceResult;
  error?: unknown;
}): string {
  let fields: Record<string, string | number | boolean | undefined> = {
    realm,
    head,
    trigger,
    outcome,
  };
  if (result) {
    let { before, after, durations } = result;
    Object.assign(fields, {
      totalMs: durations.total,
      repackMs: durations.repack,
      commitGraphMs: durations.commitGraph,
      pruneMs: durations.prune,
      updateServerInfoMs: durations.updateServerInfo,
      looseBefore: before.looseObjects,
      looseAfter: after.looseObjects,
      looseBytesBefore: before.looseBytes,
      looseBytesAfter: after.looseBytes,
      packsBefore: before.packs,
      packsAfter: after.packs,
      packBytesBefore: before.packBytes,
      packBytesAfter: after.packBytes,
      consolidated: result.consolidated,
      pruned: result.pruned,
    });
  }
  if (error !== undefined) {
    fields.error = error instanceof Error ? error.message : String(error);
  }
  return logfmt('maintenance pass', fields);
}

function logfmt(
  message: string,
  fields: Record<string, string | number | boolean | undefined>,
): string {
  let pairs = Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => {
      let text =
        typeof value === 'number' ? String(Math.round(value)) : String(value);
      return `${key}=${/^[^\s="]+$/.test(text) ? text : JSON.stringify(text)}`;
    });
  return [message, ...pairs].join(' ');
}

// Runs one maintenance pass over the repo.
export async function maintainRepo(
  gitDir: string,
  {
    signal,
    removal,
    pruneExpiryMs = DEFAULT_PRUNE_EXPIRY_MS,
    consolidateAtPacks = DEFAULT_CONSOLIDATE_AT_PACKS,
  }: MaintenanceOptions = {},
): Promise<MaintenanceResult> {
  let started = performance.now();
  let before = await countObjects(gitDir, signal);
  let leftBehind = await staleTemporaryPackFiles(gitDir);
  // A temporary pack with its index is one git reads, and it may hold the
  // only copy of objects HEAD reaches: `-A` copies them into the new pack
  // before the temporary one is removed.
  let consolidated =
    before.packs >= consolidateAtPacks ||
    leftBehind.some((name) => name.endsWith('.idx'));

  let step = performance.now();
  await runGit(
    gitDir,
    [
      'repack',
      '-d',
      // `-A` rather than `-a`: an object in an old pack that HEAD doesn't
      // reach, such as one in a pack written for a revision that hadn't
      // committed when the repack began, is left loose for the prune step
      // instead of dropped. One in a pack older than the prune expiry is
      // dropped rather than written out loose only to be pruned: a write
      // that uses it again leaves a loose copy (`ObjectStore.write`).
      ...(consolidated
        ? ['-A', `--unpack-unreachable=${expiryDate(pruneExpiryMs)}`]
        : []),
      '-q',
      // Repack runs `update-server-info` itself unless told not to. Only the
      // pass's last step may write `info/refs`, so it names a HEAD only once
      // every step has run.
      '-n',
      // A bare repo writes a bitmap with every `-A` repack by default. It
      // speeds up serving fetches, which history doesn't do, and adds a file.
      '--no-write-bitmap-index',
    ],
    { signal },
  );
  let repack = performance.now() - step;
  let packDir = join(gitDir, 'objects', 'pack');
  for (let name of leftBehind) {
    log.warn(
      `removing ${join(packDir, name)}, left by a git that didn't finish`,
    );
    await ifPresent(unlink(join(packDir, name)), undefined);
    // Repack renames a pack's index last, so a repack stopped between its
    // renames leaves the pack under its final name with no index. Git can't
    // read a pack without one, and its objects are still where they were
    // before the repack. The repack above wrote the index when it wrote the
    // same pack again.
    let pack = /^\.tmp-\d+-(pack-[0-9a-f]+)\.idx$/.exec(name)?.[1];
    if (
      pack &&
      (await ifPresent(stat(join(packDir, `${pack}.idx`)), undefined)) ===
        undefined
    ) {
      for (let extension of INDEXED_PACK_EXTENSIONS) {
        let path = join(packDir, `${pack}${extension}`);
        if ((await ifPresent(unlink(path), false)) !== false) {
          log.warn(`removed ${path}, whose index a git didn't finish writing`);
        }
      }
    }
  }

  step = performance.now();
  await writeCommitGraph(gitDir, { signal });
  let commitGraph = performance.now() - step;

  step = performance.now();
  let pruned = await pruneUnreachable(gitDir, {
    signal,
    removal,
    pruneExpiryMs,
  });
  let prune = performance.now() - step;

  // Loose objects left after the prune are captures younger than the
  // expiry, and temporary pack files are a stopped `pack-objects`'. The time
  // they pass it is recorded in the repo, so the pass that removes them runs
  // whichever task records the realm then, across a restart. It is written
  // before `info/refs`, which marks the pass done.
  let counted = await readMain(gitDir);
  let after = await countObjects(gitDir, signal);
  let pruneAfter = join(gitDir, PRUNE_AFTER_FILE);
  let pruneRerun =
    after.looseObjects > 0 ||
    (await youngTemporaryFiles(
      join(gitDir, 'objects', 'pack'),
      Date.now() - pruneExpiryMs,
    ));
  if (pruneRerun) {
    await writeFile(pruneAfter, `${Date.now() + pruneExpiryMs}\n`);
  } else {
    await ifPresent(unlink(pruneAfter), undefined);
  }

  step = performance.now();
  await runGit(gitDir, ['update-server-info'], { signal });
  let updateServerInfo = performance.now() - step;
  // The realm records on during the pass, so `info/refs` can name a revision
  // committed after the count, whose objects are loose. A rerun packs them,
  // where `isMaintained` would otherwise say the repo needs nothing.
  if (!pruneRerun && (await maintainedHead(gitDir)) !== counted) {
    pruneRerun = true;
    await writeFile(pruneAfter, `${Date.now() + pruneExpiryMs}\n`);
  }

  return {
    before,
    after,
    consolidated,
    pruned,
    pruneRerun,
    durations: {
      repack,
      commitGraph,
      prune,
      updateServerInfo,
      total: performance.now() - started,
    },
  };
}

// Removes the loose objects HEAD doesn't reach that are older than the
// expiry, and the temporary files of a git that didn't finish, as
// `git prune` would, while the realm records on. Git lists what it would
// remove (`prune -n`), which is where the time goes: it walks every object
// HEAD reaches. The objects are then removed through `removal`, which keeps
// each one a write has used since it began. Fan-out directories are left
// in place, even when empty, since a write may be about to use one. Returns
// how many objects it removed.
async function pruneUnreachable(
  gitDir: string,
  {
    signal,
    removal,
    pruneExpiryMs,
  }: { signal?: AbortSignal; removal?: ObjectRemoval; pruneExpiryMs: number },
): Promise<number> {
  let olderThan = Date.now() - pruneExpiryMs;
  // `prune -n -v` lists each object as `<id> <type>`, and each temporary
  // file as `Removing stale temporary file <path>`.
  let listed = (
    await runGit(
      gitDir,
      ['prune', '-n', '-v', `--expire=${expiryDate(pruneExpiryMs)}`],
      { signal },
    )
  )
    .toString()
    .split('\n');
  let own = removal ? undefined : beginObjectRemoval(gitDir);
  let pruned = 0;
  try {
    for (let line of listed) {
      signal?.throwIfAborted();
      let id = /^([0-9a-f]{64}) /.exec(line)?.[1];
      if (id) {
        if (await (removal ?? own!).remove(id, { olderThan })) {
          pruned++;
        }
        continue;
      }
      let temporary = /^Removing stale temporary file (.+)$/.exec(line)?.[1];
      if (temporary) {
        await ifPresent(unlink(resolve(temporary)), undefined);
      }
    }
  } finally {
    own?.end();
  }
  return pruned;
}

// Adds the commits HEAD reaches that the commit-graph lacks, as a new layer
// with changed-path Bloom filters, merging layers as git's split strategy
// decides.
//
// The filters are version 2, which hash a non-ASCII path the same way on
// every git build and CPU, so the realm server's git reads the filters this
// git writes (git 2.46 and later; an older git writes version 1 whatever it
// is asked). Git disables the filters of every layer whose version differs
// from the newest layer's, so a chain holding an older layer is rewritten
// whole, as one version 2 layer. So is a chain that names a layer file that
// is gone or can't be read, which git otherwise only warns about.
//
// With a git before 2.46 a chain is rewritten only for a layer that is gone
// or can't be read: a rewrite for its version would leave version 1 behind
// and repeat on every write.
export async function writeCommitGraph(
  gitDir: string,
  { signal }: { signal?: AbortSignal } = {},
): Promise<void> {
  let lock = join(gitDir, ...COMMIT_GRAPH_LOCK);
  await removeStaleLock(lock);
  let writesVersion = await gitWritesBloomFilterVersion();
  let rewrite = (await bloomFilterVersions(gitDir)).some(
    (version) =>
      version === 0 || (writesVersion && version !== BLOOM_FILTER_VERSION),
  );
  // Whole seconds, for a file system that records them.
  let started = Math.floor(Date.now() / 1000) * 1000;
  try {
    await runGit(
      gitDir,
      [
        '-c',
        `commitGraph.changedPathsVersion=${BLOOM_FILTER_VERSION}`,
        'commit-graph',
        'write',
        '--reachable',
        rewrite ? '--split=replace' : '--split',
        '--changed-paths',
        '--no-progress',
      ],
      { signal },
    );
  } catch (error: any) {
    // A git that SIGTERM didn't stop is sent SIGKILL, which leaves its lock,
    // and the lock would fail every write until it is an hour old. The
    // pass is the repo's only writer, so a lock taken since this write
    // started is its own.
    if (error?.name === 'AbortError') {
      let modified = (await ifPresent(stat(lock), undefined))?.mtimeMs;
      if (modified !== undefined && modified >= started) {
        log.warn(`removing ${lock}, left by an aborted commit-graph write`);
        await ifPresent(unlink(lock), undefined);
      }
    }
    throw error;
  }
}

// Whether the git on PATH writes `BLOOM_FILTER_VERSION` filters, from its
// version: git 2.46 added `commitGraph.changedPathsVersion`. Asked once per
// process.
let writesBloomFilterVersion: Promise<boolean> | undefined;

function gitWritesBloomFilterVersion(): Promise<boolean> {
  return (writesBloomFilterVersion ??= (async () => {
    let { stdout } = await execFileAsync('git', ['--version']);
    let [, major, minor] = /(\d+)\.(\d+)/.exec(stdout) ?? [];
    let writes =
      Number(major) > 2 || (Number(major) === 2 && Number(minor) >= 46);
    if (!writes) {
      log.warn(
        `${stdout.trim()} writes only version 1 Bloom filters; commit-graphs need git 2.46 or later for version ${BLOOM_FILTER_VERSION}`,
      );
    }
    return writes;
  })());
}

// The Bloom filter version of each commit-graph file that has filters: a
// non-split `objects/info/commit-graph` first, then each layer of the chain,
// oldest first. A file that is gone, when the chain names it, or that can't
// be read as a commit-graph reads as version 0.
export async function bloomFilterVersions(gitDir: string): Promise<number[]> {
  let info = join(gitDir, 'objects', 'info');
  let directory = join(info, 'commit-graphs');
  let chain = await ifPresent(
    readFile(join(directory, 'commit-graph-chain'), 'utf8'),
    '',
  );
  let versions: number[] = [];
  let single = await graphBloomFilterVersion(join(info, 'commit-graph'));
  if (single !== undefined && single !== null) {
    versions.push(single);
  }
  for (let layer of chain.split('\n').filter(Boolean)) {
    let version = await graphBloomFilterVersion(
      join(directory, `graph-${layer}.graph`),
    );
    if (version !== null) {
      versions.push(version ?? 0);
    }
  }
  return versions;
}

// The version in the header of a commit-graph file's Bloom Data chunk
// (`BDAT`): undefined when the file is gone, null when it has no Bloom
// filters, and 0 when its header, chunk table or chunk lies outside the file
// or isn't a commit-graph's.
async function graphBloomFilterVersion(
  path: string,
): Promise<number | null | undefined> {
  let data = await readGraphChunk(path, 'BDAT', 4);
  return data === undefined || data === null
    ? data
    : data === 'invalid'
      ? 0
      : data.readUInt32BE(0);
}

// How many commits a commit-graph file holds: the last entry of its OID
// Fanout chunk (`OIDF`). Undefined for a file that is gone or can't be read.
async function graphCommitCount(path: string): Promise<number | undefined> {
  let fanout = await readGraphChunk(path, 'OIDF', 256 * 4);
  return fanout instanceof Buffer ? fanout.readUInt32BE(255 * 4) : undefined;
}

// The first `length` bytes of chunk `id` of a commit-graph file, read
// without reading the rest of the file: undefined when the file is gone,
// null when it has no such chunk, and `invalid` when its header, chunk table
// or chunk lies outside the file or isn't a commit-graph's.
async function readGraphChunk(
  path: string,
  id: string,
  length: number,
): Promise<Buffer | null | undefined | 'invalid'> {
  let file = await ifPresent(open(path, 'r'), undefined);
  if (!file) {
    return undefined;
  }
  try {
    let { size } = await file.stat();
    let read = async (position: number, length: number) => {
      if (position + length > size) {
        return undefined;
      }
      let buffer = Buffer.alloc(length);
      let { bytesRead } = await file.read(buffer, 0, length, position);
      return bytesRead === length ? buffer : undefined;
    };
    // The signature, versions, chunk count and base graph count, then one
    // 12-byte entry (id, offset) per chunk and a terminating entry.
    let header = await read(0, 8);
    if (!header || header.toString('latin1', 0, 4) !== 'CGPH') {
      return 'invalid';
    }
    let chunkCount = header[6];
    let table = await read(8, (chunkCount + 1) * 12);
    if (!table) {
      return 'invalid';
    }
    for (let i = 0; i < chunkCount; i++) {
      if (table.toString('latin1', i * 12, i * 12 + 4) === id) {
        return (
          (await read(Number(table.readBigUInt64BE(i * 12 + 4)), length)) ??
          'invalid'
        );
      }
    }
    return null;
  } finally {
    await file.close();
  }
}

// The revisions HEAD reaches that the commit-graph doesn't hold. History is
// never rewritten, so every commit the graph holds is one HEAD reaches. The
// graph git reads is counted: a non-split `objects/info/commit-graph` when
// it can be read, else the chain's layers up to the first that can't be.
export async function revisionsPastCommitGraph(
  gitDir: string,
  signal?: AbortSignal,
): Promise<number> {
  let head = await readMain(gitDir);
  if (!head) {
    return 0;
  }
  let reachable = Number(
    (await runGit(gitDir, ['rev-list', '--count', head], { signal }))
      .toString()
      .trim(),
  );
  let info = join(gitDir, 'objects', 'info');
  let directory = join(info, 'commit-graphs');
  let chain = await ifPresent(
    readFile(join(directory, 'commit-graph-chain'), 'utf8'),
    '',
  );
  let held = await graphCommitCount(join(info, 'commit-graph'));
  if (held === undefined) {
    held = 0;
    for (let layer of chain.split('\n').filter(Boolean)) {
      let count = await graphCommitCount(
        join(directory, `graph-${layer}.graph`),
      );
      if (count === undefined) {
        break;
      }
      held += count;
    }
  }
  return Math.max(0, reachable - held);
}

// Whether `packDir` holds a stopped `pack-objects`' temporary files
// written after `since`: older ones the prune just ran would have removed,
// and a rerun can't remove one it couldn't.
async function youngTemporaryFiles(
  packDir: string,
  since: number,
): Promise<boolean> {
  for (let name of await ifPresent(readdir(packDir), [])) {
    if (!name.startsWith('tmp_')) {
      continue;
    }
    let stats = await ifPresent(stat(join(packDir, name)), undefined);
    if (stats && stats.mtimeMs > since) {
      return true;
    }
  }
  return false;
}

// Whether the repo needs a pass: HEAD has moved since the last complete
// pass, or the last pass kept captures younger than the prune expiry. A
// pass run before they pass it removes nothing, and asks to run again when
// they do, so a task that finds the record when it loads the realm runs
// the rerun at the right time without knowing when the record was made.
export async function needsMaintenance(gitDir: string): Promise<boolean> {
  if ((await pruneRerunAt(gitDir)) !== undefined) {
    return true;
  }
  return !(await isMaintained(gitDir));
}

// When the captures the last pass kept pass the prune expiry, in
// milliseconds since the epoch, or undefined when it kept none. A record
// that can't be read counts as due now.
export async function pruneRerunAt(
  gitDir: string,
): Promise<number | undefined> {
  let text = await ifPresent(
    readFile(join(gitDir, PRUNE_AFTER_FILE), 'utf8'),
    undefined,
  );
  if (text === undefined) {
    return undefined;
  }
  let at = Number(text.trim());
  return Number.isFinite(at) ? at : 0;
}

// Whether the last complete pass saw the repo's current HEAD: true for a
// repo with no revision, or no repo at all, which have nothing to maintain.
// A repo is there once its `config` file is, which `initRepo` writes last:
// a realm's first load can run the check while its recorder creates the
// repo, and git can't read the repo until its `HEAD` is written.
export async function isMaintained(gitDir: string): Promise<boolean> {
  if (
    (await ifPresent(stat(join(gitDir, 'config')), undefined)) === undefined
  ) {
    return true;
  }
  let head = await readMain(gitDir);
  return head === undefined || head === (await maintainedHead(gitDir));
}

// The HEAD `info/refs` names: what HEAD was when a pass last completed.
export async function maintainedHead(
  gitDir: string,
): Promise<string | undefined> {
  let refs = await ifPresent(
    readFile(join(gitDir, 'info', 'refs'), 'utf8'),
    '',
  );
  for (let line of refs.split('\n')) {
    let [id, ref] = line.split('\t');
    if (ref === MAIN_REF) {
      return id;
    }
  }
  return undefined;
}

export async function countObjects(
  gitDir: string,
  signal?: AbortSignal,
): Promise<ObjectCounts> {
  let fields = new Map<string, number>();
  for (let line of (await runGit(gitDir, ['count-objects', '-v'], { signal }))
    .toString()
    .split('\n')) {
    let [name, value] = line.split(': ');
    if (value !== undefined) {
      fields.set(name, Number(value));
    }
  }
  let field = (name: string) => fields.get(name) ?? 0;
  return {
    looseObjects: field('count'),
    looseBytes: field('size') * 1024,
    packs: field('packs'),
    packedObjects: field('in-pack'),
    packBytes: field('size-pack') * 1024,
  };
}

// The expiry as a date git reads: `now`, or a number of seconds ago.
function expiryDate(expiryMs: number): string {
  return expiryMs <= 0 ? 'now' : `${Math.ceil(expiryMs / 1000)}.seconds.ago`;
}

async function removeStaleLock(path: string): Promise<void> {
  let modified = (await ifPresent(stat(path), undefined))?.mtimeMs;
  if (modified === undefined || Date.now() - modified < STALE_AFTER_MS) {
    return;
  }
  log.warn(
    `removing ${path}, left ${Math.round((Date.now() - modified) / 60_000)} minutes ago by a git that didn't finish`,
  );
  await ifPresent(unlink(path), undefined);
}

// The files in `objects/pack` with git's temporary pack name that are older
// than `STALE_AFTER_MS`.
async function staleTemporaryPackFiles(gitDir: string): Promise<string[]> {
  let directory = join(gitDir, 'objects', 'pack');
  let names = await ifPresent(readdir(directory), [] as string[]);
  let stale: string[] = [];
  for (let name of names.filter((name) => name.startsWith('.tmp-'))) {
    let modified = (await ifPresent(stat(join(directory, name)), undefined))
      ?.mtimeMs;
    if (modified !== undefined && Date.now() - modified >= STALE_AFTER_MS) {
      stale.push(name);
    }
  }
  return stale;
}

// What `operation` resolves to, or `missing` when the file or directory it
// reads or removes isn't there. Any other failure is thrown.
async function ifPresent<T, M>(
  operation: Promise<T>,
  missing: M,
): Promise<T | M> {
  try {
    return await operation;
  } catch (error: any) {
    if (error?.code === 'ENOENT') {
      return missing;
    }
    throw error;
  }
}
