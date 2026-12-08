# @cardstack/mcp-server

Boxel's MCP server. MCP clients such as claude.ai, ChatGPT and Claude Desktop
call its tools on a user's behalf.

`createMcpHandler(options)` (`src/handler.ts`) returns a function that answers
one MCP request over Streamable HTTP: it takes a web-standard `Request` and
returns a `Response`. It is stateless, with plain JSON responses, no session
and no event stream, so it answers every method but `POST` with `405`. It
answers `initialize`, `ping`, `tools/list` and `tools/call`, one message per
request: a JSON-RPC batch is answered `400`, since the MCP SDK takes time that
grows with the square of a batch's size to answer one.

Each tool names the OAuth scope it needs (`McpTool.scope`, ADR 021 §1.3).
`tools/list` lists only the tools whose scope the caller holds, and a call to
any other tool is refused before it runs: the handler returns an
`McpScopeRefusal` instead of a `Response`, and whoever mounts it answers that
(the realm server answers `403 insufficient_scope`). A tool that
names no scope is never served. The server's own tools are listed in
`src/tools.ts`.

The handler reaches Boxel only through the collaborators in its options
(`src/types.ts`). It reads no credentials: whoever mounts it verifies the
caller first, passes in the caller, and limits the size of the body it passes
in. The handler reads only the caller's `scopes`, which is all `McpCaller`
declares. A caller that carries more, as the realm server's does (its verified
OAuth caller), is passed on as it is to the tools and to the telemetry, and
never holds a token.

## Telemetry

Each `tools/call` request is recorded once, as it is answered, through the
`telemetry` collaborator (`Telemetry.toolCall`), a refused call included. A
JSON-RPC batch is refused whole before its messages are read, and isn't
recorded. The
record (`McpToolCallRecord`) holds the tool, the caller's scopes, the outcome
(`ok`, `error`, `refused` with its refusal code, `invalid-request` for a
served tool's call refused as malformed before it ran, or `unknown-tool`), the
latency and the result's size. It also holds what the tool reported about the
call through the `report` it is given (`McpCallReport`): the writeId, whether
the result was truncated, and whether it was a replay. A call's `requestKey`
argument is recorded only as a hash. The record holds no other argument and no
part of the result, and a reported writeId or refusal code is kept only when it
is shaped like an id: the record is logged as it is. ADR 054 has the rules.

The caller passed to the handler goes to `toolCall` unchanged, so whoever
mounts the handler can name the caller there. The realm server writes each
record as a `tool-call` line on its `boxel:mcp` log channel, naming the client
and, by pseudonym, the user and the grant
(`packages/realm-server/lib/mcp-telemetry.ts`). A request the realm server
refuses before the handler reads it, such as a body over its size limit, isn't
a tool call the handler sees, and so has no line.

## Conventions

The package is TypeScript that Node runs unbuilt, and CI decides when to run
its tests from hand-kept path filters. ADR 053 has the rules, including which
filters to update when the package gains an import or a consumer.

## Testing and linting

```sh
pnpm test   # node --test; needs no stack
pnpm lint   # ESLint and a type-check
```
