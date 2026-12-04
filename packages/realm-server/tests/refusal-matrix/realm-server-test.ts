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
  credentials,
  mintTokens,
  prepareCredentials,
  REALM_KINDS,
  Recording,
  sendCell,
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
export const SERVER_PROBES: ServerProbe[] = [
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
    label: 'POST /_webhooks/:path',
    method: 'POST',
    path: '/_webhooks/does-not-exist',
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
export const REALM_SCOPED_SERVER_PROBES: ServerProbe[] = [
  {
    posture: 'jwtMiddleware',
    label: 'GET /_host-urls (realm-owner)',
    method: 'GET',
    path: '/_host-urls?realm=<realm-encoded>',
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
    path: '/_download-realm?realm=<realm-encoded>&token=x',
  },
];

module(`refusal-matrix/${basename(import.meta.filename)}`, function (hooks) {
  setupCatalogTestSubset(hooks);
  let matrix = setupMatrixServer(hooks, import.meta.filename);
  let recording = new Recording('realm-server.json');

  hooks.before(async function () {
    await prepareCredentials();
  });

  hooks.after(function (assert) {
    recording.finish(assert);
  });

  async function sendAll(
    assert: Assert,
    probes: ServerProbe[],
    kind: (typeof REALM_KINDS)[number],
    cellPrefix: string,
  ) {
    let started = matrix.current();
    let tokens = await mintTokens(started);
    let cells = probes.flatMap((probe) =>
      credentials(() => tokens)
        .filter((credential) => !credential.realmInternal)
        .map((credential) => ({ probe, credential })),
    );
    if (recording.reverse) {
      cells.reverse();
    }
    // The matrix pins a warm realm's answers: the first request a realm
    // answers does work once that later ones don't, and logs it (a realm
    // policy is compiled then, with its warnings). One request goes first,
    // unrecorded, so no cell's answer depends on the order cells are sent in.
    await sendCell(
      started,
      {
        credential: credentials(() => tokens)[0],
        probe: {
          label: 'warm-up',
          method: 'GET',
          path: '/person-1',
          accept: SupportedMimeType.CardJson,
        },
        target: started.realms[kind],
        realmRoute: true,
      },
      tokens.secrets,
    );
    for (let { probe, credential } of cells) {
      let answer = await sendCell(
        started,
        { credential, probe, target: started.realms[kind], realmRoute: false },
        tokens.secrets,
      );
      recording.check(
        assert,
        { realm: cellPrefix, route: probe.label, credential: credential.label },
        answer,
      );
    }
  }

  test('every credential on every sample route that names no realm', async function (assert) {
    await sendAll(assert, SERVER_PROBES, 'private', 'server');
  });

  for (let kind of REALM_KINDS) {
    test(`naming the ${kind} realm, every credential on every sample route`, async function (assert) {
      await sendAll(assert, REALM_SCOPED_SERVER_PROBES, kind, kind);
    });
  }
});
