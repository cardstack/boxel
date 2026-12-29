// How far realm-historian has recorded a realm, read from the change journal
// by the realm server for its history operations: the realm's cursor, and the
// writes the journal holds after it. A history response carries both, so a
// caller can tell a write that hasn't been recorded yet from one that never
// happened.
//
// Postgres only. The in-browser realm records no history, and its history
// operations answer `history-unavailable` before anything here is asked.

import { param, query, type Expression } from './expression.ts';
import type { DBAdapter } from './db.ts';
import type { PendingWrite, WriteChannel } from './realm-history.ts';

// The most pending writes one response lists. A realm whose recording has
// stalled can hold many more, and `pendingTruncated` says so.
export const MAX_PENDING_WRITES = 500;

// A path filter for the pending writes: a file, a directory ending in `/`, or
// `''` for the whole realm, relative to the realm's root.
export interface RecordingStatus {
  // The realm's `realm_registry` id, which keys its repo.
  realmId: string;
  // The journal sequence number of the last write recorded, 0 before any.
  recordedThrough: number;
  // The writes under the path the journal holds after the cursor, oldest
  // first, each with only its paths under the filter.
  pending: PendingWrite[];
  pendingTruncated?: true;
}

// The realm's id and its recording status for writes under `path`, or
// undefined for a realm the registry holds no recording state for: one whose
// history was never turned on.
export async function readRecordingStatus(
  dbAdapter: DBAdapter,
  realmURL: string,
  path: string,
): Promise<RecordingStatus | undefined> {
  let [state] = await query(dbAdapter, [
    'SELECT registry.id::text AS realm_id, state.cursor_seq',
    'FROM realm_registry registry',
    'JOIN realm_history_state state ON state.realm_id = registry.id',
    'WHERE registry.url =',
    param(realmURL),
  ]);
  if (!state) {
    return undefined;
  }
  let realmId = String(state.realm_id);
  // After the cursor in the order realm-historian records in, `(xid, seq)`,
  // so a write whose transaction began before the cursor's but committed
  // after it is still pending.
  let rows = await query(dbAdapter, [
    'SELECT event.seq, event.author, event.channel, event.correlation_id,',
    'event.occurred_at,',
    'array_remove(array_agg(paths.path ORDER BY paths.path), NULL) AS paths',
    'FROM realm_change_events event',
    'JOIN realm_history_state state ON state.realm_id = event.realm_id',
    path === '' ? 'LEFT JOIN' : 'JOIN',
    'realm_change_event_paths paths',
    'ON paths.realm_id = event.realm_id AND paths.seq = event.seq',
    ...pathCondition(path),
    'WHERE event.realm_id =',
    param(realmId),
    '::uuid',
    'AND (event.xid, event.seq) > (state.cursor_xid, state.cursor_seq)',
    'GROUP BY event.seq',
    'ORDER BY event.seq',
    'LIMIT',
    param(MAX_PENDING_WRITES + 1),
  ]);
  let pending = rows.slice(0, MAX_PENDING_WRITES).map(
    (row): PendingWrite => ({
      seq: Number(row.seq),
      author: String(row.author),
      channel: String(row.channel) as WriteChannel,
      ...(row.correlation_id
        ? { correlationId: String(row.correlation_id) }
        : {}),
      occurredAt: new Date(row.occurred_at as string).toISOString(),
      paths: (row.paths as string[] | null) ?? [],
    }),
  );
  return {
    realmId,
    recordedThrough: Number(state.cursor_seq),
    pending,
    ...(rows.length > MAX_PENDING_WRITES
      ? { pendingTruncated: true as const }
      : {}),
  };
}

// The join's condition on the event's paths: none for the whole realm, the
// path itself for a file, and everything under it for a directory. A
// directory's prefix is matched literally, with `LIKE`'s own characters
// escaped, and is served by `realm_change_event_paths_prefix_idx`.
function pathCondition(path: string): Expression {
  if (path === '') {
    return [];
  }
  if (!path.endsWith('/')) {
    return ['AND paths.path =', param(path)];
  }
  let escaped = path.replace(/[\\%_]/g, (character) => `\\${character}`);
  return ['AND paths.path LIKE', param(`${escaped}%`), "ESCAPE '\\'"];
}
