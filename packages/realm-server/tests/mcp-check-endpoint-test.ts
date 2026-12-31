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
  type Realm,
} from '@cardstack/runtime-common';
import { CHECK_TOOL_NAME } from '@cardstack/mcp-server/src/tools/check';
import { CHECK_NEXT } from '@cardstack/mcp-server/src/write-check';
import {
  closeServer,
  setupDB,
  setupTestDatabaseTemplate,
} from './helpers/index.ts';
import {
  OAUTH_TEST_INDEXABLE_MCP,
  OAUTH_TEST_INDEXABLE_SERVER_URL,
  connectMcpClient,
  mintOAuthToken,
  startOAuthProviderServer,
} from './helpers/oauth-provider-flow.ts';
import { registerListUser } from './helpers/workspace-list.ts';

// ============================================================================
// `boxel_check` through `/mcp`: a realm server with the provider on, an MCP
// client with a `boxel:read` token the provider minted, and a file written to
// the server's realm with a client request id. The tool is served to the
// token and checks the write by its workspace and that id. What each check
// answers over a mounted realm, and a caller the realm refuses, are
// `mcp-check-test.ts`'s.
// ============================================================================

const NOTES = '# Notes\n\nChecked through /mcp.\n';

function start(
  args: {
    dbAdapter: PgAdapter;
    publisher: QueuePublisher;
    runner: QueueRunner;
  },
  onRealm?: (realm: Realm) => void,
): Promise<Server> {
  return startOAuthProviderServer(args, 'realm_server_mcp_check_endpoint', {
    serverURL: OAUTH_TEST_INDEXABLE_SERVER_URL,
    ...(onRealm ? { onRealm } : {}),
  });
}

interface ToolAnswer {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

module(basename(import.meta.filename), function (hooks) {
  let server: Server | undefined;
  // The realm the server mounts, which anyone may read.
  let realm: Realm;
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
      server = await start({ dbAdapter: db, publisher, runner }, (mounted) => {
        realm = mounted;
      });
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
  async function readerClient(): Promise<Client> {
    let listUser = await registerListUser('mcp-check');
    let {
      user: { id: userId },
    } = await getOrCreateUser(dbAdapter, listUser.userId);
    let { token } = await mintOAuthToken(dbAdapter, {
      userId,
      resource: OAUTH_TEST_INDEXABLE_MCP,
      scope: 'boxel:read',
    });
    let client = await connectMcpClient(
      server!,
      token,
      OAUTH_TEST_INDEXABLE_MCP,
    );
    clients.push(client);
    return client;
  }

  async function check(
    client: Client,
    args: Record<string, unknown>,
  ): Promise<ToolAnswer> {
    return (await client.callTool({
      name: CHECK_TOOL_NAME,
      arguments: args,
    })) as ToolAnswer;
  }

  test('is listed for a boxel:read token, read-only and annotated', async function (assert) {
    let { tools } = await (await readerClient()).listTools();
    let tool = tools.find((listed) => listed.name === CHECK_TOOL_NAME);
    assert.ok(tool, 'boxel_check is listed');
    assert.deepEqual(tool!.annotations, {
      title: 'Check writes',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  test('checks a file written with a client request id ok, by its workspace and that id', async function (assert) {
    let client = await readerClient();
    await realm.write('notes.md', NOTES, {
      clientRequestId: 'mcp-check-clean',
    });
    let answer = await check(client, {
      workspace: realm.url,
      writeIds: ['mcp-check-clean'],
    });
    assert.strictEqual(answer.isError, undefined, JSON.stringify(answer));
    assert.deepEqual(answer.structuredContent, {
      indexed: true,
      checks: 'ok',
      next: CHECK_NEXT.ok,
      writes: [{ writeId: 'mcp-check-clean', checks: 'ok' }],
    });
  });

  test("passes the refusal of a workspace this server doesn't hold on as an error", async function (assert) {
    let answer = await check(await readerClient(), {
      workspace: 'http://127.0.0.1:1/elsewhere/',
      writeIds: ['mcp-check-elsewhere'],
    });
    assert.true(answer.isError, JSON.stringify(answer));
    assert.strictEqual(
      answer.structuredContent?.refused,
      'not-found',
      JSON.stringify(answer),
    );
  });
});
