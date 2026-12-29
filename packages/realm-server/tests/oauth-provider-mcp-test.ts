import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import http from 'http';
import type { AddressInfo } from 'net';
import { randomBytes, randomUUID } from 'crypto';
import * as Sentry from '@sentry/node';
import supertest from 'supertest';
import { JSDOM } from 'jsdom';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import type { PgAdapter } from '@cardstack/postgres';
import {
  param,
  query,
  type QueuePublisher,
  type QueueRunner,
} from '@cardstack/runtime-common';
import {
  closeServer,
  insertUser,
  setupDB,
  setupTestDatabaseTemplate,
} from './helpers/index.ts';
import {
  OAUTH_TEST_ISSUER,
  OAUTH_TEST_MCP,
  OAUTH_TEST_SERVER_URL,
  connectMcpClient,
  codeForOAuthClient,
  decideOAuthFlow,
  exchangeOAuthCode,
  inProcessProviderTransport,
  interactionUid,
  landOAuthFlow,
  mintOAuthToken,
  randomMatrixId,
  registerOAuthClient,
  revokeOAuthToken,
  startOAuthProviderServer,
  type OAuthTokenResponse,
} from './helpers/oauth-provider-flow.ts';
import {
  assertNoSecrets,
  telemetryDuring,
} from './helpers/oauth-provider-secrets.ts';
import { secureSessionAuth } from './helpers/secure-session.ts';
import { logLinesDuring, type CapturedLogLine } from './helpers/log-capture.ts';
import { oauthEvents } from './helpers/oauth-provider-events.ts';
import { pseudonym } from '../lib/oauth-provider/events.ts';
import {
  MCP_CHANNEL,
  type RealmServerMcpCaller,
} from '../lib/mcp-telemetry.ts';
import type { McpTool } from '@cardstack/mcp-server/src/types';
import { startExampleAIApp } from './support/mock-oauth-client/server.ts';
import type { RunningExampleAIApp } from './support/mock-oauth-client/server.ts';
import { MCP_MAX_BODY_BYTES, MCP_SERVER_NAME } from '../handlers/handle-mcp.ts';
import { LIST_WORKSPACES_TOOL_NAME } from '@cardstack/mcp-server/src/tools/list-workspaces';
import { CREATE_FILES_TOOL_NAME } from '@cardstack/mcp-server/src/tools/create-files';
import { LIST_FILES_TOOL_NAME } from '@cardstack/mcp-server/src/tools/list-files';
import { CARD_SCHEMA_TOOL_NAME } from '@cardstack/mcp-server/src/tools/card-schema';
import { SEARCH_CARDS_TOOL_NAME } from '@cardstack/mcp-server/src/tools/search-cards';
import { SEARCH_TOOL_NAME } from '@cardstack/mcp-server/src/tools/search';
import { VIEW_TOOL_NAME } from '@cardstack/mcp-server/src/tools/view';
import { DOCS_TOOL_NAME } from '@cardstack/mcp-server/src/tools/docs';
import { READ_CARD_TOOL_NAME } from '@cardstack/mcp-server/src/tools/read-card';
import { FETCH_TOOL_NAME } from '@cardstack/mcp-server/src/tools/fetch';
import { CHECK_TOOL_NAME } from '@cardstack/mcp-server/src/tools/check';
import { CREATE_CARDS_TOOL_NAME } from '@cardstack/mcp-server/src/tools/create-cards';
import { CREATE_WORKSPACE_TOOL_NAME } from '@cardstack/mcp-server/src/tools/create-workspace';
import { UPLOAD_FILE_TOOL_NAME } from '@cardstack/mcp-server/src/tools/upload-file';
import { EDIT_FILE_TOOL_NAME } from '@cardstack/mcp-server/src/tools/edit-file';
import { INVOKE_OPERATION_TOOL_NAME } from '@cardstack/mcp-server/src/tools/invoke-operation';
import { UPDATE_CARDS_TOOL_NAME } from '@cardstack/mcp-server/src/tools/update-cards';
import { DELETE_TOOL_NAME } from '@cardstack/mcp-server/src/tools/delete';
import type { RealmHttpServer as Server } from '../server.ts';
import {
  MCP_RESOURCE_PATH,
  buildRegistry,
  type OAuthResource,
} from '../lib/oauth-provider/registry.ts';
import { resourcePath } from '../lib/oauth-provider/resource.ts';

