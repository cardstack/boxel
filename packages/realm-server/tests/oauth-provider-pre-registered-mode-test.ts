import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import supertest from 'supertest';
import type { PgAdapter } from '@cardstack/postgres';
import {
  SupportedMimeType,
  type QueuePublisher,
  type QueueRunner,
} from '@cardstack/runtime-common';
import {
  closeServer,
  insertUser,
  setupDB,
  setupTestDatabaseTemplate,
} from './helpers/index.ts';
import {
  OAUTH_TEST_ISSUER,
  OAUTH_TEST_MCP,
  OAUTH_TEST_SERVER_URL,
  OAUTH_TEST_CODE_CHALLENGE,
  OAUTH_TEST_STATE,
  codeForOAuthClient,
  exchangeOAuthCode,
  randomMatrixId,
  startOAuthProviderServer,
  type OAuthTokenResponse,
} from './helpers/oauth-provider-flow.ts';
import { secureSessionAuth } from './helpers/secure-session.ts';
import { testOAuthSecureOriginURL } from './helpers/oauth-provider.ts';
import { newDynamicClientId } from '../lib/oauth-provider/dynamic-client-id.ts';
import { BOXEL_CLI_CLIENT_ID } from '../lib/oauth-provider/pre-registered-clients.ts';
import type { RealmHttpServer as Server } from '../server.ts';

// The provider as production runs it until `/mcp` and open registration
// launch there: `BOXEL_OAUTH_PROVIDER_ENABLED=pre-registered`. Only the Boxel
// API is served, and only to the clients Boxel registers in code, so no app
// outside Boxel's own can register or connect.

const DISCOVERY = '/.well-known/oauth-authorization-server';
const PROTECTED_RESOURCE = '/.well-known/oauth-protected-resource';
const AUTHORIZE_PAGE = `${testOAuthSecureOriginURL.href}/authorize`;
const LOOPBACK_REDIRECT_URI = 'http://127.0.0.1:51234/callback';

function start(args: {
  dbAdapter: PgAdapter;
  publisher: QueuePublisher;
  runner: QueueRunner;
}): Promise<Server> {
  return startOAuthProviderServer(
    args,
    'realm_server_oauth_pre_registered_mode',
    { mode: 'pre-registered' },
  );
}

