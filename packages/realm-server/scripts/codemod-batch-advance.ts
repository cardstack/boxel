import '../instrument.ts';
import '../setup-logger.ts'; // This should be first
import { logger } from '@cardstack/runtime-common';
import { enqueueCodemodBatchAdvance } from '@cardstack/runtime-common/jobs/codemod-batch';
import { PgAdapter, PgQueuePublisher } from '@cardstack/postgres';
import * as Sentry from '@sentry/node';

const log = logger('codemod-batch-advance');

// Enqueues an advance of the open codemod batch, when there is one (see
// `codemodBatchAdvance`).
export async function enqueueCodemodBatchAdvanceIfOpen({
  migrateDB,
}: {
  migrateDB?: boolean;
} = {}) {
  let dbAdapter = new PgAdapter({ autoMigrate: migrateDB || undefined });
  let queue = new PgQueuePublisher(dbAdapter);

  try {
    let open = await dbAdapter.execute(
      'SELECT 1 FROM codemod_batches WHERE finished_at IS NULL LIMIT 1',
    );
    if (open.length === 0) {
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