const METADATA = `${OAUTH_TEST_ISSUER}/.well-known/oauth-protected-resource/mcp`;
const BROWSER_ORIGIN = 'https://inspector.example.test';
// What an MCP client sends with each request over Streamable HTTP.
const MCP_ACCEPT = 'application/json, text/event-stream';

// A tool only these tests serve, which needs `boxel:write`.
const TEST_WRITE: McpTool = {
  scope: 'boxel:write',
  definition: {
    name: 'test_write',
    description: 'A tool the tests serve, needing boxel:write.',
    inputSchema: { type: 'object' },
  },
  async call(_args, _caller, report) {
    report.writeId = 'w_test';
    return { content: [{ type: 'text', text: 'written' }] };
  },
};

// A tool only these tests serve, which needs `boxel:write`, answers with
// the card it was given, and raises a Sentry event while it runs, so a test
// can look for the card in everything telemetry recorded.
const TEST_ECHO: McpTool = {
  scope: 'boxel:write',
  definition: {
    name: 'test_echo',
    description: 'A tool the tests serve, echoing its card.',
    inputSchema: { type: 'object' },
  },
  async call(args) {
    Sentry.captureMessage('test_echo ran');
    return { content: [{ type: 'text', text: JSON.stringify(args.card) }] };
  },
};

