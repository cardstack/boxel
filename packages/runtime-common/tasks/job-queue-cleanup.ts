import type * as JSONTypes from 'json-typescript';
import type { Task } from './index.ts';
import type { DBAdapter } from '../db.ts';
import { jobIdentity } from '../index.ts';
import { param, query } from '../expression.ts';
import { joinAnyJobOfSameType, registerQueueJobDefinition } from '../queue.ts';

// The cron enqueues this job with no arguments; it cleans the whole queue.
type JobQueueCleanupArgs = JSONTypes.Object;

export interface JobQueueCleanupResult extends JSONTypes.Object {
  jobsDeleted: number;
  // False when the run stopped at its time budget before reaching jobs
  // created after the cutoff. The next run carries on from the oldest row.
  reachedCutoff: boolean;
}

export { jobQueueCleanup };

// How long a finished job stays in the queue's tables. Dashboards read the
// queue over windows of hours or days, and the code reads only unfinished or
// recent jobs, so a month leaves room to investigate an incident after it.
export const FINISHED_JOB_RETENTION_DAYS = 30;

const BATCH_SIZE = 500;
// Stops a run well inside its job's timeout. The first run on a queue that
// has never been cleaned may not finish; the next day's carries on.
const TIME_BUDGET_MS = 20 * 60 * 1000;

// A tick that finds a run already queued or running joins it: the run that
// is there covers it, since the job has no arguments.
registerQueueJobDefinition({
  jobType: 'job-queue-cleanup',
  coalesce: joinAnyJobOfSameType,
});

// Deletes jobs that finished more than `retentionDays` ago, with their
// reservations, their progress row (its foreign key cascades) and any index
// staging rows they left behind, which no pass can commit once their job has
// finished.
//
// `jobs` has no index on its timestamps, so this walks the primary key from
// the oldest row in batches and stops at the first batch with no row created
// before the cutoff: a job can't finish before it was created, and ids grow
// with `created_at`. A job still unfulfilled is skipped and left for a later
// run.
//
// Keeps every `from-scratch-index` job of a realm that has never built an
// index: `unbuiltIndexFailure` reads the newest one to say why.
export async function deleteFinishedJobs(
  dbAdapter: DBAdapter,
  {
    retentionDays = FINISHED_JOB_RETENTION_DAYS,
    batchSize = BATCH_SIZE,
    timeBudgetMs = TIME_BUDGET_MS,
  }: { retentionDays?: number; batchSize?: number; timeBudgetMs?: number } = {},
): Promise<JobQueueCleanupResult> {
  if (dbAdapter.kind !== 'pg') {
    return { jobsDeleted: 0, reachedCutoff: true };
  }
  let deadline = Date.now() + timeBudgetMs;
  let cursor = 0;
  let jobsDeleted = 0;
  for (;;) {
    let [row] = (await query(dbAdapter, [
      `WITH cutoff AS (
         SELECT now() - make_interval(days =>`,
      param(retentionDays),
      `) AS at
       ),
       batch AS (
         SELECT id, created_at FROM jobs WHERE id >`,
      param(cursor),
      `ORDER BY id LIMIT`,
      param(batchSize),
      `),
       doomed AS (
         SELECT j.id, j.args->>'realmURL' AS realm_url
           FROM jobs j JOIN batch b ON b.id = j.id, cutoff
          WHERE j.status <> 'unfulfilled'
            AND j.finished_at < cutoff.at
            AND (j.job_type <> 'from-scratch-index' OR EXISTS (
              SELECT 1 FROM realm_generations g
               WHERE g.realm_url = j.args->>'realmURL'
                 AND g.current_generation > 0))
       ),
       index_staging AS (
         DELETE FROM boxel_index_pending p USING doomed d
          WHERE p.realm_url = d.realm_url AND p.job_id = d.id
       ),
       html_staging AS (
         DELETE FROM prerendered_html_pending p USING doomed d
          WHERE p.realm_url = d.realm_url AND p.job_id = d.id
       ),
       reservations AS (
         DELETE FROM job_reservations r USING doomed d WHERE r.job_id = d.id
       ),
       deleted AS (
         DELETE FROM jobs j USING doomed d WHERE j.id = d.id RETURNING j.id
       )
       SELECT (SELECT max(id) FROM batch) AS last_id,
              (SELECT bool_or(created_at < cutoff.at) FROM batch, cutoff)
                AS has_older,
              (SELECT count(*) FROM deleted) AS deleted`,
    ])) as {
      last_id: number | string | null;
      has_older: boolean | null;
      deleted: number | string;
    }[];
    jobsDeleted += Number(row.deleted);
    if (row.last_id == null || !row.has_older) {
      return { jobsDeleted, reachedCutoff: true };
    }
    cursor = Number(row.last_id);
    if (Date.now() >= deadline) {
      return { jobsDeleted, reachedCutoff: false };
    }
  }
}

// The daily cleanup of the job queue. A failure fails the job, which reports
// it to Sentry; the next day's run starts over.
const jobQueueCleanup: Task<JobQueueCleanupArgs, JobQueueCleanupResult> = ({
  dbAdapter,
  reportStatus,
  log,
}) =>
  async function (args) {
    let { jobInfo } = args;
    reportStatus(jobInfo, 'start');
    let result = await deleteFinishedJobs(dbAdapter);
    log.info(
      `${jobIdentity(jobInfo)} job-queue cleanup: deleted ${result.jobsDeleted} job(s) finished more than ${FINISHED_JOB_RETENTION_DAYS} days ago` +
        (result.reachedCutoff
          ? ''
          : '; stopped at its time budget, the next run carries on'),
    );
    reportStatus(jobInfo, 'finish');
    return result;
  };
