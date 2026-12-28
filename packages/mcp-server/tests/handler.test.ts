import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ErrorCode,
  LATEST_PROTOCOL_VERSION,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';

import {
  createMcpHandler,
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
} from '../src/handler.ts';
import { createHash } from 'node:crypto';

import type {
  Limits,
  McpCaller,
  McpCallReport,
  McpHandler,
  McpResource,
  McpResourceReadRecord,
  McpScopeRefusal,
  McpTool,
  McpToolCallRecord,
  Telemetry,
  ToolContext,
} from '../src/types.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import { NO_DOCS } from '../src/docs.ts';
import { realmAccessWith, type RealmRefusal } from '../src/realm-access.ts';
import { saveThenCheck } from '../src/write-core.ts';
import { LIST_WORKSPACES_TOOL_NAME } from '../src/tools/list-workspaces.ts';
import { LIST_FILES_TOOL_NAME } from '../src/tools/list-files.ts';
import { CARD_SCHEMA_TOOL_NAME } from '../src/tools/card-schema.ts';
import { CHECK_TOOL_NAME } from '../src/tools/check.ts';
import { CREATE_CARDS_TOOL_NAME } from '../src/tools/create-cards.ts';
import { EDIT_FILE_TOOL_NAME } from '../src/tools/edit-file.ts';
import { INVOKE_OPERATION_TOOL_NAME } from '../src/tools/invoke-operation.ts';
import { UPDATE_CARDS_TOOL_NAME } from '../src/tools/update-cards.ts';
import { DELETE_TOOL_NAME } from '../src/tools/delete.ts';
import { FETCH_TOOL_NAME } from '../src/tools/fetch.ts';
import { READ_CARD_TOOL_NAME } from '../src/tools/read-card.ts';
import { SEARCH_CARDS_TOOL_NAME } from '../src/tools/search-cards.ts';
import { SEARCH_TOOL_NAME } from '../src/tools/search.ts';
import { VIEW_TOOL_NAME } from '../src/tools/view.ts';
import { DOCS_TOOL_NAME } from '../src/tools/docs.ts';
import { CREATE_WORKSPACE_TOOL_NAME } from '../src/tools/create-workspace.ts';
import { CREATE_FILES_TOOL_NAME } from '../src/tools/create-files.ts';
import { UPLOAD_FILE_TOOL_NAME } from '../src/tools/upload-file.ts';

const READER: McpCaller = { scopes: ['boxel:read'] };
const WRITER: McpCaller = { scopes: ['boxel:read', 'boxel:write'] };

function testTool(name: string, scope: string): McpTool {
  return {
    scope,
    definition: {
      name,
      description: `A test tool needing ${scope || 'no scope'}.`,
      inputSchema: { type: 'object' },
    },
    async call(args) {
      return {
        content: [{ type: 'text', text: `${name} ${JSON.stringify(args)}` }],
      };
    },
  };
}

const TEST_TOOLS = [
  testTool('test_read', 'boxel:read'),
  testTool('test_write', 'boxel:write'),
  testTool('test_unscoped', ''),
];

const NO_TELEMETRY: Telemetry = { toolCall() {}, toolThrew() {} };

// The handler records a call after it answers, so its answers here come once
// the record is made.
function handlerOf(
  options: Parameters<typeof createMcpHandler>[0],
): McpHandler {
  let handler = createMcpHandler(options);
  return async (request, caller) => {
    let result = await handler(request, caller);
    await new Promise((resolve) => setImmediate(resolve));
    return result;
  };
}

function buildHandler(
  tools?: McpTool[],
  telemetry: Telemetry = NO_TELEMETRY,
  scopeIncludes?: Record<string, string[]>,
  limits: Limits = DEFAULT_LIMITS,
): McpHandler {
  return handlerOf({
    realmAccess: realmAccessWith({}),
    outcomes: {},
    limits,
    telemetry,
    docs: NO_DOCS,
    ...(tools ? { tools } : {}),
    ...(scopeIncludes ? { scopeIncludes } : {}),
  });
}

// A telemetry that keeps each record it is told of, with its caller, and
// each error a tool threw.
function recording() {
  let calls: { record: McpToolCallRecord; caller: McpCaller }[] = [];
  let thrown: { tool: string; error: unknown }[] = [];
  let telemetry: Telemetry = {
    toolCall(record, caller) {
      calls.push({ record, caller });
    },
    toolThrew(tool, error) {
      thrown.push({ tool, error });
    },
  };
  return { calls, thrown, telemetry };
}

// A record without its latency, which differs from run to run.
function withoutLatency({
  latencyMs,
  ...rest
}: McpToolCallRecord): Omit<McpToolCallRecord, 'latencyMs'> {
  assert.equal(typeof latencyMs, 'number');
  assert.ok(latencyMs >= 0, 'latency is not negative');
  return rest;
}

function sha256Prefix(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 16);
}

function bytesOf(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function post(body: unknown): Request {
  return new Request('http://localhost/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(body),
  });
}

async function answered(
  result: Response | McpScopeRefusal,
): Promise<{ status: number; body: any }> {
  assert.ok(result instanceof Response, 'answered, not refused');
  return { status: result.status, body: await result.json() };
}

async function rpc(
  handler: McpHandler,
  method: string,
  params?: Record<string, unknown>,
  caller: McpCaller = WRITER,
): Promise<{ status: number; body: any }> {
  return answered(
    await handler(post({ jsonrpc: '2.0', id: 1, method, params }), caller),
  );
}

function toolNames(body: any): string[] {
  return body.result.tools.map((tool: { name: string }) => tool.name);
}

test('initialize answers with the server and its tools capability', async () => {
  let { status, body } = await rpc(buildHandler(), 'initialize', {
    protocolVersion: LATEST_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'test-client', version: '1.0.0' },
  });
  assert.equal(status, 200);
  assert.equal(body.id, 1);
  assert.equal(body.result.protocolVersion, LATEST_PROTOCOL_VERSION);
  assert.deepEqual(body.result.serverInfo, {
    name: MCP_SERVER_NAME,
    version: MCP_SERVER_VERSION,
  });
  assert.deepEqual(body.result.capabilities, { tools: {} });
});

