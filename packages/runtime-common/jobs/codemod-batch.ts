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
// indexing that has landed since, while a commit's revision is missing, or when
// an owner has put back a file the codemod converted, or undone that.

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

// The last write to each file the codemod changed that left what one of its
// commits changed the file from or to, while `applied` doesn't have that write
// (`recordPutBacks`). The first undoes that commit, and the second brings it
// back. The change journal has the hash each write left, so a write counts
// whatever was written to the file since. Only writes after the codemod's last
// one to the file do, and one after a commit that `applied` doesn't have yet
// waits until it does. The journal is kept for days, so what it says has to be
// recorded before then.
export const PUT_BACKS_NOT_RECORDED = `
  SELECT DISTINCT ON (c.realm_url, p.path)
         c.realm_url, p.path, left_at.hash AS content_hash, p.seq
    FROM realm_codemods c
    JOIN realm_registry r ON r.url = c.realm_url
   CROSS JOIN LATERAL jsonb_array_elements(c.applied) AS entry
   CROSS JOIN LATERAL jsonb_array_elements(entry->'files') AS file
   CROSS JOIN LATERAL (VALUES (file->>'from'), (file->>'to')) AS left_at(hash)
    JOIN realm_change_event_paths p
      ON p.realm_id = r.id AND p.path = file->>'path'
    JOIN realm_change_events e ON e.seq = p.seq
   WHERE e.changes @> jsonb_build_array(
           jsonb_build_object('path', p.path, 'contentHash', left_at.hash))
     AND NOT EXISTS (
           SELECT 1 FROM realm_change_event_paths earlier
             JOIN realm_change_events own ON own.seq = earlier.seq
            WHERE earlier.realm_id = p.realm_id AND earlier.path = p.path
              AND earlier.seq <= p.seq
              AND own.correlation_id = c.applying->'entry'->>'id')
     AND NOT EXISTS (
           SELECT 1 FROM jsonb_array_elements(c.applied) AS other,
                  jsonb_array_elements(other->'files') AS changed
            WHERE changed->>'path' = p.path
              AND (changed->'lastWrite'->>'seq')::bigint >= p.seq)
     AND NOT EXISTS (
           SELECT 1 FROM realm_change_event_paths later
             JOIN realm_change_events own ON own.seq = later.seq
            WHERE later.realm_id = p.realm_id AND later.path = p.path
              AND later.seq >= p.seq
              AND c.applied @> jsonb_build_array(
                    jsonb_build_object('id', own.correlation_id)))
   ORDER BY c.realm_url, p.path, p.seq DESC`;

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
