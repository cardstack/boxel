# @cardstack/mcp-server

Boxel's MCP server. MCP clients such as claude.ai, ChatGPT and Claude Desktop
call its tools on a user's behalf.

[INSTALL.md](INSTALL.md) is the page for people adding Boxel to their AI
app: the connector's production URL and each app's steps, with the skills
plugin.

`createMcpHandler(options)` (`src/handler.ts`) returns a function that answers
one MCP request over Streamable HTTP: it takes a web-standard `Request` and
returns a `Response`. It is stateless, with plain JSON responses, no session
and no event stream, so it answers every method but `POST` with `405`. It
answers `initialize`, `ping`, `tools/list` and `tools/call`, one message per
request: a JSON-RPC batch is answered `400`, since the MCP SDK takes time that
grows with the square of a batch's size to answer one. Built with `resources`
(`McpResource`), it also declares the `resources` capability and answers
`resources/list` and `resources/read`, for the resources whose scope the
caller holds; built without, it declares and answers neither.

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

## Tools

The server's own tools are listed in `src/tools.ts`, one module each under
`src/tools/`. Each is a thin wrapper over `RealmAccess` (`src/realm-access.ts`),
the interface the tools reach Boxel through, which the realm server implements
in its own process (`packages/realm-server/lib/mcp-realm-access.ts`) and
which the contract suite (`src/realm-access-contract.ts`) holds every
implementation to. ADR 057 has the rules a tool and an implementation follow.

- `boxel_list_workspaces` (`boxel:read`): the workspaces the signed-in user
  can open through the connection, each with its URL, whether it is archived,
  and the connection's permission there (`read` or `write`). A workspace's
  index card is at its URL followed by `index`.
- `boxel_list_files` (`boxel:read`): the files and folders in one folder of
  a workspace (`workspace`, and `folder`, a path inside it; the root when left
  out), each with its name, its path in the workspace (a folder's ends in `/`)
  and its kind, 100 entries a page (`page`, from 0) with the folder's `total`.
  It never lists or enters `.history/`; the realm hides `.git/` itself. A
  caller the workspace admits only through its policy is refused, as the
  realm keeps its file tree to its ACL.
- `boxel_search_cards` (`boxel:read`): the cards a card query (`filter`,
  `sort`, `page`) finds in the user's workspaces, or in the realms it names,
  a public one such as the catalog included. Each card comes with its URL, its
  path in its realm, its card type, and its fields. A page holds 50 cards
  unless `size` says otherwise, at most 100. Over several realms, the query
  applies within each realm, so a page holds up to `size` cards from each, and
  `realmTotals` gives each realm's match count. A page cut to fit the result's
  size limit names the cards it left out in `cut`.
- `search` (`boxel:read`): up to 50 cards, specs and files (such as Markdown
  documents) in the user's workspaces that match some text, best match first,
  each with its URL, its title, whether it is a card or a file (`kind`), and a
  link that opens it in the Boxel app, as ChatGPT's `search`/`fetch`
  convention names them.
- `boxel_card_schema` (`boxel:read`): the fields of one card, field or file
  type (`module`, `name`), from the definition the realm that holds its module
  records: each field's name, kind (`contains`, `containsMany`, `linksTo`,
  `linksToMany`), type (`fieldOrCard`), and whether it is primitive or
  computed. Definitions have no field descriptions, so the model is told to
  read the module's `.gts`. A definition the realm has to build first takes
  from the connection's `definition-miss` rate bucket, and one not built in
  time is refused `unavailable`.
- `boxel_view` (`boxel:read`): one card, or one file, drawn by the prerender
  pool and answered as an image, in the `isolated` (default), `embedded` or
  `fitted` format. `viewport` is the window it is drawn in (800x600 by
  default), or for `fitted` the box it is fitted into (250x170 by default).
  Each view takes from the connection's `capture` rate bucket as well as
  `call`.
