// `readinessCheck`: whether a realm is ready to serve what was last written
// to it, as a procedure (ADR 055 §1.1, §1.3). The work of the health probe's
// `GET _readiness-check`, which serves it through `Realm.serve`, under the
// clearance the realm's Clear granted the call. Its `HEAD` answers with the
// realm's identity alone (`readinessHead`).
//
// Not ready is an answer, not a wait: a poller keeps asking, and a
// single-shot caller sees the failure instead of treating the work it is
// waiting on as complete. The answer names which stage is outstanding, since
// each has a different cause and a different remedy, and the adapter puts it
// where an operator can read it (the HTTP route's `X-Boxel-Not-Ready`).
//
// The gates run in order, each only once the one before has cleared:
//
// 1. Startup: the realm's first from-scratch index.
// 2. Indexing this process has in flight, full or incremental. On a
//    republish the realm is already started, so startup alone would answer
//    ready before the swapped files are indexed.
// 3. The realm's index lane in the jobs table, narrowed to the jobs that
//    write the index. The two gates above read this process's state alone;
//    behind a load balancer a poll can land on a replica that did not take
//    the publish or the create, and every replica reads the same job rows. A
//    job that only has to stay off a running pass (`scoped-css-gc`) says
//    nothing about whether the index is behind its source, so it is left
//    out: the daily GC enqueues one per realm.
// 4. An index that was never built: with the lane clear, a realm whose
//    newest from-scratch job was rejected is mounted over nothing, and
//    reporting ready would hand the caller a realm that serves nothing. It is
//    terminal, so it carries no retry hint, and says why.
// 5. Only when asked (`awaitPrerenderHtml`): the published HTML for the
//    current generation. Indexing makes a realm searchable; prerendering
//    makes it viewable, and for a published realm the HTML is the
//    deliverable. Left off by default so a create's and a boot's readiness
//    stay index-only and fast.
//
// One deadline spans every gate, so a request costs one hold however many
// gates it clears: a not-yet answers rather than holding the connection
// until the answer is yes. The canonical caller polls serially with no
// per-request deadline, and the CI readiness probes cap each attempt at
// `curl --max-time 15`, so a hold past that is a dropped connection rather
// than a status it can read. Each log line reports the time its gate actually
// spent, not the budget: when startup spends most of it the later gates
// expire almost at once, and a line naming the whole budget would send an
// operator looking for a slow index that never happened.

import type { LaneHoldersRead } from '../../jobs/indexing.ts';
import type { Clearance } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';

export interface ReadinessInput {
  // Also wait for the published HTML of the current generation (gate 5).
  awaitPrerenderHtml: boolean;
}

// The stage a realm that isn't ready is waiting on.
export type NotReadyStage =
  | 'startup'
  | 'index'
  | 'index-failed'
  | 'prerender-html';

export type Readiness =
  | { ready: true }
  | { ready: false; stage: NotReadyStage; detail?: string };

// How long one check holds while the gates it clears settle, before
// answering not ready instead. Shared across the gates rather than granted
// per gate: the hold is a courtesy to the poller, which is told to come
// back, and a hold longer than a caller's per-attempt deadline yields a
// connection timeout instead of a status it can read. The HTML gate spends
// it too: a realm's HTML can lag its index by hours when its render waits on
// a long queue, and a poller covers that with more requests, not a longer
// hold.
export const READINESS_REQUEST_BUDGET_MS = 10_000;

// How long the lane gate spends naming the jobs that held it. Separate from
// the budget above and much smaller, because it is spent after that budget
// is gone: it buys a log line, not an answer.
export const LANE_DIAGNOSTIC_BUDGET_MS = 1_000;

// An operational endpoint, so it stays reachable while the realm is archived.
export const READINESS: RealmDescriptor = {
  name: 'readiness.read',
  level: 'read',
  posture: { operationalEndpoint: true },
};

// What the procedure reads of the realm.
type Reads = Pick<
  RealmProcedureHost,
  | 'realmURL'
  | 'warn'
  | 'startupSettledBy'
  | 'indexingSettledBy'
  | 'describeIndexing'
  | 'indexLaneSettled'
  | 'indexLaneHolders'
  | 'unbuiltIndexFailure'
  | 'publishedHtmlReady'
