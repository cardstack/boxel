// The reconcile pass: it compares a realm's `realm_file_meta` with the path
// state realm-historian has recorded, and records what a lost journal row
// left behind as `Unattributed changes` by `boxel-system`.
//
// The realm server updates a write's file meta and appends its event in one
// transaction, and only the event's insert can fail on its own. So one
// statement, and so one snapshot, merges the file meta with the path state,
// leaving out the paths with an event after the realm's cursor: their events
// record them, whether those events have been read or are still above the
// visibility horizon. A write whose transaction is still open shows in
// neither.
//
// A path left over is recorded only when the disk agrees with its file meta
// and differs from its path state: a file whose fingerprint equals its
// file-meta hash, or a deletion with neither a file-meta row nor a file on
// disk. That is what a lost journal row leaves. Anything else is the sweep's
// (`sweeper.ts`): file meta an out-of-band edit left stale, and rows with no
// hash, which the indexer writes for the files it finds on disk. A mismatch
// that was checked and not recorded is remembered, by the two hashes it
// compared, so the pass doesn't read the file again until one of them
// changes.
//
// A realm whose recording is turned back on has `gap_pending` set, by a
// trigger, when it already has a HEAD: its writes while recording was off
// have no events, and neither do the events retention deleted unrecorded.
// The next pass records the difference as a gap revision, with a
// `Boxel-Gap: true` trailer, and clears the flag in the same transaction, or
// on its own when nothing differs. A gap pass checks every mismatch, the
// remembered ones too.
//
// The pass runs at startup and every 5 minutes per realm, in the realm's
// recorder queue, so the cursor and HEAD hold still under it. It is skipped
// while the realm has events in hand and tried again a second later; a realm
// that never has a second without one is warned of once an hour by the
// scheduler (`background.ts`), and the paths it keeps writing are recorded by
// their own events meanwhile.

import { performance } from 'node:perf_hooks';
import { logger, type DBAdapter } from '@cardstack/runtime-common';
import type { BackgroundKind } from './background.ts';
import { ObjectStore } from './git-objects.ts';
import {
  isSweptPath,
  sweepPath,
  type RecordedPath,
  type SweptChange,
} from './sweeper.ts';

const log = logger('realm-historian:reconciler');

export const DEFAULT_RECONCILE_EVERY_MS = 5 * 60_000;

export interface ReconcileKindOptions {
  db: DBAdapter;
  everyMs?: number;
  // As for a sweep (`WalkOptions`).
  sizeOnlyAboveBytes?: number;
  sizeOnlyThresholdBytes?: number;
}

// A path whose file meta and path state differ.
interface Mismatch {
  path: string;
  // The file-meta row's hash and size, or null without a row.
  meta: { contentHash: string; size: number | undefined } | null;
  recorded: RecordedPath | undefined;
}

export interface ReconcileResult {
  // The mismatches found, those whose files were read, and the changes
  // recorded.
  mismatches: number;
  checked: number;
  recorded: number;
  gap: boolean;
}

export function reconcileKind({
  db,
  everyMs = DEFAULT_RECONCILE_EVERY_MS,
  sizeOnlyAboveBytes,
  sizeOnlyThresholdBytes,
}: ReconcileKindOptions): BackgroundKind {
  // By realm id, the mismatches the last pass checked and left to the sweep,
  // each as the hashes it compared.
  let checkedByRealm = new Map<string, Map<string, string>>();
  return {
    name: 'reconcile',
    atStart: true,
    everyMs,
    isDue: async (realm) => {
      let rows = await db.execute(
        `SELECT 1 FROM realm_history_state
         WHERE realm_id = $1 AND enabled AND status = 'ok' AND head IS NOT NULL`,
        { bind: [realm.id] },
      );
      return rows.length > 0;
    },
    run: async (realm, context) => {
      let started = performance.now();
      let [state] = await db.execute(
        `SELECT gap_pending FROM realm_history_state WHERE realm_id = $1`,
        { bind: [realm.id] },
      );
      let gap = Boolean(state?.gap_pending);
      let mismatches = await findMismatches(db, realm.id, realm.url);
      let before = gap
        ? new Map()
        : (checkedByRealm.get(realm.id) ?? new Map());
      let checked = new Map<string, string>();
      let store = new ObjectStore(context.gitDir);
      let changes: SweptChange[] = [];
      let read = 0;
      for (let mismatch of mismatches) {
        context.signal.throwIfAborted();
        let key = mismatchKey(mismatch);
        if (before.get(mismatch.path) === key) {
          checked.set(mismatch.path, key);
          continue;
        }
        read++;
        let change = await lostWrite(mismatch, {
          directory: realm.directory,
          store,
          sizeOnlyAboveBytes,
          sizeOnlyThresholdBytes,
        });
        if (change) {
          changes.push(change);
        } else {
          checked.set(mismatch.path, key);
        }
      }
      context.signal.throwIfAborted();
      checkedByRealm.set(realm.id, checked);
      let outcome =
        changes.length > 0 || gap
          ? await context.recordUnattributed(changes, { gap })
          : { outcome: 'unchanged' as const };
      log.info(
        `reconciled ${realm.url} in ${Math.round(performance.now() - started)}ms: ${mismatches.length} mismatch(es), ${read} read, ${outcome.outcome === 'recorded' ? `${changes.length} recorded in ${outcome.revision}` : outcome.outcome === 'stale' ? 'HEAD moved under the pass, recorded nothing' : 'nothing recorded'}${gap ? ', a gap pass' : ''}`,
      );
      if (outcome.outcome === 'stale') {
        // The next pass compares the disk with the new HEAD.
        checkedByRealm.delete(realm.id);
        return { againAfterMs: 1000 };
      }
      return undefined;
    },
  };
}

