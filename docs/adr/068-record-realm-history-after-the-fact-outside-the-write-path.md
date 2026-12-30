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
  - packages/realm-server/realm-procedures/procedures/delete-realm.ts
  - packages/realm-server/scripts/scan-deployed-realms.sh
  - packages/realm-server/scripts/start-staging.sh
  - packages/realm-server/scripts/start-production.sh
  - packages/realm-server/scripts/migrate-index-to-workspace.ts
  - packages/realm-server/scripts/setup-submission-realm.sh
  - packages/runtime-common/content-hash.ts
  - packages/runtime-common/card-operations/read-history.ts
---

# 068. Record realm history after the fact, outside the write path

A realm's revision history is derived from its files after each write lands
on disk. It is never committed inside the write. The write path only appends
a change event to a journal in Postgres, on the transaction that updates
file meta. realm-historian, a service with no API, turns the journal
into revisions in one git repo per realm (ADR 034). The realm server reads
those repos directly. A realm-historian outage never blocks or fails a write;
it delays history, and loses the versions overwritten while it lasts. This
ADR fixes that split, the rules that keep recording exactly-once when it runs
after the fact on a shared file system, and what capture accepts it can't
keep or can't tell apart.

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
create-realm, the deploy's rsync and a script that edits realms on disk, MUST
append a `scan` event when it finishes.

These rules apply to a realm that records history. A realm records only when
its `realm_history_state.enabled` is true and it isn't published, and the
journal's insert decides that on the write's own transaction, so a write to
any other realm appends nothing. A realm server MAY turn its journal off for
every realm (`REALM_HISTORY_JOURNAL=off`). A realm whose recording is turned
on when it is created MUST have it turned on in the transaction that
registers it, so that its creator's `scan` event is appended. Which realms
record by default is a rollout setting, not part of this ADR.

### 1.3. realm-historian owns history and has no API

Code outside `@cardstack/realm-historian` MUST NOT write a history repo
(ADR 034 §1.7), realm-historian's state in Postgres (cursors, path state and
leases), or delete a change event. realm-historian MUST NOT delete an event
of a realm that records until that realm's cursor has passed it.
realm-historian MUST NOT serve any endpoint
but its health check. The realm server and realm-historian MUST NOT call each
other: they share only Postgres and the file system. The realm server MUST
read revisions from the repos through the package's reader, and recording
status from the journal and realm-historian's state.

### 1.4. An outage never blocks a write

A realm-historian outage MUST NOT block or fail a write. History operations
MUST keep answering from what has been recorded, and MUST report the
unrecorded writes under the requested path as pending. A restarted
realm-historian MUST resume from each realm's cursor.

### 1.5. Capture when the event is consumed

realm-historian MUST read only events below the visibility horizon, the
oldest transaction still in progress. It MUST read each changed path from
disk when it consumes the path's event, not when the revision's group closes.
For an appended change it MUST read the file only up to the event's `size`.
When a path that its event added or modified reads as missing, the recorder
MUST make the file system revalidate the path's parent directory, for example
by opening it, and read the path again before it records the path as absent.
It MUST NOT rely on waiting out the client's cache, whose lifetime the mount
decides (§4).
When opening, reading or checking a path fails with `ESTALE`, because another
client renamed a newer file over it, the recorder MUST open the path and read
it again rather than stall the realm. When every attempt fails that way, it
MUST record the path as superseded, since a newer write replaced it (§4).
When no newer event for the path comes within the maximum group age, it MUST
read the path again and record those bytes as `Unattributed changes`, as for
any other mismatch, and MUST leave the path as recorded if that read fails
the same way, never record it as absent.
It MUST check the captured bytes against the event's `content-hash.ts`
fingerprint. When they don't match and a newer event for the path exists, it
MUST record the path as superseded, never under the earlier write's author.
When they don't match and no newer event exists, it MUST wait up to the
maximum group age for one, then record the path as superseded and the bytes
on disk as `Unattributed changes` by `boxel-system`. The check MAY rely on
that fingerprint alone (§2.3).

### 1.6. Exactly once across overlapping tasks

A task MUST NOT start recording a realm without holding the Postgres lease of
the realm's shard. A cursor update MUST check the lease in its own
transaction, with one exception: restoring a stalled realm's repo from a
backup MAY move its cursor back without the lease, since no recorder moves a
stalled realm's cursor. The task that holds the realm's shard MUST then read
the realm's events again from the restored cursor before it hands the realm
any later event. A task that loses its lease can still move HEAD with a
`git update-ref` it had started. The compare-and-swap (ADR 034 §1.1) and the
HEAD check below make that safe. Before every commit, the recorder MUST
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

### 1.8. Reconciliation records what no event covers

realm-historian MUST run a reconcile pass, which compares `realm_file_meta`
with the paths recorded at HEAD, at startup and every few minutes. It MUST
run a full sweep, which compares the realm directory with HEAD, daily and on
request. Both MUST record a difference as a revision by `boxel-system`, and
MUST leave out a path that has an unrecorded event. The reconcile pass MUST
record a difference only when the disk agrees with `realm_file_meta`, and
MUST leave any other to the sweep. The sweep MUST record every difference it
finds. The reconcile pass catches a lost journal event. Only the
sweep catches a change that bypassed `realm_file_meta`, such as an edit on
disk or a write whose process died before its file-meta transaction.

## 2. Rationale

### 2.1. A commit inside the write costs too much

A November 2026 prototype committed each revision inside the write. A
single-card autosave cost 89 ms p50 and 174 ms p95 on local SSD, about 20
durable syncs per commit, before any EFS round trip. The budget was +50 ms
p95 per write. Each commit also took a lock across replicas, which serialized
writes. Recorded after the fact, history costs a write one insert on the
file-meta transaction.

