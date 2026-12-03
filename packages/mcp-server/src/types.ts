// The collaborators `createMcpHandler` is built with, and what it is told
// about each request's caller. The server reaches Boxel only through them, so
// it can run in the realm server's process or as a service of its own (ADR 053
// §1.2).
//
// Each collaborator declares only the calls the server's tools make. No tool
// of the server's own makes any, so each is empty.

import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';

// The realm calls the tools make: reads, searches and writes, each run through
// the realm's own checks.
export type RealmAccess = Record<string, never>;

// The store of each keyed write's outcome, so that a retried write returns the
// first attempt's result instead of writing again.
export type RequestOutcomes = Record<string, never>;

// The result-size, time and rate limits applied to each tool call.
export type Limits = Record<string, never>;

// Where each tool call is logged.
export type Telemetry = Record<string, never>;

// The documentation the server serves to the model.
export type Docs = Record<string, never>;

// What the server knows of a request's caller, from whoever mounted it and
// verified the caller first. Never a credential.
export interface McpCaller {
  // The OAuth scopes the caller holds.
  scopes: readonly string[];
}

// One tool. It names the scope it needs where it is defined (ADR 021 §1.3):
// it is listed for, and runs for, only a caller holding that scope, and a
// tool that names none is never served.
export interface McpTool {
  scope: string;
  // What `tools/list` shows for it: its name, description and input schema.
  definition: Tool;
  call(
    args: Record<string, unknown>,
    caller: McpCaller,
  ): Promise<CallToolResult>;
}

export interface McpHandlerOptions {
  realmAccess: RealmAccess;
  outcomes: RequestOutcomes;
  limits: Limits;
  telemetry: Telemetry;
  docs: Docs;
  // The tools served: exactly these when given, else the server's own
  // (`MCP_TOOLS`). The realm server passes its own plus any a test adds.
  tools?: readonly McpTool[];
}

// A request that calls a tool whose scope the caller doesn't hold, refused
// before anything in it runs. Whoever mounted the handler answers it, since
// the answer (HTTP `403 insufficient_scope`, naming where the resource's
// metadata is) belongs to the OAuth resource, not to MCP.
export interface McpScopeRefusal {
  refused: 'insufficient-scope';
  // The scope the tool needs.
  scope: string;
  tool: string;
}

// Answers one MCP request from a verified caller, or refuses it for a tool
// call outside the caller's scopes. It takes and returns web-standard
// objects, so any HTTP server can mount it.
export type McpHandler = (
  request: Request,
  caller: McpCaller,
) => Promise<Response | McpScopeRefusal>;
