// Journal retention: keeps the change journal bounded by deleting the
// events older than the retention period that nothing needs any more, with
// their path rows, in batches.
//
// An event can be deleted once its realm's cursor has passed it, or when its
// realm doesn't record: recording off, published, or gone from the registry.
// An enabled realm's unrecorded events are never deleted, a stalled realm's
// included, which the restore runbook replays. A disabled realm's backlog
// that expires is how a realm's events are deleted before they are recorded;
// turning its recording back on marks the gap (`reconciler.ts`). A
// `delete-realm` event stays while its realm still has a state row, since
// the task removes a deleted realm's history only on the strength of that
// event (`deletion.ts`). A recorder that starts reads events below its
// cursor too, to learn which superseded writes are settled; it counts a
// revision whose events are gone as settled, and its HEAD check moves past
// revisions whose events are gone (`recorder.ts`).
//
// One task runs retention, the holder of shard 0. Each batch's transaction
// checks that lease, so a task that has lost it deletes nothing more. A
// batch reads only the events below the first unexpired one, which the
// primary key finds by reading the expired ones, so a batch that comes up
// short, as every run's last does, doesn't read the rest of the journal. An
// expired event above that one waits for a later run.

import { logger, param, type DBAdapter } from '@cardstack/runtime-common';
import { checkLease } from './lease.ts';
import { emitRealmHistory, msSince } from './telemetry.ts';

const log = logger('realm-historian:journal-retention');

// Provisional, pending production measurements of journal growth.
export const DEFAULT_JOURNAL_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const DEFAULT_RETENTION_EVERY_MS = 60 * 60_000;
const DEFAULT_BATCH_SIZE = 1000;

// The shard whose holder runs retention.
export const RETENTION_SHARD = 0;

export interface JournalRetentionOptions {
  db: DBAdapter;
  holder: string;
  retentionMs?: number;
  batchSize?: number;
  signal?: AbortSignal;
  // Called after each batch, for the task's health check.
  beat?: () => void;
}

// Deletes the expired events nothing needs, a batch at a time, until a batch
// comes up short. Resolves with the number of events deleted. Throws
// `LeaseLostError` when the task no longer holds shard 0.
export async function expireJournal({
  db,
  holder,
  retentionMs = DEFAULT_JOURNAL_RETENTION_MS,
  batchSize = DEFAULT_BATCH_SIZE,
  signal,
  beat,
}: JournalRetentionOptions): Promise<number> {
  let started = performance.now();
  let deleted = 0;
  for (;;) {
    signal?.throwIfAborted();
    let count = await db.withTransaction(async (query) => {
      await checkLease(query, RETENTION_SHARD, holder);
      let rows = await query([
        `WITH cutoff AS (
           SELECT now() -`,
        param(retentionMs),
        `::float8 * interval '1 millisecond' AS at
         ), bound AS (
           SELECT COALESCE(
             (SELECT seq FROM realm_change_events, cutoff
              WHERE occurred_at >= cutoff.at ORDER BY seq LIMIT 1),
             9223372036854775807) AS seq
         ), expired AS (
           SELECT events.seq
           FROM realm_change_events events
           CROSS JOIN cutoff
           CROSS JOIN bound
           LEFT JOIN realm_history_state state
             ON state.realm_id = events.realm_id
           LEFT JOIN realm_registry registry ON registry.id = events.realm_id
           WHERE events.seq < bound.seq
             AND events.occurred_at < cutoff.at
             AND (state.realm_id IS NULL
                  OR NOT state.enabled
                  OR registry.id IS NULL
                  OR registry.kind = 'published'
                  OR (events.xid, events.seq)
                     <= (state.cursor_xid, state.cursor_seq))
             AND NOT (events.intent->>'kind' IS NOT DISTINCT FROM 'delete-realm'
                      AND state.realm_id IS NOT NULL)
           ORDER BY events.seq
           LIMIT`,
        param(batchSize),
        `), paths AS (
           DELETE FROM realm_change_event_paths paths
           USING expired WHERE paths.seq = expired.seq
         )
         DELETE FROM realm_change_events events
         USING expired WHERE events.seq = expired.seq
         RETURNING events.seq`,
      ]);
      return rows.length;
    });
    deleted += count;
    beat?.();
    if (count < batchSize) {
      break;
    }
  }
  if (deleted > 0) {
    log.info(`deleted ${deleted} expired journal event(s)`);
  }
  emitRealmHistory({
    kind: 'retention',
    deleted,
    durationMs: msSince(started),
  });
  return deleted;
}
