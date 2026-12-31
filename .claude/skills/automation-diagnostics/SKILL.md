---
name: automation-diagnostics
description: >-
  Operator runbook for an automation that didn't run, ran late, failed, ran
  slowly or cost more than expected, in a deployed environment or locally.
  Takes Claude from a report like "my automation didn't run last night" to the
  automation's row, its runs, each run's `run-command` queue job and
  reservation, its run log (Postgres and Loki), its milestones, the index
  passes its commit caused, its timings at every boundary and its charges.
  Covers the `boxel:automation-runs` telemetry channel (one JSON line per
  boundary a run crosses: enqueued, claimed, admitted, script, commit,
  finished, index-pass, charged, and the prerender server's run `capacity`),
  the ids every line of a run carries (automation, run, job, attempt), and
  queue wait and prerender capacity for automation runs, the Automations
  dashboard's Batched AI panels (Open Batched AI, completion time against
  deadline, fallbacks to the normal price, Unsettled Batched AI), and the six
  alerts (tick stopped, runs made up by reconcile, pricing check failed in
  the realm server or worker, pricing check failed in the prerender server,
  runs waiting for a worker, Batched AI unsettled 24 hours after submission):
  what each means and the first steps for it, and the batch completion
  webhook's signing secret: what each `ai-batch-callback` log line means and
  the `check-ai-batch-webhook` script that checks the secret end to end with a
  probe batch and cleans up after it. Use when an operator
  or a person asks why an automation didn't run, ran twice, ran late, failed,
  was slow, paused itself or charged what it did, or when automation runs'
  queue wait or prerender capacity is in question, when a batch of AI
  requests ran late, fell back to the normal price or stays unsettled, or when
  one of those alerts fires, or when the completion webhook is refused (401),
  a batched run goes on only at the minute tick, or the signing secret is set
  or rotated.
allowed-tools: Read, Grep, Glob, Bash
---

# Automation diagnostics

An automation is a card. Its server half is one `automations` row; each time
it runs there is one `automation_runs` row, run by one `run-command` queue job.
This skill walks from the report to the evidence, in the order the run
happened. The `automations` skill explains how each piece works; read it when
a step below needs the why.

**Access.** Postgres in staging and production goes through the `aws-access`
skill (SSM port-forward, `claude_readonly_user`); every table below is
readable there. Loki goes through the `tail-logs` skill. Keep Loki windows
short (`--since` as small as the question allows): a day of realm-server and
worker lines is gigabytes for the hosted Loki to scan.

## The ids

Lines about a run carry the same ids, so one id reaches the rest:

| id           | What it is                                                     | Where it lives                                                                 |
| ------------ | -------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `automation` | the automation card's id, as rows hold it (an RRI)             | `automations.automation_id`, `automation_runs.automation_id`                   |
| `run`        | the run's uuid                                                 | `automation_runs.id`; `credits_ledger.run_id`; `runIndexing.runId` in job args |
| `job`        | the run's `run-command` queue job                              | `jobs.id`, with `concurrency_group = 'automation:<automation>'`                |
| `attempt`    | the job reservation that owns the run (one per try of the job) | `automation_runs.attempt` = `job_reservations.id`                              |

The job's `args` carry the run too: `args->'commandInput'->>'runId'`, and
`args->>'dedupeKey'` is `automation:<automation>:<trigger>:<slot>`.

The log forms:

- worker lines: `[automation-run] automation=<id> run=<id> job=<n> attempt=<n> …`
- run log lines: `[automation-run-log] automation=<id> run=<id> job=<n> seq=… kind=… msg="…"`
- telemetry: `{"channel":"boxel:automation-runs","kind":"…","automation":"…","run":"…","job":…,"attempt":…}`
  and `{"channel":"boxel:automation-milestones",…,"job":…}`

A run's lines carry the job of the attempt that owns it once a worker has
claimed it. Before that, the tick's trigger line carries the job the tick
enqueued, and a run canceled or abandoned while still pending names its
unclaimed job on its finish line and `finished` event. A line with no `job=`
belongs to a run whose job couldn't be found then (a slot that joined an
earlier pending run, or a job already gone); step 4's query finds it from the
run's key.

## "My automation didn't run last night"

Work down until a step explains it.

### 1. Find the automation

From the card's URL, match on its path; the stored id is the canonical form,
not the served URL:

```sql
SELECT automation_id, realm, payer, state, pause_reason, paused_by,
       next_run, last_enqueued_at, last_started_at, last_finished_at, last_result,
       trigger_runs, switched_on_at
  FROM automations WHERE automation_id LIKE '%<card path>';
```

- **No row**: the automation isn't switched on, or was removed (by a person,
  by deleting the realm, or because the card was deleted or stopped being an
  automation). Nothing ran it.
- **`paused`**: `pause_reason` says why. The `automations` skill's _Inspecting
  an automation_ lists each reason and who can resume it.
- **`waiting-for-credits`**: the payer's balance was under the minimum when
  the run came due. Check the payer's ledger (step 7).
- **`paused` with `realms-changed`, `realm-access-lost`,
  `read-realm-archived` or `read-realm-deleted`**: the card names another
  realm for its runs to read that the payer didn't agree to, that the payer
  no longer directly writes, or that someone archived or deleted.
  `pause_problems` names the realm. The `automations` skill's _Other realms a
  run reads_ says how each clears; `caps_snapshot->'readRealms'` holds the
  realms the payer agreed to, `caps_snapshot->'writeRealms'` those the runs
  may write, and a deleted realm is already gone from both.
