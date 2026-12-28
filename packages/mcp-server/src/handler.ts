// Boxel's MCP server. `createMcpHandler` returns a function that answers one
// MCP request over Streamable HTTP, statelessly: plain JSON responses, no
// session and no event stream, so any replica can answer any request.
//
// It answers `initialize`, with the instructions for the caller's tools
// (`instructions.ts`), `ping`, `tools/list` and `tools/call`, one message per
// request: a JSON-RPC batch is refused. Built with `resources`, it also
// declares the `resources` capability and answers `resources/list` and
// `resources/read`, for the resources whose scope the caller holds; each
// `resources/read` is recorded through `telemetry.resourceRead`, with its URI
// and outcome and never its content. Each tool names the scope it needs
// (ADR 021 §1.3): `tools/list` lists only the tools whose scope the caller
// holds, itself or through a scope that includes it (`scopeIncludes`), and a
// call to any other tool is refused before it runs, as an `McpScopeRefusal`
// for whoever mounted the handler to answer. A tool that names no scope is
// never served. A tool that throws is answered `unavailable`, never with what
// it threw, which goes to `telemetry.toolThrew` (ADR 057 §1.2).
//
// Each tool call is held to the handler's `limits` (`limits.ts`): a tool still
// running at the time limit is answered for, with what it knows
// (`McpTool.timedOut`) or as `timed-out`, and a result over the size limit of
// its text, or of its images, is refused `result-too-large`. Each call first
// takes its connection's token from the `call` rate bucket through
// `takeCall`, which whoever mounts the handler passes, since it counts the
// buckets; a call it refuses is answered
// with the refusal and its tool never runs. The buckets a procedure takes
// (the prerender pool's) are taken where the procedure runs.
//
// Each `tools/call` request is recorded once, as it is answered, through the
// `telemetry` collaborator (`McpToolCallRecord`): the tool, the outcome, the
// latency and the result's size, and what the tool reported of the call. No
// argument and no part of the result is recorded (ADR 054 §1.2): the record is
// logged as it is, and a tool's arguments and results carry card and file
// content. A tool that may write has its input recorded only as the hash
// `hashInput` gives, keyed by whoever mounts the handler.
//
// The handler reads no credentials. Whoever mounts it verifies the caller
// first, passes in only the caller's scopes (and whatever its own telemetry
// needs to name the caller), and limits the size of the body it passes in.