test('ping answers with an empty result', async () => {
  let { status, body } = await rpc(buildHandler(), 'ping');
  assert.equal(status, 200);
  assert.deepEqual(body.result, {});
});

test("tools/list lists the server's own tools", async () => {
  let { status, body } = await rpc(buildHandler(), 'tools/list');
  assert.equal(status, 200);
  assert.deepEqual(toolNames(body), [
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
    CREATE_WORKSPACE_TOOL_NAME,
    CREATE_FILES_TOOL_NAME,
    CREATE_CARDS_TOOL_NAME,
    UPLOAD_FILE_TOOL_NAME,
    EDIT_FILE_TOOL_NAME,
    INVOKE_OPERATION_TOOL_NAME,
    UPDATE_CARDS_TOOL_NAME,
    DELETE_TOOL_NAME,
  ]);
});

test('a tool is handed the realm access the handler was built with', async () => {
  let handed: unknown;
  let realmAccess = realmAccessWith({});
  let tool: McpTool = {
    ...testTool('test_context', 'boxel:read'),
    async call(_args, _caller, _report, context) {
      handed = context.realmAccess;
      return { content: [{ type: 'text', text: 'ok' }] };
    },
  };
  let handler = handlerOf({
    realmAccess,
    outcomes: {},
    limits: DEFAULT_LIMITS,
    telemetry: NO_TELEMETRY,
    docs: NO_DOCS,
    tools: [tool],
  });
  let { status } = await rpc(handler, 'tools/call', {
    name: 'test_context',
    arguments: {},
  });
  assert.equal(status, 200);
  assert.strictEqual(handed, realmAccess);
});

for (let method of ['GET', 'DELETE']) {
  test(`${method} is answered 405, since there is no stream or session`, async () => {
    let response = await buildHandler()(
      new Request('http://localhost/mcp', {
        method,
        headers: { accept: 'application/json, text/event-stream' },
      }),
      WRITER,
    );
    assert.ok(response instanceof Response);
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'POST');
    let body = (await response.json()) as { jsonrpc: string; id: unknown };
    assert.equal(body.jsonrpc, '2.0');
    assert.equal(body.id, null);
  });
}

test('a call to a tool that is not served is an unknown tool', async () => {
  let { status, body } = await rpc(buildHandler(), 'tools/call', {
    name: 'boxel_anything',
    arguments: {},
  });
  assert.equal(status, 200);
  assert.equal(body.id, 1);
  assert.equal(body.error.code, ErrorCode.InvalidParams);
  assert.match(body.error.message, /Unknown tool: boxel_anything/);
});

test('tools/list lists only the tools whose scope the caller holds', async () => {
  let handler = buildHandler(TEST_TOOLS);
  let { body: reader } = await rpc(handler, 'tools/list', undefined, READER);
  assert.deepEqual(toolNames(reader), ['test_read']);
  let { body: writer } = await rpc(handler, 'tools/list', undefined, WRITER);
  assert.deepEqual(toolNames(writer), ['test_read', 'test_write']);
});

test('a scope the handler is told includes another holds its tools too', async () => {
  let writeOnly: McpCaller = { scopes: ['boxel:write'] };
  let exact = buildHandler(TEST_TOOLS);
  let { body: alone } = await rpc(exact, 'tools/list', undefined, writeOnly);
  assert.deepEqual(toolNames(alone), ['test_write'], 'none unless told');

  let including = buildHandler(TEST_TOOLS, NO_TELEMETRY, {
    'boxel:write': ['boxel:read'],
  });
  let { body: list } = await rpc(including, 'tools/list', undefined, writeOnly);
  assert.deepEqual(toolNames(list), ['test_read', 'test_write']);
  let { body: ran } = await rpc(
    including,
    'tools/call',
    { name: 'test_read', arguments: {} },
    writeOnly,
  );
  assert.deepEqual(ran.result.content, [
    { type: 'text', text: 'test_read {}' },
  ]);
  let refused = await including(
    post({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'test_write', arguments: {} },
    }),
    READER,
  );
  assert.deepEqual(
    refused,
    { refused: 'insufficient-scope', scope: 'boxel:write', tool: 'test_write' },
    'the included scope includes nothing back',
  );
});

test('a tool that names no scope is never served', async () => {
  let handler = buildHandler(TEST_TOOLS);
  let { body: list } = await rpc(handler, 'tools/list', undefined, {
    scopes: ['boxel:read', 'boxel:write', ''],
  });
  assert.ok(!toolNames(list).includes('test_unscoped'));
  let { body } = await rpc(handler, 'tools/call', {
    name: 'test_unscoped',
    arguments: {},
  });
  assert.match(body.error.message, /Unknown tool: test_unscoped/);
});

test('a call to a tool whose scope the caller holds runs it', async () => {
  let { status, body } = await rpc(buildHandler(TEST_TOOLS), 'tools/call', {
    name: 'test_write',
    arguments: { card: 'x' },
  });
  assert.equal(status, 200);
  assert.deepEqual(body.result.content, [
    { type: 'text', text: 'test_write {"card":"x"}' },
  ]);
});

test("a call to a tool outside the caller's scopes is refused, naming its scope", async () => {
  let result = await buildHandler(TEST_TOOLS)(
    post({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'test_write', arguments: {} },
    }),
    READER,
  );
  assert.deepEqual(result, {
    refused: 'insufficient-scope',
    scope: 'boxel:write',
    tool: 'test_write',
  });
});

test('a batch is refused, and nothing in it runs', async () => {
  let ran: string[] = [];
  let tools = TEST_TOOLS.map((tool) => ({
    ...tool,
    async call(
      args: Record<string, unknown>,
      caller: McpCaller,
      report: McpCallReport,
      context: ToolContext,
    ) {
      ran.push(tool.definition.name);
      return tool.call(args, caller, report, context);
    },
  }));
  let call = (id: number, name: string) => ({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: {} },
  });
  for (let [batch, caller] of [
    [[call(1, 'test_read')], READER],
    [[call(1, 'test_read'), call(2, 'test_write')], READER],
    [[call(1, 'test_read'), call(2, 'test_write')], WRITER],
  ] as const) {
    let { status, body } = await answered(
      await buildHandler(tools)(post(batch), caller),
    );
    assert.equal(status, 400);
    assert.equal(body.error.code, -32600);
    assert.equal(body.id, null);
  }
  assert.deepEqual(ran, []);
});

