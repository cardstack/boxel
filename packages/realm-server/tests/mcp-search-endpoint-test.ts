import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { RealmHttpServer as Server } from '../server.ts';
import { v4 as uuidv4 } from 'uuid';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { PgAdapter } from '@cardstack/postgres';
import {
  getOrCreateUser,
  param,
  query,
  type QueuePublisher,
  type QueueRunner,
} from '@cardstack/runtime-common';
import { SEARCH_CARDS_TOOL_NAME } from '@cardstack/mcp-server/src/tools/search-cards';
import { SEARCH_TOOL_NAME } from '@cardstack/mcp-server/src/tools/search';
import {
  closeServer,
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
import {
  realmsOf,
  registerListUser,
  setWorkspaceListOf,
  type ListUser,
} from './helpers/workspace-list.ts';

// ============================================================================
// `boxel_search_cards` and `search` through `/mcp`: a realm server with the
// provider on, an MCP client with a `boxel:read` token the provider minted,
// and a user whose workspaces are permission rows and a workspace list, as
// the app seeds them. No realm is mounted, so a search finds no rows: what
// these prove is that the tools are served to the token and answer as the
// realm server's search answers this caller. The tools' results over an
// indexed realm are `mcp-search-test.ts`'s.
// ============================================================================

const SERVER = OAUTH_TEST_SERVER_URL.href;

function start(args: {
  dbAdapter: PgAdapter;
  publisher: QueuePublisher;
  runner: QueueRunner;
}): Promise<Server> {
  return startOAuthProviderServer(args, 'realm_server_mcp_search_endpoint');
}

interface ToolAnswer {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content: { type: string; text?: string }[];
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

  // A `boxel:read` `/mcp` token for a user of the test homeserver, with a
  // Boxel account.
  async function readerClient(user: ListUser): Promise<Client> {
    let {
      user: { id: userId },
    } = await getOrCreateUser(dbAdapter, user.userId);
    let { token } = await mintOAuthToken(dbAdapter, {
      userId,
      resource: OAUTH_TEST_MCP,
      scope: 'boxel:read',
    });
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

  test('both are listed for a boxel:read token, read-only and annotated', async function (assert) {
    let client = await readerClient(await registerListUser('mcp-search'));
    let { tools } = await client.listTools();
    for (let [name, title] of [
      [SEARCH_CARDS_TOOL_NAME, 'Search cards'],
      [SEARCH_TOOL_NAME, 'Search'],
    ]) {
      let tool = tools.find((listed) => listed.name === name);
      assert.ok(tool, `${name} is listed`);
      assert.strictEqual(tool!.title, title);
      assert.deepEqual(tool!.annotations, {
        title,
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }
  });

  test('boxel_search_cards answers a realm the caller can’t read with no rows, naming it policy-scoped as the search route does, and refuses a realm this server doesn’t hold not-found', async function (assert) {
    let user = await registerListUser('mcp-search');
    let { realm, grant } = realmsOf(dbAdapter, `${SERVER}search-${uuidv4()}`);
    await grant('closed', {});
    // A search names only a realm this server is registered as.
    await query(dbAdapter, [
      `INSERT INTO realm_registry (url, kind, disk_id, owner_username) VALUES (`,
      param(realm('closed')),
      `, 'source', `,
      param(`test/${uuidv4()}`),
      `, 'test-owner')`,
    ]);
    let client = await readerClient(user);

    let closed = await call(client, SEARCH_CARDS_TOOL_NAME, {
      realms: [realm('closed')],
    });
    assert.notOk(closed.isError, JSON.stringify(closed.structuredContent));
    assert.deepEqual(
      closed.structuredContent,
      {
        cards: [],
        total: 0,
        realmTotals: { [realm('closed')]: 0 },
        policyScopedRealms: [realm('closed')],
        truncated: false,
      },
      'not refused: a realm the caller can’t read is left to its policy, which shows them nothing, and is named as such',
    );

    let nowhere = await call(client, SEARCH_CARDS_TOOL_NAME, {
      realms: [`${SERVER}nowhere-${uuidv4()}/`],
    });
    assert.true(nowhere.isError);
    assert.strictEqual(nowhere.structuredContent?.refused, 'not-found');
    assert.deepEqual(nowhere.content, [
      { type: 'text', text: JSON.stringify(nowhere.structuredContent) },
    ]);
  });

  test('search answers a user with no workspace as structured content and the same text', async function (assert) {
    let user = await registerListUser('mcp-search');
    await setWorkspaceListOf(user, []);
    let client = await readerClient(user);
    let answer = await call(client, SEARCH_TOOL_NAME, { query: 'mango' });
    assert.notOk(answer.isError, JSON.stringify(answer.structuredContent));
    let expected = { results: [], truncated: false };
    assert.deepEqual(answer.structuredContent, expected);
    assert.deepEqual(answer.content, [
      { type: 'text', text: JSON.stringify(expected) },
    ]);
  });
});
