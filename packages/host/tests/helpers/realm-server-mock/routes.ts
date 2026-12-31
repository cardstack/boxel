import {
  applyFederatedRowBudget,
  applyServerSearchPageBound,
  buildSearchErrorResponse,
  baseRealm,
  DURING_PRERENDER_HEADER,
  emptySearchEntryDocument,
  ensureTrailingSlash,
  markPolicyScoped,
  parseRealmsFromPayload,
  parseSearchEntryQueryFromPayload,
  parseSearchRequestPayload,
  policyScopedRealms,
  SearchRequestError,
  sanitizeLoggingCorrelationId,
  searchEntryRealms,
  SupportedMimeType,
  X_BOXEL_LOGGING_CORRELATION_ID_HEADER,
  type RealmInfo,
  type EntryCollectionDocument,
  type PrerenderedHtmlFormat,
  type SearchEntryQuery,
  type VirtualNetwork,
} from '@cardstack/runtime-common';

import {
  admitsNothing,
  errorsDocument,
  isNamedQueryPayload,
  isOperationFailure,
  namedQueryRendering,
  resolveNamedQuery,
  searchPrincipal,
} from '@cardstack/runtime-common/card-operations';
import { makeCardTypeSummaryDoc } from '@cardstack/runtime-common/document-types';

import ENV from '@cardstack/host/config/environment';
import { claimsFromRawToken } from '@cardstack/host/services/realm';

import { getRoomIdForRealmAndUser } from '../mock-matrix/_utils';
import { createJWT, testRealmSecretSeed } from '../test-auth';
import {
  getTestRealmRegistry,
  isInProcessRealmURL,
} from '../test-realm-registry';

import type { TestRealmAdapter } from '../adapter';

import type { RealmServerMockRoute, RealmServerMockState } from './types';
import type { LinkStrategy } from '@cardstack/base/operations';

const TEST_MATRIX_USER = '@testuser:localhost';

// Module-level override for the /_catalog-realms mock endpoint. Tests that
// pretend a local test realm *is* the catalog (e.g. catalog-app-browse) need
// the realm-server mock to return their test realm URL instead of the real
// ENV.resolvedCatalogRealmURL. Because the mock route handler is registered
// once at module load time and shared across all tests in a run, this must be
// module-level mutable state rather than per-test instance state. Always pair
// setCatalogRealmURL with resetCatalogRealmURL in afterEach to avoid leaking
// overrides between test modules.
let catalogRealmURLOverrides: string[] = [];

export function setCatalogRealmURL(...urls: string[]) {
  catalogRealmURLOverrides = urls.map(ensureTrailingSlash);
}

export function resetCatalogRealmURL() {
  catalogRealmURLOverrides = [];
}

const realmServerRoutes = new Map<string, RealmServerMockRoute>();

function normalizeRoutePath(path: string): string {
  return path.startsWith('/') ? path : `/${path}`;
}

export function registerRealmServerRoute(route: RealmServerMockRoute) {
  realmServerRoutes.set(normalizeRoutePath(route.path), route);
}

// For a test that stands in one endpoint for its own duration: remove the
// route when the test is done, so it never answers another test's request.
export function unregisterRealmServerRoute(path: string) {
  realmServerRoutes.delete(normalizeRoutePath(path));
}

export function getRealmServerRoute(
  url: URL,
): RealmServerMockRoute | undefined {
  return realmServerRoutes.get(url.pathname);
}

export function registerDefaultRoutes() {
  registerSearchRoutes();
  registerInfoRoutes();
  registerTypesRoutes();
  registerCatalogRoutes();
  registerAuthRoutes();
  registerArchiveRoutes();
  registerPublishRoutes();
  registerOAuthProviderRoutes();
}

// The OAuth provider's discovery document, which the app reads to learn
// whether the provider is on (`services/oauth-provider.ts`): the profile menu
// asks when it opens, until the realm server has given a definite answer. The realm server answers 404 while the provider is
// off, as it is here. A test that turns it on stands in its own route for the
// test's duration and puts this one back.
export const OAUTH_DISCOVERY_PATH = '/.well-known/oauth-authorization-server';

function registerOAuthProviderRoutes() {
  registerRealmServerRoute({
    path: OAUTH_DISCOVERY_PATH,
    handler: async (req) => {
      if (req.method !== 'GET') {
        return null;
      }
      return new Response(null, { status: 404 });
    },
  });
}

