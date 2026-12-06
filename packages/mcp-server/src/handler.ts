// Boxel's MCP server. `createMcpHandler` returns a function that answers one
// MCP request over Streamable HTTP, statelessly: plain JSON responses, no
// session and no event stream, so any replica can answer any request.
//
// It answers `initialize`, `ping`, `tools/list` and `tools/call`, one message
// per request: a JSON-RPC batch is refused. Each tool names the scope it needs
// (ADR 021 §1.3): `tools/list` lists only the tools whose scope the caller
// holds, and a call to any other tool is refused before it runs, as an
// `McpScopeRefusal` for whoever mounted the handler to answer. A tool that
// names no scope is never served.
//
// The handler reads no credentials. Whoever mounts it verifies the caller
// first, passes in only the caller's scopes, and limits the size of the body
// it passes in.

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';

import { MCP_TOOLS } from './tools.ts';
import type {
  McpCaller,
  McpHandler,
  McpHandlerOptions,
  McpScopeRefusal,
  McpTool,
} from './types.ts';

export const MCP_SERVER_NAME = 'boxel';
export const MCP_SERVER_VERSION = '0.0.0';

export function createMcpHandler(options: McpHandlerOptions): McpHandler {
  let tools = servedTools(options.tools ?? MCP_TOOLS);
  return async function handleMcpRequest(
    request: Request,
    caller: McpCaller,
  ): Promise<Response | McpScopeRefusal> {
    // A stateless server opens no event stream and has no session to end, so
    // only `POST` is served. The SDK's transport would answer `GET` with an
    // empty stream, which a client reopens again and again, and `DELETE` with
    // `200`; MCP's Streamable HTTP transport allows `405` for both.
    if (request.method !== 'POST') {
      return methodNotAllowed();
    }
    let message = await parsedBody(request);
    // The SDK's transport answers a batch's messages one by one, and checks
    // the whole batch again after each answer, so one batch the size of the
    // body cap would hold the process for minutes. MCP has had no batches
    // since protocol version 2025-06-18, and no client we serve sends one.
    if (Array.isArray(message)) {
      return batchRefused();
    }
    let refusal = scopeRefusal(message, tools, caller);
    if (refusal) {
      return refusal;
    }
    // A new server and transport answer each request, since nothing is kept
    // between requests.
    let server = buildServer(tools, caller);
    let transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      await server.connect(transport);
      // The transport is handed the message already parsed, so a body is
      // parsed once. A body that isn't JSON comes as `undefined`, and the
      // transport parses it itself, answering `-32700`.
      return await transport.handleRequest(request, { parsedBody: message });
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

function batchRefused(): Response {
  return Response.json(
    {
      jsonrpc: '2.0',
      error: {
        code: ErrorCode.InvalidRequest,
        message: 'Invalid Request: send one JSON-RPC message per request.',
      },
      id: null,
    },
    { status: 400 },
  );
}

// The body, parsed, or `undefined` for a body that isn't JSON, which is left
// for the transport to answer.
async function parsedBody(request: Request): Promise<unknown> {
  try {
    return JSON.parse(await request.clone().text());
  } catch {
    return undefined;
  }
}

// The tools that may be served, by name: each that names a scope. The type
// requires one, but a tool built outside TypeScript may still lack it.
function servedTools(tools: readonly McpTool[]): Map<string, McpTool> {
  let served = new Map<string, McpTool>();
  for (let tool of tools) {
    if (typeof tool.scope === 'string' && tool.scope.length > 0) {
      served.set(tool.definition.name, tool);
    }
  }
  return served;
}

function holds(caller: McpCaller, tool: McpTool): boolean {
  return caller.scopes.includes(tool.scope);
}

// The refusal for a message that calls a served tool whose scope the caller
// doesn't hold. A message that isn't a tool call, and a call to a tool that
// isn't served, are left for the transport and the server to answer.
function scopeRefusal(
  message: unknown,
  tools: Map<string, McpTool>,
  caller: McpCaller,
): McpScopeRefusal | undefined {
  let name = toolCallName(message);
  let tool = name === undefined ? undefined : tools.get(name);
  if (tool && !holds(caller, tool)) {
    return {
      refused: 'insufficient-scope',
      scope: tool.scope,
      tool: tool.definition.name,
    };
  }
  return undefined;
}

function toolCallName(message: unknown): string | undefined {
  if (typeof message !== 'object' || message === null) {
    return undefined;
  }
  let { method, params } = message as { method?: unknown; params?: unknown };
  if (method !== 'tools/call' || typeof params !== 'object' || !params) {
    return undefined;
  }
  let { name } = params as { name?: unknown };
  return typeof name === 'string' ? name : undefined;
}

function buildServer(tools: Map<string, McpTool>, caller: McpCaller): Server {
  let server = new Server(
    { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...tools.values()]
      .filter((tool) => holds(caller, tool))
      .map((tool) => tool.definition),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    let tool = tools.get(request.params.name);
    if (!tool) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Unknown tool: ${request.params.name}`,
      );
    }
    // `scopeRefusal` has refused the request already; this holds even if a
    // call reaches the server some other way.
    if (!holds(caller, tool)) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        `Tool ${tool.definition.name} needs the scope ${tool.scope}`,
      );
    }
    return tool.call(request.params.arguments ?? {}, caller);
  });
  return server;
}
