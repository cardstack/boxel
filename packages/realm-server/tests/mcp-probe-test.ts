import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import supertest from 'supertest';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { PgAdapter } from '@cardstack/postgres';
import type { QueuePublisher, QueueRunner } from '@cardstack/runtime-common';
import {
  PROBE_RECORD_TOOL_NAME,
  PROBE_RESOURCE_URI,
  PROBE_SHOW_TOOL_NAME,
} from '@cardstack/mcp-server/src/tools/probe';
import { LIST_WORKSPACES_TOOL_NAME } from '@cardstack/mcp-server/src/tools/list-workspaces';
import {
  closeServer,
  insertUser,
  setupDB,
  setupTestDatabaseTemplate,
} from './helpers/index.ts';
import {
  OAUTH_TEST_MCP,
  OAUTH_TEST_SERVER_URL,
  codeForOAuthClient,
  connectMcpClient,
  exchangeOAuthCode,
  mintOAuthToken,
  randomMatrixId,
  registerOAuthClient,
  startOAuthProviderServer,
  type OAuthTokenResponse,
} from './helpers/oauth-provider-flow.ts';
import { secureSessionAuth } from './helpers/secure-session.ts';
import { logLinesDuring } from './helpers/log-capture.ts';
import { pseudonym } from '../lib/oauth-provider/events.ts';
import { MCP_CHANNEL } from '../lib/mcp-telemetry.ts';
import type { RealmHttpServer as Server } from '../server.ts';

// The assets URL every test server is built with (`helpers/index.ts`).
const TEST_ASSETS_ORIGIN = 'http://example.com';

function start(args: {
  dbAdapter: PgAdapter;
  publisher: QueuePublisher;
  runner: QueueRunner;
}): Promise<Server> {
  return startOAuthProviderServer(args, 'realm_server_mcp_probe', {
    mcpProbe: true,
  });
}

