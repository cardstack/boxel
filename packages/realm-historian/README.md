# realm-historian

The service that records realm revision history. The realm server appends one
change event per write to the change journal (`realm_change_events`), and
realm-historian reads the journal and turns those events into git revisions,
one repo per realm, after the fact. Nothing on the write path waits on it.

The package is erasable TypeScript that Node runs unbuilt (ADR 018): the
service starts with `node main.ts`, and the tests run with `node tests/index.ts`.

## Running

```
node main.ts --historyRoot=<dir> --realmsRoot=<dir> --port=<port>
```

The database comes from the `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD` and
`PGDATABASE` environment variables, as for the worker. `--shardCount` and
`--taskCount` divide the realms between the tasks of one service (one shard and
one task by default). `--leaseRenewMs` and `--leaseExpiryMs` set the lease's
renewal interval and expiry (10 s and 30 s by default).
`--backgroundConcurrency` sets how many background jobs run at once (2 by
default).

`GET /health` on the port answers 200 while the main loop has made progress
within the last 30 s, whether the task holds a lease or is waiting for one, and
503 once the loop has stalled. A recorder reports progress within a long event,
so one large event doesn't read as a stall. The process exits rather than run
degraded: a lost lease, a query failure or an unhandled error logs the reason
and exits non-zero, and SIGTERM finishes the step in progress, releases the
lease and exits 0.

## Deploying

realm-historian runs as its own ECS service, `boxel-realm-historian-<env>`,
in staging and production, from the image `Dockerfile` builds. The image
installs the package's dependencies and runs it unbuilt.
`scripts/start-staging.sh` and `scripts/start-production.sh` start it against
the realm server's EFS file system, mounted at `/persistent`: realms under
`/persistent/realms` (and bootstrap realms at their own paths), history under
`/persistent/realm-history`, with `/health` on port 4214 for the container
health check.

The release phase deploys it once the migrations have run
(`deploy-realm-historian` in `.github/workflows/deploy-release.yml`). The old
and new tasks overlap during a rollout. The old task releases its shard lease
on SIGTERM, and the new task takes the shard over on its next claim.

