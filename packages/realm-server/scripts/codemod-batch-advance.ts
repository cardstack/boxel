import '../instrument.ts';
import '../setup-logger.ts'; // This should be first
import { logger } from '@cardstack/runtime-common';
import {
  COMMITS_WITHOUT_REVISION,
  enqueueCodemodBatchAdvance,
  PUT_BACKS_NOT_RECORDED,
} from '@cardstack/runtime-common/jobs/codemod-batch';
import { PgAdapter, PgQueuePublisher } from '@cardstack/postgres';
import * as Sentry from '@sentry/node';

const log = logger('codemod-batch-advance');

// Enqueues an advance when a codemod batch is open, a commit's revision is
// still to be recorded, or an owner has put back a file the codemod converted
// (see `codemodBatchAdvance`).
export async function enqueueCodemodBatchAdvanceIfNeeded({
  migrateDB,
}: {
  migrateDB?: boolean;
} = {}) {
  let dbAdapter = new PgAdapter({ autoMigrate: migrateDB || undefined });
  let queue = new PgQueuePublisher(dbAdapter);

  try {
    let [{ needed }] = await dbAdapter.execute(
      `SELECT EXISTS (SELECT 1 FROM codemod_batches WHERE finished_at IS NULL)
           OR EXISTS (${COMMITS_WITHOUT_REVISION})
           OR EXISTS (${PUT_BACKS_NOT_RECORDED}) AS needed`,
    );
    if (!needed) {
      return;
    }
    await enqueueCodemodBatchAdvance(queue);
    log.debug('enqueued codemod-batch-advance job');
  } catch (error) {
    Sentry.captureException(error);
    log.error('failed to enqueue codemod-batch-advance job', error);
    throw error;
  } finally {
    await queue.destroy();
    await dbAdapter.close();
  }
}
