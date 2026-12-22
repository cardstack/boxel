---
name: node-index-diagnosis
description: >-
  Operate and diagnose the Node indexer from its telemetry. Applies to stage 1
  of the Indexing Speed Up rollout (shadow): the browser indexer is the
  indexer of record, and the Node indexer runs beside it as the `shadow_index`
  queue job, off the indexing critical path. Covers the job (an index pass
  enqueues it after it commits, for the URLs it indexed; it confirms the
  pass's commit on the `realm_index_commits` ledger; pending jobs coalesce
  per realm, capped in size; it never
  writes `boxel_index` and never blocks or fails a pass), its worker lane (the
  shadow tier, priority -1, below every other lane's floor, claimed only by
  shadow-index workers started with `--shadowIndexCount`), the per-environment
  flag (`SHADOW_INDEX=true` on the worker), the `shadow_index` table (one row
  per URL checked: verdict, reason, Node row, mismatching paths, both
  indexers' per-card costs), shadow lag (from a pass's commit to the shadow's
  verdict), and the `boxel:node-index` log channel. Answers: is the shadow on
  in this environment and is anything running it; why no shadow rows appear
  for a realm or a card; why shadow jobs pile up; how far behind the shadow
  is; what verdicts and reasons a realm's cards get and what the browser cost
  per card is. Until the Node producer exists every checked URL records
  verdict `rejected` with reason `node-producer-unavailable`. For staging and
  production it layers on `aws-access` (AWS session, read-only database over
  SSM, Loki auth) and `tail-logs` (the Loki wrapper). Use when someone asks
  about the shadow indexer, `shadow_index` rows or jobs, shadow lag, the
  shadow-index lane, or the `SHADOW_INDEX` flag.
---

# Node index diagnosis

**This skill describes stage 1 (shadow).** The browser indexer writes every `boxel_index` row. The Node indexer runs only as the `shadow_index` job and records what it finds in the `shadow_index` table. Stage 2 (Node with browser fallback) and stage 3 (Node only) will change this skill: rows the Node indexer writes, per-definition routing, the BXL pool and readiness all get sections then.

Until the Node producer exists, the job records every URL it checks as verdict `rejected` with reason `node-producer-unavailable`, so the plumbing can be observed end to end before there is anything to compare. A realm full of `rejected` rows is the expected state today, not a fault.

For staging and production, read `aws-access` first (the AWS session, the SSM port-forward to the read-only database as `claude_readonly_user`, the Loki auth); `tail-logs` wraps the Loki queries below. `shadow_index` is readable by `readonly_role` like every other public table.

## How the shadow runs

- **Trigger.** Once an index pass (from-scratch or incremental) has committed, it publishes a `shadow_index` job carrying the URLs it indexed and the pass's `{ jobId, passId }`. Render-only dependents, whose index rows the pass leaves alone, are not sent. A pass that never commits (handed off or failed) publishes nothing, and a pass publishes once however many validation rounds it runs before committing. The publish is fire-and-forget: a pass never waits on it, and a publish that throws is logged (`failed to enqueue shadow_index job`) and dropped.
- **Ledger check.** Before checking, the job confirms each spawning pass's `pass_id` is on `realm_index_commits`. Since the publish follows the commit, this returns at once in practice. It still waits (heartbeating) if a pass isn't there yet, or stops waiting when that pass's job stops running without committing, and then proceeds against what is committed. This is the same wait the `prerender_html` job uses (`awaitSpawningPasses`).
- **Coalescing.** Shadow jobs run in the per-realm group `shadow-index:<realmURL>`, one at a time. A publish joins the realm's pending job, merging URLs and spawning passes (`coalescedPublishes` counts the joins). It never joins a running job; it queues behind it. The pending job is capped at 100,000 URLs and 100 spawning passes, so a realm whose shadow jobs go unclaimed doesn't grow one job without bound: URLs past the cap are dropped and counted in `droppedUrls`, and only the newest 100 passes are kept.
- **Lane.** Jobs publish at `shadowIndexPriority` = -1. Every other lane floors at 0 or above, and regular workers don't register the job type, so only a shadow-index worker (`--shadowIndexCount` on the worker manager, `--shadowIndexOnly` on the worker) ever runs one, and that worker runs nothing else. With no shadow-index workers, shadow jobs queue unclaimed and indexing is unaffected.
- **Flag.** `SHADOW_INDEX=true` in the worker's environment turns the enqueue on. Unset or anything else, no pass enqueues a shadow job. It is read when the worker boots, so changing it takes a worker restart (a deploy). The worker manager passes its environment to its workers.
- **Definition builds.** With `SHADOW_DEFINITIONS=true` on the shadow-index worker, off by default, the job then builds the Node definition entries of the modules among its URLs (`builder = 'node'` rows in `modules`; `indexing-diagnostics`, Mode T, says how to read them). The job's `boxel:node-index` line then also carries `definitions` (entries read or built), `definitionErrors` (how many hold an error), `definitionsFailed` (modules it could store no entry for on two tries; the `node-definitions` log channel says why) and `definitionsMs`. A module that fails to build never fails the job.
- **Isolation.** The job reads `boxel_index` and `realm_index_commits` and writes only `shadow_index` and, when definition builds are on, Node entries in `modules`. A failed or timed-out job (`jobs.status = 'rejected'`) affects nothing but its own rows.
- **Retention.** Each job deletes its realm's `shadow_index` rows older than 28 days. Deleting a realm deletes its shadow rows and cancels its shadow jobs. A cancelled job that was recording verdicts at that moment can still commit a few rows for the deleted realm; nothing later deletes them, and they are harmless.

