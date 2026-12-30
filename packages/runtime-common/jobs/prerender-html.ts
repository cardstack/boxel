import {
  systemInitiatedPrerenderHtmlPriority,
  userInitiatedPrerenderHtmlPriority,
  userInitiatedPriority,
  type Job,
  type QueuePublisher,
} from '../queue.ts';
import { param, query, type PgPrimitive } from '../expression.ts';
import type { DBAdapter } from '../db.ts';
import { Deferred } from '../deferred.ts';
import type * as JSONTypes from 'json-typescript';
import type { IncrementalChange } from '../tasks/indexer.ts';
import type { PrerenderHtmlArgs } from '../tasks/prerender-html.ts';
import type { RunIndexing } from '../run-indexing.ts';
import { fullReindexSweepIdArgs } from './full-reindex-advance.ts';
import {
  exclusiveLane,
  sameWriterLaneIn,
  writerLane,
  type Lane,
} from './lane-family.ts';

// When two publishes carry the same URL, the merged job keeps 'update':
// the render consults disk truth, so an update-tagged URL whose file is
// gone still lands as a tombstone (the visit writes nothing over the
// up-front tombstone), while a delete-tagged URL is never visited at all —
// so a delete from one pass must not swallow a later pass's re-create, or
// the re-created card's HTML would stay tombstoned at a generation the
// index channel considers current.
export function mergePrerenderHtmlChanges(
  existing: IncrementalChange[],
  incoming: IncrementalChange[],
): IncrementalChange[] {
  let byUrl = new Map<string, IncrementalChange>();
  for (let change of [...existing, ...incoming]) {
    let previous = byUrl.get(change.url);
    if (
      !previous ||
      (previous.operation === 'delete' && change.operation === 'update')
    ) {
      byUrl.set(change.url, change);
    }
  }
  return [...byUrl.values()];
}

// One index pass a prerender-html job waits on: the queue job that ran it, and
// the pass id its batch minted, which its `realm_index_commits` row carries. A
// job id alone cannot name the pass — a job whose reservation expires, or whose
// worker dies between its commit and its resolve, runs again under the same id
// and commits a second time — so the wait is on the pass id, and the job id
// answers only whether the pass can still commit. The reservation is the
// attempt that ran the pass: once the job has a later one, the pass never
// commits. Null when the args don't name it.
export interface SpawningIndexPass extends JSONTypes.Object {
  jobId: number;
  passId: string;
  reservationId: number | null;
}

// A prerender-html job's `spawningIndexPasses`, or undefined when its args
// carry no such field — a job enqueued by a worker predating it, which names
// its spawning pass only by the generation that pass anticipated.
export function parseSpawningIndexPasses(
  value: unknown,
): SpawningIndexPass[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value
    .filter(
      (pass): pass is SpawningIndexPass =>
        !!pass &&
        typeof pass === 'object' &&
        typeof (pass as SpawningIndexPass).jobId === 'number' &&
        typeof (pass as SpawningIndexPass).passId === 'string',
    )
    .map(({ jobId, passId, reservationId }) => ({
      jobId,
      passId,
      reservationId: typeof reservationId === 'number' ? reservationId : null,
    }));
}

// A prerender-html job normally floors one tier below the index pass that
// spawned it — a user-initiated index (userInitiatedPriority) yields
// userInitiatedPrerenderHtmlPriority, anything lower yields
// systemInitiatedPrerenderHtmlPriority — which holds HTML rendering off the
// indexing hot path (see the tier table in queue.ts for why the gap is
// load-bearing).
//
// The exception is a render a publish is waiting on: a publish does not
// report the realm ready until its HTML exists, so that render is on the
// publish's critical path rather than a background follow-on. It runs
// co-equal with indexing (userInitiatedPriority) so the prerender server
// admits it ahead of ordinary user renders. Where a dedicated index lane is
// configured (worker-manager's opt-in `--indexJobsOnly` pool), that lane's
// job-type filter — not the priority floor — is what keeps a co-equal publish
// render out of it.
export function prerenderHtmlPriority(
  spawningPriority: number,
  opts?: { awaitedByPublish?: boolean },
): number {
  if (spawningPriority < userInitiatedPriority) {
    return systemInitiatedPrerenderHtmlPriority;
  }
  return opts?.awaitedByPublish
    ? userInitiatedPriority
    : userInitiatedPrerenderHtmlPriority;
}

