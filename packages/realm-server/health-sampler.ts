import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';
import { logger, takeModuleCompileStats } from '@cardstack/runtime-common';
import {
  getBusiestRealmSearchRequestLoad,
  getSearchInFlight,
  getSearchRequestLoad,
  getSearchRequestsInFlight,
} from './search-inflight.ts';
import {
  heapTelemetry,
  formatHeapTelemetry,
} from './prerender/heap-telemetry.ts';
import { realmEventDispatcher } from './realm-event-dispatcher.ts';
import type { SessionStats } from '@cardstack/postgres';
import type { ThreadPoolWindowStats } from './lib/thread-pool.ts';

// Periodically samples the realm-server process's event-loop health, in-flight
// search count, and heap usage, emitting a `realm:health` line every interval.
//
// Why: during a from-scratch index, prerendered cards block in
// `waiting-stability` on `_search` round-trips that the realm-server is slow
// to answer — yet the SQL behind them runs in milliseconds. The missing
// piece is whether the single-threaded realm-server's event loop is starved
// (by the synchronous, CPU-bound post-SQL JSON serialization across many
// concurrent searches) so requests sit unserviced. Event-loop lag rising in
// lockstep with `inFlightSearch` is the fingerprint of exactly that.
//
// The line is emitted unconditionally rather than only inside saturation
// windows: heap growth toward the OOM limit is exactly the thing an alert has
// to catch *before* a storm, so the heap number has to be present on a calm,
// idle-loop process too. A quiet-when-healthy line makes a surviving replica
// sitting at a high retained heap indistinguishable from a healthy one — the
// blind spot the availability alerts exist to close.
//
// `monitorEventLoopDelay` measures the delay between when a timer was
// scheduled and when it actually fired — i.e. how long synchronous work kept
// the loop from turning. Values are nanoseconds.
export interface HealthSamplerOptions {
  // How often to sample + log. Defaults to 5s.
  intervalMs?: number;
  // The database connection scheduler's state at the moment of the sample:
  // connections checked out against the pool's max, acquisitions waiting for
  // one, and how many of those are held back only by their tenant's share.
  // Waiting alone says the pool is the bottleneck; waiting at share says the
  // scheduler is keeping one realm's searches from crowding out another's.
  // Holds are the connections `withConnection` callers keep across other
  // work; connections in use above the limit are what the scheduler granted
  // past it once every connection was such a hold waiting on nested work.
  // The oldest wait is what tells a stuck pool from a busy one: under load the
  // queue keeps moving and it stays short; with every connection held by work
  // that is not finishing it climbs for as long as that lasts.
  connectionStats?: () => {
    inUse: number;
    holds: number;
    limit: number;
    waiting: number;
    waitingAtShare: number;
    oldestWaitMs: number;
  };
  // The latest reading of the database's session table (see `SessionProbe`),
  // or undefined while there is no recent one. Taken on its own interval and
  // its own connection, since a query would block this synchronous line and a
  // pooled connection is what a starved pool cannot give it.
  sessionStats?: () => SessionStats | undefined;
  // The module compile threads' state at the sample, and what their queue did
  // since the last one. Each call starts a new window.
  compilePoolStats?: () => ThreadPoolWindowStats;
  // The same for the threads that parse and resolve modules for Node
  // definition builds.
  definitionPoolStats?: () => ThreadPoolWindowStats;
}

