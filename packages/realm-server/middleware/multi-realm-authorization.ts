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
  parseRealmsFromPayload,
  registeredRealmURL,
  parseSearchRequestPayload,
  presentsAsDiagnosticSession,
  presentsAsCommandSession,
  presentsAsRenderSession,
  SearchRequestError,
} from '@cardstack/runtime-common';
import {
  AuthenticationError,
  AuthenticationErrorMessages,
} from '@cardstack/runtime-common/router';
import type { SearchPrincipal } from '@cardstack/runtime-common/card-operations';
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
import {
  admitAnonymousSearch,
  opensToAnonymousSearch,
} from '../lib/anonymous-search-admission.ts';
import { realmsNotFound, unregisteredRealms } from '../lib/realm-routing.ts';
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

// What the federated routes are built from.
export interface FederatedDeps {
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
}

// What identifying a federated request finds: who is calling, the realms the
// request names (each registered, in the URL it is registered under), and
// whether the caller was judged as an OAuth caller.
interface FederatedCaller {
  requester: Requester;
  realmList: string[];
  oauthCaller: boolean;
}

const FEDERATED_CALLER_STATE = 'federatedCaller';

// The federated routes' Identify (ADR 056 §1.5): reads the request's payload
// (400 for one that won't parse), refuses a realm the registry doesn't hold
// (404), and verifies the credential (401), in that order, then sets the
// requester for `serve`. What the caller may read of the realms it names is
// Clear's to judge, for a `realms` target.
export function identifyFederatedCaller(
  deps: FederatedDeps,
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  let guard = async function (ctxt: Koa.Context, next: Koa.Next) {
    let identified = await identify(ctxt, deps);
    if (!identified) {
      return;
    }
    setRequester(ctxt, identified.requester);
    (ctxt.state as Record<string, unknown>)[FEDERATED_CALLER_STATE] =
      identified;
    await next();
  };
  return tagGuard(guard, {
    guard: 'identifyFederatedCaller',
    options: { admitsOAuthTokens: deps.boxelApi !== undefined },
  });
}

// The realms a request `identifyFederatedCaller` identified names, each
// registered, in the URL it is registered under, in the order named.
export function federatedRealmsOf(ctxt: Koa.Context): string[] {
  let identified = (ctxt.state as Record<string, unknown>)[
    FEDERATED_CALLER_STATE
  ] as FederatedCaller | undefined;
  if (!identified) {
    throw new Error(
      'the federated caller was not identified: the route is wired without identifyFederatedCaller',
    );
  }
  return identified.realmList;
}

// Identifies a federated request, answering it and returning nothing where
// it refuses.
async function identify(
  ctxt: Koa.Context,
  {
    dbAdapter,
    realmSecretSeed,
    realms,
    reconciler,
    virtualNetwork,
    boxelApi,
  }: FederatedDeps,
): Promise<FederatedCaller | undefined> {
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
      return undefined;
    }
    throw e;
  }

  let unknownRealms = await unregisteredRealms(realmList, {
    realms,
    reconciler,
    dbAdapter,
  });
  if (unknownRealms.length > 0) {
    await sendResponseForNotFound(ctxt, realmsNotFound(unknownRealms));
    return undefined;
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
    if (presented.kind === 'elsewhere' || presented.kind === 'body-too-large') {
      refusePresentation(ctxt, presented.kind);
      return undefined;
    }
    if (presented.kind === 'oauth') {
      let result = await resolveOAuthAccessToken(
        boxelApi.dbAdapter,
        presented.token,
        boxelApi.resource.id,
      );
      if (!result.ok) {
        refuseOAuthToken(ctxt, boxelApi);
        return undefined;
      }
      if (!admitOAuthCaller(ctxt, boxelApi, result.caller)) {
        return undefined;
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
        return undefined;
      }
      let { grantId, user, scopes, purpose } = verified.context;
      let resource = tabTokenResource(boxelApi, verified.context.resource);
      if (!resource) {
        log.info(
          `tab token refused: names resource ${verified.context.resource}, which no tab token may name`,
        );
        refuseOAuthToken(ctxt, boxelApi);
        return undefined;
      }
      let result = await resolveOAuthGrant(
        boxelApi.dbAdapter,
        { grantId, user, scopes },
        resource.id,
      );
      if (!result.ok) {
        refuseOAuthToken(ctxt, boxelApi);
        return undefined;
      }
      if (!admitOAuthCaller(ctxt, boxelApi, result.caller, resource)) {
        return undefined;
      }
      oauthCaller = result.caller;
      tabPurpose = purpose;
      callerResource = resource;
    }
  }

  // The request is identified once, as the requester its verified
  // credential names, and then cleared for the realms it names: by the
  // realm server's Clear for `/_federated-search`, by `authorizeRealms` in
  // `multiRealmAuthorization` for the other federated routes. This verifies
  // each credential and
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
        return undefined;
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
        return undefined;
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
      return undefined;
    }

    // A command session reads as its user in the realms its command was
    // given, which the clearance holds it to; a malformed one
    // authenticates no one.
    if (session.commandSession && !acceptedCommandSessionClaim(session)) {
      await sendResponseForUnauthorizedRequest(
        ctxt,
        AuthenticationErrorMessages.TokenInvalid,
      );
      return undefined;
    }

    // Only the session's own claim makes a request a realm-authority
    // requester. A render tab marks every request it sends, but what it
    // renders is not always the realm's: a capture a user asks for renders
    // on that user's ordinary session, and a command on its command
    // sessions, and each is scoped as its user.
    requester = requesterFromSessionClaim(session);
  }
  return {
    requester,
    realmList,
    oauthCaller: oauthCaller !== undefined,
  };
}

export function multiRealmAuthorization(
  deps: FederatedDeps,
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
  let { dbAdapter, matrixClient, reconciler, realmsRootPath, virtualNetwork } =
    deps;
  let guard = async function (ctxt: Koa.Context, next: Koa.Next) {
    let identified = await identify(ctxt, deps);
    if (!identified) {
      return;
    }
    let { requester, realmList, oauthCaller } = identified;
    let request = await fetchRequestFromContext(ctxt);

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
    options: {
      unreadableRealms,
      admitsOAuthTokens: deps.boxelApi !== undefined,
    },
  });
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