import { createHash } from 'node:crypto';

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {
  CallToolRequestSchema,
  CallToolResultSchema,
  ErrorCode,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';

import { mcpInstructions } from './instructions.ts';
import { MCP_TOOLS } from './tools.ts';
import { resultImageBytes, resultTextBytes } from './limits.ts';
import { failedResult, limitResult, refusedResult } from './tool-results.ts';
import type {
  McpCaller,
  McpCallReport,
  McpHandler,
  McpHandlerOptions,
  McpReplay,
  McpResource,
  McpResourceReadRecord,
  McpScopeRefusal,
  McpTool,
  McpToolCallRecord,
  McpWriteReport,
  Telemetry,
  ToolContext,
} from './types.ts';
import { CHECK_RESULTS } from './write-check.ts';

export const MCP_SERVER_NAME = 'boxel';
export const MCP_SERVER_VERSION = '0.0.0';

export function createMcpHandler<C extends McpCaller = McpCaller>(
  options: McpHandlerOptions<C>,
): McpHandler<C> {
  let tools = servedTools<C>(options.tools ?? MCP_TOOLS);
  let resources = options.resources
    ? servedResources<C>(options.resources)
    : undefined;
  let { telemetry, limits } = options;
  let context: Omit<ToolContext<C>, 'deadline'> = {
    realmAccess: options.realmAccess,
    ...(options.downloads ? { downloads: options.downloads } : {}),
    limits,
    docs: options.docs,
  };
  let holds = holdsWith<C>(options.scopeIncludes ?? {});
  return async function handleMcpRequest(
    request: Request,
    caller: C,
  ): Promise<Response | McpScopeRefusal> {
    let started = performance.now();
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
    // since protocol version 2025-06-18, and no client we serve sends one. So
    // a batch isn't read, and a tool call in it isn't recorded (ADR 054 §1.1).
    if (Array.isArray(message)) {
      return batchRefused();
    }
    let call = readToolCall(message);
    let read = resources ? readResourceRead(message) : undefined;
    // What the server's `resources/read` handler learns of the read, for its
    // record. A read the transport refuses before that handler runs keeps
    // the outcome it starts with, as a tool call does.
    let observedRead: ObservedRead | undefined = read
      ? resources?.has(read.uri ?? '')
        ? { uri: read.uri, outcome: 'invalid-request' }
        : { outcome: 'unknown-resource' }
      : undefined;
    let keyed =
      call?.requestKey !== undefined
        ? { requestKeyHash: requestKeyHash(call.requestKey) }
        : {};
    let refusal = scopeRefusal(call, tools, caller, holds);
    if (refusal) {
      record(telemetry, caller, started, performance.now(), {
        tool: refusal.tool,
        outcome: 'refused',
        refusal: refusal.refused,
        ...keyed,
      });
      return refusal;
    }
    // What the server's `tools/call` handler learns of the call, for its
    // record. A call the transport or the server refuses before that handler
    // runs keeps the outcome it starts with: `invalid-request` when it names a
    // tool that is served (a wrong `Accept` or `Content-Type`, a notification,
    // arguments that aren't an object), else `unknown-tool`. A message that
    // isn't a tool call never reaches that handler, and isn't recorded.
    let served = call?.name !== undefined ? tools.get(call.name) : undefined;
    let observed: Observed = served
      ? {
          tool: served.definition.name,
          outcome: 'invalid-request',
          report: {},
        }
      : {
          tool: toolNameForLogs(call?.name),
          outcome: 'unknown-tool',
          report: {},
        };
    // A new server and transport answer each request, since nothing is kept
    // between requests.
    let server = buildServer(
      tools,
      caller,
      observed,
      context,
      holds,
      telemetry,
      options.takeCall,
    );
    if (resources) {
      serveResources(server, resources, caller, holds, telemetry, observedRead);
    }
    let transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    // When the answer is ready, so the latency leaves out the teardown.
    let answered: number | undefined;
    try {
      await server.connect(transport);
      // The transport is handed the message already parsed, so a body is
      // parsed once. A body that isn't JSON comes as `undefined`, and the
      // transport parses it itself, answering `-32700`.
      let response = await transport.handleRequest(request, {
        parsedBody: message,
      });
      answered = performance.now();
      return response;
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
      // The record, and the input hash with it, is built after the response
      // is handed back, so the caller isn't kept waiting for a log line.
      if (call) {
        let { args } = call;
        setImmediate(() =>
          record(telemetry, caller, started, answered, {
            ...(observed.tool !== undefined ? { tool: observed.tool } : {}),
            ...observedOutcome(observed),
            ...(observed.resultBytes !== undefined
              ? { resultBytes: observed.resultBytes }
              : {}),
            ...reported(observed.report),
            ...keyed,
            // A call refused before it reached the tool sent no input to it.
            ...(observed.outcome === 'invalid-request'
              ? {}
              : inputHash(options.hashInput, caller, served, args)),
          }),
        );
      }
      if (observedRead) {
        let { uri, outcome } = observedRead;
        setImmediate(() =>
          recordRead(telemetry, caller, {
            ...(uri !== undefined ? { uri } : {}),
            outcome,
            scopes: caller.scopes,
            latencyMs: Math.round((answered ?? performance.now()) - started),
          }),
        );
      }
    }
  };
}

// What the server's `resources/read` handler saw of one read.
interface ObservedRead {
  uri?: string;
  outcome: McpResourceReadRecord['outcome'];
}

// Tells the telemetry of one read. Like `record`, it never changes the
// answer.
function recordRead<C extends McpCaller>(
  telemetry: Telemetry<C>,
  caller: C,
  fields: McpResourceReadRecord,
): void {
  try {
    telemetry.resourceRead?.(fields, caller);
  } catch {
    // Nothing to do: the read has been answered.
  }
}

// The URI a `resources/read` message names. Undefined for any other message.
function readResourceRead(message: unknown): { uri?: string } | undefined {
  if (typeof message !== 'object' || message === null) {
    return undefined;
  }
  let { method, params } = message as { method?: unknown; params?: unknown };
  if (method !== 'resources/read') {
    return undefined;
  }
  let uri =
    typeof params === 'object' && params
      ? (params as { uri?: unknown }).uri
      : undefined;
  return typeof uri === 'string' ? { uri } : {};
}

// The resources that may be served, by URI: each that names a scope, as for
// tools.
function servedResources<C extends McpCaller>(
  resources: readonly McpResource<C>[],
): Map<string, McpResource<C>> {
  let served = new Map<string, McpResource<C>>();
  for (let resource of resources) {
    if (typeof resource.scope === 'string' && resource.scope.length > 0) {
      served.set(resource.definition.uri, resource);
    }
  }
  return served;
}

// MCP's code for a `resources/read` of a resource the server doesn't have.
const RESOURCE_NOT_FOUND = -32002;

// Declares the `resources` capability on a server not yet connected, and
// answers `resources/list` and `resources/read` for the resources whose
// scope the caller holds. A resource outside the caller's scopes is answered
// as one that doesn't exist, as it isn't listed. A read that throws is
// answered as an internal error, never with what it threw, which goes to
// `telemetry.toolThrew` under the resource's URI.
function serveResources<C extends McpCaller>(
  server: Server,
  resources: Map<string, McpResource<C>>,
  caller: C,
  holds: Holds<C>,
  telemetry: Telemetry<C>,
  observed: ObservedRead | undefined,
): void {
  server.registerCapabilities({ resources: {} });
  let listed = [...resources.values()].filter((resource) =>
    holds(caller, resource),
  );
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: listed.map((resource) => resource.definition),
  }));
  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    let { uri } = request.params;
    let resource = resources.get(uri);
    if (!resource || !holds(caller, resource)) {
      if (observed) {
        observed.outcome = 'unknown-resource';
      }
      throw new McpError(RESOURCE_NOT_FOUND, 'Resource not found');
    }
    if (observed) {
      observed.outcome = 'error';
    }
    let contents;
    try {
      contents = await resource.read(caller);
    } catch (error) {
      threw(telemetry, uri, error, caller);
      throw new McpError(
        ErrorCode.InternalError,
        'The resource is unavailable',
      );
    }
    if (observed) {
      observed.outcome = 'ok';
    }
    return {
      contents: [
        {
          uri,
          ...(resource.definition.mimeType
            ? { mimeType: resource.definition.mimeType }
            : {}),
          text: contents.text,
          ...(contents._meta ? { _meta: contents._meta } : {}),
        },
      ],
    };
  });
}