// The realm's mismatches between file meta and path state, by path, leaving
// out the paths with an event after the cursor, a file-meta row with no
// hash, and the paths history doesn't record. One statement, so the file
// meta, the path state, the cursor and the journal are read from one
// snapshot.
async function findMismatches(
  db: DBAdapter,
  realmId: string,
  realmURL: string,
): Promise<Mismatch[]> {
  let rows = await db.execute(
    `WITH state AS (
       SELECT cursor_xid, cursor_seq FROM realm_history_state
       WHERE realm_id = $1
     ), meta AS (
       SELECT file_path AS path, content_hash, content_size
       FROM realm_file_meta WHERE realm_url = $2
     ), recorded AS (
       SELECT path, content_hash, size, object_id
       FROM realm_history_path_state WHERE realm_id = $1
     ), pending AS (
       SELECT DISTINCT paths.path
       FROM state, realm_change_events events
       JOIN realm_change_event_paths paths
         ON paths.realm_id = events.realm_id AND paths.seq = events.seq
       WHERE events.realm_id = $1
         AND (events.xid, events.seq) > (state.cursor_xid, state.cursor_seq)
     )
     SELECT COALESCE(meta.path, recorded.path) AS path,
            meta.path IS NOT NULL AS has_meta, meta.content_hash AS meta_hash,
            meta.content_size::text AS meta_size,
            recorded.content_hash AS recorded_hash,
            recorded.size::text AS recorded_size, recorded.object_id
     FROM meta FULL JOIN recorded ON recorded.path = meta.path
     WHERE (meta.path IS NULL OR meta.content_hash IS NOT NULL)
       AND (meta.path IS NULL OR recorded.path IS NULL
            OR meta.content_hash <> recorded.content_hash
            OR meta.content_size <> recorded.size)
       AND NOT EXISTS (
         SELECT 1 FROM pending
         WHERE pending.path = COALESCE(meta.path, recorded.path)
       )
     ORDER BY 1`,
    { bind: [realmId, realmURL] },
  );
  return rows
    .map((row) => ({
      path: row.path as string,
      meta: row.has_meta
        ? {
            contentHash: row.meta_hash as string,
            size: row.meta_size == null ? undefined : Number(row.meta_size),
          }
        : null,
      recorded:
        row.recorded_hash == null
          ? undefined
          : {
              contentHash: row.recorded_hash as string,
              size: Number(row.recorded_size),
              objectId: row.object_id as string,
            },
    }))
    .filter(({ path }) => isSweptPath(path));
}

function mismatchKey({ meta, recorded }: Mismatch): string {
  return `${meta ? `${meta.contentHash}:${meta.size ?? ''}` : '-'} ${recorded ? `${recorded.contentHash}:${recorded.size}` : '-'}`;
}

// The change a lost journal row left at the path, when the disk agrees with
// the file meta and differs from the path state; undefined otherwise.
async function lostWrite(
  { path, meta, recorded }: Mismatch,
  options: {
    directory: string;
    store: ObjectStore;
    sizeOnlyAboveBytes?: number;
    sizeOnlyThresholdBytes?: number;
  },
): Promise<SweptChange | undefined> {
  let swept = await sweepPath({ ...options, path, known: recorded });
  if (!meta) {
    return swept.present ? undefined : { path, entry: null };
  }
  let { change } = swept;
  if (
    change?.entry &&
    change.fingerprint === meta.contentHash &&
    (meta.size === undefined || change.size === meta.size)
  ) {
    return change;
  }
  return undefined;
}
