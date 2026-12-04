// Boxel's MCP server. `createMcpHandler` returns a function that answers one
// MCP request over Streamable HTTP, statelessly: plain JSON responses, no
// session and no event stream, so any replica can answer any request.
//
// It answers `initialize`, `ping` and `tools/list`. It serves no tools, so the
// list is empty and every tool call is refused.
//
// The handler reads no credentials. Whoever mounts it verifies the caller first
// and limits the size of the body it passes in.

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';

import type { McpHandler, McpHandlerOptions } from './types.ts';

export const MCP_SERVER_NAME = 'boxel';
export const MCP_SERVER_VERSION = '0.0.0';

export function createMcpHandler(_options: McpHandlerOptions): McpHandler {
  return async function handleMcpRequest(request: Request): Promise<Response> {
    // A stateless server opens no event stream and has no session to end, so
    // only `POST` is served. The SDK's transport would answer `GET` with an
    // empty stream, which a client reopens again and again, and `DELETE` with
    // `200`; MCP's Streamable HTTP transport allows `405` for both.
    if (request.method !== 'POST') {
      return methodNotAllowed();
    }
    // A new server and transport answer each request, since nothing is kept
    // between requests.
    let server = buildServer();
    let transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      await server.connect(transport);
      return await transport.handleRequest(request);
    } finally {
      // Closing the server closes its transport. The response is already
      // built by then, so a failure to close is logged rather than replacing
      // it.
      await server.close().catch((error: unknown) => {
        console.error(
          'mcp-server: failed to close the server for a request',
          error,
        );
      });
    }
  };
}

// Shaped as the SDK's transport shapes the errors it answers before reading a
// JSON-RPC request.
function methodNotAllowed(): Response {
  return Response.json(
    {
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed.' },
      id: null,
    },
    { status: 405, headers: { Allow: 'POST' } },
  );
}

function buildServer(): Server {
  let server = new Server(
    { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Unknown tool: ${request.params.name}`,
    );
  });
  return server;
}
