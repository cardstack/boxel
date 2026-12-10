import type Koa from 'koa';
import { tagGuard } from '../lib/route-guards.ts';
import type {
  AnonymousCaller,
  DBAdapter,
  Realm,
  VirtualNetwork,
} from '@cardstack/runtime-common';
import {
  acceptedDiagnosticClaim,
  acceptedCommandSessionClaim,
  acceptedRenderSessionClaim,
  DIAGNOSTIC_SESSION_LOG_CHANNEL,
  isSessionRevoked,
  logger,
  MAX_REALMS_PER_SEARCH_REQUEST,
  param,
  parseRealmsFromPayload,
  registeredRealmURL,
  parseSearchRequestPayload,
  presentsAsDiagnosticSession,
  presentsAsCommandSession,
  presentsAsRenderSession,
  query,
  SearchRequestError,
  separatedByCommas,
  type Expression,
} from '@cardstack/runtime-common';
import {
  AuthenticationError,
  AuthenticationErrorMessages,
} from '@cardstack/runtime-common/router';
import {
  isNamedQueryPayload,
  searchInvocation,
  type SearchPrincipal,
} from '@cardstack/runtime-common/card-operations';
import type { MatrixClient } from '@cardstack/runtime-common/matrix-client';
import type { OAuthTabPurpose } from '@cardstack/runtime-common/oauth-tab-token';
import { isRefusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type { Requester } from '@cardstack/runtime-common/realm-procedures/requester';
import type { RealmRegistryReconciler } from '../lib/realm-registry-reconciler.ts';
import {
  authorizeRealms,
  type UnreadableRealms,
} from '../realm-procedures/authorize-realms.ts';
import {
  anonymousRequester,
  requesterFromOAuthCaller,
  requesterFromSessionClaim,
} from '../realm-procedures/requester.ts';
import { mayNameRealmPolicy } from '../lib/realm-policy-pointer.ts';
import { resolveRealmsForFederatedRequest } from '../lib/realm-routing.ts';
import {
  admitOAuthCaller,
  presentedCredential,
  refuseOAuthToken,
  refusePresentation,
  tabTokenResource,
  type BoxelApi,
} from '../lib/oauth-provider/boxel-api.ts';
import {
  resolveOAuthAccessToken,
  resolveOAuthGrant,
  type OAuthCaller,
} from '../lib/oauth-provider/lookup.ts';
import { verifyOAuthTabToken } from '../lib/oauth-tab-token.ts';
import { oauthTabTokenOf } from '@cardstack/runtime-common/oauth-tab-token';
import {
  retrieveDiagnosticSessionClaim,
  retrieveCommandSessionClaim,
  retrieveRenderSessionClaim,
  retrieveTokenClaim,
} from '../utils/jwt.ts';
import {
  fetchRequestFromContext,
  sendResponseForBadRequest,
  sendResponseForForbiddenRequest,
  sendResponseForNotFound,
  sendResponseForUnauthorizedRequest,
  setRequester,
} from '../middleware/index.ts';

export type MultiRealmAuthorizationState = {
  // The realms this request named that the caller may read outright. These are
  // searched as they always have been, and a policy is never consulted for
  // one: a policy widens what the ACL refused and has nothing to add to what
  // it allowed.
  realmList: string[];
  // The realms this request named that the caller may not read, on an
  // endpoint that carries them rather than refusing. Each is reached only
  // through its own policy, and contributes rows only where a `query` grant
  // admits this caller — otherwise nothing. Naming one is not an error: a
  // federated search asks several realms a question, and a realm that has no
  // answer for this caller is a realm with no rows, exactly as a realm
  // holding no matching card is. Always empty on an endpoint that refuses,
  // and for a realm-authority principal or a delegated session, neither of
  // which any policy admits.
  grantCandidates: string[];
  // Who the request's token was verified for: the user it names, or a
  // realm-authority principal — a session a realm renders its own cards
  // under. Absent for a request that carried no token, which each realm it
  // reaches only through its policy judges by its own admission of the caller
  // (see `anonymousCallers`).
  principal?: SearchPrincipal;
  // For a request that carried no token, the caller each realm it may search
  // only through its policy admitted (see `Realm.admitAnonymousSearch`). Each
  // counts the search against that caller's budget. These are the request's
  // only grant candidates.
  anonymousCallers?: Map<string, AnonymousCaller>;
  // Set when the request was judged as an OAuth caller, by an access token or
  // a tab token. Such a request is never a render's, whatever headers it
  // carries.
  oauthCaller?: true;
};

const MULTI_REALM_AUTH_STATE = 'multiRealmAuthorization';
const log = logger('realm-server:multi-realm-authorization');
const diagnosticLog = logger(DIAGNOSTIC_SESSION_LOG_CHANNEL);
const SEARCH_REQUEST_PAYLOAD_STATE = 'searchRequestPayload';

export function multiRealmAuthorization(
  {
    dbAdapter,
    matrixClient,
    realmSecretSeed,
    realms,
    reconciler,
    realmsRootPath,
    virtualNetwork,
    boxelApi,
  }: {
    // The Boxel API, whose OAuth tokens this admits on a route a scope maps
    // (ADR 021 §1.5). Without it (the OAuth provider is off), an OAuth token
    // is refused as an invalid JWT.
    boxelApi?: BoxelApi;
    dbAdapter: DBAdapter;
    matrixClient: MatrixClient;
    realmSecretSeed: string;
    realms: Realm[];
    reconciler: RealmRegistryReconciler;
    realmsRootPath: string;
    virtualNetwork: VirtualNetwork;
  },
  {
    unreadableRealms = 'refuse',
  }: {
    // What becomes of a realm a verified caller may not read. `refuse`
    // answers the whole request 403. `carry` passes the realm on as a grant
    // candidate, for an endpoint where a realm's policy can admit a caller its
    // ACL did not, so that each realm answers for itself rather than any one
    // of them answering for the rest.
    unreadableRealms?: UnreadableRealms;
  } = {},
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  let guard = async function (ctxt: Koa.Context, next: Koa.Next) {
    let request = await fetchRequestFromContext(ctxt);
    let realmList: string[];
    try {
      let payload = await parseSearchRequestPayload(request);
      // A realm may be named by its registered prefix or by the URL it is
      // served from; every check below, and every handler after it, asks in
      // the URL the realm is registered under.
      realmList = parseRealmsFromPayload(payload, (realm) =>
        registeredRealmURL(virtualNetwork, realm),
      );
      (ctxt.state as Record<string, unknown>)[SEARCH_REQUEST_PAYLOAD_STATE] =
        payload;
    } catch (e: any) {
      if (e instanceof SearchRequestError) {
        await sendResponseForBadRequest(ctxt, e.message);
        return;
      }
      throw e;
    }

    // Registry-presence check (CS-11238). Phase 3 lazy-mounts source
    // realms on first per-realm request via findOrMountRealm; a
    // federated request for a realm that hasn't been touched yet in
    // this process's lifetime must not 404 just because realms[]
    // hasn't observed it. The middleware confirms the URL is a known
    // registry row but does NOT force a mount — handlers mount
    // lazily per-realm via reconciler.lookupOrMount() as they need a
    // Realm reference, avoiding N simultaneous realm.start() calls
    // on a cold first federated search.
    //
    // Mirrors findOrMountRealm's lookup order for the exact-URL case:
    //   1. realms[] — covers mounted realms including the mid-start
    //      window. Federated payloads carry exact realm URLs so we
    //      don't need findOrMountRealm's prefix walk.
    //   2. reconciler.knownByUrl — the reconciler's in-memory
    //      reflection of realm_registry, refreshed on boot,
    //      NOTIFY, and the safety-net poll.
    //   3. direct realm_registry probe — covers the gap between a
    //      peer instance's INSERT + NOTIFY and this instance's next
    //      reconcile pass.
    let mountedUrls = new Set(realms.map((r) => r.url));
    let urlsToProbe: string[] = [];
    for (let realmURL of realmList) {
      if (mountedUrls.has(realmURL)) continue;
      if (reconciler.knownByUrl.has(realmURL)) continue;
      urlsToProbe.push(realmURL);
    }
    let unknownRealms: string[] = [];
    if (urlsToProbe.length > 0) {
      let rows = (await query(dbAdapter, [
        'SELECT url FROM realm_registry WHERE url IN (',
        ...separatedByCommas(urlsToProbe.map((url) => [param(url)])),
        ')',
      ] as Expression)) as { url: string }[];
      let foundInDb = new Set(rows.map((r) => r.url));
      for (let realmURL of urlsToProbe) {
        if (!foundInDb.has(realmURL)) {
          unknownRealms.push(realmURL);
        }
      }
    }
    if (unknownRealms.length > 0) {
      await sendResponseForNotFound(
        ctxt,
        `Realms not found: ${unknownRealms.join(', ')}. Each entry in realms must be the URL of a realm on this server, or an identifier registered for one such as @cardstack/catalog/`,
      );
      return;
    }

    // An OAuth access token for the Boxel API is looked up here, once, and
    // judged before anything else about the request: the caller it yields is
    // a user like any session's, read with that user's permissions, and is
    // never a delegated session, a diagnostic session or a realm-authority
    // principal. The body was read above, so only the query string is looked
    // through for a token sent outside the header.
    let oauthCaller: OAuthCaller | undefined;
    let tabPurpose: OAuthTabPurpose | undefined;
    // The resource whose scopes bound the caller: the Boxel API, or the one
    // a tab token names.
    let callerResource = boxelApi?.resource;
    if (boxelApi) {
      let presented = await presentedCredential(ctxt, { readFormBody: false });
      if (
        presented.kind === 'elsewhere' ||
        presented.kind === 'body-too-large'
      ) {
        refusePresentation(ctxt, presented.kind);
        return;
      }
      if (presented.kind === 'oauth') {
        let result = await resolveOAuthAccessToken(
          boxelApi.dbAdapter,
          presented.token,
          boxelApi.resource.id,
        );
        if (!result.ok) {
          refuseOAuthToken(ctxt, boxelApi);
          return;
        }
        if (!admitOAuthCaller(ctxt, boxelApi, result.caller)) {
          return;
        }
        oauthCaller = result.caller;
      }
      // A tab token arrives as a session does, and is judged as the OAuth
      // caller whose grant it names, after the same grant checks against the
      // resource it names, on that resource's route map. Without the Boxel
      // API it fails as a session on its signature.
      let tabToken =
        presented.kind === 'session'
          ? oauthTabTokenOf(ctxt.get('Authorization'))
          : undefined;
      if (tabToken) {
        let verified = verifyOAuthTabToken(
          tabToken,
          realmSecretSeed,
          boxelApi.resource.id,
        );
        if (!verified.ok) {
          log.info(`tab token refused: ${verified.reason}, Boxel API`);
          refuseOAuthToken(ctxt, boxelApi);
          return;
        }
        let { grantId, user, scopes, purpose } = verified.context;
        let resource = tabTokenResource(boxelApi, verified.context.resource);
        if (!resource) {
          log.info(
            `tab token refused: names resource ${verified.context.resource}, which no tab token may name`,
          );
          refuseOAuthToken(ctxt, boxelApi);
          return;
        }
        let result = await resolveOAuthGrant(
          boxelApi.dbAdapter,
          { grantId, user, scopes },
          resource.id,
        );
        if (!result.ok) {
          refuseOAuthToken(ctxt, boxelApi);
          return;
        }
        if (!admitOAuthCaller(ctxt, boxelApi, result.caller, resource)) {
          return;
        }
        oauthCaller = result.caller;
        tabPurpose = purpose;
        callerResource = resource;
      }
    }

    // The request is identified once, as the requester its verified
    // credential names, and then cleared for the realms it names by
    // `authorizeRealms`. This middleware verifies each credential and
    // answers whatever it refuses; a builder never refuses, and the clearance
    // judges only a verified credential or none.
    let requester: Requester;
    let authorization = ctxt.req.headers['authorization'];
    if (oauthCaller) {
      // An OAuth caller's user is the one its grant is for. Its grant's
      // revocation was checked by the lookup, against the user's OAuth
      // cutoff, never `isSessionRevoked` (ADR 021 §1.9).
      requester = requesterFromOAuthCaller(
        oauthCaller,
        callerResource!,
        tabPurpose ? { purpose: tabPurpose } : undefined,
      );
    } else if (!authorization) {
      requester = anonymousRequester();
    } else {
      let session: ReturnType<typeof retrieveTokenClaim>;
      try {
        let presented = authorization.replace('Bearer ', '');
        session = presentsAsDiagnosticSession(presented)
          ? retrieveDiagnosticSessionClaim(authorization, realmSecretSeed)
          : presentsAsRenderSession(presented)
            ? retrieveRenderSessionClaim(authorization, realmSecretSeed)
            : presentsAsCommandSession(presented)
              ? retrieveCommandSessionClaim(authorization, realmSecretSeed)
              : retrieveTokenClaim(authorization, realmSecretSeed);
        if (await isSessionRevoked(dbAdapter, session.user, session.iat)) {
          throw new AuthenticationError(
            AuthenticationErrorMessages.SessionRevoked,
          );
        }
      } catch (e) {
        if (e instanceof AuthenticationError) {
          await sendResponseForUnauthorizedRequest(ctxt, e.message);
          return;
        }
        throw e;
      }

      // A diagnostic session scoped to its card's realm authenticates here only
      // for a request that names that realm alone. One scoped to the owner's
      // read set authenticates as the owner, and the realms the owner can't
      // read are judged by the clearance as they are for any of the owner's
      // sessions. Each use is logged on the diagnostic channel with the mint
      // it came from.
      if (session.diagnostic) {
        let claim = acceptedDiagnosticClaim(session, realmList);
        if (!claim) {
          await sendResponseForUnauthorizedRequest(
            ctxt,
            AuthenticationErrorMessages.TokenInvalid,
          );
          return;
        }
        diagnosticLog.info(
          `diagnostic session ${claim.id} read ${ctxt.method} ${ctxt.path} for realms ${realmList.join(', ')} as ${session.user}; minted for card ${claim.card}, operator note: ${JSON.stringify(claim.note)}`,
        );
      }

      // A render session reads as its user in any realm that user may read,
      // which is what the clearance judges; a malformed one authenticates no
      // one. Every endpoint here only reads.
      if (session.renderSession && !acceptedRenderSessionClaim(session)) {
        await sendResponseForUnauthorizedRequest(
          ctxt,
          AuthenticationErrorMessages.TokenInvalid,
        );
        return;
      }

      // A command session reads as its user in the realms its command was
      // given, which the clearance holds it to; a malformed one
      // authenticates no one.
      if (session.commandSession && !acceptedCommandSessionClaim(session)) {
        await sendResponseForUnauthorizedRequest(
          ctxt,
          AuthenticationErrorMessages.TokenInvalid,
        );
        return;
      }

      // Only the session's own claim makes a request a realm-authority
      // requester. A render tab marks every request it sends, but what it
      // renders is not always the realm's: a capture a user asks for renders
      // on that user's ordinary session, and a command on its command
      // sessions, and each is scoped as its user.
      requester = requesterFromSessionClaim(session);
    }

    // A caller who isn't signed in can be admitted by a realm's policy only
    // where the endpoint carries the realms the caller can't read, and only
    // to a search some grant could open to such callers: an ad-hoc search
    // naming a type, since a named query is granted by its own name, which
    // no grant opens to them.
    let payload = (ctxt.state as Record<string, unknown>)[
      SEARCH_REQUEST_PAYLOAD_STATE
    ];
    let admitAnonymous =
      unreadableRealms === 'carry' && opensToAnonymousSearch(payload)
        ? (urls: string[]) =>
            admitAnonymousSearch(urls, request, {
              reconciler,
              realmsRootPath,
              virtualNetwork,
            })
        : undefined;
    let cleared = await authorizeRealms(
      requester,
      realmList,
      {
        dbAdapter,
        matrixServerName: matrixClient.serverName,
        ...(admitAnonymous ? { admitAnonymous } : {}),
      },
      { unreadableRealms },
    );
    if (isRefusal(cleared)) {
      // A refusal of a known user whose permission fell short is forbidden;
      // every other refusal asks the caller to authenticate.
      if (cleared.kind === 'insufficient') {
        await sendResponseForForbiddenRequest(ctxt, cleared.message);
      } else {
        await sendResponseForUnauthorizedRequest(ctxt, cleared.message);
      }
      return;
    }

    setRequester(ctxt, requester);
    (ctxt.state as Record<string, unknown>)[MULTI_REALM_AUTH_STATE] = {
      realmList: cleared.readable,
      grantCandidates: cleared.scoped,
      ...(cleared.principal === undefined
        ? {}
        : { principal: cleared.principal }),
      ...(cleared.anonymousCallers
        ? { anonymousCallers: cleared.anonymousCallers }
        : {}),
      ...(oauthCaller ? { oauthCaller: true as const } : {}),
    } satisfies MultiRealmAuthorizationState;

    await next();
  };
  return tagGuard(guard, {
    guard: 'multiRealmAuthorization',
    options: { unreadableRealms, admitsOAuthTokens: boxelApi !== undefined },
  });
}

// Whether a search could be opened to a request that authenticated nobody at
// all, judged before any realm is asked: an ad-hoc search, since a named query
// is granted by its own name, which no grant opens to such callers, that names
// a type some grant could be on.
function opensToAnonymousSearch(payload: unknown): boolean {
  return (
    !isNamedQueryPayload(payload) &&
    (searchInvocation(payload as Parameters<typeof searchInvocation>[0])?.types
      .length ?? 0) > 0
  );
}

// The realms among `urls` that admit a request that authenticated nobody to a
// search, each with the caller it admitted. A request naming more realms than
// a search may fan out to admits none, so the realms a caller who isn't signed
// in can have the server mount and ask are bounded as a client's search is. A
// realm whose `realm.json` names no policy is not mounted to ask: with no
// policy there is nothing that could admit the caller. A realm that won't
// mount, or can't answer, admits nobody, and the others still answer.
async function admitAnonymousSearch(
  urls: string[],
  request: Request,
  locate: {
    reconciler: RealmRegistryReconciler;
    realmsRootPath: string;
    virtualNetwork: VirtualNetwork;
  },
): Promise<Map<string, AnonymousCaller>> {
  let admitted = new Map<string, AnonymousCaller>();
  urls = [...new Set(urls)];
  if (urls.length > MAX_REALMS_PER_SEARCH_REQUEST) {
    return admitted;
  }
  let named = await Promise.all(
    urls.map((url) => mayNameRealmPolicy(url, locate)),
  );
  let asked = urls.filter((_url, index) => named[index]);
  let mounted = await resolveRealmsForFederatedRequest(
    locate.reconciler,
    asked,
  );
  await Promise.all(
    mounted.map(async (realm, index) => {
      let caller: AnonymousCaller | undefined;
      try {
        caller = await realm?.admitAnonymousSearch(request);
      } catch (e) {
        log.warn(
          `${asked[index]} could not say whether it admits a search from a caller who isn't signed in, so it admits none`,
          e,
        );
        return;
      }
      if (caller) {
        admitted.set(asked[index], caller);
      }
    }),
  );
  return admitted;
}

export function getMultiRealmAuthorization(
  ctxt: Koa.Context,
): MultiRealmAuthorizationState {
  let state = (ctxt.state as Record<string, unknown>)[
    MULTI_REALM_AUTH_STATE
  ] as MultiRealmAuthorizationState | undefined;
  if (!state) {
    throw new Error('Multi-realm authorization state is missing');
  }
  return state;
}

export function getSearchRequestPayload(
  ctxt: Koa.Context,
): unknown | undefined {
  return (ctxt.state as Record<string, unknown>)[SEARCH_REQUEST_PAYLOAD_STATE];
}