- **`done`**: every trigger is spent (past `until`, or `count` reached).
- **`active` with `next_run` in the future, past last night**: the schedule
  placed no run last night. Read the card's triggers (cron, time zone, `until`,
  `count`); the `automations` skill's _Trigger timing_ covers how the next run
  is computed.
- **`active` with `next_run` long in the past**: the tick isn't claiming it.
  Go to step 2.

### 2. Is the tick running?

The tick is a system cron job that enqueues due runs every minute.

```sql
SELECT id, status, created_at, finished_at
  FROM jobs WHERE job_type = 'automation-tick'
 ORDER BY created_at DESC LIMIT 5;
```

No recent tick jobs means the scheduler stopped enqueueing them (look for
`automation-tick cron failed to enqueue job` in the worker logs; the worker
manager runs the cron). Recent tick
jobs that are `rejected`, or never `resolved`, point at the worker. The tick
records what it did on the row: `last_enqueued_at` moves each time it enqueues
a run.

### 3. Find the runs

```sql
SELECT id, trigger, slot, state, dry_run, attempt, error_reason, error_message,
       canceled_by, created_at, started_at, admitted_at, commit_started_at,
       committed_at, finished_at, prerender_tab_ms, call_api_calls, writes
  FROM automation_runs
 WHERE automation_id = '<automation>'
 ORDER BY created_at DESC LIMIT 20;
```

`slot` is the scheduled instant for a cron or one-time trigger (the click's
id for Preview and Run now, labelled `manual`). A run for last night's slot
that is:

- **missing**: nothing enqueued it. Steps 1 and 2.
- **`pending`**: enqueued, never claimed. Step 4 (queue wait).
- **`running`** long after its time limit: the attempt died. If the job has
  a reservation left, its next try takes the run over; otherwise the reconcile
  pass closes it. The `automations` skill's _Diagnosing a run_ covers it.