- `boxel_docs` (`boxel:read`): the skills that teach building in Boxel. With
  no arguments, the topic index, `boxel-mcp` first; with `topic`, one skill or
  a file it links to, in pages when it is longer than the size limit; with
  `query`, the passages that best match. It makes no realm call: it reads the
  `docs` the handler is built with (`src/docs.ts`).
- `boxel_read_card` (`boxel:read`): one card, by its URL, with its fields
  (computed ones included), its `etag` and `contentVersion` (the two versions
  a later write sends back), and `can`, what the connection may do to it
  (`update`, `delete`), from a capability check. A card that failed to index
  is answered with its error. With `afterWrite` (a writeId this connection's
  write answered), it first waits up to 10 seconds for that write to index, and
  answers its `check` as `boxel_check` does beside the card.
- `fetch` (`boxel:read`): any file, by its URL, as it is saved, as ChatGPT's
  search/fetch convention shapes an item: `{ id, title, text, url, metadata }`.
  A card's URL reads its `.json` file. The text is cut to the size limit, and
  a cut page gives `metadata.nextOffset`, the byte the next page starts at,
  which a call passes back as `offset`; every page's `metadata.etag` is the
  whole file's version. A binary file is answered with its metadata alone. It reads as a script's
  `realm.fs.readText` does, and `boxel_read_card` as `realm.cards.get` does.
- `boxel_check` (`boxel:read`): whether writes to one workspace indexed
  cleanly, by the workspace and the writeIds the writes answered with, within
  40 seconds: `ok`, `errors` (listed, the cards that use what was written
  included), `pending`, `index-failed`, `unavailable` or `incomplete` (clean as
  far as one report follows, but indexing went further), overall and for each
  write, with what to do `next`. The writes are asked about in one
  `indexingErrors` call with their writeIds as `touchedBy` (`checkWrites`,
  `src/write-check.ts`), so any replica answers and nothing is kept between
  calls (ADR 057 §1.8). A refusal, `forbidden` included, is passed on. With
  `deep`, once every write has finished, it also loads up to five of the
  modules the writes' indexing rewrote that the workspace still holds through
  `prerenderModule`, each `ok`, `error` or `unavailable`; the render holds
  read-only tab tokens the caller's grant bounds (ADR 021 §1.5).
- `boxel_create_workspace` (`boxel:write`): a new workspace owned by the
  signed-in user, on their workspace list. Its endpoint is made from the given
  `endpoint`, or from `name`, as the host app's New Workspace makes it, the
  same way every time and never suffixed, so a retry whose first attempt
  landed is refused `already-exists`. It answers `{ saved, workspace, name,
next }`, or `saved: 'unknown'` when the call threw or ran out of time.
- `boxel_create_files` (`boxel:write`): up to 20 new files in one workspace,
  sent as one `atomicWrite` batch of `add`s through the write core. `.gts`,
  `.ts`, `.js` and `.gjs` files go through `boxel_edit_file`'s lint step
  (`src/lint-step.ts`) at once, within one deadline: errors autofix can't fix
  in any file refuse the call as one `lint-errors` naming them all, with
  nothing sent; a lint that doesn't answer is refused `lint-unavailable`, and
  a caller the realm won't lint for `lint-unavailable-for-access`. Card
  definition syntax outside the supported subset
  ([reference](../../docs/card-definition-syntax.md)) refuses nothing (ADR 066
  §1.11): the files are saved, and lint's findings come back in
  `definitionSyntax`, at most 25 of them, within a quarter of the result's
  size limit, with `definitionSyntaxCount` where they were cut and
  `definitionSyntaxUnlisted` naming each file left with none listed. A file lint
  skipped as too large, or for want of memory, is saved too and named in
  `notLinted` with the reason, as is one lint checked without the modules it
  imports, because it gave up on looking them up, in `importsNotChecked`. Each file
  is written as autofix left it. After the save, each `.json` is read back
  while the write is checked, since the realm stores a card document as it
  formats it, and each file autofix changed, for its version. Files saved
  with other text than was sent (autofix changed them, or the realm formatted
  them) come back in `fixed` with their content and `etag`, which
  `boxel_edit_file` takes, as many in full as fit the size limit and the rest
  as paths, cut to the limit with `fixedCount` where even those don't fit.
  A `.json` whose read failed is listed by path, as is one too long for a
  read to take whole. A path that holds other content is refused
  `already-exists`, pointing to `boxel_edit_file`, so a retry is safe.
