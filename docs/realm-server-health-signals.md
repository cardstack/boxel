# Realm-server health signals

The realm-server is a single Node process with a single event loop. Every request
it serves — every JSON:API serialization, every `loadLinks` fan-out, every search
result assembly — competes for that one thread. Under enough concurrent load the
loop turns late, and everything on it waits, including whatever is asking whether
the server is healthy.

That makes "is this server healthy?" two different questions with two different
right answers, and confusing them is expensive. This document is about which
signal answers which question, and what to do with each.

## The three signals

### `GET /` — the load balancer's check

`healthCheck` in `packages/realm-server/middleware/index.ts` answers `OK` from
memory to any request whose user-agent starts with a prefix listed in
`HEALTH_CHECK_USER_AGENTS`, ahead of the host-app and realm-serving middleware.
The deployed start scripts set it to `ELB-HealthChecker`, and a deployed server
with it unset logs a warning at boot. It touches no
database, no filesystem, and no realm state.

It is served **by the event loop**, so it answers only when the loop has capacity
to answer. That is what makes it the right signal for routing: a target that
cannot answer this cannot serve a user's request either, and traffic should go
elsewhere.

### `GET /_liveness` — the wedge check

Served off a `worker_threads` worker bound to `127.0.0.1` on the port given by
`--livenessPort`, from `packages/realm-server/liveness/`. The main thread writes a
monotonic reading into a `SharedArrayBuffer` on a 250ms interval; the worker reads
it and reports its age:

```
{ "alive": true, "heartbeatAgeMs": 41, "wedgeMs": 60000 }
```

200 while the age is within `wedgeMs`, 503 past it. `REALM_LIVENESS_WEDGE_MS`
tunes the threshold, with a 5s floor. The 60s default is sized against measured
stalls: the worst event-loop stall seen on a deployed realm-server during an
overload incident is ~25s, a deep search-overload incident peaked near 11s, and
ordinary production operation stays under ~5s. A genuinely stopped loop does not
recover, so it exceeds any threshold — which makes erring high nearly free and
erring low a restart of a server that was only busy. The clock is `process.hrtime.bigint()`
rather than wall time, so an NTP or hypervisor step can neither age a fresh beat
into a false wedge nor rejuvenate a stale one.

Because the answer comes off a different thread and depends on nothing but shared
memory, it is available exactly when `GET /` is not. And because the value it
reports is a measurement the main thread itself produced, it distinguishes the two
cases `GET /` cannot tell apart:

| Main loop               | `GET /`   | `/_liveness`                       |
| ----------------------- | --------- | ---------------------------------- |
| idle or busy, turning   | 200       | 200                                |
| saturated, turning late | times out | 200, with a large `heartbeatAgeMs` |
| stopped turning         | times out | 503                                |

Both middle and bottom rows look identical to a load balancer. Only the bottom one
is worth a restart.

What the beat proves is that the timers phase runs — not that the process can
accept a connection or make useful progress. A server thrashing on a near-full
heap, or out of file descriptors, still beats and still answers 200. That is
tolerable because the ALB check keeps its own replacement power over exactly
those cases, but it is a reason not to over-trust a 200 here on its own.

### The `realm:health` log line

`health-sampler.ts` samples `monitorEventLoopDelay` every 5s and logs when peak
lag crosses a threshold or a search is in flight:

```
eventLoopLagMs(mean/p99/max)=… inFlightSearch=… searchRequests=… searchLoad=… realmSearchLoadMax=… heapMB=…
```

`inFlightSearch` counts admission slots — concurrent search _computations_,
since a request the live-search cache answers from another's computation hands
its slot back early. `searchRequests` counts every admitted search request until
its response ends, and `searchLoad` is that count's time-weighted mean. The
first two differ by the live-search cache's miss rate.

The link-shape policy's thresholds are compared against a realm's own reading —
the same mean over only the requests in flight that name the realm — so a busy
realm does not degrade its idle neighbours. A request naming several realms
counts in full toward each, so the per-realm readings need not sum to
`searchLoad`. `realmSearchLoadMax` is the highest of those
per-realm readings: the number to hold against a rung. It never exceeds
`searchLoad`, and when load is concentrated on one realm the two are close.

Silent on an idle, healthy server — so its presence in the logs is itself the
signal. Lag climbing in step with `inFlightSearch` is the fingerprint of the loop
being starved by concurrent search serialization.

The line also reports the realm event queue: the per-process line every realm
event takes to its subscribers' session rooms on synapse
(`realm-event-dispatcher.ts`):

```
realmEventsQueued=… realmEventQueuedKB=… realmEventQueueAgeMs=… realmEventSendsInFlight=… realmEventSends=… realmEventSendMs(mean/max)=… realmEventFailedSends=… realmEventBackPressure=… realmEventsCoalesced=… realmEventsDropped=…
```

