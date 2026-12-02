// Removing a deleted realm's history: its repo, its `realm_history_state` row
// and its `realm_history_path_state` rows. There is no grace period and no
// soft delete; the history repo backups are the only way back.
//
// A history is removed only when two independent signals agree: the journal
// holds a `delete-realm` event for the realm's registry id, and no
// `realm_registry` row has that id. Either alone is not enough. A missing
// registry row can come from a migration, a test harness, or a registry
// rebuilt with new ids, none of which deletes a realm's history. An event
// whose realm still has its registry row didn't come from a delete that
// committed. Registry ids are never reused, so a realm re-created at the
// same URL, which gets a new id, can't keep an old history alive or be
// mistaken for the deleted one.
//
// The repo goes before the rows. A task that dies in between leaves a state
// row whose registry row is gone and whose `delete-realm` event is in the
// journal, which the next load of the realms finds and removes again. The
// other order would leave a repo that nothing points to.

import { stat, rm } from 'node:fs/promises';
import { logger, param, type DBAdapter } from '@cardstack/runtime-common';
import { checkLease } from './lease.ts';
import { repoPath } from './repo-format.ts';

const log = logger('realm-historian:deletion');

export interface RemoveHistoryOptions {
  db: DBAdapter;
  historyRoot: string;
  // This task, as the lease rows name it.
  holder: string;
  // The deleted realm's registry id and shard.
  realmId: string;
  shard: number;
  // Called once the realm is known to be deleted and before anything is
  // removed, to stop whatever records the realm, so nothing writes to the
  // repo or the rows after they go.
  beforeRemoval?: () => Promise<void>;
}

export type RemovalOutcome =
  // The repo and rows are gone, or there were none.
  | 'removed'
  // The realm still has its registry row; nothing was removed.
  | 'registered'
  // The repo couldn't be removed; the rows are kept, so a later load tries
  // again.
  | 'failed';

// Removes the realm's history once its registry row is gone. The caller has
// found the realm's `delete-realm` event. A failed query or a lost lease
// throws, and ends the task as it would a recorder's.
export async function removeRealmHistory({
  db,
  historyRoot,
  holder,
  realmId,
  shard,
  beforeRemoval,
}: RemoveHistoryOptions): Promise<RemovalOutcome> {
  let registered = await db.withTransaction(async (query) => {
    await checkLease(query, shard, holder);
    let rows = await query([
      'SELECT 1 FROM realm_registry WHERE id =',
      param(realmId),
    ]);
    return rows.length > 0;
  });
  if (registered) {
    log.error(
      `realm ${realmId} has a delete-realm event but is still in realm_registry, so its history is kept`,
    );
    return 'registered';
  }

  await beforeRemoval?.();

  let gitDir = repoPath(historyRoot, realmId);
  let hadRepo = await exists(gitDir);
  try {
    await rm(gitDir, { recursive: true, force: true });
  } catch (error) {
    log.error(
      `removing the history repo of deleted realm ${realmId} failed, so its state is kept for a later load to try again: ${String(error)}`,
    );
    return 'failed';
  }

  let hadState = await db.withTransaction(async (query) => {
    await checkLease(query, shard, holder);
    await query([
      'DELETE FROM realm_history_path_state WHERE realm_id =',
      param(realmId),
    ]);
    let rows = await query([
      'DELETE FROM realm_history_state WHERE realm_id =',
      param(realmId),
      'RETURNING realm_id',
    ]);
    return rows.length > 0;
  });
  if (hadRepo || hadState) {
    log.info(`removed the history of deleted realm ${realmId}`);
  }
  return 'removed';
}

// The realms with history state whose registry row is gone: `deleted` when
// the journal holds the realm's `delete-realm` event, so its history can be
// removed, and not when nothing says the realm was deleted, so it is kept.
// Both conditions are read in one statement, and the event commits with the
// registry row's deletion, so a realm deleted with its event appended shows
// as deleted here. That relies on the journal keeping a realm's
// `delete-realm` event for as long as the realm has a `realm_history_state`
// row: an expiry of journal rows must not delete it before then.
export async function findUnregisteredHistories(
  db: DBAdapter,
): Promise<{ realmId: string; deleted: boolean }[]> {
  let rows = await db.execute(
    `SELECT history.realm_id,
            EXISTS (
              SELECT 1 FROM realm_change_events event
              WHERE event.realm_id = history.realm_id
                AND event.intent->>'kind' = 'delete-realm'
            ) AS deleted
     FROM realm_history_state history
     WHERE NOT EXISTS (
       SELECT 1 FROM realm_registry registry
       WHERE registry.id = history.realm_id
     )
     ORDER BY history.realm_id`,
  );
  return rows.map((row) => ({
    realmId: row.realm_id as string,
    deleted: Boolean(row.deleted),
  }));
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