>;

export const readinessCheck: RealmProcedure<ReadinessInput, Readiness, Reads> =
  defineProcedure(READINESS, check);

async function check(
  { awaitPrerenderHtml }: ReadinessInput,
  _clearance: Clearance,
  host: Reads,
): Promise<Readiness> {
  let url = host.realmURL;
  let waitStartedAt = Date.now();
  let deadline = waitStartedAt + READINESS_REQUEST_BUDGET_MS;
  let remaining = () => Math.max(0, deadline - Date.now());

  if (!(await host.startupSettledBy(deadline))) {
    host.warn(
      `readiness check for ${url} is still waiting on realm startup after ${Date.now() - waitStartedAt}ms`,
    );
    return { ready: false, stage: 'startup' };
  }

  let startupSettledAt = Date.now();
  if (!(await host.indexingSettledBy(deadline))) {
    // Name the passes. One this process queued can sit behind unrelated work
    // on the queue — on a single-worker stack, the realm's own boot
    // prerender pass — and hold this gate for far longer than any one
    // request's budget; the job ids are what find that work.
    let passes = host.describeIndexing();
    host.warn(
      `readiness check for ${url} is still waiting on in-flight indexing after ${Date.now() - startupSettledAt}ms ` +
        `(realm startup used ${startupSettledAt - waitStartedAt}ms of the ${READINESS_REQUEST_BUDGET_MS}ms budget): ` +
        (passes.length
          ? passes.join(', ')
          : 'the passes settled after the gate expired'),
    );
    return { ready: false, stage: 'index' };
  }

  let laneWaitStartedAt = Date.now();
  if (!(await host.indexLaneSettled(remaining()))) {
    // The lane never drained within budget: a job queued behind a long
    // backlog, or one whose worker died and has yet to be reaped. This is
    // the one gate that can hold a realm for hours on state no part of this
    // process owns, so the jobs are named; the read is best-effort and
    // bounded, since it happens after the budget is spent.
    let heldBy = heldByOf(
      await host.indexLaneHolders(LANE_DIAGNOSTIC_BUDGET_MS),
    );
    host.warn(
      `readiness check for ${url} is still waiting on queued index work after ${Date.now() - laneWaitStartedAt}ms: ` +
        heldBy,
    );
    return { ready: false, stage: 'index' };
  }

  // Reached only once the lane is clear, so a reindex that is queued or
  // running answers `index` above and its poller keeps waiting.
  let unbuilt = await host.unbuiltIndexFailure();
  if (unbuilt) {
    return {
      ready: false,
      stage: 'index-failed',
      detail: `No full index of ${url} has completed; the last one failed: ${unbuilt}. Reindex the realm to clear this; a write or a restart won't.`,
    };
  }

  if (awaitPrerenderHtml) {
    let htmlWaitStartedAt = Date.now();
    if (!(await host.publishedHtmlReady(remaining()))) {
      // The current generation's HTML did not become live within budget (a
      // stuck or failed render, or a queue backlog longer than the wait).
      host.warn(
        `readiness check for ${url} is still waiting on prerendered HTML after ${Date.now() - htmlWaitStartedAt}ms`,
      );
      return { ready: false, stage: 'prerender-html' };
    }
  }

  return { ready: true };
}

// The log line's account of what held the lane. Each outcome is reported
// distinctly, the two ways the read itself can fail included: a lane that
// drained just after the gate expired, a database that refused, and one that
// never answered each send whoever reads it somewhere different.
function heldByOf(read: LaneHoldersRead): string {
  switch (read.outcome) {
    case 'read':
      return read.holders.length
        ? read.holders
            .map(
              ({ id, jobType, claimed }) =>
                `job ${id} (${jobType}, ${claimed ? 'claimed' : 'waiting'})`,
            )
            .join(', ')
        : 'the lane drained after the gate expired';
    case 'failed':
      return `could not read the lane: ${read.reason}`;
    case 'timed-out':
      return `could not read the lane within ${LANE_DIAGNOSTIC_BUDGET_MS}ms`;
  }
}
