import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { RealmHttpServer as Server } from '../server.ts';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { PgAdapter } from '@cardstack/postgres';
import {
  getOrCreateUser,
  type QueuePublisher,
  type QueueRunner,
} from '@cardstack/runtime-common';
import { CREATE_CARDS_TOOL_NAME } from '@cardstack/mcp-server/src/tools/create-cards';
import {
  closeServer,
  setupDB,
  setupTestDatabaseTemplate,
} from './helpers/index.ts';
import {
  OAUTH_TEST_MCP,
  connectMcpClient,
  inProcessFetch,
  mintOAuthToken,
  startOAuthProviderServer,
} from './helpers/oauth-provider-flow.ts';
import { registerListUser } from './helpers/workspace-list.ts';

// ============================================================================
// `boxel_create_cards` through `/mcp`: a realm server with the provider on,
// and tokens the provider minted. The tool is served to a `boxel:write`
// token and refused to a `boxel:read` one. What it writes is
// `mcp-create-cards-test.ts`'s: this server's realm can't index cards.
// ============================================================================

function start(args: {
  dbAdapter: PgAdapter;
  publisher: QueuePublisher;
  runner: QueueRunner;
}): Promise<Server> {
  return startOAuthProviderServer(args, 'realm_server_mcp_create_cards');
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

  async function tokenFor(scope: string): Promise<string> {
    let listUser = await registerListUser('mcp-create-cards');
    let {
      user: { id: userId },
    } = await getOrCreateUser(dbAdapter, listUser.userId);
    let { token } = await mintOAuthToken(dbAdapter, {
      userId,
      resource: OAUTH_TEST_MCP,
      scope,
    });
    return token;
  }

  async function toolsFor(scope: string) {
    let client = await connectMcpClient(server!, await tokenFor(scope));
    clients.push(client);
    return (await client.listTools()).tools;
  }

  test('is listed for a boxel:write token, annotated as a write that is not idempotent', async function (assert) {
    let tool = (await toolsFor('boxel:read boxel:write')).find(
      (listed) => listed.name === CREATE_CARDS_TOOL_NAME,
    );
    assert.ok(tool, 'boxel_create_cards is listed');
    assert.deepEqual(tool!.annotations, {
      title: 'Create cards',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
  });

  // The card is refused before anything is sent, so the call needs no
  // workspace that indexes cards: what it proves is that a `boxel:write`
  // token reaches the tool.
  test('a boxel:write token reaches the tool, which refuses a card without a path', async function (assert) {
    let client = await connectMcpClient(
      server!,
      await tokenFor('boxel:read boxel:write'),
    );
    clients.push(client);
    let answer = (await client.callTool({
      name: CREATE_CARDS_TOOL_NAME,
      arguments: {
        workspace: 'http://127.0.0.1:0/',
        cards: [
          { type: { module: 'http://127.0.0.1:0/person', name: 'Person' } },
        ],
      },
    })) as { isError?: boolean; structuredContent?: Record<string, unknown> };
    assert.true(answer.isError, JSON.stringify(answer));
    assert.strictEqual(answer.structuredContent?.refused, 'invalid-input');
  });

  test('a boxel:read token is not shown it, and its call is answered 403 insufficient_scope', async function (assert) {
    let tools = await toolsFor('boxel:read');
    assert.notOk(
      tools.some((listed) => listed.name === CREATE_CARDS_TOOL_NAME),
      'not listed',
    );
    let response = await inProcessFetch(server!)(OAUTH_TEST_MCP, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${await tokenFor('boxel:read')}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: CREATE_CARDS_TOOL_NAME,
          arguments: { workspace: 'http://127.0.0.1:0/', cards: [] },
        },
      }),
    });
    assert.strictEqual(response.status, 403);
    assert.true(
      (response.headers.get('www-authenticate') ?? '').includes(
        'error="insufficient_scope"',
      ),
      response.headers.get('www-authenticate') ?? '(none)',
    );
    assert.deepEqual(await response.json(), { error: 'insufficient_scope' });
  });
});
