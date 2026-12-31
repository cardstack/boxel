import type {
  CoalescedCaller,
  DeferredPrerenderHtml,
  IncrementalArgs,
  IncrementalChange,
  IncrementalDoneResult,
  IncrementalResult,
  SharedIndexPass,
} from '../tasks/indexer.ts';
import {
  param,
  query,
  type Expression,
  type PgPrimitive,
} from '../expression.ts';
import type { DBAdapter } from '../db.ts';
import { baseRealm, baseRealmRRI } from '../constants.ts';
import {
  handedOffTo,
  systemInitiatedPriority,
  userInitiatedPriority,
} from '../queue.ts';
import { Deferred } from '../deferred.ts';
import { parseSpawningIndexPasses } from './prerender-html.ts';
import { parseRunIndexing, type RunIndexing } from '../run-indexing.ts';
import {
  fanOutLane,
  laneFamilyPredicate,
  writerLane,
  type Lane,
} from './lane-family.ts';
import { v4 as uuidv4 } from '@lukeed/uuid';
import { logger } from '../log.ts';
import type { IndexPhaseTimings } from '../worker.ts';
import { isObjectLike } from 'lodash-es';

export const INCREMENTAL_INDEX_JOB_TIMEOUT_SEC = 10 * 60;

const log = logger('index-jobs');

// The name of a realm's index lane family (see `QueuePublishRequest.laneFamily`),
// and of the family's exclusive lane. A job published to this group runs with
// nothing else of the realm's index: from-scratch and copy, which rewrite the
// realm's index wholesale, and work that must not overlap a running pass
// without writing the index itself, today `scoped-css-gc` (see
// `runtime-common/scoped-css-gc.ts`). An incremental pass runs in its writer's
// lane of the family instead (see `indexingWriterLane`).
//
// Readers ask about the family rather than this group, through
// `laneFamilyPredicate`, so a job in a writer lane counts wherever an
// exclusive one does.
//
// So the family's membership does not answer "is this realm's index behind
// its source". A reader asking that must narrow to `INDEX_WRITING_JOB_TYPES`;
// reading the bare family reports a realm as mid-index for as long as a GC
// sweep sits queued behind an unrelated backlog. A caller that wants the
// family itself — cancelling a realm's outstanding work on teardown — wants
// every member and should not narrow.
export function indexingConcurrencyGroup(realmURL: string): string {
  return `indexing:${realmURL}`;
}

// The lane an incremental pass for `initiatedBy`'s writes runs in: that
// writer's lane of the realm's index family, or the owner's lane for work
// nobody initiated. Two people editing one realm index side by side, so a
// cheap save does not wait out another user's long pass. One writer's passes
// share a lane, so they coalesce with each other and run in order, which is
// what read-your-writes and the in-flight join rely on. Passes that overlap
// are reconciled when they commit (see `Batch.done`'s validation), not by
// the queue.
export function indexingWriterLane(
  realmURL: string,
  initiatedBy: string | null | undefined,
): Lane {
  return writerLane(indexingConcurrencyGroup(realmURL), initiatedBy);
}

// The lane an incremental pass that changed an executable module runs in: the
// writer's fan-out lane of the realm's index family. Such a pass re-indexes
// every card that depends on the module, which in a large realm runs for many
// minutes, while nothing the writer saves next needs it to finish — the
// changed definitions are already in force once the pass's definition phase
// has run (see `RealmIndexUpdater.enqueueChanges`). In the writer's own lane
// the writer's next save would queue behind the whole fan-out; here it runs
// beside it, and the two reconcile when they commit, as two writers' passes
// do. It runs beside it only while the family has a writer slot free: a
// fan-out holds one of the family's writer slots
// (`MAX_CONCURRENT_WRITER_LANES_PER_FAMILY`) for its whole run, so with as
// many fan-outs in flight as there are slots, every writer-lane pass in the
// realm queues behind one.
export function indexingFanOutLane(
  realmURL: string,
  initiatedBy: string | null | undefined,
): Lane {
  return fanOutLane(indexingConcurrencyGroup(realmURL), initiatedBy);
}

// The priority a system-initiated index of `realmURL` is enqueued at.
//
// Priority is a worker pool's dequeue floor, never a sort key: within a pool
// jobs are claimed in strict arrival order (see the tier table in queue.ts).
// A system-tier index is therefore reachable only by the all-priority pool,
// behind everything already queued at any tier — survivable for a realm whose
// stale index affects only itself.
//
// Not survivable for the base realm. Every card in the system imports from it,
// so for as long as its index carries an error row, anonymous `card+json`
// reads fail on every realm that links a base card. Its repair must not be
// able to queue behind a backlog, and a sweep that reindexes every realm is
// exactly such a backlog — one can hold a millisecond-scale base-realm repair
// for over an hour.
// At the user-initiated tier the high-priority pool can serve base while the
// sweep occupies the all-priority pool.
//
// Base is the only realm elevated this way, and two things bound what that
// costs. Every job that writes a realm's index is in the lane family
// `indexingConcurrencyGroup(realmURL)`, and the claim query runs one job per
// lane — so base's exclusive index work occupies one worker at a time, and its
// incremental passes, which run in writer lanes, at most the queue's cap on
// concurrent writer lanes per family. The two do not add up, because the
// elevation puts base's exclusive index work at the same tier as its writer
// lanes, and the claim query holds a writer lane off exclusive work of its own
// tier or above. A realm elevated only part way — exclusive work left at the
// system tier while its writers sit above it — would not get this bound: its
// writer lanes would run past its own pass, and the two could hold the cap
// plus one worker at once. And the elevation stops at the index: follow-on
// prerender-html work derives its tier from `prerenderSpawnedPriority` below
// rather than from the elevated value, so a realm-wide HTML sweep for base cannot take a second
// worker out of the same pool. Each further realm elevated would add another
// index group, and so another worker held off user-initiated work; the other
// bootstrap realms (catalog, skills, ...) stay at the system tier and get FIFO
// position instead (see `getFullReindexRealmUrls`).
//
// Three pool shapes float above the system tier and could serve this: the
// dedicated index lane (`--userIndexCount` + `--indexJobsOnly`), which floors
// at exactly this tier and registers only indexing job types; the
// high-priority pool (`--highPriorityCount`), flooring one tier below
// indexing; and the automation pool (`--automationCount`), flooring at the
// automation tier. The index lane is the best home of the three — a
// prerender-html sweep can neither hold it nor be held by it. Whichever of
// them a deployment runs, base's job reaches it ahead of the all-priority
// pool's backlog. A deployment that runs none has no pool above the lowest
// floor, so base's job waits its turn in the all-priority pool's FIFO like
// anything else, and the sweep ordering is what covers that case.
export function systemInitiatedIndexPriority(realmURL: string): number {
  return isBaseRealm(realmURL)
    ? userInitiatedPriority
    : systemInitiatedPriority;
}

