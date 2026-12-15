/**
 * The connect session: what a site at its realm's canonical host URL holds
 * once its visitor has connected (ADR 052). The realm mints one when the site
 * exchanges a single-use connect code for it, and it is good for that realm
 * alone, as the visitor, while its connection row is live and names it as the
 * row's current session.
 *
 * It is signed under its own key (`connectSessionSecret`) rather than the bare
 * realm seed, so every verifier of other sessions, and so every realm-server
 * route, refuses it on its signature. Its `connection` claim is the marker a
 * verifier reads to pick that key.
 *
 * Deliberately a leaf module with no imports, so the realm and the realm
 * server can share it without pulling in the runtime-common barrel.
 */

export const CONNECT_SESSION_SCOPE = 'connect-session';

// How long a connect session lives. A verifier refuses one whose own
// `iat`/`exp` span more than this.
export const CONNECT_SESSION_LIFETIME_SEC = 60 * 60;

// How far ahead of a verifier's clock a session's `iat` may be.
export const CONNECT_SESSION_CLOCK_SKEW_SEC = 60;

// How long a connect code may wait to be exchanged.
export const CONNECT_CODE_LIFETIME_SEC = 60;

// The realm route a site exchanges a connect code on (POST), and disconnects
// on with the connect session itself (DELETE).
export const CONNECT_SESSION_REALM_PATH = '_connect-session';

// The realm route a site renews its connect session on (POST), presenting the
// session itself.
export const CONNECT_SESSION_RENEW_REALM_PATH = `${CONNECT_SESSION_REALM_PATH}/renew`;

// How long past its expiry a connect session may still be renewed.
export const CONNECT_RENEWAL_EXPIRED_WINDOW_SEC = 24 * 60 * 60;

// How long a connection renews after its visitor last signed in on the
// secure origin for the site.
export const CONNECT_RENEWAL_LIMIT_DAYS = 30;

// How long after a session was replaced it may be presented for renewal again
// and be given the same successor, for a tab that raced the one that renewed.
export const CONNECT_RENEWAL_GRACE_SEC = 30;

// The path on a site's origin, without its leading slash, where its host page
// takes a connect code from the address.
export const CONNECT_RETURN_PATH = '_boxel-connect/return';

// The error code of a 401 for a connect session the realm no longer accepts.
export const CONNECT_SESSION_DEAD = 'connect-session-dead';

// What a site tells its visitor once its session is dead: `sign-in-again`
// when the session merely expired, `signed-out` when its connection ended or
// the site's Connect switch is off.
export type ConnectStatus = 'sign-in-again' | 'signed-out';

export interface ConnectSessionClaims {
  user: string;
  realm: string;
  // The `realm_connections` id.
  connection: string;
  // Matched against the row's `current_jti`, so only the newest session a
  // connection minted is accepted.
  jti: string;
  iat: number;
  exp: number;
}

export function connectSessionSecret(realmSecretSeed: string): string {
  return `${realmSecretSeed}:${CONNECT_SESSION_SCOPE}`;
}

function payloadOf(token: string): Record<string, unknown> | undefined {
  let payload = token.split('.')[1];
  if (!payload) {
    return undefined;
  }
  try {
    let claims = JSON.parse(
      atob(payload.replace(/-/g, '+').replace(/_/g, '/')),
    ) as unknown;
    return typeof claims === 'object' && claims !== null
      ? (claims as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a token presents itself as a connect session, read from its payload
 * without verifying it. It decides only which key to verify the token against;
 * a token that lies about it fails that verification.
 */
export function presentsAsConnectSession(token: string): boolean {
  return typeof payloadOf(token)?.connection === 'string';
}

/**
 * The claims of a token presenting as a connect session, unverified, for a
 * route that must act on an expired one (disconnect) after checking its
 * signature itself.
 */
export function unverifiedConnectClaims(
  token: string,
): Record<string, unknown> | undefined {
  return payloadOf(token);
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The claims of a verified connect session when they are well formed, name
 * `realmURL`, and span no more than the session lifetime; otherwise
 * undefined. Expiry is the verifier's to check; the caller still checks the
 * connection row.
 */
export function acceptedConnectClaims(
  claims: Record<string, unknown>,
  realmURL: string,
  nowSec = Math.floor(Date.now() / 1000),
): ConnectSessionClaims | undefined {
  let { user, realm, connection, jti, iat, exp } = claims;
  if (
    typeof user !== 'string' ||
    typeof realm !== 'string' ||
    typeof connection !== 'string' ||
    !UUID_RE.test(connection) ||
    typeof jti !== 'string' ||
    !jti ||
    typeof iat !== 'number' ||
    typeof exp !== 'number' ||
    exp - iat > CONNECT_SESSION_LIFETIME_SEC ||
    iat > nowSec + CONNECT_SESSION_CLOCK_SKEW_SEC
  ) {
    return undefined;
  }
  if (withTrailingSlash(realm) !== withTrailingSlash(realmURL)) {
    return undefined;
  }
  return { user, realm, connection, jti, iat, exp };
}

function withTrailingSlash(url: string): string {
  return url.endsWith('/') ? url : `${url}/`;
}
