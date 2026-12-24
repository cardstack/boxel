import type { PgPrimitive } from './index.ts';
import type { Deferred } from './deferred.ts';

// Job priority is a worker-reservation floor, not an ordering: a worker
// dequeues only jobs whose priority is at or above its configured
// minimum, oldest-first among those. A higher number therefore reserves
// a job to more (and to more-dedicated) worker pools.
//
// The tiers:
//
//   | priority | job                                                     |
//   | -------- | ------------------------------------------------------- |
//   | 10       | user indexing (+ any user job); publish-awaited render  |
//   |  9       | user prerender-html (the common case)                   |
//   |  5       | automation runs                                         |
//   |  1       | system indexing (+ any system job)                      |
//   |  0       | system prerender-html                                   |
//   | -1       | shadow index (`shadowIndexPriority`)                    |
//
// Prerender-html floors one tier below its initiator. The two initiator tiers
// mirror each other: user prerender-html (9) is to user indexing (10) as
// system prerender-html (0) is to system indexing (1). The gap does two
// things. Everywhere, the same value rides to the prerender server as the
// render's in-render admission priority (see prerender-headers), where higher
// is dequeued first — so an index visit's render (its initiator tier) outranks
// the slower prerender-html renders, keeping HTML rendering off the indexing
// hot path at the render layer. And it lets a worker pool that floors at the
// indexing tier reserve itself to indexing; that reserved lane is opt-in via
// `--userIndexCount` + `--indexJobsOnly` (the contended matrix test stack runs
// it to keep provisioning responsive — see worker-manager), and deployments
// without it lean on high-priority-pool capacity instead.
//
// One render escapes the gap: a publish does not report its realm ready until
// the published HTML exists, so a publish-awaited render is on the publish's
// critical path and runs co-equal with indexing (10), admitted ahead of
// ordinary user renders. Where the index lane is configured, its
// `--indexJobsOnly` filter (not the priority floor) is what keeps a co-equal
// publish render out of it.
//
// The high-priority pool floors at `userInitiatedPrerenderHtmlPriority` (9),
// serving all user-initiated work — both render tiers and user indexing — and
// never system-tier jobs; the all-priority pool floors at
// `systemInitiatedPrerenderHtmlPriority` (0) and serves everything. The
// opt-in system-index lane (`--systemIndexCount`, whose workers run with
// `--indexJobsOnly`) floors at `systemInitiatedPriority` (1) and takes only
// index jobs; that job-type filter, not the floor, keeps prerender-html at
// either tier off it. The local development worker manager
// (`mise-tasks/services/worker`) runs one, so no index job for the realms it
// serves waits behind a realm's HTML pass.
//
// Automation runs sit between the two initiator tiers, at
// `automationInitiatedPriority` (5): the run-command job that runs an
// automation, whatever started the run — its schedule, reconcile, one of its
// webhook triggers, a batch follow-up, Preview, or Run now. That job is the
// tier's only member. Index and prerender-html work never enqueue at it:
// `isUserInitiatedTier` in pg-queue and `prerenderHtmlPriority` treat
// anything below 9 as system tier, so an index pass at 5 would wait behind
// its family's system-tier exclusive work and render its HTML at 0. The
// indexing a run's writes cause takes the tier the realm's write path gives
// it. The run-command job runs in its realm's `command:` group, which belongs
// to no lane family, so neither rule reaches it. The tier exists so a run due
// at a set time is not queued behind a system backlog such as a full reindex,
// which only the all-priority pool (and, for its index jobs, a system-index
// worker where one runs) works through. The automation pool (`--automationCount`) floors there, so
// it serves automation runs and every user-initiated job and never
// system-tier work: when no automation is due it helps with user work. The
// all-priority pool claims automation runs too, so a deployment that runs no
// automation pool still runs every automation, in FIFO order with the rest
// of that pool's work. The high-priority pool, flooring at 9, never claims
// one, which keeps scheduled work out of the capacity held for a user who is
// waiting.
//
// Two kinds of system-initiated job escape the system tier, because a
// system-tier job can only be claimed by the all-priority pool (or, for an
// index job, a system-index worker, which deployments don't run) and so has no
// way past a backlog there. An index of the base realm — the realm every card
// in the system imports from — is enqueued at the user-initiated tier, because
// a stale or errored base index breaks reads on every realm rather than one.
// See `systemInitiatedIndexPriority` in jobs/indexing.ts for why base and no
// other realm. The daily credit grant is enqueued at the user-initiated tier
// too, because every user low on credits waits on it; see
// `enqueueDailyCreditGrant` in the realm server.
export const userInitiatedPriority = 10;
export const userInitiatedPrerenderHtmlPriority = 9;
export const automationInitiatedPriority = 5;
// ── Job heartbeats ─────────────────────────────────────────────────────────
//
// A job's `timeout` bounds how long it may go *without progress*, not how long
// it may run in total. A pass over a large realm is not stuck because it is
// taking a while; it is stuck when it stops getting anywhere. Bounding total
// runtime instead makes a big realm structurally impossible to finish — its
// deadline expires mid-pass however many times it is retried.
//
// A handler that knows it is progressing calls `heartbeatJob` with the
// `reservationId` it was given. The queue registers the callback while the job
// runs and drops it afterwards, so a heartbeat for a job that has already
// finished is a no-op rather than an error. A handler that never heartbeats —
// which is most of them — keeps exactly the old behaviour: one deadline,
// measured from the start.
//
// The registry lives here rather than in the queue implementation because the
// queue package imports this one, and a handler must be able to reach it
// without depending on which queue backend is in play.
let jobHeartbeats = new Map<number, () => void>();