test('a large batch is refused at once', async () => {
  let pings = Array.from({ length: 50_000 }, (_, i) => ({
    jsonrpc: '2.0',
    id: i,
    method: 'ping',
  }));
  let started = performance.now();
  let { status } = await answered(
    await buildHandler(TEST_TOOLS)(post(pings), READER),
  );
  assert.equal(status, 400);
  assert.ok(
    performance.now() - started < 2_000,
    `answered in ${Math.round(performance.now() - started)}ms`,
  );
});

test('a body that is not JSON is answered by the transport', async () => {
  let result = await buildHandler(TEST_TOOLS)(
    new Request('http://localhost/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: '{not json',
    }),
    READER,
  );
  let { status, body } = await answered(result);
  assert.equal(status, 400);
  assert.equal(body.error.code, -32700);
});

// A tool whose answer each test chooses.
function toolAnswering(
  name: string,
  answer: (
    args: Record<string, unknown>,
    report: McpCallReport,
  ) => Promise<CallToolResult>,
): McpTool {
  return {
    scope: 'boxel:read',
    definition: {
      name,
      description: `A test tool, ${name}.`,
      inputSchema: { type: 'object' },
    },
    call: (args, _caller, report) => answer(args, report),
  };
}

test('each tool call is recorded once, with its tool, scopes, outcome, latency and result size', async () => {
  let { calls, telemetry } = recording();
  let handler = buildHandler(TEST_TOOLS, telemetry);
  let { body } = await rpc(handler, 'tools/call', {
    name: 'test_read',
    arguments: { card: 'x' },
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(withoutLatency(calls[0]!.record), {
    tool: 'test_read',
    scopes: WRITER.scopes,
    outcome: 'ok',
    resultBytes: bytesOf(body.result),
  });
  assert.equal(calls[0]!.caller, WRITER, 'told the caller it was given');
});

test('no other request is recorded', async () => {
  let { calls, telemetry } = recording();
  let handler = buildHandler(TEST_TOOLS, telemetry);
  await rpc(handler, 'initialize', {
    protocolVersion: LATEST_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'test-client', version: '1.0.0' },
  });
  await rpc(handler, 'ping');
  await rpc(handler, 'tools/list');
  await handler(
    post({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    WRITER,
  );
  await handler(
    post([
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'test_read', arguments: {} },
      },
    ]),
    WRITER,
  );
  assert.deepEqual(calls, []);
});

test("a call refused for the caller's scopes is recorded as refused, naming the refusal", async () => {
  let { calls, telemetry } = recording();
  let result = await buildHandler(TEST_TOOLS, telemetry)(
    post({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'test_write', arguments: {} },
    }),
    READER,
  );
  assert.ok(!(result instanceof Response));
  assert.deepEqual(
    calls.map(({ record }) => withoutLatency(record)),
    [
      {
        tool: 'test_write',
        scopes: READER.scopes,
        outcome: 'refused',
        refusal: 'insufficient-scope',
      },
    ],
  );
});

test('a tool that answers with an error, or throws, is recorded as an error, with nothing of its message', async () => {
  let { calls, thrown: thrownErrors, telemetry } = recording();
  let handler = buildHandler(
    [
      toolAnswering('test_is_error', async () => ({
        isError: true,
        content: [{ type: 'text', text: 'the card says: secret plans' }],
      })),
      toolAnswering('test_throws', async () => {
        throw new Error('the card says: secret plans');
      }),
    ],
    telemetry,
  );
  let { body: isError } = await rpc(handler, 'tools/call', {
    name: 'test_is_error',
    arguments: {},
  });
  assert.equal(isError.result.isError, true);
  let { body: thrown } = await rpc(handler, 'tools/call', {
    name: 'test_throws',
    arguments: {},
  });
  assert.equal(thrown.result.isError, true, 'a throw is answered as failed');
  assert.deepEqual(thrown.result.structuredContent, {
    refused: 'unavailable',
    message: 'The tool could not complete the call. Try again.',
  });
  assert.ok(
    !JSON.stringify(thrown).includes('secret plans'),
    'the answer never holds what the tool threw',
  );
  assert.deepEqual(
    thrownErrors.map(({ tool, error }) => [tool, (error as Error).message]),
    [['test_throws', 'the card says: secret plans']],
    'the telemetry is handed what it threw',
  );
  assert.deepEqual(
    calls.map(({ record }) => withoutLatency(record)),
    [
      {
        tool: 'test_is_error',
        scopes: WRITER.scopes,
        outcome: 'error',
        resultBytes: bytesOf(isError.result),
      },
      {
        tool: 'test_throws',
        scopes: WRITER.scopes,
        outcome: 'error',
        resultBytes: bytesOf(thrown.result),
      },
    ],
  );
  assert.ok(
    !JSON.stringify(calls).includes('secret plans'),
    'no record holds the message',
  );
});

test('a call to a tool that is not served is recorded as an unknown tool, naming it only if it is shaped like a tool name', async () => {
  let { calls, telemetry } = recording();
  let handler = buildHandler(TEST_TOOLS, telemetry);
  for (let name of [
    'boxel_anything',
    'test_unscoped',
    'not a tool name: secret plans',
    'x'.repeat(65),
  ]) {
    await rpc(handler, 'tools/call', { name, arguments: {} });
  }
  await rpc(handler, 'tools/call', { arguments: {} });
  assert.deepEqual(
    calls.map(({ record }) => withoutLatency(record)),
    [
      {
        tool: 'boxel_anything',
        scopes: WRITER.scopes,
        outcome: 'unknown-tool',
      },
      { tool: 'test_unscoped', scopes: WRITER.scopes, outcome: 'unknown-tool' },
      { scopes: WRITER.scopes, outcome: 'unknown-tool' },
      { scopes: WRITER.scopes, outcome: 'unknown-tool' },
      { scopes: WRITER.scopes, outcome: 'unknown-tool' },
    ],
  );
});