// What the server's `tools/call` handler saw of one call.
interface Observed {
  tool: string | undefined;
  outcome: 'ok' | 'error' | 'invalid-request' | 'unknown-tool';
  resultBytes?: number;
  report: McpCallReport;
}

function observedOutcome(
  observed: Observed,
): Pick<McpToolCallRecord, 'outcome' | 'refusal'> {
  let refused = observed.report.refused;
  if (
    (observed.outcome === 'ok' || observed.outcome === 'error') &&
    typeof refused === 'string'
  ) {
    return {
      outcome: 'refused',
      ...(isReportedId(refused) ? { refusal: refused } : {}),
    };
  }
  return { outcome: observed.outcome };
}

// The report's values that belong on the record, each only when the tool set
// it to a value of its type, and a string only when it is shaped like an id.
function reported(
  report: McpCallReport,
): Pick<McpToolCallRecord, 'writeId' | 'truncated' | 'replay' | 'write'> {
  let write = reportedWrite(report.write);
  return {
    ...(isReportedId(report.writeId) ? { writeId: report.writeId } : {}),
    ...(typeof report.truncated === 'boolean'
      ? { truncated: report.truncated }
      : {}),
    ...(isReplay(report.replay) ? { replay: report.replay } : {}),
    ...(write ? { write } : {}),
  };
}

