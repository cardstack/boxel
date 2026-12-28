import type * as JSONTypes from 'json-typescript';

import { computeContentHash } from '../content-hash.ts';
import {
  registerQueueJobDefinition,
  systemInitiatedPriority,
  type QueueCoalesceContext,
  type QueueCoalesceDecision,
  type QueuePublisher,
} from '../queue.ts';

export const CODEMOD_DRY_RUN_JOB_TYPE = 'codemod-dry-run';

// The most dry runs that run at once, across every worker. Each realm belongs
// to one of this many concurrency groups, and the queue runs one job of a
// group at a time.
export const CODEMOD_DRY_RUN_SLOTS = 2;

// A job heartbeats at each module it reads, so this bounds how long it may go
// without progress, not how long it runs.
export const CODEMOD_DRY_RUN_JOB_TIMEOUT_SEC = 10 * 60;

export interface CodemodDryRunArgs extends JSONTypes.Object {
  // The realms left to run in this job's slot, as `realm_registry.url` spells
  // them. The job runs the first and queues a job for the rest.
  realmURLs: string[];
  // Whether they go ahead of the realms the slot has pending, as one an
  // operator names does.
  goFirst: boolean;
}

export function codemodDryRunConcurrencyGroup(realmURL: string): string {
  let slot =
    parseInt(computeContentHash(realmURL).slice(0, 8), 16) %
    CODEMOD_DRY_RUN_SLOTS;
  return `${CODEMOD_DRY_RUN_JOB_TYPE}:${slot}`;
}

// Queues a dry run of each realm, at most one job for each slot. Workers claim
// the jobs of a priority in arrival order, so a job for every realm would keep
// whatever system work arrives next waiting behind the whole fleet. A slot's
// next realm is queued only as the one before it starts, behind that work.
export async function enqueueCodemodDryRuns(
  queue: QueuePublisher,
  realmURLs: string[],
  { goFirst = false }: { goFirst?: boolean } = {},
): Promise<number[]> {
  let bySlot = new Map<string, string[]>();
  for (let realmURL of realmURLs) {
    let group = codemodDryRunConcurrencyGroup(realmURL);
    bySlot.set(group, [...(bySlot.get(group) ?? []), realmURL]);
  }
  let jobs = await Promise.all(
    [...bySlot].map(([concurrencyGroup, realmURLs]) => {
      let args: CodemodDryRunArgs = { realmURLs, goFirst };
      return queue.publish({
        jobType: CODEMOD_DRY_RUN_JOB_TYPE,
        concurrencyGroup,
        priority: systemInitiatedPriority,
        timeout: CODEMOD_DRY_RUN_JOB_TIMEOUT_SEC,
        args,
      });
    }),
  );
  return jobs.map(({ id }) => id);
}

// A slot has at most one pending job. A realm an operator names goes ahead of
// the pending ones, so that it doesn't wait for a run of the whole fleet. Any
// other publish goes behind them: a run of the fleet, and the rest of a slot's
// run, which a job queues again when it is retried. A publish never joins a
// running job, which may have read the realm's files already.
function chooseCodemodDryRunCoalesceDecision({
  incoming,
  candidates,
}: QueueCoalesceContext): QueueCoalesceDecision {
  let pending = candidates.find(({ jobType }) => jobType === incoming.jobType);
  if (!pending) {
    return { type: 'insert' };
  }
  let { realmURLs, goFirst } = incoming.args as CodemodDryRunArgs;
  let waiting = pending.args as CodemodDryRunArgs;
  let args: CodemodDryRunArgs = {
    ...waiting,
    realmURLs: [
      ...new Set(
        goFirst
          ? [...realmURLs, ...waiting.realmURLs]
          : [...waiting.realmURLs, ...realmURLs],
      ),
    ],
  };
  return { type: 'join', jobId: pending.id, update: { args } };
}

registerQueueJobDefinition({
  jobType: CODEMOD_DRY_RUN_JOB_TYPE,
  coalesce: chooseCodemodDryRunCoalesceDecision,
});
