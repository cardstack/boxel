import {
  type AffinityArgs,
  type AffinityType,
  type RenderRouteOptions,
  type PrerenderVisitArgs,
  type ReleaseBatchArgs,
  type RenderVisitResponse,
  emitAutomationRunEvent,
  logger,
  type RunCommandResponse,
  type CaptureRequestSpec,
  type OnDemandCaptureFormat,
  type CapturePrerenderResponse,
} from '@cardstack/runtime-common';
import { BrowserManager } from './browser-manager.ts';
import {
  PagePool,
  StandbyTargetNotReadyError,
  type ConsoleErrorEntry,
} from './page-pool.ts';
import {
  RenderRunner,
  type ModuleAttemptArgs,
  type ModuleRouteResponse,
  type Timings,
} from './render-runner.ts';
import { isEnvironmentMode, serviceURL } from '../lib/dev-service-registry.ts';
import {
  isAffinityOfRealm,
  isRealmAuthorityAffinityKey,
  isRunAffinityKey,
  isUserRealmSetAffinityKey,
  renderSessionOf,
  routingAffinityKeyOf,
  toAffinityKey,
} from './affinity.ts';
import { PrerenderCancelledError, throwIfAborted } from './prerender-cancel.ts';
import { AffinityActivityTracker } from './affinity-activity.ts';
import { AsyncSemaphore } from './async-semaphore.ts';
import { runCapacityOf } from './run-capacity.ts';
import {
  UnresponsiveTabTracker,
  type UnresponsiveTabReport,
} from './unresponsive-tab-tracker.ts';
import { formatHeapTelemetry, heapTelemetry } from './heap-telemetry.ts';
import {
  CHROME_MEMORY_READ_BUDGET_MS,
  formatChromeProcessMemory,
  readCgroupMemory,
  readChromeProcessMemory,
  readMemoryLimitMB,
  type VisitMemory,
} from './chrome-memory.ts';
import { RendererMemoryGuard } from './renderer-memory-guard.ts';
import { PageCreationRecovery } from './page-creation-recovery.ts';
import { RendererCrashedTabError } from './renderer-crash.ts';
import { raceNodeTimeout, TIMED_OUT } from './node-race.ts';
import { maybeAutoCaptureHeapSnapshot } from './heap-snapshot.ts';
import {
  type BatchOwner,
  computeBatchClearCacheGate,
} from './batch-ownership-gate.ts';
import {
  batchStaleAfterMs,
  BROWSER_RESTART_PROBE_TIMEOUT_MS,
} from './prerender-constants.ts';
import { cardRenderTimeout } from './utils.ts';
import {
  AffinitySnapshotSampler,
  type PeakRegistration,
  decorateRenderErrorsWithTimings,
} from './render-settlement.ts';

const log = logger('prerenderer');
const defaultHostURL = isEnvironmentMode()
  ? serviceURL('host')
  : 'https://localhost:4200';
const boxelHostURL = process.env.BOXEL_HOST_URL ?? defaultHostURL;
const DEFAULT_AFFINITY_IDLE_EVICT_MS = 12 * 60 * 60 * 1000;

type PoolMeta = {
  pageId: string;
  affinityType: AffinityType;
  affinityValue: string;
  reused: boolean;
  evicted: boolean;
  timedOut: boolean;
};

// The attempt's arguments, less what the Prerenderer supplies itself.
type ModuleCallArgs = Omit<ModuleAttemptArgs, 'onTabAcquired'>;

