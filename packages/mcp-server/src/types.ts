// The collaborators `createMcpHandler` is built with, and what it is told
// about each request's caller. The server reaches Boxel only through them, so
// it can run in the realm server's process or as a service of its own (ADR 053
// §1.2).
//
// The realm calls are `RealmAccess` (`realm-access.ts`), the whole contract a
// tool may use, served call by call; the documentation is `Docs`
// (`docs.ts`); the other collaborators are empty until a tool needs one.

import type {
  CallToolResult,
  Resource,
  Tool,
} from '@modelcontextprotocol/sdk/types.js';
import type { Outcome, RealmAccess, RealmRefusal } from './realm-access.ts';
import type { Docs } from './docs.ts';

export type { Docs } from './docs.ts';

// The store of each keyed write's outcome, so that a retried write returns the
// first attempt's result instead of writing again.
export type RequestOutcomes = Record<string, never>;

// The result-size, time and rate limits applied to each tool call: one
// configuration, which whoever mounts the handler also reads for the rate
// limits it applies (the handler applies the size and time limits itself).
// `DEFAULT_LIMITS` (`limits.ts`) are the values a server starts with.
export interface Limits {
  // The largest result a tool may answer with, as the bytes of its JSON
  // text in UTF-8. A tool keeps within it by paginating or by trimming its
  // list (`boundedResult`); a result still over it is refused
  // `result-too-large`.
  resultBytes: number;
  // The largest images a result may carry, as the characters of their
  // base64 data, all its image items together. They aren't counted in
  // `resultBytes`; a result over this is refused `result-too-large` too.
  imageBytes: number;
  // How long a tool call may run before the handler answers it: with what
  // the tool knows (`McpTool.timedOut`), or as `timed-out`.
  callTimeoutMs: number;
  // The realm's size limits for one file a write sends, in bytes: a card's
  // JSON, and any other file by its kind, audio and video having their own,
  // which are a floor over `file`'s, as the realm reads them. The write core
  // refuses a file over its limit before sending it (`write-core.ts`).
  // Whoever mounts the handler sets them to the realm's own.
  writeBytes: WriteByteLimits;
  // Each rate bucket's size, per OAuth grant: every tool call takes one
  // token from `call`, once, before the tool runs (`takeCall`); a procedure
  // that reaches the prerender pool takes from its own bucket as well.
  rate: Record<RateBucket, TokenBucket>;
}

export interface WriteByteLimits {
  card: number;
  file: number;
  audio: number;
  video: number;
}

// A rate bucket a call takes from (see `Limits.rate`).
export type RateBucket =
  | 'call'
  | 'capture'
  | 'prerender-module'
  | 'definition-miss'
  | 'create-workspace';

// A burst of `burst` calls, then a steady `refillPerMinute`.
export interface TokenBucket {
  burst: number;
  refillPerMinute: number;
}

// Where each tool call is recorded: `toolCall` is told of every `tools/call`
// request once, after it is answered, so a caller is never kept waiting for
// its record, with the caller the request was handled for. The server knows
// only the caller's scopes, so whoever mounted it adds who the caller is.
// `toolThrew` is told of a tool that threw, with what it threw, which may
// hold content: it goes to an error tracker, never to the call's record
// (ADR 054 §1.2). Neither changes the answer if it throws.
export interface Telemetry<C extends McpCaller = McpCaller> {
  toolCall(record: McpToolCallRecord, caller: C): void;
  toolThrew(tool: string, error: unknown, caller: C): void;
  // Told of each `resources/read` request once, after it is answered, where
  // the handler serves resources. None: such a read isn't recorded.
  resourceRead?(record: McpResourceReadRecord, caller: C): void;
}

// One `resources/read` request, as `Telemetry.resourceRead` is told of it:
// which resource, how it ended and how long it took, never its content.
export interface McpResourceReadRecord {
  // The resource's URI, only when it names one the handler serves, since it
  // is text the client chose.
  uri?: string;
  scopes: readonly string[];
  // `ok` when the resource was answered; `unknown-resource` when the URI
  // names none the caller is served; `invalid-request` when it names one but
  // the request was refused before it was read (a wrong `Accept`, say);
  // `error` when its read threw.
  outcome: 'ok' | 'unknown-resource' | 'invalid-request' | 'error';
  latencyMs: number;
}

// A resource the handler serves through `resources/list` and
// `resources/read`, such as an MCP Apps page (`ui://…`). Like a tool, it
// names the scope it needs: it is listed and read only for a caller holding
// that scope or one that includes it, and one that names none is never
// served.
export interface McpResource<C extends McpCaller = McpCaller> {
  scope: string;
  // What `resources/list` shows for it.
  definition: Resource;
  // Its content, read afresh for each `resources/read`.
  read(caller: C): Promise<McpResourceContents>;
}

export interface McpResourceContents {
  text: string;
  // The contents item's `_meta`, such as an MCP Apps page's `ui.csp`.
  _meta?: Record<string, unknown>;
}

// What the server knows of a request's caller, from whoever mounted it and
// verified the caller first. Never a credential.
export interface McpCaller {
  // The OAuth scopes the caller holds.
  scopes: readonly string[];
}

