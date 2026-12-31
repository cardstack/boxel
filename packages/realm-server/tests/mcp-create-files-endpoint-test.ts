import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { RealmHttpServer as Server } from '../server.ts';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { PgAdapter } from '@cardstack/postgres';
import {
  getOrCreateUser,
  param,
  query,
  type QueuePublisher,
  type QueueRunner,
  type Realm,
} from '@cardstack/runtime-common';
import { CREATE_FILES_TOOL_NAME } from '@cardstack/mcp-server/src/tools/create-files';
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
// `boxel_create_files` through `/mcp`: a realm server with the provider on,
// and MCP clients with tokens the provider minted. A `boxel:write` token is
// served the tool and writes with it; a `boxel:read` token is never listed
// it, and calling it is answered `403 insufficient_scope`. What the tool does
// with code files and cards is `mcp-create-files-test.ts`'s.
// ============================================================================

const NOTES = '# Notes\n\nWritten through /mcp.\n';

function start(
  args: {
    dbAdapter: PgAdapter;
    publisher: QueuePublisher;
    runner: QueueRunner;
  },
  onRealm?: (realm: Realm) => void,
): Promise<Server> {
  return startOAuthProviderServer(
    args,
    'realm_server_mcp_create_files_endpoint',
    {
      serverURL: OAUTH_TEST_INDEXABLE_SERVER_URL,
      ...(onRealm ? { onRealm } : {}),
    },
  );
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

  // A client with an `/mcp` token holding `scope`, for a new user of the test
  // homeserver with a Boxel account and write permission in the realm.
  async function clientWith(scope: string): Promise<Client> {
    let listUser = await registerListUser('mcp-create-files');
    await query(dbAdapter, [
      `INSERT INTO realm_user_permissions (realm_url, username, read, write, realm_owner) VALUES (`,
      param(realm.url),
      `,`,
      param(listUser.userId),
      `, true, true, false)`,
    ]);
    let {
      user: { id: userId },
    } = await getOrCreateUser(dbAdapter, listUser.userId);
    let { token } = await mintOAuthToken(dbAdapter, {
      userId,
      resource: OAUTH_TEST_INDEXABLE_MCP,
      scope,
    });
    let client = await connectMcpClient(
      server!,
      token,
      OAUTH_TEST_INDEXABLE_MCP,
    );
    clients.push(client);
    return client;
  }

  test('is listed for a boxel:write token, annotated as a write that never destroys', async function (assert) {
    let { tools } = await (
      await clientWith('boxel:read boxel:write')
    ).listTools();
    let tool = tools.find((listed) => listed.name === CREATE_FILES_TOOL_NAME);
    assert.ok(tool, 'boxel_create_files is listed');
    assert.deepEqual(tool!.annotations, {
      title: 'Create files',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  test('a boxel:write token creates files in one call, checked ok', async function (assert) {
    let client = await clientWith('boxel:read boxel:write');
    let answer = (await client.callTool({
      name: CREATE_FILES_TOOL_NAME,
      arguments: {
        workspace: realm.url,
        files: [
          { path: 'notes/one.md', content: NOTES },
          { path: 'notes/two.md', content: NOTES },
        ],
      },
    })) as ToolAnswer;
    assert.strictEqual(answer.isError, undefined, JSON.stringify(answer));
    let { saved, checks, next, writeId } = answer.structuredContent!;
    assert.deepEqual(saved, [
      { path: 'notes/one.md' },
      { path: 'notes/two.md' },
    ]);
    assert.strictEqual(checks, 'ok', JSON.stringify(answer));
    assert.strictEqual(next, CHECK_NEXT.ok);
    assert.strictEqual(typeof writeId, 'string');
  });

  test('a boxel:read token is never listed the tool, and calling it is answered 403 insufficient_scope', async function (assert) {
    let client = await clientWith('boxel:read');
    let { tools } = await client.listTools();
    assert.notOk(
      tools.some((listed) => listed.name === CREATE_FILES_TOOL_NAME),
      'not listed',
    );
    await assert.rejects(
      client.callTool({
        name: CREATE_FILES_TOOL_NAME,
        arguments: {
          workspace: realm.url,
          files: [{ path: 'notes/three.md', content: NOTES }],
        },
      }),
      /403|insufficient_scope/,
    );
  });
});
