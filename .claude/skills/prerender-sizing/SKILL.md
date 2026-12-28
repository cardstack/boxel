---
name: prerender-sizing
description: Pick or adjust the prerender server's pool envelope (`PRERENDER_PAGE_POOL_MIN` / `_MAX` / `_HIGH_PRIORITY_MAX` / `_HIGH_PRIORITY_THRESHOLD` / `_IDLE_CONTRACTION_MS` / `_SHARED_CONTEXT_CAP`) and ECS task CPU/memory using observed telemetry, not round-number intuition. Use this skill whenever an operator asks "are we sized right?", wants to change the envelope after a workload shift, considers a new ECS task size, hits memory pressure / OOM on the prerender service, or changes the worker counts (`WORKER_AUTOMATION_PRIORITY_COUNT` and the other lanes) that decide how many tabs the workers can hold, including automation runs. Layers on top of the `aws-access` skill for the underlying CloudWatch + DB plumbing; that skill is a prerequisite.
allowed-tools: Read, Grep, Glob, Bash
---

# Prerender server sizing

The prerender pool's tab capacity is governed by a small set of SSM-driven knobs:

| Env var                                   | What it controls                                                                 |
| ----------------------------------------- | -------------------------------------------------------------------------------- |
| `PRERENDER_PAGE_POOL_MIN`                 | Idle floor — pool never contracts below this.                                    |
| `PRERENDER_PAGE_POOL_MAX`                 | Burst ceiling reachable by any priority.                                         |
| `PRERENDER_PAGE_POOL_HIGH_PRIORITY_MAX`   | Extra ceiling, reachable only when caller `priority >= HIGH_PRIORITY_THRESHOLD`. |
| `PRERENDER_HIGH_PRIORITY_THRESHOLD`       | Priority bar that unlocks the upper tier.                                        |
| `PRERENDER_PAGE_POOL_IDLE_CONTRACTION_MS` | Hysteresis window before each contraction tick.                                  |
| `PRERENDER_SHARED_CONTEXT_CAP`            | Absolute LRU cap for cached BrowserContexts.                                     |

Plus the ECS task definition's `cpu` and `memory`. All these together form the **memory envelope** that bounds how many warmed BrowserContexts the system can hold and how much burst headroom it has.

The right values aren't fixed once. As the workload shifts — more realms, larger card fan-outs, busier user traffic — the envelope needs re-tuning. This skill is the methodology to derive new values from telemetry rather than guessing.

## When to use this skill

Trigger on any of:

- "Are we sized right for prerender?" / "should we resize the prerender ECS task?"
- "We're hitting memory pressure / OOM on the prerender service."
- "We added more realms / a bigger card schema, do we need more prerender capacity?"
- "Why does the dashboard show prerender memory peak at X%?"
- "Should I bump `PRERENDER_PAGE_POOL_MAX` from N to M?"

If the user is asking "why did this single render time out", that's the `indexing-diagnostics` skill, not this one. This skill is for _capacity planning_.

## The sizing model

The pool's memory cost decomposes as:

```
total_memory_used = node_baseline + N × marginal_per_tab
```

where:

- `node_baseline`: Node + base Chrome process + standby + idle-state structures. Roughly 2 GB on the boxel prerender server today; varies with Node version, V8 heap retained, and whether standby refresh is active.
- `N`: number of warmed pool entries (active tabs + standby contexts the LRU is holding).
- `marginal_per_tab`: cost of one additional warmed BrowserContext + its cached fetches + tab queue state. Empirically derived per environment.

**CPU follows a different shape.** Each _actively rendering_ tab consumes approximately one busy CPU core (Chromium docs / observed). But tabs alternate between rendering, host-side waits (fetches, store loads), and idle. So:

```
cpu_peak ≈ (# tabs rendering simultaneously) × 1 vCPU
```

The "rendering simultaneously" number is rarely the full pool — it's bounded by both the global render semaphore and the per-tab queue. Empirically on staging today, peak observed simultaneous rendering is 1–2 even when the pool is at 7 tabs.

These two facts mean **memory is almost always the binding constraint** for prerender sizing on Fargate. CPU rarely dominates; if a CPU peak appears it's usually a sign of synthetic stress, not steady-state.

## Procedure

The skill has four required steps plus an optional fifth. Do steps 1–4 in order; the later ones depend on numbers you derive earlier. Step 5 (Fargate pricing comparison) is optional — only needed when the resize affects task size.

A note on units before you start: ECS / Fargate task memory is configured in **MiB** (binary, 2^20 bytes), and the CloudWatch `MemoryUtilization` percentage is computed against that allocated MiB value. So an "8 GB" task is really 8 GiB = 8192 MiB, and 98 % of it is 8030 MiB ≈ 7.84 GiB. The math below uses MiB / GiB throughout for consistency with what the AWS APIs actually return; if you see "GB" in this skill it's shorthand for "GiB" — never decimal gigabytes.

### Step 1: Capture the telemetry window