// The test environment points `ENV.realmServerURL` at the fake `http://test-realm`
// host (config/environment.js), so every realm-server call a test makes through
// the network service lands here. An endpoint with no route escapes to the real
// network and fails, which is harmless — nothing asserts on these — but it
// accounted for 43 failed fetches per CI run, and that noise is what error
// triage has to read past.
//
// These answer only the background calls nobody asserted on. A test that cares
// about one of these endpoints stubs the service method instead (see
// `stubAllocateUnlistedPath` in acceptance/host-submode-test.gts), and a stub
// takes precedence over any of this. Anything other than the method the client
// actually uses returns null, so it falls through rather than being answered
// with a fabricated result.
//
// Only requests that go through the network service can be answered here, since
// that is where this mock is mounted (see ensureRealmServerMockState). Notably
// that excludes `_client-telemetry`: client-telemetry.ts flushes through
// `globalThis.fetch` deliberately, so a route for it would never be consulted —
// its 9 escapes per run belong to tests that opt into telemetry under
// `isTesting()`, and the fix belongs in that opt-in, not here.
function registerPublishRoutes() {
  registerRealmServerRoute({
    path: '/_boxel-claimed-domains',
    handler: async (req) => {
      if (req.method !== 'GET') {
        return null;
      }
      // 404 is the realm server's "nothing claimed for this realm" answer,
      // which `fetchBoxelClaimedDomain` maps to null.
      return new Response(null, { status: 404 });
    },
  });

  registerRealmServerRoute({
    path: '/_unlisted-realm-path',
    handler: async (req) => {
      if (req.method !== 'POST') {
        return null;
      }
      let sourceRealmURL = '';
      try {
        ({ sourceRealmURL } = (await req.clone().json()) as {
          sourceRealmURL: string;
        });
      } catch {
        // A malformed body is the caller's business, not this mock's; answer
        // with an empty source rather than throwing inside the handler.
      }
      return new Response(
        JSON.stringify({
          data: {
            type: 'unlisted-realm-path',
            attributes: {
              sourceRealmURL,
              slug: unlistedSlugFor(sourceRealmURL),
            },
          },
        }),
        { status: 200, headers: { 'content-type': SupportedMimeType.JSONAPI } },
      );
    },
  });
}

// The real slug is server-issued and opaque; this only has to be stable, since
// a test asserting on a particular slug stubs `allocateUnlistedPath`.
function unlistedSlugFor(sourceRealmURL: string): string {
  let slug = sourceRealmURL
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `unlisted-${slug || 'realm'}`;
}

// The realms a federated request names, with a registered prefix resolved to
// the URL it maps onto. The host sends a realm as its caller spelled it, which
// may be a prefix (`@cardstack/catalog/`, a test's `@test/mapped/`); the mock
// looks realms up by URL. Only a prefix is resolved: the host's network also
// maps the env-mode live test realm onto `https://localhost:4202/test/`, which
// a general URL rewrite would turn back into a URL no test realm serves.
function realmsFromPayload(payload: unknown, mountedVirtualNetwork: unknown) {
  let virtualNetwork = mountedVirtualNetwork as VirtualNetwork | undefined;
  return parseRealmsFromPayload(
    payload,
    virtualNetwork
      ? (realm) =>
          virtualNetwork.isRegisteredPrefix(realm)
            ? virtualNetwork.toURL(realm).href
            : realm
      : undefined,
  );
}

