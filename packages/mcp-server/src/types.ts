// The collaborators `createMcpHandler` is built with. The server reaches Boxel
// only through them, so it can run in the realm server's process or, later, as
// a service of its own (ADR 053 §1.2).
//
// Each is an empty placeholder until the tools that need it arrive. Their
// fields are declared then, from the calls the tools make.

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

export interface McpHandlerOptions {
  realmAccess: RealmAccess;
  outcomes: RequestOutcomes;
  limits: Limits;
  telemetry: Telemetry;
  docs: Docs;
}

// Answers one MCP request. It takes and returns web-standard objects, so any
// HTTP server can mount it.
export type McpHandler = (request: Request) => Promise<Response>;