- **`error`**: `error_reason` says why. A run admission refused ends before
  its script runs, and its log has an `admission` line naming the code (the
  `automations` skill's _Admission_ lists them). `timed-out`, `call-failed` and
  `script-error` after the script started are the script's own; `run-failed`
  is the runner or the platform failing it. Read the run log (step 5).
  An automation that writes other realms commits every realm together. A
  run that ended before deciding its commit (a realm would refuse: the log
  line has `data.refusedBy`) wrote nothing anywhere. A run that ended as
  `commit-pending` decided its commit and hasn't landed in every realm yet;
  reconcile keeps writing the rest, and the run becomes complete once the
  last realm lands. Each realm's part is a row in
  `automation_run_realm_commits`:

  ```sql
  SELECT realm_url, decided_at, committed_at, applying_at
    FROM automation_run_realm_commits WHERE run_id = '<run>'
   ORDER BY realm_url;
  ```

  A row with `committed_at` empty is still to land. When it stays that way
  across reconcile passes, the realm's log has the refusal, as
  `run-token call ... held` (the identity is no longer a direct writer) or
  the commit's refusal code; once the cause is fixed, the next pass lands it.
  The `automations` skill's _Writes in another realm_ covers the commit.

- **`canceled`**: `canceled_by` names the person; empty means an automatic
  pause or a remove, and `error_reason` names which.
- **`complete`**: it ran. The question is what it did: steps 5 and 6.

### 4. The run's queue job

```sql
SELECT j.id, j.status, j.priority, j.concurrency_group, j.created_at,
       j.finished_at, jr.id AS reservation, jr.worker_id, jr.created_at AS claimed_at,
       jr.locked_until, jr.completed_at
  FROM jobs j LEFT JOIN job_reservations jr ON jr.job_id = j.id
 WHERE j.concurrency_group = 'automation:<automation>'
   AND j.args->'commandInput'->>'runId' = '<run>'
 ORDER BY jr.id;
```

- Claim minus `created_at` is the run's queue wait. Automation runs are
  priority 5 and run one at a time per automation (`concurrency_group`), so a
  long wait is either a backlog on the automation worker lane or the same
  automation's previous run still holding the group.
- Several reservations are retries; `automation_runs.attempt` names the one
  that owns the run.
- `worker_id` names the worker process; its own lines are in the worker logs
  (`tail-logs --service worker --worker-id <id>`).

### 5. The run's log and milestones

Postgres holds the run's log as the console shows it:

```sql
SELECT seq, at, source, kind, level, script_line, message, data
  FROM automation_run_log WHERE run_id = '<run>' ORDER BY seq;

SELECT position, name, started_at
  FROM automation_run_milestones WHERE run_id = '<run>' ORDER BY position;

SELECT position, milestone_position, text, reported_at
  FROM automation_run_tasks WHERE run_id = '<run>' ORDER BY position;
```

Platform lines are the trigger, admission, each `callApi` call (status, ms,
bytes), each `resolve` call (model, status, ms, cost), the commit (files, ms)
and the finish. Script lines are its console, activity, plan, milestones,
tasks, one `transform` line and its uncaught error. A log past its cap ends with how many lines were dropped.

The `transform` line tallies the run's `realm.transform` calls, which run in
the tab and reach no realm server: `data.calls`, `data.failed`, `data.ms` (the
time their programs ran in the transform worker) and `data.inBytes` /
`data.outBytes`. The tab sends it once, as the run settles, and only for a run
that made a call. A run that ran out of time with a large `data.ms` spent its
time transforming; failed calls are each in the script's own `error` or
console line when the script reported them. A run whose log has no
`transform` line made no call; or its tab never settled the run (a lost tab, a
`job-lost` run), so it never sent the line; or its log reached its line cap
first; or its tab reached a realm server that reads no `transform` line and
sent the rest of the log without it.

The same lines reach Loki, anchored on their tags. Whichever process stored a
line logs it: the realm server for the tab's lines and its own calls, the
worker for the trigger, admission and finish lines, so read both:

```bash
for service in realm-server worker; do
  packages/observability/scripts/tail-logs.sh --env staging --service $service \
    --regex '\[automation-run-log\] automation=\S+ run=<run> ' --since 1h --no-follow
done
```

The worker's own lines for the attempt (claim, refusal, finish):

```bash
packages/observability/scripts/tail-logs.sh --env staging --service worker \
  --regex '\[automation-run\] automation=\S+ run=<run> ' --since 1h --no-follow
```

### 6. Timings at every boundary

The `boxel:automation-runs` channel has one line per boundary. All timestamps
are ISO; every duration is in ms.

| `kind`       | Written by                                            | Carries                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------ | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `enqueued`   | worker (the tick); realm-server (Preview, Run now)    | `realm`, `trigger`, `triggerKind`, `dryRun`, `scheduledAt`, `enqueuedAt`, `scheduleLagMs` (how late the enqueue was)                                                                                                                                                                                                                                                                                                                                                                                   |
| `claimed`    | worker                                                | `claimedAt`, `queueWaitMs` (enqueue → claim, by the database clock), `lane`, `priority`                                                                                                                                                                                                                                                                                                                                                                                                                |
| `admitted`   | worker                                                | `admitted`, `reason` (a refusal's code), `at`, `admissionMs` (claim → answer)                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `script`     | worker                                                | `tabRequestedAt`, `tabAnsweredAt` (the worker's clock), `scriptStartedAt`, `scriptEndedAt` (the tab's clock), `scriptMs`, `tabLaunchMs` (the prerender server's own measure from the call's arrival, transit excluded), `tabQueueMs`, `tabStartupMs`, `tabReused`, `tabWaitHeldByAnotherRun` (only on a run that got no tab before its time limit), `tabMs` (what compute is charged on), `prerenderRequestId`, `tabJsHeapUsedMB`, `tabJsHeapTotalMB`, `tabDomMB`, `tabBuffersMB`, `outcome`, `reason` |
| `commit`     | worker                                                | `outcome` (`committed`, `refused`, `failed`), `code`, `status`, `commitSentAt`, `answeredAt`, `ms`, `tries`                                                                                                                                                                                                                                                                                                                                                                                            |
| `finished`   | whoever ended the run                                 | `state` (as the run ended; see below), `lateCommit`, `errorReason`, `canceledBy`, every row timestamp, `totalMs` (created → finished), `runMs` (started → finished), `prerenderTabMs`, `callApiCalls`, `callApiResponseBytes`, `resolveCalls`, `writes`, `aiCreditsSpent`                                                                                                                                                                                                                              |
| `index-pass` | worker (the last index or render job)                 | `indexJob`, `completedAt`, `workerProcessSeconds`, `prerenderTabSeconds`                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `charged`    | worker                                                | `chargeKind` (`run`, `run_indexing`), `result` (`charged`, `already-charged`, `nothing-to-charge`, `no-payer`, `no-prices`), `credits`, the usage it priced                                                                                                                                                                                                                                                                                                                                            |
| `capacity`   | prerender server, every 30 s while it holds a run tab | `runTabs`, `runningRuns`, `queuedRuns`, `totalTabs`, `maxTabs`                                                                                                                                                                                                                                                                                                                                                                                                                                         |

One run, every boundary:

```bash
for service in realm-server worker; do
  packages/observability/scripts/tail-logs.sh --env staging --service $service \
    --regex '"channel":"boxel:automation-runs".*"run":"<run>"' --since 1d --no-follow
done
```

`finished.state` is the state the run ended in. A run that ended as an error
while its claimed commit was in flight (`commit-interrupted`, or abandoned)
becomes `complete` on its row if the batch lands afterwards, and that writes a
second `finished` with `state: "complete"` and `lateCommit: true`. Take a run's
last `finished` as its outcome.

The worker manager prefixes every line its workers write with
`[worker <name> priority <n>]: `, so a LogQL query over worker lines strips
that prefix before parsing the JSON:

```logql
{service="worker", env="$env"} |= "boxel:automation-runs" | json
  | line_format `{{ if .log }}{{ regexReplaceAll "^\\[worker [^\\]]+\\]: " .log "" }}{{ else }}{{ regexReplaceAll "^\\[worker [^\\]]+\\]: " __line__ "" }}{{ end }}`
  | json | channel="boxel:automation-runs"
```

Reading the gaps:

- `enqueued.scheduleLagMs` large: the tick ran late (step 2).
- `claimed.queueWaitMs` large: the automation lane was backed up, or the
  automation's previous run held its concurrency group.
- `script.tabLaunchMs` large with `tabQueueMs` large: the run waited for its
  affinity's tab, which another run of the same realm and identity held. With
  `tabStartupMs` large: a cold tab. Follow `prerenderRequestId` into the
  prerender server's lines for the call.
- `script.tabWaitHeldByAnotherRun` present: the run got no tab before its time
  limit and its script never started. The run fails as `run-failed` with "The
  run waited N s for a tab while …". `true` means another run of the same realm
  and identity held its tab (the wait is in `tabQueueMs`); `false` means the
  prerender server had no tab free (`tabQueueMs` is 0, and `tabLaunchMs` is the
  whole wait).
- `scriptStartedAt` minus `tabRequestedAt` much larger than `tabLaunchMs`: the
  time went to the call's transit to the prerender server and the tab's setup
  before the script, not to waiting for a tab. The two clocks differ, so read
  small gaps loosely.
- `scriptMs` near the run's `seconds` cap: the script ran out of time. The
  run log's `callApi` and `resolve` lines say which calls took it, and the
  milestone telemetry says which stage.
- `commit.tries` above 1: a write was staged while the commit started
  (`overlay-changed`), or the answer was lost.

Milestones, as each run ends, on their own channel with `ms` per milestone:

```bash
for service in realm-server worker; do
  packages/observability/scripts/tail-logs.sh --env staging --service $service \
    --regex '"channel":"boxel:automation-milestones".*"run":"<run>"' --since 1d --no-follow
done
```

### 7. Index passes and charges

The run's commit is indexed by jobs that carry the run in their args:

```sql
SELECT id, job_type, status, created_at, finished_at,
       args->'runIndexing' AS run_indexing, result->'chargedRunIndexing' AS charged
  FROM jobs WHERE args->'runIndexing'->>'runId' = '<run>' ORDER BY id;
```

The last of them charges the run's indexing (`index-pass` and `charged` with
`chargeKind: "run_indexing"` on the channel). The `indexing-diagnostics` skill
explains what those passes measured.

Charges referencing the run:

```sql
SELECT id, charge_kind, credit_amount, pricing_version, created_at
  FROM credits_ledger WHERE run_id = '<run>' ORDER BY created_at;
```

- `run`: the run's compute (`prerender_tab_ms`) and network
  (`call_api_response_bytes`), written when the run ends.
- `run_indexing`: the indexing its commit caused, written when the last index
  or render job is done.
- AI: each `resolve` call, as it is made; `ai_credits_spent` on the run row is
  their sum.
- Storage is charged daily per automation, not per run.
- `file_traffic`: what runs read from and wrote to the shared filesystem,
  charged daily per automation and person (the payer for the automation's own
  runs, whoever started it for a Preview or a Run now). Nothing records it per
  run. The bytes and credits of each day are in `automation_file_traffic_days`,
  where they show within seconds, before any charge:

  ```sql
  SELECT day, payer, by_hand, read_bytes, written_bytes, credits
    FROM automation_file_traffic_days
   WHERE automation_id = '<automation>' ORDER BY day DESC;
  ```

A `charged` event with `result: "no-prices"` means the process's pricing check
failed and nothing was written; `no-payer` means the payer has no `users` row.

## Capacity

The prerender server reports its run capacity on the same channel while it
holds any run tab. A run holds one tab of its affinity (its realm and
identity) for its whole script, so `runningRuns` is the runs that server runs
at once, and `queuedRuns` the runs waiting for a tab one of them holds (a tab being
closed counts as neither).

```logql
max by (instance) (max_over_time({service="prerender", env="$env"} |= "boxel:automation-runs"
  | json | line_format "{{ if .log }}{{ .log }}{{ else }}{{ __line__ }}{{ end }}" | json
  | channel="boxel:automation-runs" | kind="capacity" | unwrap runningRuns [5m]))
```

Queue wait for automation runs, across runs:

```logql
quantile_over_time(0.95, {service="worker", env="$env"} |= "boxel:automation-runs"
  | json
  | line_format `{{ if .log }}{{ regexReplaceAll "^\\[worker [^\\]]+\\]: " .log "" }}{{ else }}{{ regexReplaceAll "^\\[worker [^\\]]+\\]: " __line__ "" }}{{ end }}`
  | json | channel="boxel:automation-runs" | kind="claimed" | unwrap queueWaitMs [15m])
```

The tab's memory as a run's command ended is on its `script` event
(`tabJsHeapUsedMB`, `tabDomMB`, `tabBuffersMB`). It is the whole tab's heap,
the host app and whatever earlier runs on the tab left uncollected beside
this run's own, so read it as the tab's footprint, not the run's cost; it is
absent when the tab didn't answer the read within 200 ms. The prerender server's
own memory lines (`prerender-heap`, `prerender-chrome-memory`) cover the
whole task.

## The Automations dashboard

The **Automations** dashboard in Grafana (folder Boxel Status, `/d/boxelautomations`,
defined in `packages/observability/grafanactl/resources/dashboards/boxel-status/automations.json`)
answers most of the questions above at a glance, across every automation, and
the dashboard's Realm, Automation, Payer and Trigger filters narrow every run
panel. Payer names the person a run acts as and charges
(`automation_runs.acts_as`): the automation's payer for a scheduled run,
whoever clicked for a Preview or Run now. Every panel reads Postgres except
_Prerender run capacity_, which reads Loki.

| Question                                                             | Where on the dashboard                                                                                                                                                                                                                                                                                                                                            |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Is the automation on, paused or waiting for credits? (step 1)        | _Now_: Active automations, Paused, Waiting for credits; the _Automations_ table shows each automation's state, pause reason, next run and last result                                                                                                                                                                                                             |
| Did the automation's runs happen, and how did each run end? (step 3) | _Runs by state_ (by each run's current state, with `waiting` for a run that waits on a batch of AI requests); the _Runs_ table, one row per run with the run id                                                                                                                                                                                                   |
| Why did runs fail? (step 3)                                          | _Errors by reason_ (`error_reason`); the _Runs_ table's error reason and error message                                                                                                                                                                                                                                                                            |
| Did a slot start nothing because a run still waited to start?        | _Skipped slots_ (stat and panel, by trigger): the tick's `trigger` log lines with `skipped`                                                                                                                                                                                                                                                                       |
| Does the tick run late? (step 2)                                     | _Queue wait and schedule lag_: schedule lag p95 measures a scheduled run's slot to the tick enqueuing the run                                                                                                                                                                                                                                                     |
| Do runs wait for a worker? (step 4)                                  | _Runs pending_, and _Oldest unclaimed automation run_, which runs the same query as the "Automation runs waiting for a worker" alert; _Queue wait and schedule lag_ for runs a worker claimed (enqueue → first claim)                                                                                                                                             |
| Do runs take long? (step 6)                                          | _Run time_: started → finished p50, p95 and max, and enqueue → end p95                                                                                                                                                                                                                                                                                            |
| How many runs hold prerender tabs, and does any server queue runs?   | _Runs in flight_ (Postgres, every server together): runs claimed and not yet ended, an upper bound on tabs in use, since a claimed run also counts during admission, while waiting for a tab and while committing; the collapsed _Prerender capacity (Loki)_ row shows each server's running and queued runs from the `capacity` events, over the last 15 minutes |
| What did runs write, call and download?                              | _Writes and calls_ (writes, callApi calls, resolve calls); _Downloaded and prerender time_, the two quantities a run's own charge prices                                                                                                                                                                                                                          |
| What did an automation or a run cost? (step 7)                       | _Credits charged_ and _AWS cost_ stats; _Credits charged by kind_ and _AWS cost by kind_; credits charged and AWS cost per automation (_Automations_) and per run with the run's pricing version (_Runs_)                                                                                                                                                         |
| Which pricing version priced the charges?                            | _Pricing versions_ stat and table: per version and charge kind, the margin (1 for an AI kind, which records the writing process's version), the time a process first recorded the version, and the charges, credits charged and cost                                                                                                                              |
| Does the margin cover our cost, and which kind charges too little?   | _Cost coverage_: the pricing skill's cost coverage report over the dashboard's time range, with the margin in credits beside coverage                                                                                                                                                                                                                             |
| Are batches of AI requests open, and are any past the deadline?      | _Batched AI_ row: _Open Batched AI_, _Batched AI past the deadline_; the _Unsettled Batched AI_ table, one row per batch with OpenRouter's status as last read                                                                                                                                                                                                    |
| Do batches end before the deadline?                                  | _Batched AI completion time against deadline_: submission → OpenRouter's final status p50, p95 and max, beside the median deadline                                                                                                                                                                                                                                |
| Did runs send a batch's requests at the normal price, and why?       | _Batched AI fallbacks_ stat; _Batched AI fallbacks to the normal price_, split into **Deadline reached** and **Batched AI failed, expired or canceled**                                                                                                                                                                                                           |
| Does a batch stay unbilled?                                          | _Batched AI unsettled after 24 hours_, which counts the batches the "Batched AI unsettled 24 hours after submission" alert fires for; _Batched AI still to bill_; a submit that may have left a batch with no row is a Sentry event tagged `ai-batch-submit` (the `pricing` skill's runbook)                                                                      |

The cost panels attribute charges the way step 7 does: `run`, `run_indexing`
and `batched_ai` by the run each charge names, `ai` when a run made the
request, and `storage` and `file_traffic` by the automation, so neither shows
on a run. The last index pass of a run writes
the run's indexing charge, so a recently finished run can still gain credits.
AWS cost prices each charge's usage at the unit rates of the charge's own
pricing version (the `credit_charge_costs` view), so a charge with no usage
rows or at an unrecorded version adds credits and no cost; _Cost coverage_
counts such charges as unpriced. _Cost coverage_ covers every consumption
charge, not only automation charges, and the filters do not narrow the report.

The Batched AI panels read `ai_batches`, one row per batch of AI requests a
run sent (the `pricing` skill covers the row). Realm, Automation and Payer
narrow the Batched AI panels by the batch's own `realm`, `automation_id` and
`acts_as`, and Trigger by the trigger of the batch's run. A batch is **open**
while OpenRouter's status as last read is not final (`completed`, `failed`,
`expired` or `cancelled`) and the settle job hasn't settled the batch. A
**fallback** is a batch with `deadline_missed_at`: a run read the batch at or
after the batch's deadline and found the batch unusable, so the run sent the
batch's requests at the normal price and discarded the batch's results. The
fallback is **Batched AI failed, expired or canceled** when OpenRouter had
already ended the batch as `failed`, `expired` or `cancelled` by then
(`finalized_at` at or before `deadline_missed_at`), and **Deadline reached**
otherwise, including a `completed` batch whose results OpenRouter doesn't
return. The console's run timeline makes the same split. The settle job bills
a fallback batch like any batch. _Batched AI completion time against deadline_
counts only batches OpenRouter has ended, by each batch's submission time; the
open stats and the _Unsettled Batched AI_ table cover the rest.

Use the dashboard to find a run, then follow the steps above: copy the run id
from the _Runs_ table into step 4's query.

## Locally

The same tables are in the dev database (`psql` against the local stack), and
`tail-logs.sh --env local` reads the local Loki when the observability stack
is up. `packages/realm-server/scripts/run-automation.ts` starts one run by
hand; the `automations` skill's _Running one automation by hand in
development_ covers it.

## Alerts

Six Grafana alert rules watch the scheduler and the batches of AI requests
runs send. They live in
`packages/observability/provisioning/alerting/automations-group.json`, carry
the label `area=automations`, and go through Grafana's default notification
policy. Each evaluates every minute, except the prerender server's pricing
check, which evaluates every 5 minutes because it reads the busiest stream on
Loki. Each one's summary repeats the first steps below.
A notification named `DatasourceError` with one of these rule names means
Grafana couldn't run the query; the fault is the data source (Postgres or
Loki), not the scheduler or the batches.

