import QUnit from 'qunit';
const { module, test } = QUnit;
import { readFileSync } from 'fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { basename, join } from 'path';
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
import { configureOutbound, resetOutbound } from '../lib/outbound/client.ts';
import { BOXEL_CLI_CLIENT_ID } from '../lib/oauth-provider/pre-registered-clients.ts';
import type { RealmHttpServer as Server } from '../server.ts';

// The provider with `BOXEL_OAUTH_PROVIDER_ENABLED=pre-registered`. Only the
// Boxel API is served, and only to the clients Boxel registers in code, so no
// app outside Boxel's own can register or connect.

const DISCOVERY = '/.well-known/oauth-authorization-server';
const PROTECTED_RESOURCE = '/.well-known/oauth-protected-resource';
const AUTHORIZE_PAGE = `${testOAuthSecureOriginURL.href}/authorize`;
const LOOPBACK_REDIRECT_URI = 'http://127.0.0.1:51234/callback';

// A real client ID metadata document (Claude Code's), which the provider
// accepts wherever metadata documents are on.
const METADATA_DOCUMENT = (
  JSON.parse(
    readFileSync(
      join(import.meta.dirname, 'oauth-client-metadata-documents.json'),
      'utf8',
    ),
  ) as Record<
    'claude-code',
    { document: { client_id: string; redirect_uris: string[] } }
  >
)['claude-code'].document;

// Serves the metadata document at its client ID's path, as its origin would,
// and records every path asked for.
class DocumentServer {
  requested: string[] = [];
  #server = http.createServer((req, res) => {
    this.requested.push(req.url ?? '/');
    if (req.url === new URL(METADATA_DOCUMENT.client_id).pathname) {
      res
        .writeHead(200, {
          'content-type': 'application/json',
          'cache-control': 'public, max-age=300',
        })
        .end(JSON.stringify(METADATA_DOCUMENT));
    } else {
      res.writeHead(404).end();
    }
  });

  async start(): Promise<string> {
    await new Promise<void>((resolve) =>
      this.#server.listen(0, '127.0.0.1', () => resolve()),
    );
    let { port } = this.#server.address() as AddressInfo;
    return `http://127.0.0.1:${port}`;
  }

  close(): Promise<void> {
    return new Promise((resolve) => this.#server.close(() => resolve()));
  }
}

// Read by the provider for each download, so the stub's port is set here
// once it is listening.
const documentOrigins = new Map<string, string>();

function start(args: {
  dbAdapter: PgAdapter;
  publisher: QueuePublisher;
  runner: QueueRunner;
}): Promise<Server> {
  return startOAuthProviderServer(
    args,
    'realm_server_oauth_pre_registered_mode',
    { mode: 'pre-registered', documentOrigins },
  );
}

module(basename(import.meta.filename), function (hooks) {
  let state: {
    server?: Server;
    db?: PgAdapter;
    documentServer?: DocumentServer;
  } = {};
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
      state.documentServer = new DocumentServer();
      documentOrigins.set(
        new URL(METADATA_DOCUMENT.client_id).origin,
        await state.documentServer.start(),
      );
      // The stub is on loopback, which the outbound guard refuses but for
      // its development allowlist.
      configureOutbound({ devAllowlist: ['127.0.0.1'] });
      state.server = await start({ dbAdapter, publisher, runner });
    },
    afterEach: async () => {
      if (state.server) {
        await closeServer(state.server);
        state.server = undefined;
      }
      resetOutbound();
      documentOrigins.clear();
      await state.documentServer?.close();
    },
  });
  let server = () => state.server!;
  let db = () => state.db!;

  function get(path: string) {
    return supertest(server())
      .get(path)
      .set('Host', OAUTH_TEST_SERVER_URL.host);
  }
  function send(method: 'get' | 'post' | 'delete', path: string) {
    return supertest(server())
      [method](path)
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

  test('discovery lists no registration and no client ID metadata documents', async function (assert) {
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

  test('registration and /mcp answer as routes nothing registers', async function (assert) {
    // What the realm server answers for a path nothing registers, with the
    // same method and body.
    async function sameAsUnknown(
      method: 'get' | 'post' | 'delete',
      path: string,
      unknownPath: string,
      body?: string,
    ) {
      let answers = await Promise.all(
        [path, unknownPath].map((p) => {
          let request = send(method, p);
          return body === undefined
            ? request
            : request.set('Content-Type', 'application/json').send(body);
        }),
      );
      let [served, unknown] = answers.map((r) => ({
        status: r.status,
        challenge: r.headers['www-authenticate'] ?? null,
      }));
      assert.deepEqual(
        served,
        unknown,
        `${method.toUpperCase()} ${path} answers as ${unknownPath} does`,
      );
    }

    await sameAsUnknown(
      'post',
      '/_oauth-provider/reg',
      '/_oauth-provider/not-a-route',
      JSON.stringify({
        client_name: 'Outside App',
        redirect_uris: ['https://app.example.test/callback'],
      }),
    );
    let [{ count }] = (await db().execute(
      `SELECT count(*)::int AS count FROM oauth_provider_dynamic_clients`,
    )) as { count: number }[];
    assert.strictEqual(count, 0, 'no client is stored');

    await sameAsUnknown(
      'post',
      '/mcp',
      '/not-a-route',
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }),
    );
    await sameAsUnknown('get', '/mcp', '/not-a-route');
    await sameAsUnknown('delete', '/mcp', '/not-a-route');
  });

  // The document is served and valid, so with metadata documents on the
  // flow would start.
  test('a client ID metadata document is refused as an unknown client, without being downloaded', async function (assert) {
    assert.strictEqual(
      await refusalReason(
        assert,
        METADATA_DOCUMENT.client_id,
        METADATA_DOCUMENT.redirect_uris[0],
      ),
      'unknown-client',
    );
    assert.deepEqual(
      state.documentServer!.requested,
      [],
      'nothing is downloaded',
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
