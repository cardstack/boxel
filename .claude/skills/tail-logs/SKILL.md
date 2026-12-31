---
name: tail-logs
description: Tail Loki logs from local / staging / production for any boxel ECS task family — realm-server, worker, prerender, prerender-manager, realm-historian, synapse. Use when you need to debug an incident, follow live activity, or correlate request IDs across services. Wraps `packages/observability/scripts/tail-logs.sh` so the LogQL + auth + URL plumbing is hidden.
allowed-tools: Read, Bash
---

# tail-logs

Tail Loki logs from a laptop. The script handles auth (SSM bearer token), URL resolution (SSM public URL), the `/loki` URL gotcha, and LogQL selector construction. You provide environment + service.

## When to invoke

- Debugging an incident in staging or production
- Following live realm-server / worker activity while reproducing a bug locally
- Correlating a request id, job id, or realm name across services
- Cross-checking that something just shipped a log line you expect

If the user is asking what _changed_ (deploy diffs, code history) rather than what _happened_, this is the wrong tool — go to git/PR APIs instead.

## How to invoke

```bash
packages/observability/scripts/tail-logs.sh --env <local|staging|production> --service <name> [flags]
```

Common flag patterns:

```bash
# What happened to realm-server in the last 15 min on staging?
./scripts/tail-logs.sh --env staging --service realm-server --since 15m --no-follow

# Live tail with an error filter
./scripts/tail-logs.sh --env staging --service worker --regex '(?i)error|exception|fatal'

# Drill to a specific job
./scripts/tail-logs.sh --env staging --service worker --filter 'job_id=42' --since 1h --no-follow

# realm-historian's lease handovers during a deploy: "holds shard" / "released shard(s)"
./scripts/tail-logs.sh --env staging --service realm-historian --filter 'shard' --since 1h --no-follow

# Production requires --confirm (intentional friction)
./scripts/tail-logs.sh --env production --service synapse --since 30m --no-follow --confirm
```

| Flag          | Default    | Notes                                                                                                                  |
| ------------- | ---------- | ---------------------------------------------------------------------------------------------------------------------- |
| `--env`       | (required) | `local`, `staging`, `production`                                                                                       |
| `--service`   | (required) | `realm-server`, `worker`, `prerender`, `prerender-manager`, `realm-historian`, `synapse` (or any local container name) |
| `--realm`     | unset      | Filter to a single realm. Only set on tasks where realm is meaningful.                                                 |
| `--worker-id` | unset      | One worker process, `<instance-id>-pid-<pid>`; only available on workers.                                              |
| `--filter`    | unset      | LogQL line-filter (`\|=` literal substring). Mutually exclusive with `--regex`.                                        |
| `--regex`     | unset      | LogQL line-regex (`\|~`).                                                                                              |
| `--since`     | `15m`      | `30s`, `15m`, `1h`, `2d` — anything matching `^\d+[smhd]$`.                                                            |
| `--limit`     | `200`      | Max lines per batch.                                                                                                   |
| `--no-follow` | follow on  | One-shot mode for diagnostics. **Always use `--no-follow` from a skill** — follow mode is interactive.                 |
| `--json`      | text       | Raw Loki response per batch. Use when you need to parse beyond the formatted line.                                     |
| `--confirm`   | n/a        | Required for `--env production`.                                                                                       |

## Auth requirements

For staging / production: AWS credentials must be active for the env's account, with `ssm:GetParameter` on `/<env>/loki/*`. Locally: no auth, just `docker compose up -d` from `packages/observability/`.

## Output shape

Default text format is `<rfc3339>  [<labels>]  <line>`:

```
2026-04-28T22:06:11Z  [env=staging,service=realm-server,realm=catalog]  realm: indexing batch complete duration_ms=412
```

Labels are sorted alphabetically inside the brackets. With `--json`, you get the raw Loki HTTP response — useful for `jq '.data.result[]'`-style structured analysis.

## Patterns by task family

| You want to...                                     | Suggested invocation                                                                          |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Find the last 100 errors in any staging service    | the first command below, once per service (LogQL doesn't take an OR over labels in one query) |
| Watch a slow indexer batch                         | `--env staging --service realm-server --regex 'duration_ms=[0-9]{4,}'`                        |
| See what one Fargate worker is doing               | `--env staging --service worker --worker-id <id> --since 30m --no-follow`                     |
| Tail synapse                                       | `--env staging --service synapse --since 15m --no-follow`                                     |
| Follow the OAuth provider (`boxel:oauth-provider`) | the second command below                                                                      |
| Follow one outside app's OAuth connections         | the third command below                                                                       |

The patterns with alternation are written out here rather than in the table, where `|` has to be escaped as `\|` and the escape would be copied into the LogQL string, which rejects it:

```bash
# errors in one service
packages/observability/scripts/tail-logs.sh --env staging --service <service> \
  --regex '(?i)error|exception|fatal' --since 1h --limit 100 --no-follow

# every line on the OAuth provider's channel, its warnings and errors included
packages/observability/scripts/tail-logs.sh --env staging --service realm-server \
  --regex 'OAuth|client metadata document|authorization (started|given|refused|error)|resume refused|consent (shown|allowed|denied|details)|flow (finished|not finished|cancelled)|token (issued|refreshed|refused|not stored|accepted)|grants? ended|reused|revocation refused|request refused|grant exchanged' \
  --since 30m --no-follow

# one outside app's lines that name it
packages/observability/scripts/tail-logs.sh --env staging --service realm-server \
  --filter 'client <client id>' --since 1h --no-follow
```

A plain-text log line doesn't carry its channel name, so a channel such as `boxel:oauth-provider` is found by the text of its lines, as above; the `oauth-provider` skill lists every line on it and what each means. JSON channels such as `boxel:operations` name themselves in a `channel` field (the `operations-diagnosis` skill). The client filter finds only lines that name the client, and an app identified by a client ID metadata document is named two ways (its full client ID URL, or `metadata document on <host>`); the `oauth-provider` skill says which lines use which, and which name no client.

## Limits and caveats

- The hosted Loki has a 7-day default `reject_old_samples_max_age`. Queries beyond that window will return zero results even if S3 still has the chunks.
- Production retention is 180 days (S3 lifecycle); local has no retention enforcement and `reject_old_samples=false`.
- The dual-ship to CloudWatch is still on through the Phase 7 migration bake — for very long forensics windows or AWS-internal debug, query CloudWatch via `aws logs tail` instead of this skill.
- Every query against hosted Loki shares one small task with the alert rules. Loki reads every line of the service in the window before the filter discards most of them, so the cost is the window: 0.3–2.4 GB for a day of realm-server and worker lines. A `--since 2d` scan, or a `[1d]` query sent from a loop, can make Loki cancel the alert rules' queries. Keep `--since` as short as the question allows, and never poll Loki on a timer with a window of hours or days. For counts over days, use Logs Insights on the CloudWatch group. The README's "Query cost on hosted Loki" has the measurements.
- `--filter` uses literal substring match; `--regex` uses Loki's RE2 dialect. Anchors (`^`, `$`) work; lookarounds don't.

## See also

- `packages/observability/README.md` — full label schema, LogQL cookbook, Loki vs CloudWatch decision table
- The script itself — `packages/observability/scripts/tail-logs.sh`
- `mcp-diagnosis` — a connector's tool call at `/mcp`, followed by its `callId` across `boxel:mcp`, `boxel:procedures` and `boxel:operations`