export class Prerenderer {
  #stopped = false;
  #browserManager: BrowserManager;
  #pagePool: PagePool;
  #renderRunner: RenderRunner;
  #cleanupInterval: NodeJS.Timeout | undefined;
  // CS-10872: periodic queue-depth snapshot log timer. Quick visibility
  // into fleet health (tabs, per-affinity pending) without chasing an
  // incident. `unref()` so the timer never blocks process exit; cleared
  // on `stop()` for test isolation.
  #queueSnapshotInterval: NodeJS.Timeout | undefined;
  #affinityIdleEvictMs: number;
  #semaphore: AsyncSemaphore;
  #restartInFlight: Promise<void> | null = null;
  #pageCreationRecovery = new PageCreationRecovery({
    failingSince: () => this.#pagePool.pageCreationFailingSince,
    isBlocked: () => this.#stopped || this.#restartInFlight !== null,
    browserAnswers: () =>
      this.#browserManager.answersWithin(BROWSER_RESTART_PROBE_TIMEOUT_MS),
    refill: () => this.#pagePool.retryFailedPageCreation(),
    restart: () => this.#restartBrowser(),
  });
  // Count of actual browser restarts performed (coalesced callers share
  // one). Read by tests to assert a flow did NOT pay a restart — e.g. a
  // visit following a cancelled render must acquire a fresh page rather
  // than detour through the restart recovery lane.
  #browserRestartCount = 0;
  // Decides when timeouts on unresponsive tabs call for checking the browser
  // rather than just the tab retirements their evictions already do.
  #unresponsiveTabs = new UnresponsiveTabTracker();
  // Set while `#recycleIfBrowserUnresponsive` waits on the browser's answer.
  #unresponsiveCheckInFlight = false;
  // Kills a runaway renderer before it takes the task to its memory limit.
  // See renderer-memory-guard.ts.
  #memoryGuard: RendererMemoryGuard;
  // `clearCache` batch ownership. Maps affinityKey to the batches holding the
  // affinity's warm loader, batch id → when each last started a visit there.
  // Several at once is normal: index passes of one realm run one per writer
  // lane, each beside its own `prerender_html` job. See `#gateClearCache` and
  // `batch-ownership-gate.ts` for the policy. A batch's entry is added on its
  // visits and removed by its own `releaseBatch`, by a successor dropping it
  // as finished, or by affinity disposal.
  #batchOwnership = new Map<string, Map<string, number>>();

  // CS-10872 (affinity-snapshot diagnostic): per-affinity tracker of
  // in-flight + queued Prerenderer calls. Populated on every
  // `prerenderVisit` / `prerenderModule` entry and read by
  // `#affinitySnapshotSampler` at render-settle time.
  #affinityActivity = new AffinityActivityTracker();

  // CS-10872 (affinity-snapshot diagnostic): peak-sampling state lives
  // in its own class now — see `render-settlement.ts`. The Prerenderer
  // holds one sampler, registers each `prerenderVisit` / `prerenderModule`
  // with it, and hands the resulting `PeakRegistration` to the method's
  // finally block.
  #affinitySnapshotSampler!: AffinitySnapshotSampler;

  constructor(options: {
    serverURL: string;
    maxPages?: number;
    registerWithManager?: boolean;
    // The memory of the task this server runs in, in MiB, when the deployment
    // names it. The renderer memory guard measures against it.
    taskMemoryMB?: number;
  }) {
    let maxPages = options.maxPages ?? 5;
    this.#semaphore = new AsyncSemaphore(maxPages);
    this.#browserManager = new BrowserManager();
    // Local HTTPS dev (vite on https://localhost:4200 with HTTP/2) needs
    // a more generous standby navigation timeout than the 30s default.
    // The host bundle's first cold-start over h2 multiplexes ~1000+
    // module requests through vite's optimizer; on a cold runner the
    // initial `_standby` load can comfortably exceed 30s even though
    // the server is healthy. Configurable via env so production /
    // hosted runners can keep the tighter default.
    let standbyTimeoutMs =
      parseInt(process.env.PRERENDER_STANDBY_TIMEOUT_MS ?? '', 10) || undefined;
    this.#pagePool = new PagePool({
      maxPages,
      serverURL: options.serverURL,
      registerWithManager: options.registerWithManager,
      browserManager: this.#browserManager,
      boxelHostURL,
      renderSemaphore: this.#semaphore,
      ...(standbyTimeoutMs ? { standbyTimeoutMs } : {}),
      onAffinityDisposed: (affinityKey) => {
        // Affinity tear-down implies the warm loader is gone, so any
        // owner entry for that affinity is now meaningless. Clear it
        // proactively so the next batch doesn't inherit a stale owner.
        if (this.#batchOwnership.delete(affinityKey)) {
          log.debug(
            `batch ownership cleared for ${affinityKey} due to affinity disposal`,
          );
        }
        // Drop the affinity's icon memo with the rest of its warm state.
        // Disposal also clears the ownership entry above, which makes the
        // owner-matched clear in `releaseBatch` a no-op for this affinity —
        // without this, a job whose affinity is disposed mid-run (cancel,
        // idle eviction, capacity pressure) would leave its memo behind
        // until another job for the same realm replaced it. A still-running
        // job just re-renders each type's icon once as the memo re-warms.
        this.#renderRunner.clearIconMemo(affinityKey);
        // And the auth its tabs last ran with, which only decides whether
        // those tabs can serve the next render.
        this.#renderRunner.clearAuthCache(affinityKey);
      },
    });
    this.#renderRunner = new RenderRunner({
      pagePool: this.#pagePool,
      boxelHostURL,
      onUnresponsiveTab: (report) => this.#noteUnresponsiveTab(report),
    });
    this.#affinitySnapshotSampler = new AffinitySnapshotSampler({
      pagePool: this.#pagePool,
      tracker: this.#affinityActivity,
    });
    this.#affinityIdleEvictMs = this.#resolveAffinityIdleEvictMs();
    this.#startCleanupLoop();
    this.#startQueueSnapshotLoop();
    this.#memoryGuard = new RendererMemoryGuard({
      readCgroup: () => readCgroupMemory('/sys/fs/cgroup'),
      readMemory: async () => {
        let memory = await raceNodeTimeout(
          readChromeProcessMemory(this.#browserManager.browserPid()),
          CHROME_MEMORY_READ_BUDGET_MS,
        );
        return memory === TIMED_OUT ? null : memory;
      },
      readLimit: () =>
        readMemoryLimitMB('/sys/fs/cgroup', {
          taskMemoryMB: options.taskMemoryMB,
        }),
    });
    this.#memoryGuard.start();
    void this.#pagePool.warmStandbys().catch((e) => {
      if (e instanceof StandbyTargetNotReadyError) {
        log.debug(
          'Prerenderer startup skipped standby warmup because the Boxel host target is not ready yet:',
          e,
        );
        return;
      }
      log.warn('Failed to warm standby pages during prerenderer startup:', e);
    });
  }

  set serverURL(url: string) {
    this.#pagePool.serverURL = url;
  }

  // Each affinity is reported under the key the manager routes it by
  // (`routingAffinityKeyOf`): a realm's session affinities as the realm's own
  // key, and an automation run's affinity as itself.
  getWarmAffinities(): string[] {
    return [
      ...new Set(this.#pagePool.getWarmAffinities().map(routingAffinityKeyOf)),
    ];
  }

  // A realm's row under the realm's key, built from its realm-authority
  // affinities: idle only when every one of them is, with their tabs summed
  // and the highest priority any of them has waiting. A tab of a reader's or
  // an anonymous session serves only that session, so it is no warmth another
  // request routed to the realm can use, and its queue doesn't hold up the
  // realm's own renders. An automation run's affinity has a row of its own,
  // under its own key, which the manager routes runs by.
  getVacancySnapshot(): Record<
    string,
    { idle: boolean; tabCount: number; maxPendingPriority?: number }
  > {
    let snapshot: Record<
      string,
      { idle: boolean; tabCount: number; maxPendingPriority?: number }
    > = {};
    for (let [affinityKey, vacancy] of Object.entries(
      this.#pagePool.getVacancySnapshot(),
    )) {
      if (
        !isRealmAuthorityAffinityKey(affinityKey) &&
        !isRunAffinityKey(affinityKey) &&
        !isUserRealmSetAffinityKey(affinityKey)
      ) {
        continue;
      }
      let realmKey = routingAffinityKeyOf(affinityKey);
      let row = snapshot[realmKey];
      if (!row) {
        snapshot[realmKey] = { ...vacancy };
        continue;
      }
      row.idle = row.idle && vacancy.idle;
      row.tabCount += vacancy.tabCount;
      if (
        vacancy.maxPendingPriority !== undefined &&
        (row.maxPendingPriority === undefined ||
          vacancy.maxPendingPriority > row.maxPendingPriority)
      ) {
        row.maxPendingPriority = vacancy.maxPendingPriority;
      }
    }
    return snapshot;
  }

  // CS-10872: richer-than-vacancy snapshot used by prerender-app's
  // periodic fleet-health log line. Kept off the manager heartbeat
  // (operators read this locally) so we don't inflate every heartbeat.
  getQueueDepthSnapshot() {
    return this.#pagePool.getQueueDepthSnapshot();
  }

  // Manager heartbeats should reflect the pool's live tab capacity, not
  // the constructor fallback. Under the dynamic-pool config this value
  // mutates between MIN and MAX as expansion / contraction runs.
  get currentPoolCapacity(): number {
    return this.#pagePool.currentMaxPages;
  }

  // Whether the browser is failing to make pages, reported on every manager
  // heartbeat. See `PagePool.pageCreationFailing`.
  get pageCreationFailing(): boolean {
    return this.#pagePool.pageCreationFailing;
  }

  // Called on every manager heartbeat. See `PageCreationRecovery`.
  async retryFailedPageCreation(): Promise<void> {
    await this.#pageCreationRecovery.run();
  }

  // Test-only seam — see PagePool.__test_seedRevokedException.
  __test_seedRevokedException(
    pageId: string,
    entry: ConsoleErrorEntry,
    exceptionId: number,
  ): void {
    this.#pagePool.__test_seedRevokedException(pageId, entry, exceptionId);
  }

  async stop(): Promise<void> {
    // Set before anything is torn down rather than after. The render entry
    // points and `#runRestart`'s trailing re-warm all read this, and a stop
    // that lands while a restart is in flight has to be visible to them
    // before `closeAll()` starts — otherwise the re-warm relaunches the
    // browser this method is on its way to closing.
    this.#stopped = true;
    if (this.#cleanupInterval) {
      clearInterval(this.#cleanupInterval);
      this.#cleanupInterval = undefined;
    }
    if (this.#queueSnapshotInterval) {
      clearInterval(this.#queueSnapshotInterval);
      this.#queueSnapshotInterval = undefined;
    }
    this.#memoryGuard.stop();
    this.#affinitySnapshotSampler.shutdown();
    await this.#pagePool.closeAll();
    await this.#browserManager.stop();
  }

  async disposeAffinity({
    affinityType,
    affinityValue,
  }: {
    affinityType: AffinityType;
    affinityValue: string;
  }): Promise<void> {
    // A realm's affinity goes with every session affinity it was split into.
    let realmKey = toAffinityKey({ affinityType, affinityValue });
    let affinityKeys = new Set([
      realmKey,
      ...this.#pagePool
        .getAffinityKeys()
        .filter((key) => isAffinityOfRealm(key, realmKey)),
    ]);
    for (let affinityKey of affinityKeys) {
      await this.#pagePool.disposeAffinity(affinityKey);
    }
  }

  // Block until the standby pool has reached its desired count. The
  // constructor and `disposeAffinity` both kick refill fire-and-forget;
  // tests that need a fresh tab in their *next* `prerenderVisit` call
  // (rather than racing the kicked refill) await this instead. Wraps
  // `PagePool.warmStandbys`, which dedupes against any in-flight kick.
  async warmStandbys(): Promise<void> {
    await this.#pagePool.warmStandbys();
  }

  // Recycle the whole browser to pick up a redeployed host. Reuses the
  // failure-recovery restart path (closeAll → restart Chrome → re-warm
  // standbys); the full browser restart also clears Chrome's HTTP cache, so
  // re-warmed pages reload the current host shell rather than a cached stale
  // bundle. Coalesced via the same in-flight guard as #restartBrowser, so
  // overlapping recycle signals collapse to one restart.
  async recycle(): Promise<void> {
    log.info('Recycling prerender browser to pick up a redeployed host');
    await this.#restartBrowser();
  }

  // Emit the `render cancelled` log line (format from CS-10872)
  // and, on a `rendering`-state cancel, tear down the affinity so
  // the next request gets a fresh tab rather than one whose
  // Puppeteer ops are still running from the cancelled render.
  // Best-effort: disposal failure is logged but not propagated —
  // the caller already left, there's no response to fail.
  async #handlePrerenderCancel(
    err: PrerenderCancelledError,
    affinityKey: string,
    startedAt: number,
    target: string,
  ): Promise<void> {
    let elapsed = Date.now() - startedAt;
    log.info(
      `render cancelled after ${elapsed}ms in state=${err.state} ` +
        `affinity=${affinityKey} target=${target} ` +
        `reason=${err.reason ?? '<none>'}`,
    );
    if (err.state === 'rendering') {
      try {
        // Closing the page is what interrupts any CDP call the
        // cancelled render abandoned mid-flight. The teardown is
        // awaited: the caller is gone, so nothing is delayed by
        // waiting, and by the time the cancellation propagates the
        // pool's slot accounting has already released this page —
        // the affinity's next visit materializes a fresh page
        // instead of racing a background close at the pool ceiling
        // (which reads as "no standby available" and needlessly
        // routes that visit through the browser-restart recovery
        // lane). A waiter that received the tab-queue lease in the
        // window between release and this disposal is covered too:
        // PagePool revalidates the lease after acquire and re-selects
        // a live page rather than handing back the doomed one.
        // The shared BrowserContext is retained so the next visit
        // reuses the warm HTTP cache rather than paying the cold
        // module-source waterfall. An automation run's affinity is the
        // exception: the pool closes its context with its tab, since a
        // run never opens a page in one.
        await this.#pagePool.disposeAffinity(affinityKey, {
          retainSharedContext: true,
        });
      } catch (disposeErr: any) {
        log.warn(
          `failed to dispose affinity ${affinityKey} after cancel: ${
            disposeErr?.message ?? disposeErr
          }`,
        );
      }
    }
  }

  // Release this batch's hold on an affinity's warm loader. Called from
  // `IndexRunner`'s `finally` blocks and via the `/release-batch` HTTP
  // endpoint. Removes only the releasing batch's entry, so a concurrent batch
  // on the same affinity keeps its protection. The release names the realm,
  // and the batch's renders ran on one of the realm's session affinities, so
  // it is released from each of them; a batch id names one batch, so no other
  // batch's hold goes with it.
  async releaseBatch({
    batchId,
    affinityType,
    affinityValue,
  }: ReleaseBatchArgs): Promise<void> {
    let realmKey = toAffinityKey({ affinityType, affinityValue });
    let affinityKeys = new Set(
      [
        ...this.#batchOwnership.keys(),
        ...this.#renderRunner.iconMemoAffinityKeys,
      ].filter((key) => isAffinityOfRealm(key, realmKey)),
    );
    for (let affinityKey of affinityKeys) {
      let owners = this.#batchOwnership.get(affinityKey);
      if (owners?.delete(batchId)) {
        if (owners.size === 0) {
          this.#batchOwnership.delete(affinityKey);
        }
        log.debug(`batch ${batchId} released its hold on ${affinityKey}`);
      }
      // The batch's icon memo has no readers once it releases (a later job
      // carries a different job key), so drop it rather than letting it
      // idle. Only this batch's: a concurrent job's memo is still being read.
      this.#renderRunner.releaseIconMemo(affinityKey, batchId);
    }
  }

  // Read-only observability accessor used by tests. Callers outside of
  // tests should not rely on this; it's a debugging surface, not a
  // stable API.
  getBrowserRestartCount(): number {
    return this.#browserRestartCount;
  }

  // Read-only observability accessor used by tests. Callers outside of
  // tests should not rely on this shape; it's a debugging surface, not a
  // stable API.
  getBatchOwnership(affinityKey: string): BatchOwner[] {
    return [...(this.#batchOwnership.get(affinityKey) ?? [])].map(
      ([batchId, since]) => ({ batchId, since }),
    );
  }

  // Read-only observability accessor used by tests. Callers outside of
  // tests should not rely on this shape; it's a debugging surface, not a
  // stable API.
  getIconMemo(affinityKey: string, jobId?: string) {
    return this.#renderRunner.getIconMemo(affinityKey, jobId);
  }

  // Back-compat static re-export: older callers / tests reference
  // `Prerenderer.decorateRenderErrorsWithTimings`. Delegates to the free
  // function in `render-settlement.ts`.
  static decorateRenderErrorsWithTimings = decorateRenderErrorsWithTimings;

  #gateClearCache<
    T extends PrerenderVisitArgs & {
      opts?: { timeoutMs?: number; simulateTimeoutMs?: number };
    },
  >(args: T): T {
    let affinityKey = toAffinityKey({
      affinityType: args.affinityType,
      affinityValue: args.affinityValue,
      auth: args.auth,
    });
    let owners = this.#batchOwnership.get(affinityKey);
    let decision = computeBatchClearCacheGate(args, owners, Date.now(), {
      staleAfterMs: batchStaleAfterMs,
      isInFlight: (batchId) =>
        this.#affinityActivity.hasBatchInFlight(affinityKey, batchId),
    });
    for (let batchId of decision.drop ?? []) {
      owners?.delete(batchId);
      this.#renderRunner.releaseIconMemo(affinityKey, batchId);
    }
    if (decision.claim) {
      if (!owners) {
        owners = new Map();
        this.#batchOwnership.set(affinityKey, owners);
      }
      owners.set(decision.claim.batchId, decision.claim.since);
    } else if (owners?.size === 0) {
      this.#batchOwnership.delete(affinityKey);
    }
    if (decision.log) {
      log[decision.log.level](decision.log.message);
    }
    return decision.gatedArgs as T;
  }

  async prerenderModule(args: ModuleCallArgs) {
    return await this.#renderFromModule(args, 'module', args.url, (attempt) =>
      this.#renderRunner.prerenderModuleAttempt(attempt),
    );
  }

  // The icon that the definition `name`, exported by the module `url`,
  // declares. It takes a module render's queue, retries and time limit.
  async prerenderDefinitionIcon({
    name,
    ...args
  }: ModuleCallArgs & { name: string }) {
    return await this.#renderFromModule(
      args,
      'definition icon',
      `${args.url}/${name}`,
      (attempt) =>
        this.#renderRunner.prerenderDefinitionIconAttempt({ ...attempt, name }),
    );
  }

  async #renderFromModule<R extends ModuleRouteResponse>(
    {
      affinityType,
      affinityValue,
      realm,
      url,
      auth,
      opts,
      renderOptions,
      separateTab,
      priority,
      signal,
    }: ModuleCallArgs,
    label: string,
    // What is rendered, for logs.
    target: string,
    runAttempt: (args: ModuleAttemptArgs) => Promise<{
      response: R;
      timings: Timings;
      pool: PoolMeta;
    }>,
  ): Promise<{
    response: R;
    timings: Timings;
    pool: PoolMeta;
  }> {
    if (this.#stopped) {
      throw new Error('Prerenderer has been stopped and cannot be used');
    }
    let affinityKey = toAffinityKey({
      affinityType,
      affinityValue,
      auth,
      separateTab,
    });
    let activity = this.#affinityActivity.record(
      affinityKey,
      url,
      'module',
      'module',
      priority,
    );
    // Declared before the try so the finally releases both even if the
    // register call itself throws synchronously (e.g. setInterval
    // fails under pressure). Without this, `activity` would leak.
    let poller: PeakRegistration | undefined;
    try {
      poller = this.#affinitySnapshotSampler.register(
        affinityKey,
        activity.handle,
      );
      let overallStart = Date.now();
      let attemptOptions = renderOptions;
      let lastResult:
        | {
            response: R;
            timings: Timings;
            pool: PoolMeta;
          }
        | undefined;
      // CS-10872: `totalElapsedMs` must cover only the attempt whose
      // result we return, not earlier retries. Reset the marker at the
      // top of each iteration so launch+render still sums to ~total.
      let attemptStart = Date.now();
      let freshTabRetried = false;
      let fetchRetried = false;
      let attemptOpts = opts;
      // A retry after a failed fetch gets only what is left of the one time
      // limit a single render has, so that it ends before the caller, whose
      // own limit is sized for one render, gives up on both.
      let fetchRetryDeadline =
        overallStart + (opts?.timeoutMs ?? cardRenderTimeout);
      for (let attempt = 0; attempt < 3; attempt++) {
        throwIfAborted(signal);
        attemptStart = Date.now();
        let result: {
          response: R;
          timings: Timings;
          pool: PoolMeta;
        };
        try {
          result = await runAttempt({
            affinityType,
            affinityValue,
            realm,
            url,
            auth,
            opts: attemptOpts,
            renderOptions: attemptOptions,
            separateTab,
            priority,
            signal,
            onTabAcquired: activity.markRunning,
          });
        } catch (e) {
          // Caller cancelled — log + conditionally evict, then
          // propagate. Don't restart the browser.
          if (e instanceof PrerenderCancelledError) {
            await this.#handlePrerenderCancel(
              e,
              affinityKey,
              overallStart,
              url,
            );
            throw e;
          }
          // The pool had only a crashed tab to give. The browser is fine, so
          // a restart would only cost every other affinity its warm tabs.
          if (e instanceof RendererCrashedTabError) {
            log.warn(
              `${label} prerender of ${target} (realm ${realm}): ${e.message}`,
            );
            throw e;
          }
          log.error(
            `${label} prerender attempt for ${target} (realm ${realm}) failed with error, restarting browser`,
            e,
          );
          await this.#restartBrowser();
          try {
            result = await runAttempt({
              affinityType,
              affinityValue,
              realm,
              url,
              auth,
              opts: attemptOpts,
              renderOptions: attemptOptions,
              separateTab,
              priority,
              signal,
              onTabAcquired: activity.markRunning,
            });
          } catch (e2) {
            if (e2 instanceof PrerenderCancelledError) {
              await this.#handlePrerenderCancel(
                e2,
                affinityKey,
                overallStart,
                url,
              );
              throw e2;
            }
            log.error(
              `${label} prerender attempt for ${target} (realm ${realm}) failed again after browser restart`,
              e2,
            );
            throw e2;
          }
        }
        lastResult = result;

        // A fetch that failed at the network layer is rarely the module's
        // fault, so its error is marked: a definition lookup that reads it
        // refuses as retryable rather than reporting that the type doesn't
        // exist. An import that can never be fetched is marked too, until
        // `TRANSIENT_MODULE_FAILURE_LIMIT` renders in a row have failed.
        let fetchFailure = this.#renderRunner.moduleFetchFailure(result);
        if (fetchFailure && result.response.error) {
          result.response.error.error.gatewayFailure = true;
        }

        let retrySignature = this.#renderRunner.shouldRetryWithClearCache(
          result.response,
        );
        let isClearCacheAttempt = attemptOptions?.clearCache === true;

        if (!isClearCacheAttempt && retrySignature) {
          log.warn(
            `retrying ${label} prerender for ${target} with clearCache due to error signature: ${retrySignature.join(
              ' | ',
            )}`,
          );
          attemptOptions = {
            ...(attemptOptions ?? {}),
            clearCache: true,
          };
          continue;
        }

        if (isClearCacheAttempt && retrySignature && result.response.error) {
          log.warn(
            `${label} prerender retry with clearCache did not resolve error signature ${retrySignature.join(
              ' | ',
            )} for ${target}`,
          );
        }

        let failedChunk = result.pool.evicted
          ? this.#renderRunner.failedHostChunkImport(result.response.error)
          : undefined;
        if (failedChunk && !freshTabRetried) {
          // The evicted tab can never import that chunk again, but a fresh
          // tab fetches it anew, so the next attempt gets one.
          log.warn(
            `retrying ${label} prerender for ${target} on a fresh tab: the evicted tab failed to import host chunk ${failedChunk}`,
          );
          freshTabRetried = true;
          continue;
        }
        if (failedChunk) {
          log.warn(
            `${label} prerender for ${target} failed to import host chunk ${failedChunk} on a fresh tab too`,
          );
        }

        if (fetchFailure && !failedChunk && !fetchRetried) {
          let attemptMs = Date.now() - attemptStart;
          let remainingMs = fetchRetryDeadline - Date.now();
          // A retry left less time than the failed attempt took is unlikely
          // to finish, so the failed attempt's result stands.
          if (remainingMs >= attemptMs) {
            log.warn(
              `retrying ${label} prerender for ${target} with ${remainingMs}ms left: the attempt failed a fetch: ${fetchFailure}`,
            );
            fetchRetried = true;
            attemptOpts = { ...opts, timeoutMs: remainingMs };
            continue;
          }
          log.warn(
            `not retrying ${label} prerender for ${target}: the attempt failed a fetch after ${attemptMs}ms and ${Math.max(
              0,
              remainingMs,
            )}ms remain: ${fetchFailure}`,
          );
        } else if (fetchFailure && !failedChunk) {
          log.error(
            `${label} prerender for ${target} failed a fetch on its retry too: ${fetchFailure}`,
          );
        }

        Prerenderer.decorateRenderErrorsWithTimings(
          result.response,
          result.timings,
          Date.now() - attemptStart,
          {
            affinitySnapshot: poller.currentPeak(),
            priority,
            tabReused: result.pool?.reused,
          },
        );
        return result;
      }
      if (lastResult) {
        if (lastResult.response.error) {
          log.error(
            `${label} prerender attempts exhausted for ${target} in realm ${realm}, returning last error response`,
          );
        }
        Prerenderer.decorateRenderErrorsWithTimings(
          lastResult.response,
          lastResult.timings,
          Date.now() - attemptStart,
          {
            affinitySnapshot: poller.currentPeak(),
            priority,
            tabReused: lastResult.pool?.reused,
          },
        );
        return lastResult;
      }
      throw new Error(`${label} prerender attempts exhausted for ${target}`);
    } finally {
      poller?.stop();
      activity.release();
    }
  }

  async runCommand({
    userId,
    runRealm,
    auth,
    command,
    commandInput,
    opts,
    priority,
    signal,
  }: {
    // The user a command runs for, on their own affinity. An automation run
    // names its realm instead, and runs on that realm's run affinity, keyed
    // by the identity its run token acts as (ADR 025 §1.2).
    userId?: string;
    runRealm?: string;
    auth: string;
    command: string;
    commandInput?: Record<string, unknown> | null;
    opts?: {
      timeoutMs?: number;
      tabWaitMs?: number;
      simulateTimeoutMs?: number;
    };
    // See prerenderModule for the priority contract.
    priority?: number;
    signal?: AbortSignal;
  }): Promise<{
    response: RunCommandResponse;
    timings: Timings;
    pool: PoolMeta;
  }> {
    if (this.#stopped) {
      throw new Error('Prerenderer has been stopped and cannot be used');
    }
    let affinity: AffinityArgs;
    if (runRealm) {
      if (renderSessionOf(auth).kind !== 'run') {
        throw new Error(
          `a command runs on a realm's affinity only for an automation run, whose auth is its run token`,
        );
      }
      affinity = { affinityType: 'realm', affinityValue: runRealm };
    } else if (userId) {
      affinity = { affinityType: 'user', affinityValue: userId };
    } else {
      throw new Error('a command needs the user it runs for, or its run realm');
    }
    let commandStart = Date.now();
    let affinityKey = toAffinityKey({ ...affinity, auth });
    try {
      let result = await this.#renderRunner.runCommandAttempt({
        ...affinity,
        auth,
        command,
        commandInput,
        opts,
        priority,
        signal,
      });
      Prerenderer.decorateRenderErrorsWithTimings(
        result.response,
        result.timings,
        Date.now() - commandStart,
        { priority, tabReused: result.pool?.reused },
      );
      return result;
    } catch (e) {
      if (e instanceof PrerenderCancelledError) {
        await this.#handlePrerenderCancel(
          e,
          affinityKey,
          commandStart,
          command,
        );
        throw e;
      }
      log.error(`command run attempt failed (${affinityKey})`, e);
      throw e;
    }
  }

  async prerenderCapture({
    realm,
    url,
    auth,
    format,
    captureSpec,
    renderOptions,
    priority,
    opts,
    signal,
  }: {
    realm: string;
    url: string;
    auth: string;
    format: OnDemandCaptureFormat;
    captureSpec?: CaptureRequestSpec;
    renderOptions?: RenderRouteOptions;
    priority?: number;
    opts?: { timeoutMs?: number; simulateTimeoutMs?: number };
    signal?: AbortSignal;
  }): Promise<{
    response: CapturePrerenderResponse;
    timings: Timings;
    pool: PoolMeta;
  }> {
    if (this.#stopped) {
      throw new Error('Prerenderer has been stopped and cannot be used');
    }
    let cdpCaptureStart = Date.now();
    let affinityKey = toAffinityKey({
      affinityType: 'realm',
      affinityValue: realm,
      auth,
    });
    try {
      // Both attempts share the one time limit a single render has, so a
      // retry keeps the capture inside the request and job deadlines sized
      // for one render — the same bound a file capture's extract and render
      // share in `runCaptureAttempt`.
      let deadline = Date.now() + (opts?.timeoutMs ?? cardRenderTimeout);
      let attempt = (timeoutMs?: number) =>
        this.#renderRunner.runCaptureAttempt({
          affinityType: 'realm',
          affinityValue: realm,
          realm,
          url,
          auth,
          format,
          ...(captureSpec ? { captureSpec } : {}),
          ...(renderOptions ? { renderOptions } : {}),
          priority,
          opts: timeoutMs === undefined ? opts : { ...opts, timeoutMs },
          signal,
        });
      let attemptStart = Date.now();
      let result = await attempt();
      let attemptMs = Date.now() - attemptStart;
      // A fetch that failed at the network layer failed the capture with it.
      // The capture gets one more attempt — on a fresh tab when the failure
      // evicted this one, as a visit does when its tab fails to import a host
      // chunk. A capture is a read, so repeating it is safe. A retry left
      // less time than the failed attempt took is unlikely to finish, so the
      // first result stands instead.
      let fetchFailure = this.#renderRunner.captureFetchFailure(result);
      let remainingMs = deadline - Date.now();
      if (fetchFailure && remainingMs < attemptMs) {
        log.warn(
          `not retrying capture of ${url}: the attempt failed a fetch after ${attemptMs}ms and ${Math.max(
            0,
            remainingMs,
          )}ms remain: ${fetchFailure}`,
        );
      } else if (fetchFailure) {
        log.warn(
          `retrying capture of ${url}${
            result.pool.evicted ? ' on a fresh tab' : ''
          } with ${remainingMs}ms left: the attempt failed a fetch: ${fetchFailure}`,
        );
        result = await attempt(remainingMs);
        let again = this.#renderRunner.captureFetchFailure(result);
        if (again) {
          log.error(
            `capture of ${url} failed a fetch on its retry too: ${again}`,
          );
        }
      }
      Prerenderer.decorateRenderErrorsWithTimings(
        result.response,
        result.timings,
        Date.now() - cdpCaptureStart,
        { priority, tabReused: result.pool?.reused },
      );
      return result;
    } catch (e) {
      if (e instanceof PrerenderCancelledError) {
        await this.#handlePrerenderCancel(e, affinityKey, cdpCaptureStart, url);
        throw e;
      }
      log.error(`capture attempt failed (url ${url})`, e);
      throw e;
    }
  }

  async prerenderVisit(
    rawArgs: PrerenderVisitArgs & {
      opts?: {
        timeoutMs?: number;
        simulateTimeoutMs?: number;
        // Test-only: see the matching field on `prerenderVisitAttempt`.
        simulateLegacyHost?: true;
      };
      signal?: AbortSignal;
      // Test-only hook fired right after a page is acquired and its
      // bucket has been reset. Used by tests that need to seed the
      // bucket via `__test_seedRevokedException` so the seed survives
      // into the merge step. Production callers don't pass this.
      onTabAcquired?: (info: { pageId: string }) => void;
    },
  ): Promise<{
    response: RenderVisitResponse;
    timings: Timings;
    pool: PoolMeta;
    memory?: VisitMemory;
  }> {
    if (this.#stopped) {
      throw new Error('Prerenderer has been stopped and cannot be used');
    }
    // Apply batch-ownership gating before the retry loop so the internal
    // retry-with-clearCache (see `retrySignature` handling below) operates
    // on options that have already been through the gate. The retry still
    // works regardless of ownership — it's the external caller's
    // clearCache that's policy-checked, not the server's own recovery.
    let {
      affinityType,
      affinityValue,
      realm,
      url,
      auth,
      visitType,
      renderOptions,
      fileData,
      types,
      cardTypes,
      opts,
      priority,
      jobId,
      batchId,
      captures,
      renderScope,
      cardSource,
    } = this.#gateClearCache(rawArgs);
    let signal = (rawArgs as { signal?: AbortSignal }).signal;
    let testOnTabAcquired = (
      rawArgs as { onTabAcquired?: (info: { pageId: string }) => void }
    ).onTabAcquired;
    let affinityKey = toAffinityKey({ affinityType, affinityValue, auth });
    let activity = this.#affinityActivity.record(
      affinityKey,
      url,
      'visit',
      'file',
      priority,
      batchId,
    );
    let onTabAcquired = (info: { pageId: string }) => {
      activity.markRunning();
      testOnTabAcquired?.(info);
    };
    // See `prerenderModule` — declared before the try so a synchronous
    // throw from `#registerPeakSampling` can't leak the activity entry.
    let poller: PeakRegistration | undefined;
    try {
      poller = this.#affinitySnapshotSampler.register(
        affinityKey,
        activity.handle,
      );
      let overallStart = Date.now();
      let attemptOptions = renderOptions;
      let lastResult:
        | {
            response: RenderVisitResponse;
            timings: Timings;
            pool: PoolMeta;
            memory?: VisitMemory;
          }
        | undefined;
      // CS-10872: see prerenderModule for why totalElapsedMs is
      // attempt-local rather than loop-wide.
      let attemptStart = Date.now();
      let freshTabRetried = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        throwIfAborted(signal);
        attemptStart = Date.now();
        let result: {
          response: RenderVisitResponse;
          timings: Timings;
          pool: PoolMeta;
          memory?: VisitMemory;
        };
        try {
          result = await this.#renderRunner.prerenderVisitAttempt({
            affinityType,
            affinityValue,
            realm,
            url,
            auth,
            visitType,
            opts,
            renderOptions: attemptOptions,
            fileData,
            types,
            cardTypes,
            priority,
            jobId,
            batchId,
            captures,
            renderScope,
            cardSource,
            signal,
            onTabAcquired,
          });
        } catch (e) {
          // Caller cancelled — log + conditionally evict, then
          // propagate. Don't restart the browser.
          if (e instanceof PrerenderCancelledError) {
            await this.#handlePrerenderCancel(
              e,
              affinityKey,
              overallStart,
              url,
            );
            throw e;
          }
          // The pool had only a crashed tab to give. The browser is fine, so
          // a restart would only cost every other affinity its warm tabs.
          if (e instanceof RendererCrashedTabError) {
            log.warn(
              `visit prerender of ${url} (realm ${realm}): ${e.message}`,
            );
            throw e;
          }
          log.error(
            `visit prerender attempt for ${url} (realm ${realm}) failed with error, restarting browser`,
            e,
          );
          await this.#restartBrowser();
          try {
            result = await this.#renderRunner.prerenderVisitAttempt({
              affinityType,
              affinityValue,
              realm,
              url,
              auth,
              visitType,
              opts,
              renderOptions: attemptOptions,
              fileData,
              types,
              cardTypes,
              priority,
              jobId,
              batchId,
              captures,
              renderScope,
              cardSource,
              signal,
              onTabAcquired,
            });
          } catch (e2) {
            if (e2 instanceof PrerenderCancelledError) {
              await this.#handlePrerenderCancel(
                e2,
                affinityKey,
                overallStart,
                url,
              );
              throw e2;
            }
            log.error(
              `visit prerender attempt for ${url} (realm ${realm}) failed again after browser restart`,
              e2,
            );
            throw e2;
          }
        }
        lastResult = result;

        // Retry with clearCache if any sub-pass produced a retry-worthy
        // signature. The retry re-runs all requested passes — matches
        // the existing per-call retry semantics.
        let retrySignature = this.#visitRetrySignature(result.response);
        let isClearCacheAttempt = attemptOptions?.clearCache === true;
        if (!isClearCacheAttempt && retrySignature) {
          log.warn(
            `retrying visit prerender for ${url} with clearCache due to error signature: ${retrySignature.join(
              ' | ',
            )}`,
          );
          attemptOptions = {
            ...(attemptOptions ?? {}),
            clearCache: true,
          };
          continue;
        }
        if (isClearCacheAttempt && retrySignature) {
          log.warn(
            `visit prerender retry with clearCache did not resolve error signature ${retrySignature.join(
              ' | ',
            )} for ${url}`,
          );
        }
        let failedChunk = result.pool.evicted
          ? this.#visitFailedHostChunkImport(result.response)
          : undefined;
        if (failedChunk && !freshTabRetried) {
          // See the matching retry in prerenderModule.
          log.warn(
            `retrying visit prerender for ${url} on a fresh tab: the evicted tab failed to import host chunk ${failedChunk}`,
          );
          freshTabRetried = true;
          continue;
        }
        if (failedChunk) {
          log.warn(
            `visit prerender for ${url} failed to import host chunk ${failedChunk} on a fresh tab too`,
          );
        }
        Prerenderer.decorateRenderErrorsWithTimings(
          result.response,
          result.timings,
          Date.now() - attemptStart,
          {
            affinitySnapshot: poller.currentPeak(),
            priority,
            tabReused: result.pool?.reused,
          },
        );
        return result;
      }
      if (lastResult) {
        Prerenderer.decorateRenderErrorsWithTimings(
          lastResult.response,
          lastResult.timings,
          Date.now() - attemptStart,
          {
            affinitySnapshot: poller.currentPeak(),
            priority,
            tabReused: lastResult.pool?.reused,
          },
        );
        return lastResult;
      }
      throw new Error(`visit prerender attempts exhausted for ${url}`);
    } finally {
      poller?.stop();
      activity.release();
    }
  }

  #visitRetrySignature(
    response: RenderVisitResponse,
  ): readonly string[] | undefined {
    // Consider any sub-response's error signature when deciding whether to
    // retry the whole visit with clearCache.
    for (let sub of [
      response.card,
      response.fileExtract,
      response.fileRender,
    ]) {
      if (!sub) continue;
      let signature = this.#renderRunner.shouldRetryWithClearCache(sub);
      if (signature) return signature;
    }
    return undefined;
  }

  #visitFailedHostChunkImport(
    response: RenderVisitResponse,
  ): string | undefined {
    for (let renderError of [
      response.pageUnusableError,
      response.card?.error,
      response.fileExtract?.error,
      response.fileRender?.error,
    ]) {
      let failedChunk = this.#renderRunner.failedHostChunkImport(renderError);
      if (failedChunk) return failedChunk;
    }
    return undefined;
  }

  async #restartBrowser(): Promise<void> {
    // Coalesce concurrent callers onto a single in-flight restart. Without
    // this, multiple failing visits in the same tick each trigger their own
    // closeAll + browser.close, which race on the same BrowserContexts and
    // produce "Failed to find context with id <X>" CDP errors as the second
    // caller tries to dispose contexts the first already disposed. Sharing
    // the promise also avoids redundantly tearing down + re-warming the
    // standby pool.
    if (this.#restartInFlight) {
      return this.#restartInFlight;
    }
    this.#restartInFlight = this.#runRestart().finally(() => {
      this.#restartInFlight = null;
    });
    return this.#restartInFlight;
  }

  // Reports that arrive while a restart is in flight describe tabs of the
  // browser being replaced, so they are dropped rather than counted against
  // its successor. Reports that arrive while a check is in flight are counted
  // but call for no second check.
  //
  // Not awaited by the reporter: the report comes from inside a render that
  // still holds its tab, and a restart's `closeAll` waits for that tab.
  #noteUnresponsiveTab(report: UnresponsiveTabReport): void {
    if (this.#stopped || this.#restartInFlight) {
      return;
    }
    let reason = this.#unresponsiveTabs.record(report);
    if (!reason || this.#unresponsiveCheckInFlight) {
      return;
    }
    this.#unresponsiveCheckInFlight = true;
    void this.#recycleIfBrowserUnresponsive(reason)
      .catch((e) => {
        log.error('Failed to recycle prerender browser:', e);
      })
      .finally(() => {
        this.#unresponsiveCheckInFlight = false;
      });
  }

  // Restarts Chrome only when the browser process itself stops answering.
  // While it answers, every tab the tracker counted is already retired by its
  // render's eviction, and closing each one ends its renderer process, so the
  // tabs of other realms carry on undisturbed. See unresponsive-tab-tracker.ts.
  //
  // The recycle kills Chrome before tearing the pool down. The restart path
  // closes every tab and context over CDP before closing the browser, which
  // fails fast against a crashed browser but waits out the protocol timeout,
  // call by call, against one that is connected and hung. Once the process
  // is gone every pending call rejects, the renders holding tabs on it fail
  // and release them, and the teardown runs through.
  async #recycleIfBrowserUnresponsive(reason: string): Promise<void> {
    let answers = await this.#browserManager.answersWithin(
      BROWSER_RESTART_PROBE_TIMEOUT_MS,
    );
    if (this.#stopped || this.#restartInFlight) {
      return;
    }
    if (answers) {
      log.warn(
        `Not recycling prerender browser: ${reason}; the browser answered within ${BROWSER_RESTART_PROBE_TIMEOUT_MS}ms, so retiring those tabs ends their renderers and leaves every other tab running`,
      );
      this.#unresponsiveTabs.reset();
      return;
    }
    this.#unresponsiveTabs.recordRecycle();
    log.warn(
      `Recycling prerender browser (recycle ${this.#unresponsiveTabs.recycleCount}): ${reason}; the browser did not answer within ${BROWSER_RESTART_PROBE_TIMEOUT_MS}ms`,
    );
    this.#browserManager.killBrowserProcess();
    await this.#restartBrowser();
  }

  async #runRestart(): Promise<void> {
    log.warn('Restarting prerender browser');
    this.#browserRestartCount++;
    // The teardown below closes every tab and context over CDP, and against a
    // browser that is connected but hung each call waits out the protocol
    // timeout in turn, holding the restart (and every request routed to this
    // server meanwhile) for many minutes. So a browser that does not answer
    // the probe is killed first, as the unresponsive-tab recycle does; the
    // pending calls then reject at once and the teardown runs through.
    if (
      !(await this.#browserManager.answersWithin(
        BROWSER_RESTART_PROBE_TIMEOUT_MS,
      ))
    ) {
      log.warn(
        `Prerender browser did not answer within ${BROWSER_RESTART_PROBE_TIMEOUT_MS}ms; killing it before the restart tears the pool down`,
      );
      this.#browserManager.killBrowserProcess();
    }
    await this.#pagePool.closeAll();
    if (this.#stopped) {
      // `stop()` arrived while this restart was in flight. Bringing a browser
      // back up now would outlive the shutdown that is already underway, and
      // re-warming into it would hold that shutdown open behind a pool the
      // process no longer needs.
      return;
    }
    await this.#browserManager.restartBrowser();
    // Every tab counted so far belonged to the browser just replaced.
    this.#unresponsiveTabs.reset();
    await this.#pagePool.warmStandbys().catch((e) => {
      log.error('Failed to warm standby pages after browser restart:', e);
    });
  }

  #resolveAffinityIdleEvictMs(): number {
    let envIdle = process.env.PRERENDER_AFFINITY_IDLE_EVICT_MS;
    let idleMs =
      envIdle !== undefined ? Number(envIdle) : DEFAULT_AFFINITY_IDLE_EVICT_MS;
    if (!Number.isFinite(idleMs) || idleMs <= 0) {
      log.warn(
        'PRERENDER_AFFINITY_IDLE_EVICT_MS is invalid; defaulting to 12 hours',
      );
      idleMs = DEFAULT_AFFINITY_IDLE_EVICT_MS;
    }
    return idleMs;
  }

  #startCleanupLoop(): void {
    let envInterval = process.env.PRERENDER_USERDATA_CLEAN_INTERVAL_MS;
    let intervalMs =
      envInterval !== undefined ? Number(envInterval) : 30 * 60 * 1000;
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      log.warn(
        'PRERENDER_USERDATA_CLEAN_INTERVAL_MS is invalid; defaulting to 30 minutes',
      );
      intervalMs = 30 * 60 * 1000;
    }
    if (intervalMs < 5 * 60 * 1000) {
      log.warn(
        'PRERENDER_USERDATA_CLEAN_INTERVAL_MS is less than 5 minutes; using 5 minutes for safety',
      );
      intervalMs = 5 * 60 * 1000;
    }
    this.#cleanupInterval = setInterval(() => {
      void this.#browserManager.cleanupUserDataDirs();
      void this.#pagePool
        .evictIdleAffinities(this.#affinityIdleEvictMs)
        .then(() => {
          this.#renderRunner.pruneAuthCache(
            new Set(this.#pagePool.getAffinityKeys()),
          );
        })
        .catch((e) => {
          log.warn('Error evicting idle prerender affinities:', e);
        });
    }, intervalMs);
    this.#cleanupInterval.unref?.();
  }

  // This server's automation run capacity (`runCapacityOf`), on the
  // `boxel:automation-runs` channel, while it holds any run tab.
  #emitRunCapacity(snap: ReturnType<PagePool['getQueueDepthSnapshot']>): void {
    let capacity = runCapacityOf(snap);
    if (capacity.runTabs === 0) {
      return;
    }
    emitAutomationRunEvent({
      kind: 'capacity',
      at: new Date().toISOString(),
      ...capacity,
      totalTabs: snap.totalTabs,
      maxTabs: this.#pagePool.currentMaxPages,
    });
  }

  #startQueueSnapshotLoop(): void {
    // Default to 30 s — slow enough not to spam logs during idle, fast
    // enough that a saturation-triggered 150 s abort (CS-10820) lands at
    // least two snapshot rows to diagnose from. Disable with 0/negative.
    let envInterval = process.env.PRERENDER_QUEUE_SNAPSHOT_INTERVAL_MS;
    let intervalMs = envInterval !== undefined ? Number(envInterval) : 30_000;
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      return;
    }
    this.#queueSnapshotInterval = setInterval(() => {
      // Emitted before the quiet-path return below, and on its own line
      // rather than appended to the snapshot. The heap holds memory from
      // work already finished and keeps growing with the pool idle, so
      // gating this on current load would hide exactly the growth that
      // has no queue behind it to explain it. Kept separate from the
      // snapshot line so existing greps of that line are unaffected.
      let snap = this.#pagePool.getQueueDepthSnapshot();
      try {
        let telemetry = heapTelemetry();
        log.info('prerender-heap %s', formatHeapTelemetry(telemetry));
        // Reuses the reading just taken, so the instance that crosses the
        // threshold captures itself off the same tick that reports it. The
        // pool snapshot comes with it because the capture stops the world,
        // and doing that while renders are in flight charges the pause to
        // them.
        let busy = snap.affinities.reduce(
          (n, a) => n + a.byQueue.file + a.byQueue.module + a.byQueue.command,
          0,
        );
        maybeAutoCaptureHeapSnapshot(
          telemetry.heapUsedMB,
          snap.totalPending === 0 && busy === 0,
        );
      } catch (e) {
        log.warn('heap telemetry log failed:', e);
      }
      // Chrome's side of the task's memory, on its own line for the same
      // reason as `prerender-heap`: a renderer can climb by gigabytes between
      // two visit lines, and this tick is what traces the climb while it
      // happens. Read from `/proc`, so a renderer that has stopped answering
      // CDP still shows up.
      void raceNodeTimeout(
        readChromeProcessMemory(this.#browserManager.browserPid()),
        CHROME_MEMORY_READ_BUDGET_MS,
      )
        .then((memory) => {
          if (memory && memory !== TIMED_OUT) {
            log.info(
              'prerender-chrome-memory %s',
              formatChromeProcessMemory(memory),
            );
          }
        })
        .catch((e) => log.warn('chrome memory telemetry log failed:', e));
      try {
        this.#emitRunCapacity(snap);
      } catch (e) {
        log.warn('automation run capacity telemetry failed:', e);
      }
      try {
        if (snap.affinities.length === 0 && snap.totalPending === 0) {
          // Quiet path: no active affinities and no pending work. Skip the
          // log entirely so grep-able lines all describe real load.
          return;
        }
        let swaps = this.#pagePool.getUnresponsiveTabSwaps();
        let retirements = this.#pagePool.getUnresettableTabRetirements();
        let retiredAfterThrow = this.#pagePool.getTabsRetiredAfterThrow();
        let perAffinity = snap.affinities
          .map((a) => {
            let q = a.byQueue;
            let busy = q.file + q.module + q.command;
            // Only append the per-queue breakdown when the affinity has
            // tabs checked out for work. Idle affinities keep the compact
            // form to preserve log scannability. Labelled `busy=` (not
            // `running=`) because a tab is tagged with its queue from
            // acquisition until release — it may be waiting on the global
            // render semaphore for part of that window rather than
            // actively executing.
            let queueDetail =
              busy > 0
                ? `, busy=file:${q.file}/module:${q.module}/command:${q.command}`
                : '';
            // File-admission backpressure. `pending` = file callers
            // currently queued behind an exhausted semaphore. Only
            // printed when the semaphore has been created (affinity
            // has seen a file call) and something is actually waiting
            // — idle admission stays out of the log.
            let admissionDetail =
              a.admission.cap > 0 && a.admission.pending > 0
                ? `, admission=pending=${a.admission.pending}/cap=${a.admission.cap}`
                : '';
            // Priority breakdown of *queued* waiters for this affinity
            // (does NOT count the in-flight holder, which is what
            // `pending=` above includes). Format:
            // `priorities=<src>:<p>:<n>,<p>:<n>` where `<src>` is `tab`
            // for tab-queue waiters or `adm` for file-admission
            // waiters. Skipped when nothing is queued — idle affinities
            // stay compact. Format chosen so a single grep can pull
            // priority distributions out of the logs.
            let priorityDetail = formatQueuedByPriority(
              a.tabQueuedByPriority,
              a.admissionQueuedByPriority,
            );
            // Cumulative count of warm tabs this affinity has had retired
            // for failing the reuse responsiveness probe. Printed only
            // once it's non-zero, so its presence on a line is itself the
            // signal that this realm renders content that leaves the JS
            // thread busy after a visit ends.
            let swapCount = swaps[a.affinityKey] ?? 0;
            let swapDetail =
              swapCount > 0 ? `, unresponsiveSwaps=${swapCount}` : '';
            // Cumulative count of tabs this affinity has had retired because
            // a render could not reset them to the standby route afterwards
            // (see `tab-reset.ts`). Printed once non-zero, like the swaps.
            let retiredCount = retirements[a.affinityKey] ?? 0;
            let retiredDetail =
              retiredCount > 0 ? `, unresettableRetired=${retiredCount}` : '';
            // Tabs retired, unreset, because a capture or command on them
            // threw. Separate from the above: a throw says nothing about
            // whether the content pins its tab.
            let thrownCount = retiredAfterThrow[a.affinityKey] ?? 0;
            let thrownDetail =
              thrownCount > 0 ? `, retiredAfterThrow=${thrownCount}` : '';
            return `${a.affinityKey}(tabs=${a.tabCount}, pending=${a.pendingTotal}, max=${a.maxPending}${queueDetail}${admissionDetail}${priorityDetail}${swapDetail}${retiredDetail}${thrownDetail})`;
          })
          .join(' ');
        log.info(
          'prerender-queue-snapshot totalTabs=%d totalPending=%d affinities=%d | %s',
          snap.totalTabs,
          snap.totalPending,
          snap.affinities.length,
          perAffinity,
        );
      } catch (e) {
        log.warn('queue snapshot log failed:', e);
      }
    }, intervalMs);
    this.#queueSnapshotInterval.unref?.();
  }
}

