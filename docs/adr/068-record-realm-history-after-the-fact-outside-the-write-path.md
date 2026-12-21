---
status: proposed
date: 2026-12-21
scope:
  - packages/runtime-common/realm.ts
  - packages/runtime-common/realm-history.ts
  - packages/runtime-common/realm-history-status.ts
  - packages/postgres/change-journal.ts
  - packages/postgres/migrations/*realm-change*
  - packages/postgres/migrations/*realm-history*
  - packages/realm-historian/**
  - packages/realm-server/handlers/create-realm.ts
  - packages/realm-server/handlers/handle-delete-realm.ts
  - packages/realm-server/scripts/scan-deployed-realms.sh
---

# 068. Record realm history after the fact, outside the write path

A realm's revision history is derived from its files after each write lands
on disk. It is never committed inside the write. The write path only appends
a change event to a journal in Postgres, on the transaction that updates
file meta. realm-historian, a service with no API, turns the journal
into revisions in one git repo per realm (ADR 034). The realm server reads
those repos directly. A realm-historian outage delays history and never
blocks or fails a write. This ADR fixes that split, the rules that keep
recording exactly-once when it runs after the fact on a shared file system,
and the capture check's accepted limits.

## 1. Decision

### 1.1. The realm directory is the source of truth

A realm's files on disk MUST be the source of truth for its content. History
MUST be derived from those files after a write lands. The write path MUST NOT
commit a revision, wait for one, or call realm-historian.

### 1.2. One change event per write, on the file-meta transaction

After a write's files are on disk, the realm server MUST append one change
event for the write, on the transaction that updates `realm_file_meta`,
through `withChangeEvent` in `packages/runtime-common/realm-history.ts`. The
append MUST run under a savepoint. A failed append MUST roll back only the
event, and the write and its file meta MUST still commit. A write that fails
partway MUST still append an event for the paths that landed, marked
`partial`. Every realm primitive that changes a realm's files MUST append an
event. A writer that changes a realm's files from outside the realm, such as
create-realm and the deploy's rsync, MUST append a `scan` event when it
finishes.

### 1.3. realm-historian owns history and has no API

Code outside `@cardstack/realm-historian` MUST NOT write a history repo
(ADR 034 §1.7), realm-historian's state in Postgres (cursors, path state and
leases), or delete a change event. realm-historian MUST NOT serve any endpoint
but its health check. The realm server and realm-historian MUST NOT call each
other: they share only Postgres and the file system. The realm server MUST
read revisions from the repos through the package's reader, and recording
status from the journal and realm-historian's state.

### 1.4. An outage delays history and nothing else

A realm-historian outage MUST NOT block or fail a write. History operations
MUST keep answering from what has been recorded, and MUST report the
unrecorded writes under the requested path as pending. A restarted
realm-historian MUST resume from each realm's cursor.

### 1.5. Capture when the event is consumed

realm-historian MUST read only events below the visibility horizon, the
oldest transaction still in progress. It MUST read each changed path from
disk when it consumes the path's event, not when the revision's group closes.
For an appended change it MUST read the file only up to the event's `size`.
It MUST check the captured bytes against the event's `content-hash.ts`
fingerprint. When they don't match and a newer event for the path exists, it
MUST record the path as superseded, never under the earlier write's author.
The check MAY rely on that fingerprint alone (§2.3).

### 1.6. Exactly once across overlapping tasks

Only the holder of a Postgres lease MUST record a realm. A cursor update MUST
check the lease in its own transaction. Before every commit, the recorder MUST
compare HEAD with the HEAD it last committed or read. When HEAD has moved, it
MUST skip the events that the new revisions' `Boxel-Journal-Seq` trailers
cover. On SIGTERM a task MUST finish its commit in progress, release its lease
and exit.

### 1.7. One realm-historian per realm server deployment

Each realm server's deployment MUST run its own realm-historian, with its own
history root on that deployment's file system. History MUST NOT cross realm
servers (ADR 004 §1.7). realm-historian MUST NOT need more than Postgres, a
POSIX file system and the `git` executable, and MUST NOT call a cloud
service's API (ADR 003).

## 2. Rationale

### 2.1. A commit inside the write costs too much

A November 2026 prototype committed each revision inside the write. A
single-card autosave cost 89 ms p50 and 174 ms p95 on local SSD, about 20
durable syncs per commit, before any EFS round trip. The budget was +50 ms
p95 per write. Each commit also took a lock across replicas, which serialized
writes. Recorded after the fact, history costs a write one insert on the
file-meta transaction.

With disk as the source of truth, history can only fall behind, never block.
An outage, a stalled realm or a slow EFS shows up as recording lag, which the
journal's pending list makes visible to readers. History never leaves a write
with an unknown outcome. The journal append shares the file-meta transaction
so that reconciliation never sees a file-meta change whose event is still on
its way. It runs under a savepoint so that a journal fault costs only
attribution: reconciliation records the change unattributed.

realm-historian has no API because the realm server needs nothing from it at
read time. The repos are on the same file system and only realm-historian
writes them, so reads need no cross-host lock and keep working through an
outage. The realm server stays the only authorization point for history.

### 2.2. Recording after the fact holds up on EFS

Recording after the fact rests on three properties of a shared NFS file
system: a file opened after its event shows that write or a later one, a
reader survives a repack on another host, and a task that has lost its lease
can't record an event twice. In December 2026 they were tested on staging,
with realm-historian and the realm server on separate hosts sharing EFS. The
mounts were NFS 4.1 through the EFS TLS helper with no attribute-cache
options, so the kernel defaults applied (`acregmin` 3 s, `acdirmin` 30 s,
`acdirmax` 60 s, `lookupcache=all`), with git 2.56.1.

- **Close-to-open.** Every captured file matched the bytes written, with no
  torn read and no unattributed revision.
- **Repacks.** Readers on other hosts saw zero read errors through ordinary
  maintenance passes and three manual `git repack -a -d` runs. One ran while
  two long-lived `git cat-file --batch` readers held the deleted packs open.
  Deleting replaced packs one pass later isn't needed.
- **Overlapping tasks.** The lease holder was paused mid-commit, twice, and
  every `Boxel-Journal-Seq` was covered exactly once. In one case the paused
  task's `git update-ref` child moved HEAD after the task lost its lease. The
  new holder's HEAD check skipped the event that commit covered (§1.6).
- **Shutdown.** Under ECS's init process, SIGTERM released the lease, and the
  next task held it 7–9 s later.

The realm-server suite crashes realm-historian before each recording step and
checks that every event is covered exactly once, including a crash between
moving HEAD and moving the cursor (#8253).

Appends couldn't be tested on staging, because boxel-cli has no append
command. Fault-injection tests cover them in process, each with a second
writer's append landing after the event and before capture. Below the size
threshold, the revision holds only the first `size` bytes. Above it, each
revision is a size-only entry with its own write's size and fingerprint. A
file that crosses the threshold is stored as a blob, then as a size-only
entry. They don't cover appends through the HTTP API, several appends folded
into one revision, an append and a write to one file in one batch,
supersession of an appended path, the real 5 MB threshold, or appends during a
sweep or after a crash. **Pending:** those tests are not merged yet, and
their PR goes in Sources when it opens.

### 2.3. The capture check's accepted limits

Capture checks each path's bytes against the `content-hash.ts` fingerprint in
its event, which is MD5 of the whole file up to 5 MB, and of bounded reads of
its head and tail above that. Bytes that a newer write left can pass that
check, and are then recorded as the earlier write's, in two cases. The newer
content is an MD5 second preimage of the earlier content. Or, above 5 MB, the
newer write changes only the unread middle of the file without changing its
length, and lands before capture. The second case needs a same-length edit
inside a large audio or video file. Luke Melia judged both too rare to guard
against, and accepted the risk with no code change, in December 2026.

## 3. Considered options

- **Record after the fact, from a journal, in a separate service (chosen).**
- **Commit each revision inside the write, history first.** Disk would be a
  materialization of HEAD, and every write would wait for its revision. It
  missed the latency budget by more than 3× at p95 before any EFS round trip
  (§2.1), serialized writes on a lock across replicas, and needed recovery for
  writes whose commit outcome was unknown.
- **A history daemon as a sidecar in the realm-server task.** Deck's `deckd`,
  a Rust daemon over jj-lib, would have committed revisions over localhost
  (#6834). A write would still wait on it, and while it was down writes would
  fail or end with an unknown outcome and history reads would fail. It would
  also have tied the repo format to a pre-1.0 library.
- **realm-historian with a read API.** History reads would depend on
  realm-historian being up, and realm-historian would become a second
  authorization point. EBS for the repos was rejected for the same reason: a
  volume attached to one Fargate task can't be read by the realm server.
- **File content in change events.** The journal would carry every write's
  bytes. Reading from disk at consume time keeps the journal small, and a
  write overwritten before capture is still recorded as having happened,
  with `(content not kept)`.
- **Reading files when a group closes.** The window in which a newer write
  can replace a path before capture would widen from under a second to the
  quiet period or longer.
- **A stronger capture check.** The event could carry a SHA-256 of each
  changed path's bytes, or `content-hash.ts` could move to SHA-256. Hashing a
  whole 50 MB file is the stall `content-hash.ts` samples to avoid, and moving
  it reaches file meta, ETags, upload dedupe and previews. Rejected for a risk
  judged too rare (§2.3).

## 4. Consequences

A reader on another host can see a new HEAD before the objects it names. On
staging this happened twice in 1,324 rounds, 0.3–0.4 s after the commit, and
the next read 7 s later was clean. realm-historian makes each object durable
before moving HEAD, so it never happens on one host. The likely cause is the
reader's cached directory attributes for new `objects/xx/` fan-out
directories, which is unconfirmed. A history read right after a save can
therefore fail until the reader retries a missing object reachable from the
HEAD it just read, or the writer writes each commit as one pack, which would
amend ADR 034 §1.7.

## 5. Sources

- `packages/runtime-common/realm-history.ts` (`withChangeEvent`), the
  savepoint and what a journal failure does to a write.
- `packages/runtime-common/realm.ts` (`#persistWriteOutcome`), where a write
  appends its event.
- `packages/postgres/change-journal.ts`, the journal insert and its wakeup.
- `packages/realm-historian/src/recorder.ts`, the capture check and the HEAD
  check, and `packages/realm-historian/src/health.ts`, its one endpoint.
- #8253, the crash-at-every-step tests and
  `packages/realm-server/tests/helpers/realm-history-faults.ts`.
- #6825–#6837, the Deck stack with `deckd`, kept unmerged as reference
  material; #6834 commits every save to history.
- Luke Melia, December 2026: the capture fingerprint risk accepted.

## 6. Remediation

Known gaps are listed in [remediation/068.md](remediation/068.md).
