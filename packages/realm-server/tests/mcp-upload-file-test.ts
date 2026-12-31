import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { createServer, type Server as HttpServer } from 'http';
import type { AddressInfo } from 'net';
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
import { UPLOAD_FILE_TOOL_NAME } from '@cardstack/mcp-server/src/tools/upload-file';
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
import { configureOutbound, resetOutbound } from '../lib/outbound/client.ts';
import { MCP_DOWNLOADS_AT_ONCE, mcpDownloads } from '../lib/mcp-downloads.ts';
import { isRealmRefusal } from '@cardstack/mcp-server/src/realm-access';

// ============================================================================
// `boxel_upload_file` through `/mcp`: a realm server with the provider on, an
// MCP client with a `boxel:write` token the provider minted, and a file server
// on loopback the outbound client may reach as `localhost` (its development
// allowlist), standing in for a public host. A file is stored inline and by
// URL; a private address, a file over the cap and a web page are refused with
// nothing stored; a user who may only read the realm is refused without the
// URL being fetched; a `boxel:read` token is refused the tool; the same
// upload twice leaves one file; and downloads past those a process holds at
// once are refused.
// ============================================================================

const MiB = 1024 * 1024;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
// Well over the 10 MiB cap, so a fetch that stops at the cap is told from one
// that reads the whole body by how much the file server sent.
const OVER_CAP = 40 * MiB;

function start(
  args: {
    dbAdapter: PgAdapter;
    publisher: QueuePublisher;
    runner: QueueRunner;
  },
  onRealm?: (realm: Realm) => void,
): Promise<Server> {
  return startOAuthProviderServer(args, 'realm_server_mcp_upload_file', {
    serverURL: OAUTH_TEST_INDEXABLE_SERVER_URL,
    ...(onRealm ? { onRealm } : {}),
  });
}

interface ToolAnswer {
  isError?: boolean;
  structuredContent?: Record<string, any>;
}

// Serves `/logo.png`, a redirect to it by loopback address at
// `/redirect-private`, a web page at `/page`, a body that starts and never
// ends at `/slow`, and a body over the 10 MiB cap at `/huge` (declaring its
// length) and at `/huge-streamed` (not declaring it), counting the requests
// it was sent and the bytes it sent.
function startFileServer(): Promise<{
  server: HttpServer;
  origin: string;
  sent: { bytes: number; requests: number };
}> {
  let sent = { bytes: 0, requests: 0 };
  let server = createServer((req, res) => {
    sent.requests++;
    if (req.url === '/page') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body>A shared photo</body></html>');
      return;
    }
    if (req.url === '/slow') {
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
      res.write(Buffer.alloc(1024, 1));
      res.on('error', () => undefined);
      return;
    }
    if (req.url === '/logo.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      sent.bytes += PNG.length;
      res.end(PNG);
      return;
    }
    if (req.url === '/redirect-private') {
      let { port } = server.address() as AddressInfo;
      res.writeHead(302, { Location: `https://127.0.0.1:${port}/logo.png` });
      res.end();
      return;
    }
    if (req.url === '/huge' || req.url === '/huge-streamed') {
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        ...(req.url === '/huge' ? { 'Content-Length': String(OVER_CAP) } : {}),
      });
      let chunk = Buffer.alloc(256 * 1024, 1);
      let left = OVER_CAP;
      let write = () => {
        while (left > 0) {
          let part = chunk.subarray(0, Math.min(chunk.length, left));
          left -= part.length;
          sent.bytes += part.length;
          if (!res.write(part)) {
            res.once('drain', write);
            return;
          }
        }
        res.end();
      };
      res.on('error', () => undefined);
      write();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        server,
        origin: `http://localhost:${(server.address() as AddressInfo).port}`,
        sent,
      }),
    ),
  );
}