function registerSearchRoutes() {
  registerRealmServerRoute({
    path: '/_federated-search',
    handler: async (req, _url, state) => {
      let realmList: string[];
      let payload: unknown;
      try {
        payload = await parseSearchRequestPayload(req);
        realmList = realmsFromPayload(payload, state.mountedVirtualNetwork);
      } catch (e) {
        if (e instanceof SearchRequestError) {
          return buildSearchErrorResponse(e.message);
        }
        throw e;
      }

      // Mirror the realm-server's `handle-search`: a request naming a
      // declared query is answered with the realm's own resolution of it,
      // read through the first realm the request names that is in process,
      // and its results carry what the declaration's link strategy lets them,
      // with the formats it declares unshareable served data-only. A render's
      // search is the exception, as it is there: it keeps each row's stored
      // links and every format's markup whatever the query declares, because
      // the render resolves the cards those links name itself, and what it
      // draws is governed as the embedding card's own markup.
      let duringRender =
        (req.headers.get(DURING_PRERENDER_HEADER) ?? '').length > 0;
      let links: LinkStrategy = 'full';
      let unshareableFormats: PrerenderedHtmlFormat[] = [];
      // What a realm that checks permissions is asked, which is what the
      // request asked: a named query is resolved by that realm itself.
      let wirePayload = payload;
      let resolvedByServer = isNamedQueryPayload(payload);
      let requested = realmList;
      let unresolved = false;
      let admittingNothing = false;
      if (isNamedQueryPayload(payload)) {
        let resolvingRealm = realmList
          .map(
            (realmURL) =>
              getTestRealmRegistry().get(ensureTrailingSlash(realmURL))?.realm,
          )
          .find(Boolean);
        if (!resolvingRealm) {
          // As there, a declaration no realm can be read through searches no
          // realm, and the result is empty and marked incomplete rather than
          // refused.
          unresolved = true;
          payload = { ...namedQueryRendering(payload), realms: realmList };
        } else {
          try {
            // Only a realm-authority session is a realm-authority principal,
            // as it is on the realm server: a render a user asked for runs on
            // their ordinary session.
            let resolved = await resolveNamedQuery(
              resolvingRealm.operationCore,
              payload,
              {
                principal: searchPrincipal(
                  authenticatedUser(req),
                  realmAuthoritySession(req),
                ),
                realms: realmList,
              },
            );
            if (admitsNothing(resolved)) {
              // As there, a caller who may not read the type's module is
              // answered as a declared query that admits nothing answers
              // them, by every realm the request names.
              admittingNothing = true;
              payload = { ...namedQueryRendering(payload), realms: realmList };
            } else {
              payload = resolved.query;
              realmList = resolved.query.realms!;
              links = duringRender ? 'full' : resolved.links;
              unshareableFormats = duringRender
                ? []
                : resolved.unshareableFormats;
            }
          } catch (e) {
            if (isOperationFailure(e)) {
              return new Response(JSON.stringify(errorsDocument(e.error)), {
                status: e.error.status,
                headers: { 'content-type': SupportedMimeType.CardJson },
              });
            }
            throw e;
          }
        }
      }

      let parsed;
      try {
        parsed = parseSearchEntryQueryFromPayload(payload);
      } catch (e) {
        if (e instanceof SearchRequestError) {
          return buildSearchErrorResponse(e.message);
        }
        throw e;
      }

      // Mirror the realm-server's `handle-search` page bounds: a search with
      // no page is clamped to the default page, and an explicit page above the
      // absolute maximum is clamped to it — on either leg, and during a render
      // too, as it is there.
      parsed.itemQuery = applyServerSearchPageBound(parsed.itemQuery);
      // The realms then share the absolute maximum, as there. The server
      // counts the realms that contribute rows; whether a permission-checking
      // realm contributes is known here only once it answers, so this counts
      // every realm the request names.
      parsed.itemQuery = applyFederatedRowBudget(
        parsed.itemQuery,
        new Set(realmList).size,
      );

      // Mirror the realm-server's `handle-search`: read the client's
      // correlation id off the request and thread it into searchEntryRealms,
      // so the real `realm:search-timing` line is emitted (and observable by
      // host integration tests) keyed by the id the client minted.
      let loggingCorrelationId = sanitizeLoggingCorrelationId(
        req.headers.get(X_BOXEL_LOGGING_CORRELATION_ID_HEADER),
      );

      // A realm that checks permissions is asked through its own `_search`,
      // on the session the caller holds there, so its ACL and its policy
      // decide what it contributes, as they do on the realm server: rows the
      // caller reads, rows their grants admit, or none. Its answer carries
      // its own policy-scoped mark. One that fails to answer carries none, so
      // it is marked here where the session the realm hands the caller does
      // not read it, as the server marks every realm the caller does not
      // read. A render's search is the exception, as it runs under realm
      // authority there and reads every realm.
      //
      // Every other realm is read from the permissions this mock holds for
      // it: a realm the caller does not read contributes no rows, and is
      // marked policy-scoped as one the server consults a policy for.
      let user = authenticatedUser(req);
      let asksRealm = (realmURL: string) =>
        !duringRender &&
        getTestRealmRegistry().get(ensureTrailingSlash(realmURL))
          ?.sessionPermissionsFor !== undefined;
      let unanswered: UnansweredRealms = { unread: new Set() };
      let readable = (realmURL: string) =>
        duringRender ||
        (asksRealm(realmURL)
          ? !unanswered.unread.has(ensureTrailingSlash(realmURL))
          : callerReads(state, realmURL));
      let realms = realmList.map((realmURL) => {
        if (admittingNothing) {
          return {
            url: realmURL,
            searchEntries: async (query: SearchEntryQuery) =>
              emptySearchEntryDocument(query),
          };
        }
        if (asksRealm(realmURL)) {
          return permissionCheckingRealm(
            realmURL,
            wirePayload,
            user,
            loggingCorrelationId,
            state,
            unanswered,
          );
        }
        // A realm the caller reads is one the declaration would have
        // searched, so it counts as one that did not answer. Every other
        // realm answers with no rows below.
        if (unresolved && readable(realmURL)) {
          return undefined;
        }
        if (readable(realmURL)) {
          return getSearchEntrySearchableRealmForURL(realmURL, payload);
        }
        return {
          url: realmURL,
          searchEntries: async (query: SearchEntryQuery) =>
            emptySearchEntryDocument(query),
        };
      });
      let searched = await searchEntryRealms(realms, parsed, {
        ...(loggingCorrelationId ? { loggingCorrelationId } : {}),
        ...(links !== 'full' ? { links } : {}),
        ...(unshareableFormats.length > 0 ? { unshareableFormats } : {}),
      });
      if (unanswered.anonymousRefusal) {
        return new Response(unanswered.anonymousRefusal, { status: 401 });
      }
      let combined = markPolicyScoped(
        searched,
        policyScopedRealms({ realms: requested, readable, resolvedByServer }),
      );

      return new Response(JSON.stringify(combined), {
        status: 200,
        headers: { 'content-type': SupportedMimeType.CardJson },
      });
    },
  });
}