test('what a tool reports of its call is recorded, and its request key only as a hash', async () => {
  let { calls, telemetry } = recording();
  let requestKey = 'b9c1f0e2-request-key';
  let handler = buildHandler(
    [
      toolAnswering('test_keyed_write', async (_args, report) => {
        report.writeId = 'w_1234';
        report.truncated = true;
        report.replay = 'replayed';
        return { content: [{ type: 'text', text: 'saved' }] };
      }),
      toolAnswering('test_refusing', async (_args, report) => {
        report.refused = 'not-found';
        return {
          isError: true,
          content: [{ type: 'text', text: '{"refused":"not-found"}' }],
        };
      }),
    ],
    telemetry,
  );
  let { body } = await rpc(handler, 'tools/call', {
    name: 'test_keyed_write',
    arguments: { requestKey, card: 'secret plans' },
  });
  await rpc(handler, 'tools/call', {
    name: 'test_refusing',
    arguments: { requestKey: 42 },
  });
  assert.deepEqual(
    calls.map(({ record }) => withoutLatency(record)),
    [
      {
        tool: 'test_keyed_write',
        scopes: WRITER.scopes,
        outcome: 'ok',
        resultBytes: bytesOf(body.result),
        writeId: 'w_1234',
        truncated: true,
        replay: 'replayed',
        requestKeyHash: sha256Prefix(requestKey),
      },
      {
        tool: 'test_refusing',
        scopes: WRITER.scopes,
        outcome: 'refused',
        refusal: 'not-found',
        resultBytes: calls[1]!.record.resultBytes,
      },
    ],
  );
  let recorded = JSON.stringify(calls);
  assert.ok(!recorded.includes(requestKey), 'the request key is not recorded');
  assert.ok(!recorded.includes('secret plans'), 'no argument is recorded');
});

test('a telemetry that throws changes no answer', async () => {
  let handler = buildHandler(
    [
      ...TEST_TOOLS,
      toolAnswering('test_throws', async () => {
        throw new Error('the tool broke');
      }),
    ],
    {
      toolCall() {
        throw new Error('telemetry is down');
      },
      toolThrew() {
        throw new Error('the error tracker is down');
      },
    },
  );
  let { status, body } = await rpc(handler, 'tools/call', {
    name: 'test_read',
    arguments: {},
  });
  assert.equal(status, 200);
  assert.deepEqual(body.result.content, [
    { type: 'text', text: 'test_read {}' },
  ]);
  let refused = await handler(
    post({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'test_write', arguments: {} },
    }),
    READER,
  );
  assert.equal((refused as McpScopeRefusal).refused, 'insufficient-scope');
  let { body: failed } = await rpc(handler, 'tools/call', {
    name: 'test_throws',
    arguments: {},
  });
  assert.equal(failed.result.isError, true, 'a throw is still answered');
});

test('a call refused for its scopes keeps its request key hash', async () => {
  let { calls, telemetry } = recording();
  await buildHandler(TEST_TOOLS, telemetry)(
    post({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'test_write', arguments: { requestKey: 'rk-123' } },
    }),
    READER,
  );
  assert.deepEqual(
    calls.map(({ record }) => withoutLatency(record)),
    [
      {
        tool: 'test_write',
        scopes: READER.scopes,
        outcome: 'refused',
        refusal: 'insufficient-scope',
        requestKeyHash: sha256Prefix('rk-123'),
      },
    ],
  );
});

test('a writeId reported before a tool throws is recorded with the error', async () => {
  let { calls, telemetry } = recording();
  let handler = buildHandler(
    [
      toolAnswering('test_write_then_throw', async (_args, report) => {
        report.writeId = 'w_1';
        throw new Error('the write timed out');
      }),
    ],
    telemetry,
  );
  let { body } = await rpc(handler, 'tools/call', {
    name: 'test_write_then_throw',
    arguments: {},
  });
  assert.deepEqual(
    calls.map(({ record }) => withoutLatency(record)),
    [
      {
        tool: 'test_write_then_throw',
        scopes: WRITER.scopes,
        outcome: 'error',
        resultBytes: bytesOf(body.result),
        writeId: 'w_1',
      },
    ],
  );
});

function toolCallBody(
  name: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: {} },
    ...extra,
  };
}

test('a call to a served tool refused before it runs is recorded as an invalid request, naming the tool', async () => {
  let { calls, telemetry } = recording();
  let ran: string[] = [];
  let handler = buildHandler(
    [
      toolAnswering('test_read', async () => {
        ran.push('test_read');
        return { content: [{ type: 'text', text: 'ok' }] };
      }),
    ],
    telemetry,
  );
  let send = (body: unknown, headers: Record<string, string> = {}) =>
    handler(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...headers,
        },
        body: JSON.stringify(body),
      }),
      WRITER,
    );
  let statuses = [
    await send(toolCallBody('test_read'), { accept: 'application/json' }),
    await send(toolCallBody('test_read'), { 'content-type': 'text/plain' }),
    await send({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'test_read', arguments: 'x' },
    }),
    await send({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name: 'test_read', arguments: {} },
    }),
    await send(toolCallBody('test_read', { jsonrpc: '1.0' })),
  ].map((result) => (result as Response).status);
  assert.deepEqual(statuses, [406, 415, 200, 202, 400]);
  assert.deepEqual(ran, [], 'the tool never ran');
  assert.deepEqual(
    calls.map(({ record }) => withoutLatency(record)),
    Array.from({ length: 5 }, () => ({
      tool: 'test_read',
      scopes: WRITER.scopes,
      outcome: 'invalid-request',
    })),
  );
});

test('a result the server rejects is recorded as an error', async () => {
  let { calls, telemetry } = recording();
  let handler = buildHandler(
    [
      toolAnswering(
        'test_bad_result',
        async () => ({ content: 'not an array' }) as unknown as CallToolResult,
      ),
    ],
    telemetry,
  );
  let { body } = await rpc(handler, 'tools/call', {
    name: 'test_bad_result',
    arguments: {},
  });
  assert.equal(typeof body.error.code, 'number', 'the client gets an error');
  assert.deepEqual(
    calls.map(({ record: { outcome } }) => outcome),
    ['error'],
  );
});

