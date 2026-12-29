import '../instrument.ts';
import '../setup-logger.ts'; // This should be first
import { logger } from '@cardstack/runtime-common';
import { enqueueFullReindexAdvance } from '@cardstack/runtime-common/jobs/full-reindex-advance';
import { PgAdapter, PgQueuePublisher } from '@cardstack/postgres';
import * as Sentry from '@sentry/node';

const log = logger('full-reindex-advance');

// Enqueues an advance of the open fleet sweeps, when there are any (see
// `advanceFullReindexSweeps`).
export async function enqueueFullReindexAdvanceIfSweeping({
  migrateDB,
}: {
  migrateDB?: boolean;
} = {}) {
  let dbAdapter = new PgAdapter({ autoMigrate: migrateDB || undefined });
  let queue = new PgQueuePublisher(dbAdapter);

  try {
    let open = await dbAdapter.execute(
      'SELECT 1 FROM full_reindex_sweeps WHERE finished_at IS NULL LIMIT 1',
    );
    if (open.length === 0) {
      return;
    }
    await enqueueFullReindexAdvance(queue, []);
    log.debug('enqueued full-reindex-advance job');
  } catch (error) {
    Sentry.captureException(error);
    log.error('failed to enqueue full-reindex-advance job', error);
    throw error;
  } finally {
    await queue.destroy();
    await dbAdapter.close();
  }
}
