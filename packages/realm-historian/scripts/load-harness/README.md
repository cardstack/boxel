# Realm history load harness

Production-shaped write load against test realms the harness creates, and the
readings Gate 2 takes from it: recording lag, capture latency, lost writes,
journal insert cost, catch-up after an outage, backfill, reconcile and sweep
cost, repo growth, and EFS I/O. It never targets production: it refuses a
realm server under `boxel.ai`.

It runs from a laptop. Realm writes go over HTTP as a boxel-cli profile,
signed in through the installed CLI's profile manager (`--boxelCli`, the mise
Node 24.17.0 install by default), so no password is handled. Steps that need
the database or the EFS file system run where realm-historian runs, through
`remote.ts`: on staging over ECS Exec into the historian task (`--awsProfile`,
`cardstack-mfa` by default), locally beside the dev stack (`--env local
--realmsRoot <dir>`). Telemetry comes from Loki and CloudWatch
(`--readAwsProfile`, `claude-staging` by default; any profile that can read the
Loki SSM parameters and CloudWatch works).

```
cd packages/realm-historian/scripts/load-harness
node harness.ts <command> [options]
```

Every staging command but `query` and `collect` writes to staging.

## Commands

- `setup --profile <id> --realms 6 --control 1 [--out <dir>]` creates
  `rh-load-<run>-*` realms owned by the profile, seeds each with 20 cards, a
  small log and a 4.8 MB log, and turns recording on for all but the control
  realms. It writes `state.json` in the output directory, which every other
  command takes as `--state`.
- `load --state <file> --duration 30m` drives every realm at once until the
  duration ends, and writes one line per request to `writes-*.jsonl`:
  - autosave editors (`--editors`, `--burstWrites`, `--burstIntervalMs`,
    `--burstGapS`): bursts of card writes the way the host saves while someone
    types;
  - contention (`--contentionEveryS`): a host write and an AI-assistant write
    to one card 20 ms apart, so the first can be superseded;
  - appends (`--appendEveryMs`, `--appendBytes`): `appendLine` to a log below
    the 5 MB size threshold and to one that crosses it;
  - binary replacement (`--binaryEveryS`, `--binaryMB 5,20,50`): an image,
    audio and video file at the file limits;
  - bulk pushes (`--pushEveryS`, `--pushFiles`, `--pushChanged`): `boxel realm
push` of a directory with some files changed.

  Set a rate to 0 to turn its workload off. The control realms get the same
  load without recording, so their write latency is the baseline for the
  journal's cost.

- `scan --state <file> [--files 300 --bytes 2000]` does what a deploy does to
  each recorded test realm: copies files straight into its directory, then
  appends a `scan` event.
- `probe --state <file> --duration 30m [--url <file url> ...]` reads a file
  every `--intervalMs` and times it: realm-serving latency while something
  else loads EFS. It reads the control realms by default.
- `enable --profile <id> --url <realm url> ... [--off]` turns recording on (or
  off) for existing realms, such as the large realms backfill is measured on,
  and records them in a state file `collect` reads.
- `query --name <name>` runs a named SELECT from `queries.sql` in a read-only
  transaction where realm-historian runs: the largest realms, the size
  distribution, the write rate, what holds the visibility horizon back, the
  backlog, the journal's size.
- `collect --state <file> --from <iso> --to <iso> [--efs <fs id>]
[--targetGroup <tg> --loadBalancer <lb>]` reads the window back into
  `results-*.json`: the `revision`, `sample`, `maintenance`, `sweep`,
  `reconcile` and `background` records on `boxel:realm-history`, the
  `boxel:change-journal` insert timings, recording lag as committer date minus
  author date from each repo, each repo's size and object counts, and the EFS
  and load balancer metrics.
- `teardown --state <file>` removes the test realms, which removes their
  history too.

## What each reading means

- **Recording lag.** The spec's lag is from a revision's last write to its
  commit: committer date minus author date (`lagAfterLastWriteMs`). The
  `revision` records' `lagMs` is from the group's first write, so it also
  holds the coalescing window: up to the 30 s maximum age for a burst that
  never goes quiet.
- **Lost writes.** `supersededPaths` over `writes`, live and during catch-up.
  The contention workload is what produces them.
- **Journal insert cost.** `journalInsert.writtenMs` from the realm server's
  own timing, and the recorded realms' write latency against the control
  realms' in `writes-*.jsonl`, end to end from the client.
- **Catch-up.** Stop the historian while `load` runs, start it again, and read
  the `sample` and `backlog` records (or the `backlog` query) until the backlog
  is zero.
- **EFS.** Both staging and production run the realm server's file system in
  Elastic throughput mode, which has no burst credits. The readings are the
  I/O bytes history adds, which Elastic bills per GB, and realm-serving
  latency while history's I/O runs.

## Staging names

- Cluster `staging`; historian service `boxel-realm-historian-staging`,
  container `boxel-realm-historian`.
- The EFS file system ID for `--efs`:
  `aws efs describe-file-systems --query 'FileSystems[].[FileSystemId,Name]'`.
- The load balancer and target group for `--loadBalancer` and
  `--targetGroup` are the `boxel-realm-server-staging` ones:
  `aws elbv2 describe-load-balancers --names boxel-realm-server-staging` and
  `aws elbv2 describe-target-groups --names boxel-realm-server-staging`. Pass
  the part of each ARN from `app/` or `targetgroup/` on.
