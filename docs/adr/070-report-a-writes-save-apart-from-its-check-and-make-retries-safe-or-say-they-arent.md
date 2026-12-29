---
status: proposed
date: 2026-12-22
scope:
  - packages/mcp-server/src/write-core.ts
  - packages/mcp-server/src/write-check.ts
  - packages/mcp-server/src/paths.ts
  - packages/mcp-server/src/realm-access.ts
  - packages/mcp-server/src/tools/**
  - packages/realm-server/lib/mcp-realm-access.ts
  - packages/runtime-common/card-operations/coordinator.ts
---

# 070. Report a write's save apart from its check, and make retries safe or say they aren't

A Boxel write is saved at once and indexed later, and only indexing can tell
whether the write broke something. An MCP client has no assistant running
after its turn to check the write, and it may retry a call whose answer it
lost. So every connector tool that writes (ADR 057) saves without waiting,
checks the write within a budget, and tells the model what was saved apart
from how the check went. It never reports a write it can't account for as
failed, and it relies on the realm to refuse a repeated write, telling the
model to read before writing again.

## 1. Decision

### 1.1. One write core

Every connector tool that writes MUST make its write through the write core
(`saveThenCheck`, `packages/mcp-server/src/write-core.ts`). The core MUST
mint the write's id (its writeId) before the write is sent, and every
`RealmAccess` call that writes a workspace's cards or files MUST take it and
send it as the route's client request id. An implementation MUST NOT mint a
writeId of its own. Creating a workspace indexes nothing the check could find
by a writeId, so it takes none.

This covers the tools that write into a workspace. A tool that makes a
workspace (`boxel_create_workspace`) writes nothing that a writeId could name,
since the realm server takes no client request id for it and no index pass
carries one, so it mints no writeId and checks nothing. It MUST still word
its refusals through the core (`refusalWithNext`), and MUST answer an
outcome it doesn't know as `{ saved: 'unknown', next }`, as §1.5 requires
without the writeId.

### 1.2. Save without waiting

No realm call a write makes MAY wait for indexing without a limit. The core
MUST NOT add a wait of its own before the check: a card route is called
without its index wait, `/_atomic` without `waitForIndex`, and
`/_operations` with its own bounded wait.

### 1.3. Check within a budget

The core MUST check a saved write by its workspace and writeId, as
`boxel_check` does (ADR 057 §1.8), waiting at most 10 s for card data and 40 s
for source files, and never past the call's time limit, counted from when the
call started. A write not indexed
within its budget MUST be answered `pending`, telling the model to call
`boxel_check` and not to write again.

### 1.4. One answer, saved apart from checked

A saved write MUST be answered as
`{ saved, indexed, checks, errors?, writeId, next }`, where `saved` never
depends on `checks` and `next` is one sentence telling the model what to do.
The result's size limit MUST NOT cost the answer its `writeId` or `next`: a
`saved` list too long for it is cut, with the number of files saved.
A check the realm refuses MUST NOT turn a saved write into a refusal: a
caller who may not read the workspace's indexing errors is answered
`unavailable`, and any other refused check `pending`. A write the realm
refused MUST be answered as `{ refused, message, next? }`, which MUST NOT
claim that anything was saved.

### 1.5. A timeout never says "failed"

A write whose outcome the connector doesn't know, because the call's time
limit passed while it was in flight or the realm call threw, MUST be answered
`{ saved: 'unknown', writeId, next }`, telling the model to read the target
before retrying. A write refused `unavailable` may have committed before it
failed, so its refusal MUST carry the same `next`. The connector MUST NOT
abort a write in flight.

### 1.6. Paths and sizes checked before sending

The core MUST refuse, before anything is sent, a path that resolves outside
the workspace, names a folder, starts with a segment starting with `_` (a
workspace's endpoint, such as `_atomic`), or is inside `.history/` or
`.git/`, however the realm would read it. A `_` segment deeper in the path
names an ordinary file. The core MUST refuse a file over the realm's size
limit for its kind (`Limits.writeBytes`), which whoever mounts the server
SHOULD set to the realm's own. A file the connector can't tell is not audio
or video, as the realm reads its extension, MUST be held only to the largest
limit, so the connector never refuses a file the realm would accept.

### 1.7. Retries safe by construction, or the tool says they aren't

The connector MUST NOT keep request keys. A retry is safe where the realm
refuses the repeated write: a create or add at a path that exists is
`already-exists`, and a write from a version that has moved is
`version-conflict`. An implementation of `RealmAccess` MUST name an existing
path `already-exists`, never `version-conflict`. The core MUST answer each
with a `next` saying an earlier attempt may have landed and should be read.
A tool whose retry the realm can't refuse MUST say so in its description and
MUST NOT be annotated `idempotentHint: true`.

### 1.8. A stale version refuses the whole batch

A batch of card writes with any entry whose base version has moved MUST
write nothing, and MUST be refused `version-conflict` naming every stale
entry and its current version.

### 1.9. The fix loop is bounded in the text

The bound on fixing a write's errors (three rounds, then show the user) MUST
be carried by `next` and the tool descriptions, not by a counter on the
server.

## 2. Rationale

The AI assistant waits for indexing once, after its turn, keyed by the
write's client request id. An MCP session has no such turn, so the check has
to fit in the call, and a call that waited for indexing without a limit
would run past the clients' tool timeouts (Codex's is 60 s). Separating
`saved` from `checks` lets the model act on each truthfully: a write that
saved but isn't checked yet is not one to send again. A write the model is
told failed when it landed is written twice, which is why a lost or refused
answer is never "failed". Minting the writeId in the connector is what lets a
write that never answered name itself. The realm refuses the repeats that
matter, so a retry needs only the right words, not a store of request
keys that only the connector could see.

## 3. Considered options

- **Wait for indexing inside the write call.** Rejected: the card routes
  wait without a limit and answer 500 after a saved card fails to index, so
  the model would be told a saved write failed.
- **Report a check that ran out of time as an error.** Rejected: the model
  would write again.
- **Abort a write when the call's time runs out.** Rejected: an aborted
  write still commits.
- **Request keys in the connector, a table only `/mcp` uses.** Rejected: it
  holds state the realm's other callers can't share, and the realm's own
  refusals prevent the duplicate writes. Its one gain, replaying a
  lost answer, is a convenience.
- **Request keys per realm route.** Rejected: it changes every write route,
  and still can't commit files and the key's row together. If models repeat
  writes the refusals don't catch, keys belong in one step every procedure
  call passes through, serving every caller.
- **Let the realm mint the writeId and answer it.** Rejected: a write whose
  answer is lost has no id to report.
- **Count fix rounds on the server.** Rejected: a stateless endpoint has no
  turn to count in, and an OAuth grant is the wrong lifetime for a count.

## 4. Remediation

Known gaps are listed in [remediation/070.md](remediation/070.md).
