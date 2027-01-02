---
name: realm-history-diagnosis
description: >-
  Diagnose realm-historian, which turns the realm server's change journal
  into one git history repo per realm, and roll recording out to an
  environment. Covers the `boxel:realm-history` log channel and the Realm
  History dashboard, recording lag and backlog, stall reasons, background
  work (maintenance, reconcile, sweeps, backfill),
  recovering a realm (clearing a stall, restoring a repo,
  `scripts/reset-sha1-history.ts`, gaps, orphaned histories), the rollout
  runbook (staging first, `REALM_HISTORY_RECORD_NEW_REALMS`, paced
  `scripts/enable.ts` batches that skip published realms, what to watch
  between batches, no realm-historian restarts during a backfill) and the
  `REALM_HISTORY_JOURNAL=off` kill switch. Use when a realm's history is
  missing, behind or stalled, when a realm-history alert fires, when turning
  recording on, or when flipping the kill switch. Layers on `aws-access` and
  `tail-logs`.
---

# Realm history diagnosis and rollout

The realm server appends one change event per write to the change journal (`realm_change_events`, with paths in `realm_change_event_paths`), on the write's own transaction, for realms whose `realm_history_state.enabled` is set and that aren't published. realm-historian, its own ECS service (`boxel-realm-historian-<env>`), reads the journal after the fact and commits git revisions to `<historyRoot>/<realm id>.git`, one SHA-256 bare repo per realm. Nothing on the write path waits for it. `packages/realm-historian/README.md` is the reference for every mechanism here, and `packages/realm-historian/RESTORING.md` is the restore runbook; this skill tells you which one to reach for and how to read the signals.

## Where to look

| Signal                            | Where                                                                                                                     | What it answers                                                                                     |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `boxel:realm-history` JSON lines  | realm-historian's logs in Loki (`--service realm-historian`)                                                              | revisions, stalls, backlog, background work, maintenance, sweeps, reconcile, retention, task starts |
| Realm History dashboard           | Grafana, `boxel-realm-history` (`packages/observability/grafanactl/resources/dashboards/boxel-status/realm-history.json`) | the same lines, charted; the `realm` box is a substring match on the realm URL                      |
| Plain log lines                   | realm-historian's logs (`realm-historian`, `realm-historian:reconciler`, `realm-historian:reader` loggers)                | `recorded <sha> for <realm url>: ...`, `recording <realm url> stalled: <reason>`, lease handovers   |
| `boxel:change-journal` JSON lines | realm-server's logs                                                                                                       | each journal insert's outcome (`written`, `failed`; `skipped` only at debug level) and duration     |
| `realm_history_state`             | Postgres                                                                                                                  | per realm: `enabled`, `status`, `stalled_reason`, `head`, cursor, `gap_pending`, sweep times        |
| `realm_historian_leases`          | Postgres                                                                                                                  | which task holds each shard                                                                         |
| The repos                         | `/persistent/realm-history/<realm id>.git` on the realm server's EFS file system                                          | the history itself; `aws-access` browses them read-only                                             |
| `GET /health` on port 4214        | the realm-historian container                                                                                             | 200 while the main loop progressed in the last 30 s, 503 once it stalled                            |

There is no metrics endpoint. Every rate and percentile is taken over the log lines.

## Access: who can run what

- **Reads** (Loki, the read-only database, CloudWatch, the EFS browser) go through the `aws-access` skill's `boxel-claude-readonly` session and the `tail-logs` skill. Read those first.
- **Writes** (`scripts/enable.ts`, `UPDATE realm_history_state`, `scripts/restore.ts`, a forced deployment) need the operator's own AWS profile (`cardstack-mfa` for staging, `cardstack_prod-mfa` for production) and ECS Exec into the realm-historian container, where the package is `/realm-server/packages/realm-historian` and the `PG*` variables reach the database. RESTORING.md defines the `hx` helper for this; it is written for staging, and in production uses the `cardstack_prod-mfa` profile, the `production` cluster and the `boxel-realm-historian-production` service. Claude's read-only role can't do any of it, and must not try another way: hand the command to the operator. `hx` runs ECS Exec with `--interactive`: from a shell with no terminal and stdin at `/dev/null` it exits at once with `Cannot perform start session: EOF` while the command still runs to the end unseen, so check the state before retrying one that failed that way, and keep stdin open when running it from a script (`hx '<command>' < <(sleep 900)`).
- **SQL writes**: the container has no `psql`. Run each statement, such as clearing a stall or asking for a sweep, through the package's own database adapter, with `hx`, from the package directory:

  ```sh
  hx 'cd /realm-server/packages/realm-historian && node --input-type=module -e "
    import \"./setup-logger.ts\"; import { PgAdapter } from \"@cardstack/postgres\";
    let db = new PgAdapter();
    console.log(await db.execute(\"<statement with \$1>\", { bind: [\"<realm id>\"] }));
    await db.close();"'
  ```

  The quoting nests three levels deep, so for anything longer put the statement in a file on `/persistent` and read it in. The operator's own database session, where they have one, works too.