// The write report's values that belong on the record: counts and times as
// whole numbers, codes from their known lists, and flags.
function reportedWrite(write: unknown): McpWriteReport | undefined {
  if (typeof write !== 'object' || write === null) {
    return undefined;
  }
  let {
    files,
    saved,
    checkBudgetMs,
    indexWaitMs,
    checks,
    cause,
    budgetRanOut,
  } = write as Record<string, unknown>;
  let kept: McpWriteReport = {
    ...(isCount(files) ? { files } : {}),
    ...(saved === 'saved' || saved === 'refused' || saved === 'unknown'
      ? { saved }
      : {}),
    ...(isCount(checkBudgetMs) ? { checkBudgetMs } : {}),
    ...(isCount(indexWaitMs) ? { indexWaitMs } : {}),
    ...((CHECK_RESULTS as readonly unknown[]).includes(checks)
      ? { checks: checks as string }
      : {}),
    ...(cause === 'not-started' || cause === 'check-failed' ? { cause } : {}),
    ...(typeof budgetRanOut === 'boolean' ? { budgetRanOut } : {}),
  };
  return Object.keys(kept).length > 0 ? kept : undefined;
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

// An id or code as a tool reports one. Anything else a tool sets is left off
// the record, since the record is logged and a tool could put content in a
// string by mistake.
const REPORTED_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

function isReportedId(value: unknown): value is string {
  return typeof value === 'string' && REPORTED_ID.test(value);
}

function isReplay(value: unknown): value is McpReplay {
  return value === 'replayed' || value === 'in-progress';
}

// Tells the telemetry of one call. Telemetry never changes the answer, so a
// `toolCall` that throws is ignored.
function record<C extends McpCaller>(
  telemetry: Telemetry<C>,
  caller: C,
  started: number,
  // When the answer was ready; a request that threw has none, and is timed to
  // now.
  answered: number | undefined,
  fields: Omit<McpToolCallRecord, 'latencyMs' | 'scopes'>,
): void {
  try {
    telemetry.toolCall(
      {
        ...fields,
        scopes: caller.scopes,
        latencyMs: Math.round((answered ?? performance.now()) - started),
      },
      caller,
    );
  } catch {
    // Nothing to do: the call has been answered.
  }
}

// Tells the telemetry what a tool threw. Like `record`, it never changes the
// answer.
function threw<C extends McpCaller>(
  telemetry: Telemetry<C>,
  tool: string,
  error: unknown,
  caller: C,
): void {
  try {
    telemetry.toolThrew(tool, error, caller);
  } catch {
    // Nothing to do: the call is answered as having failed either way.
  }
}

function requestKeyHash(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 16);
}

// A tool name as MCP shapes one. An unknown tool's name is recorded only in
// this shape, so a client can't put text of its own choosing on a log line.
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