// Every deployment configures the base realm with
// `--fromUrl https://cardstack.com/base/`, so that is the URL its registry row
// and its index jobs carry. The `@cardstack/base/` alias is matched too:
// main.ts registers it as an equivalent realm mapping for base, so a caller
// holding that form names the same realm and must not silently fall back to
// the system tier.
function isBaseRealm(realmURL: string): boolean {
  return realmURL === baseRealm.url || realmURL === baseRealmRRI;
}

// The tier that work spawned by an index pass — the realm's prerender-html
// job — should derive from.
//
// Normally that is the index job's own priority, which is what makes an HTML
// job track the pass that produced it. The exception is the base-realm
// elevation above: it exists so a base *index* can reach a worker pool the
// system-tier backlog cannot, and says nothing about base's HTML. Propagating
// it would put base's prerender-html job one tier below the elevated index —
// still inside the high-priority pool, in its own concurrency group — so every
// deploy's bootstrap reindex would hand that pool a second, long-running job:
// a from-scratch pass sets `preWarm`, whose module sweep is O(realm module
// count). The lane exists to stay clear for latency-sensitive work, and base's
// HTML is not on the path of anything waiting.
//
// A publish that awaits the HTML keeps the index tier, because there the
// render genuinely is on the caller's critical path. A user-initiated base
// reindex is demoted along with the system-initiated one: the two are
// indistinguishable here, and HTML is not what such a caller waits on.
export function prerenderSpawnedPriority({
  realmURL,
  indexPriority,
  awaitedByPublish,
}: {
  realmURL: string;
  indexPriority: number;
  awaitedByPublish?: boolean;
}): number {
  if (awaitedByPublish) {
    return indexPriority;
  }
  if (indexPriority === userInitiatedPriority && isBaseRealm(realmURL)) {
    return systemInitiatedPriority;
  }
  return indexPriority;
}

// Await a realm's index lane holding no outstanding work. The in-process
// gates (`Realm.indexing()` and friends) only see jobs the current instance
// published, so with several realm-server replicas behind one load balancer
// they answer per-replica; the `jobs` rows are the same for every replica.
//
// Signal: no `unfulfilled` job in the realm's index lane family — its
// exclusive lane and every writer lane — which covers both queued and running
// jobs. A job's status is stamped only after its handler has returned, so its
// index writes are already committed by the time it stops counting as
// unfulfilled — a clear lane means every index write
// enqueued so far is durable. Resolves true when the lane is clear, false on
// timeout.
//
// The lane is a point-in-time read, and it is safe to take one because the
// flows that poll for readiness enqueue durably before they respond: publish
// commits its reindex job inside the write lock it returns 202 from, and
// createRealm mounts and indexes before its own 202. There is no window where
// a caller can observe an empty lane for work it has already been promised.
//
// A realm with no server-side queue has no lane it could be behind, and
// answers settled without a query: `jobs` is Postgres-only, absent from the
// browser realm's SQLite schema, and that realm is a single process whose
// in-process gates already see all of its own indexing. Handling it here rather
// than at the call site keeps the contract total, so a caller that doesn't
// know about the asymmetry gets the right answer instead of a missing-table
// error.
//
// Woken by NOTIFY rather than tight-polling: pg-queue emits `NOTIFY
// jobs_finished` when a job's finalize transaction commits, so re-checking on
// that signal catches the lane draining near-instantly. The periodic poll is a
// safety net for a missed notification, so it stays coarse.
//
// The budget is deliberately short. Holding a request open is only a courtesy
// to the poller — `Retry-After` already tells it to come back — and a hold
// longer than a caller's deadline is worse than no hold at all. The binding
// constraint is the per-request kind: the CI readiness probes cap each attempt
// at `curl --max-time 15`, so a hold past that yields a connection timeout on
// every attempt instead of a status the loop can read. The budget stays under
// that with margin.
//
// It bounds one request, not a caller's total: a poller re-checks its own
// deadline only between requests, so an attempt started just under the wire
// overshoots by up to the length of the hold. A shorter budget bounds that
// overshoot; no budget removes it.
// Why a realm that has never had a full index built has none: the failure of
// the newest from-scratch job in its index lane, when that job was rejected.
// Undefined when a full index has been built, when no from-scratch job has
// run, or when the newest one completed.
//
// "Never had a full index built" is read from
// `realm_generations.full_index_built`, which only a from-scratch pass's
// commit sets. The generation is no answer: an incremental pass advances it
// too, but indexes only the files a write named, so one write to a realm whose
// boot index failed leaves most of it unindexed and must not clear the
// failure. A rejected job over an index that a full pass built is history and
// does not count: the realm serves what that pass indexed. Both facts come
// from the rows every replica reads, so the answer holds whichever replica ran
// the job and whichever path enqueued it — a realm's own reindex endpoints, a
// publish, a system-wide reindex — and a pass that completes from any of them
// clears it as it lands. The queue's cleanup keeps the newest from-scratch job
// of a realm without a full index, so the failure outlives the retention of
// finished jobs.
export async function unbuiltIndexFailure(
  dbAdapter: DBAdapter,
  realmURL: string,
): Promise<string | undefined> {
  if (dbAdapter.kind !== 'pg') {
    return undefined;
  }
  let [row] = (await query(dbAdapter, [
    'SELECT full_index_built FROM realm_generations WHERE realm_url =',
    param(realmURL),
  ])) as { full_index_built: boolean }[];
  if (row?.full_index_built) {
    return undefined;
  }
  let [job] = (await query(dbAdapter, [
    `SELECT status, result FROM jobs WHERE job_type = 'from-scratch-index' AND`,
    ...laneFamilyPredicate(indexingConcurrencyGroup(realmURL)),
    'ORDER BY id DESC LIMIT 1',
  ])) as { status: string; result: unknown }[];
  if (!job || job.status !== 'rejected') {
    return undefined;
  }
  let { result } = job;
  if (isObjectLike(result) && typeof (result as any).message === 'string') {
    return (result as any).message;
  }
  return typeof result === 'string' ? result : JSON.stringify(result);
}

// The indexing jobs that can leave a card's index row describing bytes the
// realm no longer stores — which is the only thing a reader comparing an
// index-derived validator against the stored file needs to wait for.
//
// Derived from what moves BYTES, not from what the write-path drain happens to
// wait for. Only a write moves a card's stored file, and a write's indexing is
// an `incremental-index`. A `from-scratch-index` re-derives rows from files nobody
// changed, so it moves `indexed_at` without moving content — and the one case
// where it follows a real content change, a realm republish, cannot matter
// here: a published realm is created with `['read', 'realm-owner']` and
// `'*': ['read']` and grants write to nobody, so no conditional write can
// reach one. `scoped-css-gc` shares the lane too and only deletes unreferenced
// stylesheet rows.
//
// Narrow on purpose: this list decides who WAITS, and the lane is shared with
// passes that run fleet-wide for an hour at a time.
export const CONTENT_MOVING_INDEX_JOB_TYPES = ['incremental-index'];