test('a result that cannot be written as JSON is recorded as an error, with no size', async () => {
  let { calls, telemetry } = recording();
  let handler = buildHandler(
    [
      toolAnswering(
        'test_unserializable',
        async () =>
          ({
            content: [],
            structuredContent: { count: 1n },
          }) as unknown as CallToolResult,
      ),
    ],
    telemetry,
  );
  let { body } = await rpc(handler, 'tools/call', {
    name: 'test_unserializable',
    arguments: {},
  });
  assert.equal(typeof body.error.code, 'number', 'the client gets an error');
  assert.deepEqual(
    calls.map(({ record: { outcome, resultBytes } }) => ({
      outcome,
      resultBytes,
    })),
    [{ outcome: 'error', resultBytes: undefined }],
  );
});

test('a reported writeId or refusal code not shaped like an id is left off the record', async () => {
  let { calls, telemetry } = recording();
  let handler = buildHandler(
    [
      toolAnswering('test_reports_content', async (_args, report) => {
        report.writeId = 'w_card says: secret plans';
        report.refused = 'card says: secret plans';
        return { isError: true, content: [{ type: 'text', text: 'no' }] };
      }),
      toolAnswering('test_reports_long', async (_args, report) => {
        report.writeId = `w_${'x'.repeat(127)}`;
        return { content: [{ type: 'text', text: 'saved' }] };
      }),
    ],
    telemetry,
  );
  await rpc(handler, 'tools/call', {
    name: 'test_reports_content',
    arguments: {},
  });
  await rpc(handler, 'tools/call', {
    name: 'test_reports_long',
    arguments: {},
  });
  assert.deepEqual(
    calls.map(({ record: { tool, outcome, refusal, writeId } }) => ({
      tool,
      outcome,
      refusal,
      writeId,
    })),
    [
      {
        tool: 'test_reports_content',
        outcome: 'refused',
        refusal: undefined,
        writeId: undefined,
      },
      {
        tool: 'test_reports_long',
        outcome: 'ok',
        refusal: undefined,
        writeId: undefined,
      },
    ],
  );
  assert.ok(!JSON.stringify(calls).includes('secret plans'));
});

test('a write report is recorded with only its counts, times, codes and flags', async () => {
  let { calls, telemetry } = recording();
  let handler = buildHandler(
    [
      toolAnswering('test_reports_write', async (_args, report) => {
        report.write = {
          files: 3,
          saved: 'saved',
          checkBudgetMs: 5000,
          indexWaitMs: 5001,
          checks: 'pending',
          budgetRanOut: true,
        };
        return { content: [{ type: 'text', text: 'saved' }] };
      }),
      toolAnswering('test_reports_bad_write', async (_args, report) => {
        report.write = {
          files: -1,
          saved: 'card says: secret plans',
          checkBudgetMs: 1.5,
          indexWaitMs: '12',
          checks: 'secret plans',
          cause: 'secret plans',
          budgetRanOut: 'yes',
        } as unknown as McpCallReport['write'];
        return { content: [{ type: 'text', text: 'saved' }] };
      }),
    ],
    telemetry,
  );
  for (let name of ['test_reports_write', 'test_reports_bad_write']) {
    await rpc(handler, 'tools/call', { name, arguments: {} });
  }
  assert.deepEqual(
    calls.map(({ record }) => record.write),
    [
      {
        files: 3,
        saved: 'saved',
        checkBudgetMs: 5000,
        indexWaitMs: 5001,
        checks: 'pending',
        budgetRanOut: true,
      },
      undefined,
    ],
  );
  assert.ok(!JSON.stringify(calls).includes('secret plans'));
});

test("a tool that may write has its input recorded only as the mounting server's hash, alike in any key order", async () => {
  let { calls, telemetry } = recording();
  let hashed: { tool: string; input: string }[] = [];
  let reader = toolAnswering('test_reads', async () => ({
    content: [{ type: 'text', text: 'read' }],
  }));
  reader.definition.annotations = { readOnlyHint: true };
  let handler = handlerOf({
    realmAccess: realmAccessWith({}),
    outcomes: {},
    limits: DEFAULT_LIMITS,
    telemetry,
    docs: NO_DOCS,
    tools: [
      toolAnswering('test_writes', async () => ({
        content: [{ type: 'text', text: 'saved' }],
      })),
      reader,
    ],
    hashInput(_caller, tool, input) {
      hashed.push({ tool, input });
      return sha256Prefix(`key:${input}`);
    },
  });
  let call = (name: string, args: Record<string, unknown>) =>
    rpc(handler, 'tools/call', { name, arguments: args });
  await call('test_writes', { path: 'a.gts', content: { b: 1, a: 'secret' } });
  await call('test_writes', { content: { a: 'secret', b: 1 }, path: 'a.gts' });
  await call('test_writes', { path: 'a.gts', content: { a: 'other', b: 1 } });
  await call('test_reads', { path: 'a.gts' });
  // A notification is refused before it reaches the tool.
  await handler(
    post({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name: 'test_writes', arguments: { path: 'a.gts' } },
    }),
    WRITER,
  );
  let canonical = '{"content":{"a":"secret","b":1},"path":"a.gts"}';
  assert.deepEqual(hashed.slice(0, 2), [
    { tool: 'test_writes', input: canonical },
    { tool: 'test_writes', input: canonical },
  ]);
  assert.equal(
    hashed.length,
    3,
    'a read-only tool, or a refused call, is not hashed',
  );
  let hashes = calls.map(({ record }) => record.inputHash);
  assert.equal(hashes[0], sha256Prefix(`key:${canonical}`));
  assert.equal(hashes[1], hashes[0], 'the same input in another key order');
  assert.notEqual(hashes[2], hashes[0], 'another input');
  assert.equal(hashes[3], undefined, 'a read-only tool');
  assert.equal(calls[4]!.record.outcome, 'invalid-request');
  assert.equal(hashes[4], undefined, 'a call that never reached the tool');
  assert.ok(!JSON.stringify(calls).includes('secret'));
});