export function registerJobHeartbeat(
  reservationId: number,
  onHeartbeat: () => void,
): void {
  jobHeartbeats.set(reservationId, onHeartbeat);
}

// Whether a job is still being tracked. Exists so a test can assert the
// registry does not retain callbacks for jobs that have ended — a leak that is
// otherwise invisible, because a retained entry changes nothing a caller can
// observe until memory runs out.
export function jobHeartbeatRegistered(reservationId: number): boolean {
  return jobHeartbeats.has(reservationId);
}

export function unregisterJobHeartbeat(reservationId: number): void {
  jobHeartbeats.delete(reservationId);
}

// Report that the job holding `reservationId` is still getting somewhere.
// Safe to call often and safe to call late: an unknown reservation is ignored.
export function heartbeatJob(reservationId: number | undefined): void {
  if (reservationId == null) {
    return;
  }
  jobHeartbeats.get(reservationId)?.();
}

// ── Released jobs ──────────────────────────────────────────────────────────
//
// The queue stops waiting for a handler when the job goes quiet for a whole
// deadline, or when something other than its worker finishes the job (a realm
// delete cancels the realm's running index and prerender jobs). The handler
// itself is not interrupted: its worker moves on and the handler runs next to
// the next job until it settles. A handler that loops over many files checks
// `throwIfJobReleased` between them, so a released handler stops after the
// file it is on instead of working through the rest of its batch. The
// prerender pass's earlier phases that also run long, the module pre-warm
// sweep and the wait for its spawning index passes, check `jobReleased` and
// end early, leaving the visit loop's check to stop the pass.
let releasedJobs = new Set<number>();

export class JobReleasedError extends Error {
  name = 'JobReleasedError';
}

// Called by the queue once it stops waiting for the handler holding
// `reservationId`; the queue forgets the reservation when the handler settles.
export function releaseJob(reservationId: number): void {
  releasedJobs.add(reservationId);
}

export function forgetReleasedJob(reservationId: number): void {
  releasedJobs.delete(reservationId);
}

export function jobReleased(reservationId: number | undefined): boolean {
  return reservationId != null && releasedJobs.has(reservationId);
}

export function throwIfJobReleased(reservationId: number | undefined): void {
  if (jobReleased(reservationId)) {
    throw new JobReleasedError(
      `the queue released reservation ${reservationId}, so its handler stops`,
    );
  }
}

// How long a finished job stays in the queue's tables before the daily
// `job-queue-cleanup` deletes it. A reader of finished jobs sees at most this
// much history: the reconcile sweep, which counts a row's retries that died
// from them, treats a failure older than this as past its retries.
export const FINISHED_JOB_RETENTION_DAYS = 30;
export const FINISHED_JOB_RETENTION_MS =
  FINISHED_JOB_RETENTION_DAYS * 24 * 60 * 60 * 1000;

export const systemInitiatedPriority = 1;
export const systemInitiatedPrerenderHtmlPriority = 0;
// The shadow indexer's tier, below every other lane's floor, so no worker but
// the shadow-index lane's ever claims a `shadow_index` job, and that lane
// registers no other job type. The shadow therefore never takes a worker from
// indexing or rendering (see jobs/shadow-index.ts).
export const shadowIndexPriority = -1;

