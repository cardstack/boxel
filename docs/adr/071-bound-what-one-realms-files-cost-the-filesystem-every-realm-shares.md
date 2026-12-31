---
status: proposed
date: 2026-12-22
scope:
  - packages/realm-server/lib/limited-fs.ts
  - packages/realm-server/lib/disk-reader.ts
  - packages/realm-server/node-realm.ts
  - packages/realm-server/lib/upload-staging.ts
  - packages/realm-server/lib/realm-policy-pointer.ts
  - packages/realm-server/lib/realm-registry-backfill.ts
  - packages/realm-server/lib/keep-published-copy.ts
  - packages/realm-server/handlers/create-realm.ts
  - packages/realm-server/handlers/handle-publish-realm.ts
  - packages/realm-server/realm-procedures/procedures/publish-realm.ts
  - packages/realm-server/handlers/handle-download-realm.ts
  - packages/realm-server/realm-procedures/procedures/download-realm.ts
  - packages/realm-server/scripts/start-*.sh
  - packages/postgres/pg-adapter.ts
  - packages/runtime-common/directory-view-refresher.ts
  - packages/runtime-common/automation-files.ts
  - packages/runtime-common/automation-declaration.ts
  - packages/runtime-common/card-operations/dry-run-revert.ts
---

# 071. Bound what one realm's files cost the filesystem every realm shares

Every realm's files sit on one network filesystem, which every realm-server
and worker process mounts. Each lookup, listing and stat is a round trip to
it, and it has a throughput all realms share. One realm with enough files can
use up that throughput, and a slow filesystem can then stop a process from
doing anything else. So work that runs for every write costs the same in a
large directory as in a small one, file operations never fill a process's
thread pool, and an automation that keeps creating files stops.

## 1. Decision

### 1.1. File operations leave threads free

An asynchronous operation on a realm's files in a realm-server or worker
process MUST go through `packages/realm-server/lib/limited-fs.ts`, which keeps
the operations in flight below the size of Node's thread pool. A walk of a
directory MUST NOT start an operation for every entry at once, so it MUST NOT
use `readdir` with `withFileTypes`, which does so where the filesystem doesn't
answer types.

Opening a database connection MUST time out.

### 1.2. Work done for every write costs nothing per entry

Work that every instance does for each file written, such as refreshing its
view of the file's directories, MUST NOT start an operation per entry of a
directory or read the whole directory.

### 1.3. An automation has a file limit

An automation MUST pause once the files its runs created that still exist
pass a limit, for one folder or in all, whether the run that passed it
succeeded or failed. The limit counts files, not bytes or credits.

The files one run may write MUST be capped at no more than the limit for one
folder, since the limit is checked once a run has ended.

### 1.4. Reading a whole realm is limited for each caller

An endpoint that reads every file of a realm for one request MUST limit how
often each caller may ask, signed in or not, and how often callers who aren't
signed in may ask together. It MUST count a signed-in caller by address as
well as by account, since accounts are free to make. A larger realm MUST count
for more. The endpoint MUST refuse a caller it can't count.

## 2. Rationale

Node runs asynchronous file calls and hostname lookups on the same few
threads. When file calls hang and fill them, a lookup of the database's
hostname waits behind them, so a slow filesystem reads as a database outage
in every request. Holding file operations below the pool's size keeps the two
apart, and a connection attempt that times out gives its place to the next.

A refresh of a directory's cached view ran a typed listing, which over NFS is
one lookup per file. It runs on every instance for every file written, so its
cost grew with the directory times the writes into it. Reading the start of
the directory makes the kernel check the directory with the server just as a
full listing does. Measured over NFS on a directory of 55,000 files, the
listing cost 46,000 lookups, and reading the start cost none and 6 directory
reads.

Credits don't bound the number of files. A file is charged for the bytes it
takes, and a hundred thousand small files take almost none.

The filesystem bills each byte read, with no ceiling on the total. Anyone can
ask for the archive of a public realm, and one small request reads the whole
realm. The limit stops a caller from repeating that request over and over. It
doesn't bound the bill as a whole, since a realm's files can also be read one
at a time.

## 3. Considered options

- **Bound operations at the source, and cap an automation's files (chosen).**
- **Refresh a directory at most every so often.** It bounds the cost, but a
  file another instance wrote stays missing until the next refresh, and each
  refresh still costs an operation per file.
- **Only enlarge the thread pool.** A walk of a large directory fills any
  pool.
- **Rely on the filesystem's elastic throughput.** It removes the throttling
  and turns the same traffic into a bill.
- **Refuse the write that passes the limit.** The run would fail partway
  through its work. A pause after the run keeps what it wrote and tells the
  payer what to fix.
- **A limit each author sets.** It protects a filesystem other realms share,
  so it isn't the author's to raise.

## 4. Remediation

Known gaps are listed in [remediation/071.md](remediation/071.md).
