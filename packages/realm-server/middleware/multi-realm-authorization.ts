import type Koa from 'koa';
import type {
  AnonymousCaller,
  DBAdapter,
  Realm,
  VirtualNetwork,
} from '@cardstack/runtime-common';
import {
  acceptedDiagnosticClaim,
  acceptedRenderSessionClaim,
  renderReadScope,
  archivedRealmURLs,
  DIAGNOSTIC_SESSION_LOG_CHANNEL,
  ensureTrailingSlash,
  fetchUserPermissions,
  isSessionRevoked,
  logger,
  MAX_REALMS_PER_SEARCH_REQUEST,
  param,
  parseRealmsFromPayload,
  registeredRealmURL,
  parseSearchRequestPayload,
  presentsAsDiagnosticSession,
  presentsAsRenderSession,
  query,
  SearchRequestError,
  separatedByCommas,
  userExists,
  type Expression,
} from '@cardstack/runtime-common';
import {
  AuthenticationError,
  AuthenticationErrorMessages,
} from '@cardstack/runtime-common/router';
import {
  isNamedQueryPayload,
  searchInvocation,
  searchPrincipal,
  type SearchPrincipal,
} from '@cardstack/runtime-common/card-operations';
import type { MatrixClient } from '@cardstack/runtime-common/matrix-client';
import { isUserOfMatrixServer } from '@cardstack/runtime-common/matrix-server-name';
import type { RealmRegistryReconciler } from '../lib/realm-registry-reconciler.ts';
import { mayNameRealmPolicy } from '../lib/realm-policy-pointer.ts';
import { resolveRealmsForFederatedRequest } from '../lib/realm-routing.ts';
import {
  admitOAuthCaller,
  presentedCredential,
  refuseOAuthToken,
  refusePresentation,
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
  retrieveRenderSessionClaim,
  retrieveTokenClaim,
  type RealmServerTokenClaim,
} from '../utils/jwt.ts';
import {
  buildReadableRealms,
  getPublishedRealmURLs,
} from '../utils/realm-readability.ts';
import {
  fetchRequestFromContext,
  sendResponseForBadRequest,
  sendResponseForForbiddenRequest,
  sendResponseForNotFound,
  sendResponseForUnauthorizedRequest,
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
    unreadableRealms?: 'refuse' | 'carry';
  } = {},
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  return async function (ctxt: Koa.Context, next: Koa.Next) {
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
      // caller whose grant it names, after the same grant checks. Without the
      // Boxel API it fails as a session on its signature.
      let tabToken =
        presented.kind === 'session'
          ? oauthTabTokenOf(ctxt.get('Authorization'))
          : undefined;
      if (tabToken) {
        let verified = verifyOAuthTabToken(tabToken, realmSecretSeed);
        if (!verified.ok) {
          log.info(`tab token refused: ${verified.reason}, Boxel API`);
          refuseOAuthToken(ctxt, boxelApi);
          return;
        }
        let { grantId, user, scopes } = verified.context;
        let result = await resolveOAuthGrant(
          boxelApi.dbAdapter,
          { grantId, user, scopes },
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
    }

    let publishedRealmURLs = await getPublishedRealmURLs(dbAdapter, realmList);

    let readableRealms = new Set<string>();
    let principal: SearchPrincipal | undefined;
    let anonymousCallers: Map<string, AnonymousCaller> | undefined;
    let authorization = ctxt.req.headers['authorization'];
    if (!authorization && !oauthCaller) {
      let publicPermissions = await fetchUserPermissions(dbAdapter, {
        userId: '*',
        onlyOwnRealms: false,
      });
      readableRealms = buildReadableRealms(
        publicPermissions,
        publishedRealmURLs,
      );

      // Authentication comes before authorization, and a request that named
      // nobody is told to say who it is rather than answered for nobody. A
      // policy grants by who is asking, so such a request is judged only by
      // the grants that opt in to callers who aren't signed in. On an endpoint
      // that carries the realms a caller can't read, each such realm whose
      // policy opens `query` to these callers, and that doesn't refuse the
      // caller's address, is searched through its policy, and the rest
      // contribute no rows, as they would for a signed-in caller. A named
      // query is granted by its own name, which no grant opens to these
      // callers. A request no realm admits is refused, which is why this
      // refuses where an authenticated caller without permission does not.
      let realmsRequiringAuth = realmList.filter(
        (realmURL) => !readableRealms.has(realmURL),
      );
      if (realmsRequiringAuth.length > 0) {
        let payload = (ctxt.state as Record<string, unknown>)[
          SEARCH_REQUEST_PAYLOAD_STATE
        ];
        anonymousCallers =
          unreadableRealms === 'carry' && opensToAnonymousSearch(payload)
            ? await admitAnonymousSearch(
                await notArchived(dbAdapter, realmsRequiringAuth),
                request,
                { reconciler, realmsRootPath, virtualNetwork },
              )
            : new Map();
        if (anonymousCallers.size === 0) {
          await sendResponseForUnauthorizedRequest(
            ctxt,
            `Authorization required for realms: ${realmsRequiringAuth.join(', ')}`,
          );
          return;
        }
      }
    } else {
      let token: Pick<
        RealmServerTokenClaim,
        | 'user'
        | 'delegated'
        | 'realm'
        | 'diagnostic'
        | 'renderSession'
        | 'realmAuthority'
      >;
      try {
        // An OAuth caller's user is the one its grant is for. Its grant's
        // revocation was checked by the lookup, against the user's OAuth
        // cutoff, never `isSessionRevoked` (ADR 021 §1.9).
        if (oauthCaller) {
          token = { user: oauthCaller.user };
        } else {
          let presented = authorization!.replace('Bearer ', '');
          let session = presentsAsDiagnosticSession(presented)
            ? retrieveDiagnosticSessionClaim(authorization!, realmSecretSeed)
            : presentsAsRenderSession(presented)
              ? retrieveRenderSessionClaim(authorization!, realmSecretSeed)
              : retrieveTokenClaim(authorization!, realmSecretSeed);
          if (await isSessionRevoked(dbAdapter, session.user, session.iat)) {
            throw new AuthenticationError(
              AuthenticationErrorMessages.SessionRevoked,
            );
          }
          token = session;
        }
      } catch (e) {
        if (e instanceof AuthenticationError) {
          await sendResponseForUnauthorizedRequest(ctxt, e.message);
          return;
        }
        throw e;
      }

      // A delegated session reads one realm on its user's behalf, and
      // authenticates here for that realm alone: naming any other realm refuses
      // the request as a token that does not belong there, whatever the user
      // may read in it. The realm refuses such a token the same way wherever
      // it asks for one. A realm anyone may read answers the request without
      // asking for a token, and this refuses it all the same, since a
      // delegated session has no business outside its realm.
      if (token.delegated) {
        let boundRealm = token.realm ? ensureTrailingSlash(token.realm) : '';
        if (realmList.some((realmURL) => realmURL !== boundRealm)) {
          await sendResponseForUnauthorizedRequest(
            ctxt,
            AuthenticationErrorMessages.TokenInvalid,
          );
          return;
        }
      }

      // A diagnostic session scoped to its card's realm authenticates here only
      // for a request that names that realm alone. One scoped to the owner's
      // read set authenticates as the owner, and the realms the owner can't
      // read are judged below as they are for any of the owner's sessions.
      // Each use is logged on the diagnostic channel with the mint it came
      // from.
      if (token.diagnostic) {
        let claim = acceptedDiagnosticClaim(token, realmList);
        if (!claim) {
          await sendResponseForUnauthorizedRequest(
            ctxt,
            AuthenticationErrorMessages.TokenInvalid,
          );
          return;
        }
        diagnosticLog.info(
          `diagnostic session ${claim.id} read ${ctxt.method} ${ctxt.path} for realms ${realmList.join(', ')} as ${token.user}; minted for card ${claim.card}, operator note: ${JSON.stringify(claim.note)}`,
        );
      }

      // A render session reads as its user in any realm that user may read
      // and every writer of the realm it renders may read too, which is what
      // is judged below; a malformed one authenticates no one. Every endpoint
      // here only reads.
      let renderClaim = token.renderSession
        ? acceptedRenderSessionClaim(token)
        : undefined;
      if (token.renderSession && !renderClaim) {
        await sendResponseForUnauthorizedRequest(
          ctxt,
          AuthenticationErrorMessages.TokenInvalid,
        );
        return;
      }

      // Only the session's own claim makes a request a realm-authority
      // principal. A render tab marks every request it sends, but what it
      // renders is not always the realm's: a capture a user asks for, or a
      // command, renders on that user's ordinary session and is scoped as
      // them.
      principal = searchPrincipal(token.user, token.realmAuthority);
      let permissionsForAllRealms = await fetchUserPermissions(dbAdapter, {
        userId: token.user,
        onlyOwnRealms: false,
        includePublicRealms: true,
      });
      readableRealms = buildReadableRealms(
        permissionsForAllRealms,
        publishedRealmURLs,
      );

      // The readability above is built from the caller's own rows and, for a
      // realm they have no row of their own on, its `*` grant. A realm judges a
      // caller by the union of their row, its `*` grant, and its `users` grant
      // for any caller of the paired homeserver with a Boxel account, so each
      // realm still unreadable is judged here by the grants it shares with
      // callers, as the realm judges it.
      let unauthorizedRealms = realmList.filter(
        (realmURL) => !readableRealms.has(realmURL),
      );
      for (let realmURL of await realmsReadableThroughSharedGrants(
        dbAdapter,
        matrixClient,
        unauthorizedRealms,
        principal,
      )) {
        readableRealms.add(realmURL);
      }
      // A render reads a realm outside the one it renders only where every
      // writer of that realm could read it too (ADR 051 §1.3). Any other is
      // unreadable to it, as a realm its user can't read is.
      if (renderClaim) {
        let scope = await renderReadScope(
          dbAdapter,
          renderClaim.realm,
          matrixClient.serverName,
        );
        for (let realmURL of realmList) {
          if (
            readableRealms.has(realmURL) &&
            !(await scope.mayRead(realmURL))
          ) {
            readableRealms.delete(realmURL);
          }
        }
      }
      unauthorizedRealms = realmList.filter(
        (realmURL) => !readableRealms.has(realmURL),
      );
      // A delegated session is never a policy's to admit. Its user reads the
      // realm it is bound to outright, or the session is refused, as the realm
      // refuses a delegated session whose user no longer reads it, so no realm
      // is ever carried as a grant candidate for it.
      if (token.delegated && unauthorizedRealms.length > 0) {
        await sendResponseForUnauthorizedRequest(
          ctxt,
          AuthenticationErrorMessages.PermissionMismatch,
        );
        return;
      }
      if (unreadableRealms === 'refuse' && unauthorizedRealms.length > 0) {
        await sendResponseForForbiddenRequest(
          ctxt,
          `Insufficient permissions to read realms: ${unauthorizedRealms.join(
            ', ',
          )}`,
        );
        return;
      }
    }

    // A realm the caller may not read is carried forward rather than refused.
    // Its rows are then whatever its own policy grants this caller, which is
    // commonly none — and a realm contributing no rows does not refuse the
    // realms alongside it. A verified caller therefore never has one realm's
    // permissions decide the answer for another's.
    //
    // An archived realm is not one of them. Archiving a realm is what takes
    // every caller's permission on it away, so it is unreadable to everyone,
    // and it stays sealed whatever its policy says: nothing is served from an
    // archived realm to anyone.
    //
    // Nor is any realm a realm-authority principal cannot read. That
    // principal is a render, and what a render produces is served to every
    // viewer, so it reads what the realm ACL grants it and nothing more: no
    // policy is asked about it, and a realm it cannot read contributes no rows
    // to it, as an archived realm contributes none to anyone.
    let readable = realmList.filter((realmURL) => readableRealms.has(realmURL));
    let unreadable = realmList.filter(
      (realmURL) => !readableRealms.has(realmURL),
    );
    let grantCandidates: string[] = [];
    if (principal?.kind !== 'realm-authority') {
      let archived = await archivedRealmURLs(dbAdapter, unreadable);
      grantCandidates = unreadable.filter(
        (realmURL) =>
          !archived.has(realmURL) &&
          (!anonymousCallers || anonymousCallers.has(realmURL)),
      );
    }

    (ctxt.state as Record<string, unknown>)[MULTI_REALM_AUTH_STATE] = {
      realmList: readable,
      grantCandidates,
      ...(principal === undefined ? {} : { principal }),
      ...(anonymousCallers ? { anonymousCallers } : {}),
      ...(oauthCaller ? { oauthCaller: true as const } : {}),
    } satisfies MultiRealmAuthorizationState;

    await next();
  };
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

// The realms among `urls` that are not archived. An archived realm is
// sealed and serves no rows to anyone, so it is never asked to admit anyone.
async function notArchived(
  dbAdapter: DBAdapter,
  urls: string[],
): Promise<string[]> {
  let archived = await archivedRealmURLs(dbAdapter, urls);
  return urls.filter((url) => !archived.has(url));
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

// The realms among `urls` that let `principal` read them through a grant they
// share with callers rather than through a row of the caller's own: their `*`
// grant, which lets anyone read, or their `users` grant, which lets any caller
// of the paired homeserver with a Boxel account read, judged as
// `effectiveRealmPermissions` judges it (ADR 004 §1.4).
//
// The `users` grant is a user's alone. A realm-authority principal is a render,
// and what it renders is served to every viewer, signed in or not, so it reads
// only what the realm's ACL grants it by name or grants everyone.
//
// The user's account is looked up in the realm server's `users` table (see
// `accountCheck`), and only when one of the realms carries a `users` grant,
// once however many do, so a search naming none costs no query. A session
// alone is not taken as proof of an account: a token signed with the realm
// secret seed can name any user, and the realm judges the same token by the
// same table. An archived realm is sealed, and lets no one read it.
async function realmsReadableThroughSharedGrants(
  dbAdapter: DBAdapter,
  matrixClient: MatrixClient,
  urls: string[],
  principal: SearchPrincipal | undefined,
): Promise<string[]> {
  if (urls.length === 0) {
    return [];
  }
  let rows = (await query(dbAdapter, [
    `SELECT realm_url, username FROM realm_user_permissions
     WHERE username IN ('*', 'users') AND read = true
     AND realm_url NOT IN (SELECT url FROM realm_metadata WHERE archived_at IS NOT NULL)
     AND realm_url IN (`,
    ...separatedByCommas(urls.map((url) => [param(url)])),
    ')',
  ] as Expression)) as { realm_url: string; username: string }[];
  let readable = new Set(
    rows
      .filter(({ username }) => username === '*')
      .map(({ realm_url }) => ensureTrailingSlash(realm_url)),
  );
  let readableToUsers = rows
    .filter(({ username }) => username === 'users')
    .map(({ realm_url }) => ensureTrailingSlash(realm_url))
    .filter((realmURL) => !readable.has(realmURL));
  if (
    readableToUsers.length > 0 &&
    principal?.kind === 'user' &&
    isUserOfMatrixServer(principal.user, matrixClient.serverName) &&
    (await userExists(dbAdapter, principal.user))
  ) {
    for (let realmURL of readableToUsers) {
      readable.add(realmURL);
    }
  }
  return [...readable];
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