function registerInfoRoutes() {
  registerRealmServerRoute({
    path: '/_federated-info',
    handler: async (req, _url, state) => {
      let payload;
      try {
        payload = await parseSearchRequestPayload(req.clone());
      } catch (e) {
        if (e instanceof SearchRequestError) {
          return buildSearchErrorResponse(e.message);
        }
        throw e;
      }

      let realmList: string[];
      try {
        realmList = realmsFromPayload(payload, state.mountedVirtualNetwork);
      } catch (e) {
        if (e instanceof SearchRequestError) {
          return buildSearchErrorResponse(e.message);
        }
        throw e;
      }

      // As the realm server's `_federated-info` does, a request naming a
      // realm the caller does not read is refused whole: one that
      // authenticated nobody is told to, and a signed-in caller is forbidden.
      // A realm's policy admits no one here.
      let unreadable = realmList.filter(
        (realmURL) => !callerReads(state, realmURL),
      );
      if (unreadable.length > 0) {
        let authenticated = authenticatedUser(req) !== undefined;
        return new Response(
          authenticated
            ? `Insufficient permissions to read realms: ${unreadable.join(', ')}`
            : `Authorization required for realms: ${unreadable.join(', ')}`,
          { status: authenticated ? 403 : 401 },
        );
      }

      let data: { id: string; type: 'realm-info'; attributes: RealmInfo }[] =
        [];
      let publicReadableRealms: string[] = [];

      for (let realmURL of realmList) {
        let info = await getRealmInfoForURL(realmURL);
        if (!info) {
          continue;
        }
        if (info.visibility === 'public') {
          publicReadableRealms.push(ensureTrailingSlash(realmURL));
        }
        // The batch always lists a realm's host URLs, as the realm server's
        // does; the test realms have none.
        data.push({
          id: realmURL,
          type: 'realm-info',
          attributes: { ...info, hostURLs: info.hostURLs ?? [] },
        });
      }

      let headers: Record<string, string> = {
        'content-type': SupportedMimeType.RealmInfo,
      };
      if (publicReadableRealms.length > 0) {
        headers['x-boxel-realms-public-readable'] =
          publicReadableRealms.join(',');
      }

      return new Response(JSON.stringify({ data }), {
        status: 200,
        headers,
      });
    },
  });
}

function registerTypesRoutes() {
  registerRealmServerRoute({
    path: '/_federated-types',
    handler: async (req) => {
      let payload;
      try {
        payload = await parseSearchRequestPayload(req.clone());
      } catch (e) {
        if (e instanceof SearchRequestError) {
          return buildSearchErrorResponse(e.message);
        }
        throw e;
      }

      let realmList: string[];
      try {
        realmList = parseRealmsFromPayload(payload);
      } catch (e) {
        if (e instanceof SearchRequestError) {
          return buildSearchErrorResponse(e.message);
        }
        throw e;
      }

      let searchKey = (payload as Record<string, unknown>).searchKey as
        | string
        | undefined;
      let page = (payload as Record<string, unknown>).page as
        | { number: number; size: number }
        | undefined;

      let registry = getTestRealmRegistry();
      let allEntries: {
        id: string;
        type: 'card-type-summary';
        attributes: {
          displayName: string;
          total: number;
          iconHTML: string;
          kind: 'instance' | 'file';
        };
        meta: { realmURL: string };
      }[] = [];

      for (let realmURL of realmList) {
        let normalizedURL = ensureTrailingSlash(realmURL);
        let registryEntry = registry.get(normalizedURL);
        if (registryEntry?.realm) {
          let summaries =
            await registryEntry.realm.realmIndexQueryEngine.fetchCardTypeSummary();
          let doc = makeCardTypeSummaryDoc(summaries);
          for (let entry of doc.data) {
            allEntries.push({
              ...entry,
              type: 'card-type-summary' as const,
              meta: { realmURL: normalizedURL },
            });
          }
        }
      }

      // Apply searchKey filter
      if (searchKey) {
        let term = searchKey.toLowerCase();
        allEntries = allEntries.filter((entry) =>
          entry.attributes.displayName.toLowerCase().includes(term),
        );
      }

      // Sort alphabetically by displayName so pagination returns a stable order
      allEntries.sort((a, b) =>
        (a.attributes.displayName ?? '').localeCompare(
          b.attributes.displayName ?? '',
        ),
      );

      let total = allEntries.length;

      // Apply pagination
      if (page) {
        let start = page.number * page.size;
        allEntries = allEntries.slice(start, start + page.size);
      }

      return new Response(
        JSON.stringify({
          data: allEntries,
          meta: { page: { total } },
        }),
        {
          status: 200,
          headers: { 'content-type': SupportedMimeType.CardTypeSummary },
        },
      );
    },
  });
}

function registerCatalogRoutes() {
  registerRealmServerRoute({
    path: '/_catalog-realms',
    handler: async () => {
      let catalogURLs = (
        catalogRealmURLOverrides.length > 0
          ? [...catalogRealmURLOverrides, ENV.resolvedSkillsRealmURL]
          : [ENV.resolvedCatalogRealmURL, ENV.resolvedSkillsRealmURL]
      )
        .filter(Boolean)
        .map((url) => ensureTrailingSlash(url as string));
      let data = catalogURLs.map((realmURL) => ({
        id: realmURL,
        type: 'catalog-realm',
      }));
      return new Response(JSON.stringify({ data }), {
        status: 200,
        headers: { 'content-type': SupportedMimeType.JSONAPI },
      });
    },
  });
}