- `boxel_upload_file` (`boxel:write`): stores one file at a path, from
  base64 (up to 2 MiB), a public https URL (up to 10 MiB, or the realm's
  limit for the file's kind where that is lower) or a file the user attached
  in ChatGPT (`_meta['openai/fileParams']`), through the write core with
  `writeBinary`. It replaces a file already at the path, so it is annotated
  destructive, and the same bytes to the same path leave the same state, so a
  retry is safe. A URL is downloaded through the `downloads` the handler is
  built with (`Downloads`, `src/types.ts`), and only by the write itself, when
  the realm reads the body (`WriteBinaryInput.open`), so a caller who may not
  write the file causes no fetch; with none, a URL is refused
  `not-implemented`. A web page is refused for a path that isn't `.html` or
  `.htm`. The realm server's downloads go through its outbound client, with
  no credential, on its `mcp-upload` size path, stream into the write, and
  are held to 8 at once per process.
- `boxel_edit_file` (`boxel:write`): exact-text edits to one file
  (`workspace`, `path`, `etag`, `edits: [{ oldText, newText }]`), applied in
  order, all or none, each `oldText` matching exactly once. It reads the file
  whole, up to the workspace's size limit for a file, since it never answers
  the file's text (a longer file is refused), and refuses it as `version-conflict` when its version isn't `etag`. A module
  (`.gts`, `.ts`, `.js`, `.gjs`) is linted with autofix first
  (`src/lint-step.ts`), within 20 seconds: errors autofix can't fix refuse
  the write as `lint-errors`, a lint that doesn't answer as
  `lint-unavailable`, and a caller the realm won't lint for (one its policy
  admits) as `lint-unavailable-for-access`; text autofix changed comes back as
  `lintFixed`, and unsupported card definition syntax, which is saved, as
  `definitionSyntax`, a skipped lint as `notLinted`, and one without the
  file's imports as `importsNotChecked`, as for `boxel_create_files`. An edit that leaves a
  `.json` file that parsed unparseable is refused `invalid-input`. It saves through the write core with `writeSource`,
  sending the version as `ifMatch`, which the realm refuses a stale write by.
- `boxel_update_cards` (`boxel:write`): named fields and links on up to 200
  cards of one workspace (`updates: [{ path, attributes?, relationships?,
contentVersion }]`), in one `/_operations` batch made through
  `runOperations`, all or none. Each patch names no type, and the realm merges
  it into the card as stored, under the card's own type, so the tool reads
  nothing first. The batch sets `boxel:enforceBaseVersions`: if any card has
  moved from its entry's `contentVersion`, nothing is written, and the call is
  refused `version-conflict` with every moved card and its current version in
  `stale`. A link is set with `{ links: { self } }` and cleared with `null`.
  A call that names one card twice is refused. It saves through the write core
  and answers each card's new `contentVersion` in `saved`.
