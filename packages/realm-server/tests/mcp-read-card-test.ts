import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { readFileSync } from 'fs';
import supertest from 'supertest';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { PgAdapter } from '@cardstack/postgres';
import {
  getOrCreateUser,
  insertPermissions,
  param,
  query,
  type QueuePublisher,
  type RealmPermissions,
  type QueueRunner,
} from '@cardstack/runtime-common';
import { computeContentHash } from '@cardstack/runtime-common/content-hash';
import { READ_CARD_TOOL_NAME } from '@cardstack/mcp-server/src/tools/read-card';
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
import type { RealmHttpServer as Server } from '../server.ts';

// ============================================================================
// `boxel_read_card` and `fetch` end to end: a realm server with the provider
// on, serving the `simple` fixture (a `Person` card whose `cardTitle` is
// computed, its module, a Markdown file) and an image, and an MCP client
// with a token for `/mcp`.
// ============================================================================

const SERVER = OAUTH_TEST_SERVER_URL.href;
const CARD = `${SERVER}person-1`;
const MODULE = `${SERVER}person.gts`;
const IMAGE = `${SERVER}photo.png`;

// A 1×1 PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

const FIXTURE = new URL('./fixtures/simple/', import.meta.url);

function start(args: {
  dbAdapter: PgAdapter;
  publisher: QueuePublisher;
  runner: QueueRunner;
}): Promise<Server> {
  return startOAuthProviderServer(args, 'realm_server_mcp_read_card', {
    extraFiles: { 'photo.png': PNG },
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

  // A `/mcp` token for a user with a Boxel account.
  async function clientFor(userId: string, scope: string): Promise<Client> {
    let {
      user: { id },
    } = await getOrCreateUser(dbAdapter, userId);
    let { token } = await mintOAuthToken(dbAdapter, {
      userId: id,
      resource: OAUTH_TEST_MCP,
      scope,
    });
    let client = await connectMcpClient(server!, token);
    clients.push(client);
    return client;
  }

  async function callTool(
    client: Client,
    name: string,
    args: Record<string, unknown>,
  ): Promise<ToolAnswer> {
    return (await client.callTool({ name, arguments: args })) as ToolAnswer;
  }

  // The workspace's permissions: only these users, and nobody else.
  async function permit(rows: RealmPermissions) {
    await query(dbAdapter, [
      'DELETE FROM realm_user_permissions WHERE realm_url = ',
      param(SERVER),
    ]);
    await insertPermissions(dbAdapter, new URL(SERVER), rows);
  }

  test('both are listed for a boxel:read token, read-only', async function (assert) {
    let client = await clientFor('@mcp-read-lister:localhost', 'boxel:read');
    let { tools } = await client.listTools();
    for (let [name, title] of [
      [READ_CARD_TOOL_NAME, 'Read a card'],
      [FETCH_TOOL_NAME, 'Fetch a card or file'],
    ]) {
      let tool = tools.find((listed) => listed.name === name);
      assert.ok(tool, `${name} is listed`);
      assert.strictEqual(tool!.title, title);
      assert.true(tool!.annotations?.readOnlyHint, `${name} is read-only`);
    }
  });

  test("reads a card with its computed fields, the route's validator, its stored file's version, and what the token may do", async function (assert) {
    let owner = '@mcp-read-owner:localhost';
    await permit({ [owner]: ['read', 'write', 'realm-owner'] });
    let reader = await clientFor(owner, 'boxel:read');
    let read = await callTool(reader, READ_CARD_TOOL_NAME, { url: CARD });
    assert.notOk(read.isError, JSON.stringify(read.structuredContent));
    let card = read.structuredContent!;
    assert.strictEqual(card.id, CARD);
    assert.strictEqual(card.path, 'person-1');
    assert.deepEqual(card.type, { module: MODULE, name: 'Person' });
    let attributes = card.attributes as Record<string, unknown>;
    assert.strictEqual(attributes.firstName, 'Mango');
    assert.strictEqual(attributes.cardTitle, 'Mango', 'a computed field');
    assert.strictEqual(
      card.contentVersion,
      computeContentHash(
        readFileSync(new URL('person-1.json', FIXTURE), 'utf8'),
      ),
      'the version of the bytes on disk',
    );
    await permit({ [owner]: ['read', 'write', 'realm-owner'], '*': ['read'] });
    let route = await supertest(server!)
      .get('/person-1')
      .set('Host', OAUTH_TEST_SERVER_URL.host)
      .set('Accept', 'application/vnd.card+json');
    assert.strictEqual(route.status, 200, route.text);
    assert.strictEqual(
      card.etag,
      route.headers['etag'],
      "the validator is the route's ETag",
    );
    assert.deepEqual(
      card.can,
      [],
      'a read token may do nothing to the card, whatever its user may',
    );

    let writer = await clientFor(owner, 'boxel:read boxel:write');
    let asWriter = await callTool(writer, READ_CARD_TOOL_NAME, { url: CARD });
    assert.deepEqual(
      asWriter.structuredContent!.can,
      ['update', 'delete'],
      'a write token may update and delete where its user may',
    );
  });

  test('a card whose index row records an error is answered with the error', async function (assert) {
    let owner = '@mcp-read-errored:localhost';
    await permit({ [owner]: ['read'] });
    await dbAdapter.execute(
      `UPDATE boxel_index
       SET has_error = TRUE, error_doc = $1::jsonb
       WHERE (url = $2 OR file_alias = $2) AND type = 'instance'`,
      {
        bind: [
          JSON.stringify({
            message: 'firstNme is not a field of Person',
            status: 500,
            title: 'Card Error',
            additionalErrors: null,
          }),
          CARD,
        ],
      },
    );
    let client = await clientFor(owner, 'boxel:read');
    let read = await callTool(client, READ_CARD_TOOL_NAME, { url: CARD });
    assert.notOk(read.isError, 'answered, not refused');
    let { error } = read.structuredContent as {
      error: { title: string; message: string };
    };
    assert.strictEqual(error.title, 'Card Error');
    assert.true(error.message.includes('firstNme is not a field'));

    let fetched = await callTool(client, FETCH_TOOL_NAME, { id: CARD });
    assert.notOk(fetched.isError);
    let { text, metadata } = fetched.structuredContent as {
      text: string;
      metadata: { error?: unknown };
    };
    assert.true(text.includes('"Mango"'), 'the stored file');
    assert.ok(metadata.error, 'with the error');
  });

  test('fetches a module as its text, a card as its JSON, and an image as its metadata alone', async function (assert) {
    let user = '@mcp-read-fetcher:localhost';
    await permit({ [user]: ['read'] });
    let client = await clientFor(user, 'boxel:read');

    let module = await callTool(client, FETCH_TOOL_NAME, { id: MODULE });
    assert.notOk(module.isError, JSON.stringify(module.structuredContent));
    let source = readFileSync(new URL('person.gts', FIXTURE), 'utf8');
    assert.deepEqual(
      {
        id: module.structuredContent!.id,
        url: module.structuredContent!.url,
        title: module.structuredContent!.title,
        text: module.structuredContent!.text,
        etag: (module.structuredContent!.metadata as { etag?: string }).etag,
      },
      {
        id: MODULE,
        url: MODULE,
        title: 'person.gts',
        text: source,
        etag: computeContentHash(source),
      },
    );

    let card = await callTool(client, FETCH_TOOL_NAME, { id: CARD });
    assert.notOk(card.isError, JSON.stringify(card.structuredContent));
    assert.strictEqual(card.structuredContent!.title, 'Mango');
    let json = JSON.parse(card.structuredContent!.text as string);
    assert.strictEqual(json.attributes.firstName, 'Mango');
    let metadata = card.structuredContent!.metadata as Record<string, unknown>;
    assert.strictEqual(typeof metadata.etag, 'string');
    assert.strictEqual(typeof metadata.contentVersion, 'string');

    let image = await callTool(client, FETCH_TOOL_NAME, { id: IMAGE });
    assert.notOk(image.isError, JSON.stringify(image.structuredContent));
    assert.strictEqual(image.structuredContent!.text, '');
    let imageMetadata = image.structuredContent!.metadata as Record<
      string,
      unknown
    >;
    assert.true(imageMetadata.binary, 'no bytes');
    assert.strictEqual(imageMetadata.contentType, 'image/png');
  });

  test("a workspace the caller can't read is refused with the realm's code, by both tools", async function (assert) {
    await permit({ '@mcp-read-owner-only:localhost': ['read'] });
    let stranger = await clientFor(
      '@mcp-read-stranger:localhost',
      'boxel:read',
    );
    for (let [name, args] of [
      [READ_CARD_TOOL_NAME, { url: CARD }],
      [FETCH_TOOL_NAME, { id: CARD }],
      [FETCH_TOOL_NAME, { id: MODULE }],
    ] as const) {
      let answer = await callTool(stranger, name, args);
      assert.true(answer.isError, `${name} ${JSON.stringify(args)} refused`);
      assert.strictEqual(
        (answer.structuredContent as { refused: string }).refused,
        'forbidden',
        `${name} ${JSON.stringify(args)}`,
      );
    }
  });
});
