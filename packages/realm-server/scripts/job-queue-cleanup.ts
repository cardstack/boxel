import '../instrument.ts';
import '../setup-logger.ts'; // This should be first
import {
  logger,
  systemInitiatedPrerenderHtmlPriority,
} from '@cardstack/runtime-common';
import { PgAdapter, PgQueuePublisher } from '@cardstack/postgres';
import * as Sentry from '@sentry/node';

const log = logger('job-queue-cleanup');
// Past the task's 20-minute time budget, so a run stops itself first.
const JOB_QUEUE_CLEANUP_JOB_TIMEOUT_SEC = 30 * 60;

// Enqueues the job queue's daily cleanup, which a worker runs
// (`runtime-common/tasks/job-queue-cleanup.ts`). It runs at the background tier, as the
// media-cache GC does, so it never competes with indexing or user work.
export async function enqueueJobQueueCleanup({
  priority = systemInitiatedPrerenderHtmlPriority,
  migrateDB,
}: {
  priority?: number;
  migrateDB?: boolean;
} = {}) {
  let dbAdapter = new PgAdapter({ autoMigrate: migrateDB || undefined });
  let queue = new PgQueuePublisher(dbAdapter);

  try {
    await queue.publish({
      jobType: 'job-queue-cleanup',
      concurrencyGroup: 'job-queue-cleanup',
      timeout: JOB_QUEUE_CLEANUP_JOB_TIMEOUT_SEC,
      priority,
      args: {},
    });
    log.info('enqueued job-queue-cleanup job');
  } catch (error) {
    Sentry.captureException(error);
    log.error('failed to enqueue job-queue-cleanup job', error);
    throw error;
  } finally {
    await queue.destroy();
    await dbAdapter.close();
  }
}