| Alert                                            | Fires when                                                                                                      | Reads                                                  |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `Automation tick stopped`                        | no `automation-tick` job has resolved for more than 300 s                                                       | Postgres `jobs`, `automations`                         |
| `Automation runs made up by reconcile`           | a reconcile pass made up a run in the last 10 minutes                                                           | Loki, worker lines tagged `automation-reconcile:`      |
| `Pricing check failed`                           | a realm-server or worker process logged `pricing check failed in` in the last 10 minutes; one alert per service | Loki                                                   |
| `Pricing check failed in the prerender server`   | a prerender process logged `pricing check failed in` in the last 6 minutes                                      | Loki                                                   |
| `Automation runs waiting for a worker`           | the oldest automation run a worker could claim has waited more than 60 s, held for 5 minutes                    | Postgres `jobs`, `job_reservations`, `job_claim_holds` |
| `Batched AI unsettled 24 hours after submission` | a batch the settle job hasn't settled is more than 24 hours old, held for 15 minutes; one instance per batch    | Postgres `ai_batches`                                  |

### Automation tick stopped

The tick resolves several times a minute (every worker manager enqueues one;
a waiting tick absorbs the rest), so five minutes with none resolved is the
tick down, not a slow minute. The rule looks for the newest resolved tick
among the newest 5,000 jobs. When none is there:

- **An automation is switched on** (a row in `automations`): the value counts
  from the oldest of those jobs, or the oldest tick waiting if that is older.
  It is then a lower bound on the outage, and the rule keeps firing however
  long the tick stays down.
- **None is switched on**: a stopped tick delays nothing, so only a tick that
  is enqueued but never succeeds fires it, counted from the oldest tick
  waiting. With no waiting tick the rule stays quiet, which is also how it
  reads in an environment that doesn't run the scheduler.

While the tick is down no scheduled run starts. Run step 2's query:

- **No recent `automation-tick` rows**: no worker manager's cron is
  enqueueing them. Look for `automation-tick cron failed to enqueue job` in
  the worker logs, and check the worker managers are up.
- **Recent rows left `unfulfilled`**: no worker claims them. The tick is
  priority 5, claimed by the same two pools as automation runs (see _Automation
  runs waiting for a worker_), so check what those workers are busy with on the
  Job Queue dashboard.
- **Recent rows `rejected`**: the tick fails as it runs. Its error is in the
  worker logs (`--filter 'automation-tick'`).
- **A tick `unfulfilled` with a live reservation for minutes**: one tick is
  taking that long. The worker's `automation-tick:` lines name the
  automations it handled.

When the tick resumes, reconcile makes up one late run per trigger that
missed its time, so expect the reconcile alert to follow.

