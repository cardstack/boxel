import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { SupportedMimeType } from '@cardstack/runtime-common';
import { RUN_JOURNAL_PATH } from '@cardstack/runtime-common/automation-run-journal';
import {
  AI_BATCH_CALLBACK_PATH,
  AI_BATCHES_PATH,
} from '../../lib/openrouter-batches.ts';
import {
  MCP_RESOURCE_PATH,
  OAUTH_SIGN_IN_TOKEN_PATH,
  OPENROUTER_PASSTHROUGH_PATH,
  PLATFORM_OAUTH_CLIENTS_PATH,
  PLATFORM_SECRETS_PATH,
  POLICY_HELD_OPENINGS_PATH,
  REQUEST_FORWARD_PATH,
  SECURE_SESSION_PATH,
  SECURE_SESSIONS_PATH,
  USER_KEYS_PATH,
} from '../../lib/request-telemetry.ts';
import {
  OAUTH_AUTHORIZATION_PATH,
  OAUTH_INTERACTION_PATH,
} from '../../lib/oauth-provider/authorization.ts';
import { OAUTH_CONNECTIONS_PATH } from '../../lib/oauth-provider/connections.ts';
import {
  OAUTH_REGISTRATION_PATH,
  OAUTH_TOKEN_PATH,
} from '../../lib/oauth-provider/provider.ts';
import type { RouteDescription, RouteGuard } from '../../lib/route-guards.ts';
import {
  boxelApiResource,
  buildRegistry,
} from '../../lib/oauth-provider/registry.ts';
import { admitsRoute } from '@cardstack/runtime-common/oauth-route-admission';
import { setupCatalogTestSubset } from '../helpers/catalog-test-subset.ts';
import { testOAuthSecureOriginURL } from '../helpers/oauth-provider.ts';
import {
  prepareCredentials,
  REALM_KINDS,
  realmURLOf,
  Recording,
  runMatrix,
  setupMatrixServer,
  type Probe,
} from './harness.ts';

// The refusal matrix for the realm server's own routes. The realm server has
// no one pipeline: each route is guarded by a middleware chain or by a check
// in its handler, and the matrix samples a route for each of those with each
// set of options, at each level an OAuth token is admitted at (its posture),
// sent with every credential. A route that names a realm is sent once for
// each kind of realm. The last test fails when a posture has no sample. See
// `harness.ts`.

// The origin of the secure origin's pages, which the routes behind its
// sign-in and connections pages answer only.
const SECURE_ORIGIN = testOAuthSecureOriginURL.origin;

interface ServerProbe extends Probe {
  // The route the probe lands on, as `RealmServer.routeDescriptions()` names
  // it: its method (`*` for a route registered for every method) and path
  // pattern.
  lands: string;
}