With disk as the source of truth, history never blocks a write and never
leaves one with an unknown outcome. An outage, a stalled realm or a slow EFS
shows up as recording lag, which the journal's pending list makes visible to
readers. It also costs content: capture reads a path when its event is
consumed, so a version that a later write replaced in the meantime is lost
(§4). Its write is still recorded, attributed, as superseded with
`(content not kept)`, and history then shows who wrote what and when, without
the overwritten bytes. That loss is accepted in exchange for a write path that
history can't slow or fail. The journal append shares the file-meta transaction
so that reconciliation never sees a file-meta change whose event is still on
its way. It runs under a savepoint so that a journal fault costs only
attribution: reconciliation records the change unattributed.

realm-historian has no API because the realm server needs nothing from it at
read time. The repos are on the same file system and only realm-historian
writes them, so reads need no cross-host lock and keep working through an
outage. The realm server stays the only authorization point for history.

### 2.2. Recording after the fact holds up on EFS

Recording after the fact rests on three properties of a shared NFS file
system: a file opened after its event shows that write or a later one, unless
the client has cached the path as missing or another client renames a file
over it while it is read (§4), a reader survives a repack on
another host, and a task that has lost its lease can't record an event twice. In December 2026 they were tested on staging,
with realm-historian and the realm server on separate hosts sharing EFS. The
mounts were NFS 4.1 through the EFS TLS helper with no attribute-cache
options, so the kernel defaults applied (`acregmin` 3 s, `acdirmin` 30 s,
`acdirmax` 60 s, `lookupcache=all`), with git 2.56.1.

- **Close-to-open.** Every captured file matched the bytes written, with no
  torn read and no unattributed revision. No run recreated a path soon after
  its deletion, the case a cached missing entry affects.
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
sweep or after a crash (#8541).

### 2.3. The capture check's accepted limits

Capture checks each path's bytes against the `content-hash.ts` fingerprint in
its event, which is MD5 of the whole file up to 5 MB, and of bounded reads of
its head and tail above that. Bytes that a newer write left can pass that
check, and are then recorded as the earlier write's, in two cases. The newer
content is an MD5 second preimage of the earlier content. Or, above 5 MB, the
newer write changes only the unread middle of the file without changing its
length, and lands before capture. The second case needs a same-length edit
inside a large audio or video file. Luke Melia judged both too rare to guard
against, and accepted the risk with no code change, in December 2026. The
accepted risk includes a writer who causes either case on purpose: someone
with write access changing the middle of a large file another user just
wrote, keeping its length, or getting another user to write one file of an
MD5 colliding pair they prepared, then writing the other before capture.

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
  bytes, so no version would be lost to an outage, a stalled realm or a long
  transaction holding back the visibility horizon, however long it lasted.
  Every write would pay to insert its bytes, up to the 50 MB file limit, on
  the transaction that §2.1 keeps to one small insert, and the journal would
  hold every version until it was recorded. Reading from disk at consume time
  keeps writes and the journal small, at the cost of the versions overwritten
  while capture is behind, which are still recorded as having happened.
- **Reading files when a group closes.** The window in which a newer write
  can replace a path before capture would widen from under a second to the
  quiet period or longer.
- **A stronger capture check.** The event could carry a SHA-256 of each
  changed path's bytes, or `content-hash.ts` could move to SHA-256. Hashing a
  whole 50 MB file is the stall `content-hash.ts` samples to avoid, and moving
  it reaches file meta, ETags, upload dedupe and previews. Rejected for a risk
  judged too rare (§2.3).

## 4. Consequences

While realm-historian is down or a realm is stalled, only the last version of
each path written in that time is kept. A long transaction anywhere on the
database holds back the visibility horizon and has the same effect for its
duration. The journal keeps every event of a recording realm until it is
recorded (§1.3), so it grows without bound until recording resumes.

On NFS with the default `lookupcache=all`, a path that the client found
missing can read as missing again for up to the parent directory's
attribute-cache lifetime, 30–60 s, even after it is recreated. Capturing a
deletion opens the missing path, so undoing a deletion or reverting to before
it within that time can read as absent. A reviewer showed with a simulated
stale read in a recorder test, not on an NFS mount, that the write is then
recorded as superseded with `(content not kept)`, and its content only later
as `Unattributed changes` by `boxel-system`, possibly not until the daily
sweep. The recorder fixes this itself (§1.5), so the ADR places no
requirement on how a deployment mounts its file system. Requiring
`lookupcache=positive` on every mount was considered; it would put a
correctness rule in each deployment's infrastructure, outside the code and
its tests.

A read of an open file fails with `ESTALE` once another NFS client renames a
newer file over it, and the open, or the stat after it, can fail the same
way. In Gate 2's staging load runs in December 2026, an unhandled `ESTALE`
stalled 3 of 6 recorded realms with contended writes to one path, and 4 of 6
without them: under live load, while capturing a backlog after an outage,
and minutes after maintenance. A stalled realm recorded nothing until someone
reset it. Capture reads such a path again (§1.5), which shows the newer write
or a later one, so the earlier write is recorded as superseded and the newer
one from its own event. A sweep that meets the same leaves the path as
recorded, for its event or the next sweep.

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
- #8541, the fault-injection tests for the other recording themes, the
  append tests among them.
- #6825–#6837, the Deck stack with `deckd`, kept unmerged as reference
  material; #6834 commits every save to history.
- Luke Melia, December 2026: the capture fingerprint risk accepted.
- Gate 2's staging load runs, December 2026: the realms `ESTALE` stalled.

## 6. Remediation

Known gaps are listed in [remediation/068.md](remediation/068.md).
