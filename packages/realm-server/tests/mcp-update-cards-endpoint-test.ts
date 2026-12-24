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
import { FETCH_TOOL_NAME } from '@cardstack/mcp-server/src/tools/fetch';
import { UPDATE_CARDS_TOOL_NAME } from '@cardstack/mcp-server/src/tools/update-cards';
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
// `boxel_update_cards` through `/mcp`: a realm server with the provider on,
// and MCP clients with tokens the provider minted. A `boxel:write` token
// updates a card from the version it read, and the card is saved; a
// `boxel:read` token is refused the tool before it runs. What the tool does
// with merges, links and moved cards is `mcp-update-cards-test.ts`'s.
// ============================================================================

// The server's prerenderer can't load this realm's own modules, so the card
// is of a base type, which the realm knows without them.
const NOTE = JSON.stringify({
  data: {
    type: 'card',
    attributes: { cardInfo: { name: 'Mango', summary: 'A note' } },
    meta: {
      adoptsFrom: { module: '@cardstack/base/card-api', name: 'CardDef' },
    },
  },
});

function start(
  args: {
    dbAdapter: PgAdapter;
    publisher: QueuePublisher;
    runner: QueueRunner;
  },
  onRealm?: (realm: Realm) => void,
): Promise<Server> {
  return startOAuthProviderServer(args, 'realm_server_mcp_update_cards', {
    extraFiles: { 'note-1.json': NOTE },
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
    let listUser = await registerListUser('mcp-update-cards');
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

  // The card's stored file, as `fetch` reads it, and its version.
  async function fetchCard(client: Client) {
    let fetched = (await client.callTool({
      name: FETCH_TOOL_NAME,
      arguments: { id: `${realm.url}note-1.json` },
    })) as ToolAnswer;
    return {
      data: JSON.parse(fetched.structuredContent!.text).data,
      version: fetched.structuredContent!.metadata.etag as string,
    };
  }

  test('a boxel:write token updates a card from the version it read, and the card is saved', async function (assert) {
    let client = await clientFor('boxel:read boxel:write');
    let { tools } = await client.listTools();
    let tool = tools.find((listed) => listed.name === UPDATE_CARDS_TOOL_NAME);
    assert.deepEqual(tool?.annotations, {
      title: 'Update cards',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });

    let { version: contentVersion } = await fetchCard(client);
    assert.ok(contentVersion, 'fetch reports the stored file’s version');

    let updated = (await client.callTool({
      name: UPDATE_CARDS_TOOL_NAME,
      arguments: {
        workspace: realm.url,
        updates: [
          {
            path: 'note-1',
            attributes: { cardInfo: { name: 'Papaya' } },
            contentVersion,
          },
        ],
      },
    })) as ToolAnswer;
    assert.strictEqual(updated.isError, undefined, JSON.stringify(updated));
    let answer = updated.structuredContent!;
    assert.strictEqual(answer.saved[0].path, 'note-1');
    assert.strictEqual(typeof answer.writeId, 'string');
    let after = await fetchCard(client);
    assert.deepEqual(
      after.data.attributes.cardInfo,
      { name: 'Papaya', summary: 'A note' },
      'the named field merged into what the card holds',
    );
    assert.strictEqual(
      answer.saved[0].contentVersion,
      after.version,
      'the version the update answered is the one a read reports',
    );
  });

  test('a boxel:read token is answered 403 insufficient_scope, and the card is unchanged', async function (assert) {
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
            name: UPDATE_CARDS_TOOL_NAME,
            arguments: {
              workspace: realm.url,
              updates: [
                {
                  path: 'note-1',
                  attributes: { cardInfo: { name: 'Papaya' } },
                  contentVersion: 'any',
                },
              ],
            },
          },
        }),
      );
    assert.strictEqual(response.status, 403);
    assert.deepEqual(response.body, { error: 'insufficient_scope' });
    let reader = await connectMcpClient(server!, token);
    clients.push(reader);
    assert.strictEqual(
      (await fetchCard(reader)).data.attributes.cardInfo.name,
      'Mango',
    );
  });
});
