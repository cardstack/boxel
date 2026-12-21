// The provider's OAuth grants, in `oauth_provider_grants` (ADR 021 §1.3): one
// for each consent, never merged into, widened or replaced by a later one.
//
// Boxel creates every grant itself, when a flow finishes (`finish.ts`), with
// the renewal choice its consent recorded and the expiry that choice sets
// (§1.9), in one statement. The library reads a grant through `GrantAdapter`
// (`adapter.ts`), and ends one only through `endGrant`.

import { randomBytes } from 'crypto';
import type { DBAdapter } from '@cardstack/runtime-common';
import { clientIdForLogs } from './client-metadata-document.ts';
import { isDynamicClientId } from './dynamic-client-id.ts';
import { logOAuthEvent, pseudonym, type Pseudonym } from './events.ts';

// How long a grant lasts from its consent: 30 days when the user chose to
// keep the connection, 60 minutes when not (ADR 021 §1.9).
export const RENEWING_GRANT_TTL_SECONDS = 30 * 24 * 60 * 60;
export const NON_RENEWING_GRANT_TTL_SECONDS = 60 * 60;

// Why a grant ended (`ended_reason`, ADR 021 §1.9): the user disconnected it,
// its client revoked one of its tokens, one of its codes or refresh tokens
// was used again, the user's OAuth grants were revoked with their sessions,
// or its code was exchanged from another network than the browser that
// allowed it (`network`, ADR 021 §1.7).
export type GrantEndReason =
  | 'user'
  | 'client'
  | 'reuse'
  | 'sessions-revoked'
  | 'network';

export interface NewGrant {
  // The user's internal ID (`users.id`), never their Matrix ID.
  userId: string;
  clientId: string;
  // Resource identifier to the scopes approved there.
  resources: Record<string, string[]>;
  renewing: boolean;
  // When the user consented, which is when the grant counts as created,
  // and what its expiry is measured from: a revocation between the consent
  // and the end of the flow covers the grant.
  consentedAt: Date;
  // The redirect URI the flow used, which Connected apps names a client that
  // registered itself by, as consent did (`app-name.ts`).
  redirectUri?: string;
}

// Stores a new grant and answers its ID. When the grant's client was
// registered by dynamic client registration and the daily cleanup has since
// deleted it (`cleanup.ts`), no grant is stored, and the answer is undefined.
// The check is a plain read, so a cleanup deleting the client at that moment
// can still let the grant through; the flow then fails where the library
// next looks the client up. The client counts as connected only once the
// grant's code is exchanged (`markGrantExchanged`).
export async function createGrant(
  dbAdapter: DBAdapter,
  { userId, clientId, resources, renewing, consentedAt, redirectUri }: NewGrant,
): Promise<string | undefined> {
  let id = randomBytes(32).toString('base64url');
  let rows = await dbAdapter.execute(
    `INSERT INTO oauth_provider_grants
       (id, user_id, client_id, resources, renewing, created_at, expires_at,
        redirect_uri)
       SELECT $1::varchar, $2::uuid, $3::varchar, $4::jsonb, $5::boolean,
              $6::timestamptz, $6::timestamptz + make_interval(secs => $7),
              $9::varchar
        WHERE NOT $8::boolean
           OR EXISTS (
                SELECT 1 FROM oauth_provider_dynamic_clients
                 WHERE client_id = $3::varchar
              )
       RETURNING id`,
    {
      bind: [
        id,
        userId,
        clientId,
        JSON.stringify(resources),
        renewing,
        consentedAt.toISOString(),
        renewing ? RENEWING_GRANT_TTL_SECONDS : NON_RENEWING_GRANT_TTL_SECONDS,
        isDynamicClientId(clientId),
        redirectUri ?? null,
      ],
    },
  );
  return rows.length > 0 ? id : undefined;
}

// Records that a grant connected its app: when a token its code exchange
// issued is stored (`exchanged_at`). A client
// registered by dynamic client registration is marked connected then too
// (`last_connected_at`), in the same statement, which the daily cleanup reads
// (`cleanup.ts`). A cleanup that reaches the client's row after that update
// re-checks the row and keeps it; one that reaches it first has already
// deleted it, and the update then changes nothing. Later stores find the
// grant already marked and change nothing.
export async function markGrantExchanged(
  dbAdapter: DBAdapter,
  grantId: string,
): Promise<void> {
  await dbAdapter.execute(
    `WITH exchanged AS (
       UPDATE oauth_provider_grants
          SET exchanged_at = now()
        WHERE id = $1 AND exchanged_at IS NULL
        RETURNING client_id
     )
     UPDATE oauth_provider_dynamic_clients
        SET last_connected_at = now()
      WHERE client_id IN (SELECT client_id FROM exchanged)`,
    { bind: [grantId] },
  );
}