Turning the shadow on in an environment takes both halves: `SHADOW_INDEX=true` on the workers, and at least one shadow-index worker. The staging and production start scripts pass `--shadowIndexCount` from `WORKER_SHADOW_INDEX_COUNT` (default 0), so set that in the task definition beside `SHADOW_INDEX`. The worker manager's startup log and readiness JSON (`shadowIndexWorkers`) report the count. **A shadow-index worker takes memory from the indexing workers in its task**: the worker manager divides the task's memory evenly across every worker it starts (`workerHeapLimitMb`), shadow workers included, so one shadow worker added to a task of two cuts each indexing worker's heap by about a third. Raise the task's memory with the count, keeping each worker's heap where it was (`prerender-sizing` has the arithmetic). Locally, `WORKER_SHADOW_INDEX_COUNT=1 SHADOW_INDEX=true mise run dev` does both.

## The `shadow_index` table

One row per URL a job checked, appended.

| Column                         | Meaning                                                                                                                               |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `realm_url`, `url`             | The card or file checked. One row per URL; for a card the `instance` row is the one read                                              |
| `job_id`                       | The `shadow_index` job that checked it                                                                                                |
| `verdict`, `reason`            | `match`, `mismatch`, `superseded`, `timeout` or `rejected`, with a reason code. Today always `rejected` / `node-producer-unavailable` |
| `node_row`                     | The row the Node indexer produced; null when it produced none                                                                         |
| `differences`                  | Mismatching column and JSON path per difference, with its allowed-difference code; paths and codes only, never values                 |
| `browser_generation`           | Generation of the committed `boxel_index` row the check read                                                                          |
| `browser_cost_ms`              | That row's index visit round trip, `diagnostics.indexVisitClientMs.indexVisit`: the browser indexer's per-card cost                   |
| `node_cost_ms`                 | The Node indexer's time from reading the file to having the row; null today                                                           |
| `indexer_version`              | The Node indexer's build hash; null today                                                                                             |
| `pass_id`, `pass_committed_at` | The pass that wrote the committed row (`diagnostics.passId`) and its ledger `committed_at`                                            |
| `checked_at`                   | When the job recorded the verdict, epoch ms                                                                                           |

**Shadow lag** for a row is `checked_at - pass_committed_at`: from the commit of the pass that wrote the row to the shadow's verdict on it.

## Answering the usual questions

### Is the shadow on, and is anything running it?

Shadow jobs exist only when the flag is on, and they finish only when a shadow-index worker runs:

```sql
SELECT status, count(*), min(created_at), max(finished_at)
  FROM jobs
 WHERE job_type = 'shadow_index' AND created_at > now() - interval '1 day'
 GROUP BY status;
```

- **No rows at all:** the flag is off (`SHADOW_INDEX` not `true` on the workers), or no index pass ran. Check the worker's environment in the task definition.
- **Only `unfulfilled`, growing:** the flag is on but no shadow-index worker is running. A shadow backlog never shows in `/_queue-status`, whose `pending` leaves shadow jobs out because no other worker can claim them. Check the worker manager's `--shadowIndexCount`, and the worker boot line `starting worker ... (shadow index only)` in the worker logs.
- **`rejected` jobs:** the job failed. Read `jobs.result` for the error and `job_reservations.completion_reason` for how the attempt ended. Indexing is unaffected either way.

### Why has a card no shadow rows?

Work through, in order: the flag (above); whether a committed pass indexed the URL since the shadow was turned on (only indexed URLs are checked; render-only dependents and deletions never are); whether that pass's shadow job is still pending (`args->'urls'` holds the URL); and whether the URL had a live committed row when the job ran (a URL a later pass deleted is skipped).

