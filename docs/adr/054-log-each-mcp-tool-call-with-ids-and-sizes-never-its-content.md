---
status: proposed
date: 2026-12-04
scope:
  - packages/mcp-server/src/**
  - packages/realm-server/lib/mcp-telemetry.ts
  - packages/realm-server/handlers/handle-mcp.ts
  - packages/realm-server/lib/request-telemetry.ts
---

# 054. Log each MCP tool call with ids and sizes, never its content

Every tool call at `/mcp` is recorded once, as an event on the realm server's
`boxel:mcp` log channel, so an operator can trace a slow or failing call. A
tool's arguments and results carry the user's card and file content, and the
caller is a user acting through an OAuth grant. So what the record may hold is
fixed here: the tool, the outcome, timings, sizes and ids, with the caller
named only by pseudonym. The record never holds content, a token, or a value
from which either can be read back. The record's fields themselves are
documented in `packages/mcp-server/README.md`.

## 1. Decision

### 1.1. One record per tool call

The MCP server MUST record each `tools/call` request once, refused or not,
through its `telemetry` collaborator. A JSON-RPC batch, which the server
refuses whole before reading its messages, is not recorded. A failure in
telemetry MUST NOT change the answer a client gets.

### 1.2. No content

A record MUST NOT hold a tool's arguments or any part of its result. A request
key MUST be recorded only as a hash. A tool's input MAY be recorded as a hash
only when that hash is keyed with a secret held by the server alone, and is
computed over the caller's grant as well as the input, so that no reader of
the logs can test a guess at the content against it, or tell that two users
sent the same input. A string a tool reports for the record,
such as a writeId or a refusal code, MUST be recorded only when it is shaped
like an id, and a tool MUST NOT report an id that contains its request key
unhashed. An unknown tool's name MUST be recorded only when it is shaped like
a tool name.

One tool is excepted while it exists: `boxel_probe_record`, which the MCP
probe's page calls with what an AI host's sandbox allowed. Its `probe-record`
line MAY hold the tool's arguments, because the tool refuses any argument
outside a fixed vocabulary: a value from a fixed list, a whole number, or a
16-character hash the page computes of its own frame's origin. That origin is
chosen by the AI host and carries nothing a user wrote. The exception ends
when the probe is removed.

### 1.3. The caller only by pseudonym

The `boxel:mcp` line MUST name the user and the grant only by `pseudonym()`,
and the client as `clientIdForLogs` names it. It MUST NOT name a token, a
Matrix ID, a user ID or a grant ID.

### 1.4. No `/mcp` body in Sentry

A Sentry event raised during a request to `/mcp` MUST NOT carry the request's
body. The rest of the request's context follows the rules for other routes,
including ADR 021 §1.7's rule on the caller's address.

## 2. Rationale

Logs and Sentry are read by more people than a user's workspace, and kept
longer. Card content in them would be readable outside the realm's
permissions. The OAuth provider treats the same callers alike: it stores its
secrets only as hashes (ADR 021 §1.2) and names a network in a log line only by
pseudonym (ADR 021 §1.7).

The record is built where the call is answered (`packages/mcp-server`), the
only place that knows the outcome and what the tool reported. That place is
also where tools are written, by many hands, over time. So the checks in §1.2
sit at that boundary instead of in each tool. One careless writeId, such as
`w_<key>`, would otherwise put a raw request key on every line.

A batch is refused before its messages are read so that a large one can't
hold the process, and no tool runs for it. Recording each
`tools/call` in it would mean reading it anyway, and could put tens of
thousands of lines in the log for one request. The request log still records
its `400`.

`/mcp`'s body is dropped from Sentry because the body is what carries content.
Its headers and query carry none, and they are what diagnoses a client that
sends the wrong `Accept` or `Content-Type`.

## 3. Considered options

- **Ids, sizes and outcomes only, checked where the call is answered
  (chosen).**
- **Log arguments with content redacted.** No redactor can tell content from
  ids in an arbitrary tool's arguments, and a miss is a leak.
- **Build the line in the realm server from the request and response.** It
  would have to parse JSON-RPC again, couldn't tell a tool's refusal from a
  success, and couldn't see a writeId. It would also break ADR 053 §1.2, which
  keeps the MCP server's logging behind its collaborators.
- **Trust each tool to report safe strings.** That holds only as long as every
  future tool's author remembers to.
- **A keyed hash (HMAC) of the request key, like the provider's network
  pseudonym.** A request key is random, so a plain hash can't be reversed
  by guessing. A key is needed only for values a reader could guess, such as
  networks, whose small number lets anyone hash them all.
- **A plain hash of a tool's input, like the request key's.** Card content
  can be guessed: a reader who guesses most of an edit, such as a field set to
  `true`, could confirm the guess from the logs. So an input is hashed with
  a key (§1.2).
- **Flag a repeated input on the record.** The server is stateless and any
  replica answers any call, so no process sees every call of a connection; a
  flag set from one process's memory would miss the repeats that matter. The
  repeat is found when the records are read, by their input hashes.
- **Keep only the method and path for `/mcp` in Sentry, like the proxy
  routes.** That also drops the headers ADR 021 §1.7's rule deliberately
  keeps, and with them the evidence for a misconfigured client.

## 4. Sources

- ADR 021 §1.2 and §1.7, and ADR 053 §1.2.
- #7969, which keeps callers' addresses out of Sentry on the OAuth and MCP
  routes, and #8016, which adds the `boxel:mcp` channel.
- `packages/mcp-server/src/handler.ts`, `packages/realm-server/lib/mcp-telemetry.ts`,
  `packages/realm-server/lib/request-telemetry.ts` (`keepsNoBody`).

## 5. Remediation

Known gaps are listed in [remediation/054.md](remediation/054.md).