// A condition on a grant aliased `g`: true when it connected its app, once its
// code was exchanged (`exchanged_at`). A grant with a token row counts too: a
// realm server still on the previous revision stores tokens without marking
// the exchange. A grant the user approved but whose code was never exchanged
// connected nothing.
export const EXCHANGED_GRANT = `(
  g.exchanged_at IS NOT NULL
  OR EXISTS (SELECT 1 FROM oauth_provider_tokens AS t WHERE t.grant_id = g.id)
)`;

// What a grant decides about the tokens issued from it: whether it renews,
// and when it expires (epoch seconds).
export interface GrantTerms {
  renewing: boolean;
  expiresAt: number;
}

// The terms of a user's grant, by its ID: undefined when no such grant is
// that user's. Whether the grant may still be used is `GrantAdapter`'s check.
export async function readGrantTerms(
  dbAdapter: DBAdapter,
  grantId: string,
  userId: string,
): Promise<GrantTerms | undefined> {
  let [row] = (await dbAdapter.execute(
    `SELECT renewing, floor(extract(epoch FROM expires_at)) AS expires
       FROM oauth_provider_grants
      WHERE id = $1 AND user_id::text = $2`,
    { bind: [grantId, userId] },
  )) as { renewing: boolean; expires: number | string }[];
  return row
    ? { renewing: row.renewing, expiresAt: Number(row.expires) }
    : undefined;
}

// Ends a grant, keeping its row with when and why (ADR 021 §1.2), and deletes
// its tokens. A grant ends once: a grant already ended keeps its first
// reason. Answers whether this call ended it.
//
// With an `owner` (the Matrix ID of the user asking, when the grant ID came
// from them), it ends only a grant of that user's that is still usable: not
// ended, not expired, and not covered by a revocation of their grants, which
// keeps its own reason. Any other grant is left exactly as it was, tokens and
// all, so a grant ID naming someone else's connection changes nothing.
//
// The tokens are deleted by a second statement, after the grant's row is
// updated, so that it sees a token whose store held the row while the update
// waited for it; one statement would read the tokens as they were when it
// began. Without an owner they are deleted whether or not this call ended the
// grant, since a grant someone else ended has none to keep. Both paths are one
// statement; an owner only narrows which grant it may end.
export async function endGrant(
  dbAdapter: DBAdapter,
  grantId: string,
  reason: GrantEndReason,
  { owner }: { owner?: string } = {},
): Promise<boolean> {
  let rows = (await dbAdapter.execute(
    `UPDATE oauth_provider_grants AS g
        SET ended_at = now(), ended_reason = $2
       FROM users AS u
      WHERE g.id = $1 AND u.id = g.user_id AND g.ended_at IS NULL
        ${owner === undefined ? '' : `AND u.matrix_user_id = $3 AND ${GRANT_USABLE}`}
      RETURNING g.client_id, g.user_id`,
    {
      bind: owner === undefined ? [grantId, reason] : [grantId, reason, owner],
    },
  )) as { client_id: string; user_id: string }[];
  let ended = rows.length > 0;
  // An owner's request that ended nothing leaves the tokens too: the grant
  // may be someone else's.
  if (ended || owner === undefined) {
    await dbAdapter.execute(
      `DELETE FROM oauth_provider_tokens WHERE grant_id = $1`,
      { bind: [grantId] },
    );
  }
  if (ended) {
    let client = clientIdForLogs(rows[0].client_id);
    logOAuthEvent(
      'info',
      {
        event: 'grant-ended',
        reason,
        client,
        grant: pseudonym(grantId),
        user: pseudonym(rows[0].user_id),
      },
      `grant ended: ${reason}, client ${client}`,
    );
  }
  return ended;
}

// A grant's client, as logs name it, and its user's pseudonym, whether or
// not the grant has ended. Undefined when there is no such grant or its row
// can't be read: an event never holds up the request it records.
export async function grantParties(
  dbAdapter: DBAdapter,
  grantId: string,
): Promise<{ client: string; user: Pseudonym } | undefined> {
  try {
    let [row] = (await dbAdapter.execute(
      `SELECT client_id, user_id FROM oauth_provider_grants WHERE id = $1`,
      { bind: [grantId] },
    )) as { client_id: string; user_id: string }[];
    return row
      ? { client: clientIdForLogs(row.client_id), user: pseudonym(row.user_id) }
      : undefined;
  } catch {
    return undefined;
  }
}