`realmEventQueueAgeMs` is how long the oldest event still waiting to start has
waited, which is the delay a browser sees on top of the send itself. A burst
that drains keeps it low however deep the queue gets, so it, not the depth, is
what the "Realm Server Realm Event Backlog" alert reads. When it climbs, the
next field to read is `realmEventBackPressure`. It counts the sends and logins in
the window that synapse, or the proxy in front of it, answered with 429, 502,
503 or 504, did not answer within 30 seconds, or could not be reached for:

- Nonzero: synapse is overloaded, and the queue is pausing to let it recover.
  Look at synapse CPU and at what is writing in bulk.
- Zero: the queue is running at its configured rate. That rate is set by
  `REALM_EVENT_SENDS_PER_SECOND` (default 50) and
  `REALM_EVENT_MAX_SENDS_IN_FLIGHT` (default 8).

`realmEventsDropped` counts events discarded because the queue passed
`REALM_EVENT_MAX_QUEUED_BYTES` (default 64 MiB). The realm with the longest
backlog loses its oldest queued event, preferring one that isn't the completion
of an indexing pass (`incremental` or `full`).

The queue is in memory. A server stopping on purpose waits up to 10 seconds for
it to empty before closing its database. If it is not empty by then, the server
logs `realm events still undelivered at shutdown` with the counts it is giving
up on.

The counters (`realmEventSends`, `realmEventFailedSends`,
`realmEventBackPressure`, `realmEventsCoalesced`, `realmEventsDropped`) cover
the window since the previous line. The others are read at the moment of the
sample.

### The database pool on the health line

A realm-server whose pool connections are all held by work that is not finishing
hangs every request that touches the database, while its event loop sits idle.
`GET /` answers from memory and `/_liveness` reads a heartbeat, so both stay green.
The health line is where it shows:

```
dbConnections=… dbWaiting=… dbWaitingAtShare=… dbOldestWaitMs=… dbIdleInTx=… dbIdleInTxMaxMs=… dbAdvisoryWaiters=… dbAdvisoryWaitMaxMs=…
```

- `dbConnections=inUse/limit` and `dbWaiting` are the connection scheduler's
  state at the sample. A pool at its limit with acquisitions waiting is routine: on
  production it happens in bursts of a minute or two, and it clears without help.
- `dbOldestWaitMs` is how long the acquisition that has waited longest has been
  waiting. This is the field that tells a stuck pool from a busy one. Under load the
  queue keeps moving and the oldest wait stays short, however many acquisitions
  queue. When the pool's holders stop finishing, nothing is granted, and it climbs
  for as long as that lasts.
- The other four come from `pg_stat_activity`, read every 30 seconds by
  `SessionProbe` (`packages/postgres/session-probe.ts`) on a connection outside
  the pool. A probe that waited for a pooled connection would go silent exactly
  when the pool is starved. `dbIdleInTx` and `dbIdleInTxMaxMs` count the sessions
  idle inside an open transaction and give the longest such idle time. That is a
  client that stopped driving its transaction while its locks stay taken.
  `dbAdvisoryWaiters` and `dbAdvisoryWaitMaxMs` count the sessions blocked on an
  advisory lock and give the longest such wait. Each of those holds a pooled
  connection while it waits.

The session readings cover every session of the role the realm-server connects as,
across the whole database: Postgres shows another role's session state only to a
role with `pg_read_all_stats`. So every replica reports the same sessions, and the
fields are absent from a line when the probe has had no successful reading in the
last minute. A probe that starts failing logs one `pg-session-probe` warning, and
another line when it recovers. A server with `track_activities` off records no
session state at all, so on one the probe fails every sample rather than report
zeros it cannot see.

Three alerts in the realm-server availability group read these fields:

| Alert                                 | Fires when                                               |
| ------------------------------------- | -------------------------------------------------------- |
| Realm Server DB Pool Stuck            | `dbOldestWaitMs` above 60s in every minute for 5 minutes |
| Realm Server DB Transaction Left Idle | `dbIdleInTxMaxMs` above 10 minutes                       |
| Realm Server DB Advisory Lock Wait    | `dbAdvisoryWaitMaxMs` above 10 minutes                   |

Some work holds a transaction idle on purpose. A card write keeps its lock
transaction open while it writes its files and waits for them to index, and every
writer to those files waits behind it. A write of more than 256 files takes the
whole realm's lock instead. On production the longest of these holds run to about
8 minutes (the `writeLock … holdMs=` lines). The two session alerts sit above that,
so a slow bulk write does not fire them.

None of these drives a health check. On ECS, a failing health check replaces the
task, and pool saturation is routine and clears without help. A check that probed
the pool with a short timeout would replace tasks that were only busy, and every
replacement starts with a cold cache. A wedged pool is the one case where
replacement is the cure, because dropping the task's connections ends the
transactions that hold it. That calls for a person who can see which of the two
cases this is.