module(basename(import.meta.filename), function (hooks) {
  let server: Server | undefined;
  let dbAdapter: PgAdapter;
  let clients: Client[] = [];

  let templateDatabase = setupTestDatabaseTemplate(hooks, {
    key: import.meta.filename,
    build: async (args) => {
      let built = await start(args);
      return () => closeServer(built);
    },
  });
  setupDB(hooks, {
    templateDatabase,
    beforeEach: async (db, publisher, runner) => {
      dbAdapter = db;
      server = await start({ dbAdapter: db, publisher, runner });
    },
    afterEach: async () => {
      for (let client of clients) {
        await client.close();
      }
      clients = [];
      if (server) {
        await closeServer(server);
        server = undefined;
      }
    },
  });

  async function mintedToken() {
    let matrixId = randomMatrixId('probe');
    let { id: userId } = await insertUser(
      dbAdapter,
      matrixId,
      `cus_${matrixId}`,
      null,
    );
    let minted = await mintOAuthToken(dbAdapter, {
      userId,
      resource: OAUTH_TEST_MCP,
      scope: 'boxel:read',
    });
    return { ...minted, userId };
  }

  async function mcpClient(token: string): Promise<Client> {
    let client = await connectMcpClient(server!, token);
    clients.push(client);
    return client;
  }

  function callTool(token: string, name: string, args: object) {
    return supertest(server!)
      .post('/mcp')
      .set('Host', OAUTH_TEST_SERVER_URL.host)
      .set('Accept', 'application/json, text/event-stream')
      .set('Content-Type', 'application/json')
      .set('MCP-Protocol-Version', '2025-06-18')
      .set('Authorization', `Bearer ${token}`)
      .send(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      );
  }

  test('with the probe on, /mcp serves the probe page as a resource, with a policy naming the realm server and the assets', async function (assert) {
    let { token } = await mintedToken();
    let client = await mcpClient(token);
    assert.deepEqual(
      client.getServerCapabilities()?.resources,
      {},
      'initialize declares resources',
    );
    let { resources } = await client.listResources();
    assert.deepEqual(
      resources.map(({ uri, mimeType }) => ({ uri, mimeType })),
      [{ uri: PROBE_RESOURCE_URI, mimeType: 'text/html;profile=mcp-app' }],
      'and lists the probe page',
    );
    let { contents } = await client.readResource({ uri: PROBE_RESOURCE_URI });
    let page = contents[0] as { text: string; _meta?: Record<string, any> };
    let serverOrigin = OAUTH_TEST_SERVER_URL.origin;
    assert.deepEqual(page._meta?.ui?.csp, {
      connectDomains: [serverOrigin, TEST_ASSETS_ORIGIN],
      resourceDomains: [
        serverOrigin,
        TEST_ASSETS_ORIGIN,
        'https://boxel-images.boxel.ai',
        'https://fonts.googleapis.com',
        'https://fonts.gstatic.com',
      ],
    });
    assert.ok(
      page.text.includes(JSON.stringify(OAUTH_TEST_SERVER_URL.href)),
      "the page holds the realm server's URL",
    );
  });

  test('with the probe on, the page alone may call the record tool, and the model alone every other tool', async function (assert) {
    let { token } = await mintedToken();
    let { tools } = await (await mcpClient(token)).listTools();
    let visibility = Object.fromEntries(
      tools.map(({ name, _meta }) => [
        name,
        (_meta?.ui as { visibility?: string[] } | undefined)?.visibility,
      ]),
    );
    assert.deepEqual(visibility[PROBE_RECORD_TOOL_NAME], ['app']);
    assert.deepEqual(visibility[PROBE_SHOW_TOOL_NAME], ['model']);
    assert.deepEqual(visibility[LIST_WORKSPACES_TOOL_NAME], ['model']);
    assert.deepEqual(
      tools.filter(
        ({ name }) =>
          name !== PROBE_RECORD_TOOL_NAME &&
          visibility[name]?.join() !== 'model',
      ),
      [],
      'every other tool is the model’s',
    );
    assert.deepEqual(
      tools.find(({ name }) => name === PROBE_SHOW_TOOL_NAME)?._meta?.ui,
      { resourceUri: PROBE_RESOURCE_URI, visibility: ['model'] },
      'the show tool names the probe page',
    );
  });

  test('a probe record is a probe-record event on boxel:mcp with its results and the app behind its connection, naming its caller only by pseudonym, and one with a field it does not take is refused and not recorded', async function (assert) {
    // A client that registered itself, named by its redirect URI's domain.
    let clientId = await registerOAuthClient(server!);
    let matrixId = randomMatrixId('probe');
    let { id: userId } = await insertUser(
      dbAdapter,
      matrixId,
      `cus_${matrixId}`,
      null,
    );
    let code = await codeForOAuthClient(
      server!,
      clientId,
      await secureSessionAuth(dbAdapter, matrixId),
      { scope: 'boxel:read' },
    );
    let exchanged = await exchangeOAuthCode(server!, clientId, code);
    let token = (exchanged.body as OAuthTokenResponse).access_token;
    let lines = await logLinesDuring([MCP_CHANNEL], async (captured) => {
      let refused = await callTool(token, PROBE_RECORD_TOOL_NAME, {
        phase: 'results',
        origin: 'https://claude.example.test',
      });
      assert.true(refused.body.result.isError, 'refused');
      let recorded = await callTool(token, PROBE_RECORD_TOOL_NAME, {
        phase: 'results',
        evalCall: 'refused',
        cardModuleDeps: 35,
        originHash: '0123456789abcdef',
      });
      assert.strictEqual(recorded.status, 200);
      assert.notOk(recorded.body.result.isError, 'recorded');
      // The line is logged once the grant is read, after the call answers.
      let deadline = Date.now() + 5000;
      while (
        !captured.some(({ message }) => message.includes('"probe-record"')) &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    });
    let events = lines
      .filter(({ channel }) => channel === MCP_CHANNEL)
      .map(({ message }) => JSON.parse(message))
      .filter(({ event }) => event === 'probe-record');
    let [grant] = (await dbAdapter.execute(
      `SELECT id FROM oauth_provider_grants WHERE client_id = $1`,
      { bind: [clientId] },
    )) as { id: string }[];
    assert.deepEqual(events, [
      {
        channel: MCP_CHANNEL,
        event: 'probe-record',
        results: {
          phase: 'results',
          evalCall: 'refused',
          cardModuleDeps: 35,
          originHash: '0123456789abcdef',
        },
        app: 'example.co.uk',
        client: clientId,
        user: pseudonym(userId),
        grant: pseudonym(grant!.id),
        message: `probe record: results, app example.co.uk, client ${clientId}`,
      },
    ]);
    assert.notOk(
      lines.some(({ message }) => message.includes('claude.example.test')),
      'the refused text is logged nowhere',
    );
  });

  test('each read of the probe page is a resource-read event on boxel:mcp', async function (assert) {
    let { token } = await mintedToken();
    let client = await mcpClient(token);
    let lines = await logLinesDuring([MCP_CHANNEL], async () => {
      await client.readResource({ uri: PROBE_RESOURCE_URI });
    });
    let events = lines
      .filter(({ channel }) => channel === MCP_CHANNEL)
      .map(({ message }) => JSON.parse(message))
      .filter(({ event }) => event === 'resource-read');
    assert.deepEqual(
      events.map(({ uri, outcome, scopes, client }) => ({
        uri,
        outcome,
        scopes,
        client,
      })),
      [
        {
          uri: PROBE_RESOURCE_URI,
          outcome: 'ok',
          scopes: ['boxel:read'],
          client: 'boxel-cli',
        },
      ],
    );
  });
});