Goal: a snapshot of how the existing fleet is behaving. Three sources:

#### CloudWatch — CPU and memory utilisation

Get 24-hour AND 7-day windows. The 24 h shows steady state; the 7 d catches bursts you'd otherwise miss. Run the snippet below twice — once with `WINDOW=24h`, once with `WINDOW=7d` — and compare.

```sh
ENV=staging  # or production
PROFILE=claude-${ENV}  # provisioned via the aws-access skill
WINDOW=24h   # change to 7d for the second run; the case statement below picks the matching --period
END=$(date -u +%FT%TZ)
case "$WINDOW" in
  24h) START=$(date -u -d '24 hours ago' +%FT%TZ); PERIOD=300  ;;  # 5-min datapoints
  7d)  START=$(date -u -d '7 days ago'  +%FT%TZ); PERIOD=3600 ;;  # 1-hour datapoints
  *) echo "WINDOW must be 24h or 7d" >&2; exit 1 ;;
esac

echo "=== CPU $WINDOW (% of allocated vCPU) ==="
aws --profile $PROFILE cloudwatch get-metric-statistics \
  --namespace AWS/ECS --metric-name CPUUtilization \
  --dimensions Name=ServiceName,Value=boxel-prerender-server-${ENV} \
               Name=ClusterName,Value=${ENV} \
  --start-time "$START" --end-time "$END" --period $PERIOD \
  --statistics Average Maximum \
  --query '{count: length(Datapoints), peakAvg: max(Datapoints[*].Average), peakMax: max(Datapoints[*].Maximum)}' \
  --output json

echo "=== Memory $WINDOW (% of allocated MiB) ==="
aws --profile $PROFILE cloudwatch get-metric-statistics \
  --namespace AWS/ECS --metric-name MemoryUtilization \
  --dimensions Name=ServiceName,Value=boxel-prerender-server-${ENV} \
               Name=ClusterName,Value=${ENV} \
  --start-time "$START" --end-time "$END" --period $PERIOD \
  --statistics Average Maximum \
  --query '{count: length(Datapoints), peakAvg: max(Datapoints[*].Average), peakMax: max(Datapoints[*].Maximum)}' \
  --output json
```

For the peak window, find the timestamp:

```sh
aws --profile $PROFILE cloudwatch get-metric-statistics \
  --namespace AWS/ECS --metric-name MemoryUtilization \
  --dimensions Name=ServiceName,Value=boxel-prerender-server-${ENV} \
               Name=ClusterName,Value=${ENV} \
  --start-time "$START" --end-time "$END" --period 3600 --statistics Maximum \
  --query 'sort_by(Datapoints, &Maximum) | [-3:].[Timestamp, Maximum]' \
  --output table
```

#### Queue-snapshot logs — what was the pool actually doing at peak?

This is the bridge from "memory was at X%" to "X% corresponds to N tabs". The prerender server logs `prerender-queue-snapshot` periodically with the live `totalTabs` and `totalPending`.

```sh
PEAK_START='2026-04-29 02:00:00 UTC'   # from the CloudWatch query above
PEAK_END='2026-04-29 02:30:00 UTC'

aws --profile $PROFILE logs filter-log-events \
  --log-group-name ecs-boxel-prerender-server-${ENV} \
  --start-time $(date -u -d "$PEAK_START" +%s)000 \
  --end-time $(date -u -d "$PEAK_END" +%s)000 \
  --filter-pattern '"prerender-queue-snapshot"' \
  --query 'events[*].message' --output text \
| tr '\t' '\n' \
| grep -oE "totalTabs=[0-9]+ totalPending=[0-9]+" \
| sort | uniq -c | sort -rn | head -10
```

The output is a histogram: how many snapshots saw each `(totalTabs, totalPending)` combination. The mode is the typical state during the peak; the max `totalTabs` is what the pool actually grew to.

#### Per-process memory — which part of the task holds it?

CloudWatch's `MemoryUtilization` is the whole task. The prerender server's own lines split it. `prerender-heap` (every 30 s) is Node. `prerender-chrome-memory` (every 30 s) is Chrome's processes, read from `/proc`, plus the container's cgroup:

```
prerender-chrome-memory chromeBrowserMB=… chromeGpuMB=… chromeOtherMB=… chromeRenderers=N chromeRendererSumMB=… chromeRendererMaxMB=… chromeRendererMaxPid=… cgroupWorkingSetMB=… cgroupAnonMB=… cgroupFileMB=…
```

Every `visit prerendered` line carries the same fields, plus the visit's tab heap (`tabJsHeapUsedMB`, `tabDomHeapMB`, `tabBuffersMB`).

```sh
aws --profile $PROFILE logs filter-log-events \
  --log-group-name ecs-boxel-prerender-server-${ENV} \
  --start-time $(date -u -d "$PEAK_START" +%s)000 \
  --end-time $(date -u -d "$PEAK_END" +%s)000 \
  --filter-pattern '"prerender-chrome-memory"' \
  --query 'events[*].message' --output text \
| tr '\t' '\n' | grep -oE 'chromeRenderers=[0-9]+ chromeRendererSumMB=[0-9]+ chromeRendererMaxMB=[0-9]+|cgroupWorkingSetMB=[0-9]+'
```

