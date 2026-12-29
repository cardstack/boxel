import type * as JSONTypes from 'json-typescript';

import {
  registerQueueJobDefinition,
  systemInitiatedPriority,
  userInitiatedPriority,
  type QueuePublisher,
} from '../queue.ts';

// A batch converts the realms an operator chose, a few at a time (one unless
// the operator says otherwise). `codemod-apply` converts one realm, and
// `codemod-batch-advance` starts the next ones once the realms before them have
// been converted and indexed. A `codemod-apply` job enqueues an advance as it
// ends, and a cron enqueues one every minute while a batch is open, for the
// indexing that has landed since, or while a commit's revision is missing.

export const CODEMOD_APPLY_JOB_TYPE = 'codemod-apply';
// Every conversion is in one group, so no two ever write at once: converting a
// realm can add helpers to another.
export const CODEMOD_APPLY_CONCURRENCY_GROUP = CODEMOD_APPLY_JOB_TYPE;
// A job heartbeats at each module it reads and each time it sends a commit, so
// this bounds how long it may go without progress, not how long it runs.
export const CODEMOD_APPLY_JOB_TIMEOUT_SEC = 10 * 60;

export interface CodemodApplyArgs extends JSONTypes.Object {
  batchId: number;
  realmURL: string;
}

export const CODEMOD_BATCH_ADVANCE_JOB_TYPE = 'codemod-batch-advance';
export const CODEMOD_BATCH_ADVANCE_JOB_TIMEOUT_SEC = 5 * 60;

// The codemod's commits whose revision isn't on their entry in `applied`. One
// that has none after a week is given up on, such as a commit to a realm whose
// history was turned off since.
export const COMMITS_WITHOUT_REVISION = `
  SELECT realm_url, entry->>'id' AS id
    FROM realm_codemods, jsonb_array_elements(applied) AS entry
   WHERE entry->>'revision' IS NULL
     AND to_timestamp((entry->>'at')::bigint / 1000) > now() - interval '7 days'`;

// At the system tier, behind people's work and in arrival order with the rest
// of the platform's.
export async function enqueueCodemodApply(
  queue: QueuePublisher,
  args: CodemodApplyArgs,
): Promise<number> {
  let { id } = await queue.publish({
    jobType: CODEMOD_APPLY_JOB_TYPE,
    concurrencyGroup: CODEMOD_APPLY_CONCURRENCY_GROUP,
    priority: systemInitiatedPriority,
    timeout: CODEMOD_APPLY_JOB_TIMEOUT_SEC,
    args,
  });
  return id;
}

// At the user tier, since it takes milliseconds and mustn't wait behind the
// indexing it is there to check on.
export async function enqueueCodemodBatchAdvance(
  queue: QueuePublisher,
): Promise<number> {
  let { id } = await queue.publish({
    jobType: CODEMOD_BATCH_ADVANCE_JOB_TYPE,
    concurrencyGroup: CODEMOD_BATCH_ADVANCE_JOB_TYPE,
    priority: userInitiatedPriority,
    timeout: CODEMOD_BATCH_ADVANCE_JOB_TIMEOUT_SEC,
    args: {},
  });
  return id;
}

// One waiting advance is enough: it reads the batch when it runs. A running one
// may have read it already.
registerQueueJobDefinition({
  jobType: CODEMOD_BATCH_ADVANCE_JOB_TYPE,
  coalesce: ({ incoming, candidates }) => {
    let waiting = candidates.find(
      ({ jobType }) => jobType === incoming.jobType,
    );
    return waiting
      ? { type: 'join', jobId: waiting.id, update: {} }
      : { type: 'insert' };
  },
});