// Routes that name no realm.
const SERVER_PROBES: ServerProbe[] = [
  {
    label: 'GET /_user-realms (read)',
    lands: 'GET /_user-realms',
    method: 'GET',
    path: '/_user-realms',
    accept: SupportedMimeType.JSONAPI,
  },
  {
    label: 'GET /_connect-status (anyone)',
    lands: 'GET /_connect-status',
    method: 'GET',
    path: '/_connect-status?site=http://nowhere.example/',
    accept: SupportedMimeType.JSON,
  },
  {
    label: 'POST /_connect-preview (read, the secure window)',
    lands: 'POST /_connect-preview',
    method: 'POST',
    path: '/_connect-preview',
    accept: SupportedMimeType.JSON,
    contentType: SupportedMimeType.JSON,
    body: 'not json',
  },
  {
    label: 'POST /_connect-code (write, the secure window)',
    lands: 'POST /_connect-code',
    method: 'POST',
    path: '/_connect-code',
    accept: SupportedMimeType.JSON,
    contentType: SupportedMimeType.JSON,
    body: 'not json',
  },
  {
    // A declared procedure no OAuth scope maps: Clear admits a user's own
    // session at read, and the route answers a session for each realm.
    label: 'POST /_realm-auth (read, no OAuth scope maps it)',
    lands: 'POST /_realm-auth',
    method: 'POST',
    path: '/_realm-auth?include-public=false',
    accept: SupportedMimeType.JSON,
  },
  {
    // It mints sessions as `/_realm-auth` does, and may give its caller
    // `write` on a copy, so Clear admits a user's own session at write.
    label: 'POST /_editable-published-realms (write, no OAuth scope maps it)',
    lands: 'POST /_editable-published-realms',
    method: 'POST',
    path: '/_editable-published-realms',
    accept: SupportedMimeType.JSONAPI,
  },
  {
    label: 'GET /_archived-realms (read)',
    lands: 'GET /_archived-realms',
    method: 'GET',
    path: '/_archived-realms',
    accept: SupportedMimeType.JSONAPI,
  },
  {
    label: 'POST /_create-realm (write)',
    lands: 'POST /_create-realm',
    method: 'POST',
    path: '/_create-realm',
    accept: SupportedMimeType.JSONAPI,
    contentType: SupportedMimeType.JSON,
    body: 'not json',
  },
  // The routes an OAuth scope maps that Clear admits a user to, at read and
  // at write.
  {
    label: 'GET /_user-display-name (read)',
    lands: 'GET /_user-display-name',
    method: 'GET',
    path: '/_user-display-name',
    accept: SupportedMimeType.JSONAPI,
  },
  {
    label: 'PATCH /_user-realms (write)',
    lands: 'PATCH /_user-realms',
    method: 'PATCH',
    path: '/_user-realms',
    accept: SupportedMimeType.JSONAPI,
    contentType: SupportedMimeType.JSON,
    body: 'not json',
  },
  // The sample of the routes the Boxel API maps at write whose procedure
  // refuses an `/mcp` caller (`refusesConnector`).
  {
    label: 'POST /_boxel-claimed-domains (write, refuses the connector)',
    lands: 'POST /_boxel-claimed-domains',
    method: 'POST',
    path: '/_boxel-claimed-domains',
    accept: SupportedMimeType.JSONAPI,
    contentType: SupportedMimeType.JSONAPI,
    body: 'not json',
  },
  // The routes no OAuth scope maps that Clear admits a user to, at read and
  // at write.
  {
    label: 'GET /_user (read, no OAuth scope maps it)',
    lands: 'GET /_user',
    method: 'GET',
    path: '/_user',
    accept: SupportedMimeType.JSONAPI,
  },
  {
    label: 'POST /_user (write, no OAuth scope maps it)',
    lands: 'POST /_user',
    method: 'POST',
    path: '/_user',
    accept: SupportedMimeType.JSONAPI,
    contentType: SupportedMimeType.JSON,
    body: 'not json',
  },
  {
    label: `GET ${USER_KEYS_PATH} (no OAuth scope maps it)`,
    lands: `GET ${USER_KEYS_PATH}`,
    method: 'GET',
    path: USER_KEYS_PATH,
    accept: SupportedMimeType.JSONAPI,
  },
  // The sample of the routes Clear admits a user's own session to at write,
  // behind `jwtMiddleware` alone, which no OAuth scope maps.
  {
    label: 'POST /_bot-commands (write, no OAuth scope maps it)',
    lands: 'POST /_bot-commands',
    method: 'POST',
    path: '/_bot-commands',
    accept: SupportedMimeType.JSONAPI,
    contentType: SupportedMimeType.JSONAPI,
    body: 'not json',
  },
  {
    label: 'POST /_prerender-module (render)',
    lands: 'POST /_prerender-module',
    method: 'POST',
    path: '/_prerender-module',
    accept: SupportedMimeType.JSONAPI,
    contentType: SupportedMimeType.JSON,
    body: 'not json',
  },
  {
    label: 'POST /_prerender-card (render)',
    lands: 'POST /_prerender-card',
    method: 'POST',
    path: '/_prerender-card',
    accept: SupportedMimeType.JSONAPI,
    contentType: SupportedMimeType.JSON,
    body: 'not json',
  },
  {
    label: 'DELETE /_secure-session',
    lands: 'DELETE /_secure-session',
    method: 'DELETE',
    path: '/_secure-session',
    accept: SupportedMimeType.JSONAPI,
  },
  {
    label: 'DELETE /_secure-sessions',
    lands: 'DELETE /_secure-sessions',
    method: 'DELETE',
    path: '/_secure-sessions?client=nope',
    accept: SupportedMimeType.JSONAPI,
  },
  {
    label: `POST ${OPENROUTER_PASSTHROUGH_PATH}`,
    lands: `POST ${OPENROUTER_PASSTHROUGH_PATH}`,
    method: 'POST',
    path: OPENROUTER_PASSTHROUGH_PATH,
    contentType: SupportedMimeType.JSON,
    body: 'not json',
  },
  {
    label: `POST ${REQUEST_FORWARD_PATH}`,
    lands: `POST ${REQUEST_FORWARD_PATH}`,
    method: 'POST',
    path: REQUEST_FORWARD_PATH,
    contentType: SupportedMimeType.JSON,
    body: '{}',
  },
  {
    label: 'POST /_grafana-reindex',
    lands: 'POST /_grafana-reindex',
    method: 'POST',
    path: '/_grafana-reindex',
  },
  {
    label: 'GET /_system-keys',
    lands: 'GET /_system-keys',
    method: 'GET',
    path: '/_system-keys',
    accept: SupportedMimeType.JSON,
  },
  {
    label: 'POST /_system-keys',
    lands: 'POST /_system-keys',
    method: 'POST',
    path: '/_system-keys',
    contentType: SupportedMimeType.JSON,
    accept: SupportedMimeType.JSON,
  },
  {
    label: `GET ${PLATFORM_OAUTH_CLIENTS_PATH}`,
    lands: `GET ${PLATFORM_OAUTH_CLIENTS_PATH}`,
    method: 'GET',
    path: PLATFORM_OAUTH_CLIENTS_PATH,
    accept: SupportedMimeType.JSON,
  },
  {
    label: 'GET /_standby',
    lands: 'GET /_standby',
    method: 'GET',
    path: '/_standby',
    accept: 'text/html',
  },
  {
    label: 'POST /_delegate-session',
    lands: 'POST /_delegate-session',
    method: 'POST',
    path: '/_delegate-session',
    contentType: SupportedMimeType.JSON,
    body: '{}',
  },
  {
    label: 'GET /_queue-status',
    lands: 'GET /_queue-status',
    method: 'GET',
    path: '/_queue-status',
  },
  {
    // The owner's incoming webhook, which the webhook signature credential
    // signs for.
    label: 'POST /_webhooks/:path',
    lands: 'POST /_webhooks/:webhookPath',
    method: 'POST',
    path: '/_webhooks/refusal-matrix',
    contentType: SupportedMimeType.JSON,
    body: '{}',
  },
  {
    label: `POST ${AI_BATCHES_PATH}`,
    lands: `POST ${AI_BATCHES_PATH}`,
    method: 'POST',
    path: AI_BATCHES_PATH,
    contentType: SupportedMimeType.JSON,
    body: '{}',
  },
  {
    // A run's reads of its batch path, which Clear admits at read.
    label: `GET ${RUN_JOURNAL_PATH}`,
    lands: `GET ${RUN_JOURNAL_PATH}`,
    method: 'GET',
    path: RUN_JOURNAL_PATH,
  },
  {
    label: `POST ${OAUTH_SIGN_IN_TOKEN_PATH} (sign in as you)`,
    lands: `POST ${OAUTH_SIGN_IN_TOKEN_PATH}`,
    method: 'POST',
    path: OAUTH_SIGN_IN_TOKEN_PATH,
    contentType: SupportedMimeType.JSON,
    body: 'not json',
  },
  {
    label: 'GET /_data-keys',
    lands: 'GET /_data-keys',
    method: 'GET',
    path: '/_data-keys',
    accept: SupportedMimeType.JSON,
  },
  {
    label: 'POST /_data-keys/reseal',
    lands: 'POST /_data-keys/reseal',
    method: 'POST',
    path: '/_data-keys/reseal',
    accept: SupportedMimeType.JSON,
  },
  {
    label: 'POST /_codemod/dry-runs',
    lands: 'POST /_codemod/dry-runs',
    method: 'POST',
    path: '/_codemod/dry-runs',
    contentType: SupportedMimeType.JSON,
    accept: SupportedMimeType.JSON,
  },
  {
    label: 'POST /_codemod/batches',
    lands: 'POST /_codemod/batches',
    method: 'POST',
    path: '/_codemod/batches',
    contentType: SupportedMimeType.JSON,
    accept: SupportedMimeType.JSON,
  },
  {
    label: 'PATCH /_codemod/batches/open',
    lands: 'PATCH /_codemod/batches/open',
    method: 'PATCH',
    path: '/_codemod/batches/open',
    contentType: SupportedMimeType.JSON,
    accept: SupportedMimeType.JSON,
  },
  {
    label: `GET ${PLATFORM_SECRETS_PATH}`,
    lands: `GET ${PLATFORM_SECRETS_PATH}`,
    method: 'GET',
    path: PLATFORM_SECRETS_PATH,
    accept: SupportedMimeType.JSON,
  },
  {
    label: 'POST /_diagnostic-render-token',
    lands: 'POST /_diagnostic-render-token',
    method: 'POST',
    path: '/_diagnostic-render-token',
    contentType: SupportedMimeType.JSON,
    body: 'not json',
  },
  {
    label: 'POST /_server-session',
    lands: 'POST /_server-session',
    method: 'POST',
    path: '/_server-session',
    contentType: SupportedMimeType.JSON,
    body: 'not json',
  },
  {
    label: `POST ${SECURE_SESSION_PATH} (password)`,
    lands: `POST ${SECURE_SESSION_PATH}`,
    method: 'POST',
    path: SECURE_SESSION_PATH,
    contentType: SupportedMimeType.JSON,
    body: 'not json',
    origin: SECURE_ORIGIN,
  },
  {
    label: `POST ${SECURE_SESSION_PATH}/google`,
    lands: `POST ${SECURE_SESSION_PATH}/google`,
    method: 'POST',
    path: `${SECURE_SESSION_PATH}/google`,
    contentType: SupportedMimeType.JSON,
    body: 'not json',
    origin: SECURE_ORIGIN,
  },
  {
    label: `POST ${SECURE_SESSIONS_PATH}/password-change`,
    lands: `POST ${SECURE_SESSIONS_PATH}/password-change`,
    method: 'POST',
    path: `${SECURE_SESSIONS_PATH}/password-change`,
    contentType: SupportedMimeType.JSON,
    body: 'not json',
    origin: SECURE_ORIGIN,
  },
  {
    // A delivery without a `stripe-signature` header is refused 400 for
    // every credential: the handler checks the signature itself.
    label: 'POST /_stripe-webhook',
    lands: 'POST /_stripe-webhook',
    method: 'POST',
    path: '/_stripe-webhook',
    contentType: SupportedMimeType.JSON,
    body: '{}',
  },
  {
    label: `POST ${AI_BATCH_CALLBACK_PATH}`,
    lands: `POST ${AI_BATCH_CALLBACK_PATH}`,
    method: 'POST',
    path: AI_BATCH_CALLBACK_PATH,
    contentType: SupportedMimeType.JSON,
    body: '{}',
  },
  {
    label: 'POST /_client-telemetry',
    lands: 'POST /_client-telemetry',
    method: 'POST',
    path: '/_client-telemetry',
    contentType: SupportedMimeType.JSON,
    body: 'not json',
  },
  {
    label: 'POST /_post-deployment',
    lands: 'POST /_post-deployment',
    method: 'POST',
    path: '/_post-deployment',
  },
  {
    label: 'GET /_invite-check',
    lands: 'GET /_invite-check',
    method: 'GET',
    path: '/_invite-check',
  },
  {
    label: 'POST /_handoff-redeem',
    lands: 'POST /_handoff-redeem',
    method: 'POST',
    path: '/_handoff-redeem',
    contentType: SupportedMimeType.JSON,
    body: 'not json',
  },
  {
    label: 'POST /_worker-request',
    lands: 'POST /_worker-request',
    method: 'POST',
    path: '/_worker-request',
    contentType: SupportedMimeType.JSON,
    body: '{}',
  },
  {
    label: `POST ${MCP_RESOURCE_PATH}`,
    lands: `POST ${MCP_RESOURCE_PATH}`,
    method: 'POST',
    path: MCP_RESOURCE_PATH,
    contentType: SupportedMimeType.JSON,
    body: 'not json',
  },
  {
    label: `GET ${OAUTH_AUTHORIZATION_PATH}`,
    lands: `GET ${OAUTH_AUTHORIZATION_PATH}`,
    method: 'GET',
    path: OAUTH_AUTHORIZATION_PATH,
  },
  {
    label: `POST ${OAUTH_TOKEN_PATH}`,
    lands: `POST ${OAUTH_TOKEN_PATH}`,
    method: 'POST',
    path: OAUTH_TOKEN_PATH,
    contentType: 'application/x-www-form-urlencoded',
    body: 'grant_type=nope',
  },
  {
    label: `GET ${OAUTH_INTERACTION_PATH}/:uid`,
    lands: `GET ${OAUTH_INTERACTION_PATH}/:uid`,
    method: 'GET',
    path: `${OAUTH_INTERACTION_PATH}/nope`,
  },
  {
    label: `POST ${OAUTH_REGISTRATION_PATH}`,
    lands: `POST ${OAUTH_REGISTRATION_PATH}`,
    method: 'POST',
    path: OAUTH_REGISTRATION_PATH,
    contentType: SupportedMimeType.JSON,
    body: 'not json',
  },
  {
    label: `GET ${OAUTH_CONNECTIONS_PATH}`,
    lands: `GET ${OAUTH_CONNECTIONS_PATH}`,
    method: 'GET',
    path: OAUTH_CONNECTIONS_PATH,
    accept: SupportedMimeType.JSON,
    origin: SECURE_ORIGIN,
  },
  {
    // Without the secure origin's `Origin`, refused before Google is asked.
    label: `GET ${SECURE_SESSION_PATH}/google`,
    lands: `GET ${SECURE_SESSION_PATH}/google`,
    method: 'GET',
    path: `${SECURE_SESSION_PATH}/google`,
  },
  {
    label: `GET ${OAUTH_AUTHORIZATION_PATH}/:uid`,
    lands: `GET ${OAUTH_AUTHORIZATION_PATH}/:uid`,
    method: 'GET',
    path: `${OAUTH_AUTHORIZATION_PATH}/nope`,
  },
  {
    // A ticket that was never issued, so spending it spends nothing.
    label: `GET ${OAUTH_INTERACTION_PATH}/:uid/finish`,
    lands: `GET ${OAUTH_INTERACTION_PATH}/:uid/finish`,
    method: 'GET',
    path: `${OAUTH_INTERACTION_PATH}/nope/finish?ticket=nope`,
  },
  {
    // Cleared at write for the realm's administrators alone, as unarchive,
    // delete, publish and unpublish are. The body names the public realm,
    // which the work refuses to archive, so an administrator is answered
    // 422 and nothing is archived.
    label: 'POST /_archive-realm (write, administrators)',
    lands: 'POST /_archive-realm',
    method: 'POST',
    path: '/_archive-realm',
    accept: SupportedMimeType.JSONAPI,
    contentType: SupportedMimeType.JSONAPI,
    body: JSON.stringify({ data: { type: 'realm', id: realmURLOf('public') } }),
  },
  {
    // No OAuth scope maps it; the body names no realm.
    label: 'POST /_unlisted-realm-path (administer)',
    lands: 'POST /_unlisted-realm-path',
    method: 'POST',
    path: '/_unlisted-realm-path',
    accept: SupportedMimeType.JSONAPI,
    contentType: SupportedMimeType.JSON,
    body: 'not json',
  },
  {
    // A user's list, which no OAuth scope maps, as `POST
    // /_realm-event-rooms` is cleared.
    label: 'GET /_public-realms (read, no OAuth scope maps it)',
    lands: 'GET /_public-realms',
    method: 'GET',
    path: '/_public-realms',
    accept: SupportedMimeType.JSONAPI,
  },
  {
    label: 'GET /_catalog-realms',
    lands: 'GET /_catalog-realms',
    method: 'GET',
    path: '/_catalog-realms',
    accept: SupportedMimeType.JSONAPI,
  },
];