Read it before resizing:

- **Memory spread across renderers** (`chromeRendererSumMB` grows with `chromeRenderers`, and `chromeRendererMaxMB` stays near the per-tab average) is pool size. The marginal cost below applies, and sizing is the right lever.
- **One renderer holding most of it** (`chromeRendererMaxMB` near `cgroupWorkingSetMB`) is a single render, usually one that also logs a render timeout with `mainThreadResponsive=false`. More memory only moves that card's ceiling. Chase it with the `indexing-diagnostics` skill (Mode I) instead of resizing.
- **A large `cgroupFileMB` beside small process figures** is shared memory Chrome passes between its processes. It lives in the temp dir under `--disable-dev-shm-usage`, so it counts against the task but belongs to no single process.

#### DB — render-timing distribution

Confirms whether the system held under pressure (zero render-timeouts) or was at the edge. Queries the `boxel_index.diagnostics` JSONB column via the `aws-access` skill's port-forward + `claude_readonly_user` flow.

```sql
-- 7-day render-timing histogram. The `::int` casts assume the
-- diagnostic shape Prerenderer emits today; if a row is missing
-- a key (older diagnostic shape, partial write, manual edit) the
-- whole query errors. If that happens, narrow the WHERE clause to
-- skip the malformed rows: e.g. `AND diagnostics->'waits' ?
-- 'tabQueueMs'` (the JSONB `?` operator tests for a key) keeps
-- only rows with that key present.
SELECT
  count(*) AS rows_with_diag,
  count(*) FILTER (WHERE (diagnostics->>'totalElapsedMs')::int >= 145000) AS at_or_over_timeout,
  percentile_cont(0.95) WITHIN GROUP (ORDER BY (diagnostics->>'totalElapsedMs')::int) AS p95_total_ms,
  percentile_cont(0.99) WITHIN GROUP (ORDER BY (diagnostics->>'totalElapsedMs')::int) AS p99_total_ms,
  max((diagnostics->>'totalElapsedMs')::int) AS max_total_ms,
  percentile_cont(0.95) WITHIN GROUP (ORDER BY (diagnostics->'waits'->>'tabQueueMs')::int) AS p95_tabq_ms,
  max((diagnostics->'waits'->>'tabQueueMs')::int) AS max_tabq_ms,
  percentile_cont(0.95) WITHIN GROUP (ORDER BY (diagnostics->'waits'->>'semaphoreMs')::int) AS p95_sem_ms,
  max((diagnostics->'waits'->>'semaphoreMs')::int) AS max_sem_ms,
  -- Warm-tab liveness probes. Reported apart from tabQueueMs so a retired
  -- wedged tab doesn't inflate the tab-queue percentiles the envelope is
  -- sized from. A p95 near zero with a non-zero max is the healthy shape
  -- (~1 ms per reuse, occasional retirement); a p95 at
  -- PRERENDER_TAB_HEALTH_PROBE_MS means tabs are being retired routinely,
  -- which is a content problem on specific realms rather than a sizing one
  -- — chase it with the indexing-diagnostics skill, not by adding tabs.
  -- COALESCE because not every row carries the key.
  percentile_cont(0.95) WITHIN GROUP (ORDER BY COALESCE((diagnostics->'waits'->>'tabProbeMs')::int, 0)) AS p95_probe_ms,
  max(COALESCE((diagnostics->'waits'->>'tabProbeMs')::int, 0)) AS max_probe_ms
FROM boxel_index
WHERE diagnostics IS NOT NULL
  AND diagnostics ? 'totalElapsedMs'
  AND (diagnostics->>'indexedAt') ~ '^[0-9]+$'
  AND (diagnostics->>'indexedAt')::bigint > extract(epoch from now() - interval '7 days')*1000;
```

Key signals to look for:

- `at_or_over_timeout > 0`: the system is _already_ dropping renders. Sizing change is needed urgently.
- `max_tabq_ms` of seconds-to-tens-of-seconds: the user was waiting for a tab. This is the UX-visible pressure that priority routing + dynamic expansion exists to mitigate.
- `max_sem_ms` of seconds-to-tens-of-seconds: global render-semaphore saturation. Indicates pool is too small or fleet is too small.
- `p99_total_ms` near `145000` (the timeout budget): system was at the edge. Even if no timeouts fired, you're one bad burst from a 504.

### Step 2: Derive the marginal cost

From the peak snapshot — memory used, baseline, and active tabs:

```
marginal_per_tab = (peak_memory_bytes − baseline_bytes) / N_at_peak
```

`peak_memory_bytes` = `peak_memory_pct × allocated_memory`. If the task is 8 GB and peak is 98 %, that's 7.84 GB used.