// What the handler hands each tool call besides its arguments: the
// collaborators a tool reaches Boxel through: the realm calls, the
// documentation, and another collaborator once a tool needs it.
export interface ToolContext<C extends McpCaller = McpCaller> {
  realmAccess: RealmAccess<C>;
  // How a tool fetches a file from outside Boxel (`boxel_upload_file`'s
  // `url`). None when whoever mounts the handler gives none: a tool that
  // needs it refuses `not-implemented`.
  downloads?: Downloads;
  // The limits the handler holds the call to, so a tool sizes its result
  // (`boundedResult`).
  limits: Limits;
  // The documentation `boxel_docs` serves (`docs.ts`), which no realm call
  // reaches.
  docs: Docs;
  // When the call's time limit passes, in milliseconds since the epoch: the
  // handler answers then whatever the tool is doing, so a tool that waits
  // (the write core's check) waits no longer than this. It moves up if the
  // handler answers sooner by the clock, so a tool reads it from the context
  // right before it writes, and passes the context on rather than a copy.
  deadline: number;
}

// Fetching a file from a public URL, for a tool that stores what the model
// names by URL. The server can't reach outside Boxel itself (ADR 053 §1.2), so
// whoever mounts the handler gives it: the realm server fetches through its
// outbound client, which refuses any address that isn't public, before
// connecting and after every redirect.
//
// A download sends no credential, reads at most `maxBytes` of the body and
// gives up after `timeoutMs`. `open` answers once the response's headers
// arrive: the body as a stream, with the response's media type, or a
// refusal: `invalid-input` for a URL it won't fetch (not https, an address
// that isn't public), a declared length over `maxBytes` or an answer that
// isn't a success; `unavailable` for a fetch that couldn't connect, or while
// too many downloads are open. A body that runs past `maxBytes` or
// `timeoutMs`, or is cut off, errors its stream with a `BodyRefused`
// carrying the same kind of refusal. Whoever opens a download reads its
// stream to the end or cancels it.
export interface Downloads {
  open(input: DownloadInput): Promise<Outcome<Download>>;
}

export interface DownloadInput {
  url: string;
  maxBytes: number;
  timeoutMs: number;
}

export interface Download {
  stream: ReadableStream<Uint8Array>;
  // The response's `Content-Type`, where it sent one.
  contentType?: string;
}

// One tool. It names the scope it needs where it is defined (ADR 021 §1.3):
// it is listed for, and runs for, only a caller holding that scope or a scope
// that includes it (`McpHandlerOptions.scopeIncludes`), and a tool that names
// none is never served.
export interface McpTool<C extends McpCaller = McpCaller> {
  scope: string;
  // What `tools/list` shows for it: its name, description, input schema and
  // annotations (ADR 057 §1.4).
  definition: Tool;
  // `report` is where the tool records what only it knows about the call,
  // for the call's record (`McpToolCallRecord`). `context` is how it reaches
  // Boxel (ADR 057 §1.1).
  call(
    args: Record<string, unknown>,
    caller: C,
    report: McpCallReport,
    context: ToolContext<C>,
  ): Promise<CallToolResult>;
  // The answer when the call runs past the time limit, from what the tool
  // knows of it so far (`report`): a write whose outcome isn't known yet says
  // so, rather than that it failed. The call is not stopped, since a write
  // that is stopped may still be saved. A tool that names none is answered
  // `timed-out`.
  timedOut?(report: McpCallReport): CallToolResult;
  // The `realm.*` calls of the app's script runner (`run-realm-code`) this
  // tool stands in for, by the names the Boxel skills use, such as
  // `cards.get`, and how it behaves differently from them. Only the
  // `boxel-mcp` skill's call map reads them (`pnpm build:plugin` writes it);
  // they are never sent to a client.
  replaces?: readonly string[];
  differs?: string;
}

// What a tool records about one call of it. Each value is an id or a flag,
// never content, since the record is logged.
export interface McpCallReport {
  // The id the call's write was given, sent to the realm as its client
  // request id. Set before the write is awaited, so a call whose write is
  // still running when it answers has it. It never holds the request key:
  // a writeId derived from a key is derived by hashing it. Recorded only if
  // it is up to 128 characters of letters, digits, `_`, `.`, `:` and `-`.
  writeId?: string;
  // The call's cards are being saved at paths the workspace chooses, so a
  // save whose outcome isn't known can't be found at the paths it named.
  // Never logged.
  choosesPaths?: boolean;
  // The result was cut down to the size limit, or, with the refusal
  // `result-too-large`, refused for being over it.
  truncated?: boolean;
  replay?: McpReplay;
  // The refusal code of a result that refuses the call, recorded only if it
  // is shaped like a writeId.
  refused?: string;
  // What became of the call's write, or of the writes `boxel_check` asked
  // about. Set as a new object each time, never changed in place, so a write
  // still running after its call was answered can't change what was
  // recorded of it.
  write?: McpWriteReport;
}