// The jobs in a realm's index lane that write the index, which is what a reader
// asking "is this realm's index behind its source" is waiting on. A superset of
// `CONTENT_MOVING_INDEX_JOB_TYPES`: a from-scratch pass re-derives rows without
// moving bytes, so it does not gate a conditional write, but it does leave the
// index behind its source until it lands.
//
// An allow-list of index-writing types, not a deny-list of the rest. The lane
// carries work that only needs mutual exclusion with a pass, and a deny-list
// would silently make the next such job to join a readiness signal.
export const INDEX_WRITING_JOB_TYPES = [
  'from-scratch-index',
  ...CONTENT_MOVING_INDEX_JOB_TYPES,
];

// `AND job_type IN (...)`, or nothing when the caller wants the whole lane.
// `column` qualifies the name for a query that aliases `jobs`; it is spelled
// into the SQL rather than bound, so the type enumerates the two forms instead
// of taking any string.
//
// Absent and empty are different filters, and the truthiness test that reads
// naturally here collapses them in the expensive direction — a caller whose
// list came out empty would get the whole lane instead of nothing. Every
// reader sharing this helper inherits that distinction rather than restating
// it, so a caller that computes its list cannot land on the wrong one.
export function jobTypeFilter(
  jobTypes: string[] | undefined,
  column: 'job_type' | 'j.job_type' = 'job_type',
): Expression {
  if (!jobTypes) {
    return [];
  }
  if (jobTypes.length === 0) {
    // A filter no row can match. `IN ()` is a syntax error, so the empty set
    // is spelled as a predicate that is simply never true.
    return ['AND FALSE'];
  }
  let expression: Expression = [`AND ${column} IN`, '('];
  jobTypes.forEach((jobType, index) => {
    if (index > 0) {
      expression.push(',');
    }
    expression.push(param(jobType));
  });
  expression.push(')');
  return expression;
}

// The unfulfilled jobs holding a realm's lane, oldest first — what a gate that
// expired was waiting on. For diagnostics only: a caller deciding anything must
// ask `awaitRealmIndexSettled`, whose answer is one query rather than a read
// that can disagree with the gate it explains.
//
// Capped because it lands in a log line. A realm's lanes each serialize, so
// they hold a handful in practice; the cap only bounds a pathological backlog,
// and a lane that deep is diagnosed from the queue, not from one realm's
// readiness log.
const OUTSTANDING_INDEX_JOBS_LOG_CAP = 10;

// `claimed` separates the two states a reader of this has to tell apart: a job
// waiting behind a backlog, and a job whose worker died holding it and has yet
// to be reaped. The ids and types read identically for both, so without it the
// log line names the lane's occupants but not which kind of stuck they are.
//
// A live reservation is an uncompleted one that has not expired, the same
// predicate `currentJobProgress` reads for `has_worker`. An expired reservation
// is a dead attempt: the job is claimable again, which reads as waiting.
// `job_reservations(job_id)` is indexed, so the subquery stays well inside the
// budget the only caller bounds this with.
export interface LaneHolder {
  id: number;
  jobType: string;
  claimed: boolean;
}

// How far a realm's index is behind its source, as the queue records it: how
// many passes that write the index are yet to land, and how long the oldest of
// them has been waiting. A search reads the index, so this is how stale a
// search's answer can be. The queue is shared by every process, so a pass
// another replica enqueued counts, and the age is measured on the database's
// clock, which is the one that stamped it. Undefined where there is no queue
// to read.
export async function indexLag(
  dbAdapter: DBAdapter,
  realmURL: string,
): Promise<{ pending: number; oldestPendingMs?: number } | undefined> {
  if (dbAdapter.kind !== 'pg') {
    return undefined;
  }
  let [row] = (await query(dbAdapter, [
    `SELECT COUNT(*) AS pending,`,
    `FLOOR(EXTRACT(EPOCH FROM (NOW() - MIN(created_at))) * 1000) AS oldest_ms`,
    `FROM jobs WHERE status = 'unfulfilled' AND`,
    ...laneFamilyPredicate(indexingConcurrencyGroup(realmURL)),
    ...jobTypeFilter(INDEX_WRITING_JOB_TYPES),
  ])) as { pending: number | string; oldest_ms: number | string | null }[];
  let pending = Number(row?.pending ?? 0);
  return pending > 0 && row?.oldest_ms != null
    ? { pending, oldestPendingMs: Math.max(0, Number(row.oldest_ms)) }
    : { pending };
}

export async function outstandingIndexJobs(
  dbAdapter: DBAdapter,
  realmURL: string,
  jobTypes?: string[],
): Promise<LaneHolder[]> {
  if (dbAdapter.kind !== 'pg') {
    return [];
  }
  let rows = (await query(dbAdapter, [
    `SELECT id, job_type,`,
    `EXISTS (SELECT 1 FROM job_reservations jr WHERE jr.job_id = jobs.id`,
    `AND jr.completed_at IS NULL AND jr.locked_until > NOW()) AS claimed`,
    `FROM jobs WHERE status = 'unfulfilled' AND`,
    ...laneFamilyPredicate(indexingConcurrencyGroup(realmURL)),
    ...jobTypeFilter(jobTypes),
    `ORDER BY id LIMIT ${OUTSTANDING_INDEX_JOBS_LOG_CAP}`,
  ])) as { id: number | string; job_type: string; claimed: boolean }[];
  return rows.map((row) => ({
    id: Number(row.id),
    jobType: row.job_type,
    claimed: Boolean(row.claimed),
  }));
}

// `outstandingIndexJobs` for a log line on a path that must still answer.
//
// Never throws, and never outlives `timeoutMs`. Both matter because the only
// caller reads the lane AFTER a gate has already spent its budget: a rejection
// there would replace that gate's deliberate answer with an unexpected-exception
// 500, losing the headers the answer is carried in, and a slow read would push
// the request past the deadline the budget exists to bound. A lane that has not
// drained is also the case where the database is least likely to answer
// quickly, so neither is a remote possibility — it is the expected weather.
//
// Three outcomes rather than a value-or-nothing, because each sends whoever
// reads the log somewhere different. An empty lane says the lane drained just
// after the gate expired. A rejection says the database answered and refused,
// and carries why. A timeout says it did not answer at all. Collapsing the last
// two would print a budget the query may never have spent — a connection error
// returning in 2ms would read as a slow database.
export type LaneHoldersRead =
  | { outcome: 'read'; holders: LaneHolder[] }
  | { outcome: 'failed'; reason: string }
  | { outcome: 'timed-out' };

