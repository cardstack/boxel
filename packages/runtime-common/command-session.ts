/**
 * The command session: what the tab of a command a user runs holds, one per
 * realm the command was given (ADR 026 §1.2). The tab runs whatever code the
 * command loads, so a session it holds must reach no further than the realms
 * the command was given, whatever else its user may do:
 *
 * - It is good in the one realm its `realm` claim names. A realm refuses one
 *   naming another realm, as it refuses a delegated session that does.
 * - It is signed under its own key (`commandSessionSecret`), so every verifier
 *   of ordinary sessions refuses it on its signature: it can't be exchanged
 *   for a session at `/_realm-auth` or used at any other realm-server route
 *   that acts as its user. It is accepted only where a verifier asks for it
 *   by name: a realm, and the federated endpoints.
 * - On the federated endpoints it reads its `commandSession.realms` as its
 *   user, and any other realm only as a caller who isn't signed in would.
 *   The tab sends one of its sessions with a request that names several of
 *   the command's realms, so each session names them all.
 *
 * Within its realm it is judged as an ordinary session: the user's
 * permissions there must still match its `permissions` claim.
 *
 * Deliberately a leaf module with no imports, so the realm, the realm server
 * and the host can share it without pulling in the runtime-common barrel.
 */

export const COMMAND_SESSION_SCOPE = 'command-session';

export interface CommandSessionClaim {
  // Every realm the command was given, each with a trailing slash.
  realms: string[];
}

/**
 * The signing key for this family: the realm secret seed under a
 * family-specific suffix, never the bare seed.
 */
export function commandSessionSecret(realmSecretSeed: string): string {
  return `${realmSecretSeed}:${COMMAND_SESSION_SCOPE}`;
}

/**
 * Whether a token presents itself as a command session, read from its
 * payload without verifying it. It decides only which key to verify the
 * token against; a token that lies about it fails that verification.
 */
export function presentsAsCommandSession(token: string): boolean {
  let payload = token.split('.')[1];
  if (!payload) {
    return false;
  }
  try {
    let claims = JSON.parse(
      atob(payload.replace(/-/g, '+').replace(/_/g, '/')),
    ) as unknown;
    return (
      typeof claims === 'object' &&
      claims !== null &&
      'commandSession' in claims
    );
  } catch {
    return false;
  }
}

/**
 * The claim of a verified command session when it is well formed and names
 * the realm its `realm` claim does; otherwise undefined. The signature,
 * expiry and revocation are the verifier's to check.
 */
export function acceptedCommandSessionClaim(claims: {
  commandSession?: unknown;
  realm?: unknown;
}): CommandSessionClaim | undefined {
  let { commandSession, realm } = claims;
  if (typeof commandSession !== 'object' || commandSession === null) {
    return undefined;
  }
  let { realms } = commandSession as Record<string, unknown>;
  if (
    !Array.isArray(realms) ||
    !realms.every(
      (entry): entry is string =>
        typeof entry === 'string' && entry.endsWith('/'),
    )
  ) {
    return undefined;
  }
  if (typeof realm !== 'string' || !realms.includes(withTrailingSlash(realm))) {
    return undefined;
  }
  return { realms: [...realms] };
}

function withTrailingSlash(url: string): string {
  return url.endsWith('/') ? url : `${url}/`;
}
