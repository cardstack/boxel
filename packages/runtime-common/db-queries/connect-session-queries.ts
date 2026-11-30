import type { DBAdapter } from '../db.ts';
import { param, query } from '../expression.ts';

/**
 * Whether a connect session's connection is still live for `realmURL`: the row
 * exists for this user and realm, has not ended, and its host URL, still the
 * realm's and at the root of its host, has Connect on (ADR 052 §1.2).
 */
export async function isConnectionLive(
  dbAdapter: DBAdapter,
  {
    connectionId,
    user,
    realmURL,
  }: { connectionId: string; user: string; realmURL: string },
): Promise<boolean> {
  let withSlash = realmURL.endsWith('/') ? realmURL : `${realmURL}/`;
  let rows = await query(dbAdapter, [
    `SELECT 1 AS live FROM realm_connections c`,
    `JOIN realm_host_urls h ON h.id = c.host_url_id AND h.realm_id = c.realm_id`,
    `JOIN realm_registry r ON r.id = c.realm_id`,
    `WHERE c.id =`,
    param(connectionId),
    `AND c.user_id =`,
    param(user),
    `AND c.ended_at IS NULL AND h.connect_enabled AND h.path_prefix = '/'`,
    `AND r.url IN (`,
    param(withSlash),
    `,`,
    param(withSlash.slice(0, -1)),
    `)`,
  ]);
  return rows.length > 0;
}

/**
 * Ends a connection, when it is this user's and still live in `realmURL`'s
 * registry row. Answers whether a row was ended.
 */
export async function endConnection(
  dbAdapter: DBAdapter,
  {
    connectionId,
    user,
    realmURL,
  }: { connectionId: string; user: string; realmURL: string },
): Promise<boolean> {
  let withSlash = realmURL.endsWith('/') ? realmURL : `${realmURL}/`;
  let rows = await query(dbAdapter, [
    `UPDATE realm_connections SET ended_at = now()`,
    `WHERE ended_at IS NULL AND id =`,
    param(connectionId),
    `AND user_id =`,
    param(user),
    `AND realm_id IN (SELECT id FROM realm_registry WHERE url IN (`,
    param(withSlash),
    `,`,
    param(withSlash.slice(0, -1)),
    `))`,
    `RETURNING id`,
  ]);
  return rows.length > 0;
}
