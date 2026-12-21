import { shadowIndexPriority, type QueuePublisher } from '../queue.ts';
import type { JobInfo } from '../worker.ts';
import type { SpawningIndexPass } from './prerender-html.ts';
import type { ShadowIndexArgs } from '../tasks/shadow-index.ts';
import { jobIdentity } from '../utils.ts';

// The shadow indexer runs the Node indexer as its own queue job, beside the
// browser indexer, which stays the indexer of record, and off its critical
// path. Once an index pass commits, it enqueues a `shadow_index` job for the
// URLs it indexed; the job confirms the pass's commit is on the
// `realm_index_commits` ledger, then checks each URL and records a verdict in
// `shadow_index`. The
// job never writes `boxel_index`, and nothing a pass does waits on it or fails
// with it.
//
// Isolation rests on three things:
//
// - The enqueue is fire-and-forget: a pass never awaits it, and an enqueue
//   that throws is logged and dropped (`enqueueShadowIndexJob`).
// - The job runs at `shadowIndexPriority`, below every other lane's floor, so
//   only the shadow-index lane (`--shadowIndexCount`) claims it, and that lane
//   registers no other job type. A deployment with no shadow-index workers
//   lets the jobs queue unclaimed rather than run them on an indexing worker.
// - The switch below, off unless the worker turns it on
//   (`SHADOW_INDEX=true`), stops the enqueue entirely.

let shadowIndexEnabled = false;

// Turns the shadow on or off for this process. The worker sets it from
// `SHADOW_INDEX` when it boots; off, no pass enqueues a `shadow_index` job.
export function enableShadowIndex(enabled: boolean): void {
  shadowIndexEnabled = enabled;
}

export function shadowIndexIsEnabled(): boolean {
  return shadowIndexEnabled;
}

// The group a realm's shadow jobs run in, one at a time. It belongs to no lane
// family of indexing or rendering, so a shadow job never waits on, or holds
// up, either. Pending jobs of one realm coalesce into one (see
// `chooseShadowIndexCoalesceDecision`).
export function shadowIndexConcurrencyGroup(realmURL: string): string {
  return `shadow-index:${realmURL}`;
}

// A shadow job's deadline. The job heartbeats while it waits on its spawning
// passes and between URLs, so this bounds how long it may go without
// progress, not how long it runs.
export const SHADOW_INDEX_JOB_TIMEOUT_SEC = 10 * 60;

// The most URLs, and spawning passes, one job carries, whether a pass enqueues
// it or a publish merges into it. A realm whose shadow jobs aren't being
// claimed (the flag on with no shadow-index worker running) otherwise grows
// one job row without bound. A pass is enqueued only after it commits, so a
// dropped pass costs the job nothing it waits on; the oldest go first.
export const MAX_SHADOW_INDEX_URLS = 100_000;
export const MAX_SHADOW_INDEX_PASSES = 100;

// The union of two URL lists, in first-seen order.
export function mergeShadowIndexUrls(
  existing: string[],
  incoming: string[],
): string[] {
  return [...new Set([...existing, ...incoming])];
}

// Enqueue a `shadow_index` job for the URLs a committed index pass indexed,
// or do nothing when the shadow is off. Never throws and never makes the pass
// wait on the publish: the returned promise settles once the publish has, but
// a caller ignores it. A URL with no live row, such as a deleted card, is
// skipped when the job records verdicts.
export function enqueueShadowIndexJob(
  queuePublisher: QueuePublisher,
  {
    realmURL,
    urls,
    spawningIndexPass,
    jobInfo,
    log,
  }: {
    realmURL: string;
    urls: string[];
    spawningIndexPass: SpawningIndexPass | null;
    jobInfo: JobInfo | undefined;
    log: { warn: (message: string) => void };
  },
): Promise<void> {
  if (!shadowIndexEnabled || urls.length === 0) {
    return Promise.resolve();
  }
  // A pass bigger than the cap (a from-scratch pass of a large realm) is
  // capped here as a merge would cap it, and counts what it drops the same
  // way.
  let dropped = Math.max(0, urls.length - MAX_SHADOW_INDEX_URLS);
  let args: ShadowIndexArgs = {
    realmURL,
    urls: urls.slice(0, MAX_SHADOW_INDEX_URLS),
    spawningIndexPasses: spawningIndexPass ? [spawningIndexPass] : [],
    coalescedPublishes: null,
    droppedUrls: dropped || null,
  };
  let publish: Promise<unknown>;
  try {
    publish = queuePublisher.publish({
      jobType: 'shadow_index',
      concurrencyGroup: shadowIndexConcurrencyGroup(realmURL),
      priority: shadowIndexPriority,
      timeout: SHADOW_INDEX_JOB_TIMEOUT_SEC,
      args,
    });
  } catch (e) {
    publish = Promise.reject(e);
  }
  return publish.then(
    () => undefined,
    (e) => {
      log.warn(
        `${jobIdentity(jobInfo)} failed to enqueue shadow_index job for ${realmURL}: ${(e as Error)?.message}`,
      );
    },
  );
}
