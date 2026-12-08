import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { v4 as uuidv4 } from 'uuid';
import supertest from 'supertest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { PgAdapter } from '@cardstack/postgres';
import {
  getOrCreateUser,
  param,
  query,
  type QueuePublisher,
  type QueueRunner,
} from '@cardstack/runtime-common';
import { LIST_WORKSPACES_TOOL_NAME } from '@cardstack/mcp-server/src/tools/list-workspaces';
import {
  closeServer,
  setupDB,
  setupTestDatabaseTemplate,
} from './helpers/index.ts';
import {
  OAUTH_TEST_MCP,
  OAUTH_TEST_SERVER_URL,
  mintOAuthToken,
  startOAuthProviderServer,
} from './helpers/oauth-provider-flow.ts';
import {
  realmsOf,
  registerListUser,
  setWorkspaceListOf,
  type ListUser,
} from './helpers/workspace-list.ts';
import type { RealmHttpServer as Server } from '../server.ts';

// ============================================================================
// `boxel_list_workspaces` end to end: a realm server with the provider on,
// an MCP client with a token for `/mcp`, and a user whose workspace list and
// permission rows are seeded as the app seeds them.
// ============================================================================

const SERVER = OAUTH_TEST_SERVER_URL.href;

function start(args: {
  dbAdapter: PgAdapter;
  publisher: QueuePublisher;
  runner: QueueRunner;
}): Promise<Server> {
  return startOAuthProviderServer(args, 'realm_server_mcp_list_workspaces');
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

  // A `/mcp` token for a user of the test homeserver, with a Boxel account.
  async function tokenFor(user: ListUser, scope: string): Promise<string> {
    let {
      user: { id: userId },
    } = await getOrCreateUser(dbAdapter, user.userId);
    let { token } = await mintOAuthToken(dbAdapter, {
      userId,
      resource: OAUTH_TEST_MCP,
      scope,
    });
    return token;
  }

  // A fetch that sends each request to the test's realm server in process,
  // as the issuer's host, for the MCP SDK's client.
  async function inProcessFetch(
    url: string | URL,
    init: RequestInit = {},
  ): Promise<Response> {
    let { pathname, search } = new URL(url);
    let method = (init.method ?? 'GET').toLowerCase() as
      | 'get'
      | 'post'
      | 'delete';
    let request = supertest(server!)
      [method](`${pathname}${search}`)
      .set('Host', OAUTH_TEST_SERVER_URL.host);
    new Headers(init.headers).forEach((value, name) => {
      request = request.set(name, value);
    });
    let response = init.body
      ? await request.send(String(init.body))
      : await request;
    let headers = new Headers();
    for (let [name, value] of Object.entries(response.headers)) {
      for (let one of [value].flat()) {
        headers.append(name, String(one));
      }
    }
    return new Response(response.text ? response.text : null, {
      status: response.status,
      headers,
    });
  }

  async function mcpClient(token: string): Promise<Client> {
    let client = new Client({ name: 'mcp-test-client', version: '1.0.0' });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(OAUTH_TEST_MCP), {
        fetch: inProcessFetch,
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    return client;
  }

  async function listWorkspaces(client: Client) {
    let result = await client.callTool({
      name: LIST_WORKSPACES_TOOL_NAME,
      arguments: {},
    });
    return result as {
      isError?: boolean;
      structuredContent?: unknown;
      content: { type: string; text?: string }[];
    };
  }

  test('is listed for a boxel:read token, with its annotations', async function (assert) {
    let user = await registerListUser('mcp-list');
    let client = await mcpClient(await tokenFor(user, 'boxel:read'));
    let { tools } = await client.listTools();
    let tool = tools.find(({ name }) => name === LIST_WORKSPACES_TOOL_NAME);
    assert.ok(tool, 'listed');
    assert.strictEqual(tool!.title, 'List workspaces');
    assert.deepEqual(tool!.annotations, {
      title: 'List workspaces',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  test("answers the user's workspaces with what the token may do there, and a permission removed between two calls is gone on the second", async function (assert) {
    let user = await registerListUser('mcp-list');
    let { realm, grant } = realmsOf(dbAdapter, `${SERVER}list-${uuidv4()}`);
    await grant('own', { [user.userId]: ['read', 'write', 'realm-owner'] });
    await grant('shared', { [user.userId]: ['read'] });
    await grant('revoked', {});
    await setWorkspaceListOf(user, [
      realm('own'),
      realm('shared'),
      realm('revoked'),
    ]);

    let reader = await mcpClient(await tokenFor(user, 'boxel:read'));
    let asReader = await listWorkspaces(reader);
    assert.notOk(asReader.isError);
    let expectedForReader = {
      workspaces: [
        { url: realm('own'), archived: false, permission: 'read' },
        { url: realm('shared'), archived: false, permission: 'read' },
      ],
    };
    assert.deepEqual(
      asReader.structuredContent,
      expectedForReader,
      'a read token reads everywhere, and a workspace with no permission is left out',
    );
    assert.deepEqual(asReader.content, [
      { type: 'text', text: JSON.stringify(expectedForReader) },
    ]);

    let writer = await mcpClient(
      await tokenFor(user, 'boxel:read boxel:write'),
    );
    assert.deepEqual(
      (await listWorkspaces(writer)).structuredContent,
      {
        workspaces: [
          { url: realm('own'), archived: false, permission: 'write' },
          { url: realm('shared'), archived: false, permission: 'read' },
        ],
      },
      'a write token writes where the user may',
    );

    await query(dbAdapter, [
      'DELETE FROM realm_user_permissions WHERE realm_url = ',
      param(realm('shared')),
      ' AND username = ',
      param(user.userId),
    ]);
    assert.deepEqual(
      (await listWorkspaces(writer)).structuredContent,
      {
        workspaces: [
          { url: realm('own'), archived: false, permission: 'write' },
        ],
      },
      'gone on the next call',
    );
  });

  test('a user with an empty workspace list gets an empty list', async function (assert) {
    let user = await registerListUser('mcp-list');
    await setWorkspaceListOf(user, []);
    let client = await mcpClient(await tokenFor(user, 'boxel:read'));
    let result = await listWorkspaces(client);
    assert.notOk(result.isError);
    assert.deepEqual(result.structuredContent, { workspaces: [] });
  });
});