export interface QueueRunner {
  start: () => Promise<void>;
  register: <A, T>(category: string, handler: (arg: A) => Promise<T>) => void;
  destroy: () => Promise<void>;
}

export type QueueResultMapper<TResult> = (result: PgPrimitive) => TResult;

export type QueuePublishArgs<TResult = PgPrimitive> = QueuePublishRequest & {
  mapResult?: QueueResultMapper<TResult>;
};

export interface QueuePublisher {
  publish: <TResult = PgPrimitive>(
    args: QueuePublishArgs<TResult>,
  ) => Promise<Job<TResult>>;
  // Moves the work of `fromJobId`, a job still running, into `toJobId`, a job
  // queued behind it in the same lane: the running job's args are merged into
  // the queued job by its type's coalesce rule, exactly as a publish of them
  // would have been had it arrived while the queued job was pending. The
  // running job then ends with `handedOffResult(toJobId)`, and whoever waits
  // on it is moved to the queued job (see `handedOffTo`).
  //
  // True when the queued job now carries the running job's work. False when it
  // can't: the queued job was claimed or finished, the running job is no
  // longer running, or the coalesce rule would not merge the two. Absent on a
  // queue whose waiters can't be moved, which runs every job to its end.
  handOff?: (args: { fromJobId: number; toJobId: number }) => Promise<boolean>;
  destroy: () => Promise<void>;
}

// The result of a job that handed its work to another job (see
// `QueuePublisher.handOff`). The job resolves, but nothing it was asked to do
// is done until the job it names is: a waiter on it is moved to that job and
// settles with that job's result, which carries its work.
export interface HandedOffResult {
  handedOffTo: number;
}

export function handedOffResult(toJobId: number): HandedOffResult {
  return { handedOffTo: toJobId };
}

// The job a resolved job's result hands its work to, if it handed it off.
export function handedOffTo(result: unknown): number | undefined {
  if (
    result &&
    typeof result === 'object' &&
    !Array.isArray(result) &&
    typeof (result as Record<string, unknown>).handedOffTo === 'number'
  ) {
    return (result as HandedOffResult).handedOffTo;
  }
  return undefined;
}

export interface QueuePublishRequest {
  jobType: string;
  priority?: number;
  // The lane the job runs in. The queue runs at most one job per group at a
  // time, and coalesces a publish only into jobs of its own group.
  concurrencyGroup: string | null;
  // The family the lane belongs to, when it belongs to one. A family is a set
  // of lanes that share the same work, such as one realm's index, and it
  // separates two kinds of member:
  //
  // - Exclusive work runs with nothing else in the family at its own priority
  //   tier or above. A job is exclusive when its group names the family
  //   itself, or when it names no family at all, which is every job published
  //   without one.
  // - A writer lane is a group inside the family with a name of its own. Its
  //   jobs run alongside other writer lanes' jobs, and alongside exclusive
  //   work of a lower tier. A pending exclusive job is a barrier that later
  //   writer jobs at its priority tier or below wait behind; later writer jobs
  //   at a higher tier start past it, at the family's full lane count.
  //
  // So a job never waits on work beneath its own tier, pending or running. An
  // exclusive job that must have the family to itself has to be published at
  // or above the tier of every writer it needs to exclude.
  //
  // Readers that ask about the family as a whole (is the realm's index behind,
  // cancel the realm's work) match on `laneFamilyPredicate`, so they see every
  // lane the family holds. See `pg-queue.ts` for the claim rules.
  laneFamily?: string | null;
  timeout: number;
  args: PgPrimitive;
  // The users whose work this job carries, recorded on the row so a gate in
  // any replica can ask whether anything of its own caller's is outstanding
  // rather than whether the lane is occupied. A set because jobs coalesce: a
  // publish that merges into a pending one joins the callers already on it.
  //
  // Generic here rather than derived from `args`, which only the job type's
  // own handler can read. A job type that nobody gates on leaves it out, and
  // the row records nothing — which reads as the realm owner, see
  // `awaitRealmIndexSettled`.
  initiatedBy?: string[];
}

export interface QueueJobSpec extends Omit<QueuePublishRequest, 'priority'> {
  priority: number;
}

export interface QueueCoalesceCandidate extends QueueJobSpec {
  id: number;
}