`baseline_bytes` is approximately 2 GB on the current boxel prerender. If the workload changes substantially (Node major version, Chrome major version, observability instrumentation), measure it directly: at idle, after standby refresh has settled and the pool has 0 active tabs, add `prerender-heap`'s `rssMB` to `prerender-chrome-memory`'s `chromeBrowserMB + chromeGpuMB + chromeOtherMB`. `chromeRendererSumMB / chromeRenderers` at a busy moment is a direct reading of `marginal_per_tab` to check the derivation below against.

`N_at_peak` is the max `totalTabs` from the queue-snapshot histogram above. Note that this includes standby (the standby contexts also pin memory).

The number you derive is environment-specific. The original CS-10976 plan estimated 625 MB/tab from a quieter window; refreshed staging telemetry on 2026-04-30 measured **836 MB/tab** under heavier load. **Always re-derive from current data, never reuse a stale number.**

### Step 3: Project the proposed envelope's memory footprint

Make a table of memory at each candidate `MAX` / `HP_MAX` value against each candidate task size. Threshold: stay under 80 % of allocated memory under sustained operation.

```
N_tabs    memory_used = baseline + N × marginal
                       % of allocated for each task size

Example with baseline=2 GB, marginal=836 MB:

N tabs | Memory used | 8 GB task | 12 GB task | 16 GB task
   2   |    3.7 GB   |    46 %   |     31 %    |    23 %
   4   |    5.4 GB   |    67 %   |     45 %    |    34 %
   6   |    7.1 GB   |    89 %   |     59 %    |    44 %    ← MAX
   8   |    8.7 GB   |   109 %   |     72 %    |    55 %    ← HP_MAX
  10   |   10.4 GB   |   130 %   |     86 %    |    65 %
```

The 80 % line is the working ceiling. Anything that exceeds it under expected operation is undersized (see fallback below).

`HP_MAX` is the largest the pool can grow to — that's the value that has to fit. `MAX` is the most likely steady-state ceiling but `HP_MAX` is the **memory invariant**.

### Step 4: Choose the values

Now apply the projection plus operational judgment:

- **`MIN`** — the idle floor. From queue-snapshot data: what's the typical low-load tab count? Pick `MIN` slightly above that so the manager's warm-vacancy routing has cached affinities to route to. On boxel today, MIN=2 covers the steady state.
- **`MAX`** — the any-priority burst ceiling. From queue-snapshot data: what's the observed peak `totalTabs`? Pick `MAX` at-or-just-above that. Values above the 80 % memory line are undersized; values below the observed peak will throttle under existing workload. On boxel today, MAX=6 covers all 7 d observations.
- **`HP_MAX`** — the high-priority ceiling. Should give priority-10 traffic 1–2 reserved expansion slots beyond `MAX` for the worst-case "low-priority workload has saturated MAX, user comes in" scenario. Has to fit memory at 80 %. On boxel today, HP_MAX=8 fits 16 GB at 55 %.
- **`HIGH_PRIORITY_THRESHOLD`** — the bar that unlocks HP tier. Set it to `userInitiatedPrerenderHtmlPriority` (9), so that only user-initiated work (`userInitiatedPriority = 10`, `userInitiatedPrerenderHtmlPriority = 9`) can reach the reserved headroom. A run-command job carries its job priority into the render, so any value from 2 to 5 also admits automation runs (`automationInitiatedPriority = 5`) to the HP tier. Scheduled work then competes for the slots held for a user who is waiting, and `HP_MAX` has to cover every concurrent automation run as well as the user burst. The system-initiated tiers (`systemInitiatedPriority = 1`, `systemInitiatedPrerenderHtmlPriority = 0`) sit below any sensible value.
- **`IDLE_CONTRACTION_MS`** — the hysteresis window. Long enough to absorb sequential render trains from a typical fan-out; short enough that contraction reaches MIN within a few minutes. Default 60 000 ms (1 minute) works for most workloads.
- **`SHARED_CONTEXT_CAP`** — the absolute LRU cap on cached BrowserContexts. Default `HP_MAX × 1.5` keeps the LRU stable across expansion + contraction cycles.

### Step 5 (optional): Pricing comparison

If the resize affects task size, do a Fargate pricing comparison. us-east-1 on-demand:

- 1 vCPU @ $0.04048/hr
- 1 GB @ $0.004445/hr

So:

| Task size      |   $/hr | /month per task |
| -------------- | -----: | --------------: |
| 1 vCPU / 4 GB  | $0.058 |             $42 |
| 2 vCPU / 8 GB  | $0.117 |             $85 |
| 2 vCPU / 16 GB | $0.152 |            $111 |
| 4 vCPU / 8 GB  | $0.197 |            $144 |
| 4 vCPU / 16 GB | $0.233 |            $170 |

If the resize is "swap memory for CPU" (the typical case for prerender — memory-bound, CPU over-provisioned), the cost may actually drop. **Always show the pricing delta in the PR description.** It's a meaningful data point for the resize decision.

## Worked example — the 2026-04-30 staging resize