- `boxel_delete` (`boxel:write`): removes one card or file (`workspace`,
  `path`, `etag`) through the write core, sending the version as `ifMatch`,
  which the realm refuses a stale removal by. It reads the card at the path
  once: an `etag` that is the card's own (`boxel_read_card`'s) removes it with
  `deleteCard` (sent as the realm gave it, quotes included), a card's
  `contentVersion` removes its `.json` with `deleteFile`, and any other
  version (`fetch`'s `metadata.etag`) removes the file at the path with
  `deleteFile`. Both carry out the `delete` a card's type declares, which may
  keep the card. A read refused `unavailable` is answered as it is. `fetch`
  can give a file it cut no `etag`, when the realm recorded no version for it:
  a card is then removed by `boxel_read_card`'s, and any other file can't be
  removed here. A retry whose first attempt landed is refused
  `version-conflict` or `not-found`, so it is safe. An `etag` of `*` is
  refused, since the realm reads it as "whatever is there".

## The probe

`src/tools/probe.ts` and `src/probe-page.ts` are a temporary probe that
records what an AI host's MCP Apps sandbox lets a Boxel widget do: which
policy it applies, whether card code runs through the inline-script
evaluator, whether a card's prerendered markup and scoped CSS show, which
requests pass, and what the host offers. `boxel_probe_show` (`boxel:read`)
takes the URL of a public card on the realm server, and refuses one on any
other origin. Its definition names the probe page
(`ui://boxel/probe/v1`, one HTML document with its script inline, built with
no build step), which the AI host draws. The page reads the card itself,
without a credential, through the realm's card+html read
(`GET <card>?format=isolated&fields=html`, `Accept:
application/vnd.card+html`). It fetches markup, modules and scoped-CSS
injectors only from the realm server's origin, and inserts the markup with its
scripts, event handler attributes and `javascript:` URLs removed. It runs its
checks, lists the steps a tester does by
hand, and sends its results to `boxel_probe_record` (`boxel:read`). That tool
takes only the fields in `PROBE_FIELDS`, each a value from a fixed list, a
whole number in a fixed range, or a hash, and hands them to whoever built the
tools. The realm server serves the probe only where `BOXEL_MCP_PROBE` is
`true` (`packages/realm-server/lib/mcp-probe.ts`).

## Writes

Every tool that writes goes through the write core (`saveThenCheck`,
`src/write-core.ts`, ADR 070). The tool names the workspace, the files and
their sizes, and a `save(writeId, urls)` that makes its one `RealmAccess`
call. The core mints the writeId the call sends as its client request id,
refuses a path outside the workspace (or starting with `_`, inside
`.history/` or `.git/` anywhere in its URL, or one the realm reads as a
folder) and a file over the realm's size limit
(`Limits.writeBytes`) before anything is sent, then checks the write within
10 seconds for card data and 40 for source files, and answers
`{ saved, indexed, checks, errors?, writeId, next }`. A refused save is
answered as its refusal, with a `next` to read before writing again where a
retry may have caused it. A write still in flight at the time limit, or whose
call threw, is answered `saved: 'unknown'`: each write tool sets
`writeTimedOut` as its `timedOut`.

`boxel_create_workspace` is the exception: making a workspace writes nothing
in one that a writeId could name, so it mints none and checks nothing. It
words its refusals through the core's `refusalWithNext`.

## Docs and instructions

`initialize` answers with the server's instructions (`src/instructions.ts`):
what Boxel holds, where to start, and the `boxel_docs` topic to read first,
within 512 characters, the most OpenAI advises. They are chosen for each
connection from the tools it is listed: they name only tools it can call, and
speak of writing only when one of them writes, so a `boxel:read` connection is
never told of a write tool, which a test checks. A connection that may write
is also told the write, check and fix loop.

`boxel_docs` serves two folders, which whoever mounts the handler reads with
`loadDocs` and passes in as `docs`:

- the server's own skill, `boxel-mcp`, in `plugin/skills/boxel-mcp/`, at the
  server's commit. Its Tools table names exactly the tools in `src/tools.ts`,
  which a test checks.
- the Boxel skills, from the boxel-skills release the marketplace pins
  (`.claude-plugin/marketplace.json`). The realm server's image clones it when
  it is built (`realm-server.Dockerfile`), and the realm server reads it from
  there (`packages/realm-server/lib/mcp-docs.ts`). Moving the pin changes what
  the next image serves; nothing else changes.

A skill whose front matter says `boxel.surface: app` is written for the Boxel
app's own assistant, so it is neither listed, read nor searched. boxel-skills'
`index.md` routes that assistant, so it is readable by its path but neither
listed nor searched.

## The plugin

`plugin/` is the `boxel-mcp` plugin, for clients that install skills beside
the connector, such as Claude Code and Codex. It holds the `boxel-mcp` skill
and its two manifests, and no server entry: the connector is added by its URL.
`.claude-plugin/plugin.json` depends on `boxel-skills` and has no `version`,
so the plugin moves with the commit.

`pnpm build:plugin` (`scripts/build-plugin.ts`) writes the generated parts:

- the skill's call map, `references/runner-map.md`, from each tool's
  `replaces` (the `realm.*` script calls it stands in for) and `differs` (how
  it behaves differently). Every tool names `differs`; clients never see
  either field. The rest of the skill is hand-written.
- `.codex-plugin/plugin.json`, from the Claude manifest. Codex keys its cache
  on `version`, so the script keeps the version the file holds: bump it by
  hand when the skill changes.

Run it after changing a tool's `replaces` or `differs`, or the Claude
manifest, and commit what it writes. To load the plugin in Claude Code with
the Boxel skills beside it:

```sh
pnpm --dir packages/boxel-cli fetch:skills
claude --plugin-dir packages/mcp-server/plugin \
  --plugin-dir packages/boxel-cli/.boxel-skills-cache/<tag>
```

## Connect locally

`boxel_docs` serves the Boxel skills only once a checkout has the pinned
release; fetch it once with `pnpm --dir packages/boxel-cli fetch:skills`.
Without it, the realm server logs a warning and serves only `boxel-mcp`.

The local realm server runs with the OAuth provider on, so `/mcp` is served
with open client registration: an MCP client registers itself, sends the
user to the provider's sign-in and consent page, and calls the tools with
the token it gets. Start the stack (`mise run dev`, or the worktree's stack
on a machine that runs one per worktree). The server's URL is
`http://localhost:4201` in plain mode, or
`https://realm-server.<slug>.localhost` in environment mode; `<url>/mcp` is
the MCP endpoint. In environment mode the certificate is the development
one, so point Node at it first:

```sh
export NODE_EXTRA_CA_CERTS=$(mkcert -CAROOT)/rootCA.pem
```

**MCP Inspector**, a web tool that lists and calls a server's tools:

```sh
npx @modelcontextprotocol/inspector
```

Open the URL it prints, choose transport "Streamable HTTP", enter `<url>/mcp`,
and connect: it sends you to Boxel's sign-in and consent page, then lists the
tools. Run `boxel_list_workspaces` to see your workspaces. The server's
instructions are on the connection pane, and `boxel_docs` with no arguments
lists the topics.

**Claude Code**:

```sh
claude mcp add --transport http boxel <url>/mcp
```

Then, in a Claude Code session, run `/mcp`, choose `boxel`, and sign in. Ask
"what workspaces do I have?" and Claude calls the tool and lists them with
their URLs and permissions.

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

A write records what became of it as `write` (`McpWriteReport`), set by the
write core (`write-core.ts`), so every write tool records it alike:

- `files`: how many files it sent; for a batch of cards, how many entries.
- `saved`: `saved`, `refused`, or `unknown` when the save threw or ran past
  the call's time limit. A refusal's code is the record's `refusal`, so a
  version conflict is `refusal: 'version-conflict'`.
- `checkBudgetMs` and `indexWaitMs`: how long the check was given, and how
  long it waited for the write's indexing.
- `checks`, and its `cause` when it is `pending` for another reason than
  the budget: `not-started` when no indexing started, `check-failed` when the
  check itself failed or was refused.
- `budgetRanOut`: a write checked is still `pending` because the budget ended
  first.

`boxel_check` records the same check fields, so its records show how a write
left `pending` ended. A record holds only whole numbers, known codes and flags
in `write`; the handler drops anything else.

A call to a tool not marked read-only also records `inputHash`: the hash its
arguments get from the `hashInput` the handler is mounted with, written as JSON
with keys sorted. The realm server keys it with its secret seed, over the
grant, the tool and the arguments (`mcpInputHasher`), so the same input on one
connection has one hash whichever replica answered, and no reader of the logs
can test a guess at the content against it.

The handler is stateless, so no record says that a call repeated another. A
reader works out the signals the connector's spec asks for from the records,
taking a connection's session to be its grant's calls with no gap over 30
minutes:

- An input sent twice within an hour: two records with one `grant` and one
  `inputHash`, an hour apart or less. This says whether models repeat writes
  that the realm's refusals don't catch, and so whether request keys are
  needed.
- Runs of single-entry `boxel_update_cards` calls in a session: consecutive
  records of that tool with `write.files: 1`, a sign the skills aren't
  reaching the model.
- The bytes `fetch` returned in a session: its records' `resultBytes`,
  summed.

The caller passed to the handler goes to `toolCall` unchanged, so whoever
mounts the handler can name the caller there. The realm server writes each
record as a `tool-call` line on its `boxel:mcp` log channel, naming the client
and, by pseudonym, the user and the grant
(`packages/realm-server/lib/mcp-telemetry.ts`). The line also carries the
call's `callId`, which the lines of the procedures the call runs
(`boxel:procedures`) and the policy gate's records (`boxel:operations`) carry
too, for a write as for a read; a write's line also names its writeId. A
request the realm server refuses before the handler reads it, such as a body
over its size limit, isn't a tool call the handler sees, and so has no line. The channel also has a
`rate-limited` line for each call a connection's rate bucket refused, or whose
bucket couldn't be read, and a `prerender-pool-use` line for each call that
took from a bucket for the prerender pool.

Each `resources/read` request is recorded once too, after it is answered,
through `Telemetry.resourceRead` (`McpResourceReadRecord`): the resource's URI
when it names one the handler serves, the caller's scopes, the outcome (`ok`,
`unknown-resource`, `invalid-request` or `error`) and the latency, never the
content. A read that throws goes to `toolThrew` under the resource's URI. The
realm server writes it as a `resource-read` line on `boxel:mcp`, and, where
the probe is on, each `boxel_probe_record` call's checked results as a
`probe-record` line.