## `_readiness-check` is not one of them

`GET /<realm>/_readiness-check` shares the word "readiness" but answers a different
question: whether **one realm's content** is indexed and, on request, rendered — not
whether this server is fit to serve traffic. Nothing routes or restarts on it: the
ALB target group checks `GET /`, the external canary checks `HEAD /`, and a container
health check, where one is wired, targets `/_liveness`.

Its callers reach well past the publish and create flows. `boxel realm
wait-for-ready` and `boxel realm create` poll it, the Playwright harness gates test
startup on it for the test, skills, and base realms, and a dozen `wait-on` / `curl`
loops across the mise tasks and CI workflows use it as "this realm is usable". Those
last two groups constrain any change here, because they poll on tight intervals with
no per-request timeout of their own.

Blocking is therefore the correct behavior, not a symptom. The endpoint holds the
request open while work is outstanding and answers 503 with `Retry-After` plus an
`X-Boxel-Not-Ready: startup | index | prerender-html` header naming the stage.
Every caller retries on these, so a 503 costs a poll rather than an error —
which is also why the hold is short by design: a hold that outlives a
caller's own deadline converts its poll loop into a single failed attempt, so the
budget stays under the shortest deadline any caller brings.

One stage is terminal. A brand-new realm whose first from-scratch index failed —
the worker gave up, or the job hit its wall-clock limit — is mounted over an empty
index. Readiness answers 503 with `X-Boxel-Not-Ready: index-failed`, the failure
in the body, and no `Retry-After`: a false ready would hand the caller a realm that
serves nothing, and `index` would keep it polling for work that is not coming.
The publish flow's poll, the CI realm wait and `boxel realm wait-for-ready` all
stop on it. The state is read from the same rows every replica reads — no
from-scratch index of the realm has ever completed, and the newest from-scratch job
for it was rejected — so a reindex from any path clears it the moment it lands. A
write does not: its incremental pass indexes only the files it names, so the rest of
the realm stays unindexed and the realm stays `index-failed`. While a reindex is
queued or running, readiness answers `index` with `Retry-After` instead, so a poller
waits through it however long it takes. A realm whose full index once completed
stays ready when a later one fails, since it still serves what that pass indexed.
A restart does not clear it either: startup indexes from scratch only a realm with
no generation row at all, and a failed pass leaves one.

The gating has to read shared state, because in a multi-replica deployment the poll
need not reach the replica that did the work. In-process indexing state is
per-replica, and on its own it lets any other replica find the realm mounted with
nothing in flight and report ready in milliseconds against an index with minutes
left to run. So the check gates on the realm's index jobs and — with
`awaitPrerenderHtml=true` — on its rendered HTML generation, both of which every
replica reads identically out of Postgres.

What that buys is bounded, and worth stating precisely: the gate proves no index
work is **outstanding**, not that any of it **succeeded**. A rejected job — a handler
that threw, a job abandoned after its retry budget, an operator cancel via
`/_cancel-indexing-job`, an archive — leaves the lane clear and readiness answers
200 over an index that never landed. That is deliberate, and it matches the render
gate, which likewise treats a failed render as work that is finished. A realm whose
indexing failed surfaces as missing or errored content, not as a readiness check
that hangs forever.

Which jobs count is narrower than the lane. A realm's indexing concurrency group
serializes everything that must not overlap an index pass, and not all of that
writes the index — the daily scoped-CSS sweep joins the lane for mutual exclusion
alone. The gate reads only the index-writing types, so a queued or wedged sweep
holds the lane while readiness passes over it. Gating on the whole lane instead
would report every realm the sweep touches as mid-index for as long as the
background queue takes to drain it, which is a claim about the queue rather than
about any realm's index.

Two consequences follow from reading shared state, both intended. A deploy enqueues
a system reindex for every realm, so readiness across the fleet reports not-ready
until those passes drain — the realms really are behind their source. And a wedged
worker on an index job holds its realm's gate until the reservation reaper collects
it, so that realm reports not-ready on every replica for as long as that takes. Both
are the answer a caller can act on: the alternative is a 200 from whichever replica
happens to be ignorant of the work.

## An event-loop-gated failure is honest

When the loop is saturated and the load balancer's check times out, the check is
not broken and it is not lying. A server that cannot answer a request from memory
cannot serve a card either. The check must never be made to answer from somewhere
that isn't subject to the same constraint as real traffic — a check that stays
green through an outage is worse than no check.

What is wrong in that situation is the **reaction**. On ECS, an unhealthy target
gets its task replaced, and replacing a saturated realm-server does not relieve the
saturation: the replacement starts with an empty definition and transpile cache,
pays every miss again, and lands in the same load. Under sustained load that is a
loop, and each turn of it is slower than the last.