test('a notification is accepted with 202 and no body', async () => {
  let response = await buildHandler()(
    post({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    WRITER,
  );
  assert.ok(response instanceof Response);
  assert.equal(response.status, 202);
  assert.equal(await response.text(), '');
});

test('a tool still running at the time limit is answered timed-out, in time, and recorded as refused', async () => {
  let { calls, thrown, telemetry } = recording();
  let finish: () => void = () => {};
  let stillRunning = new Promise<void>((resolve) => (finish = resolve));
  let handler = buildHandler(
    [
      toolAnswering('test_slow', async () => {
        await stillRunning;
        throw new Error('thrown after the answer');
      }),
    ],
    telemetry,
    undefined,
    { ...DEFAULT_LIMITS, callTimeoutMs: 50 },
  );
  let started = performance.now();
  let { body } = await rpc(handler, 'tools/call', {
    name: 'test_slow',
    arguments: {},
  });
  let tookMs = performance.now() - started;
  assert.ok(
    tookMs < 1000,
    `answered at the limit, not when the tool ended (${tookMs}ms)`,
  );
  assert.equal(body.result.isError, true);
  assert.equal(body.result.structuredContent.refused, 'timed-out');
  assert.match(body.result.structuredContent.message, /did not finish/);
  assert.equal(typeof body.result.structuredContent.next, 'string');
  assert.deepEqual(
    calls.map(({ record }) => withoutLatency(record)),
    [
      {
        tool: 'test_slow',
        scopes: WRITER.scopes,
        outcome: 'refused',
        refusal: 'timed-out',
        resultBytes: bytesOf(body.result),
      },
    ],
  );
  // The call was not stopped: what it throws later still reaches the
  // telemetry, and changes nothing that was answered.
  finish();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(
    thrown.map(({ tool, error }) => [tool, (error as Error).message]),
    [['test_slow', 'thrown after the answer']],
  );
  assert.equal(calls.length, 1);
});

test('a tool still running at the time limit answers with what it knows, when it says', async () => {
  let handler = buildHandler(
    [
      {
        ...toolAnswering('test_slow_write', async (_args, report) => {
          report.writeId = 'w-1';
          await new Promise(() => {});
          return { content: [] };
        }),
        timedOut: (report) => ({
          structuredContent: { saved: 'unknown', writeId: report.writeId },
          content: [{ type: 'text', text: 'saved: unknown' }],
        }),
      },
    ],
    NO_TELEMETRY,
    undefined,
    { ...DEFAULT_LIMITS, callTimeoutMs: 20 },
  );
  let { body } = await rpc(handler, 'tools/call', {
    name: 'test_slow_write',
    arguments: {},
  });
  assert.equal(body.result.isError, undefined);
  assert.deepEqual(body.result.structuredContent, {
    saved: 'unknown',
    writeId: 'w-1',
  });
});

test('a write is not sent once its call is answered at the time limit, though the clock has a millisecond left', async (t) => {
  let start!: () => void;
  let started = new Promise<void>((resolve) => (start = resolve));
  let proceed!: () => void;
  let ready = new Promise<void>((resolve) => (proceed = resolve));
  let end!: (result: CallToolResult) => void;
  let ended = new Promise<CallToolResult>((resolve) => (end = resolve));
  let saves = 0;
  let handler = buildHandler(
    [
      {
        ...testTool('test_slow_write', 'boxel:write'),
        async call(_args, caller, report, context) {
          start();
          await ready;
          let result = await saveThenCheck(context, caller, report, {
            workspace: 'https://boxel.example/u/notes/',
            kind: 'source',
            files: [{ path: 'a.md', bytes: 1 }],
            async save() {
              saves++;
              return [{ path: 'a.md' }];
            },
          });
          end(result);
          return result;
        },
      },
    ],
    NO_TELEMETRY,
    undefined,
    { ...DEFAULT_LIMITS, callTimeoutMs: 20 },
  );
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let answer = rpc(handler, 'tools/call', {
    name: 'test_slow_write',
    arguments: {},
  });
  await started;
  // The timer fires with the clock at 19 of the call's 20 ms.
  let now = t.mock.method(Date, 'now', () => 19);
  t.mock.timers.tick(20);
  let { body } = await answer;
  assert.equal(body.result.structuredContent.refused, 'timed-out');
  proceed();
  let late = await ended;
  now.mock.restore();
  assert.equal(saves, 0, 'nothing is written after the answer');
  assert.equal(late.isError, true);
});

test('a result over the size limit is refused result-too-large, and recorded as truncated', async () => {
  let { calls, telemetry } = recording();
  let handler = buildHandler(
    [
      toolAnswering('test_large', async () => ({
        structuredContent: { text: 'x'.repeat(200) },
        content: [
          { type: 'text', text: JSON.stringify({ text: 'x'.repeat(200) }) },
        ],
      })),
      toolAnswering('test_small', async () => ({
        structuredContent: { text: 'x' },
        content: [{ type: 'text', text: JSON.stringify({ text: 'x' }) }],
      })),
    ],
    telemetry,
    undefined,
    { ...DEFAULT_LIMITS, resultBytes: 100 },
  );
  let { body: large } = await rpc(handler, 'tools/call', {
    name: 'test_large',
    arguments: {},
  });
  assert.equal(large.result.isError, true);
  assert.equal(large.result.structuredContent.refused, 'result-too-large');
  assert.match(large.result.structuredContent.message, /100 bytes/);
  assert.ok(!JSON.stringify(large).includes('x'.repeat(200)));
  let { body: small } = await rpc(handler, 'tools/call', {
    name: 'test_small',
    arguments: {},
  });
  assert.deepEqual(small.result.structuredContent, { text: 'x' });
  assert.deepEqual(
    calls.map(({ record }) => withoutLatency(record)),
    [
      {
        tool: 'test_large',
        scopes: WRITER.scopes,
        outcome: 'refused',
        refusal: 'result-too-large',
        resultBytes: bytesOf(large.result),
        truncated: true,
      },
      {
        tool: 'test_small',
        scopes: WRITER.scopes,
        outcome: 'ok',
        resultBytes: bytesOf(small.result),
      },
    ],
  );
});

test('a result whose images are over the image limit is refused result-too-large, and recorded as truncated', async () => {
  let { calls, telemetry } = recording();
  let image = (characters: number) => ({
    content: [
      {
        type: 'image' as const,
        data: 'A'.repeat(characters),
        mimeType: 'image/png',
      },
      {
        type: 'text' as const,
        text: '{"url":"https://boxel.example/u/notes/a"}',
      },
    ],
  });
  let handler = buildHandler(
    [
      toolAnswering('test_large_image', async () => image(104)),
      toolAnswering('test_small_image', async () => image(100)),
    ],
    telemetry,
    undefined,
    { ...DEFAULT_LIMITS, imageBytes: 100 },
  );
  let { body: large } = await rpc(handler, 'tools/call', {
    name: 'test_large_image',
    arguments: {},
  });
  assert.equal(large.result.isError, true);
  assert.equal(large.result.structuredContent.refused, 'result-too-large');
  assert.match(large.result.structuredContent.message, /100 bytes of base64/);
  assert.match(large.result.structuredContent.next, /smaller image/);
  assert.ok(
    !JSON.stringify(large).includes('A'.repeat(104)),
    'the image is not answered',
  );
  let { body: small } = await rpc(handler, 'tools/call', {
    name: 'test_small_image',
    arguments: {},
  });
  assert.equal(small.result.isError, undefined);
  assert.equal(small.result.content[0].type, 'image');
  assert.equal(small.result.content[0].data, 'A'.repeat(100));
  assert.deepEqual(
    calls.map(({ record }) => withoutLatency(record)),
    [
      {
        tool: 'test_large_image',
        scopes: WRITER.scopes,
        outcome: 'refused',
        refusal: 'result-too-large',
        resultBytes: bytesOf(large.result),
        truncated: true,
      },
      {
        tool: 'test_small_image',
        scopes: WRITER.scopes,
        outcome: 'ok',
        resultBytes: bytesOf(small.result),
      },
    ],
  );
});

test("an image is not counted toward the size limit of a result's text", async () => {
  let handler = buildHandler(
    [
      toolAnswering('test_image', async () => ({
        content: [
          { type: 'image', data: 'A'.repeat(1000), mimeType: 'image/png' },
          { type: 'text', text: 'a picture' },
        ],
      })),
    ],
    NO_TELEMETRY,
    undefined,
    { ...DEFAULT_LIMITS, resultBytes: 100 },
  );
  let { body } = await rpc(handler, 'tools/call', {
    name: 'test_image',
    arguments: {},
  });
  assert.equal(body.result.isError, undefined);
  assert.equal(body.result.content[0].data, 'A'.repeat(1000));
});

test('a tool is handed the limits the handler was built with', async () => {
  let handed: Limits | undefined;
  let limits = { ...DEFAULT_LIMITS, resultBytes: 1234 };
  let handler = buildHandler(
    [
      {
        ...testTool('test_limits', 'boxel:read'),
        async call(_args, _caller, _report, context) {
          handed = context.limits;
          return { content: [] };
        },
      },
    ],
    NO_TELEMETRY,
    undefined,
    limits,
  );
  await rpc(handler, 'tools/call', { name: 'test_limits', arguments: {} });
  assert.strictEqual(handed, limits);
});

// A handler whose connection's `call` bucket is `takeCall`, serving one tool
// that counts its runs.
function rateLimited(
  takeCall: (caller: McpCaller) => Promise<RealmRefusal | undefined>,
  telemetry: Telemetry = NO_TELEMETRY,
) {
  let runs = 0;
  let handler = handlerOf({
    realmAccess: realmAccessWith({}),
    outcomes: {},
    limits: DEFAULT_LIMITS,
    telemetry,
    docs: NO_DOCS,
    tools: [
      {
        ...testTool('test_read', 'boxel:read'),
        async call() {
          runs++;
          return { content: [{ type: 'text', text: 'ran' }] };
        },
      },
      testTool('test_write', 'boxel:write'),
    ],
    takeCall,
  });
  return { handler, runs: () => runs };
}

test('each tool call takes one token from its connection before its tool runs, and no other request takes one', async () => {
  let taken: McpCaller[] = [];
  let { handler, runs } = rateLimited(async (caller) => {
    assert.equal(runs(), 0, 'the token is taken before the tool runs');
    taken.push(caller);
    return undefined;
  });
  await rpc(handler, 'initialize', {
    protocolVersion: LATEST_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'test-client', version: '1.0.0' },
  });
  await rpc(handler, 'ping');
  await rpc(handler, 'tools/list');
  assert.equal(taken.length, 0, 'no token for a request that calls no tool');
  // A call outside the caller's scopes is refused before it reaches a tool.
  await handler(
    post({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'test_write', arguments: {} },
    }),
    READER,
  );
  assert.equal(taken.length, 0, 'no token for a call refused for its scopes');
  let { body } = await rpc(
    handler,
    'tools/call',
    { name: 'test_read', arguments: {} },
    READER,
  );
  assert.deepEqual(body.result.content, [{ type: 'text', text: 'ran' }]);
  assert.deepEqual(taken, [READER], 'one token, for the caller');
  assert.equal(runs(), 1);
});

