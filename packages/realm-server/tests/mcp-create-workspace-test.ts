import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import supertest from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import type { RealmHttpServer as Server } from '../server.ts';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { PgAdapter } from '@cardstack/postgres';
import {
  getOrCreateUser,
  type QueuePublisher,
  type QueueRunner,
} from '@cardstack/runtime-common';
import {
  CREATE_EXISTS_NEXT,
  CREATE_WORKSPACE_TOOL_NAME,
} from '@cardstack/mcp-server/src/tools/create-workspace';
import { LIST_WORKSPACES_TOOL_NAME } from '@cardstack/mcp-server/src/tools/list-workspaces';
import { FETCH_TOOL_NAME } from '@cardstack/mcp-server/src/tools/fetch';
import {
  closeServer,
  ensureMatrixAdminUser,
  setupDB,
  setupTestDatabaseTemplate,
} from './helpers/index.ts';
import {
  OAUTH_TEST_MCP,
  OAUTH_TEST_SERVER_URL,
  connectMcpClient,
  mintOAuthToken,
  startOAuthProviderServer,
} from './helpers/oauth-provider-flow.ts';
import { registerListUser } from './helpers/workspace-list.ts';
import { realmURLFor } from '../handlers/create-realm.ts';

// ============================================================================
// `boxel_create_workspace` through `/mcp`: a realm server with the provider
// on, its own realm under a path so it may create others, and an MCP client
// with a token the provider minted. A `boxel:write` token creates a workspace
// on its user's list, and the same call again is refused as existing, leaving
// one workspace (W5: safe to retry). A `boxel:read` token is refused the tool
// before it runs. What the realm server's `createWorkspace` refuses is
// `server-endpoints/workspace-list-test.ts`'s.
// ============================================================================

function start(args: {
  dbAdapter: PgAdapter;
  publisher: QueuePublisher;
  runner: QueueRunner;
}): Promise<Server> {
  return startOAuthProviderServer(args, 'realm_server_mcp_create_workspace', {
    realmPath: 'test/',
  });
}

interface ToolAnswer {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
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
      await ensureMatrixAdminUser();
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

  // An `/mcp` token with `scope` for a new user of the test homeserver, with
  // a Boxel account.
  async function tokenFor(scope: string) {
    let listUser = await registerListUser('mcp-create');
    let {
      user: { id: userId },
    } = await getOrCreateUser(dbAdapter, listUser.userId);
    let { token } = await mintOAuthToken(dbAdapter, {
      userId,
      resource: OAUTH_TEST_MCP,
      scope,
    });
    return { token, matrixUserId: listUser.userId };
  }

  async function clientWith(token: string): Promise<Client> {
    let client = await connectMcpClient(server!, token);
    clients.push(client);
    return client;
  }

  async function call(
    client: Client,
    name: string,
    args: Record<string, unknown>,
  ): Promise<ToolAnswer> {
    return (await client.callTool({ name, arguments: args })) as ToolAnswer;
  }

  async function listed(client: Client): Promise<string[]> {
    let answer = await call(client, LIST_WORKSPACES_TOOL_NAME, {});
    return (answer.structuredContent!.workspaces as { url: string }[]).map(
      ({ url }) => url,
    );
  }

  test('a boxel:write token creates a workspace on its list, and a retry is refused as existing', async function (assert) {
    let { token, matrixUserId } = await tokenFor('boxel:read boxel:write');
    let client = await clientWith(token);
    let name = `Team Notes ${uuidv4().slice(0, 8)}`;
    let workspace = realmURLFor(
      new URL(OAUTH_TEST_SERVER_URL),
      matrixUserId,
      name.toLowerCase().replace(/ /g, '-'),
    );

    let created = await call(client, CREATE_WORKSPACE_TOOL_NAME, { name });
    assert.strictEqual(created.isError, undefined, JSON.stringify(created));
    assert.deepEqual(created.structuredContent, {
      saved: true,
      workspace,
      name,
      next:
        'Created. Pass its URL as `workspace` to the other tools; it opens ' +
        `on its index card, ${workspace}index.`,
    });
    assert.deepEqual(await listed(client), [workspace], 'on the list');

    // It looks like a workspace the app makes: an icon from its name and a
    // wallpaper.
    let config = await call(client, FETCH_TOOL_NAME, {
      id: `${workspace}realm.json`,
    });
    assert.strictEqual(config.isError, undefined, JSON.stringify(config));
    let info = JSON.parse(String(config.structuredContent!.text)).data
      .attributes;
    assert.strictEqual(
      info.iconURL,
      'https://boxel-images.boxel.ai/icons/Letter-t.png',
    );
    assert.true(
      String(info.backgroundURL).startsWith(
        'https://boxel-images.boxel.ai/background-images/',
      ),
      `a wallpaper: ${info.backgroundURL}`,
    );

    let retried = await call(client, CREATE_WORKSPACE_TOOL_NAME, { name });
    assert.true(retried.isError, JSON.stringify(retried));
    assert.strictEqual(retried.structuredContent?.refused, 'already-exists');
    assert.strictEqual(retried.structuredContent?.next, CREATE_EXISTS_NEXT);
    assert.deepEqual(
      await listed(client),
      [workspace],
      'the retry makes no second workspace',
    );
  });

  test('an endpoint it can make nothing from is refused, and nothing is created', async function (assert) {
    let { token } = await tokenFor('boxel:read boxel:write');
    let client = await clientWith(token);
    let refused = await call(client, CREATE_WORKSPACE_TOOL_NAME, {
      name: 'Notes',
      endpoint: '!!!',
    });
    assert.true(refused.isError, JSON.stringify(refused));
    assert.strictEqual(refused.structuredContent?.refused, 'invalid-input');
    assert.deepEqual(await listed(client), []);
  });

  test('a boxel:read token is refused the tool with 403 insufficient_scope', async function (assert) {
    let { token } = await tokenFor('boxel:read');
    let { tools } = await (await clientWith(token)).listTools();
    assert.notOk(
      tools.some((tool) => tool.name === CREATE_WORKSPACE_TOOL_NAME),
      'not listed for a read-only token',
    );
    let response = await supertest(server!)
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
          params: {
            name: CREATE_WORKSPACE_TOOL_NAME,
            arguments: { name: 'Notes' },
          },
        }),
      );
    assert.strictEqual(response.status, 403, response.text);
    assert.deepEqual(response.body, { error: 'insufficient_scope' });
  });
});