The AWS commands below write the profile as `$PROFILE` and the cluster as `$ENV`, as `aws-access` does: `claude-staging` and `staging`, or `claude-prod` and `production`, for reads; the operator's profile for writes. Service names follow the cluster: `boxel-realm-historian-$ENV`, `boxel-realm-server-$ENV`.

## Reading the channel

Each line is one JSON object with `channel` and `kind`. In Loki the line arrives wrapped by the log router, so parse twice, as the dashboard does:

```logql
{service="realm-historian", env="staging"} |= "boxel:realm-history"
  | json | line_format "{{ if .log }}{{ .log }}{{ else }}{{ __line__ }}{{ end }}" | json
  | channel="boxel:realm-history" | kind="stalled"
```

With `tail-logs.sh`, a literal `--filter` such as `stalled` or `backlog` narrows the lines without the parse; it also matches plain log lines that contain the word.

| `kind`        | One line per                                      | Fields to read                                                                                                                                                                               |
| ------------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `start`       | task start                                        | `holder`, `shardCount`, `taskCount`. Count these to count restarts.                                                                                                                          |
| `revision`    | committed revision                                | `realm`, `subject` (`changes`, `revert`, `unattributed`, `gap`, `unattributed-external`, `initial-snapshot`, `deploy`), `events`, `paths`, `superseded`, `commitMs`, `lagMs`, `captureMsMax` |
| `stalled`     | realm whose recorder stalled                      | `realm`, `reason`                                                                                                                                                                            |
| `background`  | background job that ran, failed or couldn't run   | `job` (`backfill`, `maintain`, `commit-graph`, `reconcile`, `sweep`), `dueBy`, `outcome`, `durationMs`, `dueMs`, `error`                                                                     |
| `maintenance` | maintenance pass                                  | `trigger`, `outcome` (`done`, `failed`, `aborted`), `repackMs`, `pruneMs`, `looseObjects`, `packs`, `packBytes`                                                                              |
| `sweep`       | walk of a realm directory (sweep, scan, snapshot) | `files`, `bytesRead`, `differ`, `durationMs`                                                                                                                                                 |
| `reconcile`   | reconcile pass                                    | `mismatches`, `read`, `recorded`, `gap`, `outcome` (`recorded`, `unchanged`, `stale`)                                                                                                        |
| `retention`   | journal retention run (shard 0's holder, hourly)  | `deleted`                                                                                                                                                                                    |
| `sample`      | task, once a minute                               | `realms`, `realmsWithBacklog`, `backlogEvents`, `oldestUnrecordedMs`, `horizonAgeMs`                                                                                                         |
| `backlog`     | realm with unrecorded events, once a minute       | `realm`, `events`, `oldestUnrecordedMs`                                                                                                                                                      |
| `due`         | background kind due on a realm for 5 min or more  | `realm`, `job`, `dueMs`                                                                                                                                                                      |

## Lag and backlog

- **Recording lag** is `lagMs` on `revision` lines: from the group's first write to the commit. A revision closes 2 s after the last write in a burst, so a p50 of about 3 s is by design. On staging under production-shaped load (about 25k writes an hour, December 2026), p95 was 23–28 s against a proposed 10 s target, with capture stalls of 10–40 s every few minutes, shared across realms. That run predates maintenance passes running beside the recorder, which also added 2–3 minutes per pass then; the tail hasn't been measured since.
- **Backlog** is the journal events a recorded realm hasn't recorded yet: `backlogEvents` and `oldestUnrecordedMs` on `sample` lines, per realm on `backlog` lines, and from Postgres with the backlog query in the README's "Telemetry and liveness" section, which the operator or the read-only session can run. A healthy realm keeps a backlog under about 20 events under load. A backlog that only grows means its realm is stalled, its recorder is stuck on one event, or the task is down. Maintenance doesn't hold a realm's recording, so it isn't the cause.
- **Visibility horizon age** (`horizonAgeMs`) is how long the oldest transaction elsewhere in the database has held back what realm-historian may read. Events behind it wait. Staging saw p95 5 s live and up to minutes during catch-up.
- **Catch-up** after an outage ran about 6 revisions a second on one task (about 1.2 a second live), so a one-hour outage caught up in about 20 minutes. Catch-up reads each file as it is now, so intermediate writes overwritten meanwhile are recorded as superseded, `(content not kept)`: 28% of paths during that catch-up, against about 4% live.
- A realm's queue holds at most 1000 events. A full queue holds up every realm the task records, and cuts short a background job running in that realm's queue, such as a reconcile pass. A maintenance pass runs outside the queue and isn't cut short.

Shard health: the README's lease query lists each shard's holder; a null `holder` is a shard no task records. Lease handovers log `<holder> holds shard <n>` and `released shard(s) <n>`.

## Stalls

A realm whose repo or files fail is marked stalled and the other realms carry on: a `kind: "stalled"` line, the error `recording <realm url> stalled: <reason>`, and `status = 'stalled'` with `stalled_reason` in its state row. A stalled realm's recorder stays for as long as the task runs and drops the realm's events, which stay in the journal: retention never deletes an enabled realm's unrecorded events. A stall never clears itself.

```sql
SELECT registry.url, state.realm_id, state.stalled_reason, state.head
FROM realm_history_state state
JOIN realm_registry registry ON registry.id = state.realm_id
WHERE state.status = 'stalled';
```

| `stalled_reason` looks like                                           | Meaning                                                              | Recovery                                                       |
| --------------------------------------------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------------- |
| `Unknown system error -116` reading a realm file (`ESTALE`)           | a stall from a build that didn't retry these reads; the repo is fine | [clear the stall](#clear-a-stall-whose-repo-is-fine)           |
| `<git dir> is not a SHA-256 repo, so it isn't written to`             | a repo recorded before history repos were SHA-256                    | [start it over](#start-sha-1-histories-over)                   |
| `the repo of <url> has no refs/heads/main, though <sha> was recorded` | the repo was removed or lost its ref                                 | [restore it](#restore-a-lost-or-corrupt-repo)                  |
| a git failure writing objects or refs (disk full, corrupt object)     | the repo can't be committed to                                       | `git fsck --strict`; restore if it fails, else clear the stall |
| `restoring its repo from a backup`                                    | an operator stalled it on purpose (RESTORING.md step 1)              | finish the restore                                             |

`ESTALE` comes from another realm-server task renaming a newer write over a file capture or a sweep has open. Node has no name for the error, so logs and stall reasons show `Unknown system error -116`, never `ESTALE`: search for `-116`. Capture and sweeps read such a file again, up to 5 times (`readRealmPath` in `sweeper.ts`). A file replaced during every attempt is recorded as superseded, with the warning `<path> of <url> was replaced during each of 5 reads; recording its write as superseded`, and a sweep leaves it as recorded. Neither stalls the realm. So a `-116` stall reason marks a realm that stalled under an older build and still needs its status reset; a new `-116` stall on a current build is a bug to investigate.

## Background work

Background work runs per realm, at most `--backgroundConcurrency` jobs (2) across the task and at most 2 directory walks at once:

- **Maintenance** (`maintain`) runs once a realm has committed nothing for 5 minutes after a revision, when the task loads the realm, and hourly. It repacks, writes the commit-graph, prunes and writes `info/refs`. A pass waits its turn in the realm's queue, so it starts only once the realm is loaded and holds nothing uncommitted, and never on a stalled realm. **Then it runs outside the queue, and the realm keeps recording through it.** A write waits only when it needs an object the prune is removing at that moment, until that one removal ends. A pass still costs EFS IO and CPU while it runs. An initial snapshot is written as one pack rather than loose objects, so a realm's first pass has little to repack: on staging, a 107k-file realm's took 1.6 s. `maintenance` lines and the `trigger=... outcome=...` log line show each pass. A backlog that grows during a pass has some other cause.
- **Reconcile** runs at load and every 5 minutes on each realm with a HEAD. It records writes whose journal row was lost as `Unattributed changes` by `boxel-system`, with a warning `unattributed changes in <realm url>`. `reconciled <url> ...: N mismatch(es), M read, nothing recorded` means it found file meta that differs from history but didn't match the disk, which it leaves to the daily sweep; a realm whose every pass reports the same mismatches and records nothing is worth a look. Bootstrap and preview realms that a deploy rewrites, such as submissions and the `boxel-home-pr-*` realms, do this on every pass (dozens of mismatches each) and are known noise, not a batch regression.
- **Sweeps** walk the realm directory: the daily sweep (`Unattributed external changes`), a `scan` event's sweep, and initial snapshots. Ask for one with `UPDATE realm_history_state SET sweep_requested_at = now() WHERE realm_id = '<id>'`.
- **Backfill** takes the `Initial snapshot` (by `boxel-system`) of an enabled realm that has no HEAD and no events to record, written into one pack. It comes due when the task loads the realm (see [Getting a batch loaded](#getting-a-batch-loaded)). On staging, a 107,574-file realm (85 MB) walked in 7 minutes and had its HEAD 36 s later. The pack isn't delta-compressed, so it is larger than a full repack would make it (53 MiB against 30 MiB for that realm), and maintenance leaves a single pack as it is. A failed backfill logs `backfill on <url> failed; trying again in 600s: <error>`. A snapshot whose pack fails to finish is discarded, logs `sweeping <url> failed`, and asks for a sweep 10 minutes later.

A job skipped for an hour logs `<kind> on <url> has been skipped for N minutes`, and one due for 3 hours logs `has been due for N minutes without running`. `due` lines show both on the dashboard's "Background work due longest" panel.

## Alerts

Four hosted Grafana alert rules, group `realm-history-group`, in `packages/observability/provisioning/alerting-hosted/<env>/rules/realm-history-group.json` (the observability README's "Hosted alert rules" section). Each posts to the Discord channel `alarms-<env>-internal`.

| Alert (uid)                                                                     | Fires when                                                                                                                                            | Source             | Read                                                                                                                                                                                         |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Realm historian not recording (`realm-history-not-recording`)                   | no task has held a shard lease for 5 minutes while any realm records                                                                                  | Boxel DB           | the shard-health note in [Lag and backlog](#lag-and-backlog): is `boxel-realm-historian-<env>` running, does `/health` answer, does the task log `holds shard`, or did it exit with an error |
| Realm history recording behind (`realm-history-recording-behind`)               | per realm, the oldest unrecorded write is over 30 minutes old while a task holds the lease; stalled realms are left out                               | Boxel DB           | [Lag and backlog](#lag-and-backlog). Maintenance doesn't hold recording, so look for a recorder stuck on one event, a held visibility horizon, or a task too busy catching up                |
| Realm history recording stalled (`realm-history-stalled`)                       | per realm with `status = 'stalled'`; its `reason` label is the `stalled_reason`                                                                       | Boxel DB           | [Stalls](#stalls), matching `reason` to the table there                                                                                                                                      |
| Realm history background job keeps failing (`realm-history-background-failing`) | per job and realm, 2 or more `background` lines with `outcome: "failed"` in 30 minutes (`maintain`, `backfill`, `sweep`, `reconcile`, `commit-graph`) | Loki, this channel | [Background work](#background-work); the `background` line's `error` and the `<kind> on <url> failed; trying again` warning name the failure                                                 |

## Recovering a realm

### Clear a stall whose repo is fine

When `git fsck --strict` passes on the repo and its `refs/heads/main` equals the row's `head`:

```sql
UPDATE realm_history_state SET status = 'ok', stalled_reason = NULL
WHERE realm_id = '<realm id>' AND status = 'stalled';
```

A realm stalled this way stays stalled until its row is reset like this, even after a deploy that handles the error: nothing clears an existing stall. The running task keeps the stalled recorder, so the change takes effect when a task next starts or takes over the realm's shard: restart realm-historian (`aws ecs update-service --cluster $ENV --service boxel-realm-historian-$ENV --force-new-deployment`). The new task reads the realm's events again from its cursor. **A restart throws away any walk in progress**, so during a backfill clear stalls between batches, not during one.

### Restore a lost or corrupt repo

Follow RESTORING.md: stall the realm, restore the repo's directory from the EFS backup, `scripts/restore.ts`, then check the catch-up. No restart is needed after the script. Recovery points that hold SHA-1 repos can't be restored.

### Start SHA-1 histories over

`scripts/reset-sha1-history.ts --historyRoot=<dir>` lists every realm whose repo isn't SHA-256 or whose state rows hold SHA-1 ids, and changes nothing. With `--apply` it refuses while any task holds a shard lease. So scale realm-historian to 0, run it as a one-off task from the realm-historian image with `--historyRoot=/persistent/realm-history --apply`, then scale back to 1; the new task takes each realm's initial snapshot. The old revisions are lost. A realm that fails stays stalled, and running the script again finds it. The README's "Scripts" section has the details.

### Gaps after an outage, and forcing one

An enabled realm catches up on its own after any outage, since retention never deletes its unrecorded events. Turning a realm's recording back on while it has a HEAD sets `gap_pending` by a trigger, and the next reconcile pass records the difference as one revision with a `Boxel-Gap: true` trailer. To force a gap pass and a sweep, as after a database restore, see RESTORING.md's last section.

### History of a deleted realm that wasn't removed

A realm deleted while its `delete-realm` event couldn't be appended (the kill switch was on, or the append failed) keeps its history. Each task logs `<n> realm(s) have history but neither a realm_registry row nor a delete-realm event, so their history is kept: <ids>` at start and when the list changes. Once the realm is confirmed gone, remove the repo, then its rows, as in the README's "Deleting a realm" section.

## Rollout runbook

Recording reaches an environment in this order, and staging finishes every step, including the kill-switch exercise, before production starts.

### Before starting an environment

- realm-historian runs there, and the realm server reads its repos. Check each of these; if one fails, the environment isn't ready for any step below:

  ```sh
  # the service exists and runs one task: expect ACTIVE, 1
  aws --profile $PROFILE ecs describe-services --cluster $ENV \
    --services boxel-realm-historian-$ENV --query 'services[0].[status,runningCount]'
  # the realm server has REALM_HISTORY_ROOT (/persistent/realm-history): expect it in one of the two lists
  aws --profile $PROFILE ecs describe-task-definition --task-definition boxel-realm-server-$ENV \
    --query "taskDefinition.containerDefinitions[?name=='boxel-realm-server'] | [0].[environment[].name, secrets[].name]"
  ```

  The README's lease query, with `$1 = 1`, returns a non-null `holder` for shard 0, and the task logs `holds shard 0`. The `deploy-realm-historian` job in `.github/workflows/deploy-release.yml` runs for the environment (its `if:`), so release deploys keep realm-historian on the same build as the realm server.

- The [alerts](#alerts) are provisioned in the environment and post to its `alarms-<env>-internal` channel. Watch the dashboard as well during every step: "recording behind" fires only once a write has waited 30 minutes.
- Pull a baseline of realm-serving latency and EFS IO for the same hours on an earlier day ([What to watch](#what-to-watch-between-batches)).
- Know when releases deploy realm-historian there, since a restart throws away a backfill walk in progress ([step 4](#4-restarts-during-a-backfill-walk)). In production, agree a window with no release deploys.

### 1. Staging first, fully

Run steps 2–5 on staging, then exercise the kill switch there under load (step 6) with zero write failures, before any production step. Record each batch on the rollout ticket.

### 2. Record new realms from creation

Set the realm server's `REALM_HISTORY_RECORD_NEW_REALMS` to `true`. Only `true` turns it on; unset or any other value leaves create-realm recording nothing. With it on, create-realm turns recording on for the new realm on the transaction that registers it, before it appends the creator's `scan` event, so the realm's first revision is an `Initial snapshot` by its creator. It skips published realms. With `REALM_HISTORY_JOURNAL=off` there is no journal, so no new realm is enabled whatever this says.

It is an SSM parameter, `/<env>/boxel/REALM_HISTORY_RECORD_NEW_REALMS`, in cardstack/infra's realm-server feature flags (`local.feature_flags` in `configs/boxel-realm-server/base/main.tf`), seeded `false`. Its value can be read only with the operator profile: the read-only role gets `AccessDenied` on `/<env>/boxel/*`, and the task definition's `secrets` list shows only that the parameter is wired in, not its value.

The realm server reads it once at startup, so a write takes effect at the next realm-server deployment. First check whether a release is already deploying:

```sh
gh run list --repo cardstack/boxel --workflow CI --branch main --status in_progress
```

If one is running and its "Deploy boxel to staging" job (or, in production, a manual deploy) hasn't replaced the realm-server tasks yet, write the parameter and let that release start the new tasks. Forcing a deployment on top of a release makes the two collide. Otherwise:

```sh
aws --profile <operator profile> ssm put-parameter --overwrite \
  --name /$ENV/boxel/REALM_HISTORY_RECORD_NEW_REALMS --value true
aws --profile <operator profile> ecs update-service --cluster $ENV \
  --service boxel-realm-server-$ENV --force-new-deployment
```

Write `false` and redeploy to turn it off. Never delete the parameter: every task-definition revision that names it would then fail to start. It applies only to realms created after the deployment settles. A realm-server deployment doesn't restart realm-historian, so this step is safe during a backfill.

Check: after the deployment settles, create a realm; it has a `realm_history_state` row with `enabled = true`, and its first `realm_change_events` row is a `scan` by its creator. About 30 s after the scan's walk, its repo's first revision is `Initial snapshot` by the creator.

Do this before the backfill, so no realm created during it is missed. A realm created before it gets its history from the backfill instead.

### 3. Existing realms in paced batches

Select the next batch with the read-only session. Published realms record no history (their source realm's history covers them), so they never go in a batch; `enable.ts` refuses one too.

```sql
SELECT registry.id, registry.url, registry.kind,
       count(meta.file_path)::int AS files,
       coalesce(sum(meta.content_size), 0)::bigint AS bytes
FROM realm_registry registry
LEFT JOIN realm_history_state state ON state.realm_id = registry.id
LEFT JOIN realm_file_meta meta ON meta.realm_url = registry.url
WHERE registry.kind <> 'published' AND NOT coalesce(state.enabled, false)
GROUP BY registry.id, registry.url, registry.kind
ORDER BY files DESC;
```

**Batch size.** Backfill cost follows file count, not bytes. On staging, a 107,574-file realm walked at about 250 files/s, and its first maintenance pass took 1.6 s; realms of many small files walked at 120–150 files/s, 25–31 s per realm in a batch of 4 realms averaging about 3,700 files, two walking at once. Production held about 1,100 non-published realms with about 117k files and 9.1 GB (December 2026), and its largest realm about 14k files. At the faster rate that is on the order of 10 minutes of walking, probably about twice that at the slower one, plus a per-realm cost across many small realms that hasn't been measured. Start with:

1. A canary of about 10 realms of typical size. Watch one full cycle: walks, snapshots, first maintenance. Staging's canary, 10 realms with 895 files, backfilled with no failures, took about 0.6 s per realm for its first maintenance, and held realm-serving p95 between 29 and 49 ms and EFS IO at or below 0.36%.
2. The largest realms (over about 10k files) in a batch of their own, so a slow walk is easy to attribute and a restart between batches throws little away.
3. Then batches of up to 100 realms or about 15k files, whichever comes first. After two clean batches, doubling is reasonable.

The batch query's `files` column also flags two kinds of realm that never get a HEAD from a backfill. A realm with no files ends its backfill with `swept <url>: nothing differs from HEAD` and no revision; its first write gives it an `Initial snapshot`, so it needs nothing. A realm whose directory is missing fails its backfill with `ENOENT` every 10 minutes, which fires the "background job keeps failing" alert; check the directory with the `aws-access` EFS browser, and turn its recording off with `enable.ts <url> off` until the realm is repaired or deleted.

Bootstrap realms that a deploy rsyncs (such as submissions) add a deploy `scan` and its sweep on every realm-server task start once recorded. Put them in a batch of their own.

**Enable the batch**, from the operator's machine, with RESTORING.md's `hx` helper (see [Access](#access-who-can-run-what) for production):

```sh
hx 'cd /realm-server/packages/realm-historian && \
  for u in <url 1> <url 2> ...; do node scripts/enable.ts "$u" on || echo "FAILED $u"; done'
```

Pass about 20 URLs per `hx` call: every URL goes on that one `sh -c` line inside nested quotes, and a 100-realm batch is about 7 KB of it. Run the calls one after another. From a script, add `< <(sleep 900)` to each call (see [Access](#access-who-can-run-what)); a call that exits with `Cannot perform start session: EOF` may have enabled its realms, so check `realm_history_state` before rerunning it.

The script prints each realm's recording before and after, warns when a realm is stalled, and exits 1 for a published realm or an unregistered URL.

#### Getting a batch loaded

Enabling a realm doesn't tell the running task. A realm with no HEAD gets its backfill when the task next loads its realms: when it starts, when it gains a shard, or when an event arrives for a realm it hasn't loaded (any write to one of the batch's realms). A write to an enabled realm also gets it an `Initial snapshot` before that write's revision. So a batch of quiet realms waits until the next load. To load it now, restart realm-historian once the batch is enabled:

```sh
aws --profile <operator profile> ecs update-service --cluster $ENV \
  --service boxel-realm-historian-$ENV --force-new-deployment
```

Only restart when the previous batch has finished (the checks below), so no walk is in progress, and check for an in-flight release first ([step 4](#4-restarts-during-a-backfill-walk)). The new task logs `recording <n> realm(s) from xid ...` and starts the batch's backfill, two walks at a time.

#### What to watch between batches

Start the next batch only when all of these hold:

- **Every realm in the batch has a HEAD**, and none is stalled:

  ```sql
  SELECT registry.url, state.status, state.stalled_reason, state.head IS NOT NULL AS has_head
  FROM realm_history_state state
  JOIN realm_registry registry ON registry.id = state.realm_id
  WHERE state.realm_id = ANY('{<batch ids>}'::uuid[]) AND (state.head IS NULL OR state.status <> 'ok');
  ```

  No rows means done, apart from the realms with no files or no directory described above. A failed backfill logs `backfill on <url> failed; trying again in 600s: <error>` and is retried 10 minutes later.

- **Backlog back to zero**: `backlogEvents` on the latest `sample` lines is 0 or back to its pre-batch level, and `oldestUnrecordedMs` is small.
- **No backfill still due or failing**: no `due` lines for `backfill`, and no `background` lines with `job: "backfill"` and `outcome: "failed"` other than for the realms above.
- **Realm-serving latency unchanged**: the realm server's load balancer `TargetResponseTime`, against the baseline for the same window on an earlier day. Staging's p95 stayed at 14–82 ms per 5 minutes through its backfill, but on staging's light traffic the p95 is too noisy to judge one batch by: per-minute p95 reaches hundreds of ms with no batch running (435 ms one evening before a batch). Judge it against that earlier day, or watch p50 instead (`--extended-statistics p50`).

  ```sh
  LB=$(aws --profile $PROFILE elbv2 describe-load-balancers --names boxel-realm-server-$ENV \
    --query 'LoadBalancers[0].LoadBalancerArn' --output text | sed 's#.*:loadbalancer/##')
  aws --profile $PROFILE cloudwatch get-metric-statistics --namespace AWS/ApplicationELB \
    --metric-name TargetResponseTime --dimensions Name=LoadBalancer,Value=$LB \
    --start-time <start> --end-time <end> --period 300 --extended-statistics p95
  ```

- **EFS IO**: `PercentIOLimit` and `MeteredIOBytes` in `AWS/EFS` for the file system (`FileSystemId` dimension; staging `fs-08120fae21cb098c1`). Both environments' file systems were in Elastic throughput mode when measured in December 2026, so there are no burst credits to drain; staging's backfill peaked at 1.9% of the IO limit. Confirm the mode before starting with `aws --profile <operator profile> efs describe-file-systems --query 'FileSystems[].ThroughputMode'`; the read-only role has no EFS permission. If a file system is in bursting mode, watch `BurstCreditBalance` too, and stop while it falls.

Stop and investigate on a stalled realm, a backlog that doesn't drain, a latency rise over the baseline, or a write failure (`"outcome":"failed"` on `boxel:change-journal`).

### 4. Restarts during a backfill walk

A restart, whether a deploy, a forced deployment or an ECS replacement, throws away every walk in progress, and the next task starts that realm's walk over from scratch: a staging deploy once cost a 107k-file realm a 29-minute walk. It costs only the walks in progress; finished snapshots stay. Realm-server deployments (step 2, step 6) don't restart realm-historian and are safe.

- **Staging:** every merge to main deploys realm-historian, often hourly, so a release freeze isn't practical. Before each batch, check for in-flight main runs (`gh run list` as in step 2) and start the batch once none is about to deploy. Staging's realms are small enough (its largest had 5,562 files at the rollout) that a lost walk is re-run in minutes.
- **Production:** deploys are manual and realms are larger, so hold release deploys for the whole backfill window, and restart realm-historian only between batches.

### 5. A first maintenance pass doesn't hold recording

A realm's initial snapshot is one pack, so its first maintenance pass has little to repack, and every pass runs beside the realm's recording ([Background work](#background-work)). Its only cost is EFS IO, which the batch's IO check covers. A realm whose backlog grows during or after its first pass has some other problem: look for a stall, a recorder stuck on one event, or a held visibility horizon.

### 6. The kill switch: `REALM_HISTORY_JOURNAL=off`

The realm server reads `REALM_HISTORY_JOURNAL` once at startup. With `off`, it builds no journal: no write appends an event, create-realm appends no `scan` and enables no new realm, deletes append no `delete-realm`, and the start scripts' deploy scans are skipped (`scan-deployed-realms.sh` logs `REALM_HISTORY_JOURNAL=off, so no scan event is appended`). History reads answer `history-unavailable` too, since the history reader needs the journal. Writes don't depend on the journal at all, so none fails either way. realm-historian keeps running.

**Flipping it.** Neither the realm server's start scripts nor infra's SSM parameters set it, so it reaches a deployed task only through the task definition's container environment. Register a revision of the realm-server task definition with the variable added to the `boxel-realm-server` container, and update the service to it. `register-task-definition` refuses the read-only fields `describe-task-definition` returns, so the filter removes them:

```sh
aws --profile <operator profile> ecs describe-task-definition \
  --task-definition boxel-realm-server-$ENV --query taskDefinition |
jq '(.containerDefinitions[] | select(.name == "boxel-realm-server").environment)
      += [{name: "REALM_HISTORY_JOURNAL", value: "off"}]
    | del(.taskDefinitionArn, .revision, .status, .requiresAttributes,
          .compatibilities, .registeredAt, .registeredBy)' > td.json
aws --profile <operator profile> ecs register-task-definition \
  --cli-input-json file://td.json --query taskDefinition.taskDefinitionArn
aws --profile <operator profile> ecs update-service --cluster $ENV \
  --service boxel-realm-server-$ENV --task-definition <new arn>
```

To turn recording back on, run the same commands with `|= map(select(.name != "REALM_HISTORY_JOURNAL"))` in place of `+= [...]`. That is the only way back: release deploys render each new revision from the family's latest, so the variable survives them, and infra's service reads the family's latest revision too, so an apply removes the variable only when its plan creates a new task definition. An SSM feature flag like step 2's would make this one command.

**What happens while it is off.** Writes still update `realm_file_meta`. So realm-historian's reconcile pass, every 5 minutes on each recorded realm with a HEAD, records those writes as `Unattributed changes` by `boxel-system` (warnings `unattributed changes in <realm url>`, `revision` lines with `subject: "unattributed"`), without authors or intermediate states. Files the indexer found without a hash wait for the daily sweep.

**Confirming it.** After the deployment settles:

- Off: `boxel:change-journal` shows no `written` lines from the new tasks, `revision` lines with `subject: "changes"` stop, the backlog drains to zero, and no write fails (realm-server errors and the load balancer's 5xx count don't move).
- Back on: `written` lines return, and the next write to a recorded realm gives a `revision` line with `subject: "changes"`. The writes made while it was off are already recorded as unattributed by reconcile; a pass that runs after the switch reports `nothing recorded` or `unchanged` for them. No gap revision appears, since `enabled` never changed; a realm whose recording was also turned off and on meanwhile gets one (`subject: "gap"`).
- Afterwards: realms created while it was off aren't recorded; enable them with step 3. Deletes made while it was off leave orphaned histories ([above](#history-of-a-deleted-realm-that-wasnt-removed)).

### Done

```sql
-- enabled realms without a HEAD, or stalled: expect none
SELECT registry.url, state.status, state.head
FROM realm_history_state state JOIN realm_registry registry ON registry.id = state.realm_id
WHERE state.enabled AND registry.kind <> 'published'
  AND (state.head IS NULL OR state.status <> 'ok');
-- published realms enabled: expect none (recording ignores them, but the row is wrong)
SELECT registry.url FROM realm_history_state state
JOIN realm_registry registry ON registry.id = state.realm_id
WHERE state.enabled AND registry.kind = 'published';
-- non-published realms not enabled: expect none
SELECT registry.url FROM realm_registry registry
LEFT JOIN realm_history_state state ON state.realm_id = registry.id
WHERE registry.kind <> 'published' AND NOT coalesce(state.enabled, false);
```

## Traps

- **A stall cleared in SQL does nothing until a restart**, and a restart throws away walks in progress.
- **`enable.ts on` doesn't start a backfill by itself**; the realm waits for its first write or the task's next load.
- **Turning recording off and on for a realm with history creates a gap revision**; turning the journal off and on doesn't.
- **The kill switch doesn't stop history**: reconcile keeps recording writes, unattributed.
- **Superseded writes aren't lost writes**: the newer write is recorded; only the overwritten content isn't kept. Catch-up after an outage supersedes far more than live recording.
- **A growing backlog isn't maintenance**: passes run beside recording, so look for a stall, a stuck recorder or a held visibility horizon.
- **A deployed realm server reads history only with `REALM_HISTORY_ROOT` set and a git that reads SHA-256 repos**; without them every history read answers `history-unavailable`, whether or not recording works.
