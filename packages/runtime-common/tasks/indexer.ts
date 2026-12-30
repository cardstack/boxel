import type * as JSONTypes from 'json-typescript';
import type { Task, TaskArgs, WorkerArgs } from './index.ts';
import {
  jobIdentity,
  notifyAllFileChanges,
  notifyRealmIndexUpdated,
  incrementalCompletionThatFits,
  userIdFromUsername,
  fetchUserPermissions,
  realmPolicyCardNamed,
  type RealmPermissions,
} from '../index.ts';
import {
  FOLLOW_AUTOMATION_KEY_APPROVALS_PATH,
  type FollowAutomationKeyApprovalsRequest,
} from '../realm-procedures/procedures/follow-automation-key-approvals.ts';
import { notePubliclyReadablePrerenderPolicyFingerprint } from '../publicly-readable-prerender.ts';
import {
  addExplicitParens,
  param,
  query,
  separatedByCommas,
  type Expression,
} from '../expression.ts';
import type { DBAdapter } from '../db.ts';
import type { VirtualNetwork } from '../virtual-network.ts';
import {
  handedOffResult,
  systemInitiatedPriority,
  type HandedOffResult,
  type QueueCoalesceCandidate,
  type QueueCoalesceContext,
  type QueueCoalesceDecision,
  registerQueueJobDefinition,
} from '../queue.ts';
import { renewedRenderSessions } from '../render-session.ts';
import { SupportedMimeType } from '../supported-mime-type.ts';
import { IndexRunner } from '../index-runner.ts';
import { PassHandedOff, PassHandoff } from '../index-runner/pass-handoff.ts';
import {
  INCREMENTAL_INDEX_JOB_TIMEOUT_SEC,
  prerenderSpawnedPriority,
} from '../jobs/indexing.ts';
import {
  enqueuePrerenderHtmlJob,
  prerenderHtmlLaneFollowing,
  mergePrerenderHtmlChanges,
  skipsPrerenderHtml,
  type SpawningIndexPass,
} from '../jobs/prerender-html.ts';
import { enqueueShadowIndexJob } from '../jobs/shadow-index.ts';
import type { JobInfo, Stats, IndexPhaseTimings } from '../worker.ts';
import { queueClaimOf, type QueueClaim } from '../jobs/queue-claim.ts';
import { fanOutLaneOf } from '../jobs/lane-family.ts';
import {
  advancesFullReindexSweep,
  fullReindexSweepIdOf,
} from '../jobs/full-reindex-advance.ts';
import {
  addRunIndexingUsage,
  chargeRunIndexing,
  meteredPrerenderer,
  parseRunIndexing,
  sameRunIndexing,
  withRunIndexingRetries,
  type RunIndexing,
} from '../run-indexing.ts';
import {
  syncAutomationsAfterIndex,
  type AutomationSyncOutcome,
} from '../automation-index-hook.ts';
import { taskAutomationChangeReporter } from '../automation-change-events.ts';
import { taskRunChangeReporter } from '../automation-run-events.ts';

export { fromScratchIndex, incrementalIndex };
const DEFAULT_FROM_SCRATCH_JOB_TIMEOUT_SEC = 60 * 60;
const envTimeoutSec = Number(
  (
    globalThis as {
      process?: { env?: Record<string, string | undefined> };
    }
  ).process?.env?.FROM_SCRATCH_JOB_TIMEOUT_SEC,
);
export const FROM_SCRATCH_JOB_TIMEOUT_SEC =
  Number.isFinite(envTimeoutSec) && envTimeoutSec > 0
    ? envTimeoutSec
    : DEFAULT_FROM_SCRATCH_JOB_TIMEOUT_SEC;

export interface IncrementalChange extends JSONTypes.Object {
  url: string;
  operation: 'update' | 'delete';
}

// One publish a job carries. A pending job absorbs every same-realm publish
// that arrives before a worker claims it, so one pass can index several
// writers' changes, with every one of them waiting on it.
export interface CoalescedCaller extends JSONTypes.Object {
  waiterId: string;
  clientRequestId: string | null;
  // The files this publish asked the pass to index, in the spelling the
  // pass's invalidations use: the realm href without a trailing `.json`. Lets
  // a subscriber tell which of the pass's cards each writer changed. Null
  // when unknown — a job enqueued by a realm server predating the member —
  // which a subscriber has to read as "may have changed any of them".
  //
  // Non-optional, like the args' own members, so the entry satisfies the
  // JSON-shape index signature (which rejects `undefined`).
  urls: string[] | null;
  // The request's own report of which cards it wrote from content its client
  // supplied verbatim (see the event's `clientAuthored`). Null when the
  // request made no such report.
  clientAuthored: string[] | null;
  // The matrix user whose write this is, when known, so a policy watcher hears
  // only of their own writes. No event carries it.
  initiatedBy: string | null;
  // Whether this caller announces the pass to subscribers the moment it
  // lands. False for a caller that asked for no realm events, and for a pass
  // that is only a step toward a later one its caller runs and announces;
  // no write runs such a step now. The first caller for which
  // this is true announces the pass for everyone; see `SharedIndexPass`.
  announcesPass: boolean;
}

export interface IncrementalArgs extends WorkerArgs {
  changes: IncrementalChange[];
  // URLs the pass re-indexes because something they depend on changed, not
  // because their own bytes moved: the dependents an earlier pass left to
  // this one (see `IndexRunner`'s `dependentsLane`). The pass visits them as
  // it visits `changes`. They are kept apart from `changes` because a wait
  // for a file's bytes to be indexed reads `changes` (see
  // `awaitRealmIndexSettled`'s `changedURLs`), and a pass re-rendering a card
  // whose file did not move cannot be indexing bytes its row does not
  // describe. Empty on every other pass; read as empty when absent, as on a
  // job enqueued before the field existed. Non-optional for the same reason
  // `deferPrerenderHtml` is.
  dependents: string[];
  ignoreData: Record<string, string>;
  coalescedCallers: CoalescedCaller[];
  // When true, this pass enqueues no prerender_html job of its own: it
  // returns its invalidation set on `deferredPrerenderHtml` instead, for a
  // later pass in the same write to carry, for a write whose earlier pass
  // would render content the write is about to overwrite. No write sets it
  // now; a worker still honors it for a job an older realm server queued.
  // Non-optional, like
  // FromScratchArgs's `clearLastModified`, so the args object still satisfies
  // WorkerArgs's JSON-shape index signature (which rejects `undefined`).
  deferPrerenderHtml: boolean;
  // Invalidation sets deferred by earlier passes of the same write, unioned
  // into the prerender_html job this pass spawns so one write pays for one
  // render of each URL. The URLs ride under THIS pass's loader epoch, which is
  // correct: the render reads current source, so the newest pass's epoch is
  // the right one for every merged URL — the same rule
  // `choosePrerenderHtmlCoalesceDecision` applies when it merges two
  // publishes. The job need not wait on the deferring passes: they ran
  // earlier in the same write and have finished before this pass is
  // enqueued.
  // Empty on every other index path; see `deferPrerenderHtml` for why it is
  // not optional.
  carriedPrerenderHtmlChanges: IncrementalChange[];
  // Whether the caller that published this will read the index for these same
  // URLs once the pass lands — the read-your-writes contract a card write
  // answers its response from. Read only by the coalesce handler, never by the
  // pass itself: what it governs is which existing pass this publish is
  // allowed to be satisfied by, not what the pass does. See
  // `chooseIncrementalCoalesceDecision`. Non-optional for the same reason
  // `deferPrerenderHtml` is.
  readsOwnWrite: boolean;
  // Whether the caller that published this changed the files it names — wrote
  // new bytes to them or removed them — rather than announcing a change that
  // was already on disk, as the file watcher does. A pass already running may
  // have read those files before the change, so such a publish is never
  // settled by joining one; it queues a pass of its own, and the running pass
  // hands its work to that pass (see `PassHandoff`). Read only by the coalesce
  // handler. Non-optional for the same reason `deferPrerenderHtml` is.
  announcesOwnWrite: boolean;
  // Whether a running pass handed its work to this one (see `PassHandoff`).
  // Such a pass runs to its commit rather than handing its work on again: a
  // caller moved to it then waits for at most this pass, instead of for a
  // chain of passes that never commit while saves keep arriving. Set only by
  // a handoff; non-optional for the same reason `deferPrerenderHtml` is.
  receivedHandOff: boolean;
  // Whether anything this pass does is announced to the realm's subscribers
  // on behalf of the writes behind it: the `prerender_html` event of the
  // render job it spawns, and its own `incremental` event when no publisher
  // waits on it (a follow-up pass). False only when every write behind the
  // job asked for no realm events, so OR-merged. Read as true when absent, as
  // on a job enqueued by a realm server predating the field.
  realmEvents: boolean;
  // The automation run whose commit this pass indexes, with the usage earlier
  // passes of the same commit measured, or null for any other write (see
  // `RunIndexing`). A pass carrying a run indexes nothing but that run's
  // commit: it neither joins another publish's job nor is joined. Read as null
  // when absent, as on a job enqueued by a realm server predating the field.
  runIndexing: RunIndexing | null;
}