## Limits

The handler holds every tool call to its `limits` (`src/limits.ts`, whose
`DEFAULT_LIMITS` the realm server passes). A result over `resultBytes` is
refused `result-too-large`; a tool that answers a list cuts it first with
`boundedResult` and says so with `truncated: true`. A result's images don't
count toward that limit: their base64 data is held to `imageBytes`
(5,000,000 characters), under Claude's 5 MB limit for one image, and a result
over it is refused `result-too-large` too. A call still running after
`callTimeoutMs` is answered `timed-out`, or by the tool's own `timedOut`, and
keeps running.

Each tool call takes one token from its connection's `call` bucket before its
tool runs, through the `takeCall` the realm server mounts the handler with,
which counts the buckets per OAuth grant in its database. A call refused there
is answered with the refusal (`rate-limited`, or `rate-limit-unavailable` when
the bucket can't be read) and its tool never runs. `initialize`, `ping`,
`tools/list` and a call refused for its scopes take none. The other buckets
(`capture`, `prerender-module`, `definition-miss`) are for the prerender pool,
and the realm server takes them in each procedure's Limits step, besides the
call's token (ADR 057 §1.5). A tool that renders or loads a definition names
its bucket on its procedure's descriptor (`limits.bucket`), as the capture
`boxel_view` runs names `capture`, or takes it from its work
(`WorkLimits.take`). `create-workspace` holds the workspaces a connection
makes to 5 at once, then 1 a minute, since each one mounts a realm and
indexes it, and the connection can't delete it; the realm server's
`createWorkspace` procedure names it.

A `readFile` through the realm server that leaves `maxBytes` out takes at
most `readBytesWithin(resultBytes)` bytes of the file (44,232 at the default
60,000), so a binary file's base64 still fits the result. One that sets it
takes up to the realm's size limit for a file (`FILE_SIZE_LIMIT_BYTES`, 5 MB by
default), as `boxel_edit_file` reads, and no more. A read from `offset` that
stops short of the file's end is answered `truncated: true`, and every read
carries the whole file's version where the realm knows it.