test('a call its connection is over the rate for is answered with the refusal, its tool never runs, and it is recorded as refused', async () => {
  let { calls, telemetry } = recording();
  let refusal: RealmRefusal = {
    refused: 'rate-limited',
    message:
      'This connection has made more calls than its limit allows for now.',
    retryAfterSeconds: 7,
    next: 'Wait 7 seconds, then call this tool again.',
  };
  let { handler, runs } = rateLimited(async () => refusal, telemetry);
  let { status, body } = await rpc(handler, 'tools/call', {
    name: 'test_read',
    arguments: {},
  });
  assert.equal(status, 200);
  assert.equal(body.result.isError, true);
  assert.deepEqual(body.result.structuredContent, refusal);
  assert.equal(runs(), 0, 'the tool never ran');
  assert.deepEqual(
    calls.map(({ record }) => withoutLatency(record)),
    [
      {
        tool: 'test_read',
        scopes: WRITER.scopes,
        outcome: 'refused',
        refusal: 'rate-limited',
        resultBytes: bytesOf(body.result),
      },
    ],
  );
});

// A resource needing `scope`, whose read answers `text` with `_meta`, or
// throws when `text` is an Error.
function testResource(
  uri: string,
  scope: string,
  text: string | Error = `the text of ${uri}`,
): McpResource {
  return {
    scope,
    definition: { uri, name: uri, mimeType: 'text/html;profile=mcp-app' },
    async read() {
      if (text instanceof Error) {
        throw text;
      }
      return { text, _meta: { ui: { csp: { connectDomains: [uri] } } } };
    },
  };
}

