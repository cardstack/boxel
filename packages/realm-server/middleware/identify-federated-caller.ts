import type Koa from 'koa';
import { tagGuard } from '../lib/route-guards.ts';
import type {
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
import type { OAuthTabPurpose } from '@cardstack/runtime-common/oauth-tab-token';
import type { Requester } from '@cardstack/runtime-common/realm-procedures/requester';
import type { RealmRegistryReconciler } from '../lib/realm-registry-reconciler.ts';
import {
  anonymousRequester,
  requesterFromOAuthCaller,
  requesterFromSessionClaim,
} from '../realm-procedures/requester.ts';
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
  sendResponseForNotFound,
  sendResponseForUnauthorizedRequest,
  setRequester,
} from '../middleware/index.ts';

// The channel keeps the name it had before this module was renamed, since
// log filters, the refusal matrix's harness and the oauth-provider skill
// read it by that name.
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
  realmSecretSeed: string;
  realms: Realm[];
  reconciler: RealmRegistryReconciler;
  virtualNetwork: VirtualNetwork;
}

// What identifying a federated request finds: who is calling, and the realms
// the request names (each registered, in the URL it is registered under).
interface FederatedCaller {
  requester: Requester;
  realmList: string[];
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
  // credential names, and then cleared for the realms it names by the realm
  // server's Clear. This verifies each credential and answers whatever it
  // refuses; a builder never refuses, and Clear judges only a verified
  // credential or none.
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
  return { requester, realmList };
}

export function getSearchRequestPayload(
  ctxt: Koa.Context,
): unknown | undefined {
  return (ctxt.state as Record<string, unknown>)[SEARCH_REQUEST_PAYLOAD_STATE];
}
