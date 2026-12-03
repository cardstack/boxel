// Boxel's MCP server. `createMcpHandler` returns a function that answers one
// MCP request over Streamable HTTP, statelessly: plain JSON responses, no
// session and no event stream, so any replica can answer any request.
//
// It answers `initialize`, `ping` and `tools/list`. There are no tools yet, so
// the list is empty and every tool call is refused.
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
      await transport.close();
      await server.close();
    }
  };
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