Captured on 2026-04-30 ~20:00 UTC for the CS-10976 PR 12 staging activation.

### Telemetry

| Metric                  |   24 h |    7 d |
| ----------------------- | -----: | -----: |
| CPU avg of 5-min Avg    |  1.1 % |  1.5 % |
| CPU 5-min peak          | 67.5 % | 97.5 % |
| Memory avg of 5-min Avg |   35 % |   39 % |
| Memory 5-min peak       |   64 % | 98.3 % |

7-d render-timing histogram from `boxel_index.diagnostics`:

- 58,549 rows with diagnostics
- 0 timeouts (`totalElapsedMs ≥ 145 000`)
- All-time DB-wide timeouts: 0
- p95 totalElapsedMs = 3 675 ms
- p99 totalElapsedMs = 13 804 ms
- max totalElapsedMs = 100 984 ms (under but approaching the 145 s budget)
- max tabQueueMs = 90 019 ms (90 s of waiting!)
- max semaphoreMs = 17 620 ms

Queue-snapshot at the memory peak:

```
115 totalTabs=5 totalPending=0
 60 totalTabs=6 totalPending=0
 25 totalTabs=6 totalPending=4
  9 totalTabs=6 totalPending=5
  4 totalTabs=7 totalPending=4
```

### Marginal cost

- Peak memory: 98.3 % × 8 GB = 7.86 GB
- Baseline: 2 GB
- Peak tabs: 7
- Marginal per tab: (7.86 − 2.0) / 7 = **836 MB / tab**

