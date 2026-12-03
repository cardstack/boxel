# @cardstack/mcp-server

Boxel's MCP server. MCP clients such as claude.ai, ChatGPT and Claude Desktop
call its tools on a user's behalf.

`createMcpHandler(options)` (`src/handler.ts`) returns a function that answers
one MCP request over Streamable HTTP: it takes a web-standard `Request` and
returns a `Response`. It is stateless, with plain JSON responses, no session
and no event stream, so it answers every method but `POST` with `405`. It
answers `initialize`, `ping`, `tools/list` and `tools/call`.

Each tool names the OAuth scope it needs (`McpTool.scope`, ADR 021 §1.3).
`tools/list` lists only the tools whose scope the caller holds, and a request
that calls any other tool, even inside a batch, is refused whole: the handler
returns an `McpScopeRefusal` instead of a `Response`, and whoever mounts it
answers that (the realm server answers `403 insufficient_scope`). A tool that
names no scope is never served. The server has no tools of its own yet
(`src/tools.ts`).

The handler reaches Boxel only through the collaborators in its options
(`src/types.ts`). It reads no credentials: whoever mounts it verifies the
caller first, passes in only the caller's scopes, and limits the size of the
body it passes in.

## Conventions

The package is TypeScript that Node runs unbuilt, and CI decides when to run
its tests from hand-kept path filters. ADR 053 has the rules, including which
filters to update when the package gains an import or a consumer.

## Testing and linting

```sh
pnpm test   # node --test; needs no stack
pnpm lint   # ESLint and a type-check
```