The image and the realm server's image build the same git, from a pinned
release, with `docker/build-git.sh`: Debian's git is too old for Bloom
filters with several path filters (see [Maintenance](#maintenance)). The
build fails unless that git uses version 2 Bloom filters for a `git log`
with two path filters.

## Local development

`mise run dev` starts realm-historian (`mise-tasks/services/realm-historian`),
as do `dev-all`, `dev-minimal`, `dev-without-matrix` and
`mise run test-services:realm-server`. It starts once the realm server answers,
because the realm server migrates the database it reads, and it records the
stack's own database (`boxel`, or `boxel_<slug>` in environment mode). It runs
from `packages/realm-server` with:

- the realms root the realm server uses, `realms/localhost_4201`
  (`realms/<slug>` in environment mode);
- the history root `~/.local/share/boxel/realm-history/localhost_4201`
  (`…/realm-history/<slug>`), which is `REALM_HISTORY_ROOT` in
  `mise-tasks/lib/env-vars.sh`. It belongs to the database, not the checkout:
  every standard-mode checkout records the one `boxel` database, so they all
  record into this root, and running the stack from another checkout doesn't
  stall a recorded realm;
- its health check on port 4214, which the stack waits on before it reports
  ready. In environment mode the port is dynamic and isn't waited on.

Its output goes to `/tmp/boxel-logs/realm-historian.log` as well as the
terminal. Stopping the stack stops it, and so do `mise run kill-all` and
`mise run stop-environment`.

No realm is recorded until its recording is turned on. From the repo root,
`mise exec` gives the script the stack's `PG*` variables:

```
mise exec -- node packages/realm-historian/scripts/enable.ts https://localhost:4201/<user>/<realm>/ on
```

A bootstrap realm is named by the URL it is registered under, which for the
base realm is `https://cardstack.com/base/`.

Neither process needs a restart. The realm's first write after recording is
turned on starts its history: an `Initial snapshot` of the realm's files
(see [Sweeps and initial snapshots](#sweeps-and-initial-snapshots)), then the
write's revision, which closes 2 s after the last write in a burst. If
realm-historian restarts before that write, it takes the snapshot as it
starts. The script prints the realm's id, which names its repo:

```
git --git-dir="$HOME/.local/share/boxel/realm-history/localhost_4201/<realm id>.git" log --stat
```

## Recording

Each realm the task records gets a recorder (`src/recorder.ts`) when its
first event arrives. The recorder:

- reads each changed path from the realm directory as soon as it handles the
  event, and checks the bytes against the event's fingerprint;
- groups events into revisions with `src/grouper.ts`;
- commits each revision to `<historyRoot>/<realm id>.git`. In the same
  transaction it checks the lease and moves the realm's cursor, HEAD and path
  state in `realm_history_state` and `realm_history_path_state`.

Before every commit the recorder checks that HEAD hasn't moved, so no event
is recorded twice after a crash, a lease handover or two overlapping tasks.

When a newer write replaced a path before the recorder read it, the earlier
write is still recorded, with `(content not kept)`. When nothing in the
journal explains the bytes on disk, they are recorded as `Unattributed
changes` once the maximum age has passed.

At most 16 recorders do I/O at once. A recorder that has had nothing to
record for 5 minutes is dropped.

A file history can't hold is left out with a warning, and the rest of the
write is recorded. That is a path with a segment git reads as `.git`, a
segment named `.realm-history-size-only` (the name size-only entries
reserve), or a path with a line break. Symlinks are not followed.

A realm whose repo or files fail is marked `stalled`, and the other realms
carry on. Setting its `status` back to `ok` takes effect when a task next
starts or takes over the realm's shard, which reads the realm's events again
from its cursor. A `delete-realm` event records no revision; it removes the
realm's history (see [Deleting a realm](#deleting-a-realm)).

A realm whose repo is in the SHA-1 object format, recorded before history repos
were SHA-256, stalls with `is not a SHA-256 repo`, and the reader answers
`history-unavailable` for it. Setting `status` back to `ok` stalls it again.
To start its history over, delete its repo directory and its
`realm_history_state` and `realm_history_path_state` rows, turn recording back
on with `scripts/enable.ts`, then restart realm-historian: a running task keeps
the stalled recorder, which drops the realm's writes. The new task takes a new
initial snapshot.
The path-state rows go too, because they hold SHA-1 object ids. The revisions
the old repo recorded are lost. `scripts/reset-sha1-history.ts` does this for
every such realm (see [Scripts](#scripts)).

## Sweeps and initial snapshots

A sweep walks a realm's directory and records how it differs from HEAD
(`src/sweeper.ts`). The walk fingerprints each file with `content-hash.ts` and
compares it with the path state. A file above 5 MB is fingerprinted from
bounded reads of its head and tail, and only a file that differs is read
whole. A differing file becomes a size-only entry when HEAD holds it as one,
or when it is larger than 50 MB. The walk skips what recording skips, and the
`*.boxel-partial` staging files of writes in progress.

A sweep never claims a newer write's bytes. The walk runs outside the
recorder's queue, and its revision waits until the clock is the maximum age
(30 s) past the walk's end. Then every path with an event after the sweep's
starting point is left out, because that event's revision records it.

Sweeps happen in these cases:

- **A `scan` event**, appended after a deploy copies files into a realm, and
  by create-realm for a new realm's first files. The recorder records every
  earlier event first, then sweeps and records the difference as one
  revision attributed by the scan. That is `Initial snapshot` by the scan's
  author for a realm with no HEAD, `Deploy <repo>@<sha7>` for a deploy, and
  otherwise the generated subject, such as `Update 3 files`. A scan that
  finds nothing different records nothing. The cursor moves past the scan
  either way.
- **A realm with no HEAD whose first event isn't a scan.** The realm gets an
  `Initial snapshot` by `boxel-system` before the event's revision, leaving
  out the paths that event and later ones change.
- **The daily sweep** (`sweep`), which catches edits that bypassed the realm
  server. It records differences as `Unattributed external changes` by
  `boxel-system`, and logs a warning that starts with
  `unattributed external changes in <realm url>`. A sweep with a `scan` event
  in the journal after its walk began records nothing, and leaves the realm to
  the scan: a deploy appends its scan only once it has copied its files.
- **Backfill** (`backfill`, `src/backfill.ts`), when the task loads a realm
  that has no HEAD and no events to record. It records an `Initial snapshot`
  by `boxel-system`.

The daily sweep's schedule is kept in `realm_history_state`, so it survives a
restart. `last_swept_at` is when the last sweep's walk started, and a scan's
sweep counts. To ask for a sweep of a realm:

```sql
UPDATE realm_history_state SET sweep_requested_at = now()
WHERE realm_id = '<realm id>';
```

A walk of a realm with no HEAD writes the initial snapshot as one pack
(`src/pack-writer.ts`) instead of a loose object per file. Every file is new
then, and on a shared file system each loose object costs its own file,
fsync and rename, and its first maintenance pass would read and delete them
all again. The pack goes into `objects/pack` just before HEAD moves to the
snapshot. A walk that is dropped removes its unfinished pack. Maintenance
never runs on a repo with no HEAD, so the next snapshot removes the files a
crash left there once they are an hour old. A snapshot whose pack can't be
finished is dropped, and asks for a sweep, as a walk that fails does.

At most two walks run at once in a task. A walk that fails doesn't stall the
realm: a scan's sweep is moved past, an initial snapshot is skipped, and
either one sets `sweep_requested_at` for the daily sweep's schedule to pick
up.

## Reconcile passes, gaps and journal retention

A reconcile pass (`src/reconciler.ts`) catches a write whose journal row was
lost: the realm server updates `realm_file_meta` and appends the event in one
transaction, and only the event's insert can fail on its own. The pass runs
when the task loads a realm with a HEAD and every 5 minutes after, in the
realm's recorder queue. One statement compares the realm's file meta with its
path state, leaving out every path with an event after the cursor. A path left
over is recorded only when the disk agrees with its file meta and differs from
the path state; anything else, such as file meta an out-of-band edit left
stale, or a row with no hash, is the daily sweep's. What it records is one
`Unattributed changes` revision by `boxel-system`, with a warning that starts
`unattributed changes in <realm url>`. A mismatch it has checked and left is
not read again until one of its hashes changes.

Turning a realm's recording back on while it has a HEAD sets
`realm_history_state.gap_pending`, by a trigger: its writes while recording
was off have no events, and neither have the events retention deleted before
they were recorded. The next reconcile pass records the difference as a
revision with a `Boxel-Gap: true` trailer, which `readHistory` reports as
`gap`, and clears the flag in the same transaction, or on its own when nothing
differs. The recorder runs that pass before it commits the realm's next
revision, so no revision is built on the HEAD from before recording was turned
off, and the trigger notifies the task, so a realm with no writes since gets a
pass at once. A sweep or scan revision recorded while the flag is set holds
the gap's changes, so it carries `Boxel-Gap: true` too, and leaves the flag for
the gap pass, since its walk may have begun before recording was turned off.

The task that holds shard 0 deletes expired journal events and their path
rows every hour, in batches of 1000 (`src/journal-retention.ts`).
`--journalRetentionHours` sets the period, 168 (7 days) by default, which is
provisional, pending production measurements of journal growth. An event is
deleted once it is older than that and its realm's cursor has passed it, or
its realm doesn't record: recording off, published, or gone from the
registry. An enabled realm's unrecorded events are never deleted,
a stalled realm's included, and neither is a `delete-realm` event while its
realm still has history to remove.

## Deleting a realm

Deleting a realm removes its history at once: its repo, its
`realm_history_state` row and its `realm_history_path_state` rows. There is no
grace period and no soft delete. The history backups are the only way to get a
deleted realm's history back.

The delete handler appends a `delete-realm` event on the transaction that
deletes the realm's registry row. The task that holds the realm's shard reads
the event, stops the realm's recorder and removes the history
(`src/deletion.ts`). The repo goes first, then the rows. A group the recorder
still had open is dropped, not committed: its revision would go with the repo
a moment later. Each time a task loads its realms, it also removes the history
of any realm deleted while no task read its event, such as while the service
was down. A realm whose recording is off still gets its `delete-realm` event
when it has history, so the history it kept is removed too.

A history is removed only when both of these hold:

- the journal holds a `delete-realm` event for the realm's registry id;
- no `realm_registry` row has that id.

A realm whose registry row is gone without that event keeps its history,
because a migration, a test harness or a registry rebuilt with new ids removes
rows without deleting realms. Kept history can still be removed later; removed
history can't be brought back. A deleted realm whose event failed to append
keeps its history the same way. Each task logs these realms' ids when it
starts, and again whenever the list changes, in an error that starts `<n>
realm(s) have history but neither a realm_registry row nor a delete-realm
event`. Once the realm is confirmed gone, remove its history by hand, the repo
first:

```sql
-- after rm -rf <historyRoot>/<realm id>.git
DELETE FROM realm_history_path_state WHERE realm_id = '<realm id>';
DELETE FROM realm_history_state WHERE realm_id = '<realm id>';
```

A `delete-realm` event whose realm still has its registry row removes
nothing, and logs an error.

Restoring a lost or corrupted repo from the backups, and catching a realm up
after a long outage, are in [RESTORING.md](RESTORING.md).

A realm created again at the same URL gets a new registry id, and so a new
repo that starts with its own `Initial snapshot`.

Archiving a realm leaves its history alone: archiving only marks the realm's
metadata. After the realm is unarchived, its next write is the next revision.

If removing a repo fails, the task logs an error and keeps the rows, and its
next load of the realms tries again.

## Background work

Work on a realm other than recording its events, such as a reconcile pass or
maintenance, is a kind of background work scheduled by `src/background.ts`.
Each kind says when it comes due on a realm:

- as soon as the realm is loaded (`atStart`);
- a fixed time after it last ran (`everyMs`);
- once a number of revisions have been committed since then (`afterCommits`),
  optionally only after none for a while (`quietMs`);
- or when asked (`request`), now or after a delay, or because a run asked to
  run again (`againAfterMs`). A kind can ask for itself from a query it runs
  every `pollEveryMs` (`poll`), which keeps its schedule in Postgres.

Only the realms of the shards the task holds are scheduled. At most
`--backgroundConcurrency` jobs run at once across the task, and one at a time
on each realm. A kind's `isDue` check, if it has one, runs first, so a realm
that needs nothing doesn't get a recorder.

Each job runs in its realm's recorder queue, so it never runs between a commit
and its cursor update. It runs only when the realm has no events in hand. A job
asked for while the realm has events captured, being handled or queued is
skipped at once, and one that reaches the front of the queue with events queued
behind it is skipped then. So is a job asked for while a sweep is walking or
waiting to commit, since no revision reaches the objects the sweep has written
until it commits. A skipped job is tried again a moment later,
and a kind skipped on a realm for an hour on end logs a warning, once an hour.
A job holds no recording permit.

A kind can run outside the queue instead (`outsideQueue`), as sweeps and
backfill do. It is never skipped: it runs alongside the realm's events, and
its only way into the queue is the sweep it asks for, whose revision commits
between the realm's revisions.

A kind that removes objects (`removesObjects`), as maintenance does, waits in
the queue as any job does, so it starts only once the realm is loaded and has
nothing in hand, and never on a stalled realm. It then runs outside the queue, so the realm records on
while it runs. It removes a loose object only through the removal the
recorder begins for it (`beginObjectRemoval` in `src/git-objects.ts`), which
keeps every object a write in the task has used since the job started. Every
object a later revision uses is either reachable from HEAD when the job
started or written since, so none of them is removed.

A queued job's signal fires when its recorder stops, and when the realm's events fill
the queue behind it, since a full queue holds up every realm the task records.
Either way the job counts as not having run, whether it then returns or throws:
cut short by events, it is skipped and tried again a moment later, from the
beginning. So a kind must end promptly once its signal fires, and must be safe
to start again. Stopping the recorder waits for the job. A realm with work due
and no recorder gets one, which is dropped once idle again. A job that fails is
logged and tried again after its kind's retry delay. The realm records on,
unless the kind stalls the realm on failure.

## Maintenance

The recorder writes every object loose, except an initial snapshot's, which
it writes as one pack, and captures every write, including intermediate
states that no revision keeps. `src/maintenance.ts` keeps each
repo small and fast to read, as two kinds of background work:

Neither holds up recording: a pass starts while the realm has nothing in hand,
then runs alongside its events (`removesObjects`), and a commit-graph write
runs outside the queue. A pass on a large repo takes minutes on EFS, and the
realm's revisions commit throughout.

- `maintain` runs a pass once a realm has committed nothing for 5 minutes
  after committing a revision. It also runs when the task loads the realm,
  so a repo a crash left unmaintained gets its pass, and an hour after its
  last pass, so a realm that never goes quiet gets one between revisions. It
  skips a realm whose `info/refs` already names HEAD.
- `commit-graph` writes the commit-graph after every 100 revisions, so a busy
  realm's path-filtered reads stay fast between passes.

A pass runs four steps:

1. `git repack -d` packs the loose objects HEAD reaches. Once a repo has 32
   packs, the pass uses `git repack -A -d` instead and merges them into one.
   `-A` leaves loose, for the prune, any object of an old pack HEAD doesn't
   reach, as a pack written for a revision that hadn't committed when the
   repack began could hold, where `-a` would drop it. An object of a pack
   older than the prune expiry is dropped instead
   (`--unpack-unreachable`), since it would only be pruned. A revision that
   commits during the repack keeps its objects loose until the next pass.
2. `git commit-graph write --reachable --split --changed-paths` keeps a
   commit-graph with changed-path Bloom filters, so a path-filtered `git log`
   doesn't read a tree per commit. It also runs on its own after every 100
   revisions. The filters are version 2
   (`commitGraph.changedPathsVersion=2`), which hash a non-ASCII path the
   same way on every git build and CPU. Git ignores the filters of a layer
   whose version differs from the newest layer's, so a chain with a version 1
   layer, as an older realm-historian wrote, is rewritten whole
   (`--split=replace`).
3. The prune removes captured objects no revision uses that are more than an
   hour old. `git prune -n --expire=1.hour.ago` lists them, which is where the
   time goes, and the pass removes each one that no write in the task has
   used since the pass began. The hour protects objects another task is
   writing during a lease handover. Empty fan-out directories are left.
   A pass that leaves younger ones runs again an hour later. It records that
   time in the repo (`realm-historian-prune-after`), so the rerun survives a
   restart and a handover of the realm to another task.
4. `git update-server-info` writes `info/refs` and `objects/info/packs`, so a
   repo can be cloned read-only over git's dumb HTTP protocol from a static
   file server. `info/refs` also names HEAD as it was when the last pass
   completed.

`git repack --geometric` isn't used: it packs loose objects whether or not
anything reaches them, and prune never removes an object once it is packed.
A pack left under a temporary name, as a killed repack leaves one, is
replaced by the next pass once it is an hour old. So is a pack whose index
alone is left under one: the pass removes the pack too, since git can't read
it.

A pass stops as soon as it is aborted, as when the task shuts down. Each git it runs has a process group
of its own, and the abort sends the group SIGTERM, so `git repack` stops
together with the `git pack-objects` it runs, and SIGKILL five seconds later
if any of it still runs. A git stopped by SIGKILL while it writes the
commit-graph leaves its lock, which the pass removes as it ends. A stopped `pack-objects` leaves its `tmp_pack_*`
file behind. The next pass's prune removes it once it passes the prune
expiry, and a pass that finds a younger one runs again once it has. A task killed outright, by SIGKILL, can't stop
its git. In the container that can't happen: the task is the container's
first process, and when it dies every process in the container dies with
it. Run on a host, an orphaned git runs to its end, and leaves at most the
temporary files above.

On one host, a reader never misses an object during a pass: repack removes
a loose copy only once its pack is in place, and prune removes only objects
HEAD doesn't reach. A reader on another host of the shared file system can
go on seeing a cached listing of the pack directory, or a pack that a `-A`
repack removed, for as long as its client caches them. Whether reads there
stay whole through a pass is measured on the deployed file system.

Each pass logs one line of `key=value` fields: the realm, its HEAD, what made
the pass due (`head-moved` or `prune-rerun`), how it ended (`done`, `failed`
or `aborted`), each step's duration, the loose and packed object counts and
sizes before and after, whether the packs were put into one, and the objects
pruned. It also writes a `maintenance` record (see
[Telemetry and liveness](#telemetry-and-liveness)).

The commit-graph's Bloom filters serve `git log` with one path filter from
git 2.27, and with several path filters only from git 2.51. `probeGit`
(`src/git-capabilities.ts`) tries both on the git on PATH, and the service
logs the answer at startup. Its `bloomWithSeveralPaths` is the value for the
reader's option of that name.

## Telemetry and liveness

The service writes one JSON object per log line on the `boxel:realm-history`
channel (`src/telemetry.ts`), which Loki ships and the Realm History dashboard
reads with `| json`. There is no metrics endpoint: rates, counters and
percentiles are taken over the lines. Each line has a `kind`:

- `start`, once per task start, so restarts can be counted.
- `revision`, per revision: realm, revision, `seq` range, operation IDs, what
  it records (`subject`), events, paths, size-only entries, paths whose
  writes were superseded, partial events, commit time, recording lag and capture latency.
- `stalled`, when a realm's recorder stalls.
- `background`, per background job that ran, failed or couldn't run (a
  skipped one writes none): kind, why it was due, outcome, duration and how
  long it had been due.
- `maintenance`, per pass: trigger, outcome, each step's duration, objects
  pruned, whether the packs were consolidated, loose and packed counts and
  sizes after the pass, and the revisions the commit-graph lacked before it.
- `reconcile`, `sweep` and `retention`, per pass, walk and run.
- `sample`, once a minute per task: its realms, their journal backlog, the
  oldest unrecorded event's age and the visibility horizon's age; with it a
  `backlog` line per realm with unrecorded events, and a `due` line per
  background kind due on a realm for 5 minutes or more.

A kind due on a realm for 3 hours without running also logs a warning, every
3 hours while it still is.

Liveness doesn't depend on the process: these queries read it from Postgres
(`src/liveness.ts`), for a person to run. The realm history alerts in
`packages/observability` (`realm-history-group.json`, see its README's
"Hosted alert rules") read the same state. Every shard's lease, with `$1` the shard count; a row
with a null `holder` is a shard no task records:

```sql
SELECT candidate.shard::text AS shard, lease.holder, lease.expires_at
FROM generate_series(0, $1::int - 1) AS candidate(shard)
LEFT JOIN realm_historian_leases lease
  ON lease.shard = candidate.shard::text AND lease.expires_at > now()
ORDER BY candidate.shard;
```

Each recorded realm with events its history doesn't hold yet, and how old the
oldest is:

```sql
SELECT state.realm_id::text AS realm_id, registry.url,
       count(*)::int AS events,
       (extract(epoch FROM now() - min(events.occurred_at)) * 1000)::float8
         AS oldest_unrecorded_ms
FROM realm_history_state state
JOIN realm_registry registry ON registry.id = state.realm_id
JOIN realm_change_events events
  ON events.realm_id = state.realm_id
 AND (events.xid, events.seq) > (state.cursor_xid, state.cursor_seq)
WHERE state.enabled AND registry.kind <> 'published'
GROUP BY state.realm_id, registry.url
ORDER BY oldest_unrecorded_ms DESC;
```

The realm server times each journal insert on its own channel,
`boxel:change-journal`, with the outcome `failed` for an insert that failed.

## Reading

The realm server reads history itself, through `GitRealmHistoryReader` from
`src/reader.ts` (`@cardstack/realm-historian/src/reader`). It runs read-only
git commands against the repo, and never calls realm-historian:

- `readHistory` lists revisions newest first with `git log` over path
  filters, with their changes and, by default, their diffs. A diff larger
  than 64 KB is left out, as are the diffs past the listing's 1 MB budget,
  and binary files get ids and sizes only. A superseded write's revision,
  which changed nothing under the filters, is listed after the oldest
  revision whose `Boxel-Includes-Superseded` names it.
- `readAtRevision` returns a file's content (base64 when it is binary, and
  always for a `range`) or a directory's listing. A file above 5 MB answers
  `too-large`, and a size-only entry answers `content-not-kept`.
- `readTreeAtRevision` lists every file under a path, with size-only entries
  flagged.

A reader runs at most 8 git processes at once across every read, and kills
each after 30 s. The cap is per reader, so a realm-server task builds one
reader and gives it to every realm it serves. Git uses the commit-graph's Bloom filters for several path filters
only from 2.51 on, and `bloomWithSeveralPaths` says whether the git in use
does. With it off, the default, the reader runs one `git log` per filter and
merges the results in history order, which is correct on any git.

A reader on another host of the shared file system can see a new
`refs/heads/main` before the objects it names. A read that finds an object
missing, whether git fails on it or reports it missing, starts again from
HEAD after 0.2, 0.4, 0.8, 1.6, 3.2 and 6.4 s (`missingObjectRetryDelaysMs`), and
lists the object directories first, which may refresh what the host's
client cached. Each retry logs a warning on `realm-historian:reader`, and a
read that then succeeds logs how long it took. A revision that doesn't
exist answers `revision-not-found` once the last minute's commits on `main`
can be read, which is at once unless one of them is itself still missing,
and a corrupt object fails at once.

## Scripts

`scripts/scan.ts` appends a `scan` event for each realm a deploy wrote to
directly, so the deploy's changes are recorded as one revision attributed to
the deploy. The realm server's start scripts run it right after each rsync
step, for the realms that step copied, through
`packages/realm-server/scripts/scan-deployed-realms.sh`:

```
node scripts/scan.ts --realm=<directory>[:<bot username>] ... \
  [--matrixServerName=<name>] [--source=<repository>] [--commit=<sha>]
```

Each `--realm` names a bootstrap realm by the directory its realm server
mounts. The event is by the realm's Matrix bot, or by `boxel-system` for a
realm named without one, and carries the repository and commit deployed. A
realm whose recording is off gets no event.

`scripts/enable.ts` turns recording on or off for one realm:

```
node scripts/enable.ts <realm url> on|off
```

`on` sets the realm's `realm_history_state.enabled`, creating its row from
`realm_registry` when it has none. `off` clears the flag and keeps the row, so
turning recording back on carries on in the same repo. The script prints the
realm's recording before and after, and says when the realm is stalled. It
refuses a published realm, whose source realm's history covers it, and a URL
no realm is registered at; both exit 1. It is how recording is turned on
locally and in each deployed environment for a realm that already exists. A
realm server started with `REALM_HISTORY_RECORD_NEW_REALMS=true` turns
recording on for each realm it creates, on the transaction that registers the
realm, so the realm's first revision is its creator's `Initial snapshot`.

`scripts/reset-sha1-history.ts` starts over the history of every realm
recorded in the SHA-1 object format:

```
node scripts/reset-sha1-history.ts --historyRoot=<dir> [--apply]
```

It finds each realm whose repo isn't SHA-256 or whose state rows hold SHA-1
ids, each SHA-1 repo no state row points to, and each realm an earlier run
stalled and didn't finish. A realm with a SHA-256 repo but SHA-1 path-state
rows is reset too, and the dry run warns that its revisions will be lost.
Without `--apply` it lists them and changes nothing. With it, it refuses to
run while any realm-historian task holds a shard lease, since a recorder
loading a realm while its rows are replaced can stall the fresh row. Stop
realm-historian, run the script, then start realm-historian again; the new
task takes each realm's initial snapshot. `--apply` marks the realms stalled,
then for each deletes the repo and the state rows, and creates a fresh state
row with recording on when recording was on and the realm is still
registered. A realm that fails stays stalled, and running the script again
finds it. In a deployed environment, run it as a one-off task from the
realm-historian image with `--historyRoot=/persistent/realm-history`, while
the service is scaled to 0.

## Tests

`pnpm test` needs a Postgres reachable through the `PG*` variables, with the
right to create databases: each test module migrates its own database and
drops it afterwards. Locally, the development `boxel-pg` container serves:

```
PGPORT=5435 pnpm test
```
