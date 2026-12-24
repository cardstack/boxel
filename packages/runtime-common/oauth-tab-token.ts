/**
 * The tab token: what a prerender tab holds in place of the user's sessions
 * when an OAuth app (ADR 021) starts the work the tab does, a command, a
 * capture or a module check. The tab runs code the caller chose, so anything
 * the tab holds can reach the caller. A tab token reaches no further than the
 * OAuth grant behind it, on the routes its resource maps (ADR 021 §1.5):
 *
 * - It names the user, the OAuth grant it was minted for and the resource
 *   that grant was checked against, never the OAuth token or its hash, so it
 *   can't be used at the token or revocation endpoints or linked back to the
 *   token.
 * - Wherever it is accepted, the grant is looked up on every call, as an
 *   access token's is, against the resource the token names, and the
 *   verified caller is the same `oauthCaller` an access token gives: that
 *   resource's route map, scope ceiling and policy guard apply, and the
 *   user's own permissions still decide. Disconnecting the app ends it on its
 *   next call.
 * - It expires when the work it was minted for would be given up on.
 * - It is signed under its own key (`oauthTabTokenSecret`), so every verifier
 *   of ordinary sessions, and of run tokens, refuses it on its signature.
 *
 * One token is minted per realm the work may reach, carrying the realm and
 * the permissions the host reads from a session's claims to decide what it
 * offers; a realm reads the user's permissions fresh and never trusts that
 * claim. A capture's and a module check's tokens allow reading only, whatever
 * the grant allows.
 *
 * Deliberately a leaf module with no imports, so the realm, the realm server
 * and the worker can share it without pulling in the runtime-common barrel.
 */

export const OAUTH_TAB_TOKEN_SCOPE = 'oauth-tab';

// The work a tab token was minted for: a command, a capture, or a module
// check (`/_prerender-module`).
export type OAuthTabPurpose = 'run-command' | 'capture' | 'module-check';

const OAUTH_TAB_PURPOSES: readonly OAuthTabPurpose[] = [
  'run-command',
  'capture',
  'module-check',
];

export interface OAuthTabTokenClaim {
  // The OAuth grant's id, which every call checks.
  grant: string;
  // The OAuth resource the grant was checked against when the work started:
  // every call checks the grant against it, and meets its route map. A token
  // without one is the Boxel API's (`oauthTabTokenContext`).
  resource?: string;
  // The access token's scopes when the work started. A call admits only the
  // ones its grant still approves.
  scopes: string[];
  purpose: OAuthTabPurpose;
}

// What a verified tab token says.
export interface OAuthTabTokenContext {
  // The Matrix user id of the grant's user.
  user: string;
  // The realm this token was minted for.
  realm: string;
  realmServerURL: string;
  grantId: string;
  resource: string;
  scopes: string[];
  purpose: OAuthTabPurpose;
  iat: number;
  exp: number;
}

// Mints the tab's sessions: one tab token per realm in `permissions`, as a
// JSON map of realm URL to token, the shape the tab reads its sessions in.
// Each token's `permissions` claim is the user's permissions there, held to
// `permissionCeiling` (what the scopes allow, held to the purpose's), and is
// only what the host reads to decide what it offers.
export type CreateOAuthTabAuth = (args: {
  userId: string;
  permissions: Record<string, string[]>;
  grantId: string;
  // The OAuth resource the caller's grant was checked against. Left out, the
  // tokens name none, which reads as the Boxel API: work whose resource is
  // unknown can only be the Boxel API's, since only its controllers queue
  // work for a tab token without naming one.
  resource?: string;
  scopes: readonly string[];
  purpose: OAuthTabPurpose;
  permissionCeiling: 'read' | 'write';
}) => string;

/**
 * The signing key for this family: the realm secret seed under a
 * family-specific suffix, never the bare seed.
 */
export function oauthTabTokenSecret(realmSecretSeed: string): string {
  return `${realmSecretSeed}:${OAUTH_TAB_TOKEN_SCOPE}`;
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
 * Whether a token presents itself as a tab token, read from its payload
 * without verifying it. It decides only which key to verify the token
 * against; a token that lies about it fails that verification.
 */
export function presentsAsOAuthTabToken(token: string): boolean {
  let claims = payloadOf(token);
  return claims !== undefined && 'oauthTab' in claims;
}

/**
 * The tab token a request's `Authorization` header carries, with or without
 * its `Bearer` prefix, as the realm reads any other session; otherwise
 * undefined. The host's fetch sends a realm's session bare, so a tab token
 * reaches a realm that way.
 */
export function oauthTabTokenOf(
  authorization: string | null | undefined,
): string | undefined {
  if (!authorization) {
    return undefined;
  }
  let token = authorization.startsWith('Bearer ')
    ? authorization.slice('Bearer '.length).trim()
    : authorization.trim();
  return presentsAsOAuthTabToken(token) ? token : undefined;
}

/**
 * The context of a verified tab token when its claims are well formed;
 * otherwise undefined. The signature and expiry are the verifier's to check
 * before this, and the grant is the caller's to check after. A token that
 * names no resource is the Boxel API's, `boxelApiResource`: only the Boxel
 * API's controllers mint one without naming it.
 */
export function oauthTabTokenContext(
  claims: {
    user?: unknown;
    realm?: unknown;
    realmServerURL?: unknown;
    oauthTab?: unknown;
    iat?: unknown;
    exp?: unknown;
  },
  boxelApiResource: string,
): OAuthTabTokenContext | undefined {
  let { user, realm, realmServerURL, oauthTab, iat, exp } = claims;
  if (
    typeof user !== 'string' ||
    !user ||
    typeof realm !== 'string' ||
    !realm ||
    typeof realmServerURL !== 'string' ||
    !realmServerURL ||
    typeof iat !== 'number' ||
    typeof exp !== 'number' ||
    typeof oauthTab !== 'object' ||
    oauthTab === null
  ) {
    return undefined;
  }
  let {
    grant,
    resource = boxelApiResource,
    scopes,
    purpose,
  } = oauthTab as Record<string, unknown>;
  if (
    typeof grant !== 'string' ||
    !grant ||
    typeof resource !== 'string' ||
    !resource ||
    !Array.isArray(scopes) ||
    !scopes.every((scope) => typeof scope === 'string' && scope) ||
    !OAUTH_TAB_PURPOSES.includes(purpose as OAuthTabPurpose)
  ) {
    return undefined;
  }
  return {
    user,
    realm,
    realmServerURL,
    grantId: grant,
    resource,
    scopes: scopes as string[],
    purpose: purpose as OAuthTabPurpose,
    iat,
    exp,
  };
}

// The most a tab token's purpose lets it do in a realm, over and above its
// scopes: only a command may write; a capture and a module check only read.
export function oauthTabPurposeCeiling(
  purpose: OAuthTabPurpose,
): 'read' | 'write' {
  return purpose === 'run-command' ? 'write' : 'read';
}

// The realm permission ceiling a tab token's caller gets: the scopes' ceiling,
// held to its purpose's.
export function oauthTabPermissionCeiling(
  scopeCeiling: 'read' | 'write' | undefined,
  purpose: OAuthTabPurpose,
): 'read' | 'write' | undefined {
  if (!scopeCeiling) {
    return undefined;
  }
  return oauthTabPurposeCeiling(purpose) === 'read' ? 'read' : scopeCeiling;
}
