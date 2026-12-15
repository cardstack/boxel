import type { DBAdapter } from '../db.ts';
import { param, query } from '../expression.ts';

// The rows behind Boxel Connect (ADR 052): `realm_connections`, one per
// visitor, realm, host URL and device, and `realm_connect_codes`, the
// single-use codes a site exchanges for a connect session.

function withSlash(realmURL: string): string {
  return realmURL.endsWith('/') ? realmURL : `${realmURL}/`;
}

export interface ConnectionState {
  // The row has ended, or is gone (its host URL was deleted).
  ended: boolean;
  // The row's host URL still exists and has Connect on.
  connectOn: boolean;
  currentJti: string | null;
}

// A connection as a realm sees it when a connect session names it: the row
// for this user in `realmURL`, or undefined when there is none.
export async function connectionState(
  dbAdapter: DBAdapter,
  {
    connection,
    user,
    realmURL,
  }: { connection: string; user: string; realmURL: string },
): Promise<ConnectionState | undefined> {
  let [row] = (await query(dbAdapter, [
    `SELECT c.ended_at, c.current_jti, h.connect_enabled`,
    `FROM realm_connections c`,
    `LEFT JOIN realm_host_urls h ON h.id = c.host_url_id`,
    `WHERE c.id =`,
    param(connection),
    `AND c.user_id =`,
    param(user),
    `AND c.realm_url =`,
    param(withSlash(realmURL)),
  ])) as {
    ended_at: unknown;
    current_jti: string | null;
    connect_enabled: boolean | null;
  }[];
  if (!row) {
    return undefined;
  }
  return {
    ended: row.ended_at != null,
    connectOn: row.connect_enabled === true,
    currentJti: row.current_jti,
  };
}

// What spending a connect code yields: the connection it was issued for, the
// visitor, and what the code was bound to when it was issued.
export interface SpentConnectCode {
  connection: string;
  user: string;
  nonceHash: string;
  origin: string;
}

// Spends a connect code issued for a connection in `realmURL` whose row is
// live and whose host URL still has Connect on. The code is spent whatever
// the caller then makes of the nonce and origin, so a code is tried once.
export async function spendConnectCode(
  dbAdapter: DBAdapter,
  { codeHash, realmURL }: { codeHash: string; realmURL: string },
): Promise<SpentConnectCode | undefined> {
  let [row] = (await query(dbAdapter, [
    `UPDATE realm_connect_codes k SET used_at = now()`,
    `FROM realm_connections c JOIN realm_host_urls h ON h.id = c.host_url_id`,
    `WHERE k.code_hash =`,
    param(codeHash),
    `AND k.used_at IS NULL AND k.expires_at > now()`,
    `AND c.id = k.connection_id AND c.ended_at IS NULL AND h.connect_enabled`,
    `AND c.realm_url =`,
    param(withSlash(realmURL)),
    `RETURNING k.connection_id, c.user_id, k.nonce_hash, k.origin`,
  ])) as {
    connection_id: string;
    user_id: string;
    nonce_hash: string;
    origin: string;
  }[];
  return row
    ? {
        connection: row.connection_id,
        user: row.user_id,
        nonceHash: row.nonce_hash,
        origin: row.origin,
      }
    : undefined;
}

// Makes `jti` the connection's current session. Answers false when the row
// ended in the meantime.
export async function setCurrentSession(
  dbAdapter: DBAdapter,
  { connection, jti }: { connection: string; jti: string },
): Promise<boolean> {
  let rows = await query(dbAdapter, [
    `UPDATE realm_connections SET current_jti =`,
    param(jti),
    `, current_jti_issued_at = now(), last_signed_in_at = now()`,
    `WHERE ended_at IS NULL AND id =`,
    param(connection),
    `RETURNING id`,
  ]);
  return rows.length > 0;
}

// Ends a live connection of this user's in `realmURL`. Answers whether a row
// was ended.
export async function endConnection(
  dbAdapter: DBAdapter,
  {
    connection,
    user,
    realmURL,
    reason,
  }: { connection: string; user: string; realmURL: string; reason: string },
): Promise<boolean> {
  let rows = await query(dbAdapter, [
    `UPDATE realm_connections SET ended_at = now(), ended_reason =`,
    param(reason),
    `WHERE ended_at IS NULL AND id =`,
    param(connection),
    `AND user_id =`,
    param(user),
    `AND realm_url =`,
    param(withSlash(realmURL)),
    `RETURNING id`,
  ]);
  return rows.length > 0;
}