// Routes that name a realm, sent once for each kind of realm.
const REALM_SCOPED_SERVER_PROBES: ServerProbe[] = [
  {
    // The realm server looks the realm up in its registry, then Clear checks
    // that the caller administers it, holding an OAuth token to read.
    label: 'GET /_host-urls (realm-owner)',
    lands: 'GET /_host-urls',
    method: 'GET',
    path: '/_host-urls?realm=<realm-encoded>',
    accept: SupportedMimeType.JSONAPI,
  },
  {
    // The realm is read from the body, then Clear checks that the caller
    // administers it, holding an OAuth token to write. The host URL isn't
    // http or https, so a caller it admits is answered 422 and nothing is
    // mounted.
    label: 'POST /_host-urls (realm-owner, write)',
    lands: 'POST /_host-urls',
    method: 'POST',
    path: '/_host-urls',
    accept: SupportedMimeType.JSONAPI,
    contentType: SupportedMimeType.JSONAPI,
    body: (realmURL) =>
      JSON.stringify({
        data: {
          type: 'host-url',
          attributes: { realmURL, url: 'ftp://nowhere.example/' },
        },
      }),
  },
  {
    // The realm is read from the body, then Clear checks that the caller
    // administers it, holding an OAuth token to write. The site named isn't
    // one the realm published, so a caller it admits is answered 404 and
    // nothing changes.
    label: 'POST /_host-urls/take-over-legacy-address (realm-owner, write)',
    lands: 'POST /_host-urls/take-over-legacy-address',
    method: 'POST',
    path: '/_host-urls/take-over-legacy-address',
    accept: SupportedMimeType.JSONAPI,
    contentType: SupportedMimeType.JSONAPI,
    body: (realmURL) =>
      JSON.stringify({
        data: {
          type: 'legacy-address-takeover',
          attributes: {
            realmURL,
            publishedRealmURL: 'http://nowhere.example/not-a-copy/',
          },
        },
      }),
  },
  {
    // A declared procedure: the server clears the caller to administer the
    // realm before the procedure runs.
    label: 'GET /_host-urls/visitor-access (realm-owner)',
    lands: 'GET /_host-urls/visitor-access',
    method: 'GET',
    path: '/_host-urls/visitor-access?realm=<realm-encoded>',
    accept: SupportedMimeType.JSONAPI,
  },
  {
    // Names the realm's published copy; the realm's administrators read it.
    lands: 'GET /_publish-progress',
    label: 'GET /_publish-progress (realm-owner of the source realm)',
    method: 'GET',
    path: '/_publish-progress?published_realm_url=<published-encoded>',
    accept: SupportedMimeType.JSONAPI,
  },
  {
    // The realm's administrators, whom Clear admits at read. None of the
    // realms has a report, so each of them is answered 404.
    label: 'GET /_codemod-report (administrators, read)',
    lands: 'GET /_codemod-report',
    method: 'GET',
    path: '/_codemod-report?realm=<realm-encoded>',
    accept: SupportedMimeType.JSONAPI,
  },
  {
    // The realm is read from the body, and its administrators are admitted at
    // write.
    label: 'POST /_codemod-notices/dismiss (administrators, write)',
    lands: 'POST /_codemod-notices/dismiss',
    method: 'POST',
    path: '/_codemod-notices/dismiss',
    accept: SupportedMimeType.JSONAPI,
    contentType: SupportedMimeType.JSON,
    body: (realmURL) => JSON.stringify({ realm: realmURL, version: 'any' }),
  },
  {
    // The realm's direct writers, in their own session only: Clear admits an
    // administrator at read, and refuses an OAuth token whatever it holds.
    label: `GET ${POLICY_HELD_OPENINGS_PATH} (administrators, own session, read)`,
    lands: `GET ${POLICY_HELD_OPENINGS_PATH}`,
    method: 'GET',
    path: `${POLICY_HELD_OPENINGS_PATH}?realm=<realm-encoded>`,
    accept: SupportedMimeType.JSONAPI,
  },
  {
    // The same, at write. No realm holds anything back, so a caller it
    // admits is answered 409 and nothing is allowed.
    label: `POST ${POLICY_HELD_OPENINGS_PATH} (administrators, own session, write)`,
    lands: `POST ${POLICY_HELD_OPENINGS_PATH}`,
    method: 'POST',
    path: POLICY_HELD_OPENINGS_PATH,
    accept: SupportedMimeType.JSONAPI,
    contentType: SupportedMimeType.JSON,
    body: (realmURL) =>
      JSON.stringify({
        data: {
          type: 'policy-held-openings',
          attributes: { realm: realmURL, confirmation: 'none' },
        },
      }),
  },
  {
    label: 'QUERY /_federated-info',
    lands: '* /_federated-info',
    method: 'QUERY',
    path: '/_federated-info',
    accept: SupportedMimeType.JSONAPI,
    contentType: SupportedMimeType.JSON,
    body: (realmURL) => JSON.stringify({ realms: [realmURL] }),
  },
  {
    label: 'QUERY /_federated-search',
    lands: '* /_federated-search',
    method: 'QUERY',
    path: '/_federated-search',
    accept: SupportedMimeType.CardJson,
    contentType: SupportedMimeType.JSON,
    body: (realmURL) => JSON.stringify({ realms: [realmURL] }),
  },
  {
    // The automations of the realm waiting on the caller's key approvals,
    // which only the realm's direct writers read.
    label: 'GET /_key-bindings/waiting (direct writer)',
    lands: 'GET /_key-bindings/waiting',
    method: 'GET',
    path: '/_key-bindings/waiting?realm=<realm-encoded>',
    accept: SupportedMimeType.JSONAPI,
  },
  {
    // The realm is read from the body, then Clear admits the caller at read
    // on it; the rest of the body is read only after, so a caller it admits
    // is answered 400 for naming no card.
    label: 'POST /_capture (read)',
    lands: 'POST /_capture',
    method: 'POST',
    path: '/_capture',
    accept: SupportedMimeType.JSONAPI,
    contentType: SupportedMimeType.JSONAPI,
    body: (realmURL) =>
      JSON.stringify({
        data: { type: 'capture', attributes: { realmURL, format: 'isolated' } },
      }),
  },
  {
    label: 'GET /_download-realm',
    lands: 'GET /_download-realm',
    method: 'GET',
    path: '/_download-realm?realm=<realm-encoded>',
  },
];