### Automation runs made up by reconcile

Reconcile makes up a run when an outage cost one, so this alert means some
run didn't happen when it should have. Read the make-up lines; each names the
automation, trigger, slot and run:

```bash
packages/observability/scripts/tail-logs.sh --env staging --service worker \
  --filter 'automation-reconcile: ' --since 30m --no-follow
```

- **`was overdue; made up run`**: a due time passed with nothing enqueued.
  The tick was down or late: check the tick alert and step 2. A burst of these
  right after a deploy means the tick missed minutes while the worker
  managers restarted.
- **`had no live job; enqueued it again`**: a pending run's queue job was
  lost (it ran out of reservations or finished without ending the run). Read
  the run's job and reservations (step 4); reservations closed `killed` or
  `interrupted` mean workers died under the run.
- **`<step> made up <n> run(s)`**: a registered reconcile step made up its
  own runs.

Lines saying `had no live job and ended` are runs reconcile ended rather than
made up; they don't fire this alert, but they come from the same lost jobs.

### Pricing check failed

A process whose startup pricing check fails has no prices: it admits no new
automation run (admission `pricing-unavailable`), submits no batch, and
writes no metered charge (`charged` with `result: "no-prices"`) until its `PRICING_*`
variables are fixed and it restarts. The failing line names every bad
variable and its problem. The alert resolves 10 minutes after the line while
the process has no prices, so a resolved alert says nothing about
recovery: confirm that each restarted process logged `pricing check passed in`
with the expected pricing version. The `pricing` skill covers the variables
and how to change one.

### Pricing check failed in the prerender server

The prerender server runs the same startup check, but nothing it does reads
its prices, so renders and automation run tabs carry on. The failure means
its task has `PRICING_*` variables that are missing or wrong:

- **A bad value**: the prerender task takes the same SSM parameters as the
  realm server and the worker, so each of those that starts after the change
  fails its check too and runs without prices. Fix the parameter and redeploy
  all three (the `pricing` skill's steps).
- **A missing variable**: the prerender task wires in only the pricing
  parameters that existed when its config was applied. A parameter created
  after that is missing until the prerender config is applied again.

The rule reads the prerender log stream, the busiest on Loki, so it evaluates
every 5 minutes over the last 6 minutes of lines, in its own group
(`automations-prerender-group`). The extra minute covers a line that reaches
Loki just after an evaluation. Like the realm-server and worker rule, it
resolves once the line leaves its window, so confirm that each restarted
prerender process logged `pricing check passed in`:

```bash
packages/observability/scripts/tail-logs.sh --env staging --service prerender \
  --filter 'pricing check' --since 15m --no-follow
```

### Automation runs waiting for a worker

The rule takes the oldest unfulfilled automation `run-command` job with no
live reservation, and measures its wait from the job's creation or from the
end of its last attempt. A run behind its own automation's running run (its
concurrency group) or under a claim hold is waiting for that, not for a
worker, and is left out while it waits. Once released it counts from its
creation, so it reads over a minute at once, and the 5-minute hold is its
whole bar. So the alert means claimable runs have gone unclaimed for minutes:
the workers serving automation runs are not keeping up.