function registerAuthRoutes() {
  registerRealmServerRoute({
    path: '/_public-realms',
    handler: async (_req, _url, state: RealmServerMockState) => {
      let data = [...state.publicReadableRealms].map(
        ([realmURL, { name }]) => ({
          type: 'public-realm',
          id: realmURL,
          attributes: { name, iconURL: null, backgroundURL: null },
        }),
      );
      return new Response(JSON.stringify({ data }), {
        status: 200,
        headers: { 'content-type': SupportedMimeType.JSONAPI },
      });
    },
  });
  registerRealmServerRoute({
    path: '/_realm-auth',
    handler: async (_req, _url, state: RealmServerMockState) => {
      if (state.failRealmAuth) {
        return new Response('realm server unreachable', { status: 503 });
      }
      let realmServerURL = ensureTrailingSlash(_url.origin);
      const authTokens: Record<string, string> = {};
      let accessibleRealms = [...state.realmPermissions.entries()];
      if (_url.searchParams.get('include-public') !== 'false') {
        for (let realmURL of state.publicReadableRealms.keys()) {
          if (!state.realmPermissions.has(realmURL)) {
            accessibleRealms.push([realmURL, ['read']]);
          }
        }
      }
      for (let [realmURL, permissions] of accessibleRealms) {
        // Published copies are left out of enumeration, as the real
        // `_realm-auth` leaves them out.
        if (state.editablePublishedRealms.has(realmURL)) {
          continue;
        }
        // Archived realms are omitted from enumeration, matching the real
        // `_realm-auth` so the active workspace list excludes them.
        if (state.archivedRealms.has(realmURL)) {
          continue;
        }
        if (state.ensureSessionRoom) {
          await state.ensureSessionRoom(realmURL, TEST_MATRIX_USER);
        }
        authTokens[realmURL] = createJWT(
          {
            user: TEST_MATRIX_USER,
            sessionRoom: getRoomIdForRealmAndUser(realmURL, TEST_MATRIX_USER),
            permissions,
            realm: realmURL,
            realmServerURL,
            ...(state.realmsNamingPolicy.has(realmURL)
              ? { policy: true as const }
              : {}),
          },
          '1d',
          testRealmSecretSeed,
        );
      }
      return new Response(JSON.stringify(authTokens), { status: 200 });
    },
  });

  registerRealmServerRoute({
    path: '/_editable-published-realms',
    handler: async (_req, url, state: RealmServerMockState) => {
      let data = [...state.editablePublishedRealms].map(
        ([realmURL, { sourceRealmURL }]) => ({
          type: 'editable-published-realm',
          id: realmURL,
          attributes: {
            sourceRealmURL,
            session: createJWT(
              {
                user: TEST_MATRIX_USER,
                sessionRoom: getRoomIdForRealmAndUser(
                  realmURL,
                  TEST_MATRIX_USER,
                ),
                permissions: ['read', 'write'],
                realm: realmURL,
                realmServerURL: ensureTrailingSlash(url.origin),
              },
              '1d',
              testRealmSecretSeed,
            ),
          },
        }),
      );
      return new Response(JSON.stringify({ data }), {
        status: 200,
        headers: { 'content-type': SupportedMimeType.JSONAPI },
      });
    },
  });

  registerRealmServerRoute({
    path: '/_realm-event-rooms',
    handler: async (req, _url, state: RealmServerMockState) => {
      let { realms } = (await req.json()) as { realms: string[] };
      let rooms: Record<string, string> = {};
      for (let realm of realms) {
        let roomId = state.realmEventRooms.get(ensureTrailingSlash(realm));
        if (roomId) {
          rooms[realm] = roomId;
        }
      }
      return new Response(JSON.stringify({ rooms }), {
        status: 200,
        headers: { 'content-type': SupportedMimeType.JSON },
      });
    },
  });

  registerRealmServerRoute({
    path: '/_server-session',
    handler: async (req) => {
      let data = await req.json();
      if (!data.access_token) {
        return new Response(
          JSON.stringify({
            errors: [`Request body missing 'access_token' property`],
          }),
          { status: 400 },
        );
      }
      return new Response(null, {
        status: 201,
        headers: {
          Authorization: createJWT(
            {
              user: TEST_MATRIX_USER,
              sessionRoom: 'test-auth-realm-server-session-room',
            },
            '1d',
            testRealmSecretSeed,
          ),
        },
      });
    },
  });

  // Signing out of the app signs the user's secure windows out. The mock
  // keeps no secure sessions, so there is never anything to end.
  registerRealmServerRoute({
    path: '/_secure-sessions',
    handler: async (req) =>
      req.method === 'DELETE' ? new Response(null, { status: 204 }) : null,
  });

  // The app asks how many key notices the user hasn't seen when a session
  // starts, from every listing. The mock keeps none, so the badge stays
  // hidden unless a test stands in its own listing.
  for (let path of [
    '/_key-policy-notices',
    '/_key-limit-notices',
    '/_key-approval-notices',
  ]) {
    registerRealmServerRoute({
      path,
      handler: async (req) =>
        req.method === 'GET'
          ? new Response(JSON.stringify({ data: [], meta: { unread: 0 } }), {
              status: 200,
              headers: { 'content-type': 'application/vnd.api+json' },
            })
          : null,
    });
  }

  // The app reads the user's automation notices when a session starts, for
  // the dashboard's badges. The mock keeps none, so nothing is badged unless
  // a test stands in its own listing.
  registerRealmServerRoute({
    path: '/_automation-notices',
    handler: async (req) =>
      req.method === 'GET'
        ? new Response(JSON.stringify({ data: [], meta: { total: 0 } }), {
            status: 200,
            headers: { 'content-type': 'application/vnd.api+json' },
          })
        : null,
  });

  // The realm server edits a user's workspace list only when its Synapse
  // keeps an account for them. The mock keeps none, so it answers as the
  // server does for a user of another homeserver, and the app writes the list
  // to its mock Matrix itself. A test that wants the server to make the edit
  // stands in its own route.
  registerRealmServerRoute({
    path: '/_user-realms',
    handler: async (req) =>
      req.method === 'PATCH'
        ? new Response(
            JSON.stringify({
              errors: [{ status: '404', title: 'Not Found' }],
            }),
            {
              status: 404,
              headers: { 'content-type': SupportedMimeType.JSONAPI },
            },
          )
        : null,
  });

  registerRealmServerRoute({
    path: '/_delete-realm',
    handler: async (req, _url, state: RealmServerMockState) => {
      let body = (await req.json()) as {
        data?: { id?: string; type?: string };
      };
      let realmURL = body.data?.id;
      if (!realmURL || body.data?.type !== 'realm') {
        return new Response(
          JSON.stringify({ errors: ['Request body must include a realm id'] }),
          {
            status: 400,
            headers: { 'content-type': SupportedMimeType.JSONAPI },
          },
        );
      }

      let normalizedRealmURL = ensureTrailingSlash(realmURL);
      let permissions = state.realmPermissions.get(normalizedRealmURL);
      if (!permissions?.includes('write')) {
        return new Response(JSON.stringify({ errors: ['Forbidden'] }), {
          status: 403,
          headers: { 'content-type': SupportedMimeType.JSONAPI },
        });
      }

      state.realmPermissions.delete(normalizedRealmURL);
      getTestRealmRegistry().delete(normalizedRealmURL);

      return new Response(null, {
        status: 204,
        headers: { 'content-type': SupportedMimeType.JSONAPI },
      });
    },
  });
}

