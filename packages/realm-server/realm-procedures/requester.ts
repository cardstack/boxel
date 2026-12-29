// The realm server's requester builders: each turns one credential the
// server has already verified into a `Requester`
// (`runtime-common/realm-procedures/requester.ts`), the one shape every way
// in describes its caller with. A builder verifies nothing and never
// refuses: the middleware or controller that calls it has checked the
// credential's signature and expiry, and answers whatever it refuses. What
// is built is what the realm server's Clear (`clear.ts`) reads, and what
// `/mcp` hands each tool it serves.

import { ensureTrailingSlash } from '@cardstack/runtime-common';
import {
  realmPermissionCeiling,
  type OAuthCaller,
  type OAuthScope,
} from '@cardstack/runtime-common/oauth-route-admission';
import {
  oauthTabPermissionCeiling,
  type OAuthTabPurpose,
} from '@cardstack/runtime-common/oauth-tab-token';
import type {
  AnonymousRequester,
  RequesterLimits,
  RunRequester,
  UnidentifiedRequester,
  UserRequester,
} from '@cardstack/runtime-common/realm-procedures/requester';
import type { RunTokenContext } from '@cardstack/runtime-common/run-token';
import type { RealmServerTokenClaim } from '../utils/jwt.ts';
import { MCP_RESOURCE_PATH } from '../lib/request-telemetry.ts';

// The requester an OAuth access token's verified caller is, or a tab token's,
// which is the OAuth caller its grant names. The ceiling is what the
// resource's scopes let a token holding the caller's scopes do in a realm:
// the Boxel API's scopes for its routes, `/mcp`'s own for the connector. The
// requester carries those scopes, which a realm's Clear holds it to. A
// tab token's ceiling is held to its tab's purpose as well: a capture reads
// only (ADR 021 §1.5), as the realm itself holds it. The issue time is the
// grant's creation: the caller's revocation is its grant's, applied by the
// provider's lookup on every request (ADR 021 §1.9), never the session
// cutoff. The grant is the one the lookup found: a capture's tab tokens are
// bound to it. A token for `/mcp` makes a connector caller.
export function requesterFromOAuthCaller(
  caller: OAuthCaller,
  resource: { id: string; scopes: readonly OAuthScope[] },
  tab?: { purpose: OAuthTabPurpose },
): UserRequester {
  let scopeCeiling = realmPermissionCeiling(resource.scopes, caller.scopes);
  let ceiling = tab
    ? oauthTabPermissionCeiling(scopeCeiling, tab.purpose)
    : scopeCeiling;
  let limits: RequesterLimits = {
    ...(ceiling ? { ceiling } : {}),
    ...(tab ? { tabPurpose: tab.purpose } : {}),
  };
  return {
    kind: 'user',
    bearer: caller.user,
    via: tab ? 'tab' : 'oauth',
    issuedAt: caller.grantCreatedAt,
    oauth: {
      clientId: caller.clientId,
      scopes: caller.scopes,
      grant: { id: caller.grantId, userId: caller.userId },
      resourceScopes: resource.scopes,
      ...(new URL(resource.id).pathname === MCP_RESOURCE_PATH
        ? { connector: true as const }
        : {}),
    },
    limits,
  };
}

// The requester a verified session of any family is: an ordinary session, a
// delegated session, a diagnostic session or a render session. What the
// credential itself limits is carried as the requester's limits:
//
// - a delegated session is good for the one realm it names (`boundRealm`),
//   and for no realm at all when it names none;
// - a diagnostic session scoped to its card's realm is good for that realm
//   alone, and one scoped to the owner's read set carries no bound;
// - a session carrying the realm-authority claim, which a render session
//   does, reads what the realm ACL grants it and reaches no policy grant;
// - a command session reads as its user only in the realms its command was
//   given (`commandRealms`).
//
// A session signed in on the secure origin carries the `secure_sessions` row
// its claim names, so the realm server's Clear can ask whether it is live.
export function requesterFromSessionClaim(
  claim: RealmServerTokenClaim & { iat: number },
): UserRequester {
  let limits: RequesterLimits = {};
  if (claim.realmAuthority) {
    limits.realmAuthority = true;
  }
  let via: UserRequester['via'] = 'session';
  if (claim.delegated) {
    via = 'delegated';
    limits.boundRealm = claim.realm ? ensureTrailingSlash(claim.realm) : '';
  } else if (claim.diagnostic) {
    via = 'diagnostic';
    if (claim.diagnostic.scope === 'realm') {
      limits.boundRealm = ensureTrailingSlash(claim.diagnostic.realm);
    }
  } else if (claim.commandSession) {
    limits.commandRealms = claim.commandSession.realms.map((realm) =>
      ensureTrailingSlash(realm),
    );
  }
  return {
    kind: 'user',
    bearer: claim.user,
    via,
    issuedAt: claim.iat,
    ...(typeof claim.secureSession === 'string'
      ? { secureSession: claim.secureSession }
      : {}),
    limits,
  };
}

// The requester a request that presented no credential is. Its address is
// not known here: a realm records it when its policy admits the caller.
export function anonymousRequester(): AnonymousRequester {
  return { kind: 'anonymous' };
}

// The requester a verified run token is: the run it names, acting as the
// person the token names, with the token's claims for Clear to check against
// the run's row (`clear.ts`, the run's admission). The token's signature and
// expiry are the middleware's to have checked (`runTokenMiddleware`).
export function requesterFromRunToken(token: RunTokenContext): RunRequester {
  return {
    kind: 'run',
    bearer: token.actsAs,
    run: { id: token.runId, attempt: token.attempt },
    token,
  };
}

// The requester a request is whose credential nobody verified, on a route
// that admits only a run: what it presented is no run token, so whatever it
// is, it is nobody the route admits, and Clear refuses it.
export function unidentifiedRequester(): UnidentifiedRequester {
  return { kind: 'unidentified' };
}
