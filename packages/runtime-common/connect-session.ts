/**
 * The connect session: what a site on a host URL holds once its visitor has
 * connected (ADR 052). The realm server mints one, on the secure origin's
 * `_secure-session/connect-session`, for the realm the host URL serves and no
 * other, and it names the connection row it was minted for.
 *
 * A realm accepts it only when it names that realm, its connection has not
 * ended, the connection's host URL still has Connect on, and the visitor's
 * sessions were not revoked after it was minted. It then judges the request as
 * the visitor's own session. It is signed under its own key
 * (`connectSessionSecret`) rather than the bare realm seed, so every verifier
 * of other sessions, and so every realm-server route, refuses it on its
 * signature.
 *
 * Deliberately a leaf module with no imports, so the realm and the realm
 * server can share it without pulling in the runtime-common barrel.
 */

export const CONNECT_SESSION_SCOPE = 'connect-session';

// A verifier refuses a session whose own `iat`/`exp` span more than this.
export const CONNECT_SESSION_LIFETIME_SEC = 60 * 60;

// How far ahead of a verifier's clock a session's `iat` may be.
export const CONNECT_SESSION_CLOCK_SKEW_SEC = 60;

// The realm route a site disconnects on, with the connect session itself.
export const CONNECT_SESSION_REALM_PATH = '_connect-session';

export interface ConnectSessionClaim {
  // The `realm_connections` id.
  id: string;
}

export function connectSessionSecret(realmSecretSeed: string): string {
  return `${realmSecretSeed}:${CONNECT_SESSION_SCOPE}`;
}

/**
 * Whether a token presents itself as a connect session, read from its payload
 * without verifying it. It decides only which key to verify the token against;
 * a token that lies about it fails that verification.
 */
export function presentsAsConnectSession(token: string): boolean {
  let payload = token.split('.')[1];
  if (!payload) {
    return false;
  }
  try {
    let claims = JSON.parse(
      atob(payload.replace(/-/g, '+').replace(/_/g, '/')),
    ) as unknown;
    return typeof claims === 'object' && claims !== null && 'connect' in claims;
  } catch {
    return false;
  }
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The claim of a verified connect session, when it is well formed, names
 * `realmURL`, and is within its lifetime as this verifier's clock sees it;
 * otherwise undefined. The caller still checks the connection row.
 */
export function acceptedConnectClaim(
  claims: { connect?: unknown; realm?: unknown; iat?: unknown; exp?: unknown },
  realmURL: string,
  nowSec = Math.floor(Date.now() / 1000),
): ConnectSessionClaim | undefined {
  let { connect, realm, iat, exp } = claims;
  if (
    typeof connect !== 'object' ||
    connect === null ||
    typeof realm !== 'string' ||
    typeof iat !== 'number' ||
    typeof exp !== 'number' ||
    exp - iat > CONNECT_SESSION_LIFETIME_SEC ||
    iat > nowSec + CONNECT_SESSION_CLOCK_SKEW_SEC ||
    exp <= nowSec
  ) {
    return undefined;
  }
  let { id } = connect as Record<string, unknown>;
  if (typeof id !== 'string' || !UUID_RE.test(id)) {
    return undefined;
  }
  if (withTrailingSlash(realm) !== withTrailingSlash(realmURL)) {
    return undefined;
  }
  return { id };
}

function withTrailingSlash(url: string): string {
  return url.endsWith('/') ? url : `${url}/`;
}