(Original plan estimated 625 MB. Re-derived against actual peak: 836 MB. Use this number, not the plan's.)

### Memory projection

|         N tabs | Memory used |  8 GB (today)   | 16 GB (resized) |
| -------------: | ----------: | :-------------: | :-------------: |
|        2 (MIN) |      3.7 GB |     46 % ✓      |     23 % ✓      |
|              4 |      5.4 GB |     67 % ✓      |     34 % ✓      |
|    **6 (MAX)** |  **7.1 GB** |   **89 % ✗**    |   **44 % ✓**    |
| **8 (HP_MAX)** |  **8.7 GB** | **109 % ✗ OOM** |   **55 % ✓**    |

The 16 GB resize is what makes HP_MAX=8 safe. On the existing 8 GB task, MAX=6 is already tight; HP_MAX=8 would OOM.

### Chosen values

- `MIN = 2`
- `MAX = 6`
- `HP_MAX = 8`
- `HIGH_PRIORITY_THRESHOLD = 9`
- `IDLE_CONTRACTION_MS = 60_000`
- `SHARED_CONTEXT_CAP = 12` (HP_MAX × 1.5)

### Cost delta

4 vCPU / 8 GB ($0.197/hr) → 2 vCPU / 16 GB ($0.152/hr) = **−23 %** per task. Doubles the memory ceiling while reducing spend.

## Automation runs and the worker lanes

An automation run is a run-command job at `automationInitiatedPriority` (5). It holds one warm prerender tab for the whole run, up to `MAX_RUN_SECONDS` (20 minutes), where a render gives its tab back within 60 seconds. This section records what a run's tab costs, the worker counts chosen against it, and how to measure it again. The lanes themselves are in the `automations` skill (_The queue tier and worker lane_).

### What a run costs its tab

The script runs in a QuickJS runtime on a Web Worker inside the tab, so its memory is the tab renderer's. The runtime's own heap is capped at 8 MB (`runtime.setMemoryLimit` in `packages/host/app/lib/realm-runner/worker.ts`). That cap doesn't bound the work the script asks the tab to do: card searches and reads, file reads and writes, captures and operation calls run on the tab's main thread through the host store (`RealmFsSession` in `packages/host/app/tools/run-realm-code.ts`). Count a run tab as one render tab on the strength of the readings below. The local runs searched, counted and wrote. The deployed runs called external APIs, made AI requests and wrote cards: about 12 API calls and 20 writes per staging run, and 9 API calls, 44–67 AI requests and 0–4 writes per long production run. A script dominated by captures or operation calls needs its own reading.

| Reading                        | Where                          | Value                                                                                                                     |
| ------------------------------ | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| One run's tab, first run on it | local dev stack, 2026-11-16    | 211 MB PSS / 342 MB RSS at its peak, settling to about 140 MB PSS                                                         |
| Further runs on the same tab   | local dev stack, 2026-11-16    | no measurable growth (3 minimal runs, then 3 runs of the catalog's card-count example over 60 cards)                      |
| Render tabs beside it          | local dev stack, 2026-11-16    | 151–464 MB PSS each                                                                                                       |
| Render tabs                    | staging, 24 h to 2026-11-16    | task working set at 1 tab and at 8 tabs: p50 1.2 → 4.5 GB, about 470 MB per tab; p95 2.2 → 5.0 GB, about 400 MB per tab   |
| A run tab arrives on a task    | staging, 24 h to 2026-12-03    | task's renderers +181 and +192 MB (2 arrivals, each with its run in flight at the second sample)                          |
| A render tab arrives on a task | staging, 24 h to 2026-12-03    | task's renderers +240 MB median, p25 201, p95 419 (133 arrivals)                                                          |
| One run on its warm run tab    | staging, 24 h to 2026-12-03    | renderers +10 MB median, −51 to +12 MB (13 runs of one automation, 7–19 s each, one mid-run sample per run)               |
| A run tab arrives on a task    | production, 40 h to 2026-12-03 | task's renderers +187 to +212 MB (4 arrivals, 2 with the run in flight at the second sample)                              |
| A render tab arrives on a task | production, 40 h to 2026-12-03 | task's renderers +285 MB median, p25 197, p95 767 (178 arrivals)                                                          |
| One run on its warm run tab    | production, 40 h to 2026-12-03 | renderers +24 and +31 MB, each run's median over its mid-run samples (2 runs of one automation, 9–11 minutes, 40 samples) |

Each place's readings are their own population: the local stack, staging and production differ in realms, load and fleet. Compare a run tab only with render tabs measured in the same place and window. An arrival reading is what bringing up a tab added to its task: a taken-over standby plus the fresh standby that replaces it, not the tab's own footprint. Run and render arrivals are measured the same way, so they compare. On staging, the 2 run-tab arrivals seen each added less to their task than the median render arrival, and one automation's runs added a median of 10 MB to their warm tab. In production, the 4 run-tab arrivals seen did the same, and two long runs of one automation added 24 and 31 MB to theirs. These are few arrivals, and each warm-tab reading comes from a single automation, so take a fresh reading before sizing for a different mix of scripts.

### The counts

|            | Worker tasks | Workers per task (all-priority / automation / high-priority) | Task memory | Heap limit per worker |
| ---------- | -----------: | :----------------------------------------------------------: | ----------: | --------------------: |
| staging    |            5 |                          1 / 1 / 3                           |    5120 MiB |                454 MB |
| production |            5 |                          1 / 1 / 3                           |   10240 MiB |               1222 MB |

`WORKER_AUTOMATION_PRIORITY_COUNT` is an SSM parameter the infra repo's boxel-worker config creates at 1 and then leaves to the console, like `WORKER_ALL_PRIORITY_COUNT` and `WORKER_HIGH_PRIORITY_COUNT`. The task count is the worker service's desired count, which Terraform doesn't change after it creates the service; set it with `aws ecs update-service --desired-count`. A change to the workers per task also changes `PRICING_WORKER_TASK_PROCESSES`, which Terraform doesn't update after creating it: edit it in the same deploy. A change to the task memory reaches `PRICING_WORKER_TASK_MEMORY_GB` at the next apply of the infra repo's boxel-realm-server config, which reads the worker's task definition; never edit it in the console (see the `pricing` skill).

Why these values:

1. **One automation worker per task** gives scheduled runs a lane that a system backlog, such as a full reindex, can't hold up. When no run is due, it serves user-initiated work, so it is never idle.
2. **At most tasks × (automation + all-priority) runs hold tabs at once: 5 × 2 = 10 per environment.** The all-priority workers also claim runs, so the automation count alone doesn't bound it. Fewer is usual: runs of one automation go one at a time (its `automation:<id>` concurrency group), and on one prerender server, runs of one realm and identity share one tab. The manager routes a run by its run affinity and sends it away from a busy run tab, so a second concurrent run of the same realm and identity takes a tab on another server when one has room.
3. **No prerender resize.** A run is below `PRERENDER_HIGH_PRIORITY_THRESHOLD` (9), so it can't grow the pool past `PRERENDER_PAGE_POOL_MAX`. `HP_MAX` stays the memory invariant, and a run tab costs no more than the render tabs beside it, locally, on staging and in production (_What a run costs its tab_). Check that the deployed threshold is 9: at 5 or less, runs reach the high-priority headroom and `HP_MAX` has to cover them too.
4. **The cost is tab occupancy, not memory.** With `MAX = 6` on 4 prerender tasks, the fleet has 24 ordinary tabs. A burst of due runs could hold 10 of them for up to 20 minutes, leaving 14 for index renders. Before raising the automation count, or adding worker tasks, project that split again, and add prerender tasks if index renders' `tabQueueMs` rises during run bursts. The infra boxel-prerender config's `recommended_prerender_ecs_count` output is not this bound: it divides every worker process by `PRERENDER_PAGE_POOL_MIN`, as though each held a steady `MIN`-sized share, and reads 13 for 5 tasks × 5 workers with `MIN = 2`.
5. **System-tier work waits behind runs on the all-priority lane.** Only the all-priority workers serve system-tier jobs (deployed tasks run no system-index lane). While an all-priority worker holds a run, its task serves no system-tier work, including while the run only waits for its realm and identity's tab. When every all-priority worker holds one, system indexing waits up to a run's time limit.
6. **Task memory keeps each worker's heap at least what four workers had.** The worker manager divides the task's memory across all its workers (`workerHeapLimitMb`). Five workers in a 4096 MiB task get 300 MB each. Staging's 5120 MiB gives each 454 MB, against 440 MB for four workers in 4096 MiB; production's 10240 MiB gives 1222 MB, against 1208 MB for four in 8192 MiB.

Cost at Fargate list prices in us-east-1 (staging on ARM64, production on X86_64), all worker tasks:

|                                 | Before (4 tasks) | After (5 tasks) | Change |
| ------------------------------- | ---------------: | --------------: | -----: |
| staging (2 vCPU / 4 → 5 GB)     |       $231/month |      $301/month |   +$71 |
| production (2 vCPU / 8 → 10 GB) |       $340/month |      $458/month |  +$118 |

Queue wait for runs that come due together is arithmetic. A run waits about (runs due ahead of it ÷ workers that can claim a run) × run length, and two runs of one automation never overlap. Runs of different automations that act as the same identity in one realm also take turns when they reach the same prerender server's tab, which happens when no other server has room. The later one holds its worker while it waits, and the wait comes off its script's time limit; when the limit passes before it gets the tab, it fails as `run-failed` saying it waited for a tab.

### Measuring a run's tab

**On a local dev stack.** Put an automation card in a realm whose direct writer is a registered Matrix user. The card adopts from `@cardstack/catalog/automation/automation#Automation`, links a script, and needs no triggers. `pnpm run-automation` (the `automations` skill) runs it without switching it on. Then sample the prerender server's Chrome renderers while it runs:

```sh
PRERENDER_PID=$(lsof -tiTCP:4221 -sTCP:LISTEN | head -1)
CHROME_PID=$(pgrep -P "$PRERENDER_PID" chrome | head -1)
# Every renderer under this prerender server's Chrome, with its PSS in MB.
# Linux only: it reads /proc.
while sleep 0.5; do
  for p in $(pstree -pT "$CHROME_PID" | grep -oE '\([0-9]+\)' | tr -d '()'); do
    grep -qa -- '--type=renderer' /proc/$p/cmdline 2>/dev/null || continue
    echo "$(date +%s) $p $(awk '/^Pss:/ {print int($2/1024)}' /proc/$p/smaps_rollup)"
  done
done
```

Run the automation a few times, 20 seconds apart, noting each start. The run's tab is the renderer that appears or grows at the first run's start. Compare its peak with the other renderers' over the same window.

**On staging or production.** `prerender-chrome-memory` and `prerender-queue-snapshot` are logged every 30 seconds (`PRERENDER_QUEUE_SNAPSHOT_INTERVAL_MS`), so a run of a few seconds can fall between two samples. An automation that runs every few minutes gives enough samples over a day. Without one, measure with a run that lasts at least two minutes, such as a script that repeats its searches until then:

```js
/* global realm */
const until = Date.now() + 120_000;
let searches = 0;
while (Date.now() < until) {
  await realm.cards.search({});
  searches++;
}
await realm.activity({ message: `${searches} searches`, current: 1, total: 1 });
```

Give its card a `seconds` cap above the loop's length. Then pull three kinds of line from every task in the window (`filter-log-events` on `ecs-boxel-prerender-server-<env>`): `prerender-queue-snapshot`, `prerender-chrome-memory`, and the completion line of every piece of work, which carries `total=<ms>`, `affinityType` and `affinityValue` (`visit prerendered`, `module prerendered`, `card captured`, `command-runner`; filter on `"affinityValue="`). Pair each snapshot with the memory line its task logged in the same second. A render takes well under a second, so it can start and finish between two 30-second samples without either showing it pending; the completion lines, read as intervals ending at their timestamp, are what catch it. Then take two readings:

1. **A run on its warm tab.** `automation_runs` gives each run's `started_at` and `finished_at` (read-only DB access, from the `aws-access` skill). The task running it is the one whose snapshot inside that window lists the run's affinity, `realm:<realm>#run:<identity>`, with `busy=…/command:1`. Another task can hold an idle tab of the same affinity, kept warm from an earlier run, so the `busy` count, not the affinity alone, picks the task. Keep only the mid-run samples whose task has the same affinities, tab counts and `chromeRenderers` as in its last sample before the run and its first after it, with nothing else pending, and with no completion line between the sample before and the mid-run sample other than the run's own `command-runner` line. The change in `chromeRendererSumMB` from the sample before is what the run added to its tab. Count a run once, at the median of its kept samples, so a long run's many samples don't outweigh short runs.
2. **A tab arriving.** Between two consecutive samples on one task, one affinity gains a tab, `chromeRenderers` rises by exactly one, every other affinity keeps its tab count and has nothing pending, and no completion line from another affinity falls between them. The change in `chromeRendererSumMB` is what bringing up that tab added to the task: the tab takes over a standby that was already a renderer, and the pool starts a fresh standby in its place (`#kickStandbyRefill` in `page-pool.ts`), so it is the new standby plus what the taken-over tab grew to, not the tab's own footprint. The same rule applied to render affinities gives the render arrivals to compare it with, from the same window. The arriving affinity's own work isn't held equal: note whether its work is pending in the second sample. A run affinity's arrivals are few, because its tab stays warm between runs.

## Pitfalls

- **Don't reuse stale marginal-cost numbers.** Re-derive every time. Workload changes shift the per-tab cost.
- **Don't ignore standby in the tab count.** The pool maintains `maxPages + 1` standbys; those count against memory the same as active tabs.
- **CPU < memory in priority for prerender.** If you're tempted to bump CPU, check the simultaneous-rendering count first. Almost always you can shrink CPU and grow memory for net wins.
- **80 % is the working ceiling, not the maximum.** Reserve the last 20 % for LRU growth, standby refresh churn, runtime-exception capture buffers, and Node V8 retained-heap overhead.
- **`HP_MAX` is the memory invariant, not `MAX`.** The pool can reach `HP_MAX` under any priority-10 burst; size memory for that worst case.
- **Every automation worker is a tab of demand.** An automation run is a run-command job, and a run-command job runs its command in a prerender tab (`prerenderer.runCommand`) at its job priority, holding the tab until the command returns. The workers that can claim one are the automation lane (`--automationCount`, `WORKER_AUTOMATION_PRIORITY_COUNT`) and the all-priority lane, and the automation lane also claims user-initiated work when no run is due. Raising `WORKER_AUTOMATION_PRIORITY_COUNT` raises the number of tabs the workers can hold at once across every worker task that the prerender manager routes here. Re-run the projection in Step 3 with that many more concurrent tabs before raising it. On the worker side, the worker manager divides its own task memory across every worker it starts, automation workers included (`workerHeapLimitMb`), so each added worker also shrinks every other worker's heap in that task. The same holds for a shadow-index worker (`--shadowIndexCount`, `WORKER_SHADOW_INDEX_COUNT`; see `node-index-diagnosis`): it holds no tab, but it counts in the division, so raise the task's memory with it.
- **Automation runs share warm tabs, one per realm and identity on each server.** A run never starts a tab of its own (ADR 025 §1.2): it goes to its automation realm's run affinity, `realm:<realm>#run:<identity>`, which the manager routes by that key (`routingAffinityKeyOf`), and the pool gives it a warm tab of that affinity or a standby; it never takes another affinity's tab (ADR 051 §1.2). Unlike other affinities, a run affinity keeps no orphan context: its BrowserContext closes with its last tab, so a run never opens a page in an orphaned context (`#keepsOrphanContext` in `page-pool.ts`). The pool holds a run affinity to **one** tab (`isRunAffinityKey`, `#tabCapFor` in `page-pool.ts`), so two runs of one realm and identity on one server take turns on that tab, while runs of different realms or identities each take a tab. The manager sends a run away from a server whose run tab for its realm and identity is busy (as the server's vacancy reports it, or with a run the manager sent there still unanswered) to a server with room, so one realm and identity can hold a run tab on every server with room. Count concurrent automation tabs as the runs in flight, at most the workers that can claim a run. A run holds its tab for its whole time limit, up to `MAX_RUN_SECONDS` (20 minutes), against the 60-second render timeout of everything else, so a few long runs pin tabs that index renders can't borrow until they finish. A run's tab takes its run token in the page's memory, not in the context's `boxel-session` (`runCommandAttempt` in `render-runner.ts`; see the `automations` skill), and the host drops it before the run answers. A run that never answers (its command times out in its tab, or the attempt throws) loses its tab: `runCommandAttempt` evicts the run's affinity, so a page that may still be running the script with the token never goes back to the pool. A run that gets no tab before its time limit (`tabWaitMs`) held none, so nothing is evicted: it answers `tabWait` and fails as `run-failed`.
- **Validate with a synthetic stress test before promoting to prod.** Concurrent catalog full reindex + simulated user reindex; pass criteria: high-priority p95 `tabQueueMs` < 1 s, memory peak < 80 %, CPU peak < 80 %, zero 145 s timeouts.

## Where to set the values

Two surfaces:

- **SSM parameters** at `/<env>/boxel/PRERENDER_*` drive the runtime envelope. The activation procedure (including the exact `aws ssm put-parameter` calls, the required force-deploy of the ECS service after, the validation gate, and the rollback path) lives in [`docs/aws-operations.md` → "Activate the dynamic-pool prerender server"](../../../docs/aws-operations.md#activate-the-dynamic-pool-prerender-server). Use that runbook rather than ad-hoc shell — it covers the pre-requisites that make the difference between a real activation and a runtime no-op.
- **ECS task definition** is in `cardstack/infra` at `configs/boxel-prerender/base/main.tf` (`cpu` and `memory` properties). Resize via Terraform PR + apply.

After applying values, re-run **Step 1** at +1 hour, +24 hours, +48 hours to validate. If memory stays under 80 % and tab-queue waits don't regress, promote to prod with the same values (or adjust per the projection if prod's load profile differs).
