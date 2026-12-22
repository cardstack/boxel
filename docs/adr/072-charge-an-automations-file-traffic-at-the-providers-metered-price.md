---
status: proposed
date: 2026-12-22
scope:
  - packages/realm-server/lib/file-traffic.ts
  - packages/realm-server/lib/limited-fs.ts
  - packages/realm-server/node-realm.ts
  - packages/realm-server/lib/realm-file-changes-listener.ts
  - packages/runtime-common/automation-spend.ts
  - packages/runtime-common/**/automation-storage-charge.ts
  - packages/postgres/migrations/*file-traffic*
supersedes:
  - 029
---

# 072. Charge an automation's file traffic at the provider's metered price

An automation that works through a large directory can move hundreds of times
the bytes it stores. Storing its files costs almost nothing, so a charge for
storage alone neither recovers what the automation costs nor stops it. The
automation's payer also pays for the traffic between the realm servers and
the network filesystem that its runs cause, by the GB read and written. This
ADR adds file traffic to the metered charges of ADR 029 §1.1, and prices it
at what the provider would charge even where the deployment's filesystem isn't
billed by traffic. The rest of ADR 029 stands.

## 1. Decision

### 1.1. File traffic is charged with storage

The file traffic an automation's runs cause MUST be charged to the
automation's payer as part of its daily storage charge, whoever started the
run. Its usage MUST be recorded as GB read and GB written, apart from the
GB-months stored.

### 1.2. The price is the metered one, whatever the filesystem's billing

The rates MUST be what the deployment's provider charges for a GB read and a
GB written on a filesystem it bills by traffic, times the margin. They MUST
apply whether or not the deployment's own filesystem is billed that way.

### 1.3. An operation counts as what the provider meters

Traffic MUST be counted by operation, each at no less than the minimum the
provider meters it at: 4 KiB for an operation on names or attributes, 32 KiB
for a read or write of contents. The bytes a file holds MUST NOT stand in for
the operations made on it.

### 1.4. A run's traffic is what answering its calls causes

A run's traffic MUST include the operations that answer its calls, its commit,
and the refresh of a directory's view its commit causes on every instance. It
MUST NOT include what an index pass reads, which the run's indexing charge
covers by time, nor operations for a person's request.

A new operation on a realm's files MUST be counted where it is made, in
`limited-fs.ts` or `node-realm.ts`, so that a caller can't leave it out.

### 1.5. A cap counts traffic on the day it happens, once

An automation's daily and monthly credit caps, and its cost by day, MUST count
file traffic on the day it happens. They MUST NOT count it again when the
storage charge for that day is written.

## 2. Rationale

In December 2026 one automation's runs filled a folder with about 55,000
small files, and each file it wrote made every realm server look up all of
them. The filesystem every realm shares then moved up to 391 GB in a day,
where lookups had averaged about 12 GB a day in the weeks before, and ran out
of throughput. Its metrics don't say who caused the traffic, but it came in
bursts that matched this automation's runs and grew with its files. Storing
those files cost 225 credits in three weeks, so no credit cap came near
stopping it. At the metered rates and a margin of 1.5, reading 391 GB is about
17,600 credits.

A filesystem that isn't billed by traffic still has a limit on it, and an
automation that uses it up slows every realm. Its cost is real and has no
invoice line. The provider's price for metered traffic is a published number
for the same thing. Using it in every deployment also means a deployment can
change how its filesystem is billed without changing what authors pay.

The filesystem meters a stat of an empty file as 4 KiB. A walk over small
files is almost all minimums, so counting file sizes would miss most of it.

The storage charge is written the day after, once its days cost a whole
credit. A cap that waited for it would let a runaway spend a day unbounded,
and then block the next day for what the last one did.

## 3. Considered options

- **Count operations by run, and charge them with storage (chosen).**
- **A charge kind of its own.** It would need its own daily job, spans and
  rounding, and a day's fraction of a credit would round up twice.
- **Charge for traffic on the run, with its compute.** The refreshes a commit
  causes on other instances land after the run is charged.
- **Charge nothing where the filesystem isn't billed by traffic.** The
  deployment most easily brought down by traffic would be the one that
  doesn't limit it.
- **Split the filesystem's measured traffic among automations.** The
  provider's metrics don't say who caused it.
- **Rely on the file limit** (ADR 071 §1.3). It bounds how many files a folder
  holds, not how often a run reads them.

## 4. Remediation

Known gaps are listed in [remediation/072.md](remediation/072.md).
