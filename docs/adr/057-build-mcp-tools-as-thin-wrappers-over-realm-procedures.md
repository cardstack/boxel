---
status: proposed
date: 2026-12-08
scope:
  - packages/mcp-server/src/tools.ts
  - packages/mcp-server/src/tools/**
  - packages/mcp-server/src/tool-results.ts
  - packages/mcp-server/src/card-results.ts
  - packages/mcp-server/src/limits.ts
  - packages/mcp-server/src/write-check.ts
  - packages/mcp-server/src/types.ts
  - packages/mcp-server/src/handler.ts
  - packages/mcp-server/src/realm-access.ts
  - packages/mcp-server/src/realm-access-contract.ts
  - packages/mcp-server/src/docs.ts
  - packages/mcp-server/plugin/skills/**
  - packages/realm-server/lib/mcp-docs.ts
  - packages/realm-server/lib/mcp-realm-access.ts
---

# 057. Build MCP tools as thin wrappers over realm procedures

Boxel's MCP server (`packages/mcp-server`, ADR 053) serves tools that MCP
clients call on a user's behalf. Each tool reaches Boxel only through
`RealmAccess` (`src/realm-access.ts`), one typed call per route-shaped
operation, which the realm server implements in its own process over the
procedures its routes share (ADR 055). So a tool is a thin wrapper: it maps
the model's arguments to one call, and the call's result or refusal to the
tool's answer, and decides nothing about permissions itself. The one tool
that reaches no realm, `boxel_docs`, serves the documentation the server is
handed (§1.7). The tools are few and general, declare what they do
honestly, and keep within the connector's time and size limits.

## 1. Decision

### 1.1. One way to Boxel

A tool MUST reach Boxel only through the `RealmAccess` it is handed in its
`ToolContext`, and MUST NOT import from `realm-server`, `runtime-common`,
`host` or `base`, build an HTTP request, or call a `Realm` directly. A tool
that serves documentation reads it as §1.7 says. Every
`RealmAccess` call MUST take the verified caller and never a token. The realm
server's implementation (`packages/realm-server/lib/mcp-realm-access.ts`) MUST
run each call through `executeProcedure` (ADR 055 §1.5), by the `execute` of
the server that serves the call's route, with the procedure that route shares
and the requester the `/mcp` controller built: `Realm.execute`, cleared by the
realm's Clear, for a call a realm serves (ADR 056 §1.1); the realm server's
`execute` (`packages/realm-server/realm-procedures/server.ts`), cleared by its
Clear, for one it serves (ADR 056 §1.5). So the call and the route give one
answer for one user, with one exception: over HTTP, route choice asks for
administer on the realm's permissions path, which shares its URL with a
directory or a card of that name (ADR 055's remediation). A call names a
directory or a card, never an endpoint's URL, so it asks for the procedure's
own level there. Whether a directory or a card may share a name with an
endpoint at all is not yet decided. A call a realm serves MUST be reshaped in
one place, `runInRealm`, which holds the URL it names to a realm this server serves,
runs the procedure in that realm, and maps its refusal, a result that isn't
there and a failure to the connector's answers. A call an implementation does
not serve MUST be refused `not-implemented` as a value (`realmAccessWith`),
never left undefined. Every implementation MUST pass the contract suite
(`src/realm-access-contract.ts`).

### 1.2. The realm decides

A tool MUST NOT repeat a permission, policy, version, archived or size check
the realm or the realm server makes: Clear and the procedure decide, and the
procedure holds what it answers to the caller's ceiling. So a tool gives a caller what
the realm gives that caller, no more and no less: a workspace a user reaches
only through a policy grant answers a tool as it answers the app. A tool MUST
pass a refusal on as its code and message (`refusedResult`), marked
`isError`, so the model reads why rather than a bare failure. A tool MUST NOT
word a refusal of its own for something the realm would decide. An
implementation MUST answer a call it could not make at all (a store or a
homeserver that did not answer) as the refusal `unavailable`, worded for the
model, never as the underlying error's text (a rate store that did not answer
is `rate-limit-unavailable`, so the model knows the call was not made and was
not refused for its rate), and MUST report the error where the realm server reports one. The
handler MUST answer a tool call whose tool throws the same way, as
`unavailable` with a message of its own and never the thrown text, and MUST
hand what was thrown only to its telemetry's `toolThrew`, which reports it to
the error tracker and never to the call's record (ADR 054 §1.2).

### 1.3. Few and general

A tool that reaches a realm SHOULD serve one `RealmAccess` call, or a short
fixed sequence of them.
A tool for one card type, one workspace, or one field MUST NOT be added: the
model reaches those through the general calls and the cards' own
definitions. A new tool MUST be justified by an operation the existing tools
cannot express.

### 1.4. Honest annotations

A tool MUST declare `title` and `annotations.readOnlyHint`. A tool that
writes MUST declare `destructiveHint` and `idempotentHint` truthfully: a
write that can be repeated with the same result is idempotent, and a delete
or an overwrite is destructive. A tool MUST name the scope it needs where it
is defined (ADR 021 §1.3).

### 1.5. Within the connector's limits

A tool call MUST finish within the connector's time limit and MUST keep its
result within its size limit, by paginating or by truncating with
`truncated: true` on its report. A tool MUST NOT buffer a whole realm's
content to answer. A tool that pages MUST cap a page at 100 items, below what
a realm allows, and MUST refuse a larger page as `invalid-input`: the result
is held to the size limit anyway, so a larger page would only be cut. The
limits are the handler's `limits` (`src/limits.ts`). A tool that answers a
list SHOULD cut it with `boundedResult`, which keeps its first items and sets
`truncated`, and SHOULD have it name the items it cut (`cutAs`), so that no
item goes missing without a word. The handler refuses a result still over the
size limit as `result-too-large`, never cutting its JSON, and answers a call
still running at the time limit with what the tool knows (`timedOut`) or as
`timed-out`, without stopping it. A tool MUST NOT apply a rate limit of its
own: the handler takes each tool call's token from its connection's `call`
bucket, before the tool runs, through the `takeCall` whoever mounts it
passes, and the prerender pool's buckets are held in each procedure's Limits
step (ADR 055 §1.5).

### 1.6. URLs in fields named as URLs

A tool's result MUST carry a URL only in a field whose name says it is one
(`url`, `module`, `href`), and MUST take identifiers from the model in the
form the route takes them, canonicalizing what the model sends (ADR 002
§1.3). A card's or a file's `id` is its URL, as a realm's JSON:API resource
and ChatGPT's `search`/`fetch` convention both name it, so `id` counts as
such a field where it holds that URL.

A tool MUST NOT list, enter or read a workspace's `.history/` folder, and
MUST refuse a path inside one as `invalid-input`: it is the connector's rule
for paths, which no realm makes, so it is the one refusal of its own a tool
words for a path (§1.2). A tool MUST leave `.git/` to the realm, which hides
it at any depth.

### 1.7. Documentation

`boxel_docs` (`src/tools/docs.ts`) MUST read only the `docs` in its
`ToolContext`, and MUST NOT read from disk or reach a realm itself. Whoever
mounts the handler loads them once with `loadDocs` (`src/docs.ts`) from two
folders: the server's own skill, `plugin/skills/boxel-mcp/`, at the server's
commit; and the `skills/` folder of the boxel-skills release the marketplace
pins (`.claude-plugin/marketplace.json`). The realm server MUST take that
release from a clone made when its image is built
(`packages/realm-server/realm-server.Dockerfile`), never from a copy
committed here and never by fetching it when it starts, so moving the pin is
the only change a new release needs. A skill whose front matter says
`boxel.surface: app` MUST be neither listed, read nor searched. The
`boxel-mcp` skill's Tools table MUST name exactly the tools the server serves.

### 1.8. A write is checked by its workspace and writeId

A tool that checks a write MUST take the workspace the write went to with
the write's writeId, which the connector mints (ADR 070 §1.1), and MUST ask
that workspace's report on the one write (`indexingErrors` with the writeId
as `touchedBy`, `src/write-check.ts`). The connector MUST NOT keep a
writeId, or what it names, between calls: the realm's index jobs hold the
write, so any replica answers, after a restart too. A tool MUST pass the
report's refusal on as §1.2 says, `forbidden` included; whom the report
admits is the realm's to decide. A check MAY ask one report per writeId, all
at once, under the one call token its call takes, for at most 20 writeIds
(`MAX_CHECKED_WRITES`): the realm reports on one write at a time, and the
check's budget caps every report's wait. That departs from §1.3 until the
realm can report on several writes in one call.

## 2. Rationale

The connector's tools are the surface an outside model acts through, so what
they allow is what a stolen or over-broad token allows. Keeping every check in
the realm (ADR 055) means a route and a tool cannot drift apart: a permission
added to a procedure applies to both, and a tool cannot widen what the realm
would refuse. Typing `RealmAccess` in the MCP package, with nothing imported
from the realm's code, keeps the package runnable on its own and makes a
later HTTP implementation a mapping rather than a rewrite; the contract suite
is what holds the two to the same answers. The tools are held to a stricter
import rule than the package (ADR 053 §1.2 allows `runtime-common`): a tool
that imported a realm type would be a view of the realm server's
implementation, which the standalone implementation could not serve. Few general tools keep the model's
tool list short enough to choose from, and the annotations let a client decide
whether to ask the user before a tool runs. The documentation comes from the
release the marketplace pins, so the connector teaches what the Claude Code and
Codex plugins teach, and a release reaches the connector the way it reaches
them, by moving one pin.

## 3. Considered options

- **Commit a copy of the skills to the MCP package.** Rejected: each pin
  bump would add megabytes of generated text, and a bump would no longer be
  only the marketplace's two refs.
- **Fetch the release when the realm server starts.** Rejected: every boot
  of every replica would depend on GitHub.
- **Serve the skills realm's content.** Rejected: that realm follows
  boxel-skills `main`, not the pinned release, and reading it would make each
  lookup a realm call.

- **Tools call `Realm` or the routes' handlers directly.** Rejected: the
  tools would carry realm-server code into the MCP package, and each tool
  would repeat the checks the route's handler makes, in a second copy.
- **Tools build HTTP requests to the realm server's own routes.** Rejected:
  the connector would call itself over the network with the user's token, so
  every route would be a place that token works (ADR 021 §1.5), and the
  realm's refusals would come back as HTTP to parse.
- **A tool per card type, or a generic `boxel_call_route` tool.** Rejected:
  the first grows a tool list the model cannot choose from and ties the
  connector to the catalog; the second gives the model the whole route table
  with none of the shaping the tools exist for.
- **A log of the connection's writes, so a check takes only writeIds.**
  Rejected: a log in the connector's memory is lost to another replica and
  on restart, and a durable one adds a store that repeats what the realm's
  index jobs already record. The write's answer names its workspace, so the
  model passes it back.
- **Leaving annotations to clients.** Rejected: a client that cannot tell a
  read from a write either asks before every call or before none.

## 4. Remediation

Known gaps are listed in [remediation/057.md](remediation/057.md).