// What a write did, as its call's record holds it: counts, times in
// milliseconds, and codes, never content.
export interface McpWriteReport {
  // How many files the write sent: for a batch of cards, how many entries.
  files?: number;
  // Whether the realm saved it, refused it, or neither is known (the save
  // threw, or ran past the call's time limit).
  saved?: 'saved' | 'refused' | 'unknown';
  // How long the check was given, and how long it took.
  checkBudgetMs?: number;
  indexWaitMs?: number;
  // How the check went, as the answer says (`CheckResult`), and why it is
  // `pending` where that isn't the usual reason: indexing hadn't started
  // (`not-started`), or the check itself failed (`check-failed`).
  checks?: string;
  cause?: string;
  // A write checked is still `pending` because the budget ended before its
  // indexing did, whatever the worst of several writes' checks is. Indexing
  // that hadn't started (`not-started`) doesn't count.
  budgetRanOut?: boolean;
}

// A retried keyed write that returned its first attempt's result
// (`replayed`), or found that attempt still running (`in-progress`).
export type McpReplay = 'replayed' | 'in-progress';

// How a tool call ended:
// - `ok`: its tool answered.
// - `error`: its tool answered with an error, threw, or answered with a
//   result the server rejects.
// - `refused`: by the tool's own refusal, or before it ran, for the caller's
//   scopes.
// - `invalid-request`: it named a tool the server serves, but the request was
//   refused before the tool ran, as malformed (a wrong `Accept` or
//   `Content-Type`, a notification, arguments that aren't an object).
// - `unknown-tool`: it named no tool the server serves, or no tool at all.
export type McpToolCallOutcome =
  | 'ok'
  | 'error'
  | 'refused'
  | 'invalid-request'
  | 'unknown-tool';

// One `tools/call` request, as `Telemetry.toolCall` is told of it. It is
// logged as it is, so it holds no argument and no part of the result, which
// carry card and file content, and a request key only as its hash.
export interface McpToolCallRecord {
  // The tool's name. For an unknown tool, only a name shaped like a tool
  // name is kept, since it is text the client chose.
  tool?: string;
  scopes: readonly string[];
  outcome: McpToolCallOutcome;
  // The refusal code, when `outcome` is `refused`.
  refusal?: string;
  // From reading the request to the answer being ready, in milliseconds.
  latencyMs: number;
  // The size of the tool's result as JSON, in UTF-8 bytes, when it answered.
  resultBytes?: number;
  writeId?: string;
  // The first 16 hex characters of the SHA-256 of the call's `requestKey`
  // argument, when it has one.
  requestKeyHash?: string;
  // For a tool that writes, the hash of its arguments `hashInput` gives,
  // so two calls with the same input can be found without the input.
  inputHash?: string;
  truncated?: boolean;
  replay?: McpReplay;
  write?: McpWriteReport;
}

export interface McpHandlerOptions<C extends McpCaller = McpCaller> {
  realmAccess: RealmAccess<C>;
  // See `ToolContext.downloads`.
  downloads?: Downloads;
  outcomes: RequestOutcomes;
  limits: Limits;
  telemetry: Telemetry<C>;
  // The documentation `boxel_docs` serves: the server's own skill and the
  // Boxel skills, read once by whoever mounts the handler (`loadDocs`).
  docs: Docs;
  // The tools served: exactly these when given, else the server's own
  // (`MCP_TOOLS`). The realm server passes its own plus any a test adds.
  tools?: readonly McpTool<C>[];
  // The resources served. Given, `initialize` declares the `resources`
  // capability and the handler answers `resources/list` and
  // `resources/read`; not given, it declares and answers neither.
  resources?: readonly McpResource<C>[];
  // The scopes each scope includes, by name: a caller holding a scope holds
  // each it includes too, for listing and running tools. Whoever mounts the
  // handler owns the scopes, so it says; on the realm server a `write` scope
  // includes the `read` one. None when not given. The caller's own scopes
  // are still what each record names.
  scopeIncludes?: Readonly<Record<string, readonly string[]>>;
  // Takes the caller's connection's token for one tool call from its `call`
  // bucket (`Limits.rate`), once per `tools/call` the caller's scopes allow,
  // before the tool runs. Whoever mounts the handler counts the buckets, so
  // it takes the token and words a refusal, which is then the call's answer
  // and the tool never runs. No other request takes one. None when not
  // given: no call is rate-limited.
  takeCall?: (caller: C) => Promise<RealmRefusal | undefined>;
  // The hash of a call's input, for a tool not marked read-only
  // (`readOnlyHint`): `input` is its arguments as JSON with every object's
  // keys sorted, so the same input sent in another order hashes alike. Whoever
  // mounts the handler keys it with a secret of its own, so the hash can't be
  // used to test a guess at the content (ADR 054 §1.2). Recorded only when
  // it is shaped like an id. None when not given: no input is hashed.
  hashInput?: (caller: C, tool: string, input: string) => string;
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
// objects, so any HTTP server can mount it. The server reads only the
// caller's scopes, and passes the caller to `Telemetry.toolCall` as it was
// given, so whoever mounted it can say there who the caller is.
export type McpHandler<C extends McpCaller = McpCaller> = (
  request: Request,
  caller: C,
) => Promise<Response | McpScopeRefusal>;