const OAUTH_ROUTE_METHODS = [
  'GET',
  'HEAD',
  'QUERY',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
];

// The Boxel API's scopes, in the order the registry declares them: each maps
// more than the one before it, so the first that maps a route is the level an
// OAuth token is admitted to it at.
const BOXEL_API_SCOPES = boxelApiResource(
  buildRegistry('http://localhost'),
  'http://localhost',
).scopes;

// The first Boxel API scope that maps the route, or `none`.
function oauthLevelOf(route: RouteDescription): string {
  let { name } = route;
  if (!name) {
    return 'none';
  }
  let methods = route.methods.includes('*')
    ? OAUTH_ROUTE_METHODS
    : route.methods;
  let named = methods.some(
    (method) => !name.methods || name.methods.includes(method),
  );
  if (!named) {
    return 'none';
  }
  let admitted = admitsRoute(
    BOXEL_API_SCOPES,
    { scopes: [] },
    { on: 'server', name: name.name },
  );
  let admitting = admitted.admitted ? [] : admitted.scopes;
  return (
    BOXEL_API_SCOPES.find(({ name }) => admitting.includes(name))?.name ??
    'none'
  );
}

// A route's posture as the matrix tells postures apart: the guards its chain
// runs, the options each is built with, and the level an OAuth token is
// admitted to it at.
function postureOf(route: RouteDescription): string {
  let guards = route.guards.length
    ? route.guards.map(describeGuard).join(' + ')
    : 'no guard';
  return `${guards} · OAuth ${oauthLevelOf(route)}`;
}