export async function readLaneHoldersBestEffort(
  dbAdapter: DBAdapter,
  realmURL: string,
  jobTypes: string[] | undefined,
  timeoutMs: number,
): Promise<LaneHoldersRead> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = new Promise<LaneHoldersRead>((resolve) => {
    timer = setTimeout(() => resolve({ outcome: 'timed-out' }), timeoutMs);
  });
  try {
    return await Promise.race([
      outstandingIndexJobs(dbAdapter, realmURL, jobTypes).then(
        (holders): LaneHoldersRead => ({ outcome: 'read', holders }),
        (error): LaneHoldersRead => ({
          outcome: 'failed',
          reason: error instanceof Error ? error.message : String(error),
        }),
      ),
      expired,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function awaitRealmIndexSettled(
  dbAdapter: DBAdapter,
  realmURL: string,
  opts?: {
    timeoutMs?: number;
    pollIntervalMs?: number;
    // Narrows the lane to particular job types. Absent means the whole
    // `indexing:<realm>` lane, including members that only need mutual
    // exclusion with a pass — which is a stronger claim than any caller here
    // wants, so both readiness and the write-path drain pass a list. Empty is
    // a filter naming no job rather than no filter, so it settles at once.
    jobTypes?: string[];
    // Narrows the lane to passes this writer has a stake in. Reading your own
    // write matters; being made to read someone else's does not, and serving
    // another user a stale version of the card you are updating is the
    // intended behaviour rather than a compromise. So a caller that names
    // itself waits for its own indexing and lets every other writer's pass go
    // by, where one naming nobody waits for the lane — which is what a
    // readiness probe or a publish means.
    //
    // Across the family that is the writer's own lane plus the exclusive work
    // that carries it. A writer lane's jobs carry that one writer, since
    // coalescing never merges across lanes, so the recorded set is what picks
    // out the lane; and an exclusive job counts when it carries the writer
    // too. Another writer's lane never does, and neither does exclusive work
    // that carries only other writers.
    //
    // A pass no HTTP write produced records no user, and reads as the realm
    // owner rather than as nobody: a row written before the column existed, a
    // file-watcher echo, a GC sweep still gate somebody, and the owner is the
    // identity such a pass is closest to. The consequence is that the owner
    // pays for those passes and no other writer does, which is the intended
    // reading — it fails closed for exactly one identity.
    //
    // One option rather than two, because the owner is what decides an
    // untagged pass and a scope missing it would silently let every one of
    // them through — the gate would then report settled for exactly the
    // passes this arm exists to cover. Both are full matrix ids, as
    // `initiated_by` records them: `Realm` answers with one from
    // `getRealmOwnerUserId()`, while `getRealmOwnerUsername()` strips the
    // sigil and the server and can never match an entry.
    initiatedBy?: { user: string; realmOwner: string };
    // Narrows the lane to passes whose change set names one of these file
    // URLs. A pass carries its change set in `args.changes`, and a pass that
    // absorbs another merges the two sets, so the args name every file the
    // pass indexes because its bytes moved — as opposed to the dependents it
    // re-indexes, which it discovers only once it runs.
    changedURLs?: string[];
  },
): Promise<boolean> {
  if (dbAdapter.kind !== 'pg') {
    return true;
  }

  let timeoutMs = opts?.timeoutMs ?? 10_000;
  let pollIntervalMs = opts?.pollIntervalMs ?? 1000;

  let jobTypes = opts?.jobTypes;
  let initiatedBy = opts?.initiatedBy;
  let changedURLs = opts?.changedURLs;

  let hasSettled = async () => {
    // An absent `jobTypes` is no filter; an empty one is a filter that names
    // no job, which no row can match. Collapsing the two is cheap to do and
    // expensive to have done — it turns "wait for nothing" into "wait for
    // every job in the realm's lane", which is how a caller whose list came
    // out empty ends up queued behind a full reindex rather than proceeding.
    if (jobTypes && jobTypes.length === 0) {
      return true;
    }
    let expression: Expression = [
      `SELECT 1 FROM jobs WHERE status = 'unfulfilled' AND`,
      ...laneFamilyPredicate(indexingConcurrencyGroup(realmURL)),
    ];
    if (initiatedBy) {
      // Containment over the recorded set, since a coalesced pass carries
      // every caller that merged into it. The null arm is the untagged pass,
      // which gates the realm owner alone.
      expression.push(
        `AND (initiated_by @> to_jsonb(`,
        param(initiatedBy.user),
        `::text) OR (initiated_by IS NULL AND`,
        param(initiatedBy.user),
        `=`,
        param(initiatedBy.realmOwner),
        `))`,
      );
    }
    if (changedURLs) {
      if (changedURLs.length === 0) {
        return true;
      }
      expression.push(`AND (`);
      changedURLs.forEach((url, index) => {
        expression.push(
          ...(index > 0 ? ['OR'] : []),
          `args->'changes' @> jsonb_build_array(jsonb_build_object('url',`,
          param(url),
          `::text))`,
        );
      });
      expression.push(`)`);
    }
    expression.push(...jobTypeFilter(jobTypes));
    expression.push('LIMIT 1');
    let rows = await query(dbAdapter, expression);
    return rows.length === 0;
  };

  return await waitForJobsFinished(dbAdapter, hasSettled, {
    timeoutMs,
    pollIntervalMs,
  });
}

// What the realm's index jobs say about one write, found by the client
// request id the write sent (`X-Boxel-Client-Request-Id`).
//
// - `no-index-pass`: no index job of this realm carries the id. Either the
//   write changed nothing (a commit whose bytes all match what is stored
//   queues no pass), or the id names no write of this realm.
// - `pending`: some job the write's indexing takes has not finished.
// - `index-failed`: one of them was rejected; `message` is its error's
//   message, never its stack.
// - `indexed`: every one finished, and `urls` is every index row they
//   rewrote, spelled as `boxel_index.url` (a card keeps its `.json`, a module
//   its extension). `complete` is false when the jobs went
//   past `WRITE_INDEX_JOBS_LIMIT`: only the first ones were followed, so
//   `urls` is what they rewrote, and the jobs left out may not have finished.
//
// Every outcome but `no-index-pass` carries `writers`: who the write was made
// by, as its caller entries record it, so a caller can tell its own write
// from another's. A caller who wasn't signed in is recorded as `null`. They
// are Matrix user ids, so an answer that carries them to anyone but their
// owner is held to ADR 011.
//
// A write to a realm's ignore rules (`.gitignore`, `.boxelignore`) also
// starts a from-scratch index pass, which carries no caller, so it is not
// part of the write's indexing here: the write reads as indexed once its own
// incremental pass lands.
export type WriteIndexOutcome =
  | { kind: 'no-index-pass' }
  | {
      kind: 'pending';
      jobIds: number[];
      writers: (string | null)[];
      // Nothing about the write was read before the wait ran out, so neither
      // its jobs nor its writers are known (see `awaitWritesIndexed`).
      unread?: true;
    }
  | {
      kind: 'index-failed';
      jobId: number;
      message: string;
      writers: (string | null)[];
    }
  | {
      kind: 'indexed';
      jobIds: number[];
      urls: string[];
      writers: (string | null)[];
      complete: boolean;
    };

// How long a report on one write keeps looking for the write's index job
// before it answers that there is none, and how often it looks meanwhile.
export const WRITE_ENQUEUE_GRACE_MS = 2_000;
const WRITE_ENQUEUE_POLL_MS = 200;

// How many jobs one write's indexing is followed across before the rest is
// left out. A write takes one job, two with a hand-off, and one more for each
// dependents or follow-up job. A follow-up job can leave a follow-up of its
// own while other writes keep committing, so a real chain can go past the
// bound; the answer then says it is not complete.
const WRITE_INDEX_JOBS_LIMIT = 16;

interface WriteIndexJobRow {
  id: number | string;
  status: 'unfulfilled' | 'resolved' | 'rejected';
  result: PgPrimitive;
  callers?: PgPrimitive;
}

// Waits, up to `timeoutMs`, for the indexing of the write `clientRequestId`
// names to finish, and says how it went (`WriteIndexOutcome`). It reads only
// the `jobs` table, so it answers the same on every replica, whichever one
// took the write.
//
// The write's indexing is every job that carries its id in
// `args.coalescedCallers`, which a pass that absorbs another merges, plus the
// jobs those lead to:
//
// - a job that handed its work off (`handedOffTo`) is replaced by the job it
//   handed it to, which carries its callers;
// - a finished job's dependents job (`dependentsJobId`: a pass in a writer's
//   own lane indexes only so many dependents and leaves the rest to a job its
//   commit enqueues) and follow-up job (`followUpJobId`: what a commit's
//   validation rounds left stale) are part of it, though neither carries the
//   id.
//
// Every job is looked up within the realm's index lane family, so one realm
// never reads another's.
//
// With `untilQueued`, it answers as soon as a job carries the id, without
// waiting for the write's indexing to finish.
export async function awaitWriteIndexed(
  dbAdapter: DBAdapter,
  realmURL: string,
  clientRequestId: string,
  opts: AwaitWritesIndexedOptions,
): Promise<WriteIndexOutcome> {
  let [outcome] = await awaitWritesIndexed(
    dbAdapter,
    realmURL,
    [clientRequestId],
    opts,
  );
  return outcome;
}

// `awaitWriteIndexed` for several writes at once, within one wait: each
// write's outcome, in the order `clientRequestIds` names them. A write whose
// indexing settles keeps that answer while the wait goes on for the others,
// and one waiter serves them all, so a finished job costs one re-check of the
// writes still pending rather than one wake per write. With `untilQueued`,
// it answers once a job carries each id, or the grace for one to be queued
// runs out, without waiting for any write's indexing to finish.
//
// A wait longer than 0 answers within it, however long the database takes:
// every read of the jobs table is given up once the wait has run out, so a
// busy connection pool, whose queue can hold a read for longer than the wait
// itself, cannot hold the answer past it. Each write then keeps the last
// answer read for it, and one never read answers `pending` with no job ids
// (`isUnreadWrite`). A wait of 0 reads the jobs as they stand, however long
// that takes.
export async function awaitWritesIndexed(
  dbAdapter: DBAdapter,
  realmURL: string,
  clientRequestIds: readonly string[],
  opts: AwaitWritesIndexedOptions,
): Promise<WriteIndexOutcome[]> {
  if (dbAdapter.kind !== 'pg') {
    return clientRequestIds.map(() => ({ kind: 'no-index-pass' }));
  }
  let timeoutMs = Math.max(0, opts.timeoutMs);
  let deadline = Date.now() + timeoutMs;
  let read = (ids: readonly string[]) => {
    let reading = readWriteIndexOutcomes(dbAdapter, realmURL, ids);
    return timeoutMs > 0 ? byDeadline(reading, deadline) : reading;
  };
  let firstRead = await read(clientRequestIds);
  if (firstRead === undefined) {
    return clientRequestIds.map(unreadWrite);
  }
  let outcomes = firstRead;
  // Reads again, together, the writes whose last answer is `kind`, keeping
  // the others'. Says whether the read came back before the deadline.
  let reread = async (kind: WriteIndexOutcome['kind']): Promise<boolean> => {
    let again = clientRequestIds.filter(
      (_id, index) => outcomes[index].kind === kind,
    );
    let answers = await read(again);
    if (answers === undefined) {
      return false;
    }
    let byId = new Map(again.map((id, index) => [id, answers[index]]));
    outcomes = outcomes.map((outcome, index) =>
      outcome.kind === kind
        ? (byId.get(clientRequestIds[index]) ?? outcome)
        : outcome,
    );
    return true;
  };

  // A write whose wait for its indexing ran out may have answered before its
  // job was queued, so finding no job is taken as an answer only once it
  // holds for `WRITE_ENQUEUE_GRACE_MS` (or the whole wait, when that is
  // shorter). Polled, since nothing signals a job being queued. A look the
  // wait runs out on keeps the answer the last one read, as a look made at
  // the end of the wait would have.
  let graceEnd = Math.min(
    Date.now() + Math.min(WRITE_ENQUEUE_GRACE_MS, timeoutMs),
    timeoutMs > 0 ? deadline : Infinity,
  );
  while (
    outcomes.some((outcome) => outcome.kind === 'no-index-pass') &&
    Date.now() < graceEnd
  ) {
    await new Promise((resolve) =>
      setTimeout(
        resolve,
        Math.min(WRITE_ENQUEUE_POLL_MS, Math.max(0, graceEnd - Date.now())),
      ),
    );
    if (!(await reread('no-index-pass'))) {
      break;
    }
  }
  if (
    opts.untilQueued ||
    !outcomes.some((outcome) => outcome.kind === 'pending')
  ) {
    return outcomes;
  }

  // Each write's answer from the check that settled it, or, when the wait ran
  // out, the latest check's. A write's settled answer is never read again, so
  // a check that read the jobs before the settling one can never replace it.
  await waitForJobsFinished(
    dbAdapter,
    async () => {
      // A check the wait runs out on leaves the answers as they were; the
      // wait's own timer ends it.
      await reread('pending');
      return !outcomes.some((outcome) => outcome.kind === 'pending');
    },
    {
      timeoutMs: Math.max(0, deadline - Date.now()),
      pollIntervalMs: opts.pollIntervalMs ?? 1000,
    },
  );
  return outcomes;
}

// The answer for a write whose jobs a wait could not read before it ran out:
// `pending`, which says to ask again, with no job ids and no writers, since
// none were read.
function unreadWrite(): WriteIndexOutcome {
  return { kind: 'pending', jobIds: [], writers: [], unread: true };
}

// Whether nothing about the write the outcome is for was read before the wait
// ran out (see `awaitWritesIndexed`).
export function isUnreadWrite(outcome: WriteIndexOutcome): boolean {
  return outcome.kind === 'pending' && outcome.unread === true;
}

// `work`'s value, or undefined once `deadline` (a `Date.now()` time) passes
// first. The work is left to finish on its own, as a query queued for a
// connection cannot be withdrawn; its value, or its failure, is dropped.
export async function byDeadline<T>(
  work: Promise<T>,
  deadline: number,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = new Promise<undefined>((resolve) => {
    timer = setTimeout(
      () => resolve(undefined),
      Math.max(0, deadline - Date.now()),
    );
  });
  // A failure after the deadline has no one to report to.
  work.catch(() => undefined);
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

interface AwaitWritesIndexedOptions {
  timeoutMs: number;
  pollIntervalMs?: number;
  untilQueued?: true;
}

// The realm's index jobs that carry any of the writes' client request ids
// among their callers. Each id is its own containment test, ORed, so the
// planner serves each from the partial index
// `jobs_incremental_index_client_request_id_idx` (spelled as it is, with its
// job type) and combines them.
export function writeIndexCarriersQuery(
  realmURL: string,
  clientRequestIds: readonly string[],
): Expression {
  return [
    `SELECT id, status, result, args->'coalescedCallers' AS callers FROM jobs`,
    `WHERE job_type = 'incremental-index' AND (`,
    ...clientRequestIds.flatMap((id, index) => [
      ...(index > 0 ? ['OR'] : []),
      `args->'coalescedCallers' @> jsonb_build_array(jsonb_build_object('clientRequestId',`,
      param(id),
      `::text))`,
    ]),
    `) AND`,
    ...laneFamilyPredicate(indexingConcurrencyGroup(realmURL)),
    `ORDER BY id`,
  ];
}

// One write's walk over the jobs its indexing takes, from the jobs that carry
// its id.
interface WriteIndexWalk {
  seen: Set<number>;
  jobIds: number[];
  pending: number[];
  urls: Set<string>;
  failed?: { jobId: number; message: string };
  complete: boolean;
  frontier: WriteIndexJobRow[];
}

// `WriteIndexOutcome` for each of the writes, in their order. The jobs that
// carry their ids are read in one query, and the jobs those lead to one query
// per step of the walk, for all the writes together.
async function readWriteIndexOutcomes(
  dbAdapter: DBAdapter,
  realmURL: string,
  clientRequestIds: readonly string[],
): Promise<WriteIndexOutcome[]> {
  if (clientRequestIds.length === 0) {
    return [];
  }
  let family = indexingConcurrencyGroup(realmURL);
  let carriers = (await query(
    dbAdapter,
    writeIndexCarriersQuery(realmURL, clientRequestIds),
  )) as unknown as WriteIndexJobRow[];
  let callersOf = (row: WriteIndexJobRow) =>
    Array.isArray(row.callers) ? parseCoalescedCallers(row.callers) : [];
  let walks = clientRequestIds.map(
    (clientRequestId): WriteIndexWalk => ({
      seen: new Set(),
      jobIds: [],
      pending: [],
      urls: new Set(),
      complete: true,
      frontier: carriers.filter((row) =>
        callersOf(row).some(
          (caller) => caller.clientRequestId === clientRequestId,
        ),
      ),
    }),
  );

  for (;;) {
    let wanted = new Map<WriteIndexWalk, number[]>();
    for (let [index, walk] of walks.entries()) {
      if (walk.frontier.length === 0) {
        continue;
      }
      let unseen = stepWriteIndexWalk(walk);
      let room = WRITE_INDEX_JOBS_LIMIT - walk.seen.size;
      if (unseen.length > Math.max(room, 0)) {
        walk.complete = false;
        log.warn(
          `the indexing of write ${clientRequestIds[index]} in ${realmURL} leads to more than ${WRITE_INDEX_JOBS_LIMIT} index jobs; jobs ${unseen
            .slice(Math.max(room, 0))
            .join(', ')} are left out of its report`,
        );
      }
      walk.frontier = [];
      if (unseen.length > 0 && room > 0) {
        wanted.set(walk, unseen.slice(0, room));
      }
    }
    let ids = [...new Set([...wanted.values()].flat())];
    if (ids.length === 0) {
      break;
    }
    let rows = new Map(
      (
        (await query(dbAdapter, [
          `SELECT id, status, result FROM jobs WHERE id IN (`,
          ...ids.flatMap((id, index) => [
            ...(index > 0 ? [','] : []),
            param(id),
          ]),
          `) AND`,
          ...laneFamilyPredicate(family),
          `ORDER BY id`,
        ])) as unknown as WriteIndexJobRow[]
      ).map((row) => [Number(row.id), row]),
    );
    for (let [walk, next] of wanted) {
      walk.frontier = next.flatMap((id) => rows.get(id) ?? []);
    }
  }

  return clientRequestIds.map((clientRequestId, index): WriteIndexOutcome => {
    let walk = walks[index];
    if (walk.seen.size === 0) {
      return { kind: 'no-index-pass' };
    }
    // A caller who wasn't signed in is kept as `null`, so a write one of them
    // also sent is never taken for anyone's own.
    let writerSet = new Set<string | null>();
    for (let row of carriers) {
      for (let caller of callersOf(row)) {
        if (caller.clientRequestId === clientRequestId) {
          writerSet.add(caller.initiatedBy ?? null);
        }
      }
    }
    let writers = [...writerSet].sort();
    if (walk.failed) {
      return { kind: 'index-failed', ...walk.failed, writers };
    }
    if (walk.pending.length > 0) {
      return { kind: 'pending', jobIds: walk.pending, writers };
    }
    return {
      kind: 'indexed',
      jobIds: walk.jobIds,
      urls: [...walk.urls].sort(),
      writers,
      complete: walk.complete,
    };
  });
}

// Takes in one write's frontier: records each job's state, and answers the
// ids of the jobs not yet seen that its finished jobs lead to (the job a
// hand-off went to, and dependents and follow-up jobs).
function stepWriteIndexWalk(walk: WriteIndexWalk): number[] {
  let next: number[] = [];
  for (let row of walk.frontier) {
    let id = Number(row.id);
    if (walk.seen.has(id)) {
      continue;
    }
    walk.seen.add(id);
    if (row.status === 'unfulfilled') {
      walk.pending.push(id);
      continue;
    }
    if (row.status === 'rejected') {
      walk.failed ??= { jobId: id, message: rejectionMessage(id, row.result) };
      continue;
    }
    next.push(...indexJobsLeftBy(row.result));
    if (handedOffTo(row.result) !== undefined) {
      continue;
    }
    walk.jobIds.push(id);
    let result = isObjectLike(row.result)
      ? (row.result as Record<string, unknown>)
      : {};
    if (isStringArray(result.invalidations)) {
      for (let url of result.invalidations) {
        walk.urls.add(url);
      }
    }
  }
  return [...new Set(next)].filter((id) => !walk.seen.has(id));
}

// The index jobs a finished one left work to, from its result: the job it
// handed its own to, or its dependents and follow-up jobs.
export function indexJobsLeftBy(result: PgPrimitive): number[] {
  let toJobId = handedOffTo(result);
  if (toJobId !== undefined) {
    return [toJobId];
  }
  let phaseTimings = isObjectLike(result)
    ? (result as Record<string, unknown>).phaseTimings
    : undefined;
  let { dependentsJobId, followUpJobId } = (
    isObjectLike(phaseTimings) ? phaseTimings : {}
  ) as Pick<IndexPhaseTimings, 'dependentsJobId' | 'followUpJobId'>;
  return [dependentsJobId, followUpJobId].filter(
    (id): id is number => typeof id === 'number',
  );
}

// The message a rejected job's result carries: a worker's thrown error
// flattened, or the `{ status, message }` an abandoned or cancelled job is
// given. Never its stack, which the caller may not be shown.
function rejectionMessage(jobId: number, result: PgPrimitive): string {
  if (
    isObjectLike(result) &&
    typeof (result as Record<string, unknown>).message === 'string'
  ) {
    return (result as Record<string, unknown>).message as string;
  }
  return `index job ${jobId} was rejected`;
}

// Waits until `check` answers true, or `timeoutMs` passes, and says which. It
// asks once at once, then again whenever a job finishes anywhere (the
// `jobs_finished` notification) and on every poll tick. The poll is the
// guarantee: a slow or failed LISTEN must never block the answer or the
// timeout. Every waiter shares the adapter's one LISTEN connection, so many
// concurrent waits cost no extra connections. The notification carries no
// payload, so any job finishing anywhere wakes every waiter: checks start at
// least `RECHECK_MIN_GAP_MS` apart, which bounds each waiter's queries while
// jobs keep finishing elsewhere and delays its answer by at most that gap.
const RECHECK_MIN_GAP_MS = 250;
async function waitForJobsFinished(
  dbAdapter: DBAdapter,
  check: () => Promise<boolean>,
  { timeoutMs, pollIntervalMs }: { timeoutMs: number; pollIntervalMs: number },
): Promise<boolean> {
  if (await check()) {
    return true;
  }
  if (timeoutMs <= 0) {
    return false;
  }

  let ready = new Deferred<boolean>();
  let settled = false;
  let settle = (value: boolean) => {
    if (!settled) {
      settled = true;
      ready.fulfill(value);
    }
  };
  // One check at a time: a signal that arrives while one runs asks for one
  // more after it, so a burst of finished jobs costs two checks, not one each.
  // A signal that comes sooner than the minimum gap after the last check
  // started waits out the rest of the gap.
  let checking = false;
  let checkAgain = false;
  let lastCheckAt = Date.now();
  let gapTimer: ReturnType<typeof setTimeout> | undefined;
  let recheck = () => {
    if (settled) {
      return;
    }
    if (checking) {
      checkAgain = true;
      return;
    }
    let wait = lastCheckAt + RECHECK_MIN_GAP_MS - Date.now();
    if (wait > 0) {
      gapTimer ??= setTimeout(() => {
        gapTimer = undefined;
        recheck();
      }, wait);
      return;
    }
    checking = true;
    lastCheckAt = Date.now();
    check()
      .then(
        (done) => {
          if (done) {
            settle(true);
          }
        },
        () => {
          // A transient query error just waits for the next signal / poll tick.
        },
      )
      .finally(() => {
        checking = false;
        if (checkAgain) {
          checkAgain = false;
          recheck();
        }
      });
  };

  let subscription: { unsubscribe: () => Promise<void> } | undefined;
  let poll = setInterval(recheck, pollIntervalMs);
  let timer = setTimeout(() => settle(false), timeoutMs);
  // Subscribe fire-and-forget. If it comes up after we've already settled,
  // just tear it down; otherwise re-check once, since what we wait for may
  // have finished between the check above and the LISTEN establishing.
  let subscribe = (
    dbAdapter as unknown as {
      subscribe?: (
        channel: string,
        handler: () => void,
      ) => Promise<{ unsubscribe: () => Promise<void> }>;
    }
  ).subscribe;
  if (subscribe) {
    subscribe.call(dbAdapter, 'jobs_finished', recheck).then(
      (sub) => {
        if (settled) {
          void sub.unsubscribe();
        } else {
          subscription = sub;
          recheck();
        }
      },
      () => {
        // LISTEN setup failed — rely on the poll.
      },
    );
  }
  try {
    return await ready.promise;
  } finally {
    clearInterval(poll);
    clearTimeout(timer);
    clearTimeout(gapTimer);
    await subscription?.unsubscribe();
  }
}

function parseIncrementalResult(
  result: PgPrimitive,
): IncrementalResult | undefined {
  if (!isObjectLike(result) || Array.isArray(result)) {
    return undefined;
  }
  let {
    invalidations,
    invalidatedTypes,
    ignoreData,
    stats,
    generation,
    deferredPrerenderHtml,
    coalescedCallers,
  } = result as Record<string, PgPrimitive>;
  if (
    !Array.isArray(invalidations) ||
    !invalidations.every((value) => typeof value === 'string') ||
    !isObjectLike(ignoreData) ||
    Array.isArray(ignoreData) ||
    !isObjectLike(stats) ||
    Array.isArray(stats)
  ) {
    return undefined;
  }
  // A result from a worker predating the type-carrying event simply has no
  // `invalidatedTypes`; dropping a malformed one has the same effect, which is
  // that subscribers re-run unconditionally the way they always did.
  let parsedTypes =
    Array.isArray(invalidatedTypes) &&
    invalidatedTypes.every((value) => typeof value === 'string')
      ? (invalidatedTypes as string[])
      : undefined;
  let deferred = parseDeferredPrerenderHtml(deferredPrerenderHtml);
  return {
    invalidations,
    ...(parsedTypes !== undefined ? { invalidatedTypes: parsedTypes } : {}),
    ignoreData: ignoreData as Record<string, string>,
    stats: stats as IncrementalResult['stats'],
    ...(typeof generation === 'number' ? { generation } : {}),
    ...(deferred ? { deferredPrerenderHtml: deferred } : {}),
    ...(Array.isArray(coalescedCallers)
      ? { coalescedCallers: parseCoalescedCallers(coalescedCallers) }
      : {}),
  };
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === 'string')
  );
}

// The callers a pass indexed, as the claimed job's args named them. Read
// loosely: an entry written by a realm server predating a member lacks it, and
// one missing its identity is dropped rather than guessed at.
function parseCoalescedCallers(value: unknown[]): CoalescedCaller[] {
  let callers: CoalescedCaller[] = [];
  for (let caller of value) {
    if (!isObjectLike(caller)) {
      continue;
    }
    let {
      waiterId,
      clientRequestId,
      urls,
      clientAuthored,
      initiatedBy,
      announcesPass,
    } = caller as Record<string, unknown>;
    if (
      typeof waiterId !== 'string' ||
      (clientRequestId !== null && typeof clientRequestId !== 'string')
    ) {
      continue;
    }
    callers.push({
      waiterId,
      clientRequestId,
      urls: isStringArray(urls) ? urls : null,
      clientAuthored: isStringArray(clientAuthored) ? clientAuthored : null,
      initiatedBy: typeof initiatedBy === 'string' ? initiatedBy : null,
      announcesPass: announcesPass === true,
    });
  }
  return callers;
}

// How one caller of a pass relates to the others it shared the pass with.
// Undefined when the pass indexed this caller alone, or when it cannot say who
// else it indexed (a result from an older worker), or when this caller is not
// among those named — a publish that attached to a job already running is not
// in the args that job was claimed with. Each of those leaves the caller
// announcing the pass itself — a duplicate a subscriber can absorb, where a
// caller wrongly standing down would leave the pass unannounced.
function sharedPassFor(
  waiterId: string | undefined,
  callers: CoalescedCaller[] | undefined,
): SharedIndexPass | undefined {
  if (
    waiterId === undefined ||
    !callers ||
    callers.length < 2 ||
    !callers.some((caller) => caller.waiterId === waiterId)
  ) {
    return undefined;
  }
  // The first caller that announces its passes as they land. Chosen from the
  // args rather than negotiated, so every caller — in whichever replica it is
  // waiting — reaches the same answer from the same result without talking to
  // the others. A caller for which this pass is only a step toward a later
  // one is passed over: its announcement waits on work that has not happened
  // yet and may never succeed. When no caller announces as it lands, nobody
  // stands down.
  let announcer = callers.find((caller) => caller.announcesPass);
  return {
    announcedByPeer: announcer !== undefined && announcer.waiterId !== waiterId,
    waiterId,
    callers,
  };
}

// A job run by a worker that predates `deferPrerenderHtml` returns no such
// field, and a caller that never asked to defer must not be handed one, so
// this reads loosely and yields undefined for anything but the full shape.
// Losing the set here is not silent: the write's own pass still enqueues its
// prerender job, so the deferred URLs simply go unrendered until the next
// pass touches them, exactly as a dropped fire-and-forget enqueue does today.
function parseDeferredPrerenderHtml(
  value: PgPrimitive,
): DeferredPrerenderHtml | undefined {
  if (!isObjectLike(value) || Array.isArray(value)) {
    return undefined;
  }
  let { changes, spawningIndexPass, generation, loaderEpoch, runIndexing } =
    value as Record<string, PgPrimitive>;
  if (
    !Array.isArray(changes) ||
    typeof generation !== 'number' ||
    typeof loaderEpoch !== 'string'
  ) {
    return undefined;
  }
  let parsedChanges: IncrementalChange[] = [];
  for (let change of changes) {
    if (!isObjectLike(change) || Array.isArray(change)) {
      return undefined;
    }
    let { url, operation } = change as Record<string, PgPrimitive>;
    if (
      typeof url !== 'string' ||
      (operation !== 'update' && operation !== 'delete')
    ) {
      return undefined;
    }
    parsedChanges.push({ url, operation });
  }
  // A set from a worker predating `spawningIndexPass` carries none, and
  // its enqueued job waits on the generation instead.
  let [pass] = parseSpawningIndexPasses([spawningIndexPass]) ?? [];
  return {
    changes: parsedChanges,
    loaderEpoch,
    spawningIndexPass: pass ?? null,
    generation,
    runIndexing: parseRunIndexing(runIndexing),
  };
}

export interface IncrementalIndexEnqueueArgs {
  realmURL: string;
  realmUsername: string;
  changes: IncrementalChange[];
  ignoreData: Record<string, string>;
  // See IncrementalArgs for all three of these.
  deferPrerenderHtml?: boolean;
  carriedPrerenderHtmlChanges?: IncrementalChange[];
  readsOwnWrite?: boolean;
  // See IncrementalArgs.announcesOwnWrite.
  announcesOwnWrite?: boolean;
  // See IncrementalArgs.runIndexing.
  runIndexing?: RunIndexing | null;
}

export function makeIncrementalArgsWithCallerMetadata(
  args: IncrementalIndexEnqueueArgs,
  clientRequestId: string | null,
  caller?: {
    // See CoalescedCaller.
    clientAuthored?: string[] | null;
    announcesPass?: boolean;
    // See IncrementalArgs.realmEvents. Absent, the pass announces.
    realmEvents?: boolean;
    initiatedBy?: string | null;
  },
): IncrementalArgs {
  let waiterId = uuidv4();
  let coalescedCallers: CoalescedCaller[] = [
    {
      waiterId,
      clientRequestId,
      urls: args.changes.map(({ url }) => url.replace(/\.json$/, '')),
      clientAuthored: caller?.clientAuthored ?? null,
      initiatedBy: caller?.initiatedBy ?? null,
      announcesPass: caller?.announcesPass === true,
    },
  ];
  return {
    realmURL: args.realmURL,
    realmUsername: args.realmUsername,
    changes: args.changes,
    dependents: [],
    ignoreData: args.ignoreData,
    coalescedCallers,
    deferPrerenderHtml: args.deferPrerenderHtml === true,
    carriedPrerenderHtmlChanges: args.carriedPrerenderHtmlChanges ?? [],
    readsOwnWrite: args.readsOwnWrite === true,
    announcesOwnWrite: args.announcesOwnWrite === true,
    receivedHandOff: false,
    realmEvents: caller?.realmEvents !== false,
    runIndexing: args.runIndexing ?? null,
  };
}

export function mapIncrementalDoneResult(
  clientRequestId: string | null,
  // The caller's own entry in the job's `coalescedCallers`, so it can find
  // itself among the callers the pass reports.
  waiterId?: string,
): (result: PgPrimitive) => IncrementalDoneResult {
  return (result: PgPrimitive) => {
    let parsedResult = parseIncrementalResult(result);
    if (!parsedResult) {
      // `result` is either a serialized worker error (rejected job) or a
      // malformed success payload — a plain object either way. Wrap it in a
      // real Error so downstream logs show the detail instead of
      // "[object Object]" and instanceof-Error handling applies.
      throw new Error(
        `incremental-index job did not produce a usable result: ${JSON.stringify(
          result,
        )}`,
      );
    }
    let sharedPass = sharedPassFor(waiterId, parsedResult.coalescedCallers);
    return {
      ...parsedResult,
      clientRequestId,
      ...(sharedPass ? { sharedPass } : {}),
    };
  };
}
