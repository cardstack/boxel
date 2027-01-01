# @cardstack/observability

Self-host Grafana dashboards, alerts, and data sources as code, plus a local `docker-compose` stack (Grafana + Loki) for previewing changes before they hit staging.

## Project context

This package is the source of truth for the self-host Grafana stack.
Staging and production cut over from Amazon Managed Grafana (AMG) on
2026-05-06; the AMG-era Terraform workspace
`cardstack/infra:configs/boxel-dashboard/` is slated for decommission
in Phase 7 (CS-10942).

- [Linear: Replace dashboard with our own grafana](https://linear.app/cardstack/project/replace-dashboard-with-our-own-grafana-1b7e3de21dbf)
- Self-host Grafana Terraform: `cardstack/infra:configs/grafana/`
- Per-env data-source values: `cardstack/infra:configs/boxel-grafana-data-sources/`

## Architecture: two trees, two delivery mechanisms

There are **two source-of-truth trees** in this package, because Grafana 12 manages different resource kinds through different APIs:

| Tree                    | Tool                               | Resource kinds                            | Apply mechanism                                                |
| ----------------------- | ---------------------------------- | ----------------------------------------- | -------------------------------------------------------------- |
| `grafanactl/resources/` | `grafanactl resources push`        | Dashboards, folders                       | API push (CI on merge)                                         |
| `provisioning/`         | Grafana built-in file provisioning | Data sources, alert rules, contact points | Files mounted at `/etc/grafana/provisioning/`, read at startup |

**The repo owns its folders.** `grafanactl resources push` creates and updates but never deletes, so after the push `apply.sh` runs `prune-dashboards.sh`: every dashboard in a folder that `grafanactl/resources/folders/` defines (today **Boxel Status**) whose UID is not in `grafanactl/resources/dashboards/` is deleted. Removing a dashboard's file therefore removes it from Grafana on the next apply. A dashboard made by hand in one of these folders is deleted too, so make those in another folder. `apply.sh --dry-run` only lists the deletions, and the observability-diff PR comment shows them for staging.

**Why two trees?** `grafanactl` (Grafana Labs' official CLI replacing the archived Grizzly) only manages App Platform resources — `grafanactl resources list` shows dashboards, folders, playlists, snapshots, but **not data sources or alert rules**. Those still live behind the legacy HTTP API.

Locally, `provisioning/` files are mounted into the Grafana container by `docker-compose.yml` and read at startup with `${ENV_VAR}` substitution. **For staging and production, `apply-datasources.sh` reads the same YAML files, env-var-substitutes them (e.g. `${LOKI_URL}` from SSM `/<env>/loki/internal_url`), and upserts each entry through Grafana's `/api/datasources` HTTP API** — a small bridge that gives us file-as-source-of-truth without needing image bakes or EFS mounts on the hosted side.

## Layout

```
grafanactl/
  config.yaml          # context per env (local / staging / production)
                       # rendered to a tempfile per-call by scripts/render-config.sh
  resources/
    folders/           # grafanactl push: Grafana folder definitions
    dashboards/        # grafanactl push: dashboard JSON, organized by folder
provisioning/          # mounted into Grafana at /etc/grafana/provisioning/
  datasources/         # data sources (Loki, Postgres, CloudWatch, Prometheus,
                       # and realm-server-operator, which carries operator actions)
  alerting/            # alert rule groups for every env; a rule routes
                       # through Grafana's default notification policy, or
                       # to a contact point by `notification_settings.receiver`
                       # (the response size cap rules in keys-group.json
                       # and every rule in oauth-provider-group.json go to
                       # Techops). local-techops-contact-point.json is the
                       # local stand-in for that contact point, with no SMTP
                       # behind it; apply-alerting.sh skips it, as it skips
                       # any file here with no rule groups
  alerting-hosted/     # NOT mounted locally. <env>/contact-points/ and
                       # <env>/rules/ exist in that hosted env only;
                       # apply-alerting.sh pushes contact points first, with
                       # ${VAR} secrets from SSM. A rule here may route to
                       # one through `notification_settings.receiver`. A
                       # rule file in both staging/rules/ and
                       # production/rules/ is one rule copied for each env
                       # (only the env name differs); lint.sh checks the
                       # copies match. See "Hosted alert rules".
  local-only/          # local-dev overrides — bind-mounted file-by-file over
                       # `datasources/`. apply-datasources.sh ignores this dir.
collectors/
  actions-queue.ts     # samples the GitHub Actions REST API and prints one JSON
                       # line per observation on channel `boxel:actions-queue`;
                       # feeds the "GitHub Actions Queue" dashboard
alloy/
  config.alloy         # local log scraper config — discovers Docker containers
                       # and ships their stdout into Loki
loki/
  config.yaml          # local Loki config (single-node, filesystem, accepts
                       # historical Docker logs)
prometheus/
  prometheus.yml       # local Prometheus config — scrapes the dev synapse
                       # container's /metrics endpoint so the vendored Synapse
                       # dashboard works locally. Staging/prod use AMP via
                       # sigV4 and ignore this service.
scripts/
  apply.sh             # ./scripts/apply.sh --env <local|staging|production>
  apply-datasources.sh # internal — pushes provisioning/datasources/* via HTTP API
                       # (called by apply.sh; staging/production only)
  prune-dashboards.sh  # internal — deletes dashboards in the repo's folders that the
                       # repo no longer defines (called by apply.sh; --dry-run lists them)
  pull.sh              # ./scripts/pull.sh  --env <name> --path <dir>
  check.sh             # ./scripts/check.sh --env <name>  (connectivity smoke test)
  tail-logs.sh         # ./scripts/tail-logs.sh --env <name> --service <task family>
  dev-log-tee.sh       # internal — tees mise dev-task stdout into BOXEL_LOG_DIR
                       # so the local Alloy scraper can pick up native processes
  render-config.sh     # internal — renders grafanactl config.yaml per-invocation
  grafanactl-env.sh    # sourceable; exports GRAFANA_TOKEN from SSM for staging/prod
templates/
  env-vars.env.example
docker-compose.yml     # local Grafana 12.4.3 + Loki 3.4.4 + Alloy 1.10.0
                       #               + Prometheus 3.0.0 (scrapes synapse)
```

## Collectors

Some signals have no service to emit them, so a collector samples an external
API and prints the result as JSON log lines on stdout — the same shape every
other service logs in, so the existing Alloy (local) and FireLens (hosted)
pipelines carry it to Loki with no special handling.

### actions-queue

Samples GitHub Actions queue depth, per-job wait times and runner consumption.

```bash
GITHUB_TOKEN=$(gh auth token) node collectors/actions-queue.ts --once
GITHUB_TOKEN=$(gh auth token) node collectors/actions-queue.ts   # loops, default 60s
```

It emits five event types, all on channel `boxel:actions-queue`:

| `event_type`                             | one line per                   | carries                                                                                                                                         |
| ---------------------------------------- | ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `job`                                    | queued, pending or running job | branch, actor, workflow, runner labels, `queued_seconds`, `running_seconds`, `current_step`                                                     |
| `group`                                  | dimension × key                | `dimension` (branch / actor / workflow), `key`, `queued`, `running`, `pending`                                                                  |
| `snapshot`                               | sample                         | `queued_jobs`, `running_jobs`, `pending_jobs`, `github_hosted_running_jobs`, `github_hosted_queued_jobs`, `active_runs`, `rate_limit_remaining` |
| `spill`                                  | spill decision                 | the pool count, `diverted_jobs`, `pool_complete`, `spill_before`, `spill`, `changed`, `reason`, `mode`, `written`; see [CI spill](#ci-spill)    |
| `collector-error`, `collector-throttled` | failure or skipped sample      | why the series has a gap                                                                                                                        |

GitHub reports a job as `pending` while a concurrency group holds it, and as
`queued` while it waits for a runner. The two are counted apart, so a
self-imposed hold never reads as runner-pool saturation.

Grouped depth is emitted as its own lines rather than nested on the snapshot
because LogQL flattens nested JSON into one label per key, which for dynamic
keys like branch names produces a label per branch instead of a series that can
be grouped by branch.

Two constraints are load-bearing:

- **It must not run as a scheduled GitHub Actions workflow.** It would queue
  behind the backlog it measures and go blind during the incident it exists
  for. Hosted, it belongs on a schedule outside Actions.
- **A sample costs one request per active run whose jobs changed, plus three
  per repository.** The collector sends each job-list request with the ETag of
  the last answer, and GitHub does not count a `304 Not Modified` against the
  token's 5,000 requests an hour. About 45% of the job lists are unchanged
  between two samples, so a 60-second interval can keep up with about 120
  active runs for an hour (the busiest hour seen had up to 114). A 30-second
  interval doubles the cost. Sampling stops rather than reporting partial depth
  when the remaining budget gets to its reserve.

The dashboard reads `{service="actions-collector", env="$env"}`, so a hosted
deployment needs to log under that service name.

#### CI spill

GitHub's hosted runners cost nothing for this public repository, and the
RunsOn instances in our AWS account do not. So the host test jobs in
`ci-host.yaml` and the Realm Server and Matrix test jobs in `ci.yaml` use
GitHub's runners, and take RunsOn only while the repo variable `RUNS_ON_SPILL`
is `true`. The variable `RUNS_ON_SPEC` holds the RunsOn instance spec. CI
Host's pushes to `main` always take RunsOn; CI's follow the spill. Each
sample decides what the variable should hold (`collectors/spill.ts`):

- It counts the jobs on GitHub's free pool: those whose label names a standard
  hosted image, such as `ubuntu-latest` or `macos-15`. Paid larger runners and
  labels that no runner serves are not counted. A job queued longer than
  `SPILL_STALE_QUEUED_SECONDS` is taken to be stuck and is not counted either.
  The repositories in `SPILL_POOL_REPOS` share the pool and are counted too,
  but emit no lines, so the dashboard still describes `--repo` alone.
- Demand is the jobs running on the pool plus the RunsOn jobs that the spill
  moved off it: all of them except CI Host's pushes to `main`. Without them, spilling would
  make the pool look quiet, and turning the spill off would bring the same
  load back.
- It turns the spill on when demand reaches `SPILL_ON_RUNNING`, or a job has
  waited `SPILL_ON_QUEUED_SECONDS` for a runner.
- It turns the spill off after `SPILL_OFF_QUIET_SAMPLES` samples in a row with
  demand below `SPILL_OFF_RUNNING` and no job waiting
  `SPILL_OFF_QUEUED_SECONDS`.
- If a pool repository cannot be counted, the sample still decides, with
  `pool_complete: false`. A partial count can turn the spill on, but not off.

GitHub reads the variable when a run starts, so a change reaches only runs that
start after it. A run that started before the change keeps the old value for
every job, also the jobs it queues later.

The collector writes the variable as a GitHub App installed only on the
repository, with the "Variables: read and write" permission. The App's
settings come from the environment. Without them every sample runs as
`--dry-run`: the decision is logged with `mode: "dry-run"` and nothing is
written.

| Variable                     | Default                   |                                                                              |
| ---------------------------- | ------------------------- | ---------------------------------------------------------------------------- |
| `SPILL_APP_ID`               |                           | the App's ID                                                                 |
| `SPILL_APP_INSTALLATION_ID`  |                           | its installation on the repository                                           |
| `SPILL_APP_PRIVATE_KEY`      |                           | its private key (PEM)                                                        |
| `SPILL_VARIABLE`             | `RUNS_ON_SPILL`           | the repo variable to write, on `--repo`                                      |
| `SPILL_POOL_REPOS`           | `cardstack/boxel-catalog` | comma-separated repositories that share the pool                             |
| `SPILL_ON_RUNNING`           | `48`                      | queue wait rises at about 50 running jobs; below that the median wait is 2 s |
| `SPILL_ON_QUEUED_SECONDS`    | `60`                      |                                                                              |
| `SPILL_OFF_RUNNING`          | `35`                      | must not exceed `SPILL_ON_RUNNING`                                           |
| `SPILL_OFF_QUEUED_SECONDS`   | `15`                      | must not exceed `SPILL_ON_QUEUED_SECONDS`                                    |
| `SPILL_OFF_QUIET_SAMPLES`    | `5`                       | at least 1                                                                   |
| `SPILL_STALE_QUEUED_SECONDS` | `1800`                    | must exceed `SPILL_ON_QUEUED_SECONDS`                                        |

The collector owns the variable while it has the App settings: it reads the
variable on every sample, and changes it back when a sample's decision
differs. To pin the spill on or off by hand, deploy the collector without the
App settings first.

If the collector stops while the variable is `true`, pull requests stay on
RunsOn, which costs money but breaks nothing. If it stops while the variable
is `false`, pull requests queue for GitHub's runners.

Run the tests with `pnpm test`; `pnpm lint` runs them too.

#### Hosted

Runs as a small ECS service — `cardstack/infra:configs/boxel-actions-collector`
— rather than a scheduled task: the signal is standing state sampled every
couple of minutes, and a per-invocation Fargate task would spend longer
starting than working. FireLens applies `service=actions-collector`, which is
what the dashboard selects on.

Before the first apply, put a GitHub token at
`/<env>/boxel/ACTIONS_COLLECTOR_GITHUB_TOKEN` as a `SecureString`. It is
deliberately not managed by Terraform, like the other secrets on that path. The
collector accepts either that name or a plain `GITHUB_TOKEN`, which is the
convenient one locally.

The token's only job is the rate limit: these endpoints are readable without
authentication on a public repository, but unauthenticated callers get 60
requests an hour against the 5,000 an authenticated one gets, and a single
sample can cost sixty. So the token needs **no permissions** while `boxel` is
public — a fine-grained token scoped to _Public repositories (read-only)_, or
even a classic token with no scopes ticked, is enough. Were the repository ever
made private, it would need Actions: Read-only on it.

The staging alert "Actions Collector Silent in Loki"
(`provisioning/alerting-hosted/staging/rules/actions-collector-group.json`)
posts to the `alarms-staging-internal` Discord channel when Loki receives no
collector lines for ten minutes. "Silent" means a query that completed and found
no lines. Its summary says how to tell a stalled log router from a stopped
collector. A query that Loki fails to run does not fire it. That arrives in the
same channel as a `DatasourceError` alert for the rule, and the fault is Loki,
not the collector (see [Alert rules: no data and query
errors](#alert-rules-no-data-and-query-errors)).

Build and deploy with the **Manual Deploy [actions-collector]** workflow. It is
`workflow_dispatch` only — putting the deploy of a queue sampler on a CI
trigger would make it queue behind the backlog it reports on.

## Local workflow

```sh
# One-time: install grafanactl
# macOS:
brew install --formula grafanactl
# Linux: download the prebuilt tarball from
# https://github.com/grafana/grafanactl/releases/latest and drop the
# binary on your PATH, e.g.:
#   curl -sSL -o /tmp/grafanactl.tgz \
#     https://github.com/grafana/grafanactl/releases/latest/download/grafanactl_Linux_x86_64.tar.gz
#   tar -xzf /tmp/grafanactl.tgz -C /tmp grafanactl
#   sudo install -m 0755 /tmp/grafanactl /usr/local/bin/grafanactl
# (swap `Linux_x86_64` for `Linux_arm64` on aarch64.)

# Bring up local Grafana + Loki + Alloy (log scraper) + Prometheus
docker compose up -d
# Grafana:    http://localhost:3001    (admin / admin)
# Loki:       http://localhost:3100
# Alloy:      http://localhost:12345   (target / pipeline debug UI)
# Prometheus: http://localhost:9090    (Synapse scrape targets)
#
# The Prometheus container joins the `boxel` Docker network so it can
# reach `boxel-synapse:9001`. That network is created as a side-effect
# of `mise run start-synapse`. If you bring up the observability stack
# BEFORE starting synapse for the first time, run
# `docker network create boxel` first.

# Verify connectivity
./scripts/check.sh --env local

# Apply local dashboards (matches what grafanactl pushes to staging/production)
./scripts/apply.sh --env local
```

In Grafana, run a LogQL query like `{env="local"}` against the Loki data
source to see lines from any other container running on the host.

> **Note**: the local Alloy pipeline drops Docker log entries older than
> 24 hours before they reach Loki. Loki itself is configured to accept
> historical entries (`reject_old_samples: false` in `loki/config.yaml`),
> but Alloy's `stage.drop { older_than = "24h" }` filter prevents the
> initial backfill of long-lived containers (e.g. a `boxel-pg` that's
> been up for months) from flooding Loki on first attach. Edit
> `alloy/config.alloy` and restart the stack if you want a wider window.

### Native dev processes (realm-server, worker, prerender, prerender-manager)

The boxel dev loop runs the realm-server, worker manager, prerender
server, and prerender manager **natively on the host** via mise tasks,
not in Docker — so the Alloy Docker-socket discovery above can't see
them. To bridge the gap, each of those four mise tasks tees its
stdout+stderr into a per-service file under `${BOXEL_LOG_DIR:-/tmp/boxel-logs}`:

```text
/tmp/boxel-logs/realm-server.log
/tmp/boxel-logs/worker.log
/tmp/boxel-logs/prerender.log
/tmp/boxel-logs/prerender-manager.log
```

`docker-compose.yml` bind-mounts that directory into the Alloy
container at `/var/log/boxel-host/`, and `alloy/config.alloy` has a
`loki.source.file` block that follows each path with
`{service=<name>, env="local"}` labels. The result: a freshly-booted
local realm-server's stdout shows up in `{env="local",
service="realm-server"}` within seconds, no extra dev-side setup.

```sh
# After `docker compose up -d` and `mise run dev`, verify in Grafana:
#   Explore → Loki → {env="local", service="realm-server"}
# Or via curl:
curl -sS 'http://localhost:3100/loki/api/v1/label/service/values' | jq
```

The wrapper that performs the tee is `scripts/dev-log-tee.sh`. It uses
`tee -a` (append) so the file's inode stays stable across `mise run`
restarts — Alloy's tail watcher keeps reading from where it left off,
without the truncation-induced offset confusion that `tee` (no `-a`)
caused in earlier iterations. The trade-off: log files grow across
runs; `rm "$BOXEL_LOG_DIR"/*.log` between runs if you want a clean
slate (then `docker compose restart alloy` so Alloy reattaches to the
freshly-created files). Loki queries are time-bounded anyway, so a few
hundred KB of accumulated log rarely matters in practice.

Override the directory by exporting `BOXEL_LOG_DIR` — but if you do,
set it for **both** `mise run` and `docker compose up`, otherwise the
bind-mount and the writer will disagree.

> **Permission gotcha (Linux)**: bind mounts can cause Docker to create
> `/tmp/boxel-logs` with root ownership before the mise tasks run. The
> wrapper script falls through to a passthrough `cat` in that case
> (printing a one-line warning to stderr) so the dev process keeps
> running, but local Loki won't see those services until you fix the
> ownership: `sudo rm -rf /tmp/boxel-logs` (or pick a path you own via
> `BOXEL_LOG_DIR`). On macOS Docker Desktop this rarely bites.

## Loki label schema

The label set is **load-bearing**: dashboards written in LogQL select on
these labels, so the local scraper, staging FireLens, and production
FireLens must all emit the same shape. Pick the schema once, here. If
you change it, change it everywhere — `alloy/config.alloy` (local) and
`cardstack/infra:modules/aws/ecs/firelens/templates/extra.conf.tftpl`
(staging + production).

| Label       | Local source                                                                                                                                                                     | Staging / production source                                                                                                                                                    | When set                                 |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------- |
| `env`       | constant `local` — Alloy relabel rule (Docker source) and inline target attribute (file source)                                                                                  | constant `staging` / `production` (Fluent Bit static `Labels`)                                                                                                                 | always                                   |
| `service`   | Docker container name, leading `/` stripped (Docker source) — or `realm-server` / `worker` / `prerender` / `prerender-manager` / `realm-historian` (file source, mise dev tasks) | ECS task family — `realm-server`, `worker`, `prerender`, `prerender-manager`, `realm-historian`, `synapse`                                                                     | always                                   |
| `realm`     | opt-in via Docker label `boxel.realm=<name>`                                                                                                                                     | task env when the task pins a single realm (omitted on multi-realm workloads)                                                                                                  | when meaningful                          |
| `worker_id` | not set locally                                                                                                                                                                  | per-process worker id (`<instance-id>-pid-<pid>`), parsed from `[worker <id> priority N]:` log line prefixes by a Fluent Bit Lua filter. Matches `job_reservations.worker_id`. | worker tasks only, lines with the prefix |

The local Alloy scraper drops the observability stack's own Compose
services (`grafana`, `loki`, `alloy`) so `{env="local"}` queries don't
echo through a Grafana → Loki feedback loop.

To tag a custom local container so its lines pick up the `realm` label:

```sh
docker run --label boxel.realm=test_realm --name my-realm-worker ...
```

## Querying Loki

### Locally

Loki listens on `http://localhost:3100`. Either query in Grafana
(http://localhost:3001 → Explore → Loki), inspect metadata with curl,
or fetch log lines directly from the CLI:

```sh
# Metadata discovery
curl -sS 'http://localhost:3100/loki/api/v1/labels' | jq
curl -sS 'http://localhost:3100/loki/api/v1/label/service/values' | jq

# Fetch lines for one service over the last 15 minutes
END=$(date -u +%s)
START=$((END - 15 * 60))
curl -sS -G 'http://localhost:3100/loki/api/v1/query_range' \
  --data-urlencode 'query={service="my-realm-worker"}' \
  --data-urlencode "start=${START}000000000" \
  --data-urlencode "end=${END}000000000" \
  --data-urlencode 'limit=100' \
  --data-urlencode 'direction=backward' | jq
```

### Staging or production

The hosted Loki sits behind the Grafana ALB at the `/loki*` path, gated
by a bearer token written to SSM. Two pieces of `${ENV}` plumbing:

```sh
ENV=staging   # or production
TOKEN=$(aws ssm get-parameter --name /$ENV/loki/auth_token --with-decryption --query 'Parameter.Value' --output text)
BASE=$(aws ssm get-parameter --name /$ENV/loki/public_url --query 'Parameter.Value' --output text)
# BASE is e.g. https://dashboard-staging.stack.cards/loki
```

> **URL gotcha**: the ALB rule path (`/loki*`) and Loki's own API
> namespace (`/loki/api/v1/...`) happen to share the literal `/loki`
> segment. The right call shape is `$BASE/api/v1/labels`, which resolves
> to `https://.../loki/api/v1/labels` — Loki's native endpoint. Do not
> double the segment (`$BASE/loki/api/v1/labels` 404s).

```sh
curl -sS -H "Authorization: Bearer $TOKEN" "$BASE/api/v1/labels" | jq
curl -sS -H "Authorization: Bearer $TOKEN" "$BASE/api/v1/label/service/values" | jq
```

### Query cost on hosted Loki

The hosted Loki runs as one small task, and the alert rules share it with
everyone's dashboards and ad-hoc queries. When a burst of heavy queries fills
its queue, alert rule evaluations time out with the rest.

What a query costs is the bytes it must read. That is set by the streams its
selector matches and the time it covers, not by its line filter: Loki reads
every line of `{service=~"realm-server|worker"}` in the window before `|=`
discards most of them. Measured on staging:

| Query                                                           | Bytes read | Time        |
| --------------------------------------------------------------- | ---------- | ----------- |
| one alert rule over realm-server + worker, `[5m]` or `[10m]`    | 2–50 MB    | 10–230 ms   |
| the same selector over `[1d]` (an instant query)                | 0.3–2.4 GB | 2–17 s      |
| the prerender pricing rule, `{service="prerender"}` over `[6m]` | 0–350 MB   | up to 0.9 s |

The alert rules together read about 5 GB an hour. The prerender pricing rule
evaluates every 5 minutes rather than every minute because its stream is the
busiest: it adds about 0.7 GB an hour averaged over a week, and up to about 4 GB an
hour while prerender logs at its busiest. About 100 `[1d]` queries sent
every 30 s for 23 minutes read 159 GB, and Loki cancelled queries, alert rules
among them, until they stopped. By those figures, a 24-panel dashboard over a day reads
7–60 GB each time it loads or refreshes. So:

- Start with the shortest window that answers the question, and widen it only
  when you need to. `/api/v1/index/volume_range` gives bytes per stream at
  almost no cost, when you need to know how much is there.
- Do not run a `[1d]` or multi-day query in a loop. For a count over days,
  Logs Insights on the service's CloudWatch group does not load Loki.
- Do not leave a dashboard of Loki panels over hours refreshing in a tab that
  no one watches. Each refresh sends all of its queries again: the GitHub
  Actions Queue dashboard, 30 panels over 6 hours at a 1-minute refresh, kept
  Loki at 100% CPU for four hours when one tab stayed open. When you stop
  watching, close the tab or set its refresh to Off.
- Search a busy stream such as `service="prerender"` over minutes, not hours.
  A 6-hour line search of prerender read 13 GB in 40 s on staging, and slowed
  the alert rules' queries to 30 s while it ran.

### LogQL cookbook

These run identically against local, staging, and production — only the
URL/token plumbing differs. Replace `<env>` with `local`, `staging`, or
`production`.

A LogQL selector by itself doesn't carry a time window — that comes
from the client (Grafana Explore's range picker, `tail-logs.sh
--since`, or `start`/`end` on the `query_range` HTTP API). The `[1d]`,
`[5m]` etc. inside `count_over_time(... [N])` are the _aggregation_
window, not the query window.

```logql
# All lines from the realm-server in the selected time range
{env="<env>", service="realm-server"}

# Errors in any service in the selected time range
{env="<env>"} |~ "(?i)error|exception|fatal"

# Lines for one realm across all services
{env="<env>", realm="example_realm"}

# Per-worker tail (worker_id matches job_reservations.worker_id —
# look it up there, e.g. for the worker that ran a specific job).
{env="<env>", service="worker", worker_id="ip-10-0-1-23.ec2.internal-9f3c2a1b-pid-42"}

# Logs around a specific job id (LogQL line-filter, not regex)
{env="<env>", service="worker"} |= "job_id=42"

# Error rate sliced by service — the [1d] is the aggregation window,
# the query time range still comes from the client
sum by (service) (count_over_time({env="<env>"} |~ "ERROR" [1d]))

# Slowest indexer batches (matches a known log shape)
{env="<env>", service="realm-server"} |~ "indexer.*duration_ms=[0-9]{4,}"

# Drop noisy keep-alive lines, keep the rest
{env="<env>", service="prerender"} != "GET /health"
```

Quoting: LogQL is JSON-y. Single-quote the whole expression in shell
to avoid escaping `"` and `$` inside the query.

### `tail-logs.sh`

`scripts/tail-logs.sh` wraps the curl shape above with auth + URL +
LogQL selector building pre-baked. Local mode hits the localhost Loki
without auth; staging / production fetch the bearer token and public
URL from SSM.

```sh
# Local — no auth, expects docker compose up from this directory
./scripts/tail-logs.sh --env local --service realm-server

# Tail staging worker errors
./scripts/tail-logs.sh --env staging --service worker --regex '(?i)error|exception'

# Drill to one job id
./scripts/tail-logs.sh --env staging --service worker --filter 'job_id=42' --since 1h --no-follow

# Production requires --confirm
./scripts/tail-logs.sh --env production --service synapse --since 30m --no-follow --confirm
```

| Flag                       | Default    | Notes                                                                                               |
| -------------------------- | ---------- | --------------------------------------------------------------------------------------------------- |
| `--env`                    | (required) | `local`, `staging`, `production`                                                                    |
| `--service`                | (required) | `realm-server`, `worker`, `prerender`, `prerender-manager`, `synapse` (or any local container name) |
| `--realm`                  | unset      | Restrict to a single realm.                                                                         |
| `--worker-id`              | unset      | One worker process, `<instance-id>-pid-<pid>`; workers only.                                        |
| `--filter`                 | unset      | LogQL line-filter (`\|=`); literal substring.                                                       |
| `--regex`                  | unset      | LogQL line-regex (`\|~`). Mutually exclusive with `--filter`.                                       |
| `--since`                  | `15m`      | `30s`, `15m`, `1h`, `2d` — pattern `^\d+[smhd]$`.                                                   |
| `--limit`                  | `200`      | Max lines per batch.                                                                                |
| `--follow` / `--no-follow` | follow     | Default polls every 5 s until ctrl-C.                                                               |
| `--json`                   | text       | Raw Loki response per batch (pipe to jq).                                                           |
| `--confirm`                | n/a        | Required for `--env production`.                                                                    |

The same script powers the `tail-logs` Claude agent skill at
`.claude/skills/tail-logs/SKILL.md` — agents call the script with
`--no-follow` for diagnostics.

## Loki vs CloudWatch Logs Insights

Through the Phase 7 migration bake, every staging / production task
that ships to Loki **also** ships the same lines to CloudWatch — see
`cardstack/infra:modules/aws/ecs/firelens/templates/extra.conf.tftpl`,
the FireLens config emits two `[OUTPUT]` blocks per task. Pick which
backend to query based on what you're doing:

| Use case                                                              | Query target | Why                                                                                                              |
| --------------------------------------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------- |
| Reproducing a dashboard panel locally                                 | Loki         | Dashboards under `grafanactl/resources/dashboards/` use LogQL — same syntax, same labels, same answer.           |
| Tailing live activity from a laptop                                   | Loki         | `tail-logs.sh` (CS-10920) / `logcli` keep the same labels and a uniform shell.                                   |
| Cross-service queries (e.g. "all errors in staging in the last hour") | Loki         | One label plane (`env=staging`) covers everything. CloudWatch needs a Logs Insights query per log group.         |
| Long-window forensics (>30 days)                                      | CloudWatch   | CloudWatch retention is set per-log-group on the existing infra; Loki's S3 lifecycle expires chunks at 180 days. |
| Pre-2026-05-06 saved query / runbook (AMG-era)                        | CloudWatch   | The CloudWatch shape didn't change — paste the old Logs Insights query and it still works through Phase 7.       |
| AWS-side troubleshooting (ECS Agent, FireLens itself)                 | CloudWatch   | Loki only sees the application's stdout. ECS-internal events are CloudWatch only.                                |

The dual-ship goes away (CloudWatch-only drop) in a follow-up ticket
once Loki has been load-bearing for a full release cycle.

## Hosted vs local Loki

| Trait                | Local                                                | Staging / production                                                          |
| -------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------- |
| Storage              | filesystem, named volume `loki_data`                 | S3 bucket `boxel-loki-chunks-<env>`                                           |
| Persistence          | survives `docker compose restart`; lost on `down -v` | indefinite, governed by S3 lifecycle                                          |
| Retention            | none enforced (devs prune manually)                  | transition to IA at 30 d, expire at 180 d (S3 lifecycle)                      |
| `reject_old_samples` | `false` (so backfills work)                          | `true` (default, ~7d window)                                                  |
| Auth                 | none                                                 | bearer token at the Grafana ALB (`/loki*` path rule); SG-only on internal NLB |
| Reachable from       | localhost only                                       | Grafana ECS tasks + FireLens log_router sidecars; laptops via the public path |

## Alert rules: no data and query errors

Each rule sets two states for evaluations that produce no number to compare:

- `noDataState` is for a query that ran and returned no series. Set it to
  `Alerting` when no series is the condition the rule exists to catch (a log
  stream that has gone silent, a metric that stopped publishing), and to `OK`
  when no series means nothing happened.
- `execErrState` is for a query that failed: the data source timed out,
  cancelled it or was unreachable. Every rule here sets it to `Error`. Grafana
  then sends a separate alert named `DatasourceError`, with the rule's name in
  its `rulename` label. The rule's own alert stays quiet, because its title
  and summary state a fact about the service (it is silent, it has no healthy
  targets, a secret failed to open) that a failed query does not show.

A `DatasourceError` alert carries the rule's labels, including the routing
labels that `notification_settings.receiver` adds, so it goes where the rule's
own alert would: a rule with a receiver sends it to that contact point, and a
rule without one sends it through the default notification policy. The rule's
`for` period applies to it too: a rule with `for: 0s` sends one on the first
failed query, as it fired its own alert before. When one arrives, look at the data source (for Loki, the Loki task and its
`context canceled` / `context deadline exceeded` errors), not at the service
the rule watches.

A `DatasourceError` alert also carries the rule's annotations, and the
notification shows them. So a summary that states the condition must not read
as true when the query failed:

- With `noDataState: OK`, wrap the summary in
  `{{ if $values }}…{{ else }}…{{ end }}`. A failed query has no values, and
  for these rules no data never notifies, so the `else` text is what a
  `DatasourceError` shows: say the query failed and what to check, naming
  the rule's own data source (Loki or CloudWatch). Do the
  same for every other annotation the rule's contact point shows: the
  `Techops` email uses `title` as the subject of the rule's own alert, and
  shows `description` under its opening line for a `DatasourceError` too.
- With `noDataState: Alerting`, a rule that found no data has no values
  either, so the `else` text cannot tell the two apart: give both cases there,
  keyed on the alert name (`DatasourceError` or the rule's title). When the
  rule's usual firing case has a value, put that text in the `if` branch. When
  no data is the firing case, as for a log stream gone silent, there is no
  `if` branch to use: open the summary with both cases.

A resolved notification keeps the text from the last evaluation that had
values. When a rule moves to Normal through no data, Grafana copies the
alert's state and does not expand its annotations again, so the `else` text
does not appear on a rule's resolved notice.

### Reading a DatasourceError email

The `Techops` email tells a `DatasourceError` apart from a rule's own alert:

- Its subject starts with `[<env>] Monitoring problem, not the rule's alert:`
  (after `[RESOLVED]` on a recovery) and names the rule that could not run its
  query and the data source (Loki, CloudWatch or the Boxel database). When
  more than one rule in the email still fails, it gives their number instead
  of a name.
- Its body opens with `MONITORING PROBLEM, NOT THE RULE'S ALERT`, then
  `Grafana's error:` with the alert's `Error` annotation, the reason the query
  failed (for example `dial tcp <Loki's address>:3100: i/o timeout`). The
  template cuts everything from a `?` to the next `"` out of it, which removes
  a URL's query string: that holds the whole query and buries the reason. The
  rule's own `description` follows, and one "How urgent" paragraph ends the
  email.
- When the rule's query runs again, a `[RESOLVED]` email says
  `The rule "<rule>" runs its query again`. It comes with the next update of
  the email's group, about 5 minutes after the first email at the earliest.

Grafana groups notifications by each rule's own grouping
(`notification_settings.group_by`), so a data source outage sends one email
for each group of `Techops` rules that ran during it, several at once, plus
the notifications of every other contact point whose rules read that data
source. So judge by when the `[RESOLVED]` email comes, not by how many emails
arrive:

| What arrives                                                   | What it means                                                                                 | What to do                                                                                          |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `[RESOLVED]` comes with the next update, about 5 minutes later | The data source missed a query or two, such as Loki freezing for a minute under a heavy query | Nothing                                                                                             |
| No `[RESOLVED]` within 10 minutes                              | The data source is down, and every alert rule that reads it is blind until it recovers        | Look at the data source: for Loki, the `loki-<env>` ECS service and its log group `/ecs/loki-<env>` |
| One rule keeps failing while the others recover                | That rule's query is broken, or too heavy for the data source                                 | Fix the rule's query                                                                                |

The `Techops` subject and message templates are written out in each
environment's contact point (`alerting-hosted/<env>/contact-points/techops.json`
and the local stand-in `alerting/local-techops-contact-point.json`).
`scripts/lint.sh` fails when they differ in more than the `[<env>]` in the
subject. They contain no `$` sign: local Grafana's file provisioning expands
`$`-variables in them.

## Hosted alert rules

A rule in `provisioning/alerting-hosted/<env>/rules/` is pushed to that hosted
environment only. There are two reasons to put a rule there:

- The rule watches a service that runs in that environment only, such as the
  actions-queue collector (see [Collectors](#collectors)).
- The rule exists in each environment, but routes to that environment's own
  contact point. Then there is one copy of the rule for each environment, and
  the copies are identical apart from the environment name. Change all copies
  together. `scripts/lint.sh` fails when a rule file in
  `alerting-hosted/staging/rules/` differs from the file of the same name in
  `alerting-hosted/production/rules/` in more than the environment name.

The alert "Prerender server aborts every render"
(`prerender-pool-group.json`, one copy for each environment) posts to the
`alarms-<env>-internal` Discord channel when, in 15 minutes, the prerender
manager aborts 2 or more renders it sent to one prerender server and gets no
successful response from that server. That server can no longer make browser
tabs, and the manager keeps sending it the realms that have affinity with it.
The alert names the server, and its summary gives the commands that find and
stop its ECS task.

The Synapse alerts (`synapse-group.json`, one copy for each environment) post
to the same channel:

- "Synapse main process CPU saturated" fires when the main process has used
  more than 0.9 CPU cores for 5 minutes. The main process runs on one Python
  thread, so one core is its ceiling whatever the task size; ECS
  `CPUUtilization` shows that as 25% of a 4 vCPU task and never alarms.
- "Synapse event send time p90 over 2s" fires when, for 5 minutes, one in
  ten successful message sends took longer than 2 seconds.
- "Synapse ALB 504 surge" fires when the `synapse-<env>` ALB returns more
  than 10 ELB 504s in 5 minutes. It finds the ALB by name with a CloudWatch
  search expression, so it needs no ALB hash, but a renamed ALB leaves it
  watching nothing.

The EFS alerts (`efs-group.json`, one copy for each environment) post to the
same channel. Each watches every file system in the account and names the one
that fired:

- "EFS file system moved over 100 GB in a day" fires on the traffic of the
  last 24 hours, whatever the file system's throughput mode.
- "EFS burst credits low" fires when a file system has under 800 GB of burst
  credits. A bursting file system starts with about 2,300 GB and is throttled
  to about 1 MB/s at zero. One in elastic mode reports no credits, so this
  alert never fires for it.

The database alert (`rds-group.json`, one copy for each environment) posts to
the same channel. "Boxel database disk reads slow" fires when the average disk
read stays above 20 ms for 15 minutes; a healthy one takes about 1 ms. It finds
the realm server's database by the start of its identifier (`boxel-staging`,
`boxel-production`), so it follows a replaced database. The Synapse and Grafana
databases aren't watched.

The WAF alert (`waf-group.json`, one copy for each environment) posts to the
same channel. "WAF blocked an address for sending too many requests" fires when
the web ACL in front of the realm server refuses any request under its
`Requests_Per_Address` rule (`configs/aws-waf` in `cardstack/infra`). It matches
the rule by its metric name, `waf-regional-acl-requests-per-address`, so a
renamed metric leaves it watching nothing.

The realm history alerts (`realm-history-group.json`, one copy for each
environment) post to the same channel. They watch realm-historian, which
records each realm's writes as git revisions (`packages/realm-historian`). The
first three read the Boxel database, the same state the liveness queries in
the realm-historian README read, so they work whether or not realm-historian
runs. All three stay quiet while no realm has recording turned on.

- "Realm historian not recording" fires when no realm-historian task has held
  a shard lease for 5 minutes. That covers the service being down, scaled to
  0 or failing to renew its lease, since a task that loses its lease exits.
  A deploy hands the lease over in seconds.
- "Realm history recording behind" fires for each realm whose oldest
  unrecorded write is more than 30 minutes old while a task runs. A healthy
  realm records a write within a minute. A maintenance pass holds a realm's
  recording while it repacks, 2 to 3 minutes under load and about 20 minutes
  for the first repack of a realm with 100,000 files, larger than any
  production realm. After an outage, every realm written meanwhile fires
  until the task catches up, which took about 20 minutes per hour of outage.
- "Realm history recording stalled" fires for each realm whose recording has
  stalled, with the reason, for as long as it stays stalled. A stall lasts
  until someone sets the realm's status back to `ok` and restarts
  realm-historian.
- "Realm history background job keeps failing" reads realm-historian's
  `boxel:realm-history` log channel in Loki, the lines the Realm History
  dashboard reads. It fires when one background job (the `maintain` repack
  pass, `backfill`, `sweep`, `reconcile` or `commit-graph`) fails twice or
  more on one realm in 30 minutes. A failed job is retried after 1 minute, or
  10 for `backfill` and `sweep`, so that is a job failing every time. A job a
  deploy or the realm's own writes cut short doesn't count as failed.

## Staging / production workflow

Tokens come from SSM at `/<env>/grafana/grafanactl_token` (provisioned by `cardstack/infra:configs/grafana/`). AWS creds with `ssm:GetParameter` on that path are required.

```sh
# Source the token for the env you're targeting
source ./scripts/grafanactl-env.sh staging

# Smoke-test connectivity
./scripts/check.sh --env staging

# Preview a change (dry-run)
./scripts/apply.sh --env staging --dry-run

# Round-trip the live state into a tempdir (for diff or audit)
./scripts/pull.sh --env staging --path /tmp/staging-snapshot
```

CI runs `apply.sh --env staging` on merge to main (workflow:
`.github/workflows/observability-apply-staging.yml`, CS-10932) and
`apply.sh --env production` on the production workflow
(CS-10936).

A PR that changes anything under `grafanactl/resources/dashboards/` also gets
a live preview of just the dashboards it touches, pushed to **both** the
staging and the production Grafana under `pr<n>-`-prefixed UIDs in a per-PR
folder, so it coexists with the canonical copies rather than overwriting them.
One sticky PR comment links each changed dashboard in both environments, and
both previews are deleted when the PR closes.
`.github/workflows/observability-preview-sweep.yml` sweeps both environments
daily for any the close hook missed.

**The preview runs pull-request-controlled code, so it holds a deliberately
weak credential.** It runs on `pull_request`, and GitHub loads that workflow —
and every script it calls — from the PR itself. Whatever the assumed role can
read, a contributor can read. So the preview uses its own IAM role,
`boxel-observability-preview` (cardstack/infra,
`configs/boxel-observability-preview/`). The preview reads two parameters per
environment:

```
/<env>/grafana/preview_grafanactl_token  scoped Grafana service account
/<env>/boxel-grafana/realm_server_url    fill the realm_server variable
```

Not `boxel-observability-apply`. That role grants the Grafana database
credentials, `GRAFANA_SECRET` and, worse, the **Admin** `grafanactl_token`.
Nothing in Grafana scopes that token to `pr<n>-` UIDs, so a PR holding it could
overwrite or delete any canonical dashboard.

The preview token therefore belongs to a separate Grafana service account,
`observability-preview` (cardstack/infra, `configs/grafana/base/main.tf`):
**Viewer, plus Admin on the `Previews` folder and nothing else.** Every per-PR
folder is nested inside `Previews`, which is what makes that single grant
sufficient — a root-level preview folder is refused.

What a PR can still do, stated plainly:

- write and delete dashboards and folders **inside `Previews`**
- read every dashboard

It **cannot** overwrite or delete a canonical dashboard, and it **cannot**
perform an operator action. The service account can reach the
`realm-server-operator` datasource proxy like any Grafana identity, but the
realm server refuses an operator action that Grafana proxied for a service
account (see [Operator actions](#operator-actions)).

`role = "None"` would also stop the account reading canonical dashboards, and
Grafana enforces the folder scope correctly under it — but grafanactl drives
the App Platform APIs, which 403 for an account with no basic role however its
folder permissions are set. Push, pull and delete all fail, so the preview
tooling cannot run under it. Only the legacy REST API honours folder scoping.

Two mechanisms keep the preview inside its lane, so keep them true:

- **Previews cannot address a canonical dashboard.** `render-preview.sh`
  rewrites every UID it emits, then fails closed unless each dashboard sits in
  this PR's own folder and each preview folder's only parent is `Previews`.
- **Operator buttons act on the real environment.** A preview's buttons call
  the same `realm-server-operator` datasource as the canonical dashboards, so
  a button clicked on a production preview performs the production mutation.
  Prefer the staging preview for exercising one.

## Operator actions

Some dashboards carry buttons that POST to a realm-server operator endpoint
(`/_grafana-*`) — reindex a realm, complete a stuck job, grant a permission,
add credit. Most are `volkovlabs-form-panel` buttons whose `customCode` does
the `fetch`; a table row's actions (delete a job, grant a permission) are
Grafana's own `fetch` actions. There are no plain GET links.

**Where they live.** An action goes on the dashboard whose data motivates it,
rather than in one central console: per-realm reindex on `realms.json`, full
reindex on `indexing.json`, job completion on `job-queue.json` /
`indexing.json` / `prerender-html.json`, credit on `users.json`, permission
grants on `realms.json` / `published-realms.json` / `users.json`, permission
removal on `realms.json`, beside the table that lists who holds one. An operator
looking at the numbers that prompted the action finds the button already in
front of them.

**Auth.** Every call goes to Grafana itself, through the datasource proxy:

```
POST /api/datasources/proxy/uid/realm-server-operator/_grafana-<action>?…
```

Grafana forwards it to the realm server, adding on its own side the headers
the `realm-server-operator` datasource
(`provisioning/datasources/realm-server-operator.yaml`) configures:

- `Authorization: Bearer <GRAFANA_SECRET>`, from the datasource's
  `secureJsonData`. No dashboard carries the secret, and it never reaches the
  viewer's browser. `apply-datasources.sh` fills it in from SSM.
- `X-Boxel-Grafana-Proxy: true`, which marks the request as proxied by
  Grafana. A caller going through Grafana can't leave it off.

Grafana also adds `X-Grafana-Id`, its signed ID token for whoever clicked.
Every Grafana identity can reach the datasource proxy (OSS Grafana has no
per-datasource permissions), so for a request carrying the marker the realm
server checks that token against Grafana's signing keys
(`<GRAFANA_URL>/api/signing-keys/keys`) and accepts only a signed-in user with
the Editor or Admin role. A service account, such as the preview's, is
refused, and so is a Viewer. Each accepted action is logged on
`realm:grafana-identity` with the user's login. See `grafanaAuthorization` in
`packages/realm-server/middleware/index.ts`. A request sent straight to the
realm server with the secret, as an operator holding it does from a shell,
needs no token.

This needs three settings outside the dashboards:

- the realm server's `GRAFANA_URL` (the Grafana whose tokens it accepts). Without
  it, every proxied operator action is refused.
- Grafana's `[security] actions_allow_post_url`
  (`GF_SECURITY_ACTIONS_ALLOW_POST_URL`) listing
  `/api/datasources/proxy/uid/realm-server-operator/*`. Grafana refuses a table
  panel's action that POSTs to Grafana itself unless its path is listed.
- Grafana's `root_url` matching the host the browser uses, since a table
  panel's action resolves its path against it.

Staging and production set these in cardstack/infra; `docker-compose.yml` and
the dev realm server (`mise-tasks/services/realm-server`) set them locally.
`scripts/lint.sh` fails the build if a dashboard names `grafana_secret` or
calls a `_grafana-*` endpoint any other way.

**Writing one.** Three mistakes in `customCode` fail silently, so copy a working
button rather than starting fresh:

- `await` only inside an `(async () => { ... })()` wrapper. Top-level `await`
  isn't allowed in the panel's evaluation context.
- Interpolate with `${var:doublequote}`, never bare `${var}`. A bare
  substitution isn't quoted and produces a syntax error at eval time.
- Attach `.catch(...)` to the IIFE. A rejection from inside the `catch` handler
  is otherwise unhandled and the click appears to do nothing.
- `fetch('/api/datasources/proxy/uid/realm-server-operator/_grafana-<action>?…', { method: 'POST' })`
  with no `Authorization` header. The datasource adds it. A table panel's
  `fetch` action takes the same path as its `url`, with empty `headers`.

Report outcomes through `context.grafana.notifySuccess` /
`notifyError` and call `context.grafana.refresh()` on success so the panel's own
query reflects the change. Guard destructive actions with a `window.confirm`
that returns early, and say in the dialog what the action does _not_ do — an
operator's wrong mental model is the failure mode a tooltip won't catch.

## Phase status

Phases 2 through 6 (build-out and cutover) landed by 2026-05-06.
Remaining work:

| Ticket   | Phase | Status      | Description                                              |
| -------- | ----- | ----------- | -------------------------------------------------------- |
| CS-10933 | 4     | not started | CI: post diff comment on PRs                             |
| CS-10942 | 7     | not started | Decommission AMG `boxel-dashboard/` TF (cardstack/infra) |

## Indexing progress (CS-10930)

**Owner dashboard: `indexing.json`**. The Indexing dashboard owns the
cluster-wide indexing-progress view — backlog stats, throughput / stocks
time-series, and the per-active-job "Active Indexing" table with
file-by-file progress bars. Drill-through "View activity feed" links
open `boxel-logs.json` panel id 11 (Indexing Activity Feed) prefiltered
by realm.

**Hybrid storage**:

- **Snapshot state** lives in Postgres `job_progress` (UNLOGGED,
  PK = `job_id`). Three counters and a timestamp; `IndexingEventSink`
  upserts on `indexing-started` and `indexing-finished`, and a
  per-sink 1 s flush coalesces `file-visited` events into one UPDATE
  per dirty job per tick. Lost on Postgres crash by design (UNLOGGED) —
  acceptable because indexing runs that crash get re-driven and the
  table repopulates.
- **Streaming feed** lives in Loki. Each event also emits a structured
  `[indexing-progress] event=… job=… realm=… …` stdout line through
  the existing FireLens pipe. The Indexing Activity Feed panel filters
  by `|= "[indexing-progress]" |= "${realm_url}"`.

**Tunable**: set `BOXEL_INDEXING_PROGRESS_LOG_EVERY=N` (default `1`) on
each realm-server task to log only every Nth `file-visited` event. The
DB write-through is unaffected — it's already coalesced to ≤1 UPDATE
per active job per second. `BOXEL_INDEXING_PROGRESS_LOG_EVERY=10` cuts
Loki ingest cost ~10× during heavy indexing while keeping ~1 line/sec/job
of activity-feed visibility. `started`/`finished` lines are always
emitted regardless.

Why not Prometheus: workers expose no `/metrics` endpoint today, and
adding the AMP scrape pipe (Alloy sidecar, IAM, AMP datasource) is
2–3 days of `cardstack/infra` work — out of scope for one panel.

## Vendored content

`grafanactl/resources/dashboards/boxel-status/synapse.json` is vendored from the upstream Synapse project (https://github.com/matrix-org/synapse, `contrib/grafana/`). We carry a copy because we run a Synapse server. When Synapse upgrades add new metrics worth dashboarding, re-pull from upstream and rebase any local edits. Treat as third-party code: don't modify locally without intending to own the diff.

## Known cleanups (deferred)

- **Decommission the AMG-era `boxel-dashboard/` Terraform** in `cardstack/infra` once a full release cycle has gone by on the new flow. Tracked as CS-10942. After it lands, `configs/boxel-grafana-data-sources/` (in cardstack/infra) becomes the sole owner of the per-env data the boxel CI workflow reads.
- **Drop the dual-ship to CloudWatch** once Loki has been load-bearing for a release cycle. Until then both backends receive identical lines through the FireLens config in `cardstack/infra:modules/aws/ecs/firelens/templates/extra.conf.tftpl`.
- **CODEOWNERS.** No file in the repo today — if the team wants observability-specific reviewer requirements, file a separate ticket.
- **Rotate `GRAFANA_SECRET`.** Dashboards carried it in a template variable that every Grafana viewer could read, and an earlier value was baked into Terraform and piped through CI logs, so treat the current value as disclosed. Rotating it now means updating the SSM parameter, re-running the apply (which re-provisions the `realm-server-operator` datasource) and restarting the realm server.