Two worker pools claim automation runs (priority 5), each strictly oldest
first:

- **All-priority workers** serve every tier, so an older system backlog (a
  deploy's reindex, a big catalog sync) holds runs behind it.
- **Automation workers** (`WORKER_AUTOMATION_PRIORITY_COUNT`; 0 by default,
  and then the all-priority workers are the only ones) also take
  user-initiated jobs at priority 10, so a burst of saves fills them.

First steps:

- Check the Job Queue dashboard for what both pools are busy with: pending
  jobs by priority and type, in-flight work, and how many workers each pool
  has.
- Long-running runs fill the lane: the `finished` events' `runMs` show which
  automations hold workers longest.
- Once runs are claimed, the `claimed` events' `queueWaitMs` (the _Capacity_
  query above) show the waits they had.

### Batched AI unsettled 24 hours after submission

The settle job bills a batch once OpenRouter ends the batch, and reads every
unsettled batch every five minutes (the `pricing` skill, _The settle job_).
OpenRouter ends every batch within 24 hours, so a batch still unsettled 24
hours after submission is a batch the settle job can't finish. The rule runs
the `pricing` skill's "Batches still unsettled a day after submission" query
with one row per batch, so each stuck batch is a separate alert instance,
labelled `batch_id` and valued at the hours since submission. An instance
fires once the batch stays unsettled for 15 minutes, three settle passes, so a
batch that OpenRouter ends right at 24 hours and the next pass settles never
fires. A batch that stays stuck keeps the batch's instance firing, and every
other batch that gets stuck fires a separate instance with a separate
notification. Until the settle job settles a batch, the batch's cost reads as
pending, and the batch holds credits against the payer's balance and the
automation's caps.

Start from the dashboard's _Unsettled Batched AI_ table: OpenRouter's status as
last read (`state`, `state_read_at`) and when the settle job last read the
batch (`settle_read_at`).

- **`settle_read_at` older than about 15 minutes**: no settle pass reaches the
  batch. A pass reads up to 500 unsettled batches, those read longest ago
  first, so a stale `settle_read_at` means passes aren't running, or more than
  500 batches wait. Read the newest `ai-batch-settle` rows in `jobs`: none
  recent means no worker manager's cron enqueues the job (the worker logs
  `ai-batch-settle cron failed to enqueue job`), rows left `unfulfilled` mean
  no worker claims the job, and `rejected` rows carry the pass's error.

Otherwise a pass reads the batch every five minutes and can't finish the
batch. A pass that only finds batches still open logs nothing at the default
level, so look for the lines a failing read or bill writes, by the batch id:

```bash
packages/observability/scripts/tail-logs.sh --env staging --service worker \
  --filter '<batch id>' --since 30m --no-follow
```

- **`OpenRouter answered 404 for batch <id>`**: OpenRouter doesn't know a
  batch the platform recorded, so every pass reads the batch again and none
  bills the batch, and no Grafana action settles the batch either. Find the
  submit's line in the realm-server logs (`--filter '<batch id>'`: the run,
  the batch, the request count and the estimate) and hand the batch to the
  engineers who own the batch path.
- **`OpenRouter withholds batch <id>'s results`**: OpenRouter ended the batch
  and withholds the batch's cost because the platform's OpenRouter balance is
  short (a `402`). Topping up the OpenRouter balance lets the next pass bill
  the batch.
- **`could not read batch <id> from OpenRouter`**, or
  `OpenRouter answered <status> for batch <id>` with another status:
  OpenRouter didn't answer usefully, so every pass leaves the batch for the
  next pass. Check
  OpenRouter's status and the system key the batch path uses.
- **`could not settle batch <id>`**: the read works, and billing the batch
  throws on every pass. Sentry holds the error, with the batch id in the
  event's extras.
- **No line, `state` still open and `state_read_at` recent**: OpenRouter still
  reports the batch as running past 24 hours. OpenRouter stops working on the
  batch at `expires_at`.

The alert changes nothing for a batch's run: a run that reads the batch at or
after the batch's deadline sends the batch's requests at the normal price,
whether or not the settle job has billed the batch.

## The completion webhook's signing secret

OpenRouter posts each batch's completion webhook to the `callback_url` the
batch was submitted with, signed with the OpenRouter workspace's webhook
signing secret, and the realm server verifies it with the platform secret
`openrouter-batch-webhook-signing` (the `automations` skill, _The completion
webhook_).

OpenRouter signs a callback URL's deliveries with the secret the workspace
held when OpenRouter first saw that URL, and goes on doing so after the
workspace's secret is regenerated. A URL it first saw under another secret
is refused with `no v1 signature matches` however the stored secret is set.
So a submit's `callback_url` names the stored secret:
`<serverURL>/_ai-batch-callback?signing-key=<8 hex digits of the secret's SHA-256>`
(`callbackURLNamingSecret`). Storing a new secret gives new submits a new
URL, which OpenRouter signs with the workspace's current secret. A batch
submitted before the change keeps its old URL, its deliveries are refused,
and the minute tick reads its status instead. The URL depends only on the
secret, so storing a secret the server held before (a rollback, or an earlier
value stored again) gives back a URL OpenRouter may have seen under another
workspace secret, and its deliveries can be refused: always generate a new
signing secret and store that. A run whose batch ended goes on within seconds when the
webhook verifies, and at the next minute tick when it doesn't, so a wrong
secret shows as batched runs that each wait up to a minute longer and as
OpenRouter redelivering about every 100 seconds.