export interface PrerenderHtmlEnqueueArgs {
  realmURL: string;
  realmUsername: string;
  changes: IncrementalChange[];
  // See PrerenderHtmlArgs for both.
  spawningIndexPasses: SpawningIndexPass[];
  generation: number;
  loaderEpoch: string;
  spawningJobId: number | null;
  spawningPriority: number;
  timeoutSec: number;
  // True only when a publish is awaiting this HTML. Lifts the job to the
  // indexing tier (co-equal) instead of one notch below it, so the publish's
  // critical-path render is admitted ahead of ordinary user renders. See
  // prerenderHtmlPriority.
  awaitedByPublish?: boolean;
  // True when a from-scratch index pass spawned this job. The realm-wide
  // module pre-warm sweep — O(realm module count) — runs at the start of the
  // job only when set; incremental spawns leave it false.
  preWarm: boolean;
  // See PrerenderHtmlArgs. Absent, the job announces.
  announce?: boolean;
  // The lane the job runs in: the spawning writer's lane of the realm's
  // prerender-html family (`prerenderHtmlLaneFollowing` /
  // `prerenderHtmlWriterLane`). Absent, the job is the family's exclusive work,
  // as a from-scratch spawn and a reconcile repair are.
  lane?: Lane;
  // See PrerenderHtmlArgs. Absent, the job charges no run.
  runIndexing?: RunIndexing | null;
  // The fleet sweep whose pass spawned this job (see
  // `advanceFullReindexSweeps`). Absent for any other job.
  fullReindexSweepId?: number;
}

// The name of a realm's prerender-html lane family, and of the family's
// exclusive lane (see `QueuePublishRequest.laneFamily`). A job follows the lane
// of the index pass that spawned it (see `enqueuePrerenderHtmlJob`), so one
// writer's HTML jobs share a lane, where they coalesce and run in order, and
// different writers' HTML jobs run side by side.
//
// Two HTML jobs of one realm running at once can render the same row, and the
// swap keeps the fresher render whichever commits last: each job stamps a row
// with the generation its live index row held when the job adopted it, after
// its spawning passes committed, and the swap's monotonic guard refuses a
// lower stamp (see `Batch.adoptIndexGenerations`). A job that adopted a higher
// generation started rendering after every commit up to it, so it has read
// every write those commits indexed. Two jobs at the same stamp both started
// after the same commits.
//
// Anything that reasons about a realm's HTML jobs as a set (teardown,
// readiness) matches the family through `laneFamilyPredicate`, not this group.
export function prerenderHtmlConcurrencyGroup(realmURL: string): string {
  return `prerender-html:${realmURL}`;
}

// The lane `initiatedBy`'s HTML work runs in: that writer's lane of the
// realm's prerender-html family, or the owner's lane for work nobody
// initiated. Mirrors `indexingWriterLane`.
export function prerenderHtmlWriterLane(
  realmURL: string,
  initiatedBy: string | null | undefined,
): Lane {
  return writerLane(prerenderHtmlConcurrencyGroup(realmURL), initiatedBy);
}

// The prerender-html lane for a job spawned by a job claimed in `spawnerLane`:
// the same writer's lane, or the exclusive lane when the spawner was exclusive
// work (a from-scratch pass) or had no lane.
export function prerenderHtmlLaneFollowing(
  realmURL: string,
  spawnerLane:
    | { concurrencyGroup: string | null; laneFamily?: string | null }
    | undefined,
): Lane {
  return sameWriterLaneIn(prerenderHtmlConcurrencyGroup(realmURL), spawnerLane);
}

// Await the prerender-html channel having caught up to a realm's index. The
// index pass spawns the prerender-html job fire-and-forget and completes
// without it, so "indexed" does not imply "viewable" — a freshly published
// realm can be reachable and searchable while still serving a shell without
// card markup. Publishing awaits this so a published realm reports ready only
// once its content has been rendered.
//
// Signal: every live, non-errored `boxel_index` row has HTML at or beyond its
// OWN generation — the per-row predicate the read path
// (`index-query-engine`'s RENDER_ERROR_IS_CURRENT) and the catch-up sweep
// (`findStalePrerenderedHtmlRows`) also use. A row the latest pass did not
// revisit keeps its own generation, and its HTML at that generation is fresh
// for it.
//
// A realm-wide watermark (`realm_generations.current_generation`) is the wrong
// signal here and must not be reintroduced: an index batch advances it
// unconditionally, a prerender batch never does, and the prerender job writes
// rows only for the URLs it was handed, each at its own index row's
// generation. A pass that advances the watermark without a matching render
// therefore leaves it unreachable on a realm that is in fact fully rendered.
//
// Resolves true when caught up, false on timeout.
//
// Woken by NOTIFY rather than tight-polling: pg-queue emits `NOTIFY
// jobs_finished` when a job's finalize transaction commits, by which point the
// prerender-html batch's swap is durable, so re-checking on that signal catches
// the render landing near-instantly. The periodic poll is a safety net for a
// missed notification and for adapters without pub/sub (SQLite has no LISTEN),
// so it stays coarse.
export async function awaitPublishedHtmlReady(
  dbAdapter: DBAdapter,
  realmURL: string,
  opts?: { timeoutMs?: number; pollIntervalMs?: number },
): Promise<boolean> {
  let timeoutMs = opts?.timeoutMs ?? 60_000;
  let pollIntervalMs = opts?.pollIntervalMs ?? 1000;
  let hasCaughtUp = () => publishedHtmlHasCaughtUp(dbAdapter, realmURL);

  if (await hasCaughtUp()) {
    return true;
  }

  // Feature-detected: PgAdapter exposes `subscribe`; SQLite does not and falls
  // back to the poll below.
  let subscribe = (
    dbAdapter as unknown as {
      subscribe?: (
        channel: string,
        handler: () => void,
      ) => Promise<{ unsubscribe: () => Promise<void> }>;
    }
  ).subscribe;

  let ready = new Deferred<boolean>();
  let settled = false;
  let settle = (value: boolean) => {
    if (!settled) {
      settled = true;
      ready.fulfill(value);
    }
  };
  let recheck = () => {
    hasCaughtUp().then(
      (caughtUp) => {
        if (caughtUp) {
          settle(true);
        }
      },
      () => {
        // A transient query error just waits for the next signal / poll tick.
      },
    );
  };

  let subscription: { unsubscribe: () => Promise<void> } | undefined;
  let poll = setInterval(recheck, pollIntervalMs);
  let timer = setTimeout(() => settle(false), timeoutMs);
  // Subscribe fire-and-forget: the poll is the guarantee, so a slow or failed
  // LISTEN must never block the result or the timeout. If it comes up after
  // we've already settled, just tear it down; otherwise re-check once, since a
  // row may have landed between the check above and the LISTEN establishing.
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
    await subscription?.unsubscribe();
  }
}