function toolNameForLogs(name: string | undefined): string | undefined {
  return name !== undefined && TOOL_NAME.test(name) ? name : undefined;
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
function servedTools<C extends McpCaller>(
  tools: readonly McpTool<C>[],
): Map<string, McpTool<C>> {
  let served = new Map<string, McpTool<C>>();
  for (let tool of tools) {
    if (typeof tool.scope === 'string' && tool.scope.length > 0) {
      served.set(tool.definition.name, tool);
    }
  }
  return served;
}

// Whether a caller holds a tool's or a resource's scope: one of its own
// scopes is that scope, or includes it.
type Holds<C extends McpCaller> = (
  caller: C,
  served: { scope: string },
) => boolean;

function holdsWith<C extends McpCaller>(
  scopeIncludes: Readonly<Record<string, readonly string[]>>,
): Holds<C> {
  return (caller, tool) =>
    caller.scopes.some(
      (scope) =>
        scope === tool.scope ||
        (Object.hasOwn(scopeIncludes, scope) &&
          scopeIncludes[scope].includes(tool.scope)),
    );
}

// The refusal for a tool call to a served tool whose scope the caller doesn't
// hold. A message that isn't a tool call, and a call to a tool that isn't
// served, are left for the transport and the server to answer.
function scopeRefusal<C extends McpCaller>(
  call: ToolCall | undefined,
  tools: Map<string, McpTool<C>>,
  caller: C,
  holds: Holds<C>,
): McpScopeRefusal | undefined {
  let name = call?.name;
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

// What the handler reads of a `tools/call` message before the server
// answers it: the tool's name, and the `requestKey` argument a keyed write
// takes. Undefined for any other message.
interface ToolCall {
  name: string | undefined;
  requestKey: string | undefined;
  args: unknown;
}

function readToolCall(message: unknown): ToolCall | undefined {
  if (typeof message !== 'object' || message === null) {
    return undefined;
  }
  let { method, params } = message as { method?: unknown; params?: unknown };
  if (method !== 'tools/call') {
    return undefined;
  }
  let { name, arguments: args } = (
    typeof params === 'object' && params ? params : {}
  ) as { name?: unknown; arguments?: unknown };
  let requestKey =
    typeof args === 'object' && args
      ? (args as { requestKey?: unknown }).requestKey
      : undefined;
  return {
    name: typeof name === 'string' ? name : undefined,
    requestKey: typeof requestKey === 'string' ? requestKey : undefined,
    args,
  };
}

// The hash of a call's input to a tool that may write, from whoever mounted
// the handler, so a reader of the records finds an input sent twice without
// the input (ADR 054 §1.2). A read is sent again as a matter of course, and
// isn't hashed. Like `record`, a `hashInput` that throws changes nothing.
function inputHash<C extends McpCaller>(
  hashInput: McpHandlerOptions<C>['hashInput'],
  caller: C,
  tool: McpTool<C> | undefined,
  args: unknown,
): Pick<McpToolCallRecord, 'inputHash'> {
  if (!hashInput || !tool || tool.definition.annotations?.readOnlyHint) {
    return {};
  }
  // The whole input is written out and hashed, an upload's base64 content
  // included. Its cost follows the body's shape more than its size: about
  // 20 ms for a 4 MB upload, but up to about 300 ms for a 4 MB body made of
  // hundreds of thousands of small keys. It runs after the response is
  // handed back, though it still holds the event loop that long.
  try {
    let hash = hashInput(
      caller,
      tool.definition.name,
      JSON.stringify(sortedKeys(args ?? {})),
    );
    return isReportedId(hash) ? { inputHash: hash } : {};
  } catch {
    return {};
  }
}

// `value` with every object's keys in order, so the same input sent with its
// keys in another order is written alike.
function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortedKeys);
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [
          key,
          sortedKeys((value as Record<string, unknown>)[key]),
        ]),
    );
  }
  return value;
}