// An invalidation set an index pass computed but deliberately did not enqueue
// a prerender_html job for. The loader epoch, pass and generation are the
// deferring pass's own, needed only when nothing carries the set forward and
// the caller has to enqueue it directly: the pass is the spawning index pass
// that enqueued job waits on, and the generation is the fallback it carries
// for older workers (see `PrerenderHtmlArgs.generation`).
export interface DeferredPrerenderHtml extends JSONTypes.Object {
  changes: IncrementalChange[];
  loaderEpoch: string;
  // Null when the pass ran without a queue job, and on a set from a worker
  // predating the field.
  spawningIndexPass: SpawningIndexPass | null;
  generation: number;
  // The run's indexing so far, when the deferring pass indexed an automation
  // run's commit, including what that pass measured. Whoever takes the set on
  // takes this on too, so the run is charged once, by the last job its commit
  // causes. Null for any other write, and on a set from a worker predating
  // the field.
  runIndexing: RunIndexing | null;
}

export interface IncrementalResult {
  invalidations: string[];
  // The deduped adoption-chain keys this pass touched, in `internalKeyFor`
  // form. Rides the invalidation broadcast so a client holding a type-anchored
  // live query can tell that a write it has no interest in cannot have moved
  // its membership. Optional so a result produced by an older worker
  // mid-deploy still parses — its absence puts every client back on the
  // unconditional re-run.
  invalidatedTypes?: string[];
  ignoreData: Record<string, string>;
  stats: Stats;
  // The realm generation this pass committed. Optional so a result produced
  // by an older worker mid-deploy still parses.
  generation?: number;
  // The committed generation this pass was set up against. Below
  // `generation - 1` when a peer pass of the realm committed while this one
  // ran. Optional for the same reason as `generation`.
  baseGeneration?: number;
  // Between-visit phase decomposition of the job wall (see IndexPhaseTimings).
  // Optional so a result from a worker predating the instrumentation parses.
  phaseTimings?: IndexPhaseTimings;
  // How the queue claimed this job: its wait between enqueue and claim, and
  // the lane and lane family it was claimed in. With `phaseTimings.totalMs` it
  // splits a save's index wait into queue wait and the pass's own run. Absent
  // when no queue claimed the job, and on a result from a worker predating it.
  queueClaim?: QueueClaim;
  // Present only when the job ran with `deferPrerenderHtml`: the invalidation
  // set no prerender_html job was enqueued for. The caller either carries it
  // into a later pass of the same write or enqueues it itself.
  deferredPrerenderHtml?: DeferredPrerenderHtml;
  // Every publish whose changes this pass indexed, as the claimed job's args
  // named them. Optional so a result produced by an older worker mid-deploy
  // still parses; its absence leaves each caller announcing the pass itself.
  coalescedCallers?: CoalescedCaller[];
  // Present only when the pass was the last job an automation run's commit
  // caused: the run's indexing it charged, every earlier job's usage
  // included. Kept on the job so a charge that could not be written can be
  // priced again from it.
  chargedRunIndexing?: RunIndexing;
}

// A pass that indexed more than one publish, as one of its callers sees it.
export interface SharedIndexPass {
  // True when another caller announces this pass, so this one must not
  // announce it a second time. Every caller of a pass receives the same
  // invalidations, and a subscriber handed several copies of one pass would
  // act on each, so exactly one caller — the first that announces its passes
  // as they land — speaks for all of them.
  //
  // Standing down makes the pass's announcement depend on that one caller. If
  // the announcer's process dies after the pass lands, or its post-pass work
  // throws before the broadcast, the pass goes unannounced for every writer it
  // carried; subscribers catch up on the next event naming those cards.
  announcedByPeer: boolean;
  // This caller's own entry among `callers`, so whoever announces can tell
  // its own write from the others the pass carried.
  waiterId: string;
  callers: CoalescedCaller[];
}

export interface IncrementalDoneResult extends IncrementalResult {
  clientRequestId: string | null;
  // Present only when the pass indexed this caller's publish alongside at
  // least one other.
  sharedPass?: SharedIndexPass;
}

export interface FromScratchArgs extends WorkerArgs {
  // True when the caller cleared `boxel_index.last_modified` for the
  // realm before publishing. The worker doesn't need to act on this
  // (the clear already happened in the DB) — it's surfaced in args
  // so the coalesce decision can refuse to attach a clearing publish
  // to an already-running same-realm from-scratch whose
  // `Batch.getModifiedTimes` snapshot pre-dates the clear, which would
  // otherwise let the running job report success without re-rendering
  // the swapped files. Always present (non-optional) so the args
  // object satisfies WorkerArgs's JSON-shape index signature.
  clearLastModified: boolean;
}

export interface FromScratchResult {
  invalidations: string[];
  ignoreData: Record<string, string>;
  stats: Stats;
  // See IncrementalResult.generation.
  generation?: number;
  // See IncrementalResult.baseGeneration.
  baseGeneration?: number;
  // See IncrementalResult.phaseTimings.
  phaseTimings?: IndexPhaseTimings;
  // See IncrementalResult.queueClaim.
  queueClaim?: QueueClaim;
}

