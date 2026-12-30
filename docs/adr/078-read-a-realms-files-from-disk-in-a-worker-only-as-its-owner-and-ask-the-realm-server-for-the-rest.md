---
status: proposed
date: 2026-12-30
scope:
  - packages/realm-server/lib/disk-reader.ts
  - packages/realm-server/worker.ts
  - packages/realm-server/worker-manager.ts
  - packages/realm-server/scripts/start-worker-*.sh
  - packages/runtime-common/tasks/shadow-index.ts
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
server. It MUST NOT read an archived realm from disk, since the realm server
refuses to serve one.

### 1.2. The volume is read-only

A worker's mount of the realms' volume MUST be read-only. A worker writes to a
realm through the realm server.

### 1.3. The disk only ever says that a file is there

A file that the disk doesn't have, or that can't be read there, MUST be asked
of the realm server, whose answer decides. A worker without the volume MUST
work as one that has it, only slower.

### 1.4. The same answer either way

A file read from disk MUST give the bytes, text and modified time the realm
server would send for it. The bytes and the time MUST come from one open file,
and a read during which the file was replaced MUST be made again.

## 2. Rationale

At the median on staging, a Node visit takes about 24 ms, and 14 ms of that is
the read: a request for the file and two database lookups. An indexer that
reads the realm as its owner gains nothing from the request, since the realm
server lets the owner read every file.

An NFS client remembers for up to a minute that a name wasn't there, and
another host may have written the file since. Taking that for a removal would
drop a card that was just written.

## 3. Considered options

- **Read from the volume, and fall back to the realm server (chosen).**
- **Make the request faster.** The time is the trip and the realm server's
  queue, which grow when the realm server is busy, as it is during indexing.
- **Send the content with the job.** Only a write has it at hand. A full
  reindex would read every file to enqueue it, and a job could run after the
  file changed again.
- **Read linked cards from disk too.** They can be in realms the owner may not
  read, so it would take the realm server's permission check with it.

## 4. Remediation

Known gaps are listed in [remediation/078.md](remediation/078.md).
