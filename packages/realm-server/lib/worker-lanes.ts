import {
  automationInitiatedPriority,
  shadowIndexPriority,
  systemInitiatedPrerenderHtmlPriority,
  systemInitiatedPriority,
  userInitiatedPrerenderHtmlPriority,
  userInitiatedPriority,
} from '@cardstack/runtime-common';

// How many workers the worker manager starts in each lane.
export interface WorkerLaneCounts {
  userIndexCount: number;
  highPriorityCount: number;
  automationCount: number;
  systemIndexCount: number;
  allPriorityCount: number;
  shadowIndexCount: number;
}

export type WorkerLaneName =
  | 'user-index'
  | 'high-priority'
  | 'automation'
  | 'system-index'
  | 'all-priority'
  | 'shadow-index';

// One worker to start: the lane it belongs to, the priority floor it claims
// jobs at, and whether it registers only the indexing job types or only the
// shadow index job type.
export interface WorkerSpec {
  lane: WorkerLaneName;
  priority: number;
  indexJobsOnly: boolean;
  shadowIndexOnly?: true;
}

// The lanes, highest floor first. Each lane's floor is a dequeue floor: its
// workers claim only jobs at or above it, oldest-first among those (see the
// tier table in runtime-common's queue.ts).
//
// - user-index floors at the user-initiated indexing tier and registers only
//   the indexing job types, giving index jobs a lane no prerender-html sweep
//   can hold. Both guards carry weight: the floor keeps out ordinary user
//   prerender-html (one tier below), and the job-type filter keeps out a
//   publish-awaited render (co-equal at the indexing tier).
// - high-priority floors at the user-initiated prerender-html tier, so it
//   serves all user-initiated work and nothing below it.
// - automation floors at the automation tier, so it serves automation runs
//   and all user-initiated work, and never system-tier jobs.
// - system-index floors at the system indexing tier and registers only the
//   indexing job types, so it takes every index job — a boot index, a system
//   repair, a user write — and never a prerender-html job at either tier. The
//   job-type filter, not the floor, is what keeps HTML off it: user-tier
//   prerender-html (9) sits above the floor. A realm's `_readiness-check` waits on the jobs
//   that write its index, so with one of these running, a realm's readiness
//   never waits on HTML rendering: on a single all-priority worker, which
//   claims oldest-first, an index job queued after a large realm's HTML pass
//   waits out that whole pass.
// - all-priority floors at the lowest tier and serves everything, except the
//   shadow index, which sits below that tier and which it doesn't register.
// - shadow-index floors at the shadow index tier and registers only the
//   `shadow_index` job type, so it runs the stage 1 shadow indexer and nothing
//   else, and no other lane ever runs a shadow job. With no shadow-index
//   workers, shadow jobs queue unclaimed (see jobs/shadow-index.ts in
//   runtime-common).
const LANES: {
  lane: WorkerLaneName;
  count: keyof WorkerLaneCounts;
  priority: number;
  indexJobsOnly: boolean;
  shadowIndexOnly?: true;
}[] = [
  {
    lane: 'user-index',
    count: 'userIndexCount',
    priority: userInitiatedPriority,
    indexJobsOnly: true,
  },
  {
    lane: 'high-priority',
    count: 'highPriorityCount',
    priority: userInitiatedPrerenderHtmlPriority,
    indexJobsOnly: false,
  },
  {
    lane: 'automation',
    count: 'automationCount',
    priority: automationInitiatedPriority,
    indexJobsOnly: false,
  },
  {
    lane: 'system-index',
    count: 'systemIndexCount',
    priority: systemInitiatedPriority,
    indexJobsOnly: true,
  },
  {
    lane: 'all-priority',
    count: 'allPriorityCount',
    priority: systemInitiatedPrerenderHtmlPriority,
    indexJobsOnly: false,
  },
  {
    lane: 'shadow-index',
    count: 'shadowIndexCount',
    priority: shadowIndexPriority,
    indexJobsOnly: false,
    shadowIndexOnly: true,
  },
];

// Every worker the manager starts, in start order. A lane whose count is 0
// (or not a positive whole number) contributes none.
export function workerSpecs(counts: WorkerLaneCounts): WorkerSpec[] {
  let specs: WorkerSpec[] = [];
  for (let { lane, count, priority, indexJobsOnly, shadowIndexOnly } of LANES) {
    let n = Math.max(0, Math.floor(counts[count] || 0));
    for (let i = 0; i < n; i++) {
      specs.push({
        lane,
        priority,
        indexJobsOnly,
        ...(shadowIndexOnly ? { shadowIndexOnly } : {}),
      });
    }
  }
  return specs;
}
