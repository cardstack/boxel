import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { SupportedMimeType } from '@cardstack/runtime-common';
import { AI_BATCHES_PATH } from '../../lib/openrouter-batches.ts';
import {
  OPENROUTER_PASSTHROUGH_PATH,
  REQUEST_FORWARD_PATH,
  USER_KEYS_PATH,
} from '../../lib/request-telemetry.ts';
import { setupCatalogTestSubset } from '../helpers/catalog-test-subset.ts';
import {
  prepareCredentials,
  REALM_KINDS,
  Recording,
  runMatrix,
  setupMatrixServer,
  type Probe,
} from './harness.ts';

// The refusal matrix for the realm server's own routes. The realm server has
// no one pipeline: each route is guarded by a middleware chain or by a check
// in its handler, and the matrix samples a route for each of those (its
// posture), at each level the session middleware's routes check, sent with
// every credential. A route that names a realm is sent once for each kind of
// realm. See `harness.ts`.

interface ServerProbe extends Probe {
  // The guard the route sits behind, which the probe stands for.
  posture: string;
}

// Routes that name no realm.
const SERVER_PROBES: ServerProbe[] = [
  {
    posture: 'jwtMiddleware',
    label: 'GET /_user-realms (read)',
    method: 'GET',
    path: '/_user-realms',
    accept: SupportedMimeType.JSONAPI,
  },
  {
    posture: 'jwtMiddleware',
    label: 'GET /_archived-realms (read)',
    method: 'GET',
    path: '/_archived-realms',
    accept: SupportedMimeType.JSONAPI,
  },
  {
    posture: 'jwtMiddleware',
    label: 'POST /_create-realm (write)',
    method: 'POST',
    path: '/_create-realm',
    accept: SupportedMimeType.JSONAPI,
    contentType: SupportedMimeType.JSON,
    body: 'not json',
  },
  {
    posture: 'jwtMiddleware',
    label: `GET ${USER_KEYS_PATH} (no OAuth scope maps it)`,
    method: 'GET',
    path: USER_KEYS_PATH,
    accept: SupportedMimeType.JSONAPI,
  },
  {
    posture: 'jwtMiddleware',
    label: 'POST /_prerender-module (render)',
    method: 'POST',
    path: '/_prerender-module',
    accept: SupportedMimeType.JSONAPI,
    contentType: SupportedMimeType.JSON,
    body: 'not json',
  },
  {
    posture: 'jwtMiddleware, any expiry',
    label: 'DELETE /_secure-session',
    method: 'DELETE',
    path: '/_secure-session',
    accept: SupportedMimeType.JSONAPI,
  },
  {
    posture: 'jwtMiddleware, expired within a secure session',
    label: 'DELETE /_secure-sessions',
    method: 'DELETE',
    path: '/_secure-sessions?client=nope',
    accept: SupportedMimeType.JSONAPI,
  },
  {
    posture: 'jwtMiddleware, command tab tokens',
    label: `POST ${OPENROUTER_PASSTHROUGH_PATH}`,
    method: 'POST',
    path: OPENROUTER_PASSTHROUGH_PATH,
    contentType: SupportedMimeType.JSON,
    body: 'not json',
  },
  {
    posture: 'requestForwardSession',
    label: `POST ${REQUEST_FORWARD_PATH}`,
    method: 'POST',
    path: REQUEST_FORWARD_PATH,
    contentType: SupportedMimeType.JSON,
    body: '{}',
  },
  {
    posture: 'grafanaAuthorization',
    label: 'POST /_grafana-reindex',
    method: 'POST',
    path: '/_grafana-reindex',
  },
  {
    posture: 'operatorAuthorization',
    label: 'GET /_system-keys',
    method: 'GET',
    path: '/_system-keys',
    accept: SupportedMimeType.JSON,
  },
  {
    posture: 'request signature',
    label: 'POST /_delegate-session',
    method: 'POST',
    path: '/_delegate-session',
    contentType: SupportedMimeType.JSON,
    body: '{}',
  },
  {
    posture: 'monitoring token',
    label: 'GET /_queue-status',
    method: 'GET',
    path: '/_queue-status',
  },
  {
    posture: 'webhook signature',
    // The owner's incoming webhook, which the webhook signature credential
    // signs for.
    label: 'POST /_webhooks/:path',
    method: 'POST',
    path: '/_webhooks/refusal-matrix',
    contentType: SupportedMimeType.JSON,
    body: '{}',
  },
  {
    posture: 'run token in the handler',
    label: `POST ${AI_BATCHES_PATH}`,
    method: 'POST',
    path: AI_BATCHES_PATH,
    contentType: SupportedMimeType.JSON,
    body: '{}',
  },
  {
    posture: 'no credential',
    label: 'GET /_catalog-realms',
    method: 'GET',
    path: '/_catalog-realms',
    accept: SupportedMimeType.JSONAPI,
  },
];

// Routes that name a realm, sent once for each kind of realm.
const REALM_SCOPED_SERVER_PROBES: ServerProbe[] = [
  {
    posture: 'jwtMiddleware',
    // The realm server looks the realm up in its registry, then checks that
    // the caller administers it.
    label: 'GET /_host-urls (realm-owner)',
    method: 'GET',
    path: '/_host-urls?realm=<realm-encoded>',
    accept: SupportedMimeType.JSONAPI,
  },
  {
    // Names the realm's published copy; the realm's administrators read it.
    posture: 'jwtMiddleware',
    label: 'GET /_publish-progress (realm-owner of the source realm)',
    method: 'GET',
    path: '/_publish-progress?published_realm_url=<published-encoded>',
    accept: SupportedMimeType.JSONAPI,
  },
  {
    posture: 'multiRealmAuthorization',
    label: 'QUERY /_federated-info',
    method: 'QUERY',
    path: '/_federated-info',
    accept: SupportedMimeType.JSONAPI,
    contentType: SupportedMimeType.JSON,
    body: (realmURL) => JSON.stringify({ realms: [realmURL] }),
  },
  {
    posture: 'multiRealmAuthorization',
    label: 'QUERY /_federated-search',
    method: 'QUERY',
    path: '/_federated-search',
    accept: SupportedMimeType.CardJson,
    contentType: SupportedMimeType.JSON,
    body: (realmURL) => JSON.stringify({ realms: [realmURL] }),
  },
  {
    posture: 'session in the handler',
    label: 'GET /_download-realm',
    method: 'GET',
    path: '/_download-realm?realm=<realm-encoded>',
  },
];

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
});