So the fix for a saturated server is never to soften the check. It is to bound the
work (`packages/runtime-common/search-bounds.ts` caps the page size of every search
and the wall-clock of every live one), to tolerate the transient (health-check timeout and unhealthy
threshold set wide enough that a blip cannot cross them), and to restart only for a
loop that has genuinely stopped.

## Why there are two signals instead of one

Kubernetes splits this natively: a failed readiness probe removes a pod from
service without restarting it, a failed liveness probe restarts it. ECS has no
equivalent split. It has two health signals — the ALB target-group check and the
container `healthCheck` — and **both** replace the task when they fail. There is no
"stop routing but keep this task".

The two signals approximate the split as closely as ECS allows:

- The **ALB check** (`GET /`) drives routing and deregistration, with its timeout
  and unhealthy threshold set wide enough that transient saturation cannot cross
  them.
- A **container `healthCheck`** curls `/_liveness` on the loopback port and
  decides replacement, on a signal that only a stalled loop trips.

The container check lives in the task definition, not in this repo. The
realm-server serves the endpoint whenever `--livenessPort` is set, whether or not
anything is checking it — so the presence of the endpoint does not by itself mean
the trigger is wired up.

The parameters matter as much as the endpoint. Replacement should require the
endpoint to say "wedged" several times over: at 30s intervals with 3 retries, on
top of the endpoint's own 60s threshold, that is around two and a half minutes of
a loop that has not turned.

Boot needs its own protection, but not for the reason it first appears. The
responder binds at module scope, within milliseconds — so the unlistening window
is tiny, and a fail-open probe treats it as healthy anyway. The exposure is the
opposite one: everything after that point (fetching the host shell, migrations,
mounting realms, the boot index) runs with the endpoint **live**, and a boot step
that blocks the loop past `wedgeMs` produces a real 503 on a task that is merely
starting up. That is what a service-level health-check grace period covers, and
it is why one is set. Note also that AWS ends a container `startPeriod` at the
first _successful_ check — which a fail-open probe delivers immediately — so a
`startPeriod` alone would lapse long before boot finishes.

The probe should also fail _open_: only an affirmative 503 means unhealthy. A
plain `curl -f || exit 1` treats a refused connection the same as a wedge, which
turns a responder that failed to bind into a task-replacement loop — and outside a
deployment there is no circuit breaker to bound it. The endpoint is an operational
signal, and losing it should cost the signal, not the service.

The result is not a true readiness/liveness split — a saturated target is still
eventually deregistered, and a broad flood still produces 5xx at the load balancer.
What it buys is that transient saturation stops causing task replacement, so
recovery once load abates is fast instead of being fought by a cold cache.

`/_liveness` binds IPv4 loopback only, so it is reachable from inside the task and
nowhere else. Under `awsvpc` every container in the task shares that network
namespace, so any sidecar can reach it too. It is unauthenticated, which is why it
stays off the routable address. Point checks at `127.0.0.1` rather than
`localhost`, which can resolve to `::1` first.

## Operating

**Ship the endpoint before wiring a check at it.** With a fail-open probe an
unreachable endpoint reads as healthy, so getting this backwards is not
destructive — but the check is then silently inert, reporting green on a server
nobody is watching for wedges. Verify `curl 127.0.0.1:<port>/_liveness` from
inside a task before trusting the trigger, and on rollback expect the same
inertness rather than an outage.

**A responder that is not answering is invisible by design.** A bind failure or a
dead responder thread leaves serving untouched — that is the intent — so the only
notice is a `realm:liveness` log line and a Sentry report. Those are the signal
that wedge detection has stopped working; nothing else will say so.

**When `GET /` starts failing**, read `realm:health` for the same window before
concluding anything:

- Lag in the hundreds of ms to seconds, `inFlightSearch` elevated → saturation. The
  server will recover when load drops. Look for what is generating the load;
  restarting makes it worse.
- Lag low, heap flat, but checks failing anyway → not saturation. Look at what sits
  between the load balancer and the process.
- No heartbeat at all and `/_liveness` returning 503 → the loop has stopped.
  Replacement is the correct response.

**Load that loops back through the public load balancer** — internal fan-out that
resolves cross-realm links or re-enters `_search` through the external address —
counts twice against the same event loop, and turns a degraded server into a source
of its own load. Traffic that does not need to leave the process should not.

## Note on naming

`livenessCheck` in `packages/realm-server/middleware/index.ts` is a different thing
from the endpoint described above: a trivial loop-served 200 used by the
worker-manager and prerender apps. It answers "this process is listening", which the
event loop must be free to say. `/_liveness` answers "this process's event loop is
turning", which is only meaningful when asked from off that loop.
