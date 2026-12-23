import type * as JSONTypes from 'json-typescript';
import {
  registerQueueJobDefinition,
  userInitiatedPriority,
  type QueueCoalesceContext,
  type QueueCoalesceDecision,
  type QueuePublisher,
} from '../queue.ts';
import type { Task } from '../tasks/index.ts';

// A fleet sweep queues a few realms' from-scratch passes at a time (see
// `advanceFullReindexSweeps`). The `full-reindex-advance` job queues the next
// realms once some of that work has ended. A sweep's from-scratch pass, and
// the render job the pass spawns, carry `fullReindexSweepId` in their args and
// enqueue this job as they end. A cron enqueues it too, every few minutes, for
// work whose end nothing announced: a job whose worker died, or one that ran
// before its args named the sweep.
//
// It runs at the user-initiated tier, above the system-tier sweep it drives,
// so it never waits behind the sweep's own passes. It takes milliseconds.
//
// It has a concurrency group of its own rather than `full-reindex-group`, so
// a `full-reindex` job that holds its lease never holds the sweep's advances
// with it. The sweep rows' `FOR UPDATE` locks already keep an advance from
// interleaving with another advance or with a `full-reindex` job.
export const FULL_REINDEX_ADVANCE_JOB_TYPE = 'full-reindex-advance';
export const FULL_REINDEX_ADVANCE_CONCURRENCY_GROUP = 'full-reindex-advance';
export const FULL_REINDEX_ADVANCE_JOB_TIMEOUT_SEC = 5 * 60;

export interface FullReindexAdvanceArgs extends JSONTypes.Object {
  // The jobs whose end enqueued this one. A job enqueues the advance from its
  // own handler, before its worker marks its row finished, so the advance can
  // run while the row still reads `unfulfilled`. The advance counts these
  // jobs as ended.
  finishedJobIds: number[];
}

export function fullReindexSweepIdOf(args: unknown): number | undefined {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return undefined;
  }
  let id = (args as Record<string, unknown>).fullReindexSweepId;
  return typeof id === 'number' ? id : undefined;
}

// The `fullReindexSweepId` key for a job's args: present only for a job a
// sweep queued, so other jobs' args keep their shape.
export function fullReindexSweepIdArgs(
  sweepId: number | undefined,
): JSONTypes.Object {
  return sweepId === undefined ? {} : { fullReindexSweepId: sweepId };
}

export function finishedJobIdsOf(args: unknown): number[] {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return [];
  }
  let ids = (args as Record<string, unknown>).finishedJobIds;
  return Array.isArray(ids)
    ? ids.filter((id): id is number => typeof id === 'number')
    : [];
}

// One waiting advance is enough: it reads the sweeps when it runs, so it does
// whatever a second one would. It joins only a waiting advance, never a
// running one, which may have read the sweeps before the incoming job's work
// ended.
function chooseFullReindexAdvanceCoalesceDecision(
  context: QueueCoalesceContext,
): QueueCoalesceDecision {
  let { incoming, candidates } = context;
  let twin = candidates.find(
    (candidate) => candidate.jobType === incoming.jobType,
  );
  if (!twin) {
    return { type: 'insert' };
  }
  let finishedJobIds = [
    ...new Set([
      ...finishedJobIdsOf(twin.args),
      ...finishedJobIdsOf(incoming.args),
    ]),
  ];
  return {
    type: 'join',
    jobId: twin.id,
    update: { args: { finishedJobIds } },
  };
}

registerQueueJobDefinition({
  jobType: FULL_REINDEX_ADVANCE_JOB_TYPE,
  coalesce: chooseFullReindexAdvanceCoalesceDecision,
});

export async function enqueueFullReindexAdvance(
  queuePublisher: QueuePublisher,
  finishedJobIds: number[],
) {
  let args: FullReindexAdvanceArgs = { finishedJobIds };
  return await queuePublisher.publish({
    jobType: FULL_REINDEX_ADVANCE_JOB_TYPE,
    concurrencyGroup: FULL_REINDEX_ADVANCE_CONCURRENCY_GROUP,
    timeout: FULL_REINDEX_ADVANCE_JOB_TIMEOUT_SEC,
    priority: userInitiatedPriority,
    args,
  });
}

// Wraps the task of a job a sweep queues, so that when a job whose args name
// a sweep ends, whether it succeeded or threw, the sweep can queue the next
// realm. A failed enqueue only logs: the cron's advance still reaches the
// sweep.
export function advancesFullReindexSweep<T, K>(task: Task<T, K>): Task<T, K> {
  return (taskArgs) => {
    let run = task(taskArgs);
    return async (args) => {
      try {
        return await run(args);
      } finally {
        if (fullReindexSweepIdOf(args) !== undefined) {
          let jobId = args.jobInfo?.jobId;
          let finishedJobIds = jobId !== undefined && jobId > 0 ? [jobId] : [];
          try {
            await enqueueFullReindexAdvance(
              taskArgs.queuePublisher,
              finishedJobIds,
            );
          } catch (e) {
            taskArgs.log.warn(
              `job ${jobId} could not enqueue ${FULL_REINDEX_ADVANCE_JOB_TYPE}; the cron's advance reaches the sweep instead: ${(e as Error)?.message}`,
            );
          }
        }
      }
    };
  };
}