// Logs that a grant's spent code, or its used refresh token, came back
// (`reuse`), naming the grant's client and user, so an alert can tell one
// user's copied token from an app's bug across many users.
export async function logReuse(
  dbAdapter: DBAdapter,
  what: 'authorization code' | 'device code' | 'refresh token',
  grantId: string,
  network?: Pseudonym,
): Promise<void> {
  let parties = await grantParties(dbAdapter, grantId);
  logOAuthEvent(
    'info',
    { event: 'reuse', what, grant: pseudonym(grantId), ...parties, network },
    `${what} reused${parties ? `, client ${parties.client}` : ''}`,
  );
}

// Whether a grant, live or not, is the user's (by their Matrix ID).
export async function isUsersGrant(
  dbAdapter: DBAdapter,
  grantId: string,
  matrixUserId: string,
): Promise<boolean> {
  let rows = await dbAdapter.execute(
    `SELECT 1 FROM oauth_provider_grants AS g
       JOIN users AS u ON u.id = g.user_id
      WHERE g.id = $1 AND u.matrix_user_id = $2`,
    { bind: [grantId, matrixUserId] },
  );
  return rows.length > 0;
}

// Revokes a user's OAuth grants (ADR 021 §1.9): records the cutoff, so that
// any grant created at or before it is refused wherever it is next used, and
// ends every grant already created by then, in one statement, then deletes
// their tokens in a second, as `endGrant` does. The cutoff never moves
// earlier. `cutoff` is now unless given. A user with no row has no grant to
// revoke.
//
// Called on the first revocation after a password change, never on the
// later one that covers Matrix OpenID tokens, since an OpenID token can't
// create a grant. An operator's revocation of the user's sessions does the
// same with them, through `revokeUserSessionsAndOAuthGrants`.
export async function revokeUserOAuthGrants(
  dbAdapter: DBAdapter,
  matrixUserId: string,
  cutoff?: Date,
): Promise<number> {
  let rows = (await dbAdapter.execute(
    `WITH revoked AS (
       UPDATE users
          SET oauth_grants_revoked_at = GREATEST(
                oauth_grants_revoked_at,
                COALESCE($2::timestamptz, now())
              )
        WHERE matrix_user_id = $1
        RETURNING id, oauth_grants_revoked_at
     ), ended AS (
       UPDATE oauth_provider_grants AS g
          SET ended_at = now(), ended_reason = 'sessions-revoked'
         FROM revoked
        WHERE g.user_id = revoked.id
          AND g.ended_at IS NULL
          AND g.created_at <= revoked.oauth_grants_revoked_at
        RETURNING g.id, g.user_id
     )
     SELECT id, user_id FROM ended`,
    { bind: [matrixUserId, cutoff ? cutoff.toISOString() : null] },
  )) as { id: string; user_id: string }[];
  return await deleteRevokedGrantsTokens(
    dbAdapter,
    rows[0]?.user_id,
    rows.map(({ id }) => id),
  );
}

// An operator's revocation of a user's sessions (ADR 021 §1.9), which also
// revokes their OAuth grants as `revokeUserOAuthGrants` does. Both are
// recorded, and the grants ended, in one statement at one instant, so
// neither happens without the other. Like `revokeUserSessions`, it records
// the revocation for a user who has no row yet. Resolves to the sessions'
// revocation instant, in epoch seconds.
export async function revokeUserSessionsAndOAuthGrants(
  dbAdapter: DBAdapter,
  matrixUserId: string,
): Promise<number> {
  let [row] = (await dbAdapter.execute(
    `WITH revoked AS (
       INSERT INTO users
         (matrix_user_id, sessions_revoked_at, oauth_grants_revoked_at)
         VALUES ($1, EXTRACT(EPOCH FROM now())::bigint, now())
       ON CONFLICT (matrix_user_id) DO UPDATE
         SET sessions_revoked_at = EXCLUDED.sessions_revoked_at,
             oauth_grants_revoked_at = GREATEST(
               users.oauth_grants_revoked_at,
               EXCLUDED.oauth_grants_revoked_at
             )
       RETURNING id, sessions_revoked_at, oauth_grants_revoked_at
     ), ended AS (
       UPDATE oauth_provider_grants AS g
          SET ended_at = now(), ended_reason = 'sessions-revoked'
         FROM revoked
        WHERE g.user_id = revoked.id
          AND g.ended_at IS NULL
          AND g.created_at <= revoked.oauth_grants_revoked_at
        RETURNING g.id
     )
     SELECT revoked.id AS user_id,
            revoked.sessions_revoked_at,
            ARRAY(SELECT id FROM ended) AS ended
       FROM revoked`,
    { bind: [matrixUserId] },
  )) as {
    user_id: string;
    sessions_revoked_at: string | number;
    ended: string[];
  }[];
  if (row?.sessions_revoked_at == null) {
    throw new Error(
      `revokeUserSessionsAndOAuthGrants: failed to record revocation for matrix_user_id="${matrixUserId}"`,
    );
  }
  await deleteRevokedGrantsTokens(dbAdapter, row.user_id, row.ended);
  return Number(row.sessions_revoked_at);
}