function registerArchiveRoutes() {
  registerRealmServerRoute({
    path: '/_archive-realm',
    handler: (req, _url, state) => handleArchiveToggle(req, state, true),
  });
  registerRealmServerRoute({
    path: '/_unarchive-realm',
    handler: (req, _url, state) => handleArchiveToggle(req, state, false),
  });
  registerRealmServerRoute({
    path: '/_archived-realms',
    handler: async (_req, _url, state: RealmServerMockState) => {
      let data: {
        type: 'realm';
        id: string;
        attributes: {
          archivedAt: string;
          name: string;
          iconURL: string | null;
          backgroundURL: string | null;
        };
      }[] = [];
      for (let [realmURL, { archivedAt }] of state.archivedRealms.entries()) {
        // The endpoint is scoped server-side to the realms the caller
        // administers; mirror that by surfacing only realms it can write.
        let permissions = state.realmPermissions.get(realmURL);
        if (!permissions?.includes('write')) {
          continue;
        }
        let info = await getRealmInfoForURL(realmURL);
        data.push({
          type: 'realm',
          id: realmURL,
          attributes: {
            archivedAt,
            name: info?.name ?? realmURL,
            iconURL: info?.iconURL ?? null,
            backgroundURL: info?.backgroundURL ?? null,
          },
        });
      }
      // Order most-recently-archived first, breaking ties by url, matching
      // fetchArchivedRealmsForAdministrator's `archived_at DESC, url ASC`.
      data.sort((a, b) => {
        if (a.attributes.archivedAt !== b.attributes.archivedAt) {
          return a.attributes.archivedAt < b.attributes.archivedAt ? 1 : -1;
        }
        return a.id.localeCompare(b.id);
      });
      return new Response(JSON.stringify({ data }), {
        status: 200,
        headers: { 'content-type': SupportedMimeType.JSONAPI },
      });
    },
  });
}

async function handleArchiveToggle(
  req: Request,
  state: RealmServerMockState,
  archive: boolean,
): Promise<Response> {
  let body = (await req.json()) as { data?: { id?: string; type?: string } };
  let realmURL = body.data?.id;
  if (!realmURL || body.data?.type !== 'realm') {
    return new Response(
      JSON.stringify({ errors: ['Request body must include a realm id'] }),
      { status: 400, headers: { 'content-type': SupportedMimeType.JSONAPI } },
    );
  }

  let normalizedRealmURL = ensureTrailingSlash(realmURL);
  let permissions = state.realmPermissions.get(normalizedRealmURL);
  if (!permissions?.includes('write')) {
    return new Response(JSON.stringify({ errors: ['Forbidden'] }), {
      status: 403,
      headers: { 'content-type': SupportedMimeType.JSONAPI },
    });
  }

  if (archive) {
    state.archivedRealms.set(normalizedRealmURL, {
      archivedAt: new Date().toISOString(),
    });
  } else {
    state.archivedRealms.delete(normalizedRealmURL);
  }

  return new Response(
    JSON.stringify({
      data: {
        type: 'realm',
        id: normalizedRealmURL,
        attributes: { archived: archive },
      },
    }),
    { status: 200, headers: { 'content-type': SupportedMimeType.JSONAPI } },
  );
}

