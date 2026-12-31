import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import supertest from 'supertest';
import type { RealmHttpServer as Server } from '../server.ts';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { PgAdapter } from '@cardstack/postgres';
import {
  getOrCreateUser,
  insertPermissions,
  type QueuePublisher,
  type QueueRunner,
  type Realm,
} from '@cardstack/runtime-common';
import { EDIT_FILE_TOOL_NAME } from '@cardstack/mcp-server/src/tools/edit-file';
import { FETCH_TOOL_NAME } from '@cardstack/mcp-server/src/tools/fetch';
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
// `boxel_edit_file` through `/mcp`: a realm server with the provider on, and
// MCP clients with tokens the provider minted. A `boxel:write` token reads a
// file with `fetch`, edits it from the `etag` it read, and the edit is saved
// and checked; a `boxel:read` token is refused the tool before it runs. What
// the tool does with modules, lint and a mounted realm's index is
// `mcp-edit-file-test.ts`'s.
// ============================================================================

const NOTES = '# Notes\n\nWritten before the edit.\n';

function start(
  args: {
    dbAdapter: PgAdapter;
    publisher: QueuePublisher;
    runner: QueueRunner;
  },
  onRealm?: (realm: Realm) => void,
): Promise<Server> {
  return startOAuthProviderServer(args, 'realm_server_mcp_edit_endpoint', {
    extraFiles: { 'notes.md': NOTES },
    serverURL: OAUTH_TEST_INDEXABLE_SERVER_URL,
    ...(onRealm ? { onRealm } : {}),
  });
}

interface ToolAnswer {
  isError?: boolean;
  structuredContent?: Record<string, any>;
}

module(basename(import.meta.filename), function (hooks) {
  let server: Server | undefined;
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

  // A token for a new user of the test homeserver, with a Boxel account that
  // may read and write the server's realm.
  async function tokenFor(scope: string): Promise<string> {
    let listUser = await registerListUser('mcp-edit');
    let {
      user: { id: userId },
    } = await getOrCreateUser(dbAdapter, listUser.userId);
    await insertPermissions(dbAdapter, new URL(realm.url), {
      [listUser.userId]: ['read', 'write'],
    });
    let { token } = await mintOAuthToken(dbAdapter, {
      userId,
      resource: OAUTH_TEST_INDEXABLE_MCP,
      scope,
    });
    return token;
  }

  async function clientFor(scope: string): Promise<Client> {
    let client = await connectMcpClient(
      server!,
      await tokenFor(scope),
      OAUTH_TEST_INDEXABLE_MCP,
    );
    clients.push(client);
    return client;
  }

  test('a boxel:write token edits a file from the etag fetch read, and the edit is saved and checked', async function (assert) {
    let client = await clientFor('boxel:read boxel:write');
    let { tools } = await client.listTools();
    let tool = tools.find((listed) => listed.name === EDIT_FILE_TOOL_NAME);
    assert.deepEqual(tool?.annotations, {
      title: 'Edit a file',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });

    let fetched = (await client.callTool({
      name: FETCH_TOOL_NAME,
      arguments: { id: `${realm.url}notes.md` },
    })) as ToolAnswer;
    let etag = fetched.structuredContent?.metadata.etag;
    assert.ok(etag, JSON.stringify(fetched));

    let edited = (await client.callTool({
      name: EDIT_FILE_TOOL_NAME,
      arguments: {
        workspace: realm.url,
        path: 'notes.md',
        etag,
        edits: [{ oldText: 'before', newText: 'through /mcp' }],
      },
    })) as ToolAnswer;
    assert.strictEqual(edited.isError, undefined, JSON.stringify(edited));
    let answer = edited.structuredContent!;
    assert.strictEqual(answer.checks, 'ok', JSON.stringify(answer));
    assert.strictEqual(answer.next, CHECK_NEXT.ok);
    assert.strictEqual(answer.saved[0].path, 'notes.md');

    let refetched = (await client.callTool({
      name: FETCH_TOOL_NAME,
      arguments: { id: `${realm.url}notes.md` },
    })) as ToolAnswer;
    assert.strictEqual(
      refetched.structuredContent?.text,
      '# Notes\n\nWritten through /mcp the edit.\n',
    );
    assert.strictEqual(
      refetched.structuredContent?.metadata.etag,
      answer.saved[0].etag,
      'the etag the edit answered is the one a read reports',
    );
  });

  test('a boxel:read token is answered 403 insufficient_scope, and the file is unchanged', async function (assert) {
    let token = await tokenFor('boxel:read');
    let response = await supertest(server!)
      .post('/mcp')
      .set('Host', OAUTH_TEST_INDEXABLE_SERVER_URL.host)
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
            name: EDIT_FILE_TOOL_NAME,
            arguments: {
              workspace: realm.url,
              path: 'notes.md',
              etag: 'any',
              edits: [{ oldText: 'before', newText: 'after' }],
            },
          },
        }),
      );
    assert.strictEqual(response.status, 403);
    assert.deepEqual(response.body, { error: 'insufficient_scope' });
    let reader = await connectMcpClient(
      server!,
      token,
      OAUTH_TEST_INDEXABLE_MCP,
    );
    clients.push(reader);
    let fetched = (await reader.callTool({
      name: FETCH_TOOL_NAME,
      arguments: { id: `${realm.url}notes.md` },
    })) as ToolAnswer;
    assert.strictEqual(fetched.structuredContent?.text, NOTES);
  });
});