module(basename(import.meta.filename), function (hooks) {
  let state: { server?: Server; db?: PgAdapter } = {};
  let templateDatabase = setupTestDatabaseTemplate(hooks, {
    key: import.meta.filename,
    build: async (args) => {
      let built = await start(args);
      return () => closeServer(built);
    },
  });
  setupDB(hooks, {
    templateDatabase,
    beforeEach: async (dbAdapter, publisher, runner) => {
      state.db = dbAdapter;
      state.server = await start({ dbAdapter, publisher, runner });
    },
    afterEach: async () => {
      if (state.server) {
        await closeServer(state.server);
        state.server = undefined;
      }
    },
  });
  let server = () => state.server!;
  let db = () => state.db!;

  function get(path: string) {
    return supertest(server())
      .get(path)
      .set('Host', OAUTH_TEST_SERVER_URL.host);
  }
  function post(path: string) {
    return supertest(server())
      .post(path)
      .set('Host', OAUTH_TEST_SERVER_URL.host);
  }

  // Starts a flow for a client, and answers the reason the error page gives
  // when it is refused.
  async function refusalReason(
    assert: Assert,
    clientId: string,
    redirectUri: string,
  ): Promise<string> {
    let query = new URLSearchParams({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: redirectUri,
      scope: 'boxel:read',
      state: OAUTH_TEST_STATE,
      code_challenge: OAUTH_TEST_CODE_CHALLENGE,
      code_challenge_method: 'S256',
      resource: OAUTH_TEST_ISSUER,
    });
    let started = await get(`/_oauth-provider/auth?${query}`);
    assert.strictEqual(started.status, 303, started.text);
    let location = new URL(started.headers.location);
    assert.strictEqual(
      `${location.origin}${location.pathname}`,
      AUTHORIZE_PAGE,
      `refused on the authorize page, not sent on (${location.href})`,
    );
    let reference = location.searchParams.get('error');
    assert.ok(reference, 'with an error reference');
    let details = await get(`/_oauth-provider/error/${reference}`).set(
      'Origin',
      testOAuthSecureOriginURL.origin,
    );
    assert.strictEqual(details.status, 200, details.text);
    return details.body.reason as string;
  }

  test('discovery lists no registration and no client ID metadata documents, and only the Boxel API’s scopes', async function (assert) {
    let response = await get(DISCOVERY);
    assert.strictEqual(response.status, 200, response.text);
    assert.false(
      'registration_endpoint' in response.body,
      'no registration endpoint',
    );
    assert.false(
      'client_id_metadata_document_supported' in response.body,
      'no client ID metadata documents',
    );
    assert.deepEqual(response.body.scopes_supported, [
      'boxel:read',
      'boxel:write',
      'boxel:spend-credit',
    ]);
    assert.strictEqual(
      response.body.device_authorization_endpoint,
      `${OAUTH_TEST_ISSUER}/_oauth-provider/device/auth`,
      'device sign-in, which only pre-registered clients use, stays',
    );
  });

  test('the Boxel API’s protected-resource document is served, and /mcp’s is not', async function (assert) {
    let boxelApi = await get(PROTECTED_RESOURCE);
    assert.strictEqual(boxelApi.status, 200, boxelApi.text);
    assert.strictEqual(boxelApi.body.resource, OAUTH_TEST_ISSUER);
    let mcp = await get(`${PROTECTED_RESOURCE}/mcp`);
    assert.strictEqual(mcp.status, 404, 'no document for /mcp');
  });

  test('registration and /mcp go on to the realm server’s own routing, as unknown routes', async function (assert) {
    let registration = await post('/_oauth-provider/reg')
      .set('Content-Type', 'application/json')
      .send(
        JSON.stringify({
          client_name: 'Outside App',
          redirect_uris: ['https://app.example.test/callback'],
        }),
      );
    assert.notStrictEqual(registration.status, 201, 'nothing registers');
    assert.false(
      'client_id' in (registration.body ?? {}),
      'no client ID is issued',
    );
    let [{ count }] = (await db().execute(
      `SELECT count(*)::int AS count FROM oauth_provider_dynamic_clients`,
    )) as { count: number }[];
    assert.strictEqual(count, 0, 'no client is stored');

    let mcp = await post('/mcp')
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json, text/event-stream')
      .send(
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }),
      );
    assert.false(
      /oauth-protected-resource\/mcp/.test(
        mcp.headers['www-authenticate'] ?? '',
      ),
      'no challenge naming /mcp',
    );
    assert.false(/"jsonrpc"/.test(mcp.text), 'no MCP answer');
    for (let method of ['get', 'delete'] as const) {
      let response = await supertest(server())
        [method]('/mcp')
        .set('Host', OAUTH_TEST_SERVER_URL.host);
      assert.notStrictEqual(
        response.status,
        405,
        `${method.toUpperCase()} /mcp is not the placeholder's answer`,
      );
    }
  });

  test('a client ID metadata document is refused as an unknown client', async function (assert) {
    assert.strictEqual(
      await refusalReason(
        assert,
        'https://app.example.test/oauth/client.json',
        'https://app.example.test/callback',
      ),
      'unknown-client',
    );
  });

  test('a client that registered itself while registration was open is refused as unknown', async function (assert) {
    let clientId = newDynamicClientId();
    await db().execute(
      `INSERT INTO oauth_provider_dynamic_clients (client_id, metadata)
         VALUES ($1, $2::jsonb)`,
      {
        bind: [
          clientId,
          JSON.stringify({
            client_id: clientId,
            client_name: 'Outside App',
            redirect_uris: ['https://app.example.test/callback'],
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none',
          }),
        ],
      },
    );
    assert.strictEqual(
      await refusalReason(
        assert,
        clientId,
        'https://app.example.test/callback',
      ),
      'unknown-client',
    );
  });

  test('boxel-cli signs in to the Boxel API, and its token reads a realm', async function (assert) {
    let matrixId = randomMatrixId('pre-registered');
    await insertUser(db(), matrixId, `cus_${matrixId}`, null);
    let session = await secureSessionAuth(db(), matrixId);
    let code = await codeForOAuthClient(
      server(),
      BOXEL_CLI_CLIENT_ID,
      session,
      {
        redirectUri: LOOPBACK_REDIRECT_URI,
        confirmationCode: 'WDJB-MJHT',
        resources: [OAUTH_TEST_ISSUER],
      },
    );
    let exchanged = await exchangeOAuthCode(
      server(),
      BOXEL_CLI_CLIENT_ID,
      code,
      {
        redirectUri: LOOPBACK_REDIRECT_URI,
      },
    );
    assert.strictEqual(exchanged.status, 200, exchanged.text);
    let tokens = exchanged.body as OAuthTokenResponse;

    let read = await get('/person-1.json')
      .set('Accept', SupportedMimeType.CardSource)
      .set('Authorization', `Bearer ${tokens.access_token}`);
    assert.strictEqual(read.status, 200, read.text);
  });

  test('a flow naming /mcp is refused, even for boxel-cli', async function (assert) {
    let query = new URLSearchParams({
      client_id: BOXEL_CLI_CLIENT_ID,
      response_type: 'code',
      redirect_uri: LOOPBACK_REDIRECT_URI,
      scope: 'boxel:read',
      state: OAUTH_TEST_STATE,
      code_challenge: OAUTH_TEST_CODE_CHALLENGE,
      code_challenge_method: 'S256',
      resource: OAUTH_TEST_MCP,
      boxel_confirmation_code: 'WDJB-MJHT',
    });
    let started = await get(`/_oauth-provider/auth?${query}`);
    assert.strictEqual(started.status, 303, started.text);
    let location = new URL(started.headers.location);
    assert.strictEqual(
      `${location.origin}${location.pathname}`,
      AUTHORIZE_PAGE,
      `refused, not started (${location.href})`,
    );
    assert.ok(location.searchParams.get('error'), 'with an error');
  });
});