function resourceHandler(
  resources: McpResource[],
  telemetry: Telemetry = NO_TELEMETRY,
): McpHandler {
  return handlerOf({
    realmAccess: realmAccessWith({}),
    outcomes: {},
    limits: DEFAULT_LIMITS,
    telemetry,
    docs: NO_DOCS,
    tools: TEST_TOOLS,
    resources,
  });
}

const TEST_RESOURCES = [
  testResource('ui://test/read', 'boxel:read'),
  testResource('ui://test/write', 'boxel:write'),
  testResource('ui://test/unscoped', ''),
];

test('a handler built without resources answers resources/list as a method it does not have', async () => {
  let { body } = await rpc(buildHandler(TEST_TOOLS), 'resources/list');
  assert.equal(body.error?.code, ErrorCode.MethodNotFound);
});

test('a handler built with resources declares the resources capability, and lists those whose scope the caller holds', async () => {
  let handler = resourceHandler(TEST_RESOURCES);
  let { body: init } = await rpc(handler, 'initialize', {
    protocolVersion: LATEST_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'test-client', version: '1.0.0' },
  });
  assert.deepEqual(init.result.capabilities, { tools: {}, resources: {} });
  let { body: read } = await rpc(handler, 'resources/list', {}, READER);
  assert.deepEqual(
    read.result.resources.map((resource: { uri: string }) => resource.uri),
    ['ui://test/read'],
  );
  let { body: write } = await rpc(handler, 'resources/list', {}, WRITER);
  assert.deepEqual(
    write.result.resources.map((resource: { uri: string }) => resource.uri),
    ['ui://test/read', 'ui://test/write'],
  );
});

test('resources/read answers with the text, MIME type and _meta of a resource the caller holds, and records the read', async () => {
  let { telemetry, reads } = recordingReads();
  let handler = resourceHandler(TEST_RESOURCES, telemetry);
  let { body } = await rpc(
    handler,
    'resources/read',
    { uri: 'ui://test/read' },
    READER,
  );
  assert.deepEqual(body.result.contents, [
    {
      uri: 'ui://test/read',
      mimeType: 'text/html;profile=mcp-app',
      text: 'the text of ui://test/read',
      _meta: { ui: { csp: { connectDomains: ['ui://test/read'] } } },
    },
  ]);
  assert.equal(reads.length, 1);
  let { latencyMs, ...record } = reads[0]!;
  assert.ok(latencyMs >= 0);
  assert.deepEqual(record, {
    uri: 'ui://test/read',
    outcome: 'ok',
    scopes: ['boxel:read'],
  });
});

test("a read of a resource outside the caller's scopes, unknown, or naming no scope is answered not found and recorded so, naming only a URI the handler serves", async () => {
  let { telemetry, reads } = recordingReads();
  let handler = resourceHandler(TEST_RESOURCES, telemetry);
  for (let uri of [
    'ui://test/write',
    'ui://test/nothing',
    'ui://test/unscoped',
  ]) {
    let { body } = await rpc(handler, 'resources/read', { uri }, READER);
    assert.equal(body.error?.code, -32002, uri);
    assert.equal(body.result, undefined, uri);
  }
  assert.deepEqual(
    reads.map(({ uri, outcome }) => ({ uri, outcome })),
    [
      { uri: 'ui://test/write', outcome: 'unknown-resource' },
      { uri: undefined, outcome: 'unknown-resource' },
      { uri: undefined, outcome: 'unknown-resource' },
    ],
  );
});

test('a read that throws is answered as an internal error, with nothing it threw, which goes to toolThrew under its URI', async () => {
  let { telemetry, reads, thrown } = recordingReads();
  let handler = resourceHandler(
    [testResource('ui://test/broken', 'boxel:read', new Error('secret'))],
    telemetry,
  );
  let { body } = await rpc(
    handler,
    'resources/read',
    { uri: 'ui://test/broken' },
    READER,
  );
  assert.equal(body.error?.code, ErrorCode.InternalError);
  assert.doesNotMatch(JSON.stringify(body), /secret/);
  assert.deepEqual(
    thrown.map(({ tool, error }) => [tool, (error as Error).message]),
    [['ui://test/broken', 'secret']],
  );
  assert.deepEqual(
    reads.map(({ uri, outcome }) => ({ uri, outcome })),
    [{ uri: 'ui://test/broken', outcome: 'error' }],
  );
});

test('no other request is recorded as a read, and a read is not recorded as a tool call', async () => {
  let { telemetry, reads, calls } = recordingReads();
  let handler = resourceHandler(TEST_RESOURCES, telemetry);
  await rpc(handler, 'resources/list', {}, READER);
  await rpc(handler, 'tools/call', { name: 'test_read', arguments: {} });
  await rpc(handler, 'resources/read', { uri: 'ui://test/read' }, READER);
  assert.equal(reads.length, 1);
  assert.deepEqual(
    calls.map(({ tool }) => tool),
    ['test_read'],
  );
});

function recordingReads() {
  let reads: McpResourceReadRecord[] = [];
  let calls: McpToolCallRecord[] = [];
  let thrown: { tool: string; error: unknown }[] = [];
  let telemetry: Telemetry = {
    toolCall(record) {
      calls.push(record);
    },
    toolThrew(tool, error) {
      thrown.push({ tool, error });
    },
    resourceRead(record) {
      reads.push(record);
    },
  };
  return { telemetry, reads, calls, thrown };
}