export function isObjectLike(value: unknown): value is JSONTypes.Object {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function maxPriorityAndTimeout(
  existing: QueueCoalesceCandidate,
  incoming: { priority: number; timeout: number },
) {
  return {
    priority: Math.max(existing.priority, incoming.priority),
    timeout: Math.max(existing.timeout, incoming.timeout),
  };
}

export function mergeIncrementalChanges(
  existing: IncrementalChange[],
  incoming: IncrementalChange[],
): IncrementalChange[] {
  let byUrl = new Map<string, IncrementalChange>();
  for (let change of [...existing, ...incoming]) {
    let previous = byUrl.get(change.url);
    if (!previous) {
      byUrl.set(change.url, change);
      continue;
    }
    if (previous.operation === 'delete') {
      continue;
    }
    if (change.operation === 'delete') {
      byUrl.set(change.url, { ...change, operation: 'delete' });
    }
  }
  return [...byUrl.values()];
}

function getCoalescedCallers(args: unknown): CoalescedCaller[] {
  if (!isObjectLike(args)) {
    return [];
  }
  let callers = args.coalescedCallers;
  if (!Array.isArray(callers)) {
    return [];
  }
  return callers.filter(
    (caller): caller is CoalescedCaller =>
      !!caller &&
      typeof caller === 'object' &&
      typeof (caller as CoalescedCaller).waiterId === 'string' &&
      ((caller as CoalescedCaller).clientRequestId === null ||
        typeof (caller as CoalescedCaller).clientRequestId === 'string'),
  );
}

function mergeCoalescedCallers(
  left: CoalescedCaller[],
  right: CoalescedCaller[],
): CoalescedCaller[] {
  let callers = new Map<string, CoalescedCaller>();
  for (let caller of [...left, ...right]) {
    callers.set(caller.waiterId, caller);
  }
  return [...callers.values()];
}

// `IncrementalArgs.dependents`, read loosely: absent, or anything but a list,
// is none.
export function parseDependents(dependents: unknown): string[] {
  return Array.isArray(dependents)
    ? dependents.filter((url): url is string => typeof url === 'string')
    : [];
}

function parseIncrementalArgsForCoalesce(
  args: unknown,
): IncrementalArgs | undefined {
  if (!isObjectLike(args)) {
    return undefined;
  }
  let {
    realmURL,
    realmUsername,
    ignoreData,
    changes,
    dependents,
    coalescedCallers,
    deferPrerenderHtml,
    carriedPrerenderHtmlChanges,
    readsOwnWrite,
    announcesOwnWrite,
    receivedHandOff,
    realmEvents,
    runIndexing,
  } = args;
  if (
    typeof realmURL !== 'string' ||
    typeof realmUsername !== 'string' ||
    !isObjectLike(ignoreData) ||
    !Array.isArray(changes)
  ) {
    return undefined;
  }
  return {
    realmURL,
    realmUsername,
    ignoreData: ignoreData as Record<string, string>,
    changes: changes as IncrementalChange[],
    dependents: parseDependents(dependents),
    coalescedCallers: Array.isArray(coalescedCallers)
      ? (coalescedCallers as CoalescedCaller[])
      : [],
    // Read loosely: a job enqueued by a worker predating these fields has
    // neither, and dropping them here would silently un-defer that job.
    deferPrerenderHtml: deferPrerenderHtml === true,
    carriedPrerenderHtmlChanges: Array.isArray(carriedPrerenderHtmlChanges)
      ? (carriedPrerenderHtmlChanges as IncrementalChange[])
      : [],
    readsOwnWrite: readsOwnWrite === true,
    announcesOwnWrite: announcesOwnWrite === true,
    receivedHandOff: receivedHandOff === true,
    realmEvents: realmEvents !== false,
    runIndexing: parseRunIndexing(runIndexing),
  };
}

export function incrementalChangesCover(
  existing: IncrementalChange[],
  incoming: IncrementalChange[],
): boolean {
  let existingByUrl = new Map<string, IncrementalChange>();
  for (let change of existing) {
    existingByUrl.set(change.url, change);
  }
  for (let change of incoming) {
    let match = existingByUrl.get(change.url);
    if (!match || match.operation !== change.operation) {
      return false;
    }
  }
  return true;
}

function chooseIncrementalCoalesceDecision(
  context: QueueCoalesceContext,
): QueueCoalesceDecision {
  let { incoming, candidates, inFlightCandidates } = context;
  // A pending job indexing an automation run's commit indexes nothing else,
  // and a run's publish joins nothing (see `RunIndexing`), so the candidate
  // is the first pending job neither of them rules out. With none, the
  // publish is inserted and runs after the lane's pending jobs.
  let sameTypeCandidate = candidates.find(
    (candidate) =>
      candidate.jobType === incoming.jobType &&
      sameRunIndexing(candidate.args, incoming.args),
  );
  if (sameTypeCandidate) {
    let existingArgs = parseIncrementalArgsForCoalesce(sameTypeCandidate.args);
    let incomingArgs = parseIncrementalArgsForCoalesce(incoming.args);
    if (!existingArgs || !incomingArgs) {
      return {
        type: 'join',
        jobId: sameTypeCandidate.id,
        update: {
          ...maxPriorityAndTimeout(sameTypeCandidate, incoming),
          initiatedBy: mergeInitiators(sameTypeCandidate, incoming),
        },
      };
    }

    return {
      type: 'join',
      jobId: sameTypeCandidate.id,
      update: {
        ...maxPriorityAndTimeout(sameTypeCandidate, incoming),
        // The merged pass carries both callers' work, so the row has to name
        // both: a writer whose pass was absorbed into someone else's job
        // would otherwise be invisible to its own gate and would not wait for
        // indexing of bytes it wrote. A publish naming nobody adds nobody,
        // which leaves an all-untagged job still reading as the realm owner.
        initiatedBy: mergeInitiators(sameTypeCandidate, incoming),
        args: {
          ...existingArgs,
          changes: mergeIncrementalChanges(
            existingArgs.changes,
            incomingArgs.changes,
          ),
          dependents: [
            ...new Set([
              ...existingArgs.dependents,
              ...incomingArgs.dependents,
            ]),
          ],
          coalescedCallers: mergeCoalescedCallers(
            existingArgs.coalescedCallers,
            incomingArgs.coalescedCallers,
          ),
          // AND, not OR: a caller that did not ask to defer is waiting for
          // this pass to enqueue the render. Deferring on its behalf would
          // hand the set to a write that has no later pass to fold it into.
          // The merged job therefore only defers when every caller wants it
          // to, and the un-deferred case loses nothing — the job it spawns
          // renders the union below.
          deferPrerenderHtml:
            existingArgs.deferPrerenderHtml && incomingArgs.deferPrerenderHtml,
          carriedPrerenderHtmlChanges: mergePrerenderHtmlChanges(
            existingArgs.carriedPrerenderHtmlChanges,
            incomingArgs.carriedPrerenderHtmlChanges,
          ),
          // OR, because the field says whether anyone waiting on this job
          // will read the index for its changes, and one such caller is
          // enough to make that true of the merged job.
          readsOwnWrite:
            existingArgs.readsOwnWrite || incomingArgs.readsOwnWrite,
          // OR, for the same reason: one caller that changed the files is
          // enough to keep the merged job from being settled by a pass that
          // read them first.
          announcesOwnWrite:
            existingArgs.announcesOwnWrite || incomingArgs.announcesOwnWrite,
          // Kept once set, and set by the handoff that merges a running pass
          // into this one.
          receivedHandOff:
            context.handOff === true ||
            existingArgs.receivedHandOff ||
            incomingArgs.receivedHandOff,
          // OR, because one write that announces is enough for the pass to
          // announce what it does.
          realmEvents: existingArgs.realmEvents || incomingArgs.realmEvents,
        },
      },
    };
  }

  // No still-pending candidate to merge into. Closes the race where the
  // PATCH-path enqueue gets claimed by a worker before the file-watcher
  // echo (or any second wave of callers) can attach via pre-claim
  // coalesce. We piggyback on the running job, but only when its args
  // already cover every (url, operation) we need — operation mismatch
  // (update vs delete) means different work, so we must enqueue a new
  // job in that case.
  //
  // Covering the URL is not enough for a caller that will read the index for
  // its own write. A claimed pass reads each file it visits once, and it was
  // claimed before this publish existed — so it may have already read the
  // bytes this publish supersedes, and attaching would settle the caller
  // against a version of its card that predates the write it just made. The
  // file-watcher echo this branch was built for has no such stake: it
  // announces bytes some other write already put on disk and reads nothing
  // afterwards. A publish that does have the stake inserts instead, and the
  // next one behind it merges into that pending job rather than into the
  // running one — which is what keeps a burst of saves to one card at the two
  // passes read-your-writes actually costs, rather than one per save.
  //
  // A publish that changed the files itself is in the same position whether
  // or not its caller reads the index afterwards: settling it with the
  // running pass would leave the index built from bytes that pass read before
  // the change, with no pass behind it to correct that. So it inserts too,
  // and the running pass stops and hands its work to the inserted one rather
  // than finishing against code the change has replaced.
  let incomingArgs = parseIncrementalArgsForCoalesce(incoming.args);
  if (
    incomingArgs &&
    !incomingArgs.readsOwnWrite &&
    !incomingArgs.announcesOwnWrite
  ) {
    for (let candidate of inFlightCandidates) {
      if (candidate.jobType !== incoming.jobType) {
        continue;
      }
      let existingArgs = parseIncrementalArgsForCoalesce(candidate.args);
      if (!existingArgs) {
        continue;
      }
      if (
        incrementalChangesCover(existingArgs.changes, incomingArgs.changes) &&
        // A running job's args can no longer change, so a publish that
        // announces cannot ride on one whose render job won't.
        (existingArgs.realmEvents || !incomingArgs.realmEvents) &&
        sameRunIndexing(candidate.args, incoming.args)
      ) {
        return { type: 'join', jobId: candidate.id };
      }
    }
  }

  return { type: 'insert' };
}

// The callers a merged job carries, deduped. Order is not meaningful — the
// gate asks about membership — so the existing set keeps its order and new
// names go on the end, which keeps a row stable when the same caller
// publishes twice.
//
// Reachable only from a join onto a PENDING candidate. A join onto one already
// claimed carries no update at all, because the worker holds its args in
// memory and would never see the write — so a publish that attaches there
// leaves the row naming whoever enqueued it and not itself. Nothing gates on
// the column yet; a gate that does has to decide whether a publish naming a
// writer may take that branch, since this is the one join where the row cannot
// be made to describe every writer waiting on the pass.
function mergeInitiators(
  existing: QueueCoalesceCandidate,
  incoming: { initiatedBy?: string[] },
): string[] {
  return [
    ...new Set([
      ...(existing.initiatedBy ?? []),
      ...(incoming.initiatedBy ?? []),
    ]),
  ];
}

function chooseFromScratchCoalesceDecision(
  context: QueueCoalesceContext,
): QueueCoalesceDecision {
  let { incoming, candidates, inFlightCandidates } = context;
  let sameTypeCandidate = candidates.find(
    (candidate) => candidate.jobType === incoming.jobType,
  );
  if (sameTypeCandidate) {
    return {
      type: 'join',
      jobId: sameTypeCandidate.id,
      update: {
        ...maxPriorityAndTimeout(sameTypeCandidate, incoming),
        // The merged pass carries both callers' work, so the row has to name
        // both: a writer whose pass was absorbed into someone else's job
        // would otherwise be invisible to its own gate and would not wait for
        // indexing of bytes it wrote. A publish naming nobody adds nobody,
        // which leaves an all-untagged job still reading as the realm owner.
        initiatedBy: mergeInitiators(sameTypeCandidate, incoming),
        args: withFromScratchRealmEvents(
          {
            ...(isObjectLike(sameTypeCandidate.args)
              ? sameTypeCandidate.args
              : {}),
            ...(isObjectLike(incoming.args) ? incoming.args : {}),
            coalescedCallers: mergeCoalescedCallers(
              getCoalescedCallers(sameTypeCandidate.args),
              getCoalescedCallers(incoming.args),
            ),
          },
          fromScratchAnnounces(sameTypeCandidate.args) ||
            fromScratchAnnounces(incoming.args),
        ),
      },
    };
  }

  // No still-pending candidate. Attach to an in-flight same-realm
  // from-scratch instead — same concurrency group + same jobType is
  // sufficient because a from-scratch reindex subsumes any other
  // from-scratch for that realm by definition. Without this fallback,
  // a worker claiming the first enqueue between two pre-claim publishes
  // forces the second to insert a fresh row at its own priority, even
  // though the in-flight job will produce exactly the result the second
  // caller wanted.
  //
  // Exception: a publish carrying `clearLastModified: true` has already
  // nulled `boxel_index.last_modified` for the realm so the next
  // from-scratch pass re-renders every row even where mtimes didn't
  // change. An already-running from-scratch read its mtimes snapshot
  // before that clear, so attaching this publish to it would let the
  // caller observe a successful job that did NOT actually re-render
  // the swapped files. Force a fresh row instead. The same holds for every
  // pass a realm publish enqueues (`awaitedByPublish`), with or without the
  // clear: the publish has just swapped in new files, and an already-running
  // pass may have read the file mtimes before that swap. And the same holds
  // for a pass whose caller asks for a fresh one (`freshPass`): the caller
  // changed something a pass reads only when it starts, such as one row's
  // modified time or whether the realm has a host URL.
  //
  // A pass that announces never rides on a running one that doesn't: a
  // running job's args can no longer change, so its subscribers would never
  // hear of a pass someone asked to announce.
  if (
    !incomingClearsLastModified(incoming.args) &&
    !argsAwaitedByPublish(incoming.args) &&
    !argsAskForFreshPass(incoming.args)
  ) {
    for (let candidate of inFlightCandidates) {
      if (
        candidate.jobType === incoming.jobType &&
        (fromScratchAnnounces(candidate.args) ||
          !fromScratchAnnounces(incoming.args))
      ) {
        return { type: 'join', jobId: candidate.id };
      }
    }
  }

  return { type: 'insert' };
}

// Whether a from-scratch pass announces anything to the realm's subscribers,
// read from the `realmEvents` key of its args. The key is false for a pass the
// system starts on its own: a deploy of a realm's content, the post-deploy
// reindex of every realm, an operator's reindex. Indexing that a user's own
// session did not ask for must not reset that session's loader mid-use, so
// such a pass announces nothing: its render job sends no `prerender_html`
// event and its follow-up passes send no `incremental` event. Open tabs pick
// the result up on their next load. Peer replicas are still told through
// NOTIFY. The key is carried only when false, so an absent key announces, and
// it is OR-merged on coalesce like `IncrementalArgs.realmEvents`.
export function fromScratchAnnounces(args: unknown): boolean {
  return !(isObjectLike(args) && args.realmEvents === false);
}

function withFromScratchRealmEvents(
  args: JSONTypes.Object,
  announces: boolean,
): JSONTypes.Object {
  let { realmEvents: _realmEvents, ...rest } = args;
  return announces ? rest : { ...rest, realmEvents: false };
}

function incomingClearsLastModified(args: unknown): boolean {
  return isObjectLike(args) && args.clearLastModified === true;
}

// A publish sets this on its from-scratch args so the prerender-html job the
// pass spawns runs co-equal with indexing (the publish blocks on that HTML)
// rather than one tier below. Absent on every other index path. Read loosely
// so a job enqueued before this field existed reads as false.
function argsAwaitedByPublish(args: unknown): boolean {
  return isObjectLike(args) && args.awaitedByPublish === true;
}

// Set by a caller that changed what a pass reads when it starts, so a pass
// already running can't serve it. Absent on every other index path.
function argsAskForFreshPass(args: unknown): boolean {
  return isObjectLike(args) && args.freshPass === true;
}

// The index pass a spawned prerender_html job waits on: this one. A pass run
// without a real queue job (`jobId` absent or not positive) has no job whose
// liveness bounds the wait, so the job waits on nothing and renders against
// the committed index.
function spawningIndexPassFor(
  jobInfo: JobInfo | undefined,
  passId: string,
): SpawningIndexPass | null {
  return jobInfo && jobInfo.jobId > 0
    ? { jobId: jobInfo.jobId, passId, reservationId: jobInfo.reservationId }
    : null;
}

// Enqueue the shadow check of the URLs a pass indexed, once its commit has
// published them. Enqueued only after the commit, so a shadow worker never
// claims a job whose pass is still running and holds the lane waiting on it.
// The pass's indexed URLs only: render-only dependents, whose index rows the
// pass leaves alone, are not checked, and a deleted URL has no live row to
// check. Fire-and-forget: the enqueue never throws, the pass never waits on
// it, and with the shadow off it does nothing (see jobs/shadow-index.ts).
function spawnShadowIndex(
  queuePublisher: TaskArgs['queuePublisher'],
  log: TaskArgs['log'],
  {
    realmURL,
    jobInfo,
    run,
    invalidations,
  }: {
    realmURL: string;
    jobInfo: JobInfo | undefined;
    run: IndexRunner;
    invalidations: string[];
  },
): void {
  let { passId } = run;
  if (run.committedAt === undefined || passId === undefined) {
    return;
  }
  void enqueueShadowIndexJob(queuePublisher, {
    realmURL,
    urls: invalidations,
    spawningIndexPass: spawningIndexPassFor(jobInfo, passId),
    jobInfo,
    log,
  });
}

// The args of the follow-up job a pass's commit enqueues when peer commits
// keep leaving its rows stale (see `CommitValidation.followUpJobArgs`). No
// publisher waits on it, so it carries no callers, and it announces its own
// pass when it lands (see `incrementalIndex`) — unless the writes behind the
// pass it follows asked for no realm events, which it inherits.
function followUpIncrementalArgs(
  realmURL: string,
  realmUsername: string,
  realmEvents: boolean,
): (
  changes: IncrementalChange[],
  ignoreData: Record<string, string>,
) => IncrementalArgs {
  return (changes, ignoreData) => ({
    realmURL,
    realmUsername,
    changes,
    dependents: [],
    ignoreData,
    coalescedCallers: [],
    deferPrerenderHtml: false,
    carriedPrerenderHtmlChanges: [],
    readsOwnWrite: false,
    announcesOwnWrite: false,
    receivedHandOff: false,
    realmEvents,
    runIndexing: null,
  });
}

registerQueueJobDefinition({
  jobType: 'incremental-index',
  coalesce: chooseIncrementalCoalesceDecision,
});
registerQueueJobDefinition({
  jobType: 'from-scratch-index',
  coalesce: chooseFromScratchCoalesceDecision,
});

const runFromScratchIndex: Task<FromScratchArgs, FromScratchResult> = ({
  log,
  reportStatus,
  reportProgress,
  dbAdapter,
  matrixServerName,
  indexWriter,
  getReader,
  getAuthedFetch,
  prerenderer,
  createIndexVisitProducer,
  definitionLookup,
  virtualNetwork,
  queuePublisher,
  createPrerenderAuth,
  skipPrerenderHtmlRealms,
  reportRealmEvent,
}) =>
  async function (args) {
    let startedAt = Date.now();
    let { jobInfo, realmUsername, realmURL } = args;
    log.debug(
      `${jobIdentity(args.jobInfo)} starting from-scratch indexing for job: ${JSON.stringify(args)}`,
    );
    reportStatus(jobInfo, 'start');
    let userId = userIdFromUsername(realmUsername, matrixServerName);
    let permissions = await fetchUserPermissions(dbAdapter, {
      userId,
      includePublicRealms: true,
    });
    let prerenderPermissions = ensureRealmOwnerPermissions(
      permissions,
      realmURL,
    );
    let renderSessions = renewedRenderSessions(
      () =>
        createPrerenderAuth(userId, prerenderPermissions, {
          realmAuthority: true,
        }),
      prerenderer,
      () =>
        log.warn(
          `${jobIdentity(jobInfo)} render sessions for ${realmURL} were refused as expired or revoked; minting new ones for the next visit`,
        ),
    );

    let _fetch = await getAuthedFetch(args);
    let reader = getReader(_fetch, realmURL);
    let currentRun = new IndexRunner({
      realmURL: new URL(realmURL),
      reader,
      indexWriter,
      definitionLookup,
      virtualNetwork,
      jobInfo,
      jobPriority: jobInfo?.priority,
      reportStatus,
      onProgress: reportProgress,
      // Fire-and-forget: the index pass must not block on — or fail with —
      // the prerender enqueue. Fires as soon as the invalidation set is
      // known, so HTML rendering can start concurrently with the pass.
      onInvalidationsReady: ({
        changes,
        loaderEpoch,
        passId,
        provisionalGeneration,
      }) => {
        if (skipsPrerenderHtml(realmURL, skipPrerenderHtmlRealms)) {
          // Configured off for this realm. Says so out loud: a realm whose
          // HTML never renders reads, from every other vantage point, exactly
          // like one whose render is merely slow.
          log.info(
            `${jobIdentity(jobInfo)} not spawning prerender_html for ${realmURL}: ` +
              `the realm is listed in --skipPrerenderHtmlRealm`,
          );
          return;
        }
        enqueuePrerenderHtmlJob(queuePublisher, {
          realmURL,
          realmUsername,
          changes: changes.map(({ url, operation }) => ({ url, operation })),
          spawningIndexPasses: [spawningIndexPassFor(jobInfo, passId)].filter(
            (pass) => pass !== null,
          ),
          generation: provisionalGeneration,
          loaderEpoch,
          spawningJobId: jobInfo?.jobId ?? null,
          spawningPriority: prerenderSpawnedPriority({
            realmURL,
            indexPriority: jobInfo?.priority ?? systemInitiatedPriority,
            awaitedByPublish: argsAwaitedByPublish(args),
          }),
          timeoutSec: FROM_SCRATCH_JOB_TIMEOUT_SEC,
          // A publish awaits this HTML, so its render is on the publish's
          // critical path and runs co-equal with indexing (see
          // prerenderHtmlPriority). Only the publish flow sets this.
          awaitedByPublish: argsAwaitedByPublish(args),
          // From-scratch: the prerender job runs the realm-wide module
          // pre-warm sweep before its format renders.
          preWarm: true,
          announce: fromScratchAnnounces(args),
          // The pass is its family's exclusive work, so the render is too.
          lane: prerenderHtmlLaneFollowing(realmURL, jobInfo),
          // The render job counts toward the sweep's work in flight through
          // `spawningIndexPasses`; the id lets it advance the sweep as it ends.
          fullReindexSweepId: fullReindexSweepIdOf(args),
        }).catch((e) => {
          log.warn(
            `${jobIdentity(jobInfo)} failed to enqueue prerender_html job for ${realmURL}: ${(e as Error)?.message}`,
          );
        });
      },
      followUpJobArgs: followUpIncrementalArgs(
        realmURL,
        realmUsername,
        fromScratchAnnounces(args),
      ),
      auth: renderSessions.auth,
      fetch: _fetch,
      prerenderer: renderSessions.prerenderer,
      createIndexVisitProducer,
      realmOwnerUserId: userId,
    });
    let fromScratch = await IndexRunner.fromScratch(currentRun);
    let { stats, ignoreData, invalidations, generation, baseGeneration } =
      fromScratch;
    spawnShadowIndex(queuePublisher, log, {
      realmURL,
      jobInfo,
      run: currentRun,
      invalidations,
    });
    let phaseTimings = withEnqueueToCommit(fromScratch.phaseTimings, {
      jobInfo,
      startedAt,
      committedAt: currentRun.committedAt,
    });
    await notePubliclyReadablePrerenderAccessChanges({
      dbAdapter,
      virtualNetwork,
      invalidations,
      log,
    });

    log.debug(
      `${jobIdentity(jobInfo)} completed from-scratch indexing for realm ${
        args.realmURL
      }:\n${JSON.stringify(stats, null, 2)}`,
    );
    // CS-11182: emit the cross-replica `<realmURL>:*` wildcard so every
    // mounted Realm drops its in-memory `#sourceCache` / `#transpiledModuleCache`
    // (and the L2 `module_transpile_cache` rows for this realm, when its
    // module validator doesn't name the transpiler packages). This is the single chokepoint that every from-scratch
    // reindex flows through — startReindex's post-completion `.then`
    // (the original fix) only covered POST /_full-reindex and
    // POST /_reindex; the Grafana `/_grafana-reindex`,
    // `/_grafana-full-reindex`, `/_post-deployment`, publish-realm
    // `Realm.fullIndex`, and direct `enqueueReindexRealmJob` paths all
    // bypassed it, leaving stale L1+L2 even after a successful reindex.
    // Doing it here covers them all uniformly. Best-effort: failures
    // fall back to a bounded staleness window because the next
    // reader's transpile path re-tombstones the L2 row.
    await notifyAllFileChanges(dbAdapter, args.realmURL);
    // Same chokepoint, index-derived caches: emit realm_index_updated so
    // every mounted Realm drops `#inFlightSearch`, `#cachedRealmInfo`, and
    // `#cachedHostRoutingMap`. The from-scratch swap may have changed
    // realm.json (RealmInfo, hostRoutingRules) or the index contents these
    // caches derive from. The byte-cache wildcard above does not cover them,
    // and the from-scratch reindex paths (`/_reindex`, `/_full-reindex`, the
    // Grafana variants, direct `enqueueReindexRealmJob`) don't otherwise run
    // `clearRealmIndexCachesAndBroadcast()`. Best-effort, same as above.
    await notifyRealmIndexUpdated(dbAdapter, args.realmURL);
    // The pass rebuilt the whole realm, so every automation in it follows
    // its card.
    let synced = await syncAutomationsAfterPass(log, jobInfo, {
      dbAdapter,
      definitionLookup,
      virtualNetwork,
      realmURL,
      readFile: realmFileReader(_fetch),
      reportRunChange: taskRunChangeReporter({
        dbAdapter,
        virtualNetwork,
        reportRealmEvent,
        log,
      }),
      reportAutomationChange: taskAutomationChangeReporter({
        virtualNetwork,
        reportRealmEvent,
        log,
      }),
    });
    // The realm checks the automations' key approvals in full, which the
    // hook can't, as the worker reads no operation definitions. It hears of
    // the pass from here whoever started it, a reindex no realm awaits
    // included. It isn't asked when the hook left nothing to check (every
    // automation paused or just removed), since asking mounts the realm. A
    // failed sync still asks, as the hook can't say what state its row is in.
    let followable = [...synced.values()].some(
      (outcome) =>
        outcome.kind === 'failed' ||
        (outcome.kind !== 'removed' && outcome.automation.state !== 'paused'),
    );
    if (followable) {
      await followAutomationKeyApprovalsInRealm(log, jobInfo, _fetch, realmURL);
    }
    reportStatus(args.jobInfo, 'finish');
    let queueClaim = queueClaimOf(jobInfo);
    return {
      invalidations,
      ignoreData: { ...ignoreData },
      stats,
      ...(generation !== undefined ? { generation } : {}),
      ...(baseGeneration !== undefined ? { baseGeneration } : {}),
      ...(phaseTimings !== undefined ? { phaseTimings } : {}),
      ...(queueClaim ? { queueClaim } : {}),
    };
  };

// A sweep's pass enqueues the sweep's next step as it ends.
const fromScratchIndex = advancesFullReindexSweep(runFromScratchIndex);

const incrementalIndex: Task<
  IncrementalArgs,
  IncrementalResult | HandedOffResult
> = ({
  log,
  reportStatus,
  reportProgress,
  dbAdapter,
  matrixServerName,
  indexWriter,
  getReader,
  getAuthedFetch,
  prerenderer,
  createIndexVisitProducer,
  definitionLookup,
  virtualNetwork,
  queuePublisher,
  createPrerenderAuth,
  reportRealmEvent,
  meteredCharges,
}) =>
  async function (args) {
    let startedAt = Date.now();
    let { jobInfo, realmUsername, changes, realmURL } = args;
    let runIndexing = parseRunIndexing(args.runIndexing);
    // A pass indexing a run's commit measures the tab time of every render it
    // makes, for the charge (see `RunIndexing`).
    let meter = runIndexing ? meteredPrerenderer(prerenderer) : undefined;

    log.debug(
      `${jobIdentity(jobInfo)} starting incremental indexing for job: ${JSON.stringify(args)}`,
    );
    reportStatus(jobInfo, 'start');
    let userId = userIdFromUsername(realmUsername, matrixServerName);
    let permissions = await fetchUserPermissions(dbAdapter, {
      userId,
      includePublicRealms: true,
    });
    let prerenderPermissions = ensureRealmOwnerPermissions(
      permissions,
      realmURL,
    );
    let renderSessions = renewedRenderSessions(
      () =>
        createPrerenderAuth(userId, prerenderPermissions, {
          realmAuthority: true,
        }),
      meter?.prerenderer ?? prerenderer,
      () =>
        log.warn(
          `${jobIdentity(jobInfo)} render sessions for ${realmURL} were refused as expired or revoked; minting new ones for the next visit`,
        ),
    );

    let deferPrerenderHtml = args.deferPrerenderHtml === true;
    let carriedPrerenderHtmlChanges = Array.isArray(
      args.carriedPrerenderHtmlChanges,
    )
      ? args.carriedPrerenderHtmlChanges
      : [];
    let deferredPrerenderHtml: DeferredPrerenderHtml | undefined;
    // A pass indexing a run's commit holds its render set until the pass is
    // done, as a deferring pass does, and enqueues the render then: the job
    // that renders it charges the run, so it has to carry what this pass
    // measured, which is known only once the pass ends.
    let holdsPrerenderHtml = deferPrerenderHtml || runIndexing !== null;
    let enqueueRender = (
      set: Pick<
        DeferredPrerenderHtml,
        'changes' | 'loaderEpoch' | 'spawningIndexPass' | 'generation'
      >,
      renderRunIndexing: RunIndexing | null,
    ) =>
      enqueuePrerenderHtmlJob(queuePublisher, {
        realmURL,
        realmUsername,
        changes: set.changes,
        spawningIndexPasses: set.spawningIndexPass
          ? [set.spawningIndexPass]
          : [],
        generation: set.generation,
        loaderEpoch: set.loaderEpoch,
        spawningJobId: jobInfo?.jobId ?? null,
        spawningPriority: prerenderSpawnedPriority({
          realmURL,
          indexPriority: jobInfo?.priority ?? systemInitiatedPriority,
        }),
        timeoutSec: INCREMENTAL_INDEX_JOB_TIMEOUT_SEC,
        // Incremental: no realm-wide sweep — its cost is O(realm module
        // count), deliberately not paid on incrementals.
        preWarm: false,
        announce: args.realmEvents !== false,
        // The writer's own render lane, the one the bulk-write render hold
        // names, so another writer's render work neither waits behind this
        // one nor merges into it.
        lane: prerenderHtmlLaneFollowing(realmURL, jobInfo),
        runIndexing: renderRunIndexing,
      });

    let _fetch = await getAuthedFetch(args);
    let reader = getReader(_fetch, realmURL);
    // A pass indexing an automation run's commit is charged for its own work
    // (see `RunIndexing`), so it runs to its end rather than handing that work
    // to another pass.
    // A pass that received another pass's work runs to its commit too (see
    // `IncrementalArgs.receivedHandOff`).
    let handoff =
      runIndexing || args.receivedHandOff
        ? undefined
        : PassHandoff.for({ dbAdapter, queuePublisher, jobInfo, log });
    let dependentsLane = fanOutLaneOf(jobInfo);
    let currentRun = new IndexRunner({
      realmURL: new URL(realmURL),
      reader,
      indexWriter,
      definitionLookup,
      virtualNetwork,
      jobInfo,
      jobPriority: jobInfo?.priority,
      reportStatus,
      onProgress: reportProgress,
      ...(handoff ? { handoff } : {}),
      // A pass in the writer's own lane leaves a wide fan-out to the writer's
      // fan-out lane, so the writer's next save doesn't queue behind it. A
      // pass indexing a run's commit is charged for its own work, dependents
      // included, so it keeps them.
      ...(dependentsLane && !runIndexing ? { dependentsLane } : {}),
      // See fromScratchIndex — same fire-and-forget early enqueue.
      onInvalidationsReady: ({
        changes: htmlChanges,
        loaderEpoch,
        passId,
        provisionalGeneration,
      }) => {
        let changes = htmlChanges.map(({ url, operation }) => ({
          url,
          operation,
        }));
        if (holdsPrerenderHtml) {
          // For a deferring pass, the caller owns this set now — either it
          // carries it into a later pass of the same write, or it enqueues
          // the job itself. Anything an earlier pass handed us rides along
          // rather than being dropped on the floor by a pass that enqueues
          // nothing. A pass announces more than once when its commit
          // re-visits for a peer, so each announcement adds to what the
          // earlier ones deferred, and the latest loader epoch is the one the
          // set renders under.
          deferredPrerenderHtml = {
            changes: mergePrerenderHtmlChanges(
              deferredPrerenderHtml?.changes ?? carriedPrerenderHtmlChanges,
              changes,
            ),
            loaderEpoch,
            spawningIndexPass: spawningIndexPassFor(jobInfo, passId),
            generation: provisionalGeneration,
            runIndexing: null,
          };
          return;
        }
        enqueueRender(
          {
            changes: mergePrerenderHtmlChanges(
              carriedPrerenderHtmlChanges,
              changes,
            ),
            loaderEpoch,
            spawningIndexPass: spawningIndexPassFor(jobInfo, passId),
            generation: provisionalGeneration,
          },
          null,
        ).catch((e) => {
          log.warn(
            `${jobIdentity(jobInfo)} failed to enqueue prerender_html job for ${realmURL}: ${(e as Error)?.message}`,
          );
        });
      },
      followUpJobArgs: followUpIncrementalArgs(
        realmURL,
        realmUsername,
        args.realmEvents !== false,
      ),
      auth: renderSessions.auth,
      fetch: _fetch,
      prerenderer: renderSessions.prerenderer,
      createIndexVisitProducer,
      ...(meter ? { aroundPeerRevisit: meter.excluding } : {}),
      ignoreData: args.ignoreData,
      realmOwnerUserId: userId,
    });
    let changed = new Set(changes.map(({ url }) => url));
    let pass: IncrementalResult;
    try {
      pass = await IndexRunner.incremental(currentRun, {
        changes: changes.map(({ operation, url }) => ({
          operation,
          url: new URL(url),
        })),
        dependents: parseDependents(args.dependents)
          .filter((url) => !changed.has(url))
          .map((url) => new URL(url)),
      });
    } catch (err) {
      if (!(err instanceof PassHandedOff)) {
        throw err;
      }
      // The queued pass carries this job's changes and callers now, and its
      // result is what they settle with. Nothing of this pass was committed,
      // so there is nothing to announce or sync from it.
      reportStatus(jobInfo, 'finish');
      return handedOffResult(err.toJobId);
    }
    let {
      stats,
      invalidations,
      invalidatedTypes,
      ignoreData,
      generation,
      baseGeneration,
    } = pass;
    spawnShadowIndex(queuePublisher, log, {
      realmURL,
      jobInfo,
      run: currentRun,
      invalidations,
    });
    let phaseTimings = withEnqueueToCommit(pass.phaseTimings, {
      jobInfo,
      startedAt,
      committedAt: currentRun.committedAt,
    });
    await notePubliclyReadablePrerenderAccessChanges({
      dbAdapter,
      virtualNetwork,
      invalidations,
      log,
    });

    log.debug(
      `${jobIdentity(jobInfo)} completed incremental indexing for ${changes
        .map(({ url, operation }) => `${operation}:${url}`)
        .join(',')}:\n${JSON.stringify({ ...stats, invalidations }, null, 2)}`,
    );
    let coalescedCallers = getCoalescedCallers(args);
    if (coalescedCallers.length === 0) {
      // No publisher waits on this job — it is the follow-up a commit
      // enqueued when peer commits kept leaving its rows stale — so nothing
      // else will announce the pass. Hosts hear which cards moved, and every
      // replica drops the index-derived caches a publisher's realm would have
      // dropped after its own pass. The event names no types, so every live
      // query re-runs rather than trusting a set nothing bounded.
      // The replicas drop their caches whatever the writes asked; only the
      // announcement to hosts is withheld from a pass following writes that
      // asked for no realm events.
      if (args.realmEvents !== false) {
        let { event, warning } = incrementalCompletionThatFits({
          eventName: 'index',
          indexType: 'incremental',
          invalidations: invalidations.map((href) =>
            href.replace(/\.json$/, ''),
          ),
          ...(generation !== undefined ? { generation } : {}),
          realmURL,
        });
        if (warning) {
          log.warn(
            `${jobIdentity(jobInfo)} index event for ${realmURL} ${warning}`,
          );
        }
        reportRealmEvent?.(event);
      }
      await notifyRealmIndexUpdated(dbAdapter, realmURL);
    }
    // A deleted card's row is gone from the index, so the pass's changes are
    // named alongside what it visited.
    let synced = await syncAutomationsAfterPass(log, jobInfo, {
      dbAdapter,
      definitionLookup,
      virtualNetwork,
      realmURL,
      touched: [...invalidations, ...changes.map(({ url }) => url)],
      readFile: realmFileReader(_fetch),
      reportRunChange: taskRunChangeReporter({
        dbAdapter,
        virtualNetwork,
        reportRealmEvent,
        log,
      }),
      reportAutomationChange: taskAutomationChangeReporter({
        virtualNetwork,
        reportRealmEvent,
        log,
      }),
    });
    // The hook can't check the automations' key approvals in full, as the
    // worker reads no operation definitions, so the pass asks the realm to,
    // whoever started it: a pass no realm awaits (the prerender reconcile's
    // retry, a commit's follow-up) has nobody else to check it, and a realm
    // awaiting the pass may have stopped before it landed. The realm answers
    // at once and checks beside the pass. A paused automation, or one the
    // pass removed, has nothing to check.
    let touchedAutomations = [...synced]
      .filter(
        ([, outcome]) =>
          outcome.kind === 'failed' ||
          (outcome.kind !== 'removed' && outcome.automation.state !== 'paused'),
      )
      .map(([automationId]) => automationId);
    if (touchedAutomations.length > 0) {
      await followAutomationKeyApprovalsInRealm(
        log,
        jobInfo,
        _fetch,
        realmURL,
        {
          automationIds: touchedAutomations,
          reportChanges: args.realmEvents !== false,
        },
      );
    }
    let chargedRunIndexing: RunIndexing | undefined;
    if (runIndexing) {
      // The run's indexing so far, with this pass's: the worker process was
      // this job's from the start of the task, and the tabs for the renders
      // it made through the meter.
      // Commit validation that another writer's commit caused is left out
      // (see `RunIndexing`).
      let measured = addRunIndexingUsage(runIndexing, {
        workerProcessSeconds: Math.max(
          0,
          (Date.now() - startedAt - (phaseTimings?.validationMs ?? 0)) / 1000,
        ),
        prerenderTabSeconds: meter!.tabSeconds(),
      });
      if (deferPrerenderHtml) {
        // The write's later pass takes this on with the render set. A pass
        // that announced no render set still hands the run's indexing over,
        // with nothing to render.
        deferredPrerenderHtml = deferredPrerenderHtml
          ? { ...deferredPrerenderHtml, runIndexing: measured }
          : {
              changes: [],
              loaderEpoch: '',
              spawningIndexPass: null,
              generation: generation ?? 0,
              runIndexing: measured,
            };
      } else {
        let set = deferredPrerenderHtml;
        // Held for this pass's own render, not the caller's to carry.
        deferredPrerenderHtml = undefined;
        let enqueued = false;
        if (set && set.changes.length > 0) {
          try {
            await withRunIndexingRetries(() => enqueueRender(set, measured));
            enqueued = true;
          } catch (e) {
            log.warn(
              `${jobIdentity(jobInfo)} failed to enqueue prerender_html job for ${realmURL}: ${(e as Error)?.message}`,
            );
          }
        }
        if (!enqueued) {
          // Nothing left to render, or the render could not be queued, so
          // this pass is the last job the run's commit causes. A render that
          // was never queued never ran for the run, so the run is charged for
          // the indexing that did.
          chargedRunIndexing = measured;
          await chargeRunIndexing({
            dbAdapter,
            meteredCharges,
            runIndexing: measured,
            indexJob: jobInfo?.jobId,
            log,
          });
        }
      }
    }
    reportStatus(jobInfo, 'finish');
    let queueClaim = queueClaimOf(jobInfo);
    return {
      ignoreData: { ...ignoreData },
      invalidations,
      ...(invalidatedTypes !== undefined ? { invalidatedTypes } : {}),
      stats,
      ...(generation !== undefined ? { generation } : {}),
      ...(baseGeneration !== undefined ? { baseGeneration } : {}),
      ...(phaseTimings !== undefined ? { phaseTimings } : {}),
      ...(queueClaim ? { queueClaim } : {}),
      ...(deferredPrerenderHtml !== undefined ? { deferredPrerenderHtml } : {}),
      coalescedCallers,
      ...(chargedRunIndexing ? { chargedRunIndexing } : {}),
    };
  };

// Adds `enqueueToCommitMs` to a committed pass's phase timings: the job's
// queue wait, measured on the database's clock at claim, plus the task's own
// run from its start to the commit, measured on the worker's. Each part is
// read on one clock, so no difference crosses the two. Left as is when the
// job wasn't claimed from a queue or the pass didn't commit.
function withEnqueueToCommit(
  phaseTimings: IndexPhaseTimings | undefined,
  {
    jobInfo,
    startedAt,
    committedAt,
  }: {
    jobInfo: JobInfo | undefined;
    startedAt: number;
    committedAt: number | undefined;
  },
): IndexPhaseTimings | undefined {
  let queueWaitMs = queueClaimOf(jobInfo)?.queueWaitMs;
  if (queueWaitMs == null || committedAt === undefined) {
    return phaseTimings;
  }
  return {
    ...(phaseTimings ?? {}),
    enqueueToCommitMs: queueWaitMs + Math.max(0, committedAt - startedAt),
  };
}

// Reads a realm file's source as text with the pass's authorized fetch, for
// the automation hook to compare an automation's script with its key
// approvals; undefined when it can't be read.
function realmFileReader(
  _fetch: typeof globalThis.fetch,
): (url: string) => Promise<string | undefined> {
  return async (url) => {
    try {
      let response = await _fetch(url, {
        headers: { Accept: SupportedMimeType.CardSource },
      });
      return response.ok ? await response.text() : undefined;
    } catch {
      return undefined;
    }
  };
}

// The automation card's index hook, run once the pass has committed. The index
// is already committed, so a failure here is logged, naming the automation
// when one automation's sync failed, and leaves the job a success: the next
// pass over the card syncs its automation again. Returns what it did to each
// automation it synced: nothing when the whole sync failed.
async function syncAutomationsAfterPass(
  log: TaskArgs['log'],
  jobInfo: JobInfo | undefined,
  args: Parameters<typeof syncAutomationsAfterIndex>[0],
): Promise<Map<string, AutomationSyncOutcome>> {
  try {
    let synced = await syncAutomationsAfterIndex(args);
    for (let [automationId, result] of synced) {
      if (result.kind === 'failed') {
        log.warn(
          `${jobIdentity(jobInfo)} failed to sync automation ${automationId} with its card: ${(result.error as Error)?.message}`,
        );
      } else if (result.kind !== 'unchanged') {
        log.debug(
          `${jobIdentity(jobInfo)} automation ${automationId} ${result.kind}${
            result.kind === 'removed' ? ` (${result.reason})` : ''
          } after indexing its card`,
        );
      }
    }
    return synced;
  } catch (e) {
    log.warn(
      `${jobIdentity(jobInfo)} failed to sync automations with their cards in ${args.realmURL}: ${(e as Error)?.message}`,
    );
    return new Map();
  }
}

// How long an index pass waits for the realm to take its request to check
// the automations' key approvals. The realm answers once the check has
// started, so this covers reaching a realm server and its mounting the realm;
// the job holds the realm's index lane while it waits.
const FOLLOW_AUTOMATION_KEY_APPROVALS_TIMEOUT_MS = 10_000;

// Asks the realm to check the key approvals of its automations in full
// (`FOLLOW_AUTOMATION_KEY_APPROVALS_PATH`): every one in it, or only those
// `touched` names, as the realm's own user, through
// the pass's fetch. The request reaches one realm server, which mounts the
// realm if it hasn't. The index is already committed, so a refusal or failure
// is logged and leaves the job a success: an automation then stays as the
// hook left it until the next pass over it, an approval landing, or its next
// run's admission.
async function followAutomationKeyApprovalsInRealm(
  log: TaskArgs['log'],
  jobInfo: JobInfo | undefined,
  _fetch: typeof globalThis.fetch,
  realmURL: string,
  touched?: FollowAutomationKeyApprovalsRequest,
): Promise<void> {
  let url = new URL(
    FOLLOW_AUTOMATION_KEY_APPROVALS_PATH.replace(/^\//, ''),
    realmURL,
  ).href;
  try {
    let response = await _fetch(url, {
      method: 'POST',
      headers: {
        Accept: SupportedMimeType.JSONAPI,
        ...(touched ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(touched ? { body: JSON.stringify(touched) } : {}),
      signal: AbortSignal.timeout(FOLLOW_AUTOMATION_KEY_APPROVALS_TIMEOUT_MS),
    });
    if (!response.ok) {
      log.warn(
        `${jobIdentity(jobInfo)} the realm ${realmURL} refused to check its automations' key approvals: ${response.status} ${await response.text()}`,
      );
    }
  } catch (e) {
    log.warn(
      `${jobIdentity(jobInfo)} couldn't ask the realm ${realmURL} to check its automations' key approvals: ${(e as Error)?.message}`,
    );
  }
}

export function ensureRealmOwnerPermissions(
  permissions: RealmPermissions,
  realmURL: string,
): RealmPermissions {
  let next: RealmPermissions = { ...permissions };
  let existing = new Set(next[realmURL] ?? []);
  existing.add('read');
  existing.add('realm-owner');
  next[realmURL] = [...existing];
  return next;
}

// After an index pass commits: what a visitor who isn't signed in may read in a
// realm with a host URL changes with the realm's `realm.json` and with the
// policy card it names, which can be stored in another realm. So when a pass
// indexed either for some such realm, the content the index now holds for both
// is recorded, and where it differs from what was recorded before, the realm's
// publicly readable prerender epoch is bumped: its publicly readable prerenders
// stop being served, and the reconcile sweep renders them again (see
// `publicly-readable-prerender.ts`). A pass that indexed them with the content
// they already had, as a from-scratch pass does, bumps nothing. The realm's
// public permission row is followed by a database trigger instead.
//
// Best-effort: a failure is logged and the pass's result stands. So the
// every-minute reconcile sweep runs this too, with no `invalidations`, over
// every hosted realm: a change a pass committed but whose check here failed,
// or never ran because the worker stopped, moves the epoch within a minute.
export async function notePubliclyReadablePrerenderAccessChanges({
  dbAdapter,
  virtualNetwork,
  invalidations,
  log,
}: {
  dbAdapter: DBAdapter;
  virtualNetwork: VirtualNetwork;
  invalidations?: string[];
  log: { warn: (message: string) => void; info: (message: string) => void };
}): Promise<void> {
  if (dbAdapter.kind !== 'pg' || invalidations?.length === 0) {
    return;
  }
  try {
    let indexed = invalidations
      ? new Set(
          invalidations.flatMap((url) => [url, url.replace(/\.json$/, '')]),
        )
      : undefined;
    let hosted = (await query(dbAdapter, [
      `SELECT hosted.realm_url, i.pristine_doc, i.source_content_hash
         FROM (
           SELECT DISTINCT r.url AS realm_url
             FROM realm_host_urls h
             JOIN realm_registry r ON r.id = h.realm_id
         ) hosted
         LEFT JOIN boxel_index i
           ON i.realm_url = hosted.realm_url
          AND i.url = hosted.realm_url || 'realm.json'
          AND i.type = 'instance'
          AND i.is_deleted IS NOT TRUE`,
    ])) as {
      realm_url: string;
      pristine_doc: { attributes?: { policy?: unknown } } | null;
      source_content_hash: string | null;
    }[];
    let checked = hosted.flatMap(
      ({ realm_url, pristine_doc, source_content_hash }) => {
        let configURL = new URL('realm.json', realm_url).href;
        let policyCard = realmPolicyCardNamed(
          pristine_doc?.attributes?.policy,
          virtualNetwork,
        );
        if (
          indexed &&
          !indexed.has(configURL) &&
          (policyCard === undefined || !indexed.has(policyCard))
        ) {
          return [];
        }
        return [{ realm_url, source_content_hash, policyCard }];
      },
    );
    let policyCards = [
      ...new Set(
        checked.flatMap(({ policyCard }) =>
          policyCard === undefined ? [] : [`${policyCard}.json`],
        ),
      ),
    ];
    let policyHashes = new Map<string, string | null>();
    if (policyCards.length > 0) {
      let rows = (await query(dbAdapter, [
        `SELECT url, source_content_hash FROM boxel_index WHERE type = 'instance' AND is_deleted IS NOT TRUE AND url IN`,
        ...(addExplicitParens(
          separatedByCommas(
            policyCards.map((url) => [param(url)]),
          ) as Expression,
        ) as Expression),
      ])) as { url: string; source_content_hash: string | null }[];
      for (let row of rows) {
        policyHashes.set(row.url, row.source_content_hash);
      }
    }
    for (let { realm_url, source_content_hash, policyCard } of checked) {
      let fingerprint = JSON.stringify([
        source_content_hash,
        policyCard ?? null,
        policyCard === undefined
          ? null
          : (policyHashes.get(`${policyCard}.json`) ?? null),
      ]);
      if (
        await notePubliclyReadablePrerenderPolicyFingerprint(
          dbAdapter,
          realm_url,
          fingerprint,
        )
      ) {
        log.info(
          `what a visitor who isn't signed in may read in ${realm_url} may have changed, so its publicly readable prerenders are rendered again`,
        );
      }
    }
  } catch (e) {
    log.warn(
      `could not tell whether this pass changed what a visitor who isn't signed in may read in a realm with a host URL: ${(e as Error)?.message}`,
    );
  }
}