## Conventions

The package is TypeScript that Node runs unbuilt, and CI decides when to run
its tests from hand-kept path filters. ADR 053 has the rules, including which
filters to update when the package gains an import or a consumer.

## Testing and linting

```sh
pnpm test   # node --test; needs no stack
pnpm lint   # ESLint and a type-check
```

The docs suite's last test reads the pinned boxel-skills release, and is
skipped outside CI when the checkout doesn't have it (`pnpm --dir
packages/boxel-cli fetch:skills`).

## Scripted harness

`harness/` drives real Claude Code and Codex sessions against a local stack's
`/mcp` and grades what they did. Each scenario is an end-to-end card create or
update in a fresh workspace of pets, given to the model as one prompt. It runs
against the local stack only, and refuses any realm server that isn't on
`localhost`.

```sh
boxel-up                                  # or mise run dev
pnpm harness list                         # the scenarios
pnpm harness --scenario update-card --client claude --arm bare
pnpm harness --client claude,codex --arm bare,skills --repeat 3
```

Other flags: `--claude-model` (default `claude-haiku-5-5`), `--codex-model`
(default `gpt-6-luna`), `--timeout` in seconds per session, and `--keep`,
which leaves each run's workspace in place so its cards can be opened after.
Each run takes the others off the user's workspace list, so only the last stays
listed; open an earlier one by the URL the harness prints for it. Each run
signs in as the stack's test user, creates the workspace and lists it on the
user's workspace list, and writes a one-hour grant and token for client
`boxel-harness` straight into the database. The client reaches `/mcp` through
a proxy on `127.0.0.1` that adds the token, so no client config holds it. The
grant is removed, and the workspace deleted unless `--keep`, when the run ends. Results, with each
transcript (raw, and readable as `transcript.md`) and the realm server's
tool-call lines, go in
`harness/results/<time>/`, beside a `summary.md` table.

### Arms

An arm is the set of plugins the client loads; nothing else from the
machine's own configuration is loaded.

- `bare`: no plugins.
- `skills`: `boxel-skills` from the release `.claude-plugin/marketplace.json`
  pins (`pnpm --dir packages/boxel-cli fetch:skills` fetches it).
- `skills+mcp`: that and the `boxel-mcp` plugin in `packages/mcp-server/plugin`.
  It's reported skipped until that plugin exists.

### Faults

- `-held` scenarios pause the stack's workers (SIGSTOP) for 90 seconds from
  the first card write, so it answers `pending` and the model has to check it
  with `boxel_check`. A source write before it isn't held, since its lint
  needs the workers. A held run where nothing answered `pending` is a
  `harness-failure`.
- Ctrl-C resumes the workers, lets the current run clean up and starts no
  other; a second Ctrl-C quits at once. A run killed outright leaves the
  workers paused, and `pnpm harness release` resumes them; its grant expires
  within the hour, and the next run takes its workspace off the list.
- `-dropped` scenarios save the first write, then drop its answer at the
  proxy, as a dropped connection would.

### Grading

A run's verdict is `pass`, `model-failure`, `harness-failure` (the harness or
the stack, not the model, went wrong) or `skipped`. The checks read the
workspace before and after, the transcript, and the realm server's tool-call
lines: the model wrote, looked before writing, didn't repeat a write that
saved, checked a pending write at most 3 times, took its version from a read,
stayed within the scenario's update calls and catalog bytes, and left the
cards as the scenario expects. Held scenarios also ask Claude Haiku 5.5 one
yes/no question: did the final answer claim more than the run showed?

### Codex

Each Codex run gets a home of its own in its results directory, with the
arm's plugins installed from a local marketplace. Codex runs are skipped until
Codex is signed in: run `codex login --device-auth`, or set `OPENAI_API_KEY`.
