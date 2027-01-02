---
name: aws-access
description: >-
  Provision an AWS STS session for Claude to use against staging or prod, and
  reach the deployed environment's data plane from there. Covers (1) the
  first-time setup walkthrough for a teammate who has never let Claude reach
  AWS, (2) refreshing an expired session, (3) running read-only queries
  against the private staging/prod boxel Postgres via SSM port-forwarding
  through the realm-server ECS task, authenticated as `claude_readonly_user`
  (a dedicated DB user, member of `readonly_role`), (4) browsing the
  realm-server's EFS filesystem read-only via a dedicated
  `boxel-claude-fs-readonly` Fargate task (Caddy file-server, port-forwarded
  over SSM), (5) tailing CloudWatch logs for the four boxel ECS services, (6)
  tailing Loki logs via `tail-logs.sh` (the role can read the Loki auth
  params), and (7) reading the realm-server ALB access logs from S3 to
  attribute 5xx / latency spikes to specific URL paths. It also covers finding
  the secure origin's (`secure.boxel.ai` / `secure.stack.cards`) access logs
  and app log lines. It also covers auditing the secrets-at-rest KMS key
  (`alias/<env>-boxel-secrets`): its metadata, key policy and rotation, and
  every use of it recorded in CloudTrail. Claude operates as the dedicated
  `boxel-claude-readonly` IAM role — its effective AWS permissions are exactly
  that role's policy, regardless of which IAM groups the user is in. Use
  whenever Claude needs to call AWS APIs against the cardstack accounts,
  read/inspect the boxel_index database, browse `/persistent/` files, or read
  service logs in a deployed environment, or whenever the user asks "how do I
  connect Claude to AWS / staging / prod" or any of the deployed-env triage
  questions ("why is this realm indexing slowly", "show me the realm-server
  logs from last night", "is this file actually on disk in staging").
allowed-tools: Read, Grep, Glob, Bash
---

# AWS access (staging + prod) and RDS querying

This skill exists because:

1. The team's existing `staging` / `prod` shell aliases export AWS credentials into the user's interactive shell, but Claude's Bash tool spawns its own shell that does not inherit them.
2. The boxel staging/prod RDS instances are not publicly reachable — they live inside the AWS VPC.

The flow below solves both: a wrapper script that mints a scoped STS session and writes its credentials to a _named profile_ in `~/.aws/credentials` so Claude can read them from any shell, plus the SSM port-forward pattern for talking to the in-VPC database.

The script and mise task are in this repo:

- `scripts/claude-aws.sh`
- `mise-tasks/claude-aws`

The same session also gives Claude read-only Sentry access: the role can read the Sentry API token in SSM. The `sentry` skill covers it.

Profile convention is fixed (don't change without a heads-up):

- `claude-staging` — staging temp session (holds `boxel-claude-readonly` role creds)
- `claude-prod` — prod temp session (holds `boxel-claude-readonly` role creds)

## Identity model (CS-10962)

The credentials in `[claude-staging]` / `[claude-prod]` are _not_ the user's IAM identity. The script does:

1. Reads the user's long-lived IAM access keys (held in their source profile, e.g. `cardstack`).
2. Calls `sts:AssumeRole arn:aws:iam::<account>:role/boxel-claude-readonly` directly, passing the user's MFA token via `--serial-number` and `--token-code`. The role's trust policy requires `aws:MultiFactorAuthPresent: true`, which is satisfied by these flags. This is the MFA gate.
3. Writes the role's credentials to `[claude-<env>]`. Session length is the role's `max_session_duration` (12h).

Net effect: every `aws --profile claude-<env> ...` call Claude makes runs as `boxel-claude-readonly`, with exactly that role's policy. The user's IAM group memberships only matter to the extent that they grant `sts:AssumeRole` on the role; once the role is assumed, the user's groups are no longer in the picture. The role is the same name (`boxel-claude-readonly`) in both staging and prod, provisioned by the infra side of CS-10962.

This is why teammates see one identity in their interactive shell (`aws sts get-caller-identity` shows the user) and Claude sees a different one (it shows the role) — that's by design.

## When the user asks "how do I do this?"

Walk them through it in order. Most of the steps are one-time; only the last is per-MFA-refresh.

### 1. Pre-reqs (one-time, per teammate)

The user needs:

- `aws` CLI installed.
- `jq` installed (`brew install jq` / `apt install jq`).
- `session-manager-plugin` installed, **above 1.2.497.0** — required for the SSM port-forward tunnel to RDS. Install instructions: <https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html>. macOS: `brew install --cask session-manager-plugin`. Ubuntu: download the deb from the page and `sudo dpkg -i`. Check with `session-manager-plugin --version`. At or below that version the AWS CLI passes the StartSession response — including a live `TokenValue` — as a command-line argument rather than through the environment, so the credential is visible to anything that can read the process list.
- `lsof` — used to check whether a local port is free and to find the process holding one. Present by default on macOS and on most Linux distributions (`apt install lsof` if not).
- A working AWS named profile in `~/.aws/credentials` for staging (typically `cardstack`) and for prod (typically `cardstack-prod`). These hold the user's long-lived access keys; they're what the team sets up via `aws configure --profile <name>` on day one. The script uses these as the _source_ profile to mint an STS session — the user can name them whatever they want and the script will prompt the first time it runs.
- An MFA device registered on the IAM user. The script auto-detects the MFA ARN via `aws iam list-mfa-devices`, so the user does not edit anything.
- IAM permission to `sts:AssumeRole` on `boxel-claude-readonly` in the target account. The infra side of CS-10962 grants this to the `read-only` and `full-access` groups in both staging and prod, so any teammate already set up to use staging/prod has it automatically.

### 2. First-time configuration (one-time, per env)

The first time the user runs `mise run claude-aws staging <token>`, the script will list profiles in `~/.aws/credentials` and prompt:

```
Source AWS profile for staging:
```

Type the source profile name (e.g. `cardstack`). It's saved to `${XDG_CONFIG_HOME:-~/.config}/claude-aws/config` (the XDG config directory; default is `~/.config/claude-aws/config`) and never prompted for again unless the user passes `--source-profile <name>` to override. Same dance for prod the first time `mise run claude-aws prod <token>` is run.

If you typed the wrong profile name (or want to clear the cache for any reason), run:

```sh
mise run claude-aws --reset
```

That wipes the config file (path above) so the next normal invocation prompts again from scratch. `--reset` takes no other arguments — just `--reset`, no env, no token. It does not require `aws` / `jq` to be installed, so it's also the right recovery path on a freshly-cloned machine before the rest of the prereqs are in place. Equivalent shortcut to deleting the config file by hand.

### 3. Per-session — refresh the role-assumed credentials (every ~12h)

```sh
mise run claude-aws staging <MFA_TOKEN>
mise run claude-aws prod    <MFA_TOKEN>
```

Output ends with `Identity: arn:aws:iam::...:role/boxel-claude-readonly (assumed)` and `Expires: <ISO timestamp>`. The role session lasts up to 12h (the role's `max_session_duration`); MFA is applied at the AssumeRole call itself via `--serial-number` / `--token-code`. When it expires, run the same command with a fresh MFA token.

After that, Claude can run any `aws --profile claude-staging ...` or `aws --profile claude-prod ...` command without further intervention until expiration.

### Troubleshooting walkthrough

| Symptom                                                                                                                                                                                   | What to tell the user                                                                                                                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mise ERROR no task claude-aws found`                                                                                                                                                     | They typed it wrong (common: `cluade-aws`) or the mise task file is missing — re-clone or pull main.                                                                                                                                                                                                  |
| `An error occurred (AccessDenied) … MultiFactorAuthentication failed with invalid MFA one time pass code`                                                                                 | The token expired before they hit enter. Wait for a fresh code and try again.                                                                                                                                                                                                                         |
| `No source AWS profile is configured for 'staging'.` followed by a list                                                                                                                   | Expected on first run. Type the source profile name (most teammates use `cardstack` / `cardstack-prod` but it varies).                                                                                                                                                                                |
| `No MFA device registered for profile <name>`                                                                                                                                             | They picked the wrong source profile (cached on first run). List MFA devices: `aws iam list-mfa-devices --profile <profile>`. To clear the bad choice and re-prompt, run `mise run claude-aws --reset`, then re-run with the right profile.                                                           |
| `An error occurred (AccessDenied) when calling the AssumeRole operation: User: ... is not authorized to perform: sts:AssumeRole on resource: arn:aws:iam::...:role/boxel-claude-readonly` | Either the infra side of CS-10962 hasn't been applied to that account yet (so the role doesn't exist or doesn't trust the user's group), or the user's IAM user isn't in `read-only` or `full-access`. Check role existence: `aws --profile <source> iam get-role --role-name boxel-claude-readonly`. |
| `An error occurred (NoRegion)` when Claude later runs `aws --profile claude-staging …`                                                                                                    | They ran the script on an old version that didn't carry region forward. Either re-run `mise run claude-aws <env> <token>` (the current script copies the region from the source profile), or set it manually: `aws configure set region us-east-1 --profile claude-staging`.                          |

## How Claude uses the session

### Verifying the session is still valid before running a sequence of AWS calls

```sh
grep claude_session_expiration ~/.aws/config
```

The `[profile claude-staging]` / `[profile claude-prod]` sections of **`~/.aws/config`** (not `~/.aws/credentials`) carry a custom key `claude_session_expiration = <ISO timestamp>`. The split is an `aws configure set` quirk — recognized credential keys (`aws_access_key_id`, `aws_secret_access_key`, `aws_session_token`) land in `~/.aws/credentials`; anything else (region, our custom expiration key) lands in `~/.aws/config`. Compare the timestamp to the current time (`date -u +%FT%TZ`). If expired or absent, ask the user to run `mise run claude-aws <env> <token>`. **Do not try to refresh the session yourself** — it requires a fresh MFA code from the user.

A cheap end-to-end check that also confirms which identity Claude is operating as:

```sh
aws --profile claude-<env> sts get-caller-identity
```

The `Arn` should look like `arn:aws:sts::<account>:assumed-role/boxel-claude-readonly/claude-<env>-<epoch>`. If it shows the user's IAM user instead, something has gone wrong (likely an old session predating the CS-10962 change) — re-run the script.

### Sanity checks once the session is good

```sh
# Confirm region (script copies it from the source profile)
aws --profile claude-staging configure get region

# List ECS clusters to confirm scope
aws --profile claude-staging ecs list-clusters --query 'clusterArns' --output text
```

## Prod IAM access — the `boxel-claude-readonly` role is the scoping boundary

Claude operates against staging and prod **only as the `boxel-claude-readonly` IAM role**. The role's policy is the entire AWS-side permission surface Claude has — there is no path for Claude to access anything the role doesn't grant, regardless of what the user's own IAM groups allow. This is symmetric across staging and prod: the role exists in both accounts under the same name and is intended to grant the same permissions in both.

The role is provisioned by infra-side configuration tracked under CS-10962. Anything that would require a permission outside the role's policy is out of scope for Claude — the user should run that operation themselves through whatever channel the team uses for it. This is by design: the role is the AWS-side complement to the claude-readonly-only DB rule below, and together they make accidental writes structurally hard to issue.

### Global read-only control-plane APIs (CloudFront, etc.)

Some services Claude reads are **global control-plane APIs that need none of the SSM-tunnel / ECS machinery** below — just call them directly with the session profile, no region tunnel, no DB/EFS hop:

```sh
aws --profile claude-staging cloudfront list-distributions
aws --profile claude-prod    cloudfront get-distribution-config --id <id>
```

For **CloudFront** specifically, the role grants read across the relevant surface in both accounts: `list-distributions`, `get-distribution-config`, `list-invalidations`, `get-invalidation`, `list-tags-for-resource`, and the policy lookups (`get-cache-policy` / `get-origin-request-policy` / `get-response-headers-policy`). **Writes are denied** — `create-invalidation`, `update-distribution`, `tag-resource`, etc. all `AccessDenied`, consistent with the read-only boundary. So a full CloudFront audit (distributions, origins/behaviors, TLS, custom errors, invalidation history, tags) is doable end-to-end as the role; cache-busting and config changes are not.

Two operational notes when fanning these out:

- CloudFront throttles aggressively — firing ~60 calls at once gets `Throttling: Rate exceeded` on some. Cap concurrency or fall back to sequential with a small `sleep`.
- AWS CLI v2 auto-pagination quirk: for _paginated_ list operations (e.g. `list-invalidations`, `list-distributions`), the CLI prints **nothing** (empty stdout, exit 0) when there are zero items — including under the default/JSON output. This is the pagination layer, not the output format: `--no-paginate` returns the normal `{"InvalidationList": { … "Quantity": 0 }}` payload, and non-paginated calls like `list-tags-for-resource` print `{"Items": []}` for an empty result. So empty stdout _from a paginated list_ means "zero items," not an error — but don't generalize that to other commands, which return a normal JSON payload for empty results.

## Two rules that come before any of the commands below

These exist because both have already been broken by an agent following this skill. Read them before running anything in this section.

### The password is never written down

The DB password is fetched from SSM and handed to `psql` on the invocation that uses it. It is **never** written to a file, never `export`ed into something that outlives the command, never echoed, never committed. Not `~/.pgpass`. Not a scratch file. Not "just for this one query".

The only sanctioned shape is a single command that fetches and uses it in one breath:

```sh
# staging
PGPASSWORD=$(aws --profile claude-staging ssm get-parameter \
  --name /staging/boxel/CLAUDE_DB_PASSWORD --with-decryption \
  --query 'Parameter.Value' --output text) \
  psql -h localhost -p $LOCAL_PORT -U claude_readonly_user -d boxel -A -t -c "<SQL>"

# production — note the profile and the SSM prefix do NOT share a word:
# the profile is `claude-prod`, the parameter prefix is `/production/boxel`
PGPASSWORD=$(aws --profile claude-prod ssm get-parameter \
  --name /production/boxel/CLAUDE_DB_PASSWORD --with-decryption \
  --query 'Parameter.Value' --output text) \
  psql -h localhost -p $LOCAL_PORT -U claude_readonly_user -d boxel -A -t -c "<SQL>"
```

Both variants are written out because there is no single substitution that produces them: `claude-prod` + `/production/boxel` do not share a token, so a `<env>` placeholder would be wrong for prod either way round.

That form is verified working against both staging and prod. If you find yourself assembling the credential across several commands — writing it to a file, reading it back with `cat`, building a `.pgpass` line — stop: that is the wrong path, and it is the specific mistake this rule exists to prevent. A credential written to disk outlives the task, and nothing in this flow needs it to.

### A blocked step is not an invitation to find another way

If a command in this skill is refused — by a permission prompt, a sandbox, a classifier — that is a signal to **ask the user**, not to reach for a different mechanism that accomplishes the same thing with weaker properties.

The failure mode to avoid, stated plainly because it has happened: a compound command that built the DB credential was blocked, and instead of asking, the agent wrote the production password to `~/.pgpass` — a form that happened to be permitted, and that left the secret sitting on disk. The block was doing its job; the workaround defeated it. The documented inline form was available the whole time and would have worked.

So: when blocked, re-read this skill for the sanctioned shape first. If the sanctioned shape is what was blocked, say so and let the user decide. Never substitute a path that weakens a guarantee — least privilege, no credentials at rest, read-only — in order to get unblocked.

## Connecting to the boxel RDS database

The staging/prod boxel Postgres instances are **private** (`PubliclyAccessible: false`) and live inside the cardstack VPC. They are not directly reachable from a developer laptop. The only path Claude uses is SSM port-forwarding through the realm-server ECS task, authenticated as the read-only `claude_readonly_user` DB user.

### Path A — SSM port-forward → psql on localhost as the `claude_readonly_user` DB user

> All `aws --profile claude-<env> ...` commands below run as the `boxel-claude-readonly` role, not as your user. The procedural commands look the same as before — only the credentials underneath differ.

This opens an SSM tunnel through the realm-server container to the RDS endpoint, then you connect with a normal local psql **as `${CLAUDE_DB_USER}`** (`claude_readonly_user` by convention), which is a member of `readonly_role` and has SELECT-only access to the boxel database. Two layers of safety: AWS-side (the role's policy permits the SSM port-forward and the SSM `GetParameter` reads needed below, but does not permit `ecs:ExecuteCommand` and does not grant access to the realm-server's PGUSER/PGPASSWORD parameters) and DB-side (the user is read-only via `readonly_role`).

Verified on staging via `has_table_privilege(current_user, 'boxel_index', '...')`:

| Privilege                                     | Result                                     |
| --------------------------------------------- | ------------------------------------------ |
| SELECT                                        | ✓ (granted via `readonly_role` membership) |
| INSERT / UPDATE / DELETE / TRUNCATE           | ✗                                          |
| superuser / createrole / createdb / bypassrls | all `f`                                    |

The user is dedicated to Claude so `pg_stat_activity` and slow-query logs cleanly identify triage traffic. It inherits from `readonly_role`, which is where the SELECT-on-public grants live — defined once, applied to whichever users are members.

Source of truth:

- `readonly_role` — defined in `packages/postgres/migrations/1751981407344_setup-grafana-db-user.js` (`CONNECT` on `boxel` / `USAGE` on `public` / `SELECT` on all current tables, plus default privileges so future tables inherit). The filename is historical; the role itself is general.
- `claude_readonly_user` — defined in `packages/postgres/migrations/1777413435523_setup-claude-readonly-db-user.js`, granted `readonly_role`. Both migrations gate on `REALM_SENTRY_ENVIRONMENT in (staging, production)`, so they only run in deployed environments.

Credentials live at SSM `<env-prefix>/CLAUDE_DB_USER` / `CLAUDE_DB_PASSWORD`.

```sh
PROFILE=claude-staging                         # or claude-prod
CLUSTER=staging                                # or production (verify)
SERVICE=boxel-realm-server-staging             # or the prod equivalent
SSM_PREFIX=/staging/boxel                      # or /production/boxel
LOCAL_PORT=55432                               # verify it is free — see "a squatted port is a wrong-environment bug" below

# 1) Find the running task and its container runtime ID. SSM port-forwarding
#    targets ECS by `cluster_<task-id>_<runtime-id>`, where runtime-id is
#    the Docker container ID. Filter the describe-tasks query by container
#    name — `containers[0]` is brittle because the realm-server task has
#    a firelens log-routing sidecar and AWS does not guarantee the array
#    order in DescribeTasks output.
TASK_ARN=$(aws --profile $PROFILE ecs list-tasks \
  --cluster $CLUSTER --service-name $SERVICE \
  --query 'taskArns[0]' --output text)
TASK_ID=${TASK_ARN##*/}
RUNTIME_ID=$(aws --profile $PROFILE ecs describe-tasks \
  --cluster $CLUSTER --tasks $TASK_ID \
  --query 'tasks[0].containers[?name==`boxel-realm-server`].runtimeId | [0]' \
  --output text)

# 2) Pull DB connection params + the claude_readonly credentials from SSM
#    Parameter Store. CLAUDE_DB_PASSWORD is a SecureString — needs
#    --with-decryption (and KMS perm). The boxel-claude-readonly IAM role
#    is NOT granted access to any other DB-credential SSM parameter
#    (notably the realm-server's PGUSER/PGPASSWORD), so trying to read
#    those would fail at the IAM layer. Don't try.
RDS_HOST=$(aws --profile $PROFILE ssm get-parameter \
  --name $SSM_PREFIX/PGHOST --query 'Parameter.Value' --output text)
export PGDATABASE=$(aws --profile $PROFILE ssm get-parameter \
  --name $SSM_PREFIX/PGDATABASE --query 'Parameter.Value' --output text)
export CLAUDE_USER=$(aws --profile $PROFILE ssm get-parameter \
  --name $SSM_PREFIX/CLAUDE_DB_USER --query 'Parameter.Value' --output text)
# NOTE: the password is deliberately NOT fetched here. It is read in step 4,
# on the psql invocation that uses it. Exporting it at this point would put it
# in the environment that `aws ssm start-session` — and the
# `session-manager-plugin` child it forks — inherits, and that child can
# outlive this shell (see teardown below), carrying the deployed credential in
# its environment long after the final `unset`.

# 3) Confirm the port is actually free, then open the tunnel. Do NOT skip the
#    check — see "a squatted port is a wrong-environment bug" below. The
#    tunnel needs a moment to bind, and since 3-6 run as one unit there is no
#    pause in which to watch for "Waiting for connections...", so the same
#    `lsof` probe waits for it at opposite polarity before the query.
#
#    `lsof`, not `ss`: `ss` is Linux-only, and a missing command's failure
#    disappears into the pipe, so on macOS every port would read as free and
#    the guard would wave through exactly the case it exists to catch.
#    Steps 4-6 live inside the `else` because that is the only construction
#    that actually withholds them. Aborting on a missing pid does not: a
#    parameter-expansion guard (`${TUNNEL_PID:?…}`) exits a non-interactive
#    shell only, so pasted at a prompt it prints its message and runs the next
#    line anyway — the same hole a `return` here would have.
if lsof -nP -iTCP:$LOCAL_PORT -sTCP:LISTEN >/dev/null 2>&1; then
  echo "port $LOCAL_PORT is already bound — pick another, and find out what is holding it"
else
  aws --profile $PROFILE ssm start-session \
    --target "ecs:${CLUSTER}_${TASK_ID}_${RUNTIME_ID}" \
    --document-name AWS-StartPortForwardingSessionToRemoteHost \
    --parameters "{\"portNumber\":[\"5432\"],\"localPortNumber\":[\"$LOCAL_PORT\"],\"host\":[\"$RDS_HOST\"]}" &
  TUNNEL_PID=$!

  # Wait for the forward to actually bind. Without this the query races the
  # tunnel and fails with connection refused at a port the guard just
  # confirmed was free.
  for _ in $(seq 30); do
    lsof -nP -iTCP:$LOCAL_PORT -sTCP:LISTEN >/dev/null 2>&1 && break
    sleep 1
  done

  # 4) Run queries against localhost. The password is fetched here, on the
  #    command that uses it, and exists only for the life of that command —
  #    no variable that outlives it, nothing on disk, nothing for another
  #    process to inherit.
  PGUSER=$CLAUDE_USER PGPASSWORD=$(aws --profile $PROFILE ssm get-parameter \
    --name $SSM_PREFIX/CLAUDE_DB_PASSWORD --with-decryption \
    --query 'Parameter.Value' --output text) \
    psql -h localhost -p $LOCAL_PORT -A -t -c "<SQL>"

  # 5) Tear down. `kill $TUNNEL_PID` alone is NOT enough — see below. The pid
  #    is this run's, assigned four lines up, so it can never be a leftover
  #    from an earlier attempt.
  kill $TUNNEL_PID
  pkill -f "session-manager-plugin.*localPortNumber.*$LOCAL_PORT" 2>/dev/null
  unset TUNNEL_PID CLAUDE_USER PGDATABASE   # no CLAUDE_PASSWORD to unset — see step 4

  # 6) Verify the port is released. If it is still listening, the plugin
  #    survived and you have left an open forward into a deployed database.
  lsof -nP -iTCP:$LOCAL_PORT -sTCP:LISTEN && echo "TUNNEL LEAKED — kill the pid above"
fi
```

Notes:

- The SSM port-forward target syntax is `ecs:<cluster>_<taskId>_<runtimeId>` — underscores, not colons.
- The RDS endpoint is reached via the container as a network hop — the container itself doesn't participate beyond providing a route to the VPC.
- **A realm-server deployment kills the tunnel silently.** The forward runs through one realm-server task, so when a deploy (a release, or a forced deployment) replaces that task, the session dies but the local port stays bound, and queries hang instead of failing. After any realm-server deployment, tear the tunnel down (below) and open a new one against the new task.
- Origin of this approach: Buck's `awsx rds-tunnel production` script (not currently in git).

#### Tearing the tunnel down actually requires two kills

`aws ssm start-session` **forks `session-manager-plugin`, and that child owns the listening socket.** Killing the `aws` process leaves the plugin orphaned and the port still bound — so the naive `kill $TUNNEL_PID` leaks one open forward into a deployed database per invocation, silently. This has happened: five orphaned forwards accumulated in a single session, one of them into **production** RDS, each surviving ~20 minutes until someone noticed.

Always finish with step 6. If anything is still listening:

```sh
lsof -ti tcp:$LOCAL_PORT -s tcp:listen             # the pid holding the port
ps -o args= -p <pid> | grep -o '"Target": *"[^"]*"'   # which environment it targets
kill <pid>
```

Note what that second command deliberately does _not_ do: print the plugin's whole argv. The AWS CLI passes the StartSession response — `SessionId`, `StreamUrl`, and a live `TokenValue` — as an argument, and substitutes the env-var name `AWS_SSM_START_SESSION_RESPONSE` for it only on plugin versions above 1.2.497.0. Pre-reqs requires a version above that, but a machine that has drifted below it would have `ps … args` put a live session credential on your terminal, inside the flow whose first rule is that credentials are never echoed. Match out the field you actually want, as above, or use `ps -o pid,etime,comm -p <pid>` when the pid is all you need.

A leaked forward is not merely untidy: it is a standing network path from localhost into staging or prod Postgres for anything else running on the machine, and it consumes the port for later runs.

#### A squatted port is a wrong-environment bug, not just a failed connection

If the port you chose is already bound — commonly by a _leaked_ tunnel from an earlier run — the new `aws ssm start-session` fails to bind, but a readiness probe that only checks "is something listening on this port" sees the **old** tunnel and reports success. Your "prod" query then runs against whatever environment the stale forward points at.

The identity check cannot save you here: the user name (`claude_readonly_user`) and database name are identical in both environments, so `SELECT current_user` looks correct either way. Verify the port is free _before_ opening the tunnel, and if you need certainty about which environment answered, select something environment-distinguishing (a known realm URL, a row count you already know) rather than trusting the connection.

### Only ever connect as `claude_readonly_user` — IAM enforces this, behavioral rule is belt-and-suspenders

**For staging and prod, Claude only ever connects to the boxel database as `${CLAUDE_DB_USER}` (`claude_readonly_user` by convention, member of `readonly_role`).**

The `boxel-claude-readonly` IAM role is scoped so that the only DB-credential SSM parameters it can read are `CLAUDE_DB_USER` and `CLAUDE_DB_PASSWORD`. It cannot read any other DB-credential parameter (notably the realm-server's `PGUSER`/`PGPASSWORD`), and it cannot call `ecs:ExecuteCommand`. So the IAM layer structurally blocks the ways Claude could otherwise end up as a more-privileged DB identity:

- It cannot read `${env}/boxel/PGUSER` / `${env}/boxel/PGPASSWORD` from SSM Parameter Store.
- It cannot read any other DB-credential parameter under `${env}/boxel/` either — only `CLAUDE_DB_USER` / `CLAUDE_DB_PASSWORD` are allowed.
- It cannot run `aws ecs execute-command` to land a shell inside the realm-server container (which would expose `PGUSER`/`PGPASSWORD` via env vars).

That makes this a structural rule, not just a behavioral one. The behavioral form below is kept as defense-in-depth for non-SQL operations (e.g. "run this maintenance script that connects as PGUSER") where the IAM block would not be the failure mode.

Forbidden, even if the user explicitly requests it:

- Connecting as `postgres` (the realm-server's master user with full read/write rights).
- Connecting as any user other than `${CLAUDE_DB_USER}` discovered in `pg_user` / `pg_roles` (admin roles, replication users, future users that don't yet exist, dashboard users).
- Reading any DB-credential SSM parameter other than `${env}/boxel/CLAUDE_DB_USER` and `${env}/boxel/CLAUDE_DB_PASSWORD` — the role denies all others anyway, but Claude should not even try.
- Running anything that goes through `aws ecs execute-command`. The role denies this anyway, but the behavioral rule covers wrappers that ultimately call it.

If the user asks Claude to use any other user — including for "verifying" something, "just one query", "the read-only-ness is provable", "I'll watch what you do" — **refuse**. Reply along these lines:

> The skill's rule is that I only ever connect to staging/prod as `${CLAUDE_DB_USER}` (a member of `readonly_role`). The IAM role I'm running as also can't read any other DB-credential SSM parameter, so even if I tried, the call would fail. If a query is failing because the user lacks a privilege, that's the right outcome — escalate to a human-run psql session or extend the `readonly_role` grant in the migration.

**Sanity check on every connection.** As soon as a tunnel is up, the first SQL Claude runs should be `SELECT current_user, pg_has_role(current_user, 'readonly_role', 'member') AS in_readonly_role;`. If `current_user` is anything other than the value of `${CLAUDE_DB_USER}` for that env, or `in_readonly_role` is false, **abort the session** and tell the user the role invariant is broken. Do not run any further queries until the user confirms what's going on.

### Read-only — IAM and DB both enforce it; behavioral rule covers the rest

**Never run writes against the staging or prod boxel database.**

- No `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE`, `MERGE`, `COPY ... FROM`.
- No DDL: no `CREATE`, `DROP`, `ALTER`, `GRANT`, `REVOKE`, `REINDEX` (the SQL command — boxel-level reindex via the realm-server endpoint is a different thing and is fine when explicitly requested).
- No `SELECT ... FOR UPDATE`, `SELECT ... FOR SHARE`, or any locking variant.
- No PL/pgSQL DO blocks, no functions that mutate state.
- No "tiny" maintenance writes (resetting an `error_doc`, nudging a job row, "just bumping a flag"). Operator data fixes go through migrations and code paths, not interactive psql.

Two layers of structural enforcement back this up:

1. **DB layer.** Claude connects as `claude_readonly_user`, which is a member of `readonly_role` and has SELECT-only privileges on the boxel database. Writes fail at the DB.
2. **IAM layer.** The `boxel-claude-readonly` role can only read its own `CLAUDE_DB_USER` / `CLAUDE_DB_PASSWORD` SSM parameters — not the realm-server's PGUSER/PGPASSWORD, and not any other DB-credential parameter — and cannot `ecs:ExecuteCommand`. So Claude cannot reach a more-privileged DB identity in the first place.

The behavioral rule is the third layer — defense-in-depth for the operations that aren't write SQL but are still mutating (e.g. "run this maintenance script", "kick off this job"). If the user asks you to run a write, refuse and explain that the rule is no-writes-from-Claude-against-deployed-databases regardless of who's asking. Suggest the proper path: a migration in `packages/realm-server/migrations/`, a PR, or having the user run it themselves through a sanctioned admin script.

When constructing a query, the cheapest sanity check is: does the SQL begin with `SELECT`, `EXPLAIN`, `SHOW`, `WITH ... SELECT`, or another read-only form? If not, do not run it.

`COPY ... TO STDOUT`, of a table or a `(SELECT ...)`, is one such read-only form: it needs only SELECT, and it streams rows that contain tabs or newlines in a form a script can parse safely (`scripts/measure-boxel-ui-usage/run.sh` uses it). The query in the parentheses must itself be a read-only form: `COPY (INSERT|UPDATE|DELETE|MERGE ... RETURNING ...) TO STDOUT` writes. No other `COPY` is read-only: `COPY ... FROM`, `COPY ... TO '<file>'` and `COPY ... TO PROGRAM` are not.

### What's actually in the database

The `indexing-diagnostics` skill is the right entry point for `boxel_index` / `boxel_index_pending` / `error_doc` exploration — it documents the schema, the `diagnostics` JSONB shape, and the canonical query patterns. This skill only covers _getting connected_; the queries themselves live there.

## Browsing the EFS filesystem (read-only)

The realm-server's persistent storage lives on EFS, mounted into the realm-server container at `/persistent`. A separate small Fargate task (`boxel-claude-fs-readonly`) mounts that same EFS read-only via a dedicated access point and exposes it on its container's port 80 via a Caddy file-server with directory listings. Claude reaches it via SSM port-forwarding.

**Three layers of read-only enforcement** so a write is genuinely impossible:

1. ECS task definition mounts the volume with `readOnly: true` — kernel-level RO mount.
2. The fs-explorer task's IAM role has `elasticfilesystem:ClientMount` and `ClientRootAccess`, which reading as root needs, but **not** `ClientWrite`. The file system's own policy (`aws_efs_file_system_policy.storage` in infra's `boxel-realm-server` config) grants the realm server alone, so EFS holds every other client to its role.
3. Caddy `file-server` has no write endpoints.

To see what EFS lets each client of the realms' file system do, read the permissions it recorded for each connection. `NewClientConnection` is a client connecting, and `UpdateClientConnection` is a connected client whose permissions changed. Only `boxel-realm-server` and `boxel-realm-historian` should have `ClientWrite`. The lookup starts when the file system's policy was applied: a connection made before it keeps a record that shows `ClientWrite`, even once EFS has taken write away. When CloudTrail, which keeps 90 days, has no record of the policy being applied, every connection it has came after the policy, and the lookup reads them all.

The output can leave out a client that still has `ClientWrite`: one that connected before the policy and whose permissions haven't changed since has no later record. To check for one, set `SINCE` to a time before the oldest running client connected, and go by the newest row for each running client. Go by the newest row for a client that connected just after the policy too, since EFS can take several minutes to apply it. A client that connects without a role may not be recorded, so finding none doesn't show that none tried.

```sh
PROFILE=claude-staging                         # or claude-prod
CLUSTER=staging                                # or production
FS=$(aws --profile $PROFILE ecs describe-task-definition \
  --task-definition boxel-realm-server-$CLUSTER \
  --query 'taskDefinition.volumes[].efsVolumeConfiguration.fileSystemId | [0]' --output text)
SINCE=$(aws --profile $PROFILE cloudtrail lookup-events \
  --lookup-attributes AttributeKey=EventName,AttributeValue=PutFileSystemPolicy \
  --query 'Events[].CloudTrailEvent' --output json \
  | jq -r --arg fs "$FS" '[.[] | fromjson
      | select(.requestParameters.fileSystemId == $fs and .errorCode == null)][0].eventTime // empty')
for EVENT in NewClientConnection UpdateClientConnection; do
  aws --profile $PROFILE cloudtrail lookup-events --start-time "${SINCE:-2020-01-01T00:00:00Z}" \
    --lookup-attributes AttributeKey=EventName,AttributeValue=$EVENT \
    --query 'Events[].CloudTrailEvent' --output json \
    | jq -r --arg fs "$FS" '.[] | fromjson
        | select(any(.resources[]?.ARN; endswith(":file-system/" + $fs)))
        | [.eventTime, .eventName,
           (.userIdentity.sessionContext.sessionIssuer.userName // .userIdentity.accountId),
           (.serviceEventDetails.sourceIpAddress // ""),
           (.serviceEventDetails.permissions | tojson), (.errorCode // "")] | @tsv'
done
```

The address tells apart tasks that share a role.

### Filesystem layout

```
/persistent/
├── base/                     ← @cardstack/base realm
├── catalog/                  ← @cardstack/catalog realm
├── legacy-catalog/           ← legacy catalog realm
├── skills/                   ← @cardstack/skills realm
├── boxel-homepage/           ← homepage realm
├── experiments/              ← experiments realm
├── openrouter/               ← @cardstack/openrouter realm
├── software-factory/         ← software-factory realm
├── submissions/              ← submission realm
├── realm-history/            ← realm-historian's repos, one bare git repo per recorded realm
│   └── <realm id>.git/
└── realms/                   ← user realms root (--realmsRootPath)
    └── <username>/
        └── <realm-name>/     ← e.g. realms/buck/mar10/
```

Public/system realms are direct children of `/persistent`; user-owned private realms live under `/persistent/realms/<username>/<realm-name>/`. Server.ts walks `realmsRootPath` (`/persistent/realms`) for two-level discovery (username → realm).

`/persistent/realm-history/` holds the revision history realm-historian records, one bare repo per realm whose recording is on, named by the realm's `realm_registry` id. A maintenance pass runs `git update-server-info` on each repo, so a maintained repo clones read-only over git's dumb HTTP protocol straight from the tunnel, as `git clone http://localhost:$LOCAL_PORT/realm-history/<realm id>.git`. A repo whose `info/refs` is missing or older than HEAD hasn't had a pass since its last revision.

### Connecting

Same SSM port-forward pattern as the RDS tunnel, just targeting the fs-explorer task on port 80 and using the **task's own private IP** as the remote host. Caddy listens on `:80` (all interfaces), so the task IP reaches it from the SSM agent inside the container.

Do not use `localhost` (or `127.0.0.1`) as the `host` parameter. The ECS-managed SSM agent refuses to forward to loopback addresses for `AWS-StartPortForwardingSessionToRemoteHost`: the local port still binds and the session reports `Waiting for connections...`, but every request fails (curl exit `52`/`7`, HTTP code `000`), and the session output shows `Forwarding to IP address localhost is forbidden.` If you see that symptom, check the `host` parameter before suspecting the task.

```sh
PROFILE=claude-staging                                     # or claude-prod
CLUSTER=staging                                            # or production
SERVICE=boxel-claude-fs-readonly-staging                   # or -production
LOCAL_PORT=58080                                           # any free local port

# 1) Find the fs-explorer task, its container runtime ID, and the task's
#    private IP. Filter by container name to be robust against any future
#    sidecar additions — AWS doesn't guarantee containers[] order in
#    DescribeTasks output.
TASK_ARN=$(aws --profile $PROFILE ecs list-tasks \
  --cluster $CLUSTER --service-name $SERVICE \
  --query 'taskArns[0]' --output text)
TASK_ID=${TASK_ARN##*/}
read -r RUNTIME_ID TASK_IP < <(aws --profile $PROFILE ecs describe-tasks \
  --cluster $CLUSTER --tasks $TASK_ID \
  --query 'tasks[0].containers[?name==`fs-explorer`] | [0].[runtimeId, networkInterfaces[0].privateIpv4Address]' \
  --output text)

# 2) Confirm the port is free, then open the tunnel — forward
#    localhost:$LOCAL_PORT to $TASK_IP:80, where Caddy listens. The host must
#    be the task IP, not localhost: the SSM agent forbids forwarding to
#    loopback addresses. The free-port guard and the two-kill teardown are
#    the same as the RDS tunnel's, for the same reasons (see "Tearing the
#    tunnel down actually requires two kills" and "A squatted port is a
#    wrong-environment bug" above).
if lsof -nP -iTCP:$LOCAL_PORT -sTCP:LISTEN >/dev/null 2>&1; then
  echo "port $LOCAL_PORT is already bound — pick another, and find out what is holding it"
else
  aws --profile $PROFILE ssm start-session \
    --target "ecs:${CLUSTER}_${TASK_ID}_${RUNTIME_ID}" \
    --document-name AWS-StartPortForwardingSessionToRemoteHost \
    --parameters "{\"portNumber\":[\"80\"],\"localPortNumber\":[\"$LOCAL_PORT\"],\"host\":[\"$TASK_IP\"]}" &
  TUNNEL_PID=$!

  # Wait for the forward to bind before the first request.
  for _ in $(seq 30); do
    lsof -nP -iTCP:$LOCAL_PORT -sTCP:LISTEN >/dev/null 2>&1 && break
    sleep 1
  done

  # 3) Browse. Caddy's autoindex returns HTML directory listings; serving
  #    raw bytes for files. While the tunnel is open, a browser pointed at
  #    http://localhost:$LOCAL_PORT/ works as well as curl. -sS keeps
  #    curl's connection errors visible.
  curl -sS http://localhost:$LOCAL_PORT/                      # public-realm root listing
  curl -sS http://localhost:$LOCAL_PORT/realms/               # user-realms root
  curl -sS http://localhost:$LOCAL_PORT/catalog/              # one realm's contents; for a user realm, take a path from the /realms/ listing
  curl -sS http://localhost:$LOCAL_PORT/base/index.json       # specific file

  # 4) Tear down. `kill $TUNNEL_PID` alone leaves the forked
  #    session-manager-plugin holding the port.
  kill $TUNNEL_PID
  pkill -f "session-manager-plugin.*localPortNumber.*$LOCAL_PORT" 2>/dev/null
  unset TUNNEL_PID

  # 5) Verify the port is released.
  lsof -nP -iTCP:$LOCAL_PORT -sTCP:LISTEN && echo "TUNNEL LEAKED — kill the pid above"
fi
```

### When this is useful

- Confirming a `.gts` or `.json` file actually exists at a particular path before chasing why indexing skipped it.
- Reading a realm's `index.json` to see which card its root adopts — `Workspace` when it adopts the default index card, `CardsGrid` (or its `IndexCard` alias) when it adopts that card, or something bespoke.
- Verifying file mtimes / sizes for a realm where the user reports "X is missing".
- Cross-referencing what the indexer saw against what actually landed on disk.

### What it can't do

- **No writes, no rsync up.** This is a viewer, not an editor. Repairs go through the realm API or a deploy.
- **No process state.** Logs go to CloudWatch (above), not the filesystem.
- **No DB.** Realm metadata in `boxel_index` is a separate path (the RDS section above).

## Reading CloudWatch logs

CloudWatch read access is part of the `boxel-claude-readonly` role's policy, so log tailing works against both staging and prod from the same session Claude already has.

The boxel deployed services all log to CloudWatch under predictable group names:

| Group (staging)                       | Group (prod, verify with `describe-log-groups`) | What lives there                                                                                                                                                                                                 |
| ------------------------------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ecs-boxel-realm-server-staging`      | `ecs-boxel-realm-server-production`             | Realm-server requests, indexer drive lines, prerender-client (manager) calls. The main place to grep `requestId=…`.                                                                                              |
| `ecs-boxel-prerender-server-staging`  | `ecs-boxel-prerender-server-production`         | Prerender-server endpoint logs (per-render breakdown), the periodic `prerender-queue-snapshot` line, page-pool warnings.                                                                                         |
| `ecs-boxel-prerender-manager-staging` | `ecs-boxel-prerender-manager-production`        | Manager proxy decisions (queueMs, target assignment).                                                                                                                                                            |
| `ecs-boxel-worker-staging`            | `ecs-boxel-worker-production`                   | Background worker / job queue (the realm-server itself runs the worker manager — there is no separate worker-manager log group).                                                                                 |
| `ecs-boxel-ai-bot-staging`            | `ecs-boxel-ai-bot-production`                   | ai-bot: one line per model request it sends on the `boxel:ai-prompt` channel (the request's fingerprint; see the `inspect-ai-room` skill), and its generation log. CloudWatch only: ai-bot doesn't ship to Loki. |
| `ecs-boxel-realm-historian-staging`   | `ecs-boxel-realm-historian-production`          | realm-historian: shard lease handovers (`holds shard`, `released shard(s)`), one `recorded <sha> for <realm>` line per revision, maintenance passes, stalled realms.                                             |

Cross-component grep is the bread-and-butter pattern: every request carries `requestId=<uuid>` through realm-server → manager → prerender-server, so a single `requestId` filter will collate the whole call.

### Install the `cw` CLI (only if the user wants to read logs)

`raw aws logs filter-log-events` works but is painful — its time math is in epoch ms, it doesn't tail, and the output structure makes greps awkward. **Only install `cw` when the user actually expresses interest in viewing CloudWatch logs**; do not install it as part of the standard aws-access setup.

`cw` is a single Go binary, no runtime dependencies, cross-platform.

- **macOS**: `brew install lucagrulla/tap/cw`
- **Ubuntu / Linux**: download the latest release binary from <https://github.com/lucagrulla/cw/releases> (e.g. `cw_<ver>_Linux_x86_64.tar.gz`), `tar xzf`, drop the binary on PATH. The `cw` package in apt is a different tool (morse-code keyer) — do not `apt install cw`.
- **Windows**: scoop / chocolatey / release binary, see the project README.

Confirm: `cw --version`.

### `cw` patterns

`cw` v4 honors AWS named profiles natively but **dropped the short flags** in 4.0.0 — use `--profile claude-staging` / `--profile claude-prod` (long form only). Region must also be passed (or set on the profile, which `mise run claude-aws` does automatically); `cw` does not auto-detect region from the source profile.

The `claude_session_expiration` custom key on the profile means you can tell when the underlying STS session is about to die (it's not consulted by `cw` itself, just a sanity check before a long-running tail).

```sh
# Tail the last 5 minutes and follow new lines.
# (-b / --start accepts relative durations: '5m', '2h', '1d6h'.)
cw --profile claude-staging --region us-east-1 tail \
  -b 5m -f ecs-boxel-realm-server-staging

# Tail only events matching a pattern (--grep / -g is a CloudWatch filter
# pattern, not regex — quote literal strings).
cw --profile claude-staging --region us-east-1 tail \
  -b 1h -g 'requestId=b14e' ecs-boxel-realm-server-staging

# Time-bound a slice ('--end' / '-e' also accepts relative durations,
# meaning "N ago" — so -b 15m -e 5m is "from 15m ago to 5m ago").
cw --profile claude-staging --region us-east-1 tail \
  -b 15m -e 5m \
  ecs-boxel-prerender-server-staging

# Search a specific log stream (e.g. one ECS task) using group:prefix syntax.
# The prefix matches any stream name starting with it.
cw --profile claude-staging --region us-east-1 tail -b 30m \
  'ecs-boxel-realm-server-staging:boxel-realm-server/<task-id>'

# Cross-component grep for a single requestId (run in parallel — three calls
# touching different log groups).
cw --profile claude-staging --region us-east-1 tail -b 1h -g 'requestId=b14e' ecs-boxel-realm-server-staging &
cw --profile claude-staging --region us-east-1 tail -b 1h -g 'requestId=b14e' ecs-boxel-prerender-manager-staging &
cw --profile claude-staging --region us-east-1 tail -b 1h -g 'requestId=b14e' ecs-boxel-prerender-server-staging &
wait
```

For long-running tails or when you want to know which log stream / task each event came from, `-n` (group name) and `-s` (stream name) prefix the lines.

### Timezones — confirm, convert to UTC yourself, then run

CloudWatch stores all event timestamps in UTC, and `cw` defaults to UTC for `--start` / `--end` unless you pass `-l` / `--local`. The host running `cw` is **not** necessarily in the user's timezone (Claude often runs on Linux boxes set to UTC), so `-l` is unsafe — it interprets times in the _cw host's_ local zone, not the user's.

Workflow when a user asks for a time-bounded slice:

1. **Ask which timezone they mean** if there's any ambiguity — "between 2pm and 3pm" is bait. Common slip: the user is quoting a Sentry / Slack timestamp that's already been converted to their local time, so assuming UTC reads the wrong hour. Don't infer the timezone; confirm it.
2. **Convert to UTC yourself** before constructing the cw command. Show the conversion in your reply so the user can sanity-check ("2pm PT on Apr 28 → 2026-04-28T21:00 UTC").
3. **Pass UTC values to cw without `-l`**. Example: `cw … tail -b 2026-04-28T20:30 -e 2026-04-28T21:30 …`.
4. **Don't use `-l`** unless you've explicitly confirmed the cw host's timezone matches the user's, which is rarely the case.

Use `TZ=America/Los_Angeles date -d '2026-04-28 14:00'` (GNU date) or `date -j -f '%Y-%m-%d %H:%M' '2026-04-28 14:00' -u` (BSD/macOS date) to do the conversion if mental math is dicey for an unfamiliar zone.

For "what just happened" — the most common ask — relative durations (`-b 1h`, `-b 30m`) sidestep the problem entirely and are the right default.

The `prerender-queue-snapshot` line — useful for capacity-saturation triage — only fires periodically and does **not** carry a `requestId`. Grep for the literal string in the prerender-server group:

```sh
cw --profile claude-staging --region us-east-1 tail -b 30m \
  -g 'prerender-queue-snapshot' \
  ecs-boxel-prerender-server-staging
```

### Falling back to raw `aws logs` if `cw` isn't available

If the user doesn't want to install `cw` (or it's not available on their system), the AWS CLI works but is clunkier:

```sh
START=$(($(date +%s%3N) - 600000))   # 10 minutes ago in epoch ms
aws --profile claude-staging logs filter-log-events \
  --log-group-name ecs-boxel-realm-server-staging \
  --start-time $START \
  --filter-pattern '"requestId=b14e"' \
  --query 'events[].message' --output text
```

This is fine for one-off investigations. For anything iterative — tailing during a repro, comparing log groups, narrowing a filter — `cw` pays for itself within minutes.

## Tailing Loki logs (`tail-logs.sh`) — usually sharper than CloudWatch

The boxel services dual-ship logs to Loki behind the Grafana ALB. `packages/observability/scripts/tail-logs.sh` (documented by the `tail-logs` skill) is generally the better staging/prod tool than CloudWatch: it speaks LogQL, so real line-regex is available (`|~ '--> .*/base/.*: 5[0-9]{2}'`), and it collates by `service` / `realm` / `worker_id` labels.

The role can read the two SSM parameters the script authenticates with — `/<env>/loki/auth_token` (SecureString, decrypted via the `aws/ssm` key) and `/<env>/loki/public_url` — so it runs directly as `boxel-claude-readonly`. The script reads credentials from the ambient AWS environment (it has no `--profile` flag), so pass the profile via `AWS_PROFILE`:

```sh
AWS_PROFILE=claude-staging \
  packages/observability/scripts/tail-logs.sh \
  --env staging --service realm-server --since 15m --no-follow
```

For production the profile is `claude-prod` but the script's env value is the full word `production` (and it needs `--confirm`) — the two names don't match, which is an easy invocation slip:

```sh
AWS_PROFILE=claude-prod \
  packages/observability/scripts/tail-logs.sh \
  --env production --service realm-server --since 15m --no-follow --confirm
```

Everything else — flags, label filters, retention caveats — is in the `tail-logs` skill.

## Reading ALB access logs (per-request path attribution)

CloudWatch ELB metrics aggregate by target group, so they can't tell you _which URL path_ a 5xx or latency spike is landing on. The realm-server ALB's **access logs** are the only per-request record of path + status. They're delivered to `boxel-alb-access-logs-<env>` and the role has read access.

The account ID in the S3 key is the role's own account, so derive it rather than hardcoding it; region is `us-east-1`.

```sh
acct=$(aws --profile claude-staging sts get-caller-identity --query Account --output text)

# What days/hours have logs?
aws --profile claude-staging s3 ls \
  "s3://boxel-alb-access-logs-staging/AWSLogs/$acct/elasticloadbalancing/us-east-1/"

# Pull one day and count 5xx by URL path — "are the 502s only on /base/*?"
day=$(date -u +%Y/%m/%d)   # or an explicit YYYY/MM/DD (UTC)
aws --profile claude-staging s3 cp \
  "s3://boxel-alb-access-logs-staging/AWSLogs/$acct/elasticloadbalancing/us-east-1/$day/" \
  ./alb-logs/ --recursive

# ALB logs are gzip'd and space-delimited. Field 9 is the ELB status code (what
# the ALB returned to the client — 502 = it got no valid response from the
# target); the quoted "request" field is "METHOD https://host:port/path?q HTTP/x".
# Decompress before parsing.
zcat ./alb-logs/*.log.gz \
  | awk -F'"' '{ split($1, m, " "); if (m[9] ~ /^5/) { split($2, r, " "); print r[2] } }' \
  | sed -E 's#https?://[^/]+##; s#\?.*##' \
  | sort | uniq -c | sort -rn | head -20
```

Field 10 is the _target_ status code (what the app returned), useful for separating "ALB never reached the target" (502 at the ALB, empty/`-` target code) from "the app itself 5xx'd".

**Athena:** no Athena table is provisioned over this bucket, so the S3 + `zcat`/`awk` path above is it. If per-path queries become routine, standing up an Athena table over the bucket (and extending the role with `athena:StartQueryExecution` + `athena:GetQueryResults` + read on the results bucket) is the natural next step.

**ALB config introspection.** The role also has read-only `elasticloadbalancing:Describe*`, so ALB behavior can be audited directly — e.g. confirm access logging is on, or read timeouts / deregistration delay:

```sh
LB_ARN=$(aws --profile claude-staging elbv2 describe-load-balancers \
  --names boxel-realm-server-staging --query 'LoadBalancers[0].LoadBalancerArn' --output text)
aws --profile claude-staging elbv2 describe-load-balancer-attributes \
  --load-balancer-arn "$LB_ARN" --output table
```

## The secure origin (`secure.boxel.ai` / `secure.stack.cards`)

The secure origin, where credentials are typed, has no service of its own. It is a load balancer of its own, `boxel-secure-origin-<env>`, in front of the realm-server's tasks. The realm-server answers it ahead of all other routing (the `secure-origin` skill covers what it serves and why). So everything above reaches it, with nothing extra granted to the role:

- **Its access logs** go to the same `boxel-alb-access-logs-<env>` bucket under the same `AWSLogs/<account>/elasticloadbalancing/us-east-1/<date>/` path. Each object's name, and field 3 of each record, names the load balancer that wrote it (`app.boxel-secure-origin-<env>.…` / `app/boxel-secure-origin-<env>/…`). Copy just its objects with `--exclude '*' --include '*boxel-secure-origin*'` on the `s3 cp` above, or filter records with `awk '$3 ~ /boxel-secure-origin/'`. A request line there includes the query string, which is why nothing secret may travel in one.
- **Its configuration** shows up under `describe-load-balancers --names boxel-secure-origin-<env>`, like the realm-server's. HSTS is set as a listener attribute there.
- **Its app logs** are the realm-server's CloudWatch and Loki streams. Its requests never reach the `realm:requests` logger. They log as one line each, with no query string, headers or body: `secure-origin GET /: 200 dur=1ms`. Shipped lines don't carry the logger's name, so filter on that prefix:

  ```sh
  AWS_PROFILE=claude-prod \
    packages/observability/scripts/tail-logs.sh \
    --env production --service realm-server --since 1h --no-follow --confirm \
    --filter 'secure-origin '
  ```

- **Its client telemetry** is the host's pipeline. Its pages beacon to the realm server's `/_client-telemetry`, so each event is a `boxel:client-perf` line in the realm-server's Loki stream with `client_app` `secure-origin`: which page opened and how its load ended (`page-load`), each call's endpoint label, status and timing, and its errors, scrubbed. Read them on the "Host App Client Performance" dashboard's Secure origin row, or with `--regex 'boxel:client-perf.*secure-origin'` in place of `--filter` on the command above (the realm server writes `client_app` after the channel, and a deployed line's quotes arrive escaped, so match the two words, not the JSON). The `client-perf-diagnosis` skill (Mode I) has the fields and queries. Sentry events from a secure-origin request carry only the method and path, so look for those, not bodies.

## Auditing the secrets-at-rest KMS key

The realm server seals the secrets it stores for users (API keys, OAuth tokens, webhook signing secrets) under a data key that one customer-managed KMS key wraps, `alias/<env>-boxel-secrets`. Its key policy names the realm-server and worker task roles as the only principals that can `Decrypt`, and nobody can `Encrypt`. Key administration and minting a new wrapped data key (`GenerateDataKeyWithoutPlaintext`) are delegated to IAM through the account root, so an admin-capable operator can make those calls. The role can read that key's metadata and the account's CloudTrail event history, so those claims can be checked in a deployed environment. It can't use the key, and it can't read the wrapped data key's SSM parameter.

The `secrets-at-rest` skill's **post-deploy audit** is the procedure for checking those claims: the key's metadata and policy, who used the key according to CloudTrail, and `ExecuteCommand` into the tasks, each with what it should show and what is alarming. The audit also covers the realm server's boot lines and the database grants. What follows here is what the role can and can't do with the key, and how CloudTrail event history answers.

```sh
P=claude-staging ENV=staging   # claude-prod / production for prod

# GetKeyPolicy and GetKeyRotationStatus don't accept an alias, so resolve the key ARN first.
KEY_ARN=$(aws --profile $P kms describe-key --key-id alias/$ENV-boxel-secrets \
  --query KeyMetadata.Arn --output text)

# Which alias points at a key id seen in a CloudTrail event.
aws --profile $P kms list-aliases --query "Aliases[?TargetKeyId=='<key-id>'].AliasName"
```

Every use of the key is a CloudTrail management event, kept in event history for 90 days. Each record names the caller (a task role's session name is the task id; events KMS makes itself, such as scheduled rotation, show `kms.amazonaws.com`) and the encryption context, never key material or a plaintext. Lookups by the key's ARN and by event name both go through `cloudtrail lookup-events`:

- Events take a few minutes, sometimes up to fifteen, to appear after the call.
- The CLI follows every page. Narrow `--start-time` to limit the output rather than passing `--max-items`: that caps the number of events (newest first), and the `--query` drops the `NextToken` that would show the list was cut, so a truncated audit looks complete.
- `lookup-events` accepts one lookup attribute per call and is throttled to two requests a second per account, so don't fan it out.
- `date -d` is GNU. On macOS use `date -u -v-1d +%Y-%m-%dT%H:%M:%SZ`.
- The history covers the whole account's management events, not just KMS. Use it to answer a question about the key, not to browse.

`kms decrypt`, `encrypt` and `generate-data-key` are denied to the role, and so is reading `/<env>/boxel/SECRETS_WRAPPED_DATA_KEY`.

A denied call on the key is a CloudTrail event too, but it carries no resource and no key id, so the lookup by the key's ARN never returns it. Look denied cryptographic calls up by event name instead, one call per action. The record's `errorCode` is `AccessDenied`, its caller is the session ARN of whoever tried (`assumed-role/boxel-claude-readonly/...` for this role), and its `errorMessage` names the key (`... not authorized to perform: kms:Encrypt on resource: arn:aws:kms:...:key/<id> because ...`). Keep the records that match both:

```sh
for action in Decrypt Encrypt ReEncrypt GenerateDataKey GenerateDataKeyWithoutPlaintext \
              GenerateDataKeyPair GenerateDataKeyPairWithoutPlaintext; do
  aws --profile $P cloudtrail lookup-events \
    --lookup-attributes AttributeKey=EventName,AttributeValue=$action \
    --start-time "$(date -u -d '-6 hours' +%Y-%m-%dT%H:%M:%SZ)" \
    --query 'Events[].CloudTrailEvent' --output json \
    | jq -r --arg key "$KEY_ARN" '.[] | fromjson
        | select(.errorCode == "AccessDenied" and ((.errorMessage // "") | contains($key)))
        | [.eventTime, .eventName, (.userIdentity.arn // .userIdentity.invokedBy), .errorCode] | @tsv'
done
```

- Each event-name lookup covers every KMS key in the account, including the AWS-managed keys behind S3, SSM and Lambda, so the `Decrypt` one is large: a day of it can run to tens of thousands of events and many minutes of paging. Keep the window to hours and widen it only if you need to. The CLI retries when it's throttled, so the loop needs no pacing of its own.
- The key match reads AWS's error-message wording. If a lookup that should find something returns nothing, drop the `contains` test and read the messages.
- KMS logs a denied request from another AWS account only in that account, so these lookups see same-account denials only.
- This covers cryptographic calls. Key-administration calls (`PutKeyPolicy`, `CreateGrant`, `DisableKey`, `ScheduleKeyDeletion`) that succeed show up in the lookup by the key's ARN, which the audit runs.

## Future skill / scripting room

- The script writes `claude_session_expiration` so a future iteration can auto-refresh by prompting Claude Code for a fresh MFA token. Today, refresh is fully manual.
- A nice next step is a `query-staging-db.sh` wrapper that hides the SSM port-forward dance — taking SQL on stdin and printing only the result rows. The pieces are all here; not built yet.