The route logs one line per delivery on the `ai-batch-callback` channel, each
ending in `(body <n> bytes, naming batch <id>)`, the length and the batch id of
the body as it arrived. Neither is trusted until the signature verifies, and
a batch id that isn't shaped like one is logged as `(none)`.

| Line                                                                                     | Means                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `a batch webhook's signature verified`                                                   | The stored secret is the one OpenRouter signs with.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `refused a batch webhook whose signature doesn't verify: no v1 signature matches …`      | The stored secret isn't the workspace's current signing secret, or something ahead of the route changed the body. Answered 401. A line that goes on `its callback URL names signing key <a>, and the stored secret's is <b>` is a batch submitted while another secret was stored, and needs nothing done. A line that goes on `its callback URL names no signing key` is a batch submitted to the bare URL, before callback URLs named a key or while the submit couldn't read the secret (the `ai-batches` log warns `could not read the batch webhook signing secret`). |
| `refused … : it was signed <n> s ago, past the 300 s tolerance` (or `in the future`)     | A clock is off, or the delivery is a replay. Answered 401.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `refused … : its X-OpenRouter-Signature header lacks a numeric t= or a 64-hex-digit v1=` | The header isn't OpenRouter's format. Answered 401.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `refused … : the delivery has no X-OpenRouter-Signature header`                          | The sender doesn't sign. OpenRouter signs only when the workspace has a signing secret. Answered 401.                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `refused … : the delivery has an empty body`                                             | The body didn't reach the route. Answered 401.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `… the platform secret openrouter-batch-webhook-signing isn't set …`                     | No secret is stored. Answered 503.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `a <type> webhook named batch <id>, which has no record`                                 | The signature verified, and the batch has no `ai_batches` row in this environment (a probe, or the other environment's batch). Answered 404.                                                                                                                                                                                                                                                                                                                                                                                                                               |

### Checking the secret

`pnpm check-ai-batch-webhook` in `packages/realm-server`
(`scripts/check-ai-batch-webhook.ts`) checks an environment end to end. It
submits a one-request probe batch whose `callback_url` is the environment's
callback route under a `probe=` URL OpenRouter has never seen, so the probe
is signed with the workspace's current secret, as a submit's
`signing-key` URL is once a new secret is stored. It
waits for the batch to end (a batch that fails or expires sends a webhook
too), reads the realm-server log group for the line naming the probe, and
reports `verified`, `signature mismatch` (with the line naming the check that
failed), `no secret` or `no delivery seen`. It exits 0 only for `verified`.
A `which has no record` line for the probe also counts as `verified`, since
the route looks a batch up only after its signature verifies.

```bash
cd packages/realm-server
OPENROUTER_API_KEY=<a key of the platform's OpenRouter workspace> \
AWS_PROFILE=claude-staging pnpm check-ai-batch-webhook check staging
OPENROUTER_API_KEY=… AWS_PROFILE=claude-prod \
  pnpm check-ai-batch-webhook check production
```

The key must belong to the OpenRouter workspace the platform submits batches
through: the signing secret is per workspace, and a probe sent through
another workspace is signed with that workspace's secret. The same holds for
the secret itself: it comes from the settings of the workspace that owns the
platform's key, which may be a workspace other than the one an operator's
own OpenRouter account opens. `--model <id>`
picks the probe's model (`openai/gpt-4.1-mini` by default, `max_tokens: 5`, a
fraction of a cent). The AWS profile needs read access to the environment's
`ecs-boxel-realm-server-<env>` log group (the `aws-access` skill).

`signature mismatch` with `no v1 signature matches` has two causes: the
stored secret isn't the workspace's current signing secret, or something
ahead of the route changes the body. The stored secret is write-only, so the
test is made with the value OpenRouter's workspace settings show:

1. Capture a real delivery. `capture` submits a probe whose `callback_url` is
   a request inbox (webhook.site) instead of a realm server:

   ```bash
   OPENROUTER_API_KEY=… pnpm check-ai-batch-webhook capture https://webhook.site/<inbox id>
   ```

   Save the delivery's body from the inbox byte for byte, and copy its
   `X-OpenRouter-Signature` header.

2. Check the workspace's value against it:

   ```bash
   pnpm check-ai-batch-webhook verify-capture '<X-OpenRouter-Signature value>' <body file>
   ```

   It asks for the secret at a hidden prompt, prints how many characters it
   read (bracketed-paste markers and surrounding whitespace removed), and
   prints `MATCH` or `NO MATCH` with the failed check, timed at the capture's
   own signing time. On a mismatch it also says whether another reading of
   the value (prefix removed, base64, hex) matches. A value as long as the
   platform's API key (73 characters, `sk-or-v1-…`) is likely the key, not
   the signing secret.

3. Act on the answer:
   - **`MATCH`**: the workspace's value is the one OpenRouter signs with.
     Store it (below) and run `check` again. Still `no v1 signature matches`
     with that value stored means something ahead of the route changes the
     body. A delivery signed by hand with the value and posted to the
     environment's `/_ai-batch-callback` tells the two apart: a `404` (no
     record of the batch) means the stored secret is right and the route
     verifies what reaches it.
   - **`NO MATCH`, or the settings don't show the value**: generate a new
     signing secret, store it, and run `check` again. A secret just generated
     and stored that still fails `check` means the body changes on its way in.

### A probe batch needs no cleanup

A probe batch is submitted straight to OpenRouter, so it has no `ai_batches`
row and no environment bills it. The settle job works only from
`ai_batches` rows, so nothing reports it either. OpenRouter charges the
workspace for it like any batch.