export function startHealthSampler(
  opts: HealthSamplerOptions = {},
): () => void {
  let intervalMs = opts.intervalMs ?? 5000;
  // Created here (not at module load) to avoid racing the circular import
  // that installs the logger factory; startup calls this well after boot.
  let log = logger('realm:health');
  let histogram: IntervalHistogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();

  let timer = setInterval(() => {
    let toMs = (ns: number) => (Number.isFinite(ns) ? ns / 1e6 : 0);
    let maxLagMs = toMs(histogram.max);
    let meanLagMs = toMs(histogram.mean);
    let p99LagMs = toMs(histogram.percentile(99));
    histogram.reset();
    let inFlightSearch = getSearchInFlight();
    // The link-shape policy's own inputs, beside the lag they are placed
    // against. `inFlightSearch` counts admission slots, which a request the
    // live-search cache answers from another's computation gives back early;
    // `searchRequests` counts every admitted request until its response ends,
    // and `searchLoad` is that count's sustained mean, the number the ladder's
    // thresholds are compared against. A threshold derived from one of these
    // and applied to another is off by the cache's miss rate, or by whatever
    // the smoothing takes off a burst.
    let searchRequests = getSearchRequestsInFlight();
    let searchLoad = getSearchRequestLoad();
    // Each realm's level is decided on that realm's own reading, so the
    // process's says how loaded the replica is but not how close any realm is
    // to a rung. The busiest realm's reading does.
    let busiest = getBusiestRealmSearchRequestLoad();
    // Reuse the prerender heap-telemetry helpers so the realm-server health
    // line carries the same `heapUsedMB=… heapLimitMB=…` fields (one spelling
    // of the quantity, and the effective V8 limit read from the running
    // process rather than assumed from the task definition). Alerts threshold
    // on the used/limit ratio, which survives a task resize or a Node bump.
    let heap = heapTelemetry();
    let connections = opts.connectionStats?.();
    let sessions = opts.sessionStats?.();
    // Module compiles finished in this window, with their wall times from
    // the moment each got a compile thread, so time spent waiting for one is
    // left out. Compiles run on the compile threads (ADR 074), so
    // `transpileMs` says how busy they were, not how long this thread was
    // held: lag that rises with it points at the work around a compile, such
    // as reading the source or writing the cache, not at the transform.
    // Overlapping compiles each count their whole span, so `total` can exceed
    // the window.
    //
    // `compileThreads` is busy/started threads at the sample. `compileQueued`
    // is how many compiles were waiting for a thread then, `compileQueuedMax`
    // the most that waited at once in the window, and `compileWaitMsMax` the
    // longest any compile that got a thread in the window had waited for it:
    // a wait that climbs means the pool is too small for the load.
    // `compileThreadFailures` counts compiles failed because their thread
    // died, ran out of memory or ran past the time limit.
    let compiles = takeModuleCompileStats();
    let compilePool = opts.compilePoolStats?.();
    // `definitionThreads`, `definitionQueued`, `definitionQueuedMax`,
    // `definitionWaitMsMax` and `definitionThreadFailures` say the same of
    // the Node definition threads, where a parse or a resolve is one job. A
    // resolve that needs a module parsed parses it on its own thread, so that
    // parse neither queues nor counts as a busy thread of its own.
    let definitionPool = opts.definitionPoolStats?.();
    // The realm event line toward synapse. `realmEventQueueAgeMs` is how long
    // the oldest event still waiting to start has waited — the delay a
    // subscriber sees on top of the send itself — and is the number to alert
    // on: a queue that drains keeps it near zero however deep the burst.
    // `realmEventBackPressure` counts sends synapse (or the proxy in front of
    // it) answered as overloaded in this window.
    let realmEvents = realmEventDispatcher().takeStats();
    log.info(
      `eventLoopLagMs(mean/p99/max)=${meanLagMs.toFixed(0)}/${p99LagMs.toFixed(0)}/${maxLagMs.toFixed(0)} ` +
        `inFlightSearch=${inFlightSearch} searchRequests=${searchRequests} ` +
        `searchLoad=${searchLoad.toFixed(2)} ` +
        `realmSearchLoadMax=${(busiest?.sustained ?? 0).toFixed(2)} ` +
        (connections
          ? `dbConnections=${connections.inUse}/${connections.limit} ` +
            `dbWaiting=${connections.waiting} ` +
            `dbWaitingAtShare=${connections.waitingAtShare} ` +
            `dbOldestWaitMs=${connections.oldestWaitMs.toFixed(0)} ` +
            `dbHolds=${connections.holds} `
          : '') +
        (sessions
          ? `dbIdleInTx=${sessions.idleInTransaction} ` +
            `dbIdleInTxMaxMs=${sessions.idleInTransactionMaxMs} ` +
            `dbAdvisoryWaiters=${sessions.advisoryWaiters} ` +
            `dbAdvisoryWaitMaxMs=${sessions.advisoryWaitMaxMs} `
          : '') +
        `transpiles=${compiles.count} ` +
        `transpileMs(total/max)=${compiles.totalMs.toFixed(0)}/${compiles.maxMs.toFixed(0)} ` +
        (compilePool
          ? `compileThreads=${compilePool.busyThreads}/${compilePool.threads} ` +
            `compileQueued=${compilePool.queued} ` +
            `compileQueuedMax=${compilePool.queuedMax} ` +
            `compileWaitMsMax=${compilePool.waitMsMax.toFixed(0)} ` +
            `compileThreadFailures=${compilePool.threadFailures} `
          : '') +
        (definitionPool
          ? `definitionThreads=${definitionPool.busyThreads}/${definitionPool.threads} ` +
            `definitionQueued=${definitionPool.queued} ` +
            `definitionQueuedMax=${definitionPool.queuedMax} ` +
            `definitionWaitMsMax=${definitionPool.waitMsMax.toFixed(0)} ` +
            `definitionThreadFailures=${definitionPool.threadFailures} `
          : '') +
        `realmEventsQueued=${realmEvents.queuedEvents} ` +
        `realmEventQueuedKB=${(realmEvents.queuedBytes / 1024).toFixed(0)} ` +
        `realmEventQueueAgeMs=${realmEvents.oldestQueuedMs.toFixed(0)} ` +
        `realmEventSendsInFlight=${realmEvents.sendsInFlight} ` +
        `realmEventSends=${realmEvents.sends} ` +
        `realmEventSendMs(mean/max)=${realmEvents.sendMsMean.toFixed(0)}/${realmEvents.sendMsMax.toFixed(0)} ` +
        `realmEventFailedSends=${realmEvents.failedSends} ` +
        `realmEventBackPressure=${realmEvents.backPressure} ` +
        `realmEventsCoalesced=${realmEvents.coalesced} ` +
        `realmEventsDropped=${realmEvents.dropped} ` +
        `${formatHeapTelemetry(heap)}`,
    );
  }, intervalMs);
  // Don't keep the process alive solely for sampling.
  timer.unref?.();

  return () => {
    clearInterval(timer);
    histogram.disable();
  };
}
