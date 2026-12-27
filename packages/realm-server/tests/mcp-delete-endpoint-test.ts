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
import { DELETE_TOOL_NAME } from '@cardstack/mcp-server/src/tools/delete';
import { FETCH_TOOL_NAME } from '@cardstack/mcp-server/src/tools/fetch';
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
import { registerListUser } from './helpers/workspace-list.ts';

// ============================================================================
// `boxel_delete` through `/mcp`: a realm server with the provider on, and MCP
// clients with tokens the provider minted. A `boxel:write` token reads a file
// with `fetch` and removes it by the `etag` it read; a `boxel:read` token is
// refused the tool before it runs. What the tool does with cards and the
// cards that use a removed module is `mcp-delete-test.ts`'s.
// ============================================================================

// The server's realm is served on a port its prerenderer can't load cards
// from, so the file removed is a plain file, which indexes without rendering.
const NOTES = '# Notes\n\nWritten before the removal.\n';

function start(
  args: {
    dbAdapter: PgAdapter;
    publisher: QueuePublisher;
    runner: QueueRunner;
  },
  onRealm?: (realm: Realm) => void,
): Promise<Server> {
  return startOAuthProviderServer(args, 'realm_server_mcp_delete_endpoint', {
    extraFiles: { 'notes.md': NOTES },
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
    let listUser = await registerListUser('mcp-delete');
    let {
      user: { id: userId },
    } = await getOrCreateUser(dbAdapter, listUser.userId);
    await insertPermissions(dbAdapter, new URL(realm.url), {
      [listUser.userId]: ['read', 'write'],
    });
    let { token } = await mintOAuthToken(dbAdapter, {
      userId,
      resource: OAUTH_TEST_MCP,
      scope,
    });
    return token;
  }

  async function clientFor(scope: string): Promise<Client> {
    let client = await connectMcpClient(server!, await tokenFor(scope));
    clients.push(client);
    return client;
  }

  async function fetchNotes(client: Client): Promise<ToolAnswer> {
    return (await client.callTool({
      name: FETCH_TOOL_NAME,
      arguments: { id: `${realm.url}notes.md` },
    })) as ToolAnswer;
  }

  test('a boxel:write token removes a file by the etag fetch read, and a retry is refused', async function (assert) {
    let client = await clientFor('boxel:read boxel:write');
    let { tools } = await client.listTools();
    let tool = tools.find((listed) => listed.name === DELETE_TOOL_NAME);
    assert.deepEqual(tool?.annotations, {
      title: 'Delete a card or file',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });

    let etag = (await fetchNotes(client)).structuredContent?.metadata.etag;
    assert.ok(etag, 'fetch gives the file an etag');

    let removed = (await client.callTool({
      name: DELETE_TOOL_NAME,
      arguments: { workspace: realm.url, path: 'notes.md', etag },
    })) as ToolAnswer;
    assert.strictEqual(removed.isError, undefined, JSON.stringify(removed));
    let answer = removed.structuredContent!;
    assert.deepEqual(answer.saved, [{ path: 'notes.md' }]);
    assert.ok(answer.writeId, 'the removal names its write');
    assert.ok(
      ['ok', 'pending'].includes(answer.checks),
      JSON.stringify(answer),
    );

    let refetched = await fetchNotes(client);
    assert.strictEqual(refetched.structuredContent?.refused, 'not-found');

    let retry = (await client.callTool({
      name: DELETE_TOOL_NAME,
      arguments: { workspace: realm.url, path: 'notes.md', etag },
    })) as ToolAnswer;
    assert.true(retry.isError);
    assert.strictEqual(retry.structuredContent?.refused, 'not-found');
  });

  test('a stale etag is refused version-conflict, and the file is kept', async function (assert) {
    let client = await clientFor('boxel:read boxel:write');
    let etag = (await fetchNotes(client)).structuredContent?.metadata.etag;
    await realm.write('notes.md', '# Notes\n\nChanged since the read.\n');
    let refused = (await client.callTool({
      name: DELETE_TOOL_NAME,
      arguments: { workspace: realm.url, path: 'notes.md', etag },
    })) as ToolAnswer;
    assert.true(refused.isError);
    assert.strictEqual(
      refused.structuredContent?.refused,
      'version-conflict',
      JSON.stringify(refused),
    );
    assert.strictEqual(
      (await fetchNotes(client)).structuredContent?.text,
      '# Notes\n\nChanged since the read.\n',
    );
  });

  test('a boxel:read token is answered 403 insufficient_scope, and the file is kept', async function (assert) {
    let token = await tokenFor('boxel:read');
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
            name: DELETE_TOOL_NAME,
            arguments: { workspace: realm.url, path: 'notes.md', etag: 'any' },
          },
        }),
      );
    assert.strictEqual(response.status, 403);
    assert.deepEqual(response.body, { error: 'insufficient_scope' });
    let reader = await connectMcpClient(server!, token);
    clients.push(reader);
    assert.strictEqual(
      (await fetchNotes(reader)).structuredContent?.text,
      NOTES,
    );
  });
});