function buildServer<C extends McpCaller>(
  tools: Map<string, McpTool<C>>,
  caller: C,
  observed: Observed,
  context: Omit<ToolContext<C>, 'deadline'>,
  holds: Holds<C>,
  telemetry: Telemetry<C>,
  takeCall: McpHandlerOptions<C>['takeCall'],
): Server {
  // What `tools/list` lists for the caller, and the instructions chosen for
  // it, so they name only tools it can call.
  let listed = [...tools.values()]
    .filter((tool) => holds(caller, tool))
    .map((tool) => tool.definition);
  let server = new Server(
    { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
    { capabilities: { tools: {} }, instructions: mcpInstructions(listed) },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: listed,
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    let tool = tools.get(request.params.name);
    if (!tool) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Unknown tool: ${request.params.name}`,
      );
    }
    // A call that throws stays an error.
    let { report } = observed;
    observed.tool = tool.definition.name;
    observed.outcome = 'error';
    // `scopeRefusal` has refused the request already; this holds even if a
    // call reaches the server some other way.
    if (!holds(caller, tool)) {
      report.refused = 'insufficient-scope';
      throw new McpError(
        ErrorCode.InvalidRequest,
        `Tool ${tool.definition.name} needs the scope ${tool.scope}`,
      );
    }
    let { limits } = context;
    // One token from the connection's `call` bucket, whatever the tool does
    // and however many procedures it runs, before it runs.
    let overRate = await takeCall?.(caller);
    if (overRate) {
      let refused = refusedResult(overRate, report);
      observed.resultBytes = Buffer.byteLength(JSON.stringify(refused), 'utf8');
      return refused;
    }
    // The time limit starts here, as `withinTimeLimit` starts its timer.
    let toolContext: ToolContext<C> = {
      ...context,
      deadline: Date.now() + limits.callTimeoutMs,
    };
    let result = await withinTimeLimit(
      tool,
      async (working) =>
        await tool.call(
          request.params.arguments ?? {},
          caller,
          working,
          toolContext,
        ),
      report,
      limits.callTimeoutMs,
      // The timer can fire a millisecond before the clock reaches the
      // deadline. The deadline moves up to that moment, so a tool that checks
      // it doesn't start a write the answer says was never made.
      () => {
        toolContext.deadline = Math.min(toolContext.deadline, Date.now());
      },
      (error) => threw(telemetry, tool.definition.name, error, caller),
    );
    // A tool keeps its result within the size limit (`boundedResult`); one
    // that didn't is refused rather than cut, since cutting its JSON would
    // hand the model JSON that doesn't parse. A result that can't be written
    // as JSON is left for the check below.
    if (resultOverLimit(result, limits.resultBytes)) {
      report.truncated = true;
      result = limitResult('result-too-large', report, limits.resultBytes);
    } else if (imagesOverLimit(result, limits.imageBytes)) {
      report.truncated = true;
      result = limitResult(
        'result-too-large',
        report,
        limits.imageBytes,
        'images',
      );
    }
    // A result that can't be written as JSON (a cycle, a BigInt) throws here,
    // before the outcome is set, so it stays an error, as the server's answer
    // is.
    let resultBytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
    // The server answers a result its schema rejects with an error, so the
    // record does too.
    observed.outcome =
      result.isError || !CallToolResultSchema.safeParse(result).success
        ? 'error'
        : 'ok';
    observed.resultBytes = resultBytes;
    return result;
  });
  return server;
}

// The tool's answer to a call, or the handler's once the call has run for
// `timeoutMs`: the tool's own (`timedOut`), from what it has reported, or
// `timed-out`. The call is not stopped: a write that is stopped may still
// be saved, and the model would be told it failed. `onTimeout` runs as the
// time limit passes, before the call is answered. What the call throws, in
// time or after, goes to `threw`; in time, it is answered `unavailable`.
async function withinTimeLimit<C extends McpCaller>(
  tool: McpTool<C>,
  call: (report: McpCallReport) => Promise<CallToolResult>,
  report: McpCallReport,
  timeoutMs: number,
  onTimeout: () => void,
  threw: (error: unknown) => void,
): Promise<CallToolResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      onTimeout();
      resolve(undefined);
    }, timeoutMs);
  });
  // The tool reports into a report of its own, copied into the call's when
  // the call is answered, so a tool still running after its answer at the
  // time limit can't change what is recorded of it.
  let working: McpCallReport = {};
  let answered = call(working).then(
    (result) => result,
    (error: unknown) => {
      threw(error);
      return failedResult();
    },
  );
  try {
    let result = await Promise.race([answered, timedOut]);
    Object.assign(report, working);
    if (result) {
      return result;
    }
    return (
      tool.timedOut?.(report) ?? limitResult('timed-out', report, timeoutMs)
    );
  } finally {
    clearTimeout(timer);
  }
}

// Whether a result is over the size limit. One that can't be written as JSON
// isn't, here: the handler records it as the error it is.
function resultOverLimit(result: CallToolResult, limit: number): boolean {
  try {
    return resultTextBytes(result) > limit;
  } catch {
    return false;
  }
}

// Whether a result's images are over the image limit. A result whose content
// isn't what the schema says is left for the schema check.
function imagesOverLimit(result: CallToolResult, limit: number): boolean {
  try {
    return resultImageBytes(result) > limit;
  } catch {
    return false;
  }
}