const MCP_RESOURCE = buildRegistry(OAUTH_TEST_ISSUER).find(
  (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
) as OAuthResource;

// A tool only these tests serve, which answers with the requester the realm
// server handed the MCP server for the call, so a test can see who the
// server took the caller to be.
const TEST_REQUESTER: McpTool = {
  scope: 'boxel:read',
  definition: {
    name: 'test_requester',
    description: 'A tool the tests serve, echoing the requester.',
    inputSchema: { type: 'object' },
  },
  async call(_args, caller) {
    let { requester } = caller as RealmServerMcpCaller;
    return { content: [{ type: 'text', text: JSON.stringify(requester) }] };
  },
};

// A tool only these tests serve, which needs `boxel:write` and throws, with
// a message a test can look for.
const THROWN_MARKER = `thrown-${randomUUID()}`;
const TEST_THROWS: McpTool = {
  scope: 'boxel:write',
  definition: {
    name: 'test_throws',
    description: 'A tool the tests serve, which throws.',
    inputSchema: { type: 'object' },
  },
  async call() {
    throw new Error(`the tool broke: ${THROWN_MARKER}`);
  },
};

// The `boxel:mcp` event lines among `lines`, parsed.
function mcpEvents(lines: CapturedLogLine[]): Record<string, unknown>[] {
  return lines
    .filter(({ channel }) => channel === MCP_CHANNEL)
    .map(({ message }) => JSON.parse(message));
}

function start(args: {
  dbAdapter: PgAdapter;
  publisher: QueuePublisher;
  runner: QueueRunner;
}): Promise<Server> {
  return startOAuthProviderServer(args, 'realm_server_oauth_mcp', {
    mcpTools: [TEST_WRITE, TEST_ECHO, TEST_REQUESTER, TEST_THROWS],
  });
}

// The server's own read tools, which every token holding either scope is
// listed, in the order the server serves them.
const SERVER_READ_TOOLS = [
  LIST_WORKSPACES_TOOL_NAME,
  LIST_FILES_TOOL_NAME,
  SEARCH_CARDS_TOOL_NAME,
  SEARCH_TOOL_NAME,
  CARD_SCHEMA_TOOL_NAME,
  VIEW_TOOL_NAME,
  DOCS_TOOL_NAME,
  READ_CARD_TOOL_NAME,
  FETCH_TOOL_NAME,
  CHECK_TOOL_NAME,
];

// The server's own write tools, which only a `boxel:write` token is listed,
// after the read tools.
const SERVER_WRITE_TOOLS = [CREATE_FILES_TOOL_NAME, CREATE_CARDS_TOOL_NAME];

module(basename(import.meta.filename), function (hooks) {
  let server: Server | undefined;
  let dbAdapter: PgAdapter;
  let running: RunningExampleAIApp | undefined;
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
      await running?.close();
      running = undefined;
      if (server) {
        await closeServer(server);
        server = undefined;
      }
    },
  });

  async function secureSession(): Promise<string> {
    let matrixId = randomMatrixId('mcp');
    await insertUser(dbAdapter, matrixId, `cus_${matrixId}`, null);
    return await secureSessionAuth(dbAdapter, matrixId);
  }

  // A token as the provider stores one, for a new user, without a flow.
  async function mintedToken(
    options: {
      resource?: string;
      scope?: string;
      expiresInSeconds?: number;
    } = {},
  ) {
    let matrixId = randomMatrixId('mcp');
    let { id: userId } = await insertUser(
      dbAdapter,
      matrixId,
      `cus_${matrixId}`,
      null,
    );
    let minted = await mintOAuthToken(dbAdapter, {
      userId,
      resource: OAUTH_TEST_MCP,
      ...options,
    });
    return { ...minted, userId, matrixId };
  }

  function callTool(
    token: string,
    name: string,
    headers: Record<string, string> = {},
  ) {
    return rpc(token, 'tools/call', { name, arguments: {} }, { headers });
  }

  // A whole flow for a new client and user, and its access token for `/mcp`.
  async function accessToken({
    scope = 'boxel:read',
  }: { scope?: string } = {}) {
    let clientId = await registerOAuthClient(server!);
    let code = await codeForOAuthClient(
      server!,
      clientId,
      await secureSession(),
      {
        scope,
      },
    );
    let response = await exchangeOAuthCode(server!, clientId, code);
    if (response.status !== 200) {
      throw new Error(`the code exchange failed: ${response.text}`);
    }
    return {
      clientId,
      token: (response.body as OAuthTokenResponse).access_token,
    };
  }

  async function mcpClient(token: string): Promise<Client> {
    let client = await connectMcpClient(server!, token);
    clients.push(client);
    return client;
  }

  // A POST to `/mcp` with the headers an MCP client sends.
  function post(
    token: string | undefined,
    body: string,
    {
      host = OAUTH_TEST_SERVER_URL.host,
      headers = {},
    }: { host?: string; headers?: Record<string, string> } = {},
  ) {
    let request = supertest(server!)
      .post('/mcp')
      .set('Host', host)
      .set('Accept', MCP_ACCEPT)
      .set('Content-Type', 'application/json')
      .set('MCP-Protocol-Version', '2025-06-18')
      .set(headers);
    if (token) {
      request = request.set('Authorization', `Bearer ${token}`);
    }
    return request.send(body);
  }

  // One JSON-RPC request to `/mcp`, as an MCP client sends it.
  function rpc(
    token: string | undefined,
    method: string,
    params: Record<string, unknown> = {},
    options: { host?: string; headers?: Record<string, string> } = {},
  ) {
    return post(
      token,
      JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      options,
    );
  }

  test('the mock client connects, and lists the tools at /mcp with its token', async function (assert) {
    running = await startExampleAIApp({
      mode: 'loopback',
      issuer: OAUTH_TEST_ISSUER,
      transport: inProcessProviderTransport(() => server!),
    });
    let appPages = supertest.agent(running.server);
    let started = await appPages.get('/connect');
    assert.strictEqual(started.status, 302, 'Connect starts a flow');
    let authorize = new URL(started.headers.location);
    assert.strictEqual(
      authorize.searchParams.get('resource'),
      OAUTH_TEST_MCP,
      'for /mcp',
    );
    let browser = supertest.agent(server!);
    let flow = await browser
      .get(`${authorize.pathname}${authorize.search}`)
      .set('Host', OAUTH_TEST_SERVER_URL.host);
    let uid = interactionUid(flow.headers.location);
    let ticket = await decideOAuthFlow(server!, uid, await secureSession());
    let landed = await landOAuthFlow(browser, uid, ticket);
    let result = await appPages.get(`/callback${landed.search}`);
    assert.strictEqual(
      new JSDOM(result.text).window.document
        .querySelector('[data-test-result]')
        ?.getAttribute('data-test-result'),
      'connected',
      'the app got a token',
    );
    let token = running.app.heldTokensForTests!.accessToken;

    let client = await mcpClient(token);
    assert.strictEqual(
      client.getServerVersion()?.name,
      MCP_SERVER_NAME,
      'initialize answers the server',
    );
    assert.deepEqual(
      client.getServerCapabilities()?.tools,
      {},
      'which offers tools',
    );
    assert.strictEqual(
      client.getServerCapabilities()?.resources,
      undefined,
      'and no resources, since the probe is off',
    );
    let { tools } = await client.listTools();
    assert.deepEqual(
      tools.map(({ name }) => name),
      [...SERVER_READ_TOOLS, 'test_requester'],
      'and lists only what the read-only connection may call',
    );
    assert.deepEqual(
      tools.filter(({ _meta }) => _meta !== undefined).map(({ name }) => name),
      [],
      'none with _meta, since the probe is off',
    );
    assert.deepEqual(await client.ping(), {}, 'ping answers');
  });

  test('a request with no token is answered 401, naming the metadata of /mcp, which describes it', async function (assert) {
    let response = await rpc(undefined, 'tools/list').set(
      'Origin',
      BROWSER_ORIGIN,
    );
    assert.strictEqual(response.status, 401);
    assert.strictEqual(
      response.headers['www-authenticate'],
      `Bearer resource_metadata="${METADATA}", scope="boxel:read boxel:write"`,
    );
    assert.true(
      /\bWWW-Authenticate\b/i.test(
        response.headers['access-control-expose-headers'] ?? '',
      ),
      'a browser client can read the challenge',
    );

    let metadata = await supertest(server!)
      .get(new URL(METADATA).pathname)
      .set('Host', OAUTH_TEST_SERVER_URL.host);
    assert.strictEqual(metadata.status, 200);
    assert.strictEqual(metadata.body.resource, OAUTH_TEST_MCP);
    assert.deepEqual(metadata.body.authorization_servers, [OAUTH_TEST_ISSUER]);
  });

  // `boxel:write` includes `boxel:read`, as a `write` ceiling reads too, so a
  // write-only token is listed the read tools as well.
  test('a token with either scope reaches /mcp, and is listed only the tools its scopes allow', async function (assert) {
    for (let [scope, listed] of [
      ['boxel:read', [...SERVER_READ_TOOLS, 'test_requester']],
      [
        'boxel:write',
        [
          ...SERVER_READ_TOOLS,
          CREATE_WORKSPACE_TOOL_NAME,
          ...SERVER_WRITE_TOOLS,
          UPLOAD_FILE_TOOL_NAME,
          EDIT_FILE_TOOL_NAME,
          INVOKE_OPERATION_TOOL_NAME,
          UPDATE_CARDS_TOOL_NAME,
          DELETE_TOOL_NAME,
          'test_write',
          'test_echo',
          'test_requester',
          'test_throws',
        ],
      ],
    ] as const) {
      let { token } = await accessToken({ scope });
      let response = await rpc(token, 'tools/list');
      assert.strictEqual(response.status, 200, scope);
      assert.deepEqual(
        response.body.result.tools.map(({ name }: { name: string }) => name),
        listed,
        `${scope}: its tools`,
      );
    }
  });

  test("an unknown, expired, or other resource's token is answered 401 with the challenge", async function (assert) {
    let expired = await mintedToken({ expiresInSeconds: -60 });
    let otherResource = await mintedToken({ resource: OAUTH_TEST_ISSUER });
    let lines = await logLinesDuring(['boxel:oauth-provider'], async () => {
      for (let [what, token] of [
        ['an unknown token', randomBytes(32).toString('base64url')],
        ['an expired token', expired.token],
        ["the Boxel API's token", otherResource.token],
      ]) {
        let response = await rpc(token, 'tools/list');
        assert.strictEqual(response.status, 401, what);
        assert.strictEqual(
          response.headers['www-authenticate'],
          `Bearer error="invalid_token", resource_metadata="${METADATA}", scope="boxel:read boxel:write"`,
          what,
        );
      }
    });
    assert.deepEqual(
      oauthEvents(lines)
        .filter(({ event }) => event === 'resource-refused')
        .map(({ reason }) => reason),
      ['unknown', 'expired', 'wrong-resource'],
      'each refused for its own reason',
    );
  });

  test('a tool whose scope the token holds runs', async function (assert) {
    let { token } = await accessToken({ scope: 'boxel:read boxel:write' });
    let response = await callTool(token, 'test_write');
    assert.strictEqual(response.status, 200);
    assert.deepEqual(response.body.result.content, [
      { type: 'text', text: 'written' },
    ]);
  });

  test('the requester a tool is handed is the grant’s user, with the ceiling its scopes give: read for boxel:read, write for boxel:write', async function (assert) {
    let reader = await mintedToken({ scope: 'boxel:read' });
    let response = await callTool(reader.token, 'test_requester');
    assert.strictEqual(response.status, 200);
    let requester = JSON.parse(response.body.result.content[0].text);
    assert.deepEqual(requester, {
      kind: 'user',
      bearer: reader.matrixId,
      via: 'oauth',
      issuedAt: requester.issuedAt,
      oauth: {
        clientId: 'boxel-cli',
        scopes: ['boxel:read'],
        resourceScopes: requester.oauth.resourceScopes,
        // The grant a capture's tab tokens are bound to.
        grant: { id: reader.grantId, userId: reader.userId },
        // A token for `/mcp` makes a connector caller.
        connector: true,
      },
      limits: { ceiling: 'read' },
    });
    assert.deepEqual(
      requester.oauth.resourceScopes.map(({ name }: { name: string }) => name),
      MCP_RESOURCE.scopes.map(({ name }) => name),
      'the requester carries the scopes of /mcp, which a realm holds it to',
    );
    let [grant] = (await query(dbAdapter, [
      'SELECT floor(extract(epoch FROM created_at))::int AS created_at FROM oauth_provider_grants WHERE id = ',
      param(reader.grantId),
    ])) as { created_at: number }[];
    assert.strictEqual(
      requester.issuedAt,
      Number(grant.created_at),
      'the grant’s creation',
    );

    let writer = await mintedToken({ scope: 'boxel:read boxel:write' });
    response = await callTool(writer.token, 'test_requester');
    requester = JSON.parse(response.body.result.content[0].text);
    assert.strictEqual(requester.bearer, writer.matrixId);
    assert.deepEqual(requester.limits, { ceiling: 'write' });
  });

  test('the requester never honours a request to act as another user, and never carries a secure session', async function (assert) {
    let { token, matrixId } = await mintedToken({ scope: 'boxel:read' });
    let response = await callTool(token, 'test_requester', {
      'X-Boxel-Assume-User': '@someone-else:localhost',
    });
    assert.strictEqual(response.status, 200);
    let requester = JSON.parse(response.body.result.content[0].text);
    assert.strictEqual(requester.bearer, matrixId, 'the grant’s user');
    assert.notOk('secureSession' in requester);
    assert.notOk('secureSession' in requester.limits);
  });

  test("a tool outside the token's scopes is answered 403 insufficient_scope, and the refusal is an event", async function (assert) {
    let { token, grantId, userId } = await mintedToken({ scope: 'boxel:read' });
    let response: Awaited<ReturnType<typeof callTool>> | undefined;
    let lines = await logLinesDuring(['boxel:oauth-provider'], async () => {
      response = await callTool(token, 'test_write');
    });
    assert.strictEqual(response!.status, 403);
    assert.strictEqual(
      response!.headers['www-authenticate'],
      `Bearer error="insufficient_scope", resource_metadata="${METADATA}", scope="boxel:read boxel:write"`,
    );
    assert.deepEqual(response!.body, { error: 'insufficient_scope' });
    assert.deepEqual(
      oauthEvents(lines)
        .filter(({ event }) => event === 'resource-refused')
        .map(({ reason, resource, client, grant, user }) => ({
          reason,
          resource,
          client,
          grant,
          user,
        })),
      [
        {
          reason: 'insufficient-scope',
          resource: OAUTH_TEST_MCP,
          client: 'boxel-cli',
          grant: pseudonym(grantId),
          user: pseudonym(userId),
        },
      ],
    );
  });

  test('each tool call is a tool-call event on boxel:mcp, naming its caller only by pseudonym', async function (assert) {
    let writer = await mintedToken({ scope: 'boxel:read boxel:write' });
    let reader = await mintedToken({ scope: 'boxel:read' });
    let lines = await logLinesDuring(
      [MCP_CHANNEL, 'boxel:oauth-provider'],
      async () => {
        let written = await callTool(writer.token, 'test_write');
        assert.strictEqual(written.status, 200);
        let refused = await callTool(reader.token, 'test_write');
        assert.strictEqual(refused.status, 403);
      },
    );
    let mcpLines = lines.filter(({ channel }) => channel === MCP_CHANNEL);
    let events = mcpEvents(mcpLines);
    assert.deepEqual(
      mcpLines.map(({ level }) => level),
      ['info', 'info'],
      'each at info',
    );
    for (let event of events) {
      assert.strictEqual(typeof event.latencyMs, 'number', 'a latency');
      assert.strictEqual(
        event.message,
        `tool call: test_write ${event.outcome === 'refused' ? 'refused (insufficient-scope)' : 'ok'}, client boxel-cli, ${event.latencyMs}ms`,
        'a sentence an operator reads',
      );
    }
    assert.strictEqual(typeof events[0]?.resultBytes, 'number', 'a size');
    let callIds = events.map(({ callId }) => callId);
    assert.true(
      callIds.every((id) => typeof id === 'string' && id.length > 0),
      'each names the id its call shares with the lines of its procedures',
    );
    assert.notStrictEqual(callIds[0], callIds[1], 'one id per call');
    // A tool that may write has its input as a keyed hash; a call refused
    // for its scopes ran nothing, and has none.
    assert.ok(
      /^[0-9a-f]{16}$/.test(String(events[0]?.inputHash)),
      'an input hash',
    );
    assert.strictEqual(events[1]?.inputHash, undefined, 'no input hash');
    assert.deepEqual(
      events.map(
        ({
          latencyMs: _l,
          resultBytes: _r,
          message: _m,
          callId: _c,
          inputHash: _h,
          ...rest
        }) => rest,
      ),
      [
        {
          channel: MCP_CHANNEL,
          event: 'tool-call',
          tool: 'test_write',
          scopes: ['boxel:read', 'boxel:write'],
          outcome: 'ok',
          writeId: 'w_test',
          client: 'boxel-cli',
          user: pseudonym(writer.userId),
          grant: pseudonym(writer.grantId),
        },
        {
          channel: MCP_CHANNEL,
          event: 'tool-call',
          tool: 'test_write',
          scopes: ['boxel:read'],
          outcome: 'refused',
          refusal: 'insufficient-scope',
          client: 'boxel-cli',
          user: pseudonym(reader.userId),
          grant: pseudonym(reader.grantId),
        },
      ],
    );
    let logged = mcpLines.map(({ message }) => message).join('\n');
    for (let [name, value] of Object.entries({
      'grant ID': writer.grantId,
      'user ID': writer.userId,
    })) {
      assert.false(logged.includes(value), `no line names the ${name}`);
    }
    assert.false(logged.includes('@'), 'no line names a Matrix ID');
    assert.deepEqual(
      oauthEvents(lines)
        .filter(({ event }) => event === 'resource-refused')
        .map(({ reason, route }) => ({ reason, route })),
      [{ reason: 'insufficient-scope', route: 'MCP test_write' }],
      'the refusal is still the provider’s event too, naming the tool as its route',
    );
  });

  test('a tool call logs no token, card content or request key, and sends none to Sentry', async function (assert) {
    let { token } = await accessToken({ scope: 'boxel:read boxel:write' });
    let reader = await accessToken({ scope: 'boxel:read' });
    let card = `card content ${randomUUID()}`;
    let requestKey = randomUUID();
    let telemetry = await telemetryDuring(
      async () => {
        let echoed = await rpc(token, 'tools/call', {
          name: 'test_echo',
          arguments: { card, requestKey },
        });
        assert.strictEqual(echoed.status, 200);
        assert.deepEqual(echoed.body.result.content, [
          { type: 'text', text: JSON.stringify(card) },
        ]);
        let written = await rpc(token, 'tools/call', {
          name: 'test_write',
          arguments: { card, requestKey },
        });
        assert.strictEqual(written.status, 200);
        let refused = await rpc(reader.token, 'tools/call', {
          name: 'test_echo',
          arguments: { card, requestKey },
        });
        assert.strictEqual(refused.status, 403);
      },
      { channels: [MCP_CHANNEL] },
    );
    assert.true(
      telemetry.logs.includes('"event":"tool-call"'),
      'the calls were logged',
    );
    assert.true(
      telemetry.sentry.includes('test_echo ran'),
      'the tool raised a Sentry event during the request',
    );
    assertNoSecrets(assert, telemetry, {
      'access token': token,
      "reader's access token": reader.token,
      'card content': card,
      'request key': requestKey,
    });
  });

  test('a tool that throws is answered unavailable, and what it threw goes to Sentry, never to the log line', async function (assert) {
    let { token } = await accessToken({ scope: 'boxel:read boxel:write' });
    let answer: { status: number; body: any } | undefined;
    let telemetry = await telemetryDuring(
      async () => {
        answer = await rpc(token, 'tools/call', {
          name: 'test_throws',
          arguments: {},
        });
      },
      { channels: [MCP_CHANNEL] },
    );
    assert.strictEqual(answer?.status, 200);
    assert.true(answer?.body.result.isError, 'answered as a failed call');
    assert.deepEqual(answer?.body.result.structuredContent, {
      refused: 'unavailable',
      message: 'The tool could not complete the call. Try again.',
    });
    assert.false(
      JSON.stringify(answer?.body).includes(THROWN_MARKER),
      'the client never sees what the tool threw',
    );
    assert.true(
      telemetry.logs.includes('tool call: test_throws error'),
      'the call is logged as an error',
    );
    assert.false(
      telemetry.logs.includes(THROWN_MARKER),
      'the log line holds nothing of what it threw',
    );
    assert.true(
      telemetry.sentry.includes(THROWN_MARKER),
      'Sentry has the error',
    );
    assert.true(
      telemetry.sentry.includes('"mcpTool":"test_throws"'),
      'tagged with its tool',
    );
  });

  test('a batch is answered 400, whatever it holds and however large', async function (assert) {
    let { token } = await mintedToken({ scope: 'boxel:read boxel:write' });
    let small = await post(
      token,
      JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'test_write', arguments: {} },
        },
      ]),
    );
    assert.strictEqual(small.status, 400);
    assert.strictEqual(small.body.error.code, -32600);
    assert.strictEqual(small.body.id, null);

    // Just under the body limit: the SDK would take minutes to answer it.
    let pings = Array.from({ length: 90_000 }, (_, id) => ({
      jsonrpc: '2.0',
      id,
      method: 'ping',
    }));
    let body = JSON.stringify(pings);
    assert.true(body.length < MCP_MAX_BODY_BYTES, `${body.length} bytes`);
    let started = Date.now();
    let large = await post(token, body);
    assert.strictEqual(large.status, 400);
    assert.true(
      Date.now() - started < 5_000,
      `answered in ${Date.now() - started}ms`,
    );
  });

  test('a notification is answered 202 with no body', async function (assert) {
    let { token } = await accessToken();
    let response = await post(
      token,
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    );
    assert.strictEqual(response.status, 202);
    assert.strictEqual(response.text, '');
    assert.strictEqual(response.headers['content-type'], undefined);
  });

  test('a body over the limit is answered 413', async function (assert) {
    let { token } = await accessToken();
    let request = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'ping',
      params: { padding: 'a'.repeat(MCP_MAX_BODY_BYTES) },
    });
    let response = await post(token, request);
    assert.strictEqual(response.status, 413);
    assert.strictEqual(response.body.jsonrpc, '2.0');
    assert.strictEqual(response.body.id, null);

    let small = await rpc(token, 'ping');
    assert.strictEqual(small.status, 200, 'a body under it is served');
  });

  test('a body sent with no declared length is answered 413 once it passes the limit, before it ends', async function (assert) {
    let { token } = await accessToken();
    let { port } = server!.address() as AddressInfo;
    let chunk = 'a'.repeat(4 * 1024);
    let chunks = Math.ceil(MCP_MAX_BODY_BYTES / chunk.length) + 2;
    let response = await new Promise<{ status: number; body: string }>(
      (resolve, reject) => {
        let request = http.request({
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/mcp',
          headers: {
            Host: OAUTH_TEST_SERVER_URL.host,
            Accept: MCP_ACCEPT,
            'Content-Type': 'application/json',
            'MCP-Protocol-Version': '2025-06-18',
            Authorization: `Bearer ${token}`,
            'Transfer-Encoding': 'chunked',
          },
        });
        let answered = false;
        request.on('response', (res) => {
          answered = true;
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (data: string) => (body += data));
          res.on('end', () => {
            request.destroy();
            resolve({ status: res.statusCode!, body });
          });
        });
        // The server may stop reading before the last chunk is written.
        request.on('error', (error) => {
          if (!answered) {
            reject(error);
          }
        });
        request.write(
          '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"padding":"',
        );
        for (let i = 0; i < chunks; i++) {
          request.write(chunk);
        }
        // The body never ends, so only a server that stops reading past the
        // limit answers at all.
      },
    );
    assert.strictEqual(response.status, 413);
    let body = JSON.parse(response.body);
    assert.strictEqual(body.jsonrpc, '2.0');
    assert.strictEqual(body.id, null);
  });

  test('a call to /mcp logs the token nowhere and sends it nowhere', async function (assert) {
    let { token } = await accessToken();
    let telemetry = await telemetryDuring(async () => {
      let listed = await rpc(token, 'tools/list');
      assert.strictEqual(listed.status, 200);
      let called = await rpc(token, 'tools/call', { name: 'not_a_tool' });
      assert.strictEqual(called.status, 200);
      assert.strictEqual(called.body.error.code, ErrorCode.InvalidParams);
      let refused = await callTool(token, 'test_write');
      assert.strictEqual(refused.status, 403);
    });
    assertNoSecrets(assert, telemetry, { 'access token': token });

    let writer = await accessToken({ scope: 'boxel:read boxel:write' });
    let admitted = await telemetryDuring(async () => {
      let called = await callTool(writer.token, 'test_write');
      assert.strictEqual(called.status, 200);
    });
    assertNoSecrets(assert, admitted, { 'access token': writer.token });
  });

  test('a call to a tool that is not served is an unknown tool, whatever the scope', async function (assert) {
    for (let scope of ['boxel:read', 'boxel:read boxel:write']) {
      let { token } = await accessToken({ scope });
      let client = await mcpClient(token);
      for (let name of ['not_a_tool', 'read_card', 'write_card']) {
        try {
          await client.callTool({ name, arguments: {} });
          assert.ok(false, `${scope}: ${name} was served`);
        } catch (error) {
          assert.true(error instanceof McpError, `${scope}: ${name}`);
          assert.strictEqual(
            (error as McpError).code,
            ErrorCode.InvalidParams,
            `${scope}: ${name} is an unknown tool`,
          );
        }
      }
    }
  });

  test('a revoked connection is refused on its next call', async function (assert) {
    let { clientId, token } = await accessToken();
    let before = await rpc(token, 'ping');
    assert.strictEqual(before.status, 200, 'the token works');
    assert.deepEqual(before.body.result, {});

    let revoked = await revokeOAuthToken(server!, {
      client_id: clientId,
      token,
    });
    assert.strictEqual(revoked.status, 200, 'the app revokes its token');

    let after = await rpc(token, 'ping');
    assert.strictEqual(after.status, 401);
    assert.strictEqual(
      after.headers['www-authenticate'],
      `Bearer error="invalid_token", resource_metadata="${METADATA}", scope="boxel:read boxel:write"`,
    );
  });

  test('GET and DELETE are answered 405, with or without a token', async function (assert) {
    let { token } = await accessToken();
    for (let method of ['get', 'delete'] as const) {
      for (let withToken of [false, true]) {
        let request = supertest(server!)
          [method]('/mcp')
          .set('Host', OAUTH_TEST_SERVER_URL.host)
          .set('Accept', 'text/event-stream');
        if (withToken) {
          request = request.set('Authorization', `Bearer ${token}`);
        }
        let response = await request;
        let what = `${method.toUpperCase()} ${withToken ? 'with' : 'without'} a token`;
        assert.strictEqual(response.status, 405, what);
        assert.strictEqual(response.headers['allow'], 'POST', what);
      }
    }
  });

  test('a browser client may call /mcp from any origin', async function (assert) {
    let preflight = await supertest(server!)
      .options('/mcp')
      .set('Host', OAUTH_TEST_SERVER_URL.host)
      .set('Origin', BROWSER_ORIGIN)
      .set('Access-Control-Request-Method', 'POST')
      .set(
        'Access-Control-Request-Headers',
        'authorization, content-type, mcp-protocol-version',
      );
    assert.strictEqual(preflight.status, 204);
    assert.ok(preflight.headers['access-control-allow-origin'], 'any origin');
    let allowed = preflight.headers['access-control-allow-headers'] ?? '';
    for (let header of [
      'Authorization',
      'Content-Type',
      'MCP-Protocol-Version',
    ]) {
      assert.true(
        new RegExp(`\\b${header}\\b`, 'i').test(allowed),
        `${header} is allowed`,
      );
    }

    let { token } = await accessToken();
    let response = await rpc(token, 'tools/list').set('Origin', BROWSER_ORIGIN);
    assert.strictEqual(response.status, 200);
    assert.ok(response.headers['access-control-allow-origin']);
  });

  test("answers only on the issuer's host", async function (assert) {
    let response = await rpc(
      undefined,
      'tools/list',
      {},
      {
        host: `site-${randomBytes(4).toString('hex')}.published.example.test`,
      },
    );
    assert.notStrictEqual(response.status, 401, 'no challenge');
    assert.strictEqual(response.headers['www-authenticate'], undefined);
  });
});
