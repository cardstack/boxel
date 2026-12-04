import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ErrorCode,
  LATEST_PROTOCOL_VERSION,
} from '@modelcontextprotocol/sdk/types.js';

import {
  createMcpHandler,
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
} from '../src/handler.ts';
import type { McpHandler } from '../src/types.ts';

function buildHandler(): McpHandler {
  return createMcpHandler({
    realmAccess: {},
    outcomes: {},
    limits: {},
    telemetry: {},
    docs: {},
  });
}

async function rpc(
  handler: McpHandler,
  method: string,
  params?: Record<string, unknown>,
): Promise<{ status: number; body: any }> {
  let response = await handler(
    new Request('http://localhost/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
  );
  return { status: response.status, body: await response.json() };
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

test('tools/list lists no tools', async () => {
  let { status, body } = await rpc(buildHandler(), 'tools/list');
  assert.equal(status, 200);
  assert.deepEqual(body.result, { tools: [] });
});

for (let method of ['GET', 'DELETE']) {
  test(`${method} is answered 405, since there is no stream or session`, async () => {
    let response = await buildHandler()(
      new Request('http://localhost/mcp', {
        method,
        headers: { accept: 'application/json, text/event-stream' },
      }),
    );
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'POST');
    let body = (await response.json()) as { jsonrpc: string; id: unknown };
    assert.equal(body.jsonrpc, '2.0');
    assert.equal(body.id, null);
  });
}

test('a tool call is refused, since there are no tools', async () => {
  let { status, body } = await rpc(buildHandler(), 'tools/call', {
    name: 'boxel_anything',
    arguments: {},
  });
  assert.equal(status, 200);
  assert.equal(body.id, 1);
  assert.equal(body.error.code, ErrorCode.InvalidParams);
  assert.match(body.error.message, /Unknown tool: boxel_anything/);
});

test('a notification is accepted with 202 and no body', async () => {
  let response = await buildHandler()(
    new Request('http://localhost/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      }),
    }),
  );
  assert.equal(response.status, 202);
  assert.equal(await response.text(), '');
});