// Whether the test user reads a realm outright. A realm this mock holds no
// permissions for is one it does not manage (base, skills, catalog), and is
// read as it always is.
function callerReads(state: RealmServerMockState, realmURL: string): boolean {
  let permissions = state.realmPermissions.get(ensureTrailingSlash(realmURL));
  return permissions === undefined || permissions.includes('read');
}

// What the permission-checking realms of one search that did not answer it
// leave the search to decide. `unread` holds those whose session for the
// caller does not read them, which the search marks policy-scoped.
// `anonymousRefusal` is set when one refused a caller who authenticated
// nobody: the realm server refuses the whole request with a 401 then, rather
// than answering for the realms that would admit them.
type UnansweredRealms = { unread: Set<string>; anonymousRefusal?: string };

// A realm that checks permissions, searched through its own `_search` route
// on the session `user` holds there, minted as the realm server mints it,
// with the permissions the realm computes for them. A request that
// authenticated nobody is sent without one. The request goes out over the
// virtual network the realm is mounted on, so the realm judges it exactly as
// it judges a search the host sends it directly. A refusal or a failure is
// thrown, which the fan-out counts as a realm that did not answer, and is
// recorded in `unanswered` for the search to answer as the server does.
function permissionCheckingRealm(
  realmURL: string,
  wirePayload: unknown,
  user: string | undefined,
  loggingCorrelationId: string | null,
  state: RealmServerMockState,
  unanswered: UnansweredRealms,
) {
  let url = ensureTrailingSlash(realmURL);
  let { sessionPermissionsFor } = getTestRealmRegistry().get(url)!;
  return {
    url,
    async searchEntries(_searchEntryQuery: SearchEntryQuery) {
      let { realms: _realms, ...wireQuery } = wirePayload as Record<
        string,
        unknown
      >;
      let headers: Record<string, string> = {
        Accept: SupportedMimeType.CardJson,
        'Content-Type': 'application/json',
      };
      if (user) {
        headers.Authorization = `Bearer ${createJWT(
          {
            user,
            sessionRoom: getRoomIdForRealmAndUser(url, user),
            permissions: await sessionPermissionsFor!(user),
            realm: url,
            realmServerURL: ensureTrailingSlash(ENV.realmServerURL),
          },
          '1d',
          testRealmSecretSeed,
        )}`;
      }
      if (loggingCorrelationId) {
        headers[X_BOXEL_LOGGING_CORRELATION_ID_HEADER] = loggingCorrelationId;
      }
      let response = await (
        state.mountedVirtualNetwork as VirtualNetwork
      ).fetch(new URL('_search', url).href, {
        method: 'QUERY',
        headers,
        body: JSON.stringify(wireQuery),
      });
      if (!response.ok) {
        let refusal = `${url} answered its search with ${response.status}: ${await response.text()}`;
        if (!user && response.status === 401) {
          unanswered.anonymousRefusal = refusal;
        }
        if (!user || !(await sessionPermissionsFor!(user)).includes('read')) {
          unanswered.unread.add(url);
        }
        throw new Error(refusal);
      }
      return (await response.json()) as EntryCollectionDocument;
    },
  };
}

// The user a request's realm-server token names. The mock issues its tokens
// unsigned, so there is nothing to verify, only a claim to read.
function authenticatedUser(req: Request): string | undefined {
  let authorization = req.headers.get('Authorization');
  if (!authorization) {
    return undefined;
  }
  return claimsFromRawToken(authorization.replace(/^Bearer /, '')).user;
}

function realmAuthoritySession(req: Request): boolean {
  let authorization = req.headers.get('Authorization');
  if (!authorization) {
    return false;
  }
  return (
    claimsFromRawToken(authorization.replace(/^Bearer /, '')).realmAuthority ===
    true
  );
}