// Deletes the tokens of grants a revocation ended, in a statement after the
// one that ended them, as `endGrant` does. `userId` is the user's
// `users.id`, as the revocation read it: undefined only when it ended no
// grant.
async function deleteRevokedGrantsTokens(
  dbAdapter: DBAdapter,
  userId: string | undefined,
  grantIds: string[],
): Promise<number> {
  if (grantIds.length > 0) {
    await dbAdapter.execute(
      `DELETE FROM oauth_provider_tokens WHERE grant_id = ANY($1::varchar[])`,
      { bind: [grantIds] },
    );
  }
  if (userId && grantIds.length > 0) {
    logOAuthEvent(
      'info',
      {
        event: 'grants-ended',
        reason: 'sessions-revoked',
        count: grantIds.length,
        user: pseudonym(userId),
      },
      `grants ended: sessions-revoked, ${grantIds.length}`,
    );
  }
  return grantIds.length;
}

// Deletes a grant no flow finished with. A grant that connected an app is
// ended instead, and kept until the daily cleanup deletes it 90 days after it
// ended (`cleanup.ts`).
export async function deleteGrant(
  dbAdapter: DBAdapter,
  id: string,
): Promise<void> {
  await dbAdapter.execute(`DELETE FROM oauth_provider_grants WHERE id = $1`, {
    bind: [id],
  });
}

// The grant checks (ADR 021 §1.5), shared by every place a grant is used:
// the token endpoint, on each code and refresh exchange (`GrantAdapter`), a
// resource's lookup of an access token (`lookup.ts`), and Connected apps'
// list and disconnect (`connections.ts`, `endGrant` with an owner), so they
// always agree. Each is written once, with the grant as `g` and its user as
// `u`. A query that acts on the result selects `GRANT_STATE_COLUMNS` and
// hands the row to `grantUsable`; one that only filters uses `GRANT_USABLE`.
const GRANT_ENDED = 'g.ended_at IS NOT NULL';
const GRANT_EXPIRED = 'g.expires_at <= now()';
const GRANT_REVOKED =
  'COALESCE(g.created_at <= u.oauth_grants_revoked_at, false)';

export const GRANT_STATE_COLUMNS = `${GRANT_ENDED} AS grant_ended,
       ${GRANT_EXPIRED} AS grant_expired,
       ${GRANT_REVOKED} AS grant_revoked`;

// The grant checks as a condition: the grant may still be used.
export const GRANT_USABLE = `NOT (${GRANT_ENDED}) AND NOT (${GRANT_EXPIRED})
       AND NOT (${GRANT_REVOKED})`;

export interface GrantState {
  grant_ended: boolean;
  grant_expired: boolean;
  // Created at or before the user's OAuth grants were last revoked.
  grant_revoked: boolean;
}

// Whether a grant may still be used: not ended, not expired, and created
// after the user's OAuth grants were last revoked. A grant the revocation
// covers but that hasn't ended (one whose consent came just before the
// revocation, and whose flow finished after it) is ended here, with reason
// `sessions-revoked`.
export async function grantUsable(
  dbAdapter: DBAdapter,
  grantId: string,
  state: GrantState,
): Promise<boolean> {
  if (state.grant_ended || state.grant_expired) {
    return false;
  }
  if (state.grant_revoked) {
    await endGrant(dbAdapter, grantId, 'sessions-revoked');
    return false;
  }
  return true;
}