module(basename(import.meta.filename), function (hooks) {
  let server: Server | undefined;
  let realm: Realm;
  let dbAdapter: PgAdapter;
  let clients: Client[] = [];
  let files: Awaited<ReturnType<typeof startFileServer>>;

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
      files = await startFileServer();
      configureOutbound({ devAllowlist: ['localhost'] });
    },
    afterEach: async () => {
      resetOutbound();
      files.server.closeAllConnections();
      for (let client of clients) {
        await client.close();
      }
      clients = [];
      await new Promise((resolve) => files.server.close(resolve));
      if (server) {
        await closeServer(server);
        server = undefined;
      }
    },
  });

  // A user of the test homeserver with a Boxel account who may write the
  // realm (or only read it), and an `/mcp` token for them with `scope`.
  async function tokenFor(
    scope: string,
    permissions: ('read' | 'write')[] = ['read', 'write'],
  ): Promise<string> {
    let listUser = await registerListUser('mcp-upload');
    let {
      user: { id: userId },
    } = await getOrCreateUser(dbAdapter, listUser.userId);
    await insertPermissions(dbAdapter, new URL(realm.url), {
      [listUser.userId]: permissions,
    });
    let { token } = await mintOAuthToken(dbAdapter, {
      userId,
      resource: OAUTH_TEST_INDEXABLE_MCP,
      scope,
    });
    return token;
  }

  async function writerClient(): Promise<Client> {
    let client = await connectMcpClient(
      server!,
      await tokenFor('boxel:read boxel:write'),
      OAUTH_TEST_INDEXABLE_MCP,
    );
    clients.push(client);
    return client;
  }

  async function upload(
    client: Client,
    args: Record<string, unknown>,
  ): Promise<ToolAnswer> {
    return (await client.callTool({
      name: UPLOAD_FILE_TOOL_NAME,
      arguments: { workspace: realm.url, ...args },
    })) as ToolAnswer;
  }

  // The file's bytes as the realm serves them, or undefined where it holds
  // none.
  async function stored(path: string): Promise<Buffer | undefined> {
    let response = await supertest(server!)
      .get(`/${path}`)
      .set('Host', OAUTH_TEST_INDEXABLE_SERVER_URL.host)
      .set('Accept', 'application/vnd.card+source')
      .buffer(true)
      .parse((res, done) => {
        let chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => done(null, Buffer.concat(chunks)));
      });
    return response.status === 200 ? (response.body as Buffer) : undefined;
  }

  // A buffer's bytes as numbers, which QUnit compares by value.
  function bytesOf(buffer: Buffer | undefined): number[] | undefined {
    return buffer ? [...buffer] : undefined;
  }

  test('is listed for a boxel:write token, as a write that replaces', async function (assert) {
    let { tools } = await (await writerClient()).listTools();
    let tool = tools.find((listed) => listed.name === UPLOAD_FILE_TOOL_NAME);
    assert.ok(tool, 'boxel_upload_file is listed');
    assert.deepEqual(tool!.annotations, {
      title: 'Upload a file',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    });
  });

  test('stores a file sent inline, and answers it saved and checked', async function (assert) {
    let answer = await upload(await writerClient(), {
      path: 'images/logo.png',
      content: PNG.toString('base64'),
    });
    assert.strictEqual(answer.isError, undefined, JSON.stringify(answer));
    let { saved, checks, writeId } = answer.structuredContent!;
    assert.strictEqual(saved.length, 1);
    assert.strictEqual(saved[0].path, 'images/logo.png');
    assert.ok(saved[0].etag, 'the file version is answered');
    assert.strictEqual(checks, 'ok', JSON.stringify(answer));
    assert.ok(writeId);
    assert.deepEqual(bytesOf(await stored('images/logo.png')), [...PNG]);
  });

  test('stores a file fetched from a URL', async function (assert) {
    let answer = await upload(await writerClient(), {
      path: 'images/fetched.png',
      url: `${files.origin}/logo.png`,
    });
    assert.strictEqual(answer.isError, undefined, JSON.stringify(answer));
    assert.strictEqual(
      answer.structuredContent!.saved[0].path,
      'images/fetched.png',
    );
    assert.deepEqual(bytesOf(await stored('images/fetched.png')), [...PNG]);
  });

  test('refuses a URL at a private address, by literal, by a name that resolves to one or by a redirect to one, storing nothing', async function (assert) {
    let port = new URL(files.origin).port;
    // `files.example` resolves to the file server's loopback address and is
    // not on the allowlist, so only the address check stands between the
    // fetch and the file. `localhost` is on it, and redirects to the
    // loopback address, which isn't.
    configureOutbound({
      devAllowlist: ['localhost'],
      resolveHost: async () => ['127.0.0.1'],
    });
    let client = await writerClient();
    for (let url of [
      `https://127.0.0.1:${port}/logo.png`,
      `https://files.example:${port}/logo.png`,
      `${files.origin}/redirect-private`,
    ]) {
      let answer = await upload(client, { path: 'images/private.png', url });
      assert.true(answer.isError, `${url}: ${JSON.stringify(answer)}`);
      assert.strictEqual(answer.structuredContent!.refused, 'invalid-input');
      assert.ok(
        /not a public address/.test(answer.structuredContent!.message),
        answer.structuredContent!.message,
      );
    }
    assert.strictEqual(files.sent.bytes, 0, 'nothing was fetched');
    assert.strictEqual(await stored('images/private.png'), undefined);
  });

  test('refuses a file over 10 MiB, declared or streamed, storing nothing', async function (assert) {
    let client = await writerClient();
    for (let source of ['huge', 'huge-streamed']) {
      files.sent.bytes = 0;
      let path = `clips/${source}.mp4`;
      let answer = await upload(client, {
        path,
        url: `${files.origin}/${source}`,
      });
      assert.true(answer.isError, `${source}: ${JSON.stringify(answer)}`);
      assert.strictEqual(answer.structuredContent!.refused, 'invalid-input');
      assert.ok(
        /larger than 10485760 bytes/.test(answer.structuredContent!.message),
        answer.structuredContent!.message,
      );
      assert.strictEqual(await stored(path), undefined, `${source} not stored`);
      assert.ok(
        files.sent.bytes < 30 * MiB,
        `${source}: the fetch stopped near the cap (${files.sent.bytes} bytes sent)`,
      );
    }
  });

  test('a user who may only read the realm is refused, and the URL is never fetched', async function (assert) {
    let client = await connectMcpClient(
      server!,
      await tokenFor('boxel:read boxel:write', ['read']),
      OAUTH_TEST_INDEXABLE_MCP,
    );
    clients.push(client);
    let answer = await upload(client, {
      path: 'images/reader.png',
      url: `${files.origin}/logo.png`,
    });
    assert.true(answer.isError, JSON.stringify(answer));
    assert.strictEqual(answer.structuredContent!.refused, 'forbidden');
    assert.strictEqual(files.sent.requests, 0, 'the file server was not asked');
    assert.strictEqual(await stored('images/reader.png'), undefined);
  });

  test('refuses a web page served for a path that is not one, storing nothing', async function (assert) {
    let answer = await upload(await writerClient(), {
      path: 'images/shared.png',
      url: `${files.origin}/page`,
    });
    assert.true(answer.isError, JSON.stringify(answer));
    assert.strictEqual(answer.structuredContent!.refused, 'invalid-input');
    assert.ok(
      /direct link/.test(answer.structuredContent!.next),
      answer.structuredContent!.next,
    );
    assert.strictEqual(await stored('images/shared.png'), undefined);
  });

  test('a download past those the process holds at once is refused, and one let go makes room', async function (assert) {
    let open = () =>
      mcpDownloads.open({
        url: `${files.origin}/slow`,
        maxBytes: 10 * MiB,
        timeoutMs: 20_000,
      });
    let streams: ReadableStream<Uint8Array>[] = [];
    try {
      for (let i = 0; i < MCP_DOWNLOADS_AT_ONCE; i++) {
        let opened = await open();
        assert.false(isRealmRefusal(opened), JSON.stringify(opened));
        if (!isRealmRefusal(opened)) {
          streams.push(opened.stream);
        }
      }
      let requests = files.sent.requests;
      let past = await open();
      assert.deepEqual(past, {
        refused: 'unavailable',
        message: 'Too many uploads are in progress; try again shortly.',
      });
      assert.strictEqual(files.sent.requests, requests, 'nothing was fetched');

      await streams.shift()!.cancel();
      let after = await open();
      assert.false(isRealmRefusal(after), JSON.stringify(after));
      if (!isRealmRefusal(after)) {
        streams.push(after.stream);
      }
    } finally {
      for (let stream of streams) {
        await stream.cancel();
      }
    }
  });

  test('a boxel:read token is refused the tool with 403 insufficient_scope', async function (assert) {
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
            name: UPLOAD_FILE_TOOL_NAME,
            arguments: {
              workspace: realm.url,
              path: 'images/read-only.png',
              content: PNG.toString('base64'),
            },
          },
        }),
      );
    assert.strictEqual(response.status, 403);
    assert.deepEqual(response.body, { error: 'insufficient_scope' });
    assert.strictEqual(await stored('images/read-only.png'), undefined);
  });

  test('the same upload sent twice leaves the same file, and both answer saved', async function (assert) {
    let client = await writerClient();
    let args = { path: 'images/twice.png', content: PNG.toString('base64') };
    let first = await upload(client, args);
    let second = await upload(client, args);
    for (let answer of [first, second]) {
      assert.strictEqual(answer.isError, undefined, JSON.stringify(answer));
      assert.strictEqual(answer.structuredContent!.saved[0].path, args.path);
    }
    assert.strictEqual(
      first.structuredContent!.saved[0].etag,
      second.structuredContent!.saved[0].etag,
      'the same version',
    );
    assert.deepEqual(bytesOf(await stored(args.path)), [...PNG]);
  });
});