// Format helper for the `prerender-queue-snapshot` log line's priority
// breakdown. Counts queued waiters only; the in-flight holder is
// reflected separately in the `pending=` field on the same log entry.
// Returns `, priorities=tab:10:3,0:1` when the affinity has 3
// priority-10 + 1 priority-0 tab-queue waiters and no admission
// waiters. Returns `, priorities=tab:10:3|adm:0:2` when the breakdown
// also includes admission-queue waiters. Returns the empty string when
// nothing is queued. Numeric keys sort descending within each source
// (highest priority first), matching dequeue order.
function formatQueuedByPriority(
  tab: Record<number, number>,
  admission: Record<number, number>,
): string {
  let segments: string[] = [];
  let tabSegment = formatPriorityCounts(tab);
  if (tabSegment) segments.push(`tab:${tabSegment}`);
  let admSegment = formatPriorityCounts(admission);
  if (admSegment) segments.push(`adm:${admSegment}`);
  if (segments.length === 0) return '';
  return `, priorities=${segments.join('|')}`;
}

function formatPriorityCounts(counts: Record<number, number>): string {
  let entries = Object.entries(counts)
    .map(([k, v]) => [Number(k), v] as [number, number])
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[0] - a[0]);
  return entries.map(([prio, n]) => `${prio}:${n}`).join(',');
}
