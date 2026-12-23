---
status: proposed
date: 2026-12-23
scope:
  - packages/runtime-common/tasks/full-reindex.ts
  - packages/runtime-common/jobs/full-reindex-advance.ts
  - packages/realm-server/lib/full-reindex-advance-config.ts
  - packages/realm-server/scripts/full-reindex-advance.ts
---

# 073. Sweep the fleet a bounded number of realms at a time

Workers claim jobs within a priority pool in arrival order, so a job queued
behind a fleet sweep waits for every job the sweep queued ahead of it. A full
reindex therefore keeps only a bounded number of realms in flight, counts a
realm's render job as part of its work, and is moved forward by short advance
jobs and a cron rather than by one job that runs for the whole sweep. Other
work then queues behind a bounded part of the sweep instead of all of it.

## 1. Decision

### 1.1. A bounded number of realms in flight

A full reindex MUST NOT queue every realm's from-scratch pass at once. It MUST
record the sweep in `full_reindex_sweeps` and keep at most
`FULL_REINDEX_SWEEP_CONCURRENCY` realms in flight. The sweep MUST queue realms
in the order of its list.

### 1.2. A realm's render job is part of its work

A realm MUST stay in flight until its from-scratch pass and every
`prerender_html` job that names the pass in `spawningIndexPasses` have ended.

### 1.3. Short advance jobs, not a driver job

The next realms MUST be queued by `full-reindex-advance` jobs, which run at the
user-initiated tier, in a concurrency group of their own, and coalesce so that
at most one waits. A sweep MUST NOT be driven by one job that runs until the
sweep ends.

### 1.4. Every end advances the sweep, and a cron catches the rest

A job a sweep queues MUST carry `fullReindexSweepId`, and MUST enqueue an
advance when it ends, whether it succeeded or threw. A cron MUST also advance
every open sweep on a fixed schedule and once at startup.

### 1.5. Advances hold the sweep rows

An advance MUST hold `FOR UPDATE` on the open sweep rows, taken in `id` order,
from reading them until it records what it queued.

### 1.6. Overlapping sweeps merge, the newer order first

At most one sweep per `realm_events` value MUST be open. A full reindex started
while one is open MUST merge into it: the realms the open sweep already queued
stay queued, and the rest of its list MUST become the incoming realms in their
order, followed by any realm the open sweep had yet to queue that the incoming
list leaves out.

## 2. Rationale

A sweep that queues every realm at once puts several hundred passes, and the
render job each spawns, ahead of any system-tier job that arrives during it. A
production backlog observed in late 2026 sat mostly in `prerender_html`, with
waits of up to about eight hours, so bounding the index step alone would have
moved the backlog without shrinking it.

A job that runs for the whole sweep holds a worker for hours, and if that
worker is lost the sweep stops until the job's lease expires. Short advances
cost milliseconds each, and running them at the user-initiated tier keeps them
from queuing behind the sweep they drive. A job enqueues its advance before its
worker marks it finished, so the advance counts the jobs that enqueued it as
ended. A worker that dies enqueues nothing, which the cron covers.

`getFullReindexRealmUrls` sorts base and the bootstrap realms first. A newer
sweep's order leads on a merge so that a base realm a new deploy needs
reindexed runs next, rather than after the realms the open sweep had left. A
realm the open sweep already queued is queued again, because its pass may have
run before the change that started the newer sweep.

## 3. Considered options

- **Bounded sweep advanced by short jobs and a cron.** Chosen, for the reasons
  above.
- **One driver job that queues realms as slots free.** A lost worker stalls the
  sweep until its lease expires, and the job holds a worker for hours.
- **Bound only the from-scratch passes.** Passes finish quickly and their render
  jobs pile up behind them, which is where the observed backlog was.
- **Advance only from the cron.** Slots stay empty for up to a cron interval
  each time a realm finishes, which stretches a sweep for no gain.
- **Advances in `full-reindex-group`.** A `full-reindex` job holding its lease
  would hold every advance with it. The row locks of §1.5 already serialize
  advances and full reindexes.
- **Append a newer sweep's realms after the open sweep's remainder.** A base
  realm the new deploy needs would wait for the old sweep to drain.

## 4. Sources

- `packages/runtime-common/tasks/full-reindex.ts` (`advanceFullReindexSweeps`,
  `startOrMergeFullReindexSweep`)
- `packages/runtime-common/jobs/full-reindex-advance.ts`
- Pull request #8342 and its review threads.

## 5. Remediation

Known gaps are listed in [remediation/073.md](remediation/073.md).
