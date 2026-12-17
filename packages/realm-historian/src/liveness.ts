// Liveness read from Postgres, so a person can judge whether recording
// works even when no realm-historian process is running to say so. The
// README quotes both queries, and a test checks that they match.

import type { DBAdapter } from '@cardstack/runtime-common';

// One row per shard, 0 to `$1 - 1`, saying who holds its lease, if anyone.
// A shard whose lease expired has `holder` null: its realms aren't recorded.
export const SHARD_LEASES_SQL = `SELECT candidate.shard::text AS shard,
       lease.holder,
       lease.expires_at
FROM generate_series(0, $1::int - 1) AS candidate(shard)
LEFT JOIN realm_historian_leases lease
  ON lease.shard = candidate.shard::text AND lease.expires_at > now()
ORDER BY candidate.shard`;

// One row per recorded realm with events its history doesn't hold yet:
// how many, and how long ago the oldest happened. `scope` narrows the realms.
const unrecordedEventsSql = (
  scope: string,
) => `SELECT state.realm_id::text AS realm_id,
       registry.url,
       count(*)::int AS events,
       (extract(epoch FROM now() - min(events.occurred_at)) * 1000)::float8
         AS oldest_unrecorded_ms
FROM realm_history_state state
JOIN realm_registry registry ON registry.id = state.realm_id
JOIN realm_change_events events
  ON events.realm_id = state.realm_id
 AND (events.xid, events.seq) > (state.cursor_xid, state.cursor_seq)
WHERE ${scope}state.enabled AND registry.kind <> 'published'
GROUP BY state.realm_id, registry.url
ORDER BY oldest_unrecorded_ms DESC`;
export const UNRECORDED_EVENTS_SQL = unrecordedEventsSql('');

export interface ShardLease {
  shard: number;
  holder: string | null;
}

export async function shardLeases(
  db: DBAdapter,
  shardCount: number,
): Promise<ShardLease[]> {
  let rows = await db.execute(SHARD_LEASES_SQL, { bind: [shardCount] });
  return rows.map((row) => ({
    shard: Number(row.shard),
    holder: (row.holder as string | null) ?? null,
  }));
}

export interface UnrecordedEvents {
  realmId: string;
  url: string;
  events: number;
  oldestUnrecordedMs: number;
}

// Of every recorded realm, or of `realmIds`, so a task reads only its own.
export async function unrecordedEvents(
  db: DBAdapter,
  realmIds?: string[],
): Promise<UnrecordedEvents[]> {
  let rows = realmIds
    ? await db.execute(
        unrecordedEventsSql('state.realm_id = ANY($1::uuid[]) AND '),
        { bind: [realmIds] },
      )
    : await db.execute(UNRECORDED_EVENTS_SQL);
  return rows.map((row) => ({
    realmId: row.realm_id as string,
    url: row.url as string,
    events: Number(row.events),
    oldestUnrecordedMs: Math.round(Number(row.oldest_unrecorded_ms)),
  }));
}

// How long the oldest transaction that holds back the visibility horizon
// (`consumer.ts`), one with a transaction id, has been open; 0 when none
// has. The consumer reads no event above the horizon, so every event a later
// transaction writes waits for it.
export async function horizonAgeMs(db: DBAdapter): Promise<number> {
  let [row] = await db.execute(
    `SELECT COALESCE(
              (extract(epoch FROM now() - min(xact_start)) * 1000)::float8, 0)
              AS age_ms
     FROM pg_stat_activity
     WHERE backend_xid IS NOT NULL AND pid <> pg_backend_pid()`,
  );
  return Math.max(0, Math.round(Number(row.age_ms)));
}