// Whether every live, non-errored index row has HTML at or beyond its own
// generation.
//
// This predicate is the whole definition of "the realm's HTML is live", and it
// has exactly one home on purpose: `awaitPublishedHtmlReady` gates a publish's
// readiness on it and the publish-progress endpoint reports progress against
// it, so a change to the semantics here can't leave the two disagreeing about
// whether a publish has finished.
//
// A failed render still writes an error row at its generation, so readiness
// settles instead of hanging on content that will never render. Likewise, a
// prerender tombstone at the row's generation is a completed render outcome,
// matching the existing published-realm readiness behavior.
export async function publishedHtmlHasCaughtUp(
  dbAdapter: DBAdapter,
  realmURL: string,
): Promise<boolean> {
  let rows = await query(dbAdapter, [
    `SELECT 1
       FROM boxel_index i
       LEFT JOIN prerendered_html ph
         ON ph.url = i.url AND ph.realm_url = i.realm_url AND ph.type = i.type
      WHERE i.realm_url =`,
    param(realmURL),
    `  AND (i.is_deleted = false OR i.is_deleted IS NULL)
        AND i.has_error = false
        AND i.error_doc IS NULL
        AND (ph.url IS NULL
          OR ph.generation < i.generation)
      LIMIT 1`,
  ]);
  // No row behind its own generation — every live row is rendered. A realm
  // with no index rows at all (never indexed) reads as caught up.
  return rows.length === 0;
}

// Publish a `prerender_html` job through the normal queue-publish path. The
// registered coalesce handler (tasks/prerender-html.ts) merges same-realm
// publishes: per-URL update-wins merge, the union of spawning index jobs, max
// priority/timeout.
// Callers fire-and-forget — an index pass must never block on, or fail
// with, its prerender enqueue; a missed enqueue self-heals on the next pass.
// Whether `realmURL` is configured to render no HTML.
//
// A realm's identity in a job is whichever of its `--fromUrl` / `--toUrl` pair
// that job carries, and the two are not interchangeable across realms — one
// bootstrap realm's jobs name its external URL while another's name its source
// URL. So the configured value has to be written to match, and a trailing
// slash is the one difference not worth making someone debug.
//
// Both the spawn site on a from-scratch index and the reconcile sweep consult
// this: a realm that renders nothing has every row permanently unrendered, and
// to the sweep that is indistinguishable from residue worth repairing.
export function skipsPrerenderHtml(
  realmURL: string,
  skipPrerenderHtmlRealms: string[] | undefined,
): boolean {
  let normalize = (url: string) => (url.endsWith('/') ? url : `${url}/`);
  return (skipPrerenderHtmlRealms ?? []).some(
    (configured) => normalize(configured) === normalize(realmURL),
  );
}

export async function enqueuePrerenderHtmlJob(
  queuePublisher: QueuePublisher,
  {
    realmURL,
    realmUsername,
    changes,
    spawningIndexPasses,
    generation,
    loaderEpoch,
    spawningJobId,
    spawningPriority,
    timeoutSec,
    preWarm,
    announce,
    awaitedByPublish,
    lane,
    runIndexing,
    fullReindexSweepId,
  }: PrerenderHtmlEnqueueArgs,
): Promise<Job<PgPrimitive>> {
  let args: PrerenderHtmlArgs = {
    realmURL,
    realmUsername,
    changes,
    spawningIndexPasses,
    generation,
    loaderEpoch,
    spawningJobId,
    coalescedPublishes: null,
    preWarm,
    announce: announce !== false,
    runIndexing: runIndexing ?? null,
    ...fullReindexSweepIdArgs(fullReindexSweepId),
  };
  return await queuePublisher.publish({
    jobType: 'prerender_html',
    // A family separate from `indexing:${realmURL}` so HTML work never blocks
    // indexing.
    ...(lane ?? exclusiveLane(prerenderHtmlConcurrencyGroup(realmURL))),
    priority: prerenderHtmlPriority(spawningPriority, { awaitedByPublish }),
    timeout: timeoutSec,
    args,
  });
}
