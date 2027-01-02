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
  indexers' per-card costs, where the Node one went, and the formulas that
  failed), the `shadow_definitions` table (each definition's
  latest parity verdict: `match`, `mismatch` or `rejected`, with reason codes,
  differing paths and its translation status), the `shadow_row_history` and
  `shadow_failing_cards` tables (when each definition's cards were first
  checked, last matched and last failed, and which cards' latest check failed,
  kept after the `shadow_index` rows expire), the BXL codemod's dry run (the
  `codemod-dry-run` job and its `realm_codemods` table: each realm's state,
  report and the history of what was applied), releasing its report to the
  people who administer a realm and seeing which notices are out, the batches
  that apply it (the `codemod-apply` and `codemod-batch-advance` jobs and the
  `codemod_batches` table), shadow lag (from a pass's commit
  to the shadow's verdict), the `boxel:node-index` log channel, the realm
  server's Node definition thread pool (its `definition*` fields on the
  `realm:health` line), and the shadow
  panels of the "Indexing speedup" Grafana dashboard. Answers: is the shadow on
  in this environment and is anything running it; why no shadow rows appear
  for a realm or a card; why shadow jobs pile up; how far behind the shadow
  is; how to turn the shadow on or off in staging or production, what to check
  first and after, and how to roll back; what verdicts and reasons a realm's cards get and what the browser cost
  per card is; why a card's rows mismatched and at which path; which formulas
  go over a time, memory or regex limit; why a definition mismatched the
  browser-built one, or was rejected, and where; since when a definition's
  cards have matched, and which card failed last; which definitions have no
  verdict yet; why a definition routes to the browser, and which definition
  holds it back; which builder served a definition to a reader, and why not
  Node; where a type's icon comes from (`definition_icons` or the row's
  `icon_html`); where a realm
  stands with the codemod, why the codemod left a definition unconverted, how
  to start a dry run, how to start, pause, resume or cancel a batch, why a batch
  paused or left a realm alone, and how to undo one realm's conversion; where a
  slow Node row spent its time (`shadow_index.node_visit`); what a visit reads
  for a linked card in a live index pass, and how that differs from the shadow;
  whether the realm
  server's definition pool is saturated; how to reproduce and
  read a row-parity failure in an indexing test ("both indexers give the same
  rows for the fixture"), and what may go in its known-gaps list. For staging and
  production it layers on `aws-access` (AWS session, read-only database over
  SSM, Loki auth) and `tail-logs` (the Loki wrapper). Use when someone asks
  about the shadow indexer, `shadow_index` rows or jobs, definition parity,
  `shadow_definitions`, `shadow_row_history`, a failing row-parity test, `testRowParity`,
  `knownGaps`, shadow lag, the shadow-index lane, the codemod, a
  codemod dry run or batch, `realm_codemods`, `codemod_batches`, or the
  `SHADOW_INDEX` and `SHADOW_DEFINITIONS` flags.
---

# Node index diagnosis

**This skill describes stage 1 (shadow).** The browser indexer writes every `boxel_index` row. The Node indexer runs only as the `shadow_index` job and records what it finds in the `shadow_index` table, in `shadow_row_history` and `shadow_failing_cards` for how each definition's cards have compared, and in `shadow_definitions` for definitions. Stage 2 (Node with browser fallback) and stage 3 (Node only) will change this skill: rows the Node indexer writes and readiness get sections then. Nothing acts on a definition's route yet, but it can be worked out ("Why does this definition route to the browser?"). A definition lookup can answer readers with Node's definition where it is trusted, but only when its process passes it the Node option, and no process does yet ("Which builder served this definition, and why not Node?").

The job runs the Node indexer only when the shadow-index worker has `SHADOW_DEFINITIONS=true`. Without it, the job records every URL it checks as verdict `rejected` with reason `node-producer-unavailable`: a realm full of those is that flag being off, not a fault.

For staging and production, read `aws-access` first (the AWS session, the SSM port-forward to the read-only database as `claude_readonly_user`, the Loki auth); `tail-logs` wraps the Loki queries below. The shadow's tables are readable by `readonly_role` like every other public table.

## How the shadow runs

- **Trigger.** Once an index pass (from-scratch or incremental) has committed, it publishes a `shadow_index` job carrying the URLs it indexed and the pass's `{ jobId, passId }`. Render-only dependents, whose index rows the pass leaves alone, are not sent. A pass that never commits (handed off or failed) publishes nothing, and a pass publishes once however many validation rounds it runs before committing. The publish is fire-and-forget: a pass never waits on it, and a publish that throws is logged (`failed to enqueue shadow_index job`) and dropped.
- **Ledger check.** Before checking, the job confirms each spawning pass's `pass_id` is on `realm_index_commits`. Since the publish follows the commit, this returns at once in practice. It still waits (heartbeating) if a pass isn't there yet, or stops waiting when that pass's job stops running without committing, and then proceeds against what is committed. This is the same wait the `prerender_html` job uses (`awaitSpawningPasses`).
- **Coalescing.** Shadow jobs run in the per-realm group `shadow-index:<realmURL>`, one at a time. A publish joins the realm's pending job, merging URLs and spawning passes (`coalescedPublishes` counts the joins). It never joins a running job; it queues behind it. The pending job is capped at 100,000 URLs and 100 spawning passes, so a realm whose shadow jobs go unclaimed doesn't grow one job without bound: URLs past the cap are dropped and counted in `droppedUrls`, and only the newest 100 passes are kept.
- **Lane.** Jobs publish at `shadowIndexPriority` = -1. Every other lane floors at 0 or above, and regular workers don't register the job type, so only a shadow-index worker (`--shadowIndexCount` on the worker manager, `--shadowIndexOnly` on the worker) ever runs one, and that worker runs nothing else. With no shadow-index workers, shadow jobs queue unclaimed and indexing is unaffected.
- **Flag.** `SHADOW_INDEX=true` in the worker's environment turns the enqueue on. Unset or anything else, no pass enqueues a shadow job. It is read when the worker boots, so changing it takes a worker restart (a deploy). The worker manager passes its environment to its workers.
- **Definition builds.** With `SHADOW_DEFINITIONS=true` on the shadow-index worker, off by default, the job first builds the Node definition entries of the modules among its URLs (`builder = 'node'` rows in `modules`; `indexing-diagnostics`, Mode T, says how to read them). The job's `boxel:node-index` line then also carries `definitions` (entries read or built), `definitionErrors` (how many hold an error), `definitionsFailed` (modules it could store no entry for on two tries; the `node-definitions` log channel says why) and `definitionsMs`. A module that fails to build never fails the job.
- **Definition parity.** The same flag has the job then compare each of those definitions with the one a prerender tab builds, and record a verdict in `shadow_definitions` (see "Definition verdicts"). The tab's side is the module's `builder = 'tab'` entry in `modules`. When the cache has none, the job asks the prerender server to build it at priority -1, which every other render in a tab queue goes ahead of, and stores it as any reader's lookup would. A module whose verdicts are current is passed over without a tab build ("Which verdicts are current", below), and modules with a trusted definition whose sources changed are checked first.
- **Row checks.** The same flag has the job then compare rows. It takes its URLs 50 at a time. For each batch it opens one snapshot of the index, reads the committed rows, visits every file with the Node producer, and compares the rows the worker would write for each visit with the committed ones (`checkRows` in `packages/runtime-common/shadow-index/check-rows.ts`). It then reads the committed rows' generations again, outside the snapshot, and a row that moved is `superseded`. It reads realms as the realm's owner, so it checks no rows of a realm that no account on this homeserver owns, and logs a warning that says so. A file whose check throws, such as one whose realm didn't answer, gets no row, is counted in `failedChecks`, and is named in a warning (`could not check <url>`).
- **Definitions come first.** The job checks definition parity for the modules among its URLs, then rows, and after each batch the definitions its visits used that it hasn't checked yet, the base realm's included. A row whose visit used an untrusted definition ("When is a definition trusted?", below) is recorded as `rejected` with reason `definition-<why>` and the definition in `definition`, and its differences aren't kept: they would only repeat the definition's.
- **Settings.** The Node indexer needs `ICONS_URL`, the host's icons URL, which a row's `deps` name icon modules by. A shadow-index worker with `SHADOW_DEFINITIONS=true` and no `ICONS_URL` exits at boot with an error that names it. The staging and production start scripts set it.
- **Isolation.** The job reads `boxel_index` and `realm_index_commits` and writes only `shadow_index` and, when definition builds are on, `shadow_row_history`, `shadow_failing_cards`, `shadow_definitions` and entries in `modules`: Node ones, and the tab ones the cache lacked or that a parity check rebuilt. Those tab entries are the ones every reader uses. A tab build that didn't finish (a timeout, a crash, a 502, 503 or 504) stores nothing, and no error is stored over a good entry, so a reader never gets an error that only the check caused, and one that another process's edit overtakes is discarded. A failed or timed-out job (`jobs.status = 'rejected'`) affects nothing but its own rows.
- **Retention.** Each job deletes its realm's `shadow_index` rows older than 28 days. What they said of each definition stays in `shadow_row_history` and `shadow_failing_cards` ("Has a definition's cards' rows kept matching?", below). `shadow_definitions` has no such window: a definition keeps its latest verdict until it is checked again, and each job deletes its realm's verdicts on modules the realm no longer has. Deleting a realm deletes its rows in `shadow_index`, `shadow_definitions` and `shadow_failing_cards`, and the history of the definitions it holds, and cancels its shadow jobs. Unpublishing a realm deletes its rows in `shadow_index` and `shadow_failing_cards`, and that history, too. A cancelled job that was recording verdicts at that moment can still commit a few rows for the deleted realm; nothing later deletes them, and they are harmless.

Locally, `WORKER_SHADOW_INDEX_COUNT=1 SHADOW_INDEX=true mise run dev` runs the shadow; add `SHADOW_DEFINITIONS=true` for it to compare anything.

## Turn the shadow on or off in an environment

Four Parameter Store values under `/<env>/boxel/` (`staging` or `production`) decide it. The services read them only at startup.

| Parameter                       | Off     | On                    | What it does                                                                                                |
| ------------------------------- | ------- | --------------------- | ----------------------------------------------------------------------------------------------------------- |
| `SHADOW_INDEX`                  | `false` | `true`                | Index passes enqueue shadow jobs                                                                            |
| `SHADOW_DEFINITIONS`            | `false` | `true`                | Shadow-index workers run the Node indexer. Any value but exactly `true` is off                              |
| `WORKER_SHADOW_INDEX_COUNT`     | `0`     | `1`                   | Shadow-index workers per worker task                                                                        |
| `PRICING_WORKER_TASK_PROCESSES` | `N`     | `N` + the count above | Splits a worker task's cost among its workers. Left at `N`, automation runs are overcharged for worker time |

**Never delete one of these parameters, even to turn the shadow off.** The task definitions name them, and a task whose definition names a missing parameter can't start. For the same reason, don't revert the infra change that created them.

**Someone with write access to AWS makes the change.** The `boxel-claude-readonly` role can't read or write these parameters or redeploy a service, so an agent prepares the commands, and checks before and after. Turn it on in staging first, and in production only once the checks below hold in staging.

### Check first

1. **The deployed code can run it.** Two checks, and both must pass:
   - The worker's release limits Sentry's import hook. Without that, every shadow job is `rejected` with `SyntaxError: Unexpected token ':'`. Take the worker's commit SHA from the commands below, run `git fetch origin`, then `git show <sha>:packages/realm-server/instrument.ts | grep registerEsmLoaderHooks`, which must print a line. If the worker runs more than one release, check each.
   - The database has the columns the row comparison writes: `SELECT count(*) FROM information_schema.columns WHERE table_name = 'shadow_index' AND column_name IN ('definition', 'node_visit', 'failed_fields')` gives 3.
2. **The task definition passes the settings in.** The three `SHADOW` names must be in the `secrets` of the worker's task definition.
3. **The worker task has the memory.** The worker manager divides the task's memory evenly across every worker it starts (`workerHeapLimitMb`), shadow workers included, so an added worker shrinks every indexing worker's heap. One shadow worker beside five others was sized at 6144 MiB in staging and 12288 MiB in production. `PRICING_WORKER_TASK_MEMORY_GB` must match it, 6 and 12: the worker's `pricing check passed` log line prints the value. It changes only when someone applies the infra repo's `configs/boxel-realm-server`, and a missed apply gives every process the same wrong price. For more shadow workers, raise the memory in the infra repo's `configs/boxel-worker` first (`prerender-sizing` has the arithmetic).
4. **A redeploy won't change the code.** No release may be building or deploying, or about to be: staging deploys on every merge to `main`. A forced deployment replaces the one a release is waiting for, so that release fails and skips its remaining services. Compare the images too. A task definition that Terraform registered runs the image tagged `latest`, which a release pushes before it runs its migrations, so a release that then failed or was cancelled leaves `latest` ahead of the running code with nothing in progress. If a definition's image ends in `:latest` and the running image's tags don't include `latest`, stop: a forced deployment would start other code.
5. **There is traffic to compare with.** Note the "Shadow overhead" panel's numbers for the last few days, and how long renders wait for a prerender tab (`prerender-sizing`).

For each service, this prints its rollout state, its task definition's revision, memory and image, and the tags of each image its tasks run. The tag that is a commit SHA is the running release.

```bash
ENV=staging; PROFILE=claude-staging   # or production and claude-prod
for s in worker realm-server prerender-server; do
  svc=boxel-$s-$ENV
  echo "== $svc"
  aws --profile $PROFILE ecs describe-services --cluster $ENV --services $svc \
    --query 'services[0].deployments[].[status,rolloutState,runningCount,desiredCount]' --output text
  td=$(aws --profile $PROFILE ecs describe-services --cluster $ENV --services $svc \
    --query 'services[0].taskDefinition' --output text)
  aws --profile $PROFILE ecs describe-task-definition --task-definition $td \
    --query 'taskDefinition.[revision,memory,containerDefinitions[0].image]' --output text
  if [ $s = worker ]; then
    aws --profile $PROFILE ecs describe-task-definition --task-definition $td \
      --query 'taskDefinition.containerDefinitions[0].secrets[?contains(name,`SHADOW`)].name' --output text
  fi
  for t in $(aws --profile $PROFILE ecs list-tasks --cluster $ENV --service-name $svc \
      --query 'taskArns[]' --output text); do
    aws --profile $PROFILE ecs describe-tasks --cluster $ENV --tasks $t \
      --query "tasks[0].containers[?name=='boxel-$s'].imageDigest | [0]" --output text
  done | sort -u | while read -r d; do
    aws --profile $PROFILE ecr describe-images --repository-name $svc --image-ids imageDigest=$d \
      --query 'imageDetails[0].imageTags' --output text
  done
done
```

### Turn it on

Run with a profile that can write. Note the old value of `PRICING_WORKER_TASK_PROCESSES` before changing it: the last command raises it from 5 to 6, which is right only for an environment that starts five workers per task.

```bash
ENV=staging; PROFILE=<your write-capable profile>
aws --profile $PROFILE ssm get-parameter --name /$ENV/boxel/PRICING_WORKER_TASK_PROCESSES \
  --query Parameter.Value --output text
put() { aws --profile $PROFILE ssm put-parameter --name "/$ENV/boxel/$1" --value "$2" --overwrite; }
put SHADOW_INDEX true
put SHADOW_DEFINITIONS true
put WORKER_SHADOW_INDEX_COUNT 1
put PRICING_WORKER_TASK_PROCESSES 6
```

Then redeploy the three services that read them. All three read the price:

```bash
for s in worker realm-server prerender-server; do
  aws --profile $PROFILE ecs update-service --cluster $ENV --service boxel-$s-$ENV \
    --force-new-deployment --query 'service.deployments[0].rolloutState' --output text
done
```

### Check after

- **The workers started.** Every new worker task logs `All workers have been started`, which comes after its shadow worker is ready, and the worker service's running count holds at its desired count for several minutes. `COMPLETED` alone doesn't show this: ECS can report it for tasks that exit later. **If a shadow-index worker can't start, turn the shadow off at once.** The worker manager then exits, which stops the task's indexing workers too. One cause is a missing `ICONS_URL`, which the worker's error names.
- **The price is the same everywhere.** Every process logs `pricing check passed` with one new pricing version (`pricing`).
- **Jobs run, and compare.** "Is the shadow on, and is anything running it?", below. Jobs must be `resolved`, even if new rows appear: a `rejected` job records only the verdicts it reached before it failed, often none, and `jobs.result` has the error. Verdicts of `node-producer-unavailable` mean `SHADOW_DEFINITIONS` isn't `true`.
- **Only the shadow lane runs them.** Shadow jobs have priority -1, and the workers that reserve them reserve nothing else. This must return no rows:

  ```sql
  SELECT r.worker_id, array_agg(DISTINCT j.job_type) AS job_types
    FROM job_reservations r JOIN jobs j ON j.id = r.job_id
   WHERE r.created_at > now() - interval '1 day'
   GROUP BY r.worker_id
  HAVING bool_or(j.job_type = 'shadow_index') AND bool_or(j.job_type <> 'shadow_index');
  ```

- **Indexing is no slower.** The "Shadow overhead" panel compares incremental passes with the shadow on and off, over a range that spans the switch.
- **Renders wait no longer for a tab.** Shadow workers ask the prerender server for definitions the cache lacks. Those builds have the lowest priority, but each holds a tab while it runs, and `recommended_prerender_ecs_count` doesn't count them. Expect the most just after the switch, while few definitions have a verdict.

### Turn it off

This is the rollback. It puts the values back and redeploys the same three services. Set `ENV` and `PROFILE` afresh, even in a shell where they are set, or a rollback meant for production can change staging:

```bash
ENV=<staging or production>; PROFILE=<your write-capable profile for it>
PROCESSES=<the value you noted before turning it on>
put() { aws --profile $PROFILE ssm put-parameter --name "/$ENV/boxel/$1" --value "$2" --overwrite; }
put SHADOW_INDEX false
put SHADOW_DEFINITIONS false
put WORKER_SHADOW_INDEX_COUNT 0
put PRICING_WORKER_TASK_PROCESSES $PROCESSES
for s in worker realm-server prerender-server; do
  aws --profile $PROFILE ecs update-service --cluster $ENV --service boxel-$s-$ENV \
    --force-new-deployment --query 'service.deployments[0].rolloutState' --output text
done
```

Jobs still pending stay `unfulfilled`, since nothing else claims them, and run when the shadow is next on. They slow nothing. The verdicts recorded so far stay.

## The `shadow_index` table

One row per URL a job checked, appended.

| Column                         | Meaning                                                                                                                                         |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `realm_url`, `url`             | The card or file checked. One row per URL; for a card the `instance` row is the one read                                                        |
| `job_id`                       | The `shadow_index` job that checked it                                                                                                          |
| `verdict`, `reason`            | `match`, `mismatch`, `superseded`, `timeout` or `rejected`, with a reason code ("Why did a card's rows not match?", below)                      |
| `definition`                   | The definition the verdict is about: the one that isn't trusted, for a `definition-<why>` reason, and otherwise the card's own type             |
| `node_row`                     | `{ instance?, file? }`, the rows the Node indexer produced. Kept only when they didn't match, and it holds field values                         |
| `differences`                  | Mismatching column and JSON path per difference, with its allowed-difference code; paths and codes only, never values                           |
| `browser_generation`           | Generation of the committed `boxel_index` row the check read                                                                                    |
| `browser_cost_ms`              | That row's index visit round trip, `diagnostics.indexVisitClientMs.indexVisit`: the browser indexer's per-card cost                             |
| `node_cost_ms`                 | The Node indexer's time from waiting for the file to having the row, `node_visit.totalMs`; null when the check ended before the visit           |
| `node_visit`                   | Where that time went ("Where a slow Node row spent its time", below)                                                                            |
| `failed_fields`                | The formulas that failed in Node, each `{ field, limit? }`, where `limit` is the limit it went over; never the message, which can quote a value |
| `indexer_version`              | The Node indexer's build hash; null in rows with reason `node-producer-unavailable`                                                             |
| `pass_id`, `pass_committed_at` | The pass that wrote the committed row (`diagnostics.passId`) and its ledger `committed_at`                                                      |
| `checked_at`                   | When the job recorded the verdict, epoch ms                                                                                                     |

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

### Why did a card's rows not match?

Start with the reason, then the differences:

```sql
SELECT checked_at, verdict, reason, definition, failed_fields,
       d->>'row' AS "row", d->>'column' AS "column", d->>'path' AS path, d->>'url' AS dep, d->>'code' AS code
  FROM shadow_index LEFT JOIN LATERAL jsonb_array_elements(differences) AS d ON true
 WHERE url = '<cardURL>'
   AND checked_at = (SELECT max(checked_at) FROM shadow_index WHERE url = '<cardURL>');
```

| Verdict      | Reason                                                                                                                           | What it means, and what to do                                                                                                                                                                       |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mismatch`   | a column, such as `search_doc`                                                                                                   | The first column with a difference no code allows. `path` says where in it, and for `deps` and `relationship_deps`, `dep` is what only one side has                                                 |
| `mismatch`   | `failed-formula`                                                                                                                 | A formula failed. Node gives that field `null`, and the browser fails the whole card. `failed_fields` names it. The formula is at fault, not the indexer                                            |
| `timeout`    | `evaluation-time`                                                                                                                | The formula in `failed_fields` ran out of time. It counts as a mismatch. The worker being busy can cause it too, so look at whether the same field times out again                                  |
| `rejected`   | `definition-mismatch`, `definition-rejected`, `definition-never-checked`, `definition-builder-changed`, `definition-new-builder` | The visit used a definition that isn't trusted, which `definition` names. Fix that first: "Definition verdicts", below. `definition-rejected` is also a type Node can't compute, found by the visit |
| `rejected`   | `skill-tool-definitions`, `audio-waveform`                                                                                       | The file row needs what only a browser can make: a skill's tool definitions, or the waveform of a FLAC, Ogg or M4A file                                                                             |
| `rejected`   | `row-too-large`                                                                                                                  | The documents of the file's rows are over 16 million characters together (`MAX_FILE_CHARS`), too long to compare in a worker's memory                                                               |
| `rejected`   | `node-producer-unavailable`                                                                                                      | The worker runs no Node indexer: `SHADOW_DEFINITIONS` is off                                                                                                                                        |
| `superseded` | `row-moved`, `file-moved`, `module-moved`, `linked-card-moved`                                                                   | The row, its file, a module it depends on, or a linked card's file changed between the browser's visit and this one. The pass that indexes the change has a shadow job of its own                   |
| `superseded` | `older-row-kept`                                                                                                                 | The browser's visit failed for a reason that wasn't the card's, so the row is an older visit's                                                                                                      |
| `superseded` | `linked-card-unread`                                                                                                             | A linked card couldn't be read just then                                                                                                                                                            |
| `superseded` | an allowed-difference code, such as `stale-cross-realm-read`                                                                     | Every difference traces to a card read at another version than the browser's                                                                                                                        |

`differences` never has values. `node_row` has Node's side, and the committed row the browser's, as long as its `generation` is still `browser_generation`. Both are card content, so read only the path in question, and never paste values into a ticket or a PR:

```sql
SELECT s.node_row->'instance'->'search_doc'->'<field>' AS node, i.search_doc->'<field>' AS browser
  FROM shadow_index s
  JOIN boxel_index i ON i.url = s.url AND i.type = 'instance' AND i.generation = s.browser_generation
 WHERE s.url = '<cardURL>' ORDER BY s.checked_at DESC LIMIT 1;
```

These mismatches aren't faults of the Node indexer:

- A difference marked `nullVersusAbsent` where the browser holds the `null`. The card's file has no such key, so the browser took the field from somewhere other than the file. No search tells the two apart. The render route clears what a tab already held of a card before it reads the card's file (`fromFile` in `card-api`), so on a row rendered since, look for another way in: a value the file no longer has could reach the index the same way.
- A card the browser fails with a 401 and Node indexes, when it links to a card its realm's owner may not read. The tab fails the whole card. Node takes the link for a broken one, whose value is only the `id` that the card's own file has.
- A card the browser fails (`error_doc`) and Node indexes, when the tab can't load the card's module: a template that doesn't compile, a name that an import doesn't export, `static icon of X is undefined`. Node never runs the module, so it indexes the card's data. It is the `browser-error` of the definitions, seen on a card.
- A linked file or card only the browser's `deps` list, when a formula falls back to it, as `this.thumbnail?.url ?? this.heroImage?.url` does. While the link it prefers is still loading, the formula reads the fallback, and that read stays in the `deps`.
- A file row whose first type is a parent of the Node row's, such as `RasterImageDef` for a `.png`. The type's own extractor failed in the tab, often because the realm server answered the tab's read of the file with a 5xx, and the parent's was used. The row records no error. The index job's worker log does: `extractor fallback while indexing file <path>: <error>`.

### Has a definition's cards' rows kept matching?

`shadow_row_history` has one row per definition, across every realm that holds its cards, and `shadow_failing_cards` one row per card whose latest check that counts failed. The job writes both in the statement that records its checks, and neither expires. Nothing reads them yet: they are for routing a definition's cards to Node after two weeks of matching rows.

**Only `match`, `mismatch` and `timeout` count**, the last two as failures. A `superseded` or `rejected` check changes neither table, and neither does a `match` of two error rows, which has no `definition`: it says nothing of how the type's rows compare. So a definition whose every check was one of those has no row, and **no failing card doesn't mean that every card was compared**. Count the definition's live cards in `boxel_index` for that.

| Column of `shadow_row_history`                             | Meaning                                                                    |
| ---------------------------------------------------------- | -------------------------------------------------------------------------- |
| `definition`                                               | `module/name`, as `shadow_index.definition` spells it: the card's own type |
| `first_checked_at`                                         | The first check that counts, epoch ms like the others                      |
| `last_matched_at`                                          | The latest match, or null                                                  |
| `last_failed_at`, `last_failed_url`, `last_failed_version` | The latest failure, its card and the `indexer_version` that ran, or null   |

`shadow_failing_cards` has `realm_url`, `url`, `definition`, `failed_at` and `indexer_version`. A failing card stays however old its check is, until a check of it matches. Changing the card's type leaves the row, and deleting the card leaves it until the realm's next shadow job, so **count one only while the card has a live `boxel_index` row that names no other type**, as this does. An error row names no type for this: it has none, or those of the card's last good row. `readRowHistory` (`packages/runtime-common/node-definitions/row-history.ts`) applies the same rule in code.

```sql
SELECT to_timestamp(h.first_checked_at / 1000) AS first_checked,
       to_timestamp(h.last_matched_at / 1000) AS last_matched,
       to_timestamp(h.last_failed_at / 1000) AS last_failed,
       h.last_failed_url, h.last_failed_version,
       f.url AS failing_card, to_timestamp(f.failed_at / 1000) AS failing_since_check,
       f.indexer_version AS failing_version
  FROM shadow_row_history h
  LEFT JOIN shadow_failing_cards f
    ON f.definition = h.definition
   AND EXISTS (SELECT 1 FROM boxel_index i
                WHERE i.url = f.url AND i.realm_url = f.realm_url
                  AND i.is_deleted IS NOT TRUE
                  AND (i.has_error OR coalesce(i.types->>0, f.definition) = f.definition))
 WHERE h.definition = '<module URL without extension>/<export>'
 ORDER BY f.failed_at DESC;
```

It gives a row per failing card, or one row with no `failing_card`. A failing card with an old `failing_version` may match now: it is checked again when it is next indexed.

A definition whose checks began before the tables did has its history from `shadow_index`, which a migration read once, after the deploy that added them.

**After rolling back to a release from before the tables, run that migration again.** That release's workers record checks in `shadow_index` alone, so a card that failed meanwhile looks clean, and the next deploy skips the migration as already applied. Someone who can write to the database runs `DELETE FROM migrations_removal WHERE name = '1798647829573_backfill-shadow-row-history'` before that deploy, which then applies it. It merges with what the tables hold, so it is safe to run at any time, but has to run within 28 days of the rollback, while `shadow_index` still has those checks.

### Which formulas go over budget?

```sql
SELECT definition, f->>'field' AS field, f->>'limit' AS "limit", count(DISTINCT url) AS cards
  FROM shadow_index, jsonb_array_elements(failed_fields) AS f
 WHERE f->>'limit' IS NOT NULL
   AND checked_at > (extract(epoch FROM now()) * 1000 - 24 * 3600 * 1000)
 GROUP BY 1, 2, 3 ORDER BY cards DESC;
```

`maxMillis` is time. `maxAllocation`, `maxOutputBytes` and `maxOutputs` are memory. `regexSize` is a pattern too large to compile, and one that takes too long to match ends at `maxSteps`, as other heavy work does. `maxDepth` and `stack` are recursion. Only time depends on how busy the worker is; the others fail the same way each time. A failed formula with no `limit` has another error.

## The dashboard's shadow panels

The "Indexing speedup" Grafana dashboard (uid `boxel-indexing-speedup`, in the Boxel Status folder) opens with six rows on the shadow, above the browser indexer's own (`indexing-diagnostics`, Mode S). The Realm picker limits them all. A panel's query is under its menu, Inspect, Query.

| Row                                     | Panel                                            | What it answers, and from what                                                                                                                                                                                                                                                           |
| --------------------------------------- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shadow: per-card cost ratio             | Browser cost over Node cost, per card            | How many times faster Node was: percentiles of `browser_cost_ms / node_cost_ms` per card. The target is a p50 of 300x. `Ratio p5` is the slow end: 95% of cards beat it                                                                                                                  |
|                                         | Cost ratio by realm, by definition               | Where the ratio is worst, lowest median first, with both costs. `cards` says how much a ratio rests on. The definition is the card's own type, `boxel_index.types->>0`                                                                                                                   |
| Shadow: row verdicts                    | Row verdicts over time                           | Every check, by `verdict`, bucketed by `checked_at`                                                                                                                                                                                                                                      |
|                                         | Row verdicts by reason, by realm, by definition  | What the latest checks said. `match_rate` is matches over matches, mismatches and timeouts, since a timeout counts as a mismatch                                                                                                                                                         |
|                                         | Most frequent mismatching paths                  | Which row, column and path to fix first: `differences` entries of mismatched rows that have no `code`, with list positions as `*`. For the two dependency columns the path is the module, card or file only one side depends on                                                          |
|                                         | Intended differences                             | `differences` entries that have a `code`, which the comparison allows. `matching` counts the rows that matched otherwise. Five of the codes supersede a row instead: `off-snapshot-read`, `stale-cross-realm-read`, `stale-same-realm-read`, `unreadable-under-policy`, `error-row-read` |
|                                         | Formulas over budget                             | Which computed fields went over a limit, and which: `time`, `memory`, `regex` or `steps`. The query under "Which formulas go over budget?", with each card at its latest check                                                                                                           |
| Shadow: Node cost breakdown             | Node cost breakdown by definition                | Where the Node indexer's time went: means per card of the file read, definition lookup, evaluation, linked loads and file extract from `node_visit`, with the counts behind each. Slowest median first. How to read it is under "Where a slow Node row spent its time"                   |
|                                         | Node file extract by file type                   | What it costs to extract a file's facts, by extension: median, p95, longest, and the file that took longest, from `node_visit.fileExtractMs`. Files that aren't cards only, whatever their verdict                                                                                       |
| Shadow: definition verdicts and backlog | Definition verdicts by reason, mismatching paths | How many definitions have each verdict and reason, and each differing path, over the chosen realms. The queries under "Definition verdicts" below group by translation status and count differences, so their numbers differ                                                             |
|                                         | Backlog, by reason and by cards affected         | What keeps cards on the browser: `rejected` definitions, with the cards whose own type is one                                                                                                                                                                                            |
| Shadow: lag and overhead                | Shadow lag, over time and by realm               | `checked_at - pass_committed_at`; the query under "How far behind is the shadow?"                                                                                                                                                                                                        |
|                                         | Shadow jobs waiting                              | Unfinished `shadow_index` jobs right now, and the age of the oldest                                                                                                                                                                                                                      |
|                                         | Write-to-queryable p95 on and off, overhead      | Whether the shadow slows the browser indexer: `enqueueToCommitMs` of incremental passes that ran with the shadow on, beside those with it off                                                                                                                                            |

What to know before reading them:

- **The cost ratio and the breakdown are empty, and every row verdict is `rejected`, while `SHADOW_DEFINITIONS` is off.**
- **The ratio and the breakdown count `match` and `mismatch` only.** A timeout's visit stopped early, and a rejection's was made from a definition that can't be used, so neither cost compares. It also needs a live card row to find the definition, so files and deleted cards drop out.
- **Row panels take each URL's latest check in the range**, except those over time and on lag, which take every check. The definition and backlog panels ignore the time range: `shadow_definitions` keeps only the latest verdict.
- **The backlog's Realm picker limits definitions, not cards.** `cards` counts cards of any realm. A rejected field definition shows 0 cards, because the card definitions using it are rejected too and carry the count.
- **`from_catalog` means the reason's `module` is in the catalog**, whether the definition is there or only reaches it. A catalog card copied into another realm counts as that realm's own, since nothing records the copy.
- **`current` counts the definition verdicts that hold for a Node entry now in `modules`**: one with the hashes the verdict was checked against ("Which verdicts are current", below). It compares hashes only, so it also counts a `mismatch` old enough for the next job to check again. A restart or a deploy drops it until the entries are built again, which changes no verdict. A definition the new version can build stays `rejected`, and its cards stay in the backlog, until a shadow job reaches its module again.
- **A pass counts as run with the shadow on** when any part of it, from its enqueue to its end, overlaps a `shadow_index` job in the environment, from a minute before that job's enqueue until its worker finished. No table records the flag. A job no worker ever claimed counts only at its enqueue, so with the flag on and no shadow-index worker, passes read as off once jobs only join the waiting one: nothing is running to slow them.
- **To judge a switch**, pick a range that spans it with like traffic on both sides; a busier day moves the overhead numbers too. `per_file` is `visitLoopMs / filesIndexed`, which leaves the queue out.

## The dashboard's promotion panels

The row "Promotion: Node definitions, and what holds the rest back" follows the definition verdicts. It says how far Node's definitions have replaced the tab's, and what to mend next.

| Panel                                      | What it answers, and from what                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Definitions that hold back the most others | What to mend first. It takes each live card's latest `shadow_index` row, keeps those `rejected` with a `definition-<why>` reason, and counts the cards (`cards`) and the other card types (`holds_back`) under the definition the row names. When all of that definition's reasons in `shadow_definitions.translation` have an `at`, it is rejected only for others, and they are listed in its place. One that its module doesn't export goes by what uses it, as `at` names it: `<card>/ancestor` or `<card>/fields/<field>` |
| Definitions by route                       | Which indexer the types of the checked cards and files would go to, and why the browser: the `definition-route` lines, by `route` and `cause`. "Why does this definition route to the browser?" explains the causes                                                                                                                                                                                                                                                                                                            |
| Definition lookups by builder              | How many of the realm server's lookups Node's definitions answered, those due a check apart, and how many the tab's did: the sum of `lookups` on the `definition-lookups` lines                                                                                                                                                                                                                                                                                                                                                |
| Why the tab answered                       | The tab's part of the same lines, by `reason`. "Which builder served this definition, and why not Node?" explains the reasons                                                                                                                                                                                                                                                                                                                                                                                                  |
| Modules pre-warm built                     | Modules the pre-warm sweep of a full reindex built, from `preWarmTabModules` and `preWarmNodeModules` in `jobs.result.phaseTimings` on `prerender_html` jobs                                                                                                                                                                                                                                                                                                                                                                   |
| Edited definitions used before their check | Definitions that stayed trusted through an edit and were then checked: how many, the median and p95 of `uncheckedMs`, and how many of the checks didn't match. From the `definition-verdict` lines whose `uncheckedChange` is `edit`, so without those a deploy of the base realm changed too (`both`)                                                                                                                                                                                                                         |
| Edited definitions waiting for a check     | Those still waiting, and for how long the first has: `shadow_definitions` rows that are a `match` and have a `sources_changed_at`. It includes those a deploy of the base realm made due                                                                                                                                                                                                                                                                                                                                       |

What to know before reading them:

- **The two lookup panels count the realm server's lookups only**, and are empty while it doesn't pass its lookup the Node option. A worker that passes it writes the same lines under `service="worker"`. Whole-module reads aren't counted.
- **Pre-warm builds every module in a tab** until it writes `preWarmNodeModules`. A sweep from before `preWarmTabModules` was recorded isn't shown.
- **"Definitions by route" counts a type once for each job that checked a card or file of it**, so read it as a share, not as how many definitions there are. Loki returns at most 500 series, which is too few to count definitions apart. A route isn't stored, so a line says what the verdicts gave when its job ended.
- **"Hold back" is by what cards used, and a route by what a definition declares.** A type can route to the browser over a link that none of its cards fill. A card can also be held back by a subtype its own type doesn't declare.
- **A row names one definition, though its card can use several that aren't trusted.** Mending the first can show the next. A definition rejected only for several others counts its cards under each, so `cards` doesn't add up over the rows.
- **The Realm picker** limits the cards in the first panel and the routes, the realm that holds the definition in the lookup and edit panels, and the reindexed realm in the pre-warm one.
- **A lookup that finds no definition isn't counted** in the two lookup panels. `not-built` includes the cached lookups that found the tab's entry but no Node one, since those build nothing.
- **A 0 in "Edited definitions waiting for a check" doesn't show that nothing waits.** `sources_changed_at` isn't set by the edit but by whoever first asks whether the new definition is trusted: a shadow job, or a lookup with the Node option. While no lookup has the option and shadow jobs have stopped, new edits are never marked. "Shadow jobs waiting" shows that the jobs have stopped.
- **An edit's wait starts at the first Node entry built from the new sources**, not at the save. Until the realm server reads Node definitions, the shadow job itself mostly builds that entry, so the wait is short and nobody could have read the definition.

To see which types a definition holds back by route, and through what:

```logql
{service="worker", env="$env"} |= "boxel:node-index" |= "definition-route"
  | json log="log" | drop __error__, __error_details__
  | line_format "{{ if .log }}{{ .log }}{{ else }}{{ __line__ }}{{ end }}"
  | regexp "(?P<event_json>\\{.*)" | line_format "{{ .event_json }}" | json path="path", definition="definition", blocker="blocker", event="event"
  | event="definition-route" | blocker="<module URL without extension>/<export>"
  | line_format "{{ .definition }} {{ .path }}"
```

## What a visit reads for a linked card

A Node visit reads a linked card through one of two readers in `packages/runtime-common/index-runner/linked-card-reader.ts`. The shadow uses `withLinkedCardSnapshot`. `linkedCardsForPass` is for a visit whose row an index pass writes. No pass uses it yet.

They share the rules about who may read what. Both read as the indexing realm's own user, so a card that user can't read is a broken link, as is one in an archived realm. Both read a card on another server over HTTP. And both take a card's stored fields from its file, never from `pristine_doc`. They differ in which rows they see:

| The linked card                                      | The shadow                                           | A live pass                                                                                                                                                                                                       |
| ---------------------------------------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The pass visited it earlier                          | Its committed row, as of the snapshot                | The row this pass staged (`boxel_index_pending`, by `staging_id`): found, or a broken link when it is an error                                                                                                    |
| The pass will visit it and hasn't yet                | Its committed row, as of the snapshot                | Its file: found when the file holds a card, else missing. An error on its committed row is ignored                                                                                                                |
| The pass deleted it                                  | Missing once that is committed                       | Missing                                                                                                                                                                                                           |
| The pass doesn't touch it, or it is in another realm | Its committed row, as of the snapshot                | Its committed row, as of the read                                                                                                                                                                                 |
| Another pass has staged a row for it                 | Not seen                                             | Not seen                                                                                                                                                                                                          |
| Its file is ahead of its row                         | `superseded`, and so is the row that links to it     | Found, with the file's fields                                                                                                                                                                                     |
| A linked file's metadata                             | The realm's document, once the committed row is live | The realm's document, once the checks above pass. The realm builds it from the committed row, so what an extractor took from a file this pass indexes again is from the pass before, as it is for a browser visit |

The shadow holds one transaction open for a batch of URLs. A live pass can run for minutes, so its reader takes a connection only while a query runs, and a peer can commit between two of its reads. When the pass commits, it finds the rows a peer's commit left stale and visits them again. Each such round needs a new reader, because a reader keeps the answers it gave.

When a card's row says a link is broken and the target looks fine, find what the pass had for the target. `diagnostics.writeSeq` gives the order the pass wrote its rows in (`indexing-diagnostics`). A target with a higher `writeSeq` and the same `invalidationId` was read from its file. One with a lower `writeSeq` was read from its staged row, with one exception: a card that takes a value from the target uses what the producer already holds. If an earlier card read the target before its visit, that is the target's file, even when the visit then failed. A card that only checks its link to the target gets the staged row either way.

A file that couldn't be fetched (a timeout, a 5xx, a refused session) also reads as a broken link. A live pass's reader doesn't keep that answer, so a later card can have the same link intact. A server that gave no answer at all is left alone for two fetch timeouts, and links to it are broken until then. The shadow's reader keeps both for its whole snapshot.

## Where a slow Node row spent its time

The Node producer (`NodeIndexVisitProducer`, `packages/runtime-common/node-indexer/index-visit.ts`) reports a breakdown of each file it visits as `diagnostics.nodeVisit` (`NodeIndexVisitTimings`). The browser's rows have none. A shadow job keeps it in `shadow_index.node_visit`. No index pass runs the producer yet, so no `boxel_index` row holds one. The `.node.json` files of a row-parity test's dump (below) have one too.

| Key                                  | Meaning                                                                                                                                                                                      |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `totalMs`                            | From the visit being ready for its file to the row being ready. A read made ahead, during earlier visits, counts only as `readWaitMs`                                                        |
| `readWaitMs`                         | From the job turning to the file to the visit starting, in whole milliseconds: the wait for the file's read, and what the process did for other files' reads meanwhile, such as parsing them |
| `fileReadMs`                         | The read stage, waited for or not: the file's bytes and parsing its JSON. It can be more than `totalMs`. For a file read before its chunk began, it has only what was left of the read       |
| `diskReadMs`                         | Reading the file from the realms' volume: opening it, its stats and its bytes. Absent when the file came over HTTP                                                                           |
| `definitionsMs`                      | Looking up definitions and the modules behind them                                                                                                                                           |
| `definitionHits`, `definitionMisses` | Definitions that were ready, from the cache or an earlier visit of the pass, and those the visit waited to have built                                                                        |
| `evaluationMs`                       | Running the formulas of the card's computed fields, and of the linked cards' that it reads                                                                                                   |
| `evaluations`, `memoHits`            | Computed fields evaluated, and reads of one that an earlier evaluation in the pass answered                                                                                                  |
| `linksMs`, `linkLoads`               | Reading linked cards and files and checking the links nothing reads, and how many were read, without those an earlier visit had read                                                         |
| `fileExtractMs`                      | The file row's extract                                                                                                                                                                       |

The phases don't overlap, and `fileReadMs` isn't one of them; `readWaitMs` is. `linksMs` leaves out the linked cards' definitions, and `evaluationMs` leaves out the links and definitions a formula waited for. The rest of `totalMs` is reading the card's stored fields, serializing it, its search doc and its dependencies.

A realm's shadow checks, slowest first. For the rows an index pass writes with the Node producer, read `diagnostics->'nodeVisit'` in `boxel_index` in place of `node_visit`:

```sql
SELECT url, verdict,
       (v->>'totalMs')::numeric AS total_ms, (v->>'readWaitMs')::numeric AS read_wait_ms,
       (v->>'fileReadMs')::numeric AS file_read_ms,
       (v->>'definitionsMs')::numeric AS definitions_ms, v->>'definitionMisses' AS built,
       (v->>'evaluationMs')::numeric AS evaluation_ms, v->>'evaluations' AS evaluations, v->>'memoHits' AS memo_hits,
       (v->>'linksMs')::numeric AS links_ms, v->>'linkLoads' AS link_loads,
       (v->>'fileExtractMs')::numeric AS file_extract_ms
  FROM shadow_index, LATERAL (SELECT node_visit AS v) AS visit
 WHERE realm_url = '<realmURL>' AND v IS NOT NULL
 ORDER BY total_ms DESC LIMIT 20;
```

A card's `instance` and `file` rows come from one visit and hold the same breakdown. Read the largest phase:

- **`readWaitMs`:** the shadow job holds or reads up to 24 files, the one it visits included (`readAhead`, `packages/runtime-common/shadow-index/check-rows.ts`), in chunks of 50. The first file of a job has nothing ahead of it, so it waits for its whole read. A later chunk's first 12 files are read while the chunk before it is compared (`startReading`), so their `fileReadMs` can be less than their `diskReadMs`, and turning their bytes into text isn't in any `totalMs`. One whose card has an error row is read again once its chunk begins. A wait on most files means reads take longer than the visits before them. A wait beside a small `fileReadMs` was spent parsing other files, which large ones make long. `fileReadMs` says how long: with no `diskReadMs`, the file came from the realm server over HTTP, and most of the time is that request ("Where a visit reads its file from", below). With a `diskReadMs` that is most of it, the volume was slow. Otherwise it went to parsing a large card, or to waiting for a visit to give up the thread.
- **Rows with no `readWaitMs`:** they were checked by an indexer that read each file at its visit. Their `totalMs` has all of `fileReadMs`, so don't compare their cost ratio with later rows'.
- **`definitionsMs` with `definitionMisses` above 0:** the pass's first card of a type pays for building its definitions. A build asks the realm server for each module it needs, as it is now, with every extension it could have at once. It asks together for the modules that hold a module's parents, field types and formula helpers. With 0 misses, the time went to reading definitions or modules the cache already held. Each batch, of 50 files or fewer when their rows are large, starts reading those its files had among their `deps` when they were last indexed as it begins, before a visit needs one (`ExpectedModules`, `node-definitions.ts`). A module whose indexed version the worker has already parsed isn't read again, unless its realm is archived. A class its module doesn't export has no entry, so the worker resolves it, keeps it in memory, and resolves it again only when a module it comes from changes. A module that wasn't there isn't looked for again for 30 seconds, unless the index has it. So a worker that has just started is slower here, and so is a card that needs a module it didn't depend on before.
- **The rest, on the first card of a type:** working out which modules decide the type (`ModuleGraph`, `node-indexer/index-deps.ts`), which reads the type's JavaScript computed fields. The worker keeps the answer until one of those modules changes. On every other card the rest is mostly under 1 ms.
- **`linksMs` with a high `linkLoads`:** the card's formulas or searchable routes read many cards. A batch reads ahead the rows of the cards its files link to, and the files of those that were among their `deps` when they were last indexed (`readAhead`, `linked-card-reader.ts`), so `linksMs` is mostly under 0.1 ms. More than that is a visit waiting for a read that hasn't finished, or for a card it didn't read when it was last indexed. With a low count, one read was slow, which for a card on another server is a request to it.
- **`evaluationMs`:** a formula is expensive, or many run. Evaluation runs on the worker's own thread, so other work there is in it too.
- **`fileExtractMs`:** a large file, or an extractor that is slow on its type; "Node file extract by file type" shows which. Compressed content is inflated up to a cap (`inflate`, `packages/runtime-common/file-extract/inflate.ts`): an Office part or a WOFF table past its cap is left unread, and a PDF whose object streams pass theirs is read no further. The file's row then lacks those facts, on both sides.
- **None of them:** the card has many stored fields or a large search doc.

### Where a visit reads its file from

A visit reads its file once, and the extract uses the same bytes. A shadow-index worker reads it from the volume the realms' files sit on when it was started with `--realmsRootPath` and has the volume mounted (`packages/realm-server/lib/disk-reader.ts`). It asks the realm server over HTTP instead when:

- the volume isn't mounted, or the realm has no `realm_registry` row or directory there;
- the realm is archived;
- the disk has no such file. NFS can remember "no such file" for up to a minute after another host wrote it, so only the realm server's answer counts as missing;
- the file was replaced on each of five tries;
- it is a card's or a module's file that isn't valid UTF-8.

A disk that doesn't work never sends a read to HTTP, since the realm server reads the same disk. When it doesn't answer in 10 seconds, the job fails with `the disk did not answer for <path>`; the chunks it had recorded stay, and its other files wait for their next index pass. When a read fails another way, that file is logged as `could not check <url>` with the error, and gets no row.

A linked card in the realm being indexed is read the same way, and a disk that doesn't answer for one fails the job too. Linked cards in other realms, linked files' metadata documents and modules are always read over HTTP. The time is in `linksMs` and `definitionsMs`, except what a batch read ahead of its visits.

Which way the last day's reads went, and what each cost:

```sql
SELECT v ? 'diskReadMs' AS from_disk, count(*),
       round(percentile_cont(0.5) WITHIN GROUP (ORDER BY (v->>'diskReadMs')::float)::numeric, 2) AS disk_ms,
       round(percentile_cont(0.95) WITHIN GROUP (ORDER BY (v->>'diskReadMs')::float)::numeric, 2) AS disk_ms_p95,
       round(percentile_cont(0.5) WITHIN GROUP (ORDER BY (v->>'fileReadMs')::float)::numeric, 2) AS file_read_ms
  FROM shadow_index, LATERAL (SELECT node_visit::jsonb AS v) AS visit
 WHERE v IS NOT NULL
   AND checked_at > (extract(epoch FROM now()) * 1000)::bigint - 86400000
 GROUP BY 1;
```

Once a worker has the volume, `from_disk` should be true for nearly every row. All false means the mount or the flag is missing.

## A row-parity failure in an indexing test

The realm-server test files that index a fixture's cards to check what a pass writes have a test named `both indexers give the same rows for the fixture`. `grep -rl 'testRowParity(' packages/realm-server/tests` lists them. The capture, endpoint and shadow-job suites mostly don't, since they test what is done with a row. The test is added by `testRowParity` (`packages/realm-server/tests/helpers/row-parity.ts`). It visits every file of the fixture's realm with the browser producer and with the Node one, compares the results as the shadow does, and fails on any difference the test file doesn't list. It is stricter than the shadow in one way: a module that only the browser has in a card's deps is a difference unless it is an npm package, even when Node has it in its render edge. It compares visits, before anything is written, so it says nothing about the shadow job or its tables.

### Reproduce it

1. Build the host from your checkout (`pnpm build` in `packages/host`) and start the test stack from it (`mise run test-services:realm-server`). The browser side renders in the host at `BOXEL_HOST_URL`, `https://localhost:4200` by default. Another checkout's host there, or an old build, gives differences that aren't real. `curl -sk https://localhost:4200/ | grep -o 'assets/main-[^"]*'` must name a file in your `packages/host/dist`.
2. From `packages/realm-server`, run the failing file's comparison and keep both results:

   ```bash
   ROW_PARITY_DUMP=/tmp/parity TEST_FILES=read-index-drain-test \
     QUNIT_FILTER='both indexers give' pnpm test 2>&1 | tee /tmp/parity.log
   ```

   For a module set up with `mode: 'before'`, filter by the module's name instead, as `QUNIT_FILTER='indexing (read only)'` does. QUnit skips a module's `after` hook when a filter leaves out some of its tests, so its server keeps the port and the next module fails with `EADDRINUSE`.

3. Read the failure. `actual.differences` has a line for each difference, by row, column and path, with which indexer has a dep and the error each gave. `actual.allowed` has the codes of the allowed differences. The values are in `/tmp/parity`, as `<file>.browser.json` and `<file>.node.json`, with `/` in a path written `__`:

   ```bash
   cd /tmp/parity
   diff <(jq -S '.card.deps | map(select(contains("glimmer-scoped") | not)) | sort' person.json.browser.json) \
        <(jq -S '.card.deps | sort' person.json.node.json)
   ```

   The diff also shows what the comparison allows, such as npm packages that only the browser has. A card that failed has its error, with its deps, under `.card.error.error`. A file row is under `.fileExtract`. Files of the same name in two fixtures overwrite each other, so run one test file at a time.

### Settle it

Find out which side is wrong before you list anything.

- **Node is wrong:** fix the Node producer (`packages/runtime-common/node-indexer`), with a test beside its others. A bug is never a known gap.
- **`allowed` has a code the test doesn't expect:** when the fixture really has what the code describes (`AllowedDifferenceCode` in `index-runner/compare-index-results.ts` defines each), add the file to `expectedCodes`.
- **A module that only templates use is in the browser's deps alone:** Node keeps it in its render edge by design. Check that no field type or formula uses the module, then name it in `isRenderEdgeOnly`, as `prerender-html-route-change-test.ts` does.
- **The browser is wrong, or Node can't do it by design:** add the file to `knownGaps`, with why and the exact lines. `sharesNameWithModule` makes the entry for a card named like its module, `home.json` beside `home.gts`.
- **`failedReads` isn't empty:** a link's realm didn't answer. When the fixture links to a server that doesn't exist, add the link to `unansweredLinks`. Otherwise the run was at fault: check that the test stack is up.

A listed gap that changes or goes away fails the test too, so take its entry out when it closes.

A new test file that indexes cards to check what a pass writes calls `testRowParity` after its setup. Pass `write` to give a fixture without cards some. In a module set up with `mode: 'before'`, call it after the module's other tests, since it writes to the realm's permissions.

## Definition verdicts

`shadow_definitions` has one row per definition: its latest verdict. A definition is compared on what a `Definition` says (kind, code ref, display name, fields, operations) and on `types`, the adoption chain cached beside it. What only the Node builder's has, such as formulas and icons, isn't compared.

| Column                            | Meaning                                                                                                                                        |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `realm_url`, `module_url`, `name` | The realm that holds the module, the module's URL without its extension (`modules.file_alias`), and the export                                 |
| `verdict`                         | `match`, `mismatch` or `rejected`                                                                                                              |
| `reasons`                         | The codes behind the verdict, each once: what differs for a `mismatch`, why the translation is rejected for a `rejected`                       |
| `differences`                     | `{ path, code }` for each path that differs; never what either side holds there. A `rejected` definition can have them too                     |
| `translation`                     | `{ status }`: `authored`, `translated` with its `fields`, or `rejected` with its `reasons`. Null when Node has no definition                   |
| `indexer_version`                 | The build hash of the Node indexer that was checked                                                                                            |
| `confirmed_versions`              | Other `indexer_version`s found to build the checked sources the same way; `[]` after each check                                                |
| `node_built_at`                   | `created_at` of the Node entry in `modules` that was checked                                                                                   |
| `source_hash`                     | Hash of the sources the Node build read: the module and every module its definitions reach, by content hash, base realm aside                  |
| `platform_hash`                   | Hash of the base realm's modules the Node build read, which change only with a deploy                                                          |
| `definition_hash`                 | Hash of what parity covers in the Node builder's definition, `types` and the list of parts compared included. Null when Node has no definition |
| `types`                           | The adoption chain that was checked, in order, as an index row's `types` holds one. Null when Node has no definition                           |
| `builder_changed_version`         | The `indexer_version` that built a different definition from the same sources; null otherwise                                                  |
| `sources_changed_at`              | When the first Node entry with other sources than the last match was built; null after a match                                                 |
| `job_id`, `checked_at`            | The `shadow_index` job, and when, epoch ms                                                                                                     |

Each definition in a Node entry in `modules` carries the same two hashes, `sourceHash` and `definitionHash`, in `definitions`. A verdict on an export that only the tab's entry has records the module's `source_hash`. A verdict without hashes was recorded before verdicts had them.

**Which verdicts are current.** A verdict holds while the module's Node entry has the hashes it was checked against and the same translation outcome: nothing parity covers, and none of the sources read, changed since. That survives what clears `modules` without changing a definition: a realm server start, the post-deployment step, a full reindex and a new `indexer_version` that builds the same definitions. A change to the base realm's modules (`platform_hash`) makes a verdict not current, since the tab may now build the definition differently, but leaves the definition trusted while it is due a check. A `mismatch` on a Node entry that holds definitions is current for ten minutes at most, and then the next job that reaches its module checks it again: the tab's side may be what differed. A shadow job passes over a module whose verdicts are all current. For a Node entry that holds an error, or no definitions, the hashes say nothing, so its verdicts are current only for the entry they name in `node_built_at`. An edit to a module in another realm drops neither side's entry for a module that reaches it, so an entry and its verdict can both predate one until something builds the entry again.

### When is a definition trusted?

ADR 075 records this rule and why. A definition is trusted, so Node's definition can be used in place of the browser's, when its last verdict is `match` and Node can express its current source, so its translation isn't `rejected`. `definitionTrust` in `runtime-common/node-definitions/definition-trust.ts` answers it for each definition of a Node entry, comparing the entry's hashes with the verdict's:

| What changed since the verdict                        | Answer                                                                                      |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Nothing                                               | Trusted; the verdict is current                                                             |
| The sources (an edit to the module or one it reaches) | Trusted, and **due a check**: an edit doesn't wait for the shadow                           |
| The sources, and with them `types`                    | Not trusted, `chain-changed`, until checked: the chain decides which permission rules apply |
| Only the base realm's modules (a deploy)              | Trusted, and **due a check**: the tab may now build it differently                          |
| The sources, and the version that built it            | Not trusted, `new-builder`, until checked: the edit could hide a builder change             |
| The definition, from the same sources                 | Not trusted, `builder-changed`: a new `indexer_version` changed it, so it can change many   |
| Node now rejects the definition                       | Not trusted, `rejected`, at once                                                            |

A definition with no verdict, or one without hashes or `types`, isn't trusted (`never-checked`), and neither is one whose verdict is `mismatch` or `rejected`. A `chain-changed` definition is trusted again once the shadow checks its new chain, or once an edit puts back the chain that was checked; the shadow checks such modules before others, since their cards wait for it. A `builder-changed` definition is recorded in `builder_changed_version` when it is found, so a later edit doesn't bring the trust back; the next verdict clears it. That mark binds only the version that made it, so after a rollback, or during a rolling deploy, the version that was checked still trusts the definition. The exception is a release that changes what parity covers: every definition hashes differently under each of the two versions, so a definition one version checks reads `builder-changed` to the other until that one checks it too. A new version that builds a definition the same way from the sources that were checked adds itself to `confirmed_versions`, so later edits keep the trust under it, as under the version that was checked. The base realm's modules are left out of `source_hash`: they change only with a deploy, so a definition a deploy changes reads as `builder-changed`, not as an edit. When the check of an edit finds a difference, the verdict becomes `mismatch` and the definition stops being trusted. Until that check, a bug in the Node builder can reach readers: that is the cost of not making authors wait for the browser after each edit.

Definitions a realm has verdicts on that aren't trusted, and why. A definition with no row was never checked. A `match` can also be untrusted because the Node entry now rejects it or a new version builds it differently, which the second query below finds:

```sql
SELECT d.module_url, d.name,
       CASE WHEN d.builder_changed_version IS NOT NULL THEN 'builder-changed'
            WHEN d.verdict <> 'match' THEN d.verdict
            ELSE 'never-checked' END AS reason,
       d.builder_changed_version, to_timestamp(d.checked_at / 1000) AS checked_at
  FROM shadow_definitions d
 WHERE d.realm_url = '<realmURL>'
   AND (d.builder_changed_version IS NOT NULL OR d.verdict <> 'match'
        OR d.source_hash IS NULL OR d.definition_hash IS NULL)
 ORDER BY reason, d.module_url, d.name;
```

Matches whose Node entry differs from what was checked: `chain-changed` when the sources changed and with them the chain (compare `e.value->'types'` with `d.types` to see how), `due` when the sources changed (still trusted, unless the entry's `indexer_version` is not the verdict's, which is `new-builder`), `rejected` when Node now rejects it, `builder-changed` when the same sources give another definition (found and recorded the next time anything asks). Add `AND m.indexer_version = '<indexer_version>'` to look at one version's entries:

```sql
SELECT d.module_url, d.name, m.indexer_version,
       CASE WHEN e.value->'definition'->'translation'->>'status' = 'rejected' THEN 'rejected'
            WHEN e.value->>'sourceHash' <> d.source_hash
             AND e.value->'types' IS DISTINCT FROM d.types THEN 'chain-changed'
            WHEN e.value->>'sourceHash' <> d.source_hash
             AND m.indexer_version <> d.indexer_version THEN 'new-builder'
            WHEN e.value->>'sourceHash' <> d.source_hash THEN 'due'
            ELSE 'builder-changed' END AS state,
       to_timestamp(d.checked_at / 1000) AS checked_at,
       to_timestamp(m.created_at::bigint / 1000) AS built_at
  FROM shadow_definitions d
  JOIN modules m
    ON m.builder = 'node' AND m.file_alias = d.module_url
   AND m.resolved_realm_url = d.realm_url
 CROSS JOIN LATERAL jsonb_each(m.definitions) AS e(key, value)
 WHERE d.realm_url = '<realmURL>' AND d.verdict = 'match'
   AND d.builder_changed_version IS DISTINCT FROM m.indexer_version
   AND d.definition_hash IS NOT NULL
   AND right(e.key, length(d.name) + 1) = '/' || d.name
   AND (e.value->>'sourceHash' <> d.source_hash
        OR e.value->>'definitionHash' <> d.definition_hash
        OR e.value->'definition'->'translation'->>'status' = 'rejected')
 ORDER BY state, d.module_url, d.name;
```

Matches the running version hasn't confirmed. Neither query above lists a `match` whose module has no Node entry from the running version yet. After a release that changes what parity covers, that is every definition no shadow job has reached, and each is untrusted until it is checked:

```sql
SELECT d.module_url, d.name, d.indexer_version,
       to_timestamp(d.checked_at / 1000) AS checked_at
  FROM shadow_definitions d
 WHERE d.realm_url = '<realmURL>' AND d.verdict = 'match'
   AND d.indexer_version <> '<indexer_version>'
   AND NOT d.confirmed_versions ? '<indexer_version>'
 ORDER BY d.module_url, d.name;
```

A definition stays due until a shadow job reaches its module, which happens when an index pass indexes the module. How long that takes is shadow lag ("How far behind is the shadow?").

### Why does this definition route to the browser?

Each shadow job logs the route of every type whose cards or files it checked, with its blocker and path (`definition-route`, on `boxel:node-index`), so the latest line for a definition usually answers this. A definition's route says which indexer handles its cards. ADR 076 has the rule: it is `node` when the definition is trusted and so is every definition its cards reach, which are its ancestors, the types of its fields and of their fields, and the types of linked cards that a formula or a searchable route reads. A link that nothing reads doesn't count, unless its type's parents can't be followed far enough to tell a card from a file. A read past a computed field counts what the field's formula returned. No table holds a route: `DefinitionRoutes.routeOf` in `runtime-common/node-definitions/definition-route.ts` works it out from the verdicts when it is asked, and the `route` in a `modules` entry always says `browser`.

For a `browser` route it answers a `blocker`: the nearest `definition` that isn't ready, the `path` of steps to it, and the `cause`:

| Cause                            | Meaning, and what ends it                                                                                                                                |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rejected`                       | Node can't express it. `reasons` has the codes; `no-node-computed` is a base realm field without a Node implementation. Mending the source, then a check |
| `mismatch`                       | Its last check found a difference ("Why did a definition mismatch?")                                                                                     |
| `never-checked`                  | No shadow job has reached its module. A field type or a base realm type needs a verdict too                                                              |
| `builder-changed`, `new-builder` | A deploy changed the builder ("When is a definition trusted?"). A check                                                                                  |
| `unserved-realm`                 | It builds on a definition that no realm on this server holds, such as one in a realm on another realm server                                             |
| `not-built`                      | Its module is gone, doesn't parse, or doesn't export it                                                                                                  |

An edit doesn't change a route: the definition stays trusted until a check. When the check finds a difference, `sourcesChangedAt` on the blocker (`sources_changed_at` on the verdict) says since when Node's definition went unchecked. Cards that reach the definition and that Node indexed since then need the browser.

From SQL, this lists what one definition reaches that has no `match`, nearest first. It follows ancestors, field types and links from the Node entries in `modules`, so a restart or a deploy leaves it incomplete until they are built again. It can't tell which links are read, so it follows every link that isn't a query's and marks what it finds behind one `through_link`: for those, check that a formula's `reads` or a `searchable` on the way names the link.

```sql
WITH RECURSIVE defs AS (
  SELECT DISTINCT ON (key) e.key, e.value->'definition' AS def,
         m.resolved_realm_url AS realm_url, m.file_alias AS module_url,
         regexp_replace(e.key, '^.*/', '') AS name
    FROM modules m, jsonb_each(m.definitions) AS e(key, value)
   WHERE m.builder = 'node' AND e.value->>'type' = 'definition'
   ORDER BY key, m.created_at::bigint DESC
), steps AS (
  SELECT d.key AS from_key, a->>'module' || '/' || (a->>'name') AS to_key,
         'extends' AS step, false AS is_link
    FROM defs d, jsonb_array_elements(d.def->'extends') a
  UNION ALL
  SELECT d.key, f.value->'fieldOrCard'->>'module' || '/' || (f.value->'fieldOrCard'->>'name'),
         n.key, f.value->>'type' LIKE 'linksTo%'
    FROM defs d, jsonb_each_text(d.def->'fields') n
    JOIN LATERAL (SELECT d.def->'fieldDefs'->n.value AS value) f ON true
   WHERE NOT f.value ? 'query'
), reached AS (
  SELECT '<module URL without extension>/<export>' AS key, '' AS path,
         false AS through_link, 0 AS depth
  UNION
  SELECT s.to_key, r.path || ' > ' || s.step, r.through_link OR s.is_link, r.depth + 1
    FROM reached r JOIN steps s ON s.from_key = r.key
   WHERE r.depth < 4 AND s.to_key IS NOT NULL
)
SELECT DISTINCT ON (r.key) r.key, r.path, r.through_link, r.depth,
       coalesce(v.verdict, 'never-checked') AS verdict, v.reasons,
       v.builder_changed_version,
       to_timestamp(v.sources_changed_at / 1000) AS sources_changed_at
  FROM reached r
  LEFT JOIN defs d ON d.key = r.key
  LEFT JOIN shadow_definitions v
    ON v.realm_url = d.realm_url AND v.module_url = d.module_url AND v.name = d.name
 WHERE v.verdict IS DISTINCT FROM 'match' OR v.builder_changed_version IS NOT NULL
 ORDER BY r.key, r.through_link, r.depth;
```

A key with a null `verdict` row can also be one with no Node entry in `modules`. A type its module doesn't export has no key of its own, and is left out: its reasons are on the definition that names it. A `match` can be untrusted too; the queries under "When is a definition trusted?" find those.

### Which builder served this definition, and why not Node?

A definition lookup (`CachingDefinitionLookup` in `runtime-common/definition-lookup.ts`) answers a single definition (`lookupDefinition`, `lookupDefinitionEntry` and their cached forms) with Node's definition when it is trusted, and with the tab's otherwise, exactly as it would without Node. It does so only when its process constructs it with the `node` option (`NodeDefinitions.promotion`); a lookup without it reads and builds only tab entries. No process passes the option yet, and the shadow's own lookups never will, so they always compare against the tab's. Whole-module reads (`lookupCachedModuleEntry`, `getCachedDefinitions`, `getCachedDefinitionsBatch`, `populateDefinitionCacheEntry`) stay with the tab's entries.

It decides per definition, by `definitionTrust` ("When is a definition trusted?"), so one module can have one export served from Node and another from the tab. It builds a missing Node entry from source, rendering nothing in a tab; the cached forms build nothing. After an edit it serves Node's definition of the new source at once (trusted, due a check) until the shadow checks it. When a shadow job records verdicts on a module, it sends `definition_trust_changed`, and every process whose lookup has the option moves its `definitionGeneration`, so caches built from definitions are dropped and the next lookup reads the new trust.

Each process writes a `definition-answer` line on `boxel:node-index` when its answer for a definition changes, not on every lookup, so the latest line for a definition is what that process served at its last lookup of it. A process keeps the trust it read for up to 30 s, or until the shadow's notification or an edit tells it otherwise, and forgets the oldest of what it logged past 10,000 definitions, so a line can repeat. How many lookups got each answer is on the `definition-lookups` lines, by realm. `builder` is `node` or `tab`; for `node`, `due` says a check is due; for `tab`, `reason` says why not Node:

| `reason`                                                                                   | Meaning                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `never-checked`, `mismatch`, `rejected`, `builder-changed`, `new-builder`, `chain-changed` | Not trusted, as `definitionTrust` answers ("When is a definition trusted?").                                                                                                                                                                                                                 |
| `unserved-realm`                                                                           | No realm on this server holds the module, or its owner is on another homeserver; the Node builder reads neither, so no Node build is tried                                                                                                                                                   |
| `not-built`                                                                                | No Node entry: the cached forms found none and build none, or the module is gone; or the entry holds an error or lacks the export, as when the source doesn't parse                                                                                                                          |
| `node-failed`                                                                              | Building or reading the Node entry, or its trust, threw, or took longer than the 5 s a lookup waits; a `definition-lookup` warning names the module and the error. A build that threw isn't tried again for 30 s; one that was too slow keeps running and stores its entry for later lookups |

```logql
{service="realm-server", env="$env"} |= "definition-answer" | json
  | line_format "{{ if .log }}{{ .log }}{{ else }}{{ __line__ }}{{ end }}" | json
  | event="definition-answer" | module="<module URL without extension>" | name="<export>"
```

A process that wrote no line for a definition hasn't looked it up since it started. To work out what a lookup would answer now without the logs, run the queries under "When is a definition trusted?" for the definition.

### What verdicts do a realm's definitions get?

```sql
SELECT d.verdict, d.translation->>'status' AS translation, count(*),
       count(*) FILTER (WHERE EXISTS (
         SELECT 1 FROM modules m, jsonb_each(m.definitions) AS e(key, value)
          WHERE m.builder = 'node' AND m.file_alias = d.module_url
            AND m.resolved_realm_url = d.realm_url
            AND right(e.key, length(d.name) + 1) = '/' || d.name
            AND e.value->>'sourceHash' = d.source_hash
            AND e.value->>'definitionHash' = d.definition_hash
            AND (coalesce(e.value->'definition'->'translation'->>'status', '') = 'rejected')
                = (d.verdict = 'rejected'))) AS current
  FROM shadow_definitions d
 WHERE d.realm_url = '<realmURL>'
 GROUP BY 1, 2 ORDER BY 3 DESC;
```

### Why did a definition mismatch?

```sql
SELECT d.name, diff->>'code' AS code, diff->>'path' AS path,
       d.indexer_version, to_timestamp(d.checked_at / 1000) AS checked_at
  FROM shadow_definitions d, jsonb_array_elements(d.differences) AS diff
 WHERE d.realm_url = '<realmURL>' AND d.module_url = '<module URL without its extension>'
 ORDER BY d.name, path;
```

A `path` is in the definition, with each field's own definition under the field's name: `fields.author.searchable`, or in the adoption chain cached beside it: `types[1]`. It is empty when the whole definition is on one side only.

| Code                                                                                                | What differs                                                                              |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `kind`, `code-ref`, `display-name`, `operations`                                                    | That part of the definition                                                               |
| `missing-field`, `extra-field`                                                                      | A field only the tab's definition has, or only Node's                                     |
| `field-kind`, `field-type`, `is-primitive`, `is-computed`, `serializer-name`, `searchable`, `query` | That part of a field: `contains` or `linksTo`, the card or field type it holds, and so on |
| `missing-in-node`, `missing-in-browser`                                                             | The module's other entry has no such export                                               |
| `node-error`, `browser-error`                                                                       | The other side built the definition, and this one answered with an error                  |
| `module-past-limit`                                                                                 | A `rejected` definition's reason: its module is too large or nested too deeply for Node   |
| `types`                                                                                             | An entry of the adoption chain, the type and each type it descends from, in order         |

A `types` difference matters for permissions. Operation-permission policies decide which rules apply from a type's chain, and these decisions read it from the definition cache: a create (`card-operations/gate.ts`), a search (`policy-query.ts`), reading a card's stored source or a file, the paths a grant opens (`granted-paths.ts`), `explain.ts`, and whether a write makes a policy or automation card (`#adoptedTypes` in `realm.ts`). With Node's chain, a rule could grant or refuse any of those where the tab's chain wouldn't. A stored card is different: the gate takes its chain from `types` on its index row (`cardAdoptionChain` in `gate.ts`), which row parity compares (the `shadow_index` table), not definition parity. A type missing from the middle shifts every entry after it, so its path and all the later ones are listed; in another order, the swapped entries are. A rejected definition's chain is compared as well, so a rejected verdict can list `types` among its differences, though not among its reasons. The definition hash covers each part compared and the code it is recorded with, so a release that compares a new part, or renames a code, gives every definition a new hash. No verdict is then current, and each definition is untrusted (`builder-changed`, or `new-builder` for one edited since its check) until the shadow checks it again, which it does when a shadow job next reaches its module, after an index pass over it.

Before a mismatch is recorded, both entries are built again, the Node one both before and after the tab's. If the definition reaches another realm (the base realm aside), a mismatch or a match counts only once a tab has built it after dropping the modules it holds, since an edit in another realm drops neither side's entry and two old entries can agree. If the two Node builds differ, an edit landed in between and the module is counted unchecked. So a `mismatch` doesn't come from entries of different ages, though an edit in another realm after the check can outdate it. A `node-error` already on record is recorded again without another tab build. To see the two values, read both entries: `indexing-diagnostics`, Mode T, "One module's entries side by side", with `definitions` added to its columns; it also says how to read a Node entry's error.

The most frequent differences across realms:

```sql
SELECT diff->>'code' AS code, regexp_replace(diff->>'path', '^fields\.[^.\[]+', 'fields.*') AS path,
       count(*) AS differences, count(DISTINCT d.realm_url) AS realms
  FROM shadow_definitions d, jsonb_array_elements(d.differences) AS diff
 WHERE d.verdict = 'mismatch'
 GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 20;
```

#### Expected definition mismatches

Some mismatches need no fix. Recognize them, and leave them out of the count of mismatches that need work:

- **`browser-error`:** the browser can't load the module, and Node, which never runs it, builds the definition from its source. The cards are already broken in the browser: a helper used in a template without an import (`eq`, `or`, `gt`, `concat`, `format-date` and others), a class used before it is defined, a name that doesn't exist, old compiled code that no longer runs, or an error in a module it imports. The tab entry's `error_doc` (`indexing-diagnostics`, Mode T) has the browser's error. Those cards stay in the browser, with the error they already have.
- **`node-error`, for a module with merge-conflict markers left in it:** the browser's compiler drops a `<<<<<<<`, `=======` or `>>>>>>>` line outside a template and builds what remains, so both sides of an unfinished merge are in the definition, one after the other. Node's parser refuses the file. That is deliberate: dropping the markers would hide the unfinished merge. The cards stay in the browser until someone finishes the merge in the source. The Node entry's error is `<module> does not parse: Unexpected token (<line>:<column>)`, and a definition that extends or holds a type from such a module has the same error, naming that module. Any other syntax Node can't parse gives the same message, so look for a marker at that line before you leave one out.

The mismatches that need work, without `browser-error`. Its `node-error` count still includes modules with conflict markers, since only their source tells them apart; `indexing-diagnostics`, Mode T, has the query that lists each Node error ("Node entries that hold an error the tab entry doesn't"):

```sql
SELECT reason, count(*) AS definitions, count(DISTINCT realm_url) AS realms
  FROM shadow_definitions, jsonb_array_elements_text(reasons) AS reason
 WHERE verdict = 'mismatch' AND NOT reasons ? 'browser-error'
 GROUP BY 1 ORDER BY 2 DESC;
```

A field declared with a `field` or field call that doesn't come straight from `@cardstack/base/card-api`, such as one a realm module re-exports, isn't a mismatch: the definition is rejected with `platform-name-not-imported`, and its differences show the field as `missing-field`. So is a module stored as compiled output, whose fields are `static { dt7948.g(this.prototype, "name", [field], …) }` blocks: it is rejected with `compiled-decorator`. An export a factory function builds, as `export const Status = statusField(…)` where `statusField` declares a class or calls `enumField`, is rejected with `class-factory`; its only difference is `code-ref`, since the tab has no export name for it. A definition with a field such as `linksTo(() => Gone)`, whose module doesn't export `Gone`, is rejected with `missing-export`. The tab fails on that definition, so its difference is `browser-error`, and the module's other definitions are compared as usual.

A boxel-icons module that doesn't exist is the 404 icon on both sides, as the host's loader serves `error-404` in its place, so it is neither a `node-error` nor a mismatch.

### Why was a definition rejected?

```sql
SELECT d.name, reason->>'code' AS code, reason->>'field' AS field,
       reason->'at' AS reached_through, reason->>'module' AS module, reason->'span' AS span
  FROM shadow_definitions d, jsonb_array_elements(d.translation->'reasons') AS reason
 WHERE d.realm_url = '<realmURL>' AND d.module_url = '<module URL without its extension>'
   AND d.verdict = 'rejected'
 ORDER BY d.name;
```

`field` is the definition's field that leads to the reason, and `module` and `span` (character offsets) are where in the source it sits. `indexing-diagnostics`, Mode T, says where each code is explained. The backlog, by reason:

```sql
SELECT reason AS code, count(*) AS definitions, count(DISTINCT realm_url) AS realms
  FROM shadow_definitions, jsonb_array_elements_text(reasons) AS reason
 WHERE verdict = 'rejected'
 GROUP BY 1 ORDER BY 2 DESC;
```

### Why has a definition no verdict?

Work through, in order: `SHADOW_DEFINITIONS=true` on the shadow-index worker; whether a shadow job has had the module among its URLs, or a module of another realm that reaches it, since the flag was turned on; whether both sides failed to build it, which leaves nothing to compare and keeps any verdicts it had, so a syntax error saved and then fixed loses none (the `modules` rows hold the errors); and whether the check couldn't finish. The last is counted in `definitionsUnchecked` on the job's log line. It means a tab build didn't finish, a tab couldn't rebuild a module whose cached entry was good, or an edit landed during the check. The next job that reaches the module tries again. When something threw, the `node-definitions` log channel says what (`could not check the definitions of <module>`).

## Where does a type's icon come from?

Search results and the type lists (`_types`, `_federated-types`) show the icon stored for the type's definition in `definition_icons`, when one is stored that the read may show, and otherwise the type's `icon_html` from `boxel_index` (ADR 079). A stored icon is shown only when its `realm_url` is the realm being read or a realm everyone may read (never an archived one), so a type from a private realm shows its rows' icon in other realms.

For one type in one realm, with the icon each place holds and which one is served:

```sql
SELECT t.type_key, d.realm_url AS definition_realm, d.source_hash,
       to_timestamp(d.rendered_at / 1000) AS rendered_at,
       CASE WHEN d.realm_url = '<realmURL>' OR EXISTS (
              SELECT 1 FROM realm_user_permissions p
               WHERE p.realm_url = d.realm_url AND p.username = '*' AND p.read
                 AND p.realm_url NOT IN (SELECT url FROM realm_metadata WHERE archived_at IS NOT NULL))
            THEN 'definition_icons' ELSE 'icon_html' END AS served_from,
       d.icon_html AS stored_icon,
       (SELECT max(i.icon_html) FROM boxel_index i
         WHERE i.realm_url = '<realmURL>' AND i.types->>0 = t.type_key
           AND i.is_deleted IS NOT TRUE) AS row_icon
  FROM (VALUES ('<module URL without its extension>/<name>')) AS t(type_key)
  LEFT JOIN definition_icons d USING (type_key);
```

The type key is spelled as `boxel_index.types` spells it, so a catalog or base type starts with its prefix (`@cardstack/catalog/`). No `rendered_at` means no icon is stored, which is so for every type until something writes the table. A cache clear, a deploy and a full reindex keep the rows. Deleting the module or its realm deletes them.

If a browser shows an old icon after a new one was stored, compare validators: the `card+html` ETag ends in `:icon-<version>` when it shows a stored icon, and the version is a hash of the markup.

## The codemod's dry run

The BXL codemod rewrites a realm's JavaScript `computeVia` bodies as BXL formulas and comments what it can't convert. The `codemod-dry-run` job runs it over one realm without writing to the realm, and stores the outcome in `realm_codemods`. Nothing starts one but an operator, and nobody else sees the report until an operator releases it.

### Start a dry run

```bash
boxel realm-server codemod dry-run --realm-server <url> --realm <realmURL>
boxel realm-server codemod dry-run --realm-server <url> --all
```

The command signs an operator token for `codemod` with the realm secret seed (`BOXEL_REALM_SECRET_SEED`, or its prompt) and calls `POST /_codemod/dry-runs`. It answers once the runs are queued. Starting one again replaces the realm's report.

Jobs run at the system priority in two concurrency groups, `codemod-dry-run:0` and `codemod-dry-run:1`, so at most two run at once. A realm's URL decides its group. A job runs the first realm of `args.realmURLs` and queues one job for the rest, so a run of every realm shows as at most two pending jobs with shrinking lists. A realm started by name goes to the front of its group's pending list; the rest of a run, and a run of every realm, go to the back.

```sql
SELECT id, concurrency_group, status, created_at, finished_at, args->'realmURLs'->>0 AS realm,
       jsonb_array_length(args->'realmURLs') - 1 AS realms_after, result
  FROM jobs WHERE job_type = 'codemod-dry-run' ORDER BY id DESC LIMIT 20;
```

A `rejected` job is a realm whose files couldn't be read, or whose run failed or was cancelled; `result` holds the error. The realm keeps the row of its last run, and the rest of the list goes on.

### The `realm_codemods` table

One row per realm that has had a dry run. Deleting the realm deletes it.

| Column               | Meaning                                                                                                                                                                                                                                                           |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `state`              | See below                                                                                                                                                                                                                                                         |
| `skip_reason`        | Why a `skipped` realm was skipped                                                                                                                                                                                                                                 |
| `report`             | The codemod's report: outcomes, reason codes, counts, module URLs and hashes, never source or card values. `files` has the `contentHash` of each file read and whether it would be `changed`. Null when skipped                                                   |
| `translator_version` | The version of the codemod that ran: the worker's `indexer_version`, which covers the translator, then a hash of `runtime-common/codemod`. A row with another value than the newest rows have came from other code                                                |
| `job_id`             | The job that ran it                                                                                                                                                                                                                                               |
| `dry_run_at`         | When it began to read the realm, epoch ms. An older reading never replaces a newer one                                                                                                                                                                            |
| `applied`            | One entry per commit the codemod made to the realm (see "Applying the codemod"). A dry run adds no entry, but can set or clear `putBack` and `lastWrite` on an entry's files (see "Undo one realm")                                                               |
| `reverted`           | Paths of the files whose owner put back what the codemod had converted. They are read but never changed again, unless a batch is started with `--include-reverted` or what it wrote is restored                                                                   |
| `applying`           | A commit that is being made; null otherwise. One left by a job that died is settled by the next advance, which records what landed                                                                                                                                |
| `report_released_at` | When an operator first let the realm's administrators see its report, epoch ms. Null until then. A dry run never changes it                                                                                                                                       |
| `notice_released_at` | When an operator told them the realm will be converted, epoch ms, which the notice period counts from. Null while there has been nothing to convert, even if the report is out. A dry run that finds nothing to convert clears it, unless the realm was converted |
| `notice_dismissals`  | The Matrix id of each person who dismissed a notice, with the version of the last one they dismissed                                                                                                                                                              |

### What state is a realm in?

```sql
SELECT state, skip_reason, translator_version, to_timestamp(dry_run_at / 1000) AS dry_run_at,
       report->'summary' AS summary
  FROM realm_codemods WHERE realm_url = '<realmURL>';
```

| State              | Meaning                                                                                                                                                                                         |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reported`         | The codemod has something to convert or comment, or found something it can only report                                                                                                          |
| `converted`        | The codemod was applied, and nothing is left                                                                                                                                                    |
| `partly-converted` | The codemod was applied, and what is left it can't convert                                                                                                                                      |
| `nothing-to-do`    | No definition needs the codemod                                                                                                                                                                 |
| `skipped`          | The realm wasn't read: `repo-backed` (a bootstrap realm, whose files are converted in their repo), `archived`, or `no-local-owner` (no account on this homeserver owns it, so none can read it) |

No row means no dry run has finished for the realm. A row describes the realm's files as they were at `dry_run_at`. Published copies have rows of their own.

**A `converted` field or state doesn't prove that values stay the same.** It says the translator found nothing it can't express. A formula can still give another value than the JavaScript did, mostly for an input the card leaves unset. The report lists the converted fields where no guard prevents that, with the `kind` of difference: `date`, `number`, `comparison` and `sort` for a wrong value that looks right, such as 0 (1970) for `new Date(this.due).getTime()`, `text` for "null" in place of "undefined", and `list`, `compound` and `boolean` for a field that is `null` in place of an empty list, a new instance of its type or `false`.

```sql
SELECT d->>'module' AS module, d->>'definition' AS definition, f->>'field' AS field,
       e->>'kind' AS kind, e->>'module' AS because_of
  FROM realm_codemods c,
       jsonb_array_elements(c.report->'definitions') AS d,
       jsonb_array_elements(d->'fields') AS f,
       jsonb_array_elements(f->'differsWhenEmpty') AS e
 WHERE c.realm_url = '<realmURL>';
```

Only a report from before the codemod is applied lists these fields: once they are formulas, a dry run has nothing to convert and doesn't check them. A report whose fields have no `differsWhenEmpty` was stored before the codemod checked, so no rows from it says nothing. Run the dry run again for that realm. "Where a translation can still differ" in the `bxl-engine` skill's `references/translator-reasons.md` has the other cases.

### Release a realm's notice

Releasing a notice shows the realm's report to the people who administer it, which is everyone whose own permission row grants `write`, and tells them there is one. It records when in `report_released_at`. If the codemod would change the realm's files, it also records it in `notice_released_at`, which the notice period before the conversion counts from. **It can't be taken back**, so read the report first, and run the dry run again if the realm or the codemod has changed since.

```bash
boxel realm-server codemod release-notices --realm-server <url> --realm <realmURL>
boxel realm-server codemod release-notices --realm-server <url> --all
```

The command uses the same operator token as a dry run and calls `POST /_codemod/notice-releases`. It answers with how many realms it released a notice of and how many had theirs already. Those keep their times.

A realm is released only while its administrators would see a notice, so `--all` leaves out one that is archived, one whose report has nothing to tell them, and one whose report has no `stopsWorking`, which was stored before the codemod looked for that. Published copies and bootstrap realms are never released. Naming a realm that is left out answers 409.

**Release again after later dry runs.** A realm whose report went out when there was nothing to convert has no `notice_released_at`, and its notice period doesn't start when a later dry run finds something. The same goes for a realm whose people converted the code themselves, once a dry run has found nothing left: that run ends its notice period, so code written later gets a period of its own. Until the next release, its administrators see `report-waiting` at most. This finds those realms:

```sql
SELECT realm_url FROM realm_codemods
 WHERE report_released_at IS NOT NULL AND notice_released_at IS NULL
   AND (report->'files' @> '[{"changed": true}]' OR report->'convertFirst' <> '[]');
```

A later dry run replaces the report that people see. It leaves `report_released_at` and the dismissals as they are, and `notice_released_at` too while there is something to convert. One that skips the realm changes none of them.

### Which notices are out?

```sql
SELECT c.realm_url, c.state, to_timestamp(c.report_released_at / 1000) AS report_released_at,
       to_timestamp(c.notice_released_at / 1000) AS notice_period_from, c.notice_dismissals
  FROM realm_codemods c WHERE c.report_released_at IS NOT NULL
 ORDER BY c.report_released_at DESC;
```

A released realm's administrators each see one notice, with one of these reasons:

| Reason                     | When                                                                                                                                                                                                |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `about-to-be-converted`    | Nothing has been applied, `notice_released_at` is set, and the codemod would change files, or will once a function in another realm has a BXL version. A realm that would only gain comments counts |
| `report-waiting`           | Nothing has been applied, the realm isn't told of a conversion, and a person has something to fix or cards will stop being indexed                                                                  |
| `converted-with-work-left` | The codemod was applied, and a person has something to fix or cards will stop being indexed                                                                                                         |

There is no notice when none of these holds, when the realm is archived, or for a person whose entry in `notice_dismissals` is the notice's current `version`. The version changes with the reason, the notice period, and anything the notice counts, so a person who dismissed a notice gets another when a dry run finds something else to tell them, and none when it finds the same. `GET /_codemod-notices` lists the caller's notices, and `GET /_codemod-report?realm=<realmURL>` answers the report, without the names of modules in realms the caller can't read. Its `reverted` lists the files somebody put back after a conversion, `convertsAfter` is the end of the notice period, and `conversion` describes what the codemod has in place. Its `files` and `fields` cover every conversion, less the files somebody put back, and only `at` and `revision` are the newest conversion's. `revertTo` is the revision before the first conversion that still stands, meaning one with a file nobody put back since. The realm config's Computed fields section shows the report. Someone who doesn't administer the realm gets the same 403 whether or not it has a report. An administrator gets a 404 until the notice is released, and when the last dry run skipped the realm.

### Which cards will stop being indexed?

```sql
SELECT d->>'module' AS module, d->>'definition' AS definition, d->'because' AS because
  FROM realm_codemods c, jsonb_array_elements(c.report->'stopsWorking') AS d
 WHERE c.realm_url = '<realmURL>';
```

These are the definitions the Node indexer will reject after the conversion, and those that need one it rejects: by extending it, by containing a value of it, or by reading one through a link, in a formula or a searchable route. For a link, only the cards that have one stop. A link that is only stored stops nothing, unless its type extends a class the codemod can't follow. `because` lists the modules to change. A field left as `module-not-writable` isn't a cause, because Node translates it when it builds the definition. A report with no `stopsWorking` was stored before the codemod looked for it, or by a run that couldn't read the base realm.

### Why wasn't a definition converted?

```sql
SELECT d->>'module' AS module, d->>'definition' AS definition, d->>'outcome' AS outcome,
       f->>'field' AS field, r->>'code' AS code, r->>'module' AS because_of
  FROM realm_codemods c,
       jsonb_array_elements(c.report->'definitions') AS d,
       LATERAL (SELECT NULL::jsonb AS f, d->'reasons' AS reasons
                UNION ALL
                SELECT f, f->'reasons' FROM jsonb_array_elements(d->'fields') AS f) AS part,
       jsonb_array_elements(part.reasons) AS r
 WHERE c.realm_url = '<realmURL>' AND d->>'definition' = '<name>';
```

A reason with no `field` is about the definition itself. `because_of` is the module the cause is in, when that isn't the definition's own. A definition that isn't in the report needs nothing, or is in a file the codemod couldn't read: look for the file in `report->'skipped'`. `module-not-writable` means the field calls a function in another realm that needs a BXL version first; `report->'convertFirst'` lists those functions by realm. The other codes are explained in `packages/runtime-common/codemod/reason-messages.ts` and `realm-report.ts`.

The most frequent reasons across realms:

```sql
SELECT reason.key AS code, sum(reason.value::int) AS definitions, count(*) AS realms
  FROM realm_codemods, jsonb_each_text(report->'summary'->'reasons') AS reason
 GROUP BY 1 ORDER BY 2 DESC;
```

## Applying the codemod

A batch converts realms, one after another unless told otherwise. Each realm's files are written as one commit, which realm-historian records as one revision, so its owner can undo it. Nothing starts a batch but an operator, and one is open at a time.

### Start a batch

```bash
boxel realm-server codemod apply --realm-server <url> --realm <realmURL> [<realmURL>...]
boxel realm-server codemod apply --realm-server <url> --next 10
```

`--next` takes that many of the realms that are ready: they have something to convert, their owners have had the report for the notice period, and nothing below refuses them. `--at-once <count>` has more than one realm under way, which speeds up a batch that mostly waits for indexing; conversions themselves never overlap. `--waive-notice` leaves out the notice period for the batch's realms, where there is no one to notify; the commit's entry then says `noticeWaived`, unless the owner had had the notice anyway. It doesn't cover another realm that one of them needs a helper in: unless that realm is in the batch or has the same owner, its owner must have had notice, and until then the field waits. `--include-reverted`, with `--realm`, converts again the files their owners put back.

Fields whose value changes when an input is unset are converted like any other, since that difference is accepted (ADR 069). The realm's result names them in `valuesChange`, and so does its report before the batch.

The notice period counts from `notice_released_at` (see "Release a realm's notice"), and is 14 days, or `CODEMOD_NOTICE_PERIOD_DAYS` on the realm server when the batch is started.

A stored dry run says which realms to convert, and never what to write. The `codemod-apply` job runs the codemod again over the files as they are, so an edit made since the dry run is kept. If a file it changes, or one those rely on, such as a module with a constant a formula now holds, changes between that reading and the commit, nothing is written and the realm is read again. On the third try, a file that keeps changing is left out (`leftOut` in the realm's result), with every file that relies on it and every field that needs a helper in it. The realm server checks the files of the realm it writes to as it makes the commit. Those in other realms are checked just before, so an edit there in that moment can be missed. A field that needs a helper in another realm gets it committed there first, when that realm may be written to and has nothing of its own left to convert; its entry there has `forRealm`.

### Follow, pause and resume a batch

```sql
SELECT id, paused_reason, finished_at, jsonb_array_length(waiting) AS waiting,
       in_flight, results
  FROM codemod_batches ORDER BY id DESC LIMIT 1;
```

```bash
boxel realm-server codemod pause --realm-server <url>
boxel realm-server codemod resume --realm-server <url>
boxel realm-server codemod cancel --realm-server <url>
```

A realm that is being converted when a batch is paused or canceled is finished: a commit is never cut short. A paused batch keeps its waiting realms, and a canceled one drops them and can't be paused or resumed. Pausing a batch that paused itself keeps its reason.

`codemod-apply` converts a realm and `codemod-batch-advance` starts the next, both on the ordinary workers. An advance runs when a conversion ends and every minute. A realm stays in `in_flight` until the index passes its commit queued, the jobs those left work to, and their renders have ended and its revision is recorded. No realm is started while an index pass has waited more than 120 seconds for a worker (`CODEMOD_MAX_INDEX_QUEUE_WAIT_SEC` on the worker).

| `paused_reason`    | What happened, and what to do                                                                                                                                                                                                                                                                                                                         |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `operator`         | Someone paused it                                                                                                                                                                                                                                                                                                                                     |
| `canceled`         | Someone canceled it. It finishes once the realms under way have                                                                                                                                                                                                                                                                                       |
| `failed`           | A conversion failed: `message` in the realm's result. When its commit landed all the same, `applied` has it                                                                                                                                                                                                                                           |
| `index-failed`     | An index pass of a commit, or a job it left work to, was rejected. Read `jobs.result`, and `indexing-diagnostics`                                                                                                                                                                                                                                     |
| `new-error-rows`   | The URLs in `newErrors` indexed and rendered before the commit and don't now (`boxel_index.error_doc`, `prerendered_html.error_doc`). A module that doesn't load shows here through its cards, so one without cards doesn't show. The owner may have caused it with an edit at the same time: compare the module with the commit's entry in `applied` |
| `revision-missing` | A commit didn't show in the realm's history within ten minutes. Check that realm-historian is recording before you resume: until it is, the owner can't undo. The revision goes on the entry once it is recorded, for up to a week                                                                                                                    |

The realms after it wait until you resume or cancel. Fix or undo the realm first, then resume. When no realm is left, the batch finishes and keeps its `paused_reason`, so read the last batch's reason even when it has a `finished_at`.

The realm's `outcome` in `results`:

| Outcome              | Meaning                                                                                                |
| -------------------- | ------------------------------------------------------------------------------------------------------ |
| `converted`          | A commit was made, to this realm or one it needs a helper in. `leftOut` names files that kept changing |
| `nothing-to-convert` | Nothing was written                                                                                    |
| `refused`            | Left alone, for the `refusal` below. The batch goes on                                                 |
| `conflicts`          | Files kept changing while the realm was converted, a helper realm's included. Convert it another time  |
| `failed`             | See above                                                                                              |

Refusals: `repo-backed` and `archived` (as for a dry run), `no-local-owner`, `published` (a published copy has no history), `no-dry-run`, `in-notice-period`, `no-history` (the realm's revisions aren't recorded, so its owner couldn't undo the commit) and `no-such-realm`.

### Undo one realm

Each entry of `applied` has the commit's `revision` and `previousRevision`, the `files` it changed with their hashes before and after, and the `fields` it converted, each with what can differ when an input is unset (`differsWhenEmpty`). A file has `putBack` while what it holds comes from before that commit, because somebody put it back, so the commit doesn't stand for that file. Restoring what the commit wrote clears it. `lastWrite` on a file is what `putBack` is worked out from: the last write, between that commit and the codemod's next to the file, that left what one of the commits changed it from or to, with its `seq` in `realm_change_events`.

```sql
SELECT e->>'id' AS id, to_timestamp((e->>'at')::bigint / 1000) AS at, e->>'revision' AS revision,
       e->>'previousRevision' AS previous_revision, e->>'forRealm' AS for_realm,
       jsonb_array_length(e->'files') AS files, jsonb_array_length(e->'fields') AS fields
  FROM realm_codemods, jsonb_array_elements(applied) AS e
 WHERE realm_url = '<realmURL>' ORDER BY at DESC;
```

`boxel realm revert` restores a realm to a revision, so give it `previous_revision`:

```bash
boxel realm revert <previous_revision> --realm <realmURL> --dry-run --diff
boxel realm revert <previous_revision> --realm <realmURL>
```

It restores every file to that revision, so it also undoes what was written since. When the preview lists files the commit didn't change, revert the commit's files one at a time by adding each path after the revision. It needs write access to the realm, so the owner runs it, or someone they gave access to.

A file its owner puts back is listed in `reverted`, within a minute or by the next dry run or conversion, and stays there whatever is written to it afterwards, unless that is exactly what the codemod's last commit to it wrote. Only the exact content from before a commit counts: a file whose owner put the JavaScript back by hand, with other changes in the same save, is converted again. A commit with `for_realm` added helpers for that realm's fields. Undo the realm that uses them first, or its fields import what is gone.

## Is the realm server's definition pool saturated?

When the realm server builds a Node definition, it parses each module into its IR, and resolves the module's definitions, on a pool of worker threads rather than its main thread (ADR 074), so one large module can't stall every request. A resolve parses too: formulas, and the JavaScript the translator reads. The pool is apart from the module compile pool, two threads by default (`NODE_DEFINITION_POOL_DEFAULT_THREADS` in `packages/realm-server/lib/node-definition-pool.ts`), each with a 2048 MB heap, a 120 s limit per job counted from when its thread has loaded its code (a thread that hasn't loaded within 60 s is stopped), and an exit after 120 s idle. Workers, the shadow job's among them, parse and resolve in-process and never use it. **Until the realm server reads Node definitions, nothing uses the pool**: its threads never start and its fields read 0.

The realm server's `realm:health` line, every 5 s on `service="realm-server"`, reports the pool:

| Field                      | Meaning                                                                                                                                                                |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `definitionThreads=b/t`    | Threads busy / started at the sample. `t` is at most the pool size                                                                                                     |
| `definitionQueued`         | Jobs (a parse or a resolve) waiting for a thread at the sample                                                                                                         |
| `definitionQueuedMax`      | The most that waited at once since the last line                                                                                                                       |
| `definitionWaitMsMax`      | The longest any job that got a thread since the last line had waited for it                                                                                            |
| `definitionThreadFailures` | Jobs failed since the last line because their thread died, ran out of heap or ran past the limit. One lost thread counts its resolve and every parse running beside it |

A resolve that needs a module parsed parses it on its own thread, beside the resolve waiting for it, so that parse never queues and never shows as a busy thread of its own. That holds even when another build's parse of the same module is already queued: the resolve parses it again rather than wait for a thread it may be holding.

**The pool is saturated** when lines in a row show every thread busy (`definitionThreads=2/2`), `definitionQueued` above 0 and `definitionWaitMsMax` climbing: builds arrive faster than the threads clear them, and each waits longer for a thread than the one before. A single line with a queue is a burst, such as the first requests after a deploy finding the cache empty. A resolve holds its thread while the main thread reads the modules it reaches from their realms, so before blaming the pool, read the same lines' `eventLoopLagMs` and `db*` fields: busy threads with high `dbWaiting` or lag are waiting on reads, and more threads wouldn't help. The pool's size is a constant; each added thread can take another 2 GB.

```bash
packages/observability/scripts/tail-logs.sh --env staging --service realm-server \
  --filter 'definitionThreads=' --since 1h --no-follow
```

The longest wait per replica over time, in Grafana Explore:

```logql
max by (instance) (max_over_time({service="realm-server", env="$env"}
  |= "definitionWaitMsMax=" | regexp `definitionWaitMsMax=(?P<waitMs>\d+)`
  | unwrap waitMs [5m]))
```

Each job a thread failed logs a warning on the `node-definitions` channel naming the module: `definition thread failed: parsing <url> took longer than 120 s, so its definition thread was stopped`, `… ran out of its definition thread's 2048 MB heap limit`, `the definition thread exited with code <n>`, or `the definition thread did not start within 60 s`. The job fails as a module that couldn't be read does, and the next job starts a new thread. A parse that fails is tried once more; when that fails too, the module's later reads fail at once with the same error for 10 minutes (`FAILED_PARSE_MS` in `packages/runtime-common/node-definitions/node-definitions.ts`), or until its content changes, so one such module costs at most two attempts in that time. Memory follows a module's syntax, not its size, which is why a module is limited by its syntax nodes, below. A thread that reaches its limit can, now and then, take the whole process down with V8's `FATAL ERROR: Reached heap limit` instead of failing only its job, so a realm server that restarted right after such a warning likely died of it. The limit holds even when the process starts with `--max-old-space-size`: the pool clears that flag before its first thread starts.

A module that nests syntax more than 1000 levels deep gets the parse error `the module nests more than 1000 levels deep`; a `computeVia` body that nests more than 200 levels is rejected as `too-large`, and a BXL literal whose brackets nest more than 200 deep as `bxl-syntax` (`packages/runtime-common/syntax-nesting.ts`). The limits keep a definition the same whether a thread or the main thread built it, since a thread has four times the main thread's stack; nothing in the base realm or the catalog comes within a tenth of them.

A module of more than 250,000 syntax nodes gets the parse error `the module has more than 250000 syntax nodes` (`MAX_MODULE_NODES`). Reading one takes about 800 bytes of heap a node, and a worker parses on its main thread, so a bundle past the limit would run it out of memory. Its IR still lists what it imports. The browser isn't limited: a card that only imports such a module is unaffected, and a definition that extends or has a field of a class in one, or whose `computeVia` calls a function or reads a constant from one, is `rejected`, with `class-factory` or the translator's reason. The other definitions in its file are still built. A definition declared in such a module is `rejected` as `module-past-limit`, as are those of a module that re-exports from it, and one in a module nested past the limit above.

## The `boxel:node-index` log channel

Each shadow job that succeeds emits one `shadow-job` JSON line, on the worker (`service="worker"`). A failed job emits none; find it in `jobs` with `status = 'rejected'`. With the Node indexer on, each definition verdict a job records also emits a `definition-verdict` line, and each row verdict that isn't a `match`, or is one with a failed formula, a `row-verdict` line. When it has checked its rows, the job emits a `definition-route` line for each of their types. No line holds a field value.

The `shadow-job` line:

| Field                                                               | Meaning                                                                                                                               |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `event`                                                             | `shadow-job`                                                                                                                          |
| `realmURL`, `jobId`                                                 | The realm and the job                                                                                                                 |
| `urls`, `recorded`                                                  | URLs given, verdicts recorded                                                                                                         |
| `rejected`, `reason`                                                | Verdicts recorded as `rejected`. `reason` is there only when the worker runs no Node indexer, and is then `node-producer-unavailable` |
| `matches`, `mismatches`, `superseded`, `timeouts`                   | The other row verdicts; absent, as the next two are, when the worker runs no Node indexer                                             |
| `failedChecks`                                                      | URLs that couldn't be checked, which have no row; a warning says why                                                                  |
| `overBudgetFormulas`, `rowsMs`                                      | Formulas that went over a limit, and the time spent visiting and comparing files                                                      |
| `spawningPasses`, `uncommittedPasses`                               | Passes waited on, and those the wait stopped on without seeing a commit                                                               |
| `coalescedPublishes`                                                | Publishes merged into the job while it was pending                                                                                    |
| `droppedUrls`                                                       | URLs dropped by the pending job's 100,000-URL cap; nonzero means the lane fell behind                                                 |
| `spawnGateMs`                                                       | Time waiting for the spawning passes to commit                                                                                        |
| `lagMs`                                                             | From the latest spawning pass's commit to the verdicts; absent when none committed                                                    |
| `definitionMatches`, `definitionMismatches`, `definitionRejections` | Definition verdicts the job recorded; absent, as the next two are, when definition builds are off                                     |
| `definitionsCurrent`                                                | Modules passed over without a tab build because their verdicts are current                                                            |
| `definitionsUnchecked`                                              | Modules whose definitions couldn't be compared, those neither side can build included                                                 |
| `parityMs`                                                          | Time spent comparing definitions, waiting on tab builds included                                                                      |
| `routesMs`                                                          | Time spent finding the routes of the types it checked; absent when the worker runs no Node indexer                                    |

The `row-verdict` line has `realmURL`, `url`, `jobId`, `verdict`, `reason`, `definition`, `differences` (the first 20, each as `<column> <path> [<code>]`), `differenceCount`, `failedFields` (the first 20, each with its limit in parentheses), `browserCostMs` and `nodeCostMs`.

The `definition-verdict` line has `realmURL`, `module` and `name`, `verdict`, `reasons`, `translation` (its status), `differences` (the first 20, each as `<code> <path>`), `differenceCount`, `jobId` and `indexerVersion`. `realmURL` is the realm that holds the module, which can differ from the job's. The first check since a trusted definition's sources changed also has `uncheckedMs`, how long Node's definition could be used unchecked, and `uncheckedChange`: `edit`, `deploy` when only the base realm's modules changed, or `both`, when the time can have started at either. Neither is there when the definition stopped being trusted before the check, as after an edit that changed its chain.

The `definition-route` line has `realmURL` (the realm that holds the cards), `jobId`, `definition`, `route` and `indexerVersion`. When `route` is `browser` it also has the `blocker`, which can be the definition itself, the `cause`, the rejection's `reasons`, and the `path` to the blocker, each step as `<kind> <field>`.

A definition lookup with the Node option emits a `definition-answer` line, on the process that serves the lookup, when the builder it answers a definition with, or why not Node, changes: `realmURL` (the realm that holds the module), `module`, `name`, `cacheScope`, `builder` (`node` or `tab`), `due` for Node's, `reason` for the tab's, and `indexerVersion`. "Which builder served this definition, and why not Node?" reads it.

The same lookups are counted in `definition-lookups` lines: about a minute after its first lookup, a process writes one for each `realmURL`, `builder`, and `due` or `reason`, with how many `lookups` got that answer. A lookup that found no definition isn't counted. A process that stops loses its last minute.

Each codemod dry run that stores its outcome emits one `codemod-dry-run` line: `realmURL`, `jobId`, `state`, `skipReason` when skipped, otherwise the report's counts (`definitionsConverted`, `definitionsPartlyConverted`, `definitionsCommented`, `definitionsNotConverted`, `fieldsConverted`, `fieldsLeft`, `reasons` by code, `filesToChange`, `filesUnread`), `translatorVersion` and `dryRunMs`.

Each realm a batch reaches emits one `codemod-apply` line: `realmURL`, `jobId`, `batchId`, `outcome`, `refusal` when refused, `filesLeftOut`, `translatorVersion` and `applyMs`. What its indexing led to is in the batch's `results`.

```bash
packages/observability/scripts/tail-logs.sh --env staging --service worker \
  --filter 'boxel:node-index' --since 1h --no-follow
```

In Grafana Explore, keep the line filter ahead of the JSON parse, and unwrap the firelens wrapper in deployed environments. A worker's line can also start with the worker's name in brackets, as in `[worker <id> priority -1]: {…}`. The `regexp` below cuts that off; a query without it silently drops those lines:

```logql
{service="worker", env="$env"} |= "boxel:node-index"
  | json log="log" | drop __error__, __error_details__
  | line_format "{{ if .log }}{{ .log }}{{ else }}{{ __line__ }}{{ end }}"
  | regexp "(?P<event_json>\\{.*)" | line_format "{{ .event_json }}" | json
  | channel="boxel:node-index" | event="shadow-job"
```

For rows that mismatch, end it with `event="row-verdict" | verdict="mismatch"`, and for definitions with `event="definition-verdict" | verdict="mismatch"`.

A job whose wait stopped on a pass also logs a warning naming the pass: `shadow_index for <realm>: spawning index job <id> stopped running without committing pass <passId>`. Since a pass publishes only after it commits, this should be rare; seeing it means the ledger row for a committed pass went missing, for example because the realm was being deleted.

## Hand-offs

- **`aws-access`**: prerequisite for any staging or production query.
- **`tail-logs`**: the Loki wrapper used above.
- **`indexing-diagnostics`**: the browser indexer's side of the dashboard (Mode S) and of a row, including `diagnostics.indexVisitClientMs`, which `browser_cost_ms` copies, and the `modules` entries a definition verdict compares (Mode T).