// The entry searchable-realm resolver. In-process registry
// realms expose `searchEntries` directly; a live remote realm (base, skills,
// catalog on localhost:4201) is reached by passing the original wire payload
// through to its per-realm `_search` endpoint — the parsed query the
// fan-out hands us is the server's internal form and has no wire spelling,
// so the passthrough closes over the raw payload instead.
function getSearchEntrySearchableRealmForURL(
  realmURL: string,
  rawPayload: unknown,
):
  | {
      url?: string;
      searchEntries: (
        searchEntryQuery: SearchEntryQuery,
      ) => Promise<EntryCollectionDocument>;
    }
  | undefined {
  let registry = getTestRealmRegistry();
  let registryEntry = registry.get(ensureTrailingSlash(realmURL));
  if (registryEntry?.realm) {
    return registryEntry.realm;
  }

  let resolvedRealmURL = resolveRemoteRealmURL(realmURL);
  if (isInProcessRealmURL(resolvedRealmURL)) {
    // In-process realm not in the registry: there is no real server to
    // search, so treat it as unavailable. searchEntryRealms() drops undefined
    // entries.
    return undefined;
  }
  return {
    url: resolvedRealmURL,
    async searchEntries(_searchEntryQuery: SearchEntryQuery) {
      let { realms: _realms, ...wireQuery } = rawPayload as Record<
        string,
        unknown
      >;
      let url = new URL('_search', resolvedRealmURL);
      let response = await globalThis.fetch(url.href, {
        method: 'QUERY',
        headers: {
          Accept: SupportedMimeType.CardJson,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(wireQuery),
      });
      if (!response.ok) {
        let responseText = await response.text();
        throw new Error(
          `Remote realm search failed for ${resolvedRealmURL}: ${response.status} ${responseText}`,
        );
      }
      return (await response.json()) as EntryCollectionDocument;
    },
  };
}

async function getRealmInfoForURL(realmURL: string): Promise<RealmInfo | null> {
  let registry = getTestRealmRegistry();
  let normalizedRealmURL = ensureTrailingSlash(realmURL);
  let registryEntry = registry.get(normalizedRealmURL);
  if (registryEntry?.realm) {
    let owner = registryEntry.adapter.owner as
      | { isDestroying?: boolean; isDestroyed?: boolean }
      | undefined;
    if (owner?.isDestroying || owner?.isDestroyed) {
      registry.delete(normalizedRealmURL);
    } else {
      let info = await registryEntry.realm.getRealmInfo();
      let realmConfig = await readRealmConfigFromAdapter(registryEntry.adapter);
      if (realmConfig) {
        info = applyRealmConfigOverrides(info, realmConfig);
      }
      return info;
    }
  }

  let resolvedRealmURL = resolveRemoteRealmURL(realmURL);
  if (isInProcessRealmURL(resolvedRealmURL)) {
    // In-process realm that isn't (yet) in the registry — e.g. its setup
    // hasn't run, or a prior test's destroyed-owner entry was just evicted.
    // There is no real server to fall back to, so report it as unavailable
    // rather than fetching a non-existent host.
    return null;
  }
  try {
    let response = await globalThis.fetch(`${resolvedRealmURL}_info`, {
      method: 'QUERY',
      headers: { Accept: SupportedMimeType.RealmInfo },
    });
    if (!response.ok) {
      return null;
    }
    let json = await response.json();
    return json.data.attributes as RealmInfo;
  } catch (error) {
    return null;
  }
}

async function readRealmConfigFromAdapter(
  adapter: TestRealmAdapter,
): Promise<Record<string, unknown> | null> {
  await adapter.ready;
  let fileRef = await adapter.openFile('realm.json');
  if (!fileRef || typeof fileRef.content !== 'string') {
    return null;
  }
  try {
    let card = JSON.parse(fileRef.content) as {
      data?: { attributes?: Record<string, unknown> };
    };
    let attrs = card?.data?.attributes ?? {};
    // Flatten the card shape into the legacy sidecar key-set so the
    // overrides applier doesn't need to know about cardInfo. `name`
    // lives under cardInfo on the card (matching the CardDef slot),
    // every other migrated key sits on attributes directly.
    let cardInfo = (attrs as { cardInfo?: { name?: unknown } }).cardInfo;
    return {
      ...attrs,
      ...(cardInfo && typeof cardInfo.name === 'string'
        ? { name: cardInfo.name }
        : {}),
    } as Record<string, unknown>;
  } catch (error) {
    console.warn(
      `[realm-server-mock] _info invalid realm config ${JSON.stringify({
        error: String(error),
      })}`,
    );
    return null;
  }
}

function applyRealmConfigOverrides(
  info: RealmInfo,
  realmConfig: Record<string, unknown>,
): RealmInfo {
  return {
    ...info,
    name: (realmConfig.name as string | null | undefined) ?? info.name,
    backgroundURL:
      (realmConfig.backgroundURL as string | null | undefined) ??
      info.backgroundURL,
    iconURL: (realmConfig.iconURL as string | null | undefined) ?? info.iconURL,
    showAsCatalog:
      (realmConfig.showAsCatalog as boolean | null | undefined) ??
      info.showAsCatalog,
    realmUserId:
      (realmConfig.realmUserId as string | null | undefined) ??
      info.realmUserId,
    publishable:
      (realmConfig.publishable as boolean | null | undefined) ??
      info.publishable,
    lastPublishedAt:
      (realmConfig.lastPublishedAt as string | Record<string, string> | null) ||
      info.lastPublishedAt,
  };
}

function resolveRemoteRealmURL(realmURL: string): string {
  let normalizedRealmURL = ensureTrailingSlash(realmURL);
  if (normalizedRealmURL.startsWith(baseRealm.url)) {
    return ensureTrailingSlash(ENV.resolvedBaseRealmURL);
  }
  return normalizedRealmURL;
}