```sql
SELECT id, status, created_at, finished_at, args->'coalescedPublishes' AS joined,
       jsonb_array_length(args->'urls') AS urls
  FROM jobs
 WHERE job_type = 'shadow_index'
   AND concurrency_group = 'shadow-index:<realmURL>'
   AND args->'urls' ? '<cardURL>'
 ORDER BY id DESC LIMIT 5;
```

### How far behind is the shadow?

Lag over the last hour, per realm:

```sql
SELECT realm_url, count(*),
       percentile_cont(0.5)  WITHIN GROUP (ORDER BY checked_at - pass_committed_at) AS p50_lag_ms,
       percentile_cont(0.95) WITHIN GROUP (ORDER BY checked_at - pass_committed_at) AS p95_lag_ms
  FROM shadow_index
 WHERE checked_at > (extract(epoch FROM now()) * 1000 - 3600 * 1000)
   AND pass_committed_at IS NOT NULL
 GROUP BY realm_url ORDER BY p95_lag_ms DESC;
```

Growing lag with a deep queue of pending shadow jobs means the shadow-index lane is undersized for the write rate. Coalescing keeps about one pending job per realm, so a long queue spread over many realms is the usual shape. Pending depth:

```sql
SELECT count(*) AS pending, min(created_at) AS oldest
  FROM jobs WHERE job_type = 'shadow_index' AND status = 'unfulfilled';
```

### What verdicts does a realm get, and what does the browser pay per card?

```sql
SELECT verdict, reason, count(*),
       percentile_cont(0.5)  WITHIN GROUP (ORDER BY browser_cost_ms) AS p50_browser_ms,
       percentile_cont(0.95) WITHIN GROUP (ORDER BY browser_cost_ms) AS p95_browser_ms
  FROM shadow_index
 WHERE realm_url = '<realmURL>'
   AND checked_at > (extract(epoch FROM now()) * 1000 - 24 * 3600 * 1000)
 GROUP BY verdict, reason ORDER BY count(*) DESC;
```

The latest verdict per URL, which is what a backlog reads:

```sql
SELECT DISTINCT ON (url) url, verdict, reason, checked_at
  FROM shadow_index WHERE realm_url = '<realmURL>'
 ORDER BY url, checked_at DESC;
```

## The `boxel:node-index` log channel

Each shadow job that succeeds emits one JSON line, on the worker (`service="worker"`). A failed job emits none; find it in `jobs` with `status = 'rejected'`.

| Field                                 | Meaning                                                                               |
| ------------------------------------- | ------------------------------------------------------------------------------------- |
| `event`                               | `shadow-job`                                                                          |
| `realmURL`, `jobId`                   | The realm and the job                                                                 |
| `urls`, `recorded`                    | URLs given, verdicts recorded                                                         |
| `rejected`, `reason`                  | Verdicts recorded as `rejected`, and why                                              |
| `spawningPasses`, `uncommittedPasses` | Passes waited on, and those the wait stopped on without seeing a commit               |
| `coalescedPublishes`                  | Publishes merged into the job while it was pending                                    |
| `droppedUrls`                         | URLs dropped by the pending job's 100,000-URL cap; nonzero means the lane fell behind |
| `spawnGateMs`                         | Time waiting for the spawning passes to commit                                        |
| `lagMs`                               | From the latest spawning pass's commit to the verdicts; absent when none committed    |

```bash
packages/observability/scripts/tail-logs.sh --env staging --service worker \
  --filter 'boxel:node-index' --since 1h --no-follow
```

In Grafana Explore, keep the line filter ahead of the JSON parse, and unwrap the firelens wrapper in deployed environments:

```logql
{service="worker", env="$env"} |= "boxel:node-index" | json
  | line_format "{{ if .log }}{{ .log }}{{ else }}{{ __line__ }}{{ end }}" | json
  | channel="boxel:node-index" | event="shadow-job"
```

A job whose wait stopped on a pass also logs a warning naming the pass: `shadow_index for <realm>: spawning index job <id> stopped running without committing pass <passId>`. Since a pass publishes only after it commits, this should be rare; seeing it means the ledger row for a committed pass went missing, for example because the realm was being deleted.

## Hand-offs

- **`aws-access`**: prerequisite for any staging or production query.
- **`tail-logs`**: the Loki wrapper used above.
- **`indexing-diagnostics`**: the browser indexer's side of a row, including `diagnostics.indexVisitClientMs`, which `browser_cost_ms` copies.
