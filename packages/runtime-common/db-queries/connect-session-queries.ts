import type { DBAdapter } from '../db.ts';
import { dbAdapterQuerier, param, query } from '../expression.ts';
import {
  CONNECT_RENEWAL_GRACE_SEC,
  CONNECT_RENEWAL_LIMIT_DAYS,
} from '../connect-session.ts';

// The rows behind Boxel Connect (ADR 052): `realm_connections`, one per
// visitor, realm, host URL and device, `realm_connect_codes`, the single-use
// codes a site exchanges for a connect session, and `realm_connect_consents`,
// the visitor's remembered consent for a site and its workspace.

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
    `, previous_jti = NULL, previous_jti_rotated_at = NULL`,
    `WHERE ended_at IS NULL AND id =`,
    param(connection),
    `RETURNING id`,
  ]);
  return rows.length > 0;
}

// The reasons a connection ends that also clear the visitor's consent for its
// site: the visitor disconnected, or the session was reused, which means
// someone else holds a copy and must not be able to connect again without the
// visitor. A connection that ends for the 30 days running out is not among
// them: the visitor signs in again and is not asked to consent again.
const CONSENT_CLEARING_REASONS = ['disconnected', 'reused'];

// Ends a live connection of this user's in `realmURL`. Answers whether a row
// was ended. For a reason in `CONSENT_CLEARING_REASONS`, the visitor's consent
// for the connection's site and realm is cleared in the same statement.
export async function endConnection(
  dbAdapter: DBAdapter,
  {
    connection,
    user,
    realmURL,
    reason,
  }: { connection: string; user: string; realmURL: string; reason: string },
): Promise<boolean> {
  let clears = CONSENT_CLEARING_REASONS.includes(reason);
  // Every writer of these two tables takes the consent row before the
  // connection row, so none can wait on the other's lock. Issuing a code locks
  // the consent and then writes the connection, and turning a host URL's
  // switch off clears the consents before ending the connections. A
  // transaction of its own (the lock key is only this connection's, so no
  // other writer waits on it) holds the consent while the statement below
  // ends the connection.
  return await dbAdapter.withWriteLock(
    `connect-end:${connection}`,
    async (txQuerier) => {
      let q = txQuerier ?? dbAdapterQuerier(dbAdapter);
      if (clears) {
        await q([
          `SELECT 1 FROM realm_connect_consents k JOIN realm_connections c`,
          `ON k.user_id = c.user_id AND k.realm_url = c.realm_url`,
          `AND k.host_url_id = c.host_url_id`,
          `WHERE c.id =`,
          param(connection),
          `AND k.cleared_at IS NULL FOR UPDATE OF k`,
        ]);
      }
      let rows = await q([
        `WITH ended AS (UPDATE realm_connections SET ended_at = now(), ended_reason =`,
        param(reason),
        `WHERE ended_at IS NULL AND id =`,
        param(connection),
        `AND user_id =`,
        param(user),
        `AND realm_url =`,
        param(withSlash(realmURL)),
        `RETURNING id, user_id, realm_url, host_url_id)`,
        ...(clears
          ? [
              `, cleared AS (UPDATE realm_connect_consents k SET cleared_at = now()`,
              `FROM ended e WHERE k.cleared_at IS NULL AND k.user_id = e.user_id`,
              `AND k.realm_url = e.realm_url AND k.host_url_id = e.host_url_id`,
              `RETURNING k.user_id)`,
            ]
          : []),
        `SELECT id FROM ended`,
      ]);
      return rows.length > 0;
    },
  );
}

export type RenewalOutcome =
  // The presented session was the current one, and `jti` replaced it.
  | { outcome: 'renewed'; jti: string }
  // The presented session was replaced moments ago: `jti` is the session that
  // replaced it, which no one has renewed yet.
  | { outcome: 'raced'; jti: string }
  // The visitor last signed in on the secure origin too long ago.
  | { outcome: 'sign-in-again' }
  // The presented session was already renewed, so the connection is now ended.
  | { outcome: 'reused' }
  // The connection is gone, or has ended.
  | { outcome: 'ended' };

// Renews the connection's session: `jti` replaces `presentedJti` when that is
// the current session and the visitor last signed in within the renewal limit.
// A session that was replaced within the grace, and whose successor has not
// itself been renewed, is given that successor. Presenting a replaced session
// any other time ends the connection as `reused`, since someone else holds a
// copy. Nothing here looks at the visitor's sign-in on the secure origin: the
// row is what is checked.
export async function renewConnection(
  dbAdapter: DBAdapter,
  {
    connection,
    user,
    realmURL,
    presentedJti,
    jti,
  }: {
    connection: string;
    user: string;
    realmURL: string;
    presentedJti: string;
    jti: string;
  },
): Promise<RenewalOutcome> {
  let identity = [
    `c.id =`,
    param(connection),
    `AND c.user_id =`,
    param(user),
    `AND c.realm_url =`,
    param(withSlash(realmURL)),
  ];
  // One statement, so two renewals of the same session can't both win.
  let renewed = await query(dbAdapter, [
    `UPDATE realm_connections c SET previous_jti = c.current_jti,`,
    `previous_jti_rotated_at = now(), current_jti =`,
    param(jti),
    `, current_jti_issued_at = now(), last_renewed_at = now()`,
    `FROM realm_host_urls h`,
    `WHERE h.id = c.host_url_id AND h.connect_enabled AND c.ended_at IS NULL`,
    `AND c.current_jti =`,
    param(presentedJti),
    `AND c.last_signed_in_at > now() - (`,
    param(CONNECT_RENEWAL_LIMIT_DAYS),
    `::int * interval '1 day') AND`,
    ...identity,
    `RETURNING c.id`,
  ]);
  if (renewed.length > 0) {
    return { outcome: 'renewed', jti };
  }
  let [row] = (await query(dbAdapter, [
    `SELECT c.ended_at, c.current_jti, c.previous_jti, h.connect_enabled,`,
    `c.last_signed_in_at > now() - (`,
    param(CONNECT_RENEWAL_LIMIT_DAYS),
    `::int * interval '1 day') AS within_limit,`,
    `c.previous_jti_rotated_at > now() - (`,
    param(CONNECT_RENEWAL_GRACE_SEC),
    `::int * interval '1 second') AS within_grace`,
    `FROM realm_connections c`,
    `LEFT JOIN realm_host_urls h ON h.id = c.host_url_id`,
    `WHERE`,
    ...identity,
  ])) as {
    ended_at: unknown;
    current_jti: string | null;
    previous_jti: string | null;
    connect_enabled: boolean | null;
    within_limit: boolean | null;
    within_grace: boolean | null;
  }[];
  if (!row || row.ended_at != null || row.connect_enabled !== true) {
    return { outcome: 'ended' };
  }
  if (row.current_jti === presentedJti) {
    // Current, and refused above only for the renewal limit.
    return { outcome: 'sign-in-again' };
  }
  if (row.previous_jti === presentedJti && row.current_jti) {
    if (row.within_grace === true && row.within_limit === true) {
      return { outcome: 'raced', jti: row.current_jti };
    }
    if (row.within_grace === true) {
      return { outcome: 'sign-in-again' };
    }
  }
  await endConnection(dbAdapter, {
    connection,
    user,
    realmURL,
    reason: 'reused',
  });
  return { outcome: 'reused' };
}
