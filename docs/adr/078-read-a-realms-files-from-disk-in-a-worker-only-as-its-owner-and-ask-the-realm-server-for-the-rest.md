---
status: proposed
date: 2026-12-30
scope:
  - packages/realm-server/lib/disk-reader.ts
  - packages/realm-server/worker.ts
  - packages/realm-server/worker-manager.ts
  - packages/realm-server/scripts/start-worker-*.sh
  - packages/runtime-common/tasks/shadow-index.ts
  - packages/runtime-common/index-runner/linked-card-reader.ts
  - packages/runtime-common/shadow-index/check-rows.ts
---

# 078. Read a realm's files from disk in a worker only as its owner, and ask the realm server for the rest

The Node indexer spends most of a card's time reading the card's file, which it
asks the realm server for. A worker that has the realms' volume mounted reads the
file there instead. That read skips the realm server, which checks who is
asking and knows what other hosts just wrote, so this ADR limits who may read
that way and what the disk's answer is taken for.

## 1. Decision

### 1.1. Only as the realm's owner

A worker MUST read a realm's files from disk only for work it does as that
realm's owner. It MUST NOT serve what it reads there to a caller, and MUST read
the files of any other realm, such as one a card links to, through the realm
server.

The realm server refuses to serve an archived realm. So a worker MUST check
that a realm isn't archived before each batch of files it reads from disk, and
MUST NOT read the batch there if it is.

### 1.2. The volume is read-only

A worker's mount of the realms' volume MUST be read-only. A worker writes to a
realm through the realm server.

### 1.3. The disk only ever says that a file is there

A file that the disk doesn't have, or that is replaced each time it is read
there, MUST be asked of the realm server, whose answer decides. A worker without
the volume MUST work as one that has it, only slower.

### 1.4. A disk that doesn't work is an error

A read from disk MUST time out, counting the wait for its turn (ADR 071 §1.1).
A read that times out or fails MUST NOT be asked of the realm server instead. A
job whose read times out MUST fail rather than wait again for its next file.

### 1.5. The same answer either way

A file read from disk MUST give the bytes, text and modified time the realm
server would send for it. The bytes and the time MUST come from one open file.
A read MUST be made again when it fails because the file was replaced, or when
the open file changed during it. A read that a replacement doesn't disturb
gives the version that was there when it began, as the realm server's does.

## 2. Rationale

At the median on staging, a Node visit takes about 24 ms, and 14 ms of that is
the read: a request for the file and two database lookups. An indexer that
reads the realm as its owner gains nothing from the request, since the realm
server lets the owner read every file.

An NFS client remembers for up to a minute that a name wasn't there, and
another host may have written the file since. Taking that for a removal would
drop a card that was just written.

A call on a network filesystem that has stalled doesn't fail; it waits until
the filesystem answers, so only a timeout tells a worker that it has. The realm
server reads the same filesystem. When the filesystem itself has stalled,
asking the realm server instead would move the wait there, add load while it
stalls too, and hide the stall. When only the worker's own mount has stalled or
fails, the realm server could still answer. The job fails then too: the worker
can't tell the two apart, and answering over HTTP would hide a broken mount.

A worker runs no JavaScript that a card or a script supplies; that stays in
the prerender service, which has no mount. A card's formulas are BXL, which has
no way to read a file. So a mount that reaches every realm's files is not
within reach of what a realm's authors write.

## 3. Considered options

- **Read from the volume, and fall back to the realm server (chosen).**
- **Make the request faster.** The time is the trip and the realm server's
  queue, which grow when the realm server is busy, as it is during indexing.
- **Send the content with the job.** Only a write has it at hand. A full
  reindex would read every file to enqueue it, and a job could run after the
  file changed again.
- **Read every linked card from disk.** One in the realm being indexed is read
  there. One in another realm can be a card the owner may not read, so reading
  it from disk would take the realm server's permission check with it.

## 4. Remediation

Known gaps are listed in [remediation/078.md](remediation/078.md).