export interface QueueCoalesceContext {
  incoming: QueueJobSpec;
  candidates: QueueCoalesceCandidate[];
  // Unfulfilled jobs in the concurrency group whose worker has already
  // claimed them (an active job_reservations row exists). The worker has
  // already loaded args into memory, so DB-side args mutations won't
  // propagate. Attaching here is purely "register a late waiter on this
  // jobId"; the publish path will not call the join `update` for an
  // in-flight target. Handlers must verify the running job's existing
  // work covers the incoming request before joining.
  inFlightCandidates: QueueCoalesceCandidate[];
  // Set when `incoming` is a running job handing its work off rather than a
  // publish (see `QueuePublisher.handOff`), so a handler can mark the job it
  // merges into as one that received another job's work.
  handOff?: boolean;
}

export type QueueCoalesceJoinUpdate = Partial<
  Pick<
    QueueJobSpec,
    'jobType' | 'args' | 'priority' | 'timeout' | 'initiatedBy'
  >
>;

export type QueueCoalesceDecision =
  | {
      type: 'insert';
      job?: QueueJobSpec;
    }
  | {
      type: 'join';
      jobId: number;
      update?: QueueCoalesceJoinUpdate;
    };

export interface QueueWaiter {
  fulfillFromResult: (result: PgPrimitive) => void;
  rejectFromResult: (result: PgPrimitive) => void;
  reject: (error: unknown) => void;
}

// The coalesce rule of a job that takes no arguments and only ever needs one
// run at a time, such as a periodic sweep: an incoming job joins any job of
// its type that is queued or already running, since that run does all the
// incoming one would, and is inserted only when there is none.
export function joinAnyJobOfSameType(
  context: QueueCoalesceContext,
): QueueCoalesceDecision {
  let { incoming, candidates, inFlightCandidates } = context;
  let twin =
    candidates.find((candidate) => candidate.jobType === incoming.jobType) ??
    inFlightCandidates.find(
      (candidate) => candidate.jobType === incoming.jobType,
    );
  if (!twin) {
    return { type: 'insert' };
  }
  return { type: 'join', jobId: twin.id };
}

export interface QueueJobDefinition {
  jobType: string;
  coalesce?: (context: QueueCoalesceContext) => QueueCoalesceDecision;
}

let coalesceHandlersByJobType = new Map<
  string,
  NonNullable<QueueJobDefinition['coalesce']>
>();

export function registerQueueJobDefinition(definition: QueueJobDefinition) {
  if (!definition.coalesce) {
    return;
  }
  coalesceHandlersByJobType.set(definition.jobType, definition.coalesce);
}

export function getQueueJobCoalesceHandler(jobType: string) {
  return coalesceHandlersByJobType.get(jobType);
}

export function normalizeQueueJobSpec(args: QueuePublishRequest): QueueJobSpec {
  return {
    ...args,
    // A publish that doesn't state a priority is background work, so it
    // takes the system-initiated tier.
    priority: args.priority ?? systemInitiatedPriority,
    laneFamily: args.laneFamily ?? null,
  };
}

export const identityResultMapper: QueueResultMapper<PgPrimitive> = (result) =>
  result;

export function makeQueueWaiter<TResult>(
  deferred: Deferred<TResult>,
  mapResult: QueueResultMapper<TResult>,
): QueueWaiter {
  let mapAndFulfill = (result: PgPrimitive) => {
    try {
      deferred.fulfill(mapResult(result));
    } catch (error: unknown) {
      deferred.reject(error);
    }
  };
  let mapAndReject = (result: PgPrimitive) => {
    try {
      deferred.reject(mapResult(result));
    } catch (error: unknown) {
      deferred.reject(error);
    }
  };
  return {
    fulfillFromResult(result: PgPrimitive) {
      mapAndFulfill(result);
    },
    rejectFromResult(result: PgPrimitive) {
      mapAndReject(result);
    },
    reject(error: unknown) {
      deferred.reject(error);
    },
  };
}

export class Job<T> {
  readonly id: number;
  private notifier: Deferred<T>;
  constructor(id: number, notifier: Deferred<T>) {
    this.id = id;
    this.notifier = notifier;
    // The result promise is live from the moment the job is published,
    // before any caller reads `.done` and attaches a handler. A job that
    // settles to a rejection in that window — or whose result is never
    // awaited at all — would otherwise surface as an unhandled rejection,
    // which under native Node aborts the whole process. Awaiting `.done`
    // is opt-in: a caller that cares about the outcome reads it and
    // handles the rejection there, and still receives it even though this
    // no-op ran first, because a promise delivers to every attached
    // handler. This guard only suppresses the unhandled-rejection signal
    // for an outcome nobody is awaiting.
    this.notifier.promise.catch(() => {});
  }
  get done(): Promise<T> {
    return this.notifier.promise;
  }
}