function describeGuard({ guard, options = {} }: RouteGuard): string {
  let set = Object.entries(options).filter(([, value]) => value !== undefined);
  let shown = set.length
    ? ` ${set
        .map(
          ([name, value]) =>
            `${name}: ${value === Infinity ? 'Infinity' : JSON.stringify(value)}`,
        )
        .join(', ')}`
    : '';
  return `${guard}${shown}`;
}

// A route as a probe's `lands` names it.
function routeKey(route: RouteDescription): string {
  return `${route.methods.join(',')} ${route.path}`;
}

module(`refusal-matrix/${basename(import.meta.filename)}`, function (hooks) {
  setupCatalogTestSubset(hooks);
  let matrix = setupMatrixServer(hooks, import.meta.filename);
  // The routes that name no realm are recorded under `server`; they are sent
  // with the private realm as the target, which the credentials are made for.
  let recording = new Recording('realm-server.json', [
    'server',
    ...REALM_KINDS,
  ]);

  hooks.before(async function () {
    await prepareCredentials();
  });

  hooks.after(function (assert) {
    recording.finish(assert);
  });

  test('every credential on every sample route that names no realm', async function (assert) {
    await runMatrix(assert, {
      started: matrix.current(),
      recording,
      probes: SERVER_PROBES,
      target: 'private',
      cellRealm: 'server',
      realmRoute: false,
    });
  });

  for (let kind of REALM_KINDS) {
    test(`naming the ${kind} realm, every credential on every sample route`, async function (assert) {
      await runMatrix(assert, {
        started: matrix.current(),
        recording,
        probes: REALM_SCOPED_SERVER_PROBES,
        target: kind,
        cellRealm: kind,
        realmRoute: false,
      });
    });
  }

  test('each route served from a procedure is cleared as its descriptor declares', async function (assert) {
    let { realmServer } = matrix.current();
    for (let [method, path, level] of [
      ['POST', '/_create-realm', 'write'],
      ['POST', '/_run-command', 'write'],
      ['GET', '/_user', 'read'],
      ['POST', '/_user', 'write'],
      ['GET', '/_user-display-name', 'read'],
      ['PATCH', '/_user-realms', 'write'],
      ['POST', '/_stripe-session', 'write'],
    ] as const) {
      let route = realmServer.routeFor(method, path);
      let options = route?.guards.find(
        ({ guard }) => guard === 'cleared',
      )?.options;
      assert.deepEqual(
        {
          level: options?.level,
          target: options?.target,
          callers: options?.callers,
        },
        { level, target: 'caller', callers: 'user' },
        `${method} ${path}`,
      );
    }
    let inviteCheck = realmServer
      .routeFor('GET', '/_invite-check')
      ?.guards.find(({ guard }) => guard === 'cleared')?.options;
    assert.deepEqual(
      {
        level: inviteCheck?.level,
        target: inviteCheck?.target,
        callers: inviteCheck?.callers,
        service: inviteCheck?.service,
      },
      {
        level: 'read',
        target: 'server',
        callers: 'service',
        service: { name: 'homeserver' },
      },
      'GET /_invite-check',
    );
  });

  test('every realm-server route has a guard, and every posture a sample route', async function (assert) {
    let { realmServer } = matrix.current();
    let routes = realmServer.routeDescriptions();
    assert.deepEqual(
      routes.filter((route) => route.guards.length === 0).map(routeKey),
      [],
      'every route is registered behind a tagged guard (see `lib/route-guards.ts`)',
    );
    let sampled = new Set<string>();
    for (let probe of [...SERVER_PROBES, ...REALM_SCOPED_SERVER_PROBES]) {
      // Asks the router where the probe's request goes, so a route added or
      // changed later that captures it fails here rather than leaving the
      // probe sampling some other posture.
      let route = realmServer.routeFor(probe.method, probe.path.split('?')[0]);
      assert.strictEqual(
        route ? routeKey(route) : undefined,
        probe.lands,
        `${probe.label} is dispatched to the route it says it lands on`,
      );
      if (route) {
        sampled.add(postureOf(route));
      }
    }
    let unsampled = [
      ...new Set(
        routes
          .map((route) => postureOf(route))
          .filter((posture) => !sampled.has(posture)),
      ),
    ].sort();
    assert.deepEqual(unsampled, [], 'no posture is left without a sample');
  });
});
