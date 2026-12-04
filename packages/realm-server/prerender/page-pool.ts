import {
  delay,
  logger,
  type PrerenderQueue,
  uuidv4,
} from '@cardstack/runtime-common';
import type { CDPSession, ConsoleMessage, HTTPRequest, Page } from 'puppeteer';
import type { BrowserContext } from 'puppeteer';
import {
  isOAuthTabAffinityKey,
  isRunAffinityKey,
  realmAffinityKeyOf,
} from './affinity.ts';
import { raceNodeTimeout } from './node-race.ts';
import { fetchFromManager, resolvePrerenderManagerURL } from './config.ts';
import { prerenderRenderTimeoutMs } from './prerender-constants.ts';
import {
  BROWSER_LAUNCH_TIMEOUT_MS,
  type BrowserManager,
} from './browser-manager.ts';
import { PrerenderCancelledError, throwIfAborted } from './prerender-cancel.ts';
import { AsyncSemaphore } from './async-semaphore.ts';
import { attachRuntimeExceptionCapture } from './runtime-exception-capture.ts';
import { attachNetworkInflightTracker } from './network-inflight-tracker.ts';
import {
  isRendererCrashed,
  RendererCrashedTabError,
  watchRendererCrash,
} from './renderer-crash.ts';
import {
  probePageResponsive,
  type ResponsivenessProbe,
} from './page-responsiveness.ts';

type RenderSemaphore = {
  acquire(signal?: AbortSignal, priority?: number): Promise<() => void>;
  // Optional resize hook used by dynamic pool expansion / contraction.
  // Concrete `AsyncSemaphore` injections always provide it; legacy
  // tests that stub a minimal acquire-only object are still accepted.
  setCapacity?: (n: number) => void;
};

// Exported so cancellation-plumbing unit tests can drive it
// directly — it's a per-tab serializer with no Chrome dependency.
//
// Priority-bucketed dequeue: higher priority first, FIFO within the
// same priority. Default priority is `0` so callers that don't
// specify get straight FIFO.
export class TabQueue {
  // `held` is true while a caller holds the lease (post-acquire,
  // pre-release). Subsequent acquires queue rather than running.
  #held = false;
  #queue: Array<{
    resolve: () => void;
    reject: (err: unknown) => void;
    priority: number;
    settled: boolean;
  }> = [];

  async acquire(
    signal?: AbortSignal,
    priority: number = 0,
  ): Promise<() => void> {
    throwIfAborted(signal);
    if (!this.#held) {
      this.#held = true;
      return this.#makeRelease();
    }
    // Queue and wait for the lease. On abort while queued, splice the
    // entry out so downstream waiters aren't blocked on a cancelled
    // holder; throw a `'queued'`-state cancellation so `getPage` can
    // bail out cleanly.
    let entry: {
      resolve: () => void;
      reject: (err: unknown) => void;
      priority: number;
      settled: boolean;
    };
    let onAbort: (() => void) | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        entry = { resolve, reject, priority, settled: false };
        // Priority-ordered insertion (matches `AsyncSemaphore`):
        // highest priority first, FIFO within priority.
        let insertIdx = this.#queue.findIndex((e) => e.priority < priority);
        if (insertIdx === -1) {
          this.#queue.push(entry);
        } else {
          this.#queue.splice(insertIdx, 0, entry);
        }
        if (signal) {
          onAbort = () => {
            if (entry.settled) return;
            entry.settled = true;
            let idx = this.#queue.indexOf(entry);
            if (idx !== -1) this.#queue.splice(idx, 1);
            reject(
              new PrerenderCancelledError({
                state: 'queued',
                reason:
                  typeof signal.reason === 'string' ? signal.reason : undefined,
              }),
            );
          };
          signal.addEventListener('abort', onAbort, { once: true });
        }
      });
    } finally {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
    // Lease handed off — `#held` was already true before our resolve.
    return this.#makeRelease();
  }

  #makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      // Highest-priority oldest waiter (front of queue) gets the lease.
      // Skip already-settled (cancelled) entries — they were spliced
      // by `onAbort` but for safety we tolerate stale entries here.
      while (this.#queue.length > 0) {
        let next = this.#queue.shift()!;
        if (next.settled) continue;
        next.settled = true;
        // `#held` stays true: the lease just transferred.
        next.resolve();
        return;
      }
      this.#held = false;
    };
  }

  // Live count = (active holder ? 1 : 0) + queued waiters. Matches the
  // pre-PR-4 semantics: callers use `pendingCount === 0` to mean "idle"
  // and `pendingCount > 1` to mean "queue is forming behind the holder".
  get pendingCount(): number {
    return (this.#held ? 1 : 0) + this.#queue.length;
  }

  // Per-priority count of *queued* waiters (excludes the holder).
  // Used by `getQueueDepthSnapshot` to build the per-priority breakdown
  // surfaced in `prerender-queue-snapshot` logs.
  pendingByPriority(): Map<number, number> {
    let m = new Map<number, number>();
    for (let entry of this.#queue) {
      m.set(entry.priority, (m.get(entry.priority) ?? 0) + 1);
    }
    return m;
  }
}

type PoolEntry = {
  type: 'pool';
  affinityKey: string | null;
  context: BrowserContext;
  page: Page;
  pageId: string;
  lastUsedAt: number;
  queue: TabQueue;
  // Which PagePool queue ('file' / 'module' / 'command') the tab is
  // currently serving, if any. Set when a getPage caller acquires the
  // tab and cleared when they release. Powers the per-queue breakdown
  // in `getQueueDepthSnapshot` / `getVacancySnapshot` and the
  // `affinitySnapshot` diagnostic.
  currentQueue?: PrerenderQueue;
  closing?: boolean;
  // Set once `#closeEntry` has run for this entry. Distinct from `closing`,
  // which marks a close that has *started* — the teardown parks on the tab
  // lease, so the two states are far apart in time and only `closed` can
  // make a second close a no-op.
  closed?: boolean;
  transitioning?: boolean;
};
// BrowserContext shared across all Pages that belong to the same
// affinity. `pageCount` tracks live pages attached to the context;
// when it drops to zero the row is kept as an orphan for re-warm
// reuse and only closed when the affinity is explicitly disposed
// (without `retainSharedContext`) or when the orphan LRU evicts it.
// Invariant: exactly one BrowserContext per affinity at any time —
// the close path only tears down the single tracked context, so
// binding a second BrowserContext to the same affinity would leak.
type SharedContext = {
  context: BrowserContext;
  affinityKey: string;
  pageCount: number;
  lastUsedAt: number;
  closing?: boolean;
};
type StandbyEntry = {
  type: 'standby';
  context: BrowserContext;
  page: Page;
  pageId: string;
  lastUsedAt: number;
  queue: TabQueue;
  closing?: boolean;
  closed?: boolean;
  transitioning?: boolean;
};
type Entry = PoolEntry | StandbyEntry;
export type ConsoleErrorLocation = {
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
};
export type ConsoleErrorEntry = {
  type: ReturnType<ConsoleMessage['type']>;
  text: string;
  location?: ConsoleErrorLocation;
  // Captured CDP stack frames from the originating site. Populated by
  // both the `source: 'console'` path (via `ConsoleMessage.stackTrace()`
  // — Chrome attaches frames to `console.error` and "Uncaught (in
  // promise)" log lines, which is the desync-detector's only lead
  // back at the offending template / getter / helper) and by the
  // `source: 'exception'` path (V8's `stackTrace.callFrames` from a
  // `Runtime.exceptionThrown` event).
  stackFrames?: ConsoleErrorLocation[];
  // Discriminates 'console' (page.on('console')) vs 'exception'
  // (Runtime.exceptionThrown over CDP). The two share storage and
  // serialisation so they flow through the same `additionalErrors`
  // pipeline in render-runner, but the title and stack-header are
  // distinct so an operator can tell which layer surfaced the error.
  // Default 'console' so existing call sites stay backward-compat.
  source?: 'console' | 'exception';
  // Set on `source: 'exception'` entries when V8 later fires
  // `Runtime.exceptionRevoked` for the same exceptionId — i.e. some
  // downstream code attached a `.catch` after V8 had already reported
  // the rejection as uncaught (RSVP / Backburner / Ember runloop
  // commonly do this). The original design dropped these as
  // "transient noise", but the whitepaper-class render bug IS exactly
  // this pattern: RSVP swallows the rejection so `unhandledrejection`
  // never fires, the render is wedged anyway, and the only signal we
  // had was being silently discarded. We now keep revoked entries in
  // the bucket so they reach `additionalErrors`; render-runner adds
  // a `(revoked by late .catch)` marker to the surfaced title so
  // operators can see the lifecycle.
  revoked?: boolean;
};

// A caller's wait for a fresh tab, carried across the re-selections it parks
// between; see `#selectEntryForAffinityOnce`.
type FreshTabWait = {
  // When the caller first found no tab ready for it. Its steal deadline,
  // `#standbyRefillWaitMs`, counts from here.
  since: number;
  // `#closeGeneration` at that time. A pool close in between starts the wait
  // over, against the refill of whatever browser comes next.
  generation: number;
  // `#refillFailures` at that time. Once it moves, the refill has failed to
  // make a standby since the caller started waiting.
  failures: number;
};

const log = logger('prerenderer');
const chromeLog = logger('prerenderer-chrome');
const STANDBY_CREATION_RETRIES = 3;
const STANDBY_BACKOFF_MS = 500;
const STANDBY_BACKOFF_CAP_MS = 4000;
const CONSOLE_ERROR_LIMIT = 50;
// Console formatting bounds (see `#formatConsoleMessage`): how many messages
// may wait on their tabs for argument values at once, and how long each waits.
const CONSOLE_FORMAT_CONCURRENCY = 32;
const CONSOLE_FORMAT_TIMEOUT_MS = 500;
// How long a console-store discard waits for console messages still being
// formatted on the tab. Formatting a message is a few CDP round trips; this
// only bounds a renderer that has stopped answering them.
const CONSOLE_FORMAT_DRAIN_BUDGET_MS = 2000;
// How long an awaited `disposeAffinity` waits for its tabs to close before
// returning. A tab closes only once the render holding it lets go (closing a
// page under a live render surfaces as a raw protocol error, which the
// Prerenderer answers by restarting the whole browser), and a render in an
// unresponsive tab can hold on for minutes. Past this budget the close stays
// queued behind that render and lands when it releases; the caller moves on.
const DEFAULT_AFFINITY_TEARDOWN_WAIT_MS = 10_000;
// How long a caller that needs a fresh tab parks waiting for the standby
// refill to make one before it may take a tab from another affinity instead.
// A healthy refill makes a standby in about a second, so this covers one
// creation plus a retry's backoff and a healthy pool hands out fresh
// standbys rather than taking warm tabs from other realms. A refill stalled
// on a hung `createBrowserContext` / `newPage` makes nothing for any caller,
// and without the deadline each new affinity on the server would wait on it
// while other affinities' tabs sit idle.
const DEFAULT_STANDBY_REFILL_WAIT_MS = 5000;
// A standby creation that runs normally takes at most two
// `standbyTimeoutMs` waits: the navigation to the standby page, then the
// wait for its readiness marker. The first creation after a boot or a
// browser restart also launches Chrome, which `BROWSER_LAUNCH_TIMEOUT_MS`
// bounds. The other steps (creating the context, opening the page,
// attaching observability) are CDP calls with no timeout of their own. A
// creation still running after the launch, both waits and this margin is
// held by one of those calls, on a browser that no longer answers.
const STANDBY_CREATION_MARGIN_MS = 15_000;

// How many visits of a realm must finish in time, one after another, before
// a file-admission cap that its timeouts lowered goes up by one. See
// `recordVisitOutcome`.
const ADMISSION_RECOVERY_VISITS = 3;
// How often callers parked on a spent pool budget re-select even without an
// event waking them; see `#armTabWaiterRecheck`.
const TAB_WAITER_RECHECK_MS = 1_000;
// Budget for the responsiveness probe that gates handing a warm tab back
// out for reuse (`PRERENDER_TAB_HEALTH_PROBE_MS`; `0` disables the gate).
//
// Sized against the render timeout (60s by default): a tab whose JS
// thread is available answers the probe in about a millisecond, so the
// budget is only ever spent in full on a tab that cannot start a render
// at all — and spending 3s to find that out beats spending the whole
// render timeout discovering it one step at a time.
//
// The margin over that millisecond is the false-positive guard. A pooled
// tab is idle at hand-off and has its own renderer process, so nothing
// inside the page competes for its thread; failing a 3s probe takes either
// a genuine wedge or CPU starvation of the whole box. Three orders of
// magnitude over the observed cost buys that headroom while staying 20x
// inside the timeout it replaces.
const DEFAULT_TAB_HEALTH_PROBE_MS = 3000;
// Floor for an operator-supplied budget. A probe has to outlast the CDP
// round trip it is timing (single-digit milliseconds on a healthy tab) by
// enough margin that normal jitter doesn't read as a wedge.
const MIN_TAB_HEALTH_PROBE_MS = 250;

export class StandbyTargetNotReadyError extends Error {}

// A standby creation passed its deadline. The browser stopped answering a
// call partway through, so the refill gives up instead of retrying.
export class StandbyCreationTimeoutError extends Error {}

// `closeAll` abandoned a standby creation in flight. The pool is closing, so
// the refill ends instead of retrying.
export class StandbyCreationAbandonedError extends Error {}

// Chrome reconfigures its certificate-verifier service shortly after the
// browser launches. Asset fetches that are in flight during that window are
// cancelled with net::ERR_CERT_VERIFIER_CHANGED. It is a transient
// startup-only condition: a context created once the verifier has settled
// loads cleanly. Treated as a retryable standby-not-ready signal.
const CERT_VERIFIER_CHANGED = /ERR_CERT_VERIFIER_CHANGED/;

// Strict positive-integer env-var parser used by the dynamic-pool
// configuration. Returns `undefined` for unset, empty, or otherwise
// invalid input — including `0` and negatives — which is what the
// MIN/MAX/INITIAL plumbing expects so it can fall back to the legacy
// fixed-size path.
function parsePositiveInt(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  let n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return undefined;
  return n;
}

// Resolve the reuse-probe budget from `PRERENDER_TAB_HEALTH_PROBE_MS`.
//
// `parsePositiveInt` can't serve here because `0` is meaningful — it turns
// the gate off — so this parses directly while keeping that helper's two
// guards, both of which matter for a knob whose zero value is a kill
// switch. Blank / whitespace-only is treated as unset rather than as `0`:
// `Number('')` is `0`, so a `PRERENDER_TAB_HEALTH_PROBE_MS=` line in a task
// definition or a sourced env file would otherwise disable the gate
// silently. Non-integers are rejected the same way, since a fractional
// budget below a millisecond fails every probe and would retire every warm
// tab in the pool.
//
// Both bounds fall back to the default rather than to the boundary, because
// a value outside them is a misconfiguration and the boundaries themselves
// are bad budgets:
//
//   - Below `MIN_TAB_HEALTH_PROBE_MS` the budget is under the cost of the
//     CDP round trip it is timing, so every reuse fails its probe and the
//     pool retires its entire warm fleet. `PRERENDER_TAB_HEALTH_PROBE_MS=1`
//     is a plausible typo with that effect, so it can't be honoured.
//   - At or above the render timeout the probe is strictly worse than not
//     probing: it holds the tab lease and the affinity's file-admission
//     permit for longer than the render it is protecting would have taken
//     to fail. Staying well under it also keeps the budget inside the range
//     where `setTimeout` behaves — Node clamps a delay past 2^31−1 ms down
//     to 1 ms, which would invert the knob into "retire every warm tab".
//
// `0` is the one value outside those bounds that is honoured: it is the
// kill switch, not a budget.
function parseTabHealthProbeMs(): number {
  let raw = process.env.PRERENDER_TAB_HEALTH_PROBE_MS;
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_TAB_HEALTH_PROBE_MS;
  }
  let n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    log.warn(
      `PRERENDER_TAB_HEALTH_PROBE_MS=${raw} invalid (must be an integer >= 0; 0 disables the reuse probe); using ${DEFAULT_TAB_HEALTH_PROBE_MS}`,
    );
    return DEFAULT_TAB_HEALTH_PROBE_MS;
  }
  if (n === 0) {
    return 0;
  }
  if (n < MIN_TAB_HEALTH_PROBE_MS || n >= prerenderRenderTimeoutMs) {
    log.warn(
      `PRERENDER_TAB_HEALTH_PROBE_MS=${n} out of range (must be 0, or between ${MIN_TAB_HEALTH_PROBE_MS} and ${prerenderRenderTimeoutMs - 1}ms); using ${DEFAULT_TAB_HEALTH_PROBE_MS}`,
    );
    return DEFAULT_TAB_HEALTH_PROBE_MS;
  }
  return n;
}

function isExpectedStandbyTargetNotReadyError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  return (
    error instanceof StandbyTargetNotReadyError ||
    /ERR_CONNECTION_REFUSED|returned HTTP 50[23]/.test(error.message) ||
    CERT_VERIFIER_CHANGED.test(error.message)
  );
}

// Resolves `true` once `promise` settles, or `false` if `ms` elapses first.
// The promise keeps running either way, so callers hand in one that cannot
// reject unhandled.
async function settlesWithin(
  promise: Promise<unknown>,
  ms: number,
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  let deadline = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([promise.then(() => true as const), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function isExpectedStandbyConsoleError(args: {
  affinityKey: string;
  type: ReturnType<ConsoleMessage['type']>;
  formatted: string;
  locationURL?: string;
}): boolean {
  return (
    args.affinityKey === 'standby' &&
    args.type === 'error' &&
    /status of 50[23]/.test(args.formatted) &&
    args.locationURL?.includes('/_standby') === true
  );
}

export class PagePool {
  #affinityPages = new Map<string, Set<PoolEntry>>();
  #standbys = new Set<StandbyEntry>();
  #lru = new Set<string>();
  // Per-affinity shared BrowserContext cache. Populated on standby
  // adoption, consulted on every getPage (see
  // `#tryClaimOrphanContext`), and cap-managed by
  // `#maybeEvictOrphanContexts`. Bounded by `#sharedContextCap`.
  #sharedContexts = new Map<string, SharedContext>();
  #sharedContextCap: number;
  // Live tab-pool capacity. Mutable across the pool's lifetime: starts
  // at `#minPages` (or `PRERENDER_PAGE_POOL_INITIAL` if set), grows up
  // to `#maxBurstPages` under saturation, contracts back to `#minPages`
  // after sustained idle. The standby ceiling tracks `#maxPages + 1`,
  // and the render semaphore's capacity is kept in sync via
  // `setCapacity` whenever this changes.
  #maxPages: number;
  // Idle floor — `#maxPages` never goes below this on contraction. When
  // `PRERENDER_PAGE_POOL_MIN` is unset, `options.maxPages` drives the
  // configuration, `#minPages === #maxBurstPages === options.maxPages`
  // → no expansion or contraction, identical to a fixed-size pool.
  #minPages: number;
  // Burst ceiling reachable by any priority on saturation. Equal to
  // `#minPages` when the legacy fixed-size config drives the pool.
  #maxBurstPages: number;
  // High-priority ceiling. Reachable only when the saturating request's
  // own priority is at or above `#highPriorityThreshold`. Defaults to
  // `#maxBurstPages` (no separate tier) so deployments that don't set
  // the env var see the single-tier behaviour from the previous PR.
  // The value is the structural guarantee that a low-priority workload
  // cannot consume the entire memory envelope: there is always
  // expansion budget that only a high-priority request can claim.
  #highPriorityMaxPages: number;
  // Priority value at or above which an arriving request can drive
  // expansion past `#maxBurstPages` into the high-priority tier.
  // Defaults to `Infinity` when the tier is unset; the upstream
  // `parsePositiveInt` validation rejects non-integers so no real-
  // world priority value can satisfy `priority >= +Infinity`. (Note:
  // a literal `Number.POSITIVE_INFINITY` *would* satisfy it, but no
  // production code path produces that value — priorities arrive as
  // integers from the worker queue.)
  #highPriorityThreshold: number;
  // Wall-time threshold for the contraction tick: `#maxPages > #minPages`
  // AND no pending waiters anywhere on the pool for at least this long
  // → drop one slot. Reset every time pending appears or expansion
  // fires; see `#contractionLoop`.
  #idleContractionMs: number;
  // Background tick that drives contraction. Started in the
  // constructor whenever the dynamic-pool envelope can grow
  // (`#maxBurstPages > #minPages`), even before the first expansion;
  // cleared on `closeAll` for test isolation.
  #contractionInterval: NodeJS.Timeout | undefined;
  // Re-entrancy guard for the contraction tick. `setInterval` fires
  // ticks regardless of whether the previous async tick has resolved,
  // so two slow ticks could otherwise both pass the cooldown gate and
  // double-decrement `#maxPages` (or double-shrink the render
  // semaphore). The flag is held across the awaited `#contractByOne`
  // call and cleared in `finally`.
  #contractionInFlight = false;
  // Wall-clock timestamp the pool last became fully idle (no pending
  // waiters on any tab queue or admission semaphore, no in-flight
  // operations the contraction loop should respect). Updated by
  // `#observeIdleness` and consumed by `#contractionLoop`. `undefined`
  // means we're either non-idle right now or haven't observed an idle
  // tick yet since the last burst.
  #idleObservedAt: number | undefined;
  #affinityTabMax: number;
  #serverURL: string;
  #browserManager: BrowserManager;
  #boxelHostURL: string;
  #standbyTimeoutMs: number;
  #renderSemaphore: RenderSemaphore | undefined;
  #disableStandbyRefill: boolean;
  #ensuringStandbys: Promise<void> | null = null;
  // Bumped by every `closeAll`. The standby refill reads it on entry and gives
  // up once it moves, which is how a close cancels a refill it would otherwise
  // have to wait out. A counter rather than a flag because `Prerenderer`'s
  // browser restart closes the pool and then keeps using it, so there is no
  // single point at which a flag could be cleared.
  #closeGeneration = 0;
  // Set when `#ensureStandbyPool` is called while a refill is already
  // running; the running refill makes one more pass before it settles.
  #refillRequestedDuringRefill = false;
  // Bumped each time the refill gives up on a standby after its creation
  // retries run out, with no close in between. A caller waiting for a fresh
  // tab records it when it starts waiting (`FreshTabWait.failures`) and stops
  // waiting once it moves. Failure has to be reported rather than inferred
  // from pool state: waiting callers' kicks keep a failing refill running
  // pass after pass, so "no refill running" may never be observed.
  #refillFailures = 0;
  // When the refill last gave up without making a standby, if no standby has
  // been made since. While set, the browser is not producing pages: every
  // caller that needs a fresh tab fails, so the server reports it in its
  // heartbeat and the manager sends new work elsewhere. Cleared by the next
  // standby that joins the pool, on this browser or on one a restart brings
  // up.
  #pageCreationFailingSince: number | undefined;
  #creatingStandbys = 0;
  // One entry per standby creation in flight. `closeAll` calls each to
  // abandon its creation; see `#createStandby`.
  #abandonCreations = new Set<() => void>();
  // Tabs an awaited `disposeAffinity` has detached from `#affinityPages`
  // whose close hasn't landed yet. Chrome still holds them, so they stay in
  // the context budget until it lets go.
  #detachedClosingCount = 0;
  // Callers that need a fresh tab while the context budget is spent, parked
  // until a tab is released or the refill settles. See `#waitForFreedTab`.
  #tabWaiters = new Set<() => void>();
  // See `#armTabWaiterRecheck`.
  #tabWaiterRecheck: NodeJS.Timeout | undefined;
  #consoleErrorsByPageId = new Map<string, Map<string, ConsoleErrorEntry>>();
  // The `Runtime`-enabled CDP session the exception capture holds on each
  // tab, reused to clear the tab's console store between renders.
  #runtimeSessionByPageId = new Map<string, CDPSession>();
  // Console messages whose arguments are still being read on each tab. A
  // discard of the console store releases those arguments' handles too, so
  // it waits for these first.
  #consoleFormatsByPageId = new Map<string, Set<Promise<unknown>>>();
  // Per-pageId map of CDP exceptionId -> bucket key, owned alongside
  // the bucket so it's cleared in lockstep on resetConsoleErrors /
  // takeConsoleErrors / page disposal. Lets the runtime-exception
  // capture module find the right entry to remove when V8 reports
  // a previously-thrown exception was revoked (e.g. RSVP /
  // Backburner attached a late `.catch`).
  #exceptionKeysByPageId = new Map<string, Map<number, string>>();
  // Per-pageId tracker of the *current* affinityKey, so the long-
  // lived runtime-exception capture session attached on a standby
  // page can resolve the right affinityKey at log-emit time after
  // the page transitions through standby → real-affinity → maybe
  // re-tagged. Kept in lockstep with `entry.affinityKey` mutations
  // throughout this file so a single source of truth flows into
  // both PagePool's own logs and the capture module's logs.
  #affinityKeyByPageId = new Map<string, string>();
  // Fired from `disposeAffinity` after an affinity's tabs are torn down.
  // Consumed by the Prerenderer to clear `clearCache` batch ownership
  // for the affinity (CS-10758 step 3) — stale ownership across a page
  // disposal would otherwise prevent the next batch from taking the
  // affinity without a successor replacement.
  #onAffinityDisposed: ((affinityKey: string) => void) | undefined;

  // Per-affinity admission semaphore for the `file` queue. Capacity is
  // `#fileAdmissionCap` — at most that many concurrent file renders on
  // the affinity, reserving at least one tab slot for `module` /
  // `command` work that the in-flight file renders may be waiting on
  // (the self-referential prerender deadlock). Module and command
  // calls bypass this semaphore entirely. Lazily created on first file
  // call per affinity; lifecycle is tied to the affinity itself,
  // cleared in `closeAll`.
  //
  // Keyed by realm (`realmAffinityKeyOf`), so a realm's session affinities
  // share one cap. A file render on one session can wait on a module render
  // that runs under realm authority, on another of the realm's affinities,
  // and the headroom the cap holds back has to cover that render too.
  #fileAdmission = new Map<string, AsyncSemaphore>();
  // A realm's file-admission cap after its visits timed out, keyed like
  // `#fileAdmission`. A realm whose renders time out is usually loading the
  // realm server that its own renders fetch from, and every render it keeps
  // in flight adds to that load. So a timeout halves the realm's cap, and
  // the cap comes back one step at a time as visits finish in time. A realm
  // with no entry has `#fileAdmissionCap`. Kept apart from `#fileAdmission`
  // because that semaphore is dropped whenever the realm goes idle, and a
  // reduced cap must outlive the gap between one index pass and the next.
  // `generation` names this cap; see `recordVisitOutcome`.
  #reducedFileAdmission = new Map<
    string,
    { cap: number; generation: number; visitsInTime: number }
  >();
  // The last generation given to a reduced cap. A realm at its full cap is
  // at generation 0.
  #lastFileAdmissionGeneration = 0;
  // Effective per-affinity file-admission capacity.
  //
  // Under the legacy fixed-pool config (MIN === MAX), the default is
  // the deadlock-safety ceiling `max(1, #affinityTabMax − 1)` — one
  // tab is reserved for module/command work that file renders may be
  // waiting on, preventing the self-referential prerender deadlock.
  //
  // Under the dynamic-pool config (MIN < MAX), expansion subsumes the
  // reservation: a same-affinity `prerenderModule` triggered by a
  // file render in flight no longer needs a pre-reserved tab slot —
  // saturation drives `#tryExpand`, which lifts `#maxPages` and
  // unblocks the sub-render. The default becomes "no reservation"
  // (= `#affinityTabMax`, the per-affinity tab cap), so file callers
  // can hold all the affinity's tabs concurrently. (Module / command
  // sub-calls use the per-affinity escape hatch in
  // `#selectEntryForAffinity` to spawn past `#affinityTabMax` when
  // the pool can still grow — that's what actually breaks the
  // self-referential deadlock under this default.)
  //
  // The `PRERENDER_AFFINITY_FILE_CONCURRENCY` knob still works as an
  // explicit operator override for cross-realm fairness — operators
  // who want to cap one realm's file workload can still set it. The
  // override is clamped to `#affinityTabMax` (not the
  // deadlock-safety ceiling) under dynamic mode, preserving the
  // operator's intent without re-introducing the reservation.
  //
  // Resolved once at construction so tests that mutate env vars see
  // the value frozen against the pool they're driving.
  #fileAdmissionCap: number;
  // Budget for the pre-reuse responsiveness probe; `0` disables the gate
  // entirely and hands warm tabs straight back out.
  #tabHealthProbeMs: number;
  // Count of warm tabs the probe found unresponsive and retired, keyed by
  // the affinity that owned the tab. Read by `getUnresponsiveTabSwaps` for
  // the fleet-health log line and by tests; cleared with the rest of the
  // per-affinity state in `closeAll`.
  #unresponsiveTabSwaps = new Map<string, number>();
  // Count of tabs retired because their post-render reset did not land,
  // keyed by affinity. Read by `getUnresettableTabRetirements` for the
  // fleet-health log line and by tests. See `retireUnresettableTab`.
  #unresettableTabRetirements = new Map<string, number>();
  // Count of tabs retired, unreset, because the capture or command they
  // served threw, keyed by affinity. Kept apart from the count above, which
  // points at content that pins its tab; a throw points elsewhere. Read by
  // `getTabsRetiredAfterThrow`.
  #tabsRetiredAfterThrow = new Map<string, number>();
  // When true, `#acquireFileAdmission` becomes a no-op. Used by existing
  // PagePool unit tests that predate the admission feature and exercise
  // tab-routing semantics directly — those tests assume `getPage` doesn't
  // gate file calls on an affinity-level semaphore. Production call sites
  // never set this; Prerenderer constructs PagePool without the flag.
  #disableFileAdmission: boolean;
  // Whether this pool's server is registered with the prerender manager.
  // Affinity-eviction notices are part of that registration, so a pool whose
  // server is not registered sends none.
  #registerWithManager: boolean;
  // Bound on an awaited `disposeAffinity`'s wait for its tabs to close; see
  // `DEFAULT_AFFINITY_TEARDOWN_WAIT_MS`.
  #affinityTeardownWaitMs: number;
  // How long a caller waits for a fresh standby before it may steal; see
  // `DEFAULT_STANDBY_REFILL_WAIT_MS`.
  #standbyRefillWaitMs: number;
  // Bound on one standby creation from start to finish; see
  // `#createStandby`.
  #standbyCreationTimeoutMs: number;

  constructor(options: {
    maxPages: number;
    serverURL: string;
    browserManager: BrowserManager;
    boxelHostURL: string;
    standbyTimeoutMs?: number;
    renderSemaphore?: RenderSemaphore;
    disableStandbyRefill?: boolean;
    onAffinityDisposed?: (affinityKey: string) => void;
    disableFileAdmission?: boolean;
    // Test-only override: when set, the contraction loop ticks at this
    // interval (in ms) instead of `#idleContractionMs`. Production
    // callers leave this undefined and the loop period equals the
    // contraction wall-time threshold.
    contractionTickMs?: number;
    // Budget for the pre-reuse responsiveness probe, overriding
    // `PRERENDER_TAB_HEALTH_PROBE_MS`. `0` disables the gate. Tests use
    // it to drive the gate on millisecond timescales; production callers
    // leave it undefined and take the env / default value.
    tabHealthProbeMs?: number;
    // Default true. False when the owning server is reached only directly by
    // its URL and never registers with the prerender manager.
    registerWithManager?: boolean;
    // Overrides `DEFAULT_AFFINITY_TEARDOWN_WAIT_MS`. Tests use it to drive
    // the bound on millisecond timescales.
    affinityTeardownWaitMs?: number;
    // Overrides `DEFAULT_STANDBY_REFILL_WAIT_MS`. Tests use it to drive
    // the steal deadline on millisecond timescales.
    standbyRefillWaitMs?: number;
    // Overrides the bound on one standby creation, which by default is
    // `BROWSER_LAUNCH_TIMEOUT_MS`, plus twice `standbyTimeoutMs`, plus
    // `STANDBY_CREATION_MARGIN_MS`. Tests use
    // it to drive the bound on millisecond timescales.
    standbyCreationTimeoutMs?: number;
  }) {
    // Resolve the dynamic-pool envelope. `PRERENDER_PAGE_POOL_MIN` and
    // `_MAX` are the dynamic knobs; when either is unset the pool
    // collapses to a single fixed size driven by `options.maxPages` —
    // `#minPages === #maxBurstPages` means no expansion or contraction
    // can fire. `_INITIAL` only matters when MIN < MAX; it's the
    // boot-time count and defaults to MIN.
    let envMin = parsePositiveInt(process.env.PRERENDER_PAGE_POOL_MIN);
    let envMax = parsePositiveInt(process.env.PRERENDER_PAGE_POOL_MAX);
    let envInitial = parsePositiveInt(process.env.PRERENDER_PAGE_POOL_INITIAL);
    if (envMin !== undefined && envMax !== undefined) {
      if (envMax < envMin) {
        log.warn(
          `PRERENDER_PAGE_POOL_MAX=${envMax} < PRERENDER_PAGE_POOL_MIN=${envMin}; clamping MAX to MIN`,
        );
        envMax = envMin;
      }
      this.#minPages = envMin;
      this.#maxBurstPages = envMax;
      this.#maxPages =
        envInitial !== undefined
          ? Math.min(Math.max(envInitial, envMin), envMax)
          : envMin;
    } else {
      // Legacy fixed pool. Drives both the floor and the ceiling from
      // the same value, so contraction and expansion are no-ops.
      this.#minPages = options.maxPages;
      this.#maxBurstPages = options.maxPages;
      this.#maxPages = options.maxPages;
    }
    // High-priority tier. Reachable only when the saturating request's
    // own priority is at or above `PRERENDER_HIGH_PRIORITY_THRESHOLD`.
    // The defaults pin the tier to `#maxBurstPages` (no separate tier)
    // so the previous PR's single-tier behaviour is preserved when the
    // env vars are unset — even with the dynamic-pool envelope active,
    // expansion stops at `#maxBurstPages`. Operators opt in by setting
    // both env vars; partial config (one of the pair) keeps the tier
    // dormant on the conservative assumption that a missing knob is a
    // misconfiguration, not an opt-in.
    let envHighPriorityMax = parsePositiveInt(
      process.env.PRERENDER_PAGE_POOL_HIGH_PRIORITY_MAX,
    );
    let envHighPriorityThreshold = parsePositiveInt(
      process.env.PRERENDER_HIGH_PRIORITY_THRESHOLD,
    );
    if (
      envHighPriorityMax !== undefined &&
      envHighPriorityThreshold !== undefined &&
      this.#maxBurstPages > this.#minPages
    ) {
      if (envHighPriorityMax < this.#maxBurstPages) {
        log.warn(
          `PRERENDER_PAGE_POOL_HIGH_PRIORITY_MAX=${envHighPriorityMax} < PRERENDER_PAGE_POOL_MAX=${this.#maxBurstPages}; clamping HIGH_PRIORITY_MAX to MAX`,
        );
        envHighPriorityMax = this.#maxBurstPages;
      }
      this.#highPriorityMaxPages = envHighPriorityMax;
      this.#highPriorityThreshold = envHighPriorityThreshold;
    } else {
      // Tier dormant: real-world (integer) priority values can never
      // satisfy `priority >= +Infinity`, so `#tryExpand` will stop at
      // `#maxBurstPages`.
      this.#highPriorityMaxPages = this.#maxBurstPages;
      this.#highPriorityThreshold = Number.POSITIVE_INFINITY;
    }
    let envContractionMs = parsePositiveInt(
      process.env.PRERENDER_POOL_IDLE_CONTRACTION_MS,
    );
    this.#idleContractionMs = envContractionMs ?? 60_000;
    let envTabMax = Number(process.env.PRERENDER_AFFINITY_TAB_MAX ?? 5);
    if (!Number.isFinite(envTabMax) || envTabMax <= 0) {
      envTabMax = 1;
    }
    // Cap by the burst ceiling (`#maxBurstPages`), NOT the high-
    // priority tier ceiling. Capping at `#highPriorityMaxPages`
    // would let the per-affinity tab budget exceed the burst-tier
    // capacity (e.g. envTabMax=5, MAX=4, HP_MAX=8 →
    // affinityTabMax=5), and the legacy reservation formula
    // `max(1, affinityTabMax − 1)` would yield fileAdmissionCap=4.
    // Low-priority file workload could fill all 4 burst slots with
    // no slot left for the module/command sub-call the file render
    // is waiting on, re-introducing the self-referential prerender
    // deadlock the reservation is meant to prevent. Capping at
    // `#maxBurstPages` keeps `affinityTabMax − 1 < #maxBurstPages`,
    // preserving the deadlock-safety invariant for low/medium-
    // priority workload.
    //
    // The per-affinity cap *intentionally* doesn't track HP_MAX —
    // the tier exists to give the global pool burst budget for
    // high-priority traffic, not to multiply the per-realm tab
    // budget. Operators wanting more per-realm headroom raise
    // `PRERENDER_AFFINITY_TAB_MAX` and `PRERENDER_PAGE_POOL_MAX`
    // together.
    this.#affinityTabMax = Math.min(
      Math.max(1, envTabMax),
      this.#maxBurstPages,
    );
    if (this.#maxBurstPages <= this.#minPages && this.#affinityTabMax < 2) {
      // Degenerate legacy-pool configuration: with only one tab per
      // affinity AND no expansion budget, the file-queue admission
      // cap clamps to 1 and no tab slot can be held back for
      // module / command work. A card render that triggers a same-
      // affinity `.gts` extraction will deadlock. Bump
      // `PRERENDER_AFFINITY_TAB_MAX` to at least 2 for the deadlock-
      // free guarantee, OR opt into the dynamic-pool envelope by
      // setting `PRERENDER_PAGE_POOL_MIN` < `PRERENDER_PAGE_POOL_MAX`
      // — expansion replaces the reservation as the deadlock-
      // prevention mechanism in that mode.
      log.warn(
        `PRERENDER_AFFINITY_TAB_MAX=${this.#affinityTabMax} below 2 with no dynamic-pool expansion budget; file-queue admission can't reserve a slot for module/command work and the self-referential prerender deadlock is not prevented`,
      );
    }
    // Cap on total shared contexts (active + orphaned). Default
    // scales by the high-priority tier ceiling (the largest the pool
    // can grow to under any priority) rather than the live `#maxPages`,
    // so the cap stays stable across expansion / contraction —
    // otherwise it would balloon during a burst and evict during
    // contraction, defeating the warm-cache benefit of keeping orphan
    // contexts. Enforced by `#maybeEvictOrphanContexts` on each
    // release.
    let envSharedCap = Number(
      process.env.PRERENDER_SHARED_CONTEXT_CAP ??
        this.#highPriorityMaxPages * 2,
    );
    if (!Number.isFinite(envSharedCap) || envSharedCap <= 0) {
      envSharedCap = this.#highPriorityMaxPages * 2;
    }
    this.#sharedContextCap = Math.max(1, envSharedCap);
    this.#serverURL = options.serverURL;
    this.#browserManager = options.browserManager;
    this.#boxelHostURL = options.boxelHostURL;
    this.#standbyTimeoutMs = options.standbyTimeoutMs ?? 30_000;
    this.#renderSemaphore = options.renderSemaphore;
    this.#disableStandbyRefill = options.disableStandbyRefill ?? false;
    this.#onAffinityDisposed = options.onAffinityDisposed;
    this.#disableFileAdmission = options.disableFileAdmission ?? false;
    this.#registerWithManager = options.registerWithManager ?? true;
    this.#affinityTeardownWaitMs =
      options.affinityTeardownWaitMs ?? DEFAULT_AFFINITY_TEARDOWN_WAIT_MS;
    this.#standbyRefillWaitMs =
      options.standbyRefillWaitMs ?? DEFAULT_STANDBY_REFILL_WAIT_MS;
    this.#standbyCreationTimeoutMs =
      options.standbyCreationTimeoutMs ??
      BROWSER_LAUNCH_TIMEOUT_MS +
        2 * this.#standbyTimeoutMs +
        STANDBY_CREATION_MARGIN_MS;
    this.#tabHealthProbeMs =
      options.tabHealthProbeMs ?? parseTabHealthProbeMs();
    // Resolve the per-affinity file-admission cap.
    //
    // Two ceilings depending on whether the dynamic-pool envelope is
    // active:
    //
    // - Legacy fixed pool (MIN === MAX): the default cap is the
    //   deadlock-safety reservation `max(1, affinityTabMax − 1)` —
    //   one tab is held back for the module/command work a file
    //   render may be waiting on. Operator override via
    //   `PRERENDER_AFFINITY_FILE_CONCURRENCY` is clamped at this
    //   ceiling so the deadlock-safety invariant can never be lost.
    //
    // - Dynamic pool (MIN < MAX): the default cap is "no
    //   reservation" (= `#affinityTabMax`). Pool expansion replaces
    //   the reservation as the deadlock-prevention mechanism — when
    //   a file render's same-affinity sub-`prerenderModule` arrives
    //   and the pool is saturated, `#tryExpand` lifts `#maxPages`
    //   and unblocks the sub-render. Operator override is clamped to
    //   `#affinityTabMax` only (no deadlock-safety floor needed) and
    //   stays available as a cross-realm fairness lever.
    let isDynamicPool = this.#maxBurstPages > this.#minPages;
    let deadlockSafetyCeiling = Math.max(1, this.#affinityTabMax - 1);
    let defaultCap = isDynamicPool
      ? this.#affinityTabMax
      : deadlockSafetyCeiling;
    let overrideCeiling = isDynamicPool
      ? this.#affinityTabMax
      : deadlockSafetyCeiling;
    let raw = process.env.PRERENDER_AFFINITY_FILE_CONCURRENCY;
    let override: number | undefined;
    if (raw !== undefined && raw !== '') {
      let parsed = Number(raw);
      if (Number.isInteger(parsed) && parsed >= 1) {
        override = parsed;
      } else {
        log.warn(
          `PRERENDER_AFFINITY_FILE_CONCURRENCY=${raw} invalid (must be an integer ≥ 1); falling back to default cap=${defaultCap}`,
        );
      }
    }
    this.#fileAdmissionCap =
      override === undefined ? defaultCap : Math.min(override, overrideCeiling);
    if (
      !this.#disableFileAdmission &&
      override !== undefined &&
      this.#fileAdmissionCap < defaultCap
    ) {
      // Operator has explicitly lowered the cap below the default.
      // Log so the effective value is visible without grepping env.
      // No log line when the env is unset (common case) — nothing
      // changed.
      log.info(
        `file-queue admission: cap=${this.#fileAdmissionCap} (affinityTabMax=${this.#affinityTabMax}, default=${defaultCap}${isDynamicPool ? '' : `, deadlock-safety ceiling=${deadlockSafetyCeiling}`})`,
      );
    }
    // Sync the injected render semaphore's capacity to the resolved
    // `#maxPages`. Prerenderer constructs `AsyncSemaphore(options.
    // maxPages)` and hands it in; under the dynamic-pool config the
    // pool's live cap may be smaller (MIN < legacy maxPages) or
    // larger (INITIAL > legacy maxPages) than that initial value, and
    // without this sync the saturation trigger
    // (`inUseCount >= capacity`) reads the wrong cap — expansion
    // either never fires (live cap < semaphore cap, so the semaphore
    // never saturates) or global concurrency is silently floored
    // below `#minPages`.
    if (this.#renderSemaphore?.setCapacity) {
      this.#renderSemaphore.setCapacity(this.#maxPages);
    }
    // Contraction loop is only useful when expansion is reachable —
    // i.e. when the pool is configured to grow beyond `#minPages`.
    // Pools running on the legacy fixed-size config skip the timer
    // entirely so test isolation and process exit cleanup don't have
    // to chase a ticker that does nothing.
    if (this.#maxBurstPages > this.#minPages) {
      let tickMs = options.contractionTickMs ?? this.#idleContractionMs;
      this.#contractionInterval = setInterval(
        () => this.#contractionTick(),
        tickMs,
      );
      this.#contractionInterval.unref?.();
    }
  }

  set serverURL(url: string) {
    this.#serverURL = url;
  }

  getWarmAffinities(): string[] {
    return [...this.#affinityPages.keys()];
  }

  // Every affinity the pool holds anything for: tabs, or a shared context
  // kept as an orphan for the affinity's next visit.
  getAffinityKeys(): string[] {
    return [
      ...new Set([
        ...this.#affinityPages.keys(),
        ...this.#sharedContexts.keys(),
      ]),
    ];
  }

  // Observability into the shared-context cache — one row per
  // affinity, with `pageCount === 0` rows representing orphans
  // eligible for re-warm reuse or LRU eviction.
  getSharedContextSnapshot(): {
    cap: number;
    entries: Array<{
      affinityKey: string;
      pageCount: number;
      lastUsedAt: number;
      closing: boolean;
    }>;
  } {
    let entries: Array<{
      affinityKey: string;
      pageCount: number;
      lastUsedAt: number;
      closing: boolean;
    }> = [];
    for (let shared of this.#sharedContexts.values()) {
      entries.push({
        affinityKey: shared.affinityKey,
        pageCount: shared.pageCount,
        lastUsedAt: shared.lastUsedAt,
        closing: shared.closing === true,
      });
    }
    return { cap: this.#sharedContextCap, entries };
  }

  // Per-affinity vacancy snapshot consumed by the prerender manager for
  // warm-vacancy-first routing (CS-10758). `idle: true` means every tab
  // currently owned by this affinity has an empty render queue — the next
  // visit can run without waiting. `tabCount` tracks how many pages the
  // affinity has claimed (bounded by PRERENDER_AFFINITY_TAB_MAX).
  //
  // `maxPendingPriority` is the highest priority across all queued
  // waiters for this affinity (per-tab queues + the per-affinity file-
  // admission semaphore). It excludes in-flight holders because the
  // queue tracks only what's still waiting. The manager's
  // scoreCandidate uses it to route an arriving high-priority request
  // away from servers whose existing waiters would still leapfrog it.
  // Omitted when no waiters are queued — a strictly-idle affinity has
  // no priority bar to clear.
  getVacancySnapshot(): Record<
    string,
    { idle: boolean; tabCount: number; maxPendingPriority?: number }
  > {
    let snapshot: Record<
      string,
      { idle: boolean; tabCount: number; maxPendingPriority?: number }
    > = {};
    for (let [affinityKey, entries] of this.#affinityPages) {
      let tabCount = entries.size;
      let tabsIdle = [...entries].every(
        (entry) => entry.queue.pendingCount === 0,
      );
      let maxPendingPriority: number | undefined;
      for (let entry of entries) {
        for (let prio of entry.queue.pendingByPriority().keys()) {
          if (maxPendingPriority === undefined || prio > maxPendingPriority) {
            maxPendingPriority = prio;
          }
        }
      }
      let sem = this.#fileAdmission.get(realmAffinityKeyOf(affinityKey));
      let admissionIdle = true;
      if (sem) {
        if (sem.pendingCount > 0) admissionIdle = false;
        for (let prio of sem.pendingByPriority().keys()) {
          if (maxPendingPriority === undefined || prio > maxPendingPriority) {
            maxPendingPriority = prio;
          }
        }
      }
      // `idle` must mean "an arriving request can run immediately on
      // this affinity" — true only when no queueing layer has waiters.
      // Folding admission-semaphore queue depth in here matches the
      // semantics `maxPendingPriority` uses (which incorporates both
      // layers): otherwise an affinity with admission waiters would
      // report `idle: true` and the manager would route to it as
      // bucket-0 even though new work would queue behind admission.
      let idle = tabsIdle && admissionIdle;
      let snapshotEntry: {
        idle: boolean;
        tabCount: number;
        maxPendingPriority?: number;
      } = { idle, tabCount };
      if (maxPendingPriority !== undefined) {
        snapshotEntry.maxPendingPriority = maxPendingPriority;
      }
      snapshot[affinityKey] = snapshotEntry;
    }
    return snapshot;
  }

  // CS-10872: richer periodic-log snapshot. Whereas `getVacancySnapshot`
  // collapses each affinity to {idle, tabCount} for routing, this exposes
  // the raw per-affinity queue depth plus totals, so the prerender-app
  // can log a single-line "fleet health" summary every N seconds.
  getQueueDepthSnapshot(): {
    totalTabs: number;
    totalPending: number;
    affinities: Array<{
      affinityKey: string;
      tabCount: number;
      pendingTotal: number;
      maxPending: number;
      idle: boolean;
      // Per-queue breakdown of what the affinity's tabs are serving
      // right now (queue types in use). Tabs without `currentQueue`
      // are idle. The counts sum to ≤ tabCount.
      byQueue: { file: number; module: number; command: number };
      // Per-affinity file-admission state. `cap` is the semaphore's
      // capacity (= max(1, affinity tab max − 1); when affinity tab
      // max ≥ 2 this leaves at least one tab reserved for
      // module/command work). `pending` is the number of file callers
      // currently queued behind an exhausted semaphore waiting for a
      // slot. Both are 0 when the semaphore hasn't been lazily created
      // yet, or was deleted once it returned to idle.
      admission: { pending: number; cap: number };
      // Per-priority breakdown of the affinity's *queued* waiters.
      // Counts waiters only — it deliberately does NOT include the
      // in-flight render holding the tab right now. That's why the
      // field is `*Queued*` rather than `*Pending*`: `pendingTotal`
      // (above) does include the holder per legacy semantics, and the
      // rename keeps the two from being read as synonyms in
      // `prerender-queue-snapshot` triage. `tab*` is the per-tab
      // queues; `admission*` is the per-affinity file-admission
      // semaphore. Empty when no waiters are queued. Surfaced in the
      // `prerender-queue-snapshot` log so operators can see whether a
      // saturation event was dominated by user-priority work or
      // background work.
      tabQueuedByPriority: Record<number, number>;
      admissionQueuedByPriority: Record<number, number>;
    }>;
  } {
    let totalTabs = 0;
    let totalPending = 0;
    let affinities: Array<{
      affinityKey: string;
      tabCount: number;
      pendingTotal: number;
      maxPending: number;
      idle: boolean;
      byQueue: { file: number; module: number; command: number };
      admission: { pending: number; cap: number };
      tabQueuedByPriority: Record<number, number>;
      admissionQueuedByPriority: Record<number, number>;
    }> = [];
    for (let [affinityKey, entries] of this.#affinityPages) {
      let tabCount = entries.size;
      let pendingTotal = 0;
      let maxPending = 0;
      let byQueue = { file: 0, module: 0, command: 0 };
      let tabQueuedByPriority: Record<number, number> = {};
      for (let entry of entries) {
        let p = entry.queue.pendingCount;
        pendingTotal += p;
        if (p > maxPending) maxPending = p;
        if (entry.currentQueue) byQueue[entry.currentQueue]++;
        // Aggregate per-priority pending counts across all of this
        // affinity's tabs. `pendingByPriority` returns queued waiters
        // only (excludes the holder); summing those is the right
        // signal for "what's backlogged behind these tabs".
        for (let [prio, n] of entry.queue.pendingByPriority()) {
          tabQueuedByPriority[prio] = (tabQueuedByPriority[prio] ?? 0) + n;
        }
      }
      let sem = this.#fileAdmission.get(realmAffinityKeyOf(affinityKey));
      let admission = sem
        ? { pending: sem.pendingCount, cap: sem.capacity }
        : { pending: 0, cap: 0 };
      let admissionQueuedByPriority: Record<number, number> = {};
      if (sem) {
        for (let [prio, n] of sem.pendingByPriority()) {
          admissionQueuedByPriority[prio] = n;
        }
      }
      totalTabs += tabCount;
      totalPending += pendingTotal;
      affinities.push({
        affinityKey,
        tabCount,
        pendingTotal,
        maxPending,
        idle: pendingTotal === 0,
        byQueue,
        admission,
        tabQueuedByPriority,
        admissionQueuedByPriority,
      });
    }
    return { totalTabs, totalPending, affinities };
  }

  // Called as each render takes its tab, so it also clears what the tab's
  // console has retained since the last render released it.
  resetConsoleErrors(pageId: string): void {
    this.#consoleErrorsByPageId.set(pageId, new Map());
    this.#exceptionKeysByPageId.delete(pageId);
    this.#discardConsoleStore(pageId);
  }

  // While a CDP client has `Runtime` enabled — which a Puppeteer page always
  // does — V8 keeps the arguments of the last thousand console messages
  // reachable, so an object a card logs would otherwise outlive its render,
  // through every later render on the tab and however long it then sits idle.
  // This runs when a render releases its tab and again when the next one takes
  // it.
  //
  // `Runtime.discardConsoleEntries` also releases the handles Puppeteer holds
  // on those arguments, so a message still being formatted for the log would
  // lose its argument values. The discard therefore waits for formatting in
  // flight on the tab, bounded so a renderer that has stopped answering
  // can't hold it forever. Fire-and-forget: nothing a render does waits on it.
  #discardConsoleStore(pageId: string): void {
    let session = this.#runtimeSessionByPageId.get(pageId);
    if (!session) {
      return;
    }
    let inFlight = [...(this.#consoleFormatsByPageId.get(pageId) ?? [])];
    void (async () => {
      if (inFlight.length > 0) {
        await raceNodeTimeout(
          Promise.allSettled(inFlight),
          CONSOLE_FORMAT_DRAIN_BUDGET_MS,
        );
      }
      await session.send('Runtime.discardConsoleEntries');
    })().catch(() => {});
  }

  #trackConsoleFormat<T>(pageId: string, formatting: Promise<T>): Promise<T> {
    let set = this.#consoleFormatsByPageId.get(pageId);
    if (!set) {
      set = new Set();
      this.#consoleFormatsByPageId.set(pageId, set);
    }
    let tracked = set;
    tracked.add(formatting);
    void formatting.finally(() => tracked.delete(formatting)).catch(() => {});
    return formatting;
  }

  takeConsoleErrors(pageId: string): ConsoleErrorEntry[] {
    let bucket = this.#consoleErrorsByPageId.get(pageId);
    this.#consoleErrorsByPageId.delete(pageId);
    this.#exceptionKeysByPageId.delete(pageId);
    return bucket ? [...bucket.values()] : [];
  }

  async warmStandbys(): Promise<void> {
    await this.#ensureStandbyPool();
  }

  // True while the pool cannot make pages: its last refill gave up and no
  // standby has joined the pool since. See `#pageCreationFailingSince`.
  get pageCreationFailing(): boolean {
    return this.#pageCreationFailingSince !== undefined;
  }

  // When the current failure began, or undefined while the pool makes pages.
  get pageCreationFailingSince(): number | undefined {
    return this.#pageCreationFailingSince;
  }

  // Starts a refill when page creation is failing and none is running. A
  // server whose pool is failing gets no new work from the manager, so no
  // request arrives to kick the refill that would show it has recovered.
  // Returns whether it started one.
  retryFailedPageCreation(): boolean {
    if (!this.pageCreationFailing || this.#ensuringStandbys) {
      return false;
    }
    this.#kickStandbyRefill('page creation failing');
    return true;
  }

  async evictIdleAffinities(maxIdleMs: number): Promise<string[]> {
    if (!Number.isFinite(maxIdleMs) || maxIdleMs <= 0) {
      return [];
    }
    let now = Date.now();
    let evicted: string[] = [];
    for (let [affinityKey, entries] of [...this.#affinityPages.entries()]) {
      let lastUsedAt = Math.max(
        ...[...entries].map((entry) => entry.lastUsedAt),
      );
      if (now - lastUsedAt < maxIdleMs) {
        continue;
      }
      await this.disposeAffinity(affinityKey);
      evicted.push(affinityKey);
    }
    return evicted;
  }

  // `queue` defaults to `'file'` so existing tests and call sites that
  // don't care about the queue split keep working unchanged. Production
  // call sites in RenderRunner always pass an explicit queue type.
  async getPage(
    affinityKey: string,
    queue: PrerenderQueue = 'file',
    opts?: { signal?: AbortSignal; priority?: number },
  ): Promise<{
    page: Page;
    reused: boolean;
    launchMs: number;
    // Per-stage breakdown so operators can tell "waited for the global
    // render semaphore" (saturation) apart from "waited behind the
    // per-affinity file-admission cap" apart from "waited behind the
    // affinity's tab queue" apart from "warmed a new tab" apart from
    // "probed a warm tab for liveness." All five are operationally
    // distinct.
    waits: {
      semaphoreMs: number;
      admissionMs: number;
      tabQueueMs: number;
      tabStartupMs: number;
      tabProbeMs: number;
    };
    pageId: string;
    // The generation of the realm's file-admission cap that admitted this
    // file render. Pass it back to `recordVisitOutcome`.
    fileAdmissionGeneration?: number;
    release: () => void;
  }> {
    let signal = opts?.signal;
    // Priority threaded from the producer side. Higher priority
    // requests jump to the head of the per-server file admission
    // semaphore, the per-affinity tab queue, and the global render
    // semaphore — without preempting in-flight work. `0` is the back-
    // compat default so callers that don't care continue to FIFO.
    let priority = opts?.priority ?? 0;
    throwIfAborted(signal);
    let t0 = Date.now();
    // File-queue admission control. Acquired BEFORE tab selection so
    // an over-capacity file caller waits in its own queue rather than
    // blocking other queues' access to tabs. Module and command calls
    // bypass admission — they're the ones a stuck file caller may be
    // waiting on.
    let releaseAdmission: (() => void) | undefined;
    let admissionMs = 0;
    let fileAdmissionGeneration: number | undefined;
    if (queue === 'file') {
      let admissionStart = Date.now();
      releaseAdmission = await this.#acquireFileAdmission(
        affinityKey,
        signal,
        priority,
      );
      admissionMs = Date.now() - admissionStart;
      fileAdmissionGeneration = this.#fileAdmissionGenerationOf(
        realmAffinityKeyOf(affinityKey),
      );
    }
    // Every release path (success + the error paths below) funnels
    // through `releaseAdmission?.()`, which already runs idle cleanup
    // via the wrapper installed in `#acquireFileAdmission`.
    //
    // Saturation expansion: if the render semaphore is full, the
    // request will queue. Try to grow the pool first so the standby
    // refill kicked off by `#ensureStandbyPool` below has a slot to
    // create into. Bumps the semaphore's capacity in lockstep, which
    // also un-blocks the `#renderSemaphore.acquire` call further down
    // for this caller. No-op once `#maxPages` has reached its tier
    // ceiling (`#maxBurstPages` for low/medium priority,
    // `#highPriorityMaxPages` for callers at or above the threshold),
    // and a no-op when the pool is configured at a legacy fixed size
    // (`#minPages === #maxBurstPages === #highPriorityMaxPages`).
    this.#maybeExpandUnderSaturation(priority);
    // Standby refill is fire-and-forget. The dedup'd `#ensuringStandbys`
    // promise used to be awaited synchronously here, which meant any
    // concurrent `getPage` caller paid the worst-case refill time even
    // when they would have ended up on a warm reused tab (CS-11139 — a
    // single slow `page.close()` on a stuck LRU eviction stalled the
    // refill for >120s and propagated to every caller on the server,
    // including reused-tab callers in unrelated affinities).
    //
    // `#selectEntryForAffinity` only needs a standby when no warm tab or
    // orphan context serves the caller, and it parks for one in that case
    // (returning the wait time as `tabStartupMs`). No caller awaits the
    // refill itself.
    this.#kickStandbyRefill('getPage pre-acquire');
    try {
      throwIfAborted(signal);
    } catch (e) {
      releaseAdmission?.();
      throw e;
    }
    let tabQueueStart = Date.now();
    let entry: PoolEntry;
    let reused: boolean;
    let releaseTab: () => void;
    let tabStartupMs: number;
    let tabProbeMs: number;
    try {
      ({ entry, reused, releaseTab, tabStartupMs, tabProbeMs } =
        await this.#selectEntryForAffinity(
          affinityKey,
          queue,
          signal,
          priority,
        ));
    } catch (e) {
      releaseAdmission?.();
      throw e;
    }
    // `tabQueueMs` is the time spent waiting on the per-affinity tab
    // queue / orphan-spawn / cross-affinity-steal selection — i.e. the
    // wall time inside `#selectEntryForAffinity` MINUS the waits that
    // function reports separately: the wait for a fresh tab
    // (`tabStartupMs`) and the warm-tab liveness probes (`tabProbeMs`).
    // Both subtractions matter for triage: leaving them in would make a
    // cold start or a probed-out wedge read as warm-tab serialization.
    let tabQueueMs = Math.max(
      0,
      Date.now() - tabQueueStart - tabStartupMs - tabProbeMs,
    );
    // Race between the tab being acquired and the signal firing:
    // if the signal fired while `#selectEntryForAffinity` was
    // resolving, release the tab we just got so the next
    // queued acquirer isn't blocked, then throw.
    if (signal?.aborted) {
      // A cross-affinity steal marks its donor `transitioning` while the
      // migration is in flight, and the success path below clears it. This
      // return abandons the migration instead, so clear it here too:
      // `transitioning` excludes the tab from future steals AND from the
      // contraction loop's idleness test, so leaving it set would strand
      // the donor — permanently unstealable, and pinning the pool above
      // its idle floor.
      entry.transitioning = false;
      releaseTab();
      releaseAdmission?.();
      throwIfAborted(signal);
    }
    if (entry.affinityKey !== affinityKey) {
      // The only paths that return an entry tagged for a different
      // affinity are the cross-affinity steals in
      // `#selectEntryForAffinityOnce`: a brand-new affinity's fallback,
      // and a module / command sub-render's idle-tab steal. Both run only
      // when the standby refill didn't produce a standby in time — a
      // browser-context creation failure, a spent budget, or a refill hung
      // on the browser. The reassignment
      // below keeps the donor entry's `pageId`, so callers that ask
      // "did I get a distinct page from the previous render?" will
      // observe equality across two different affinities. Surfacing
      // the path here gives CI logs the breadcrumb when that
      // assertion trips. Kept at `warn` because hitting this path
      // also means we're rendering one affinity's content on a tab
      // whose CDP runtime state was warmed for a different affinity.
      log.warn(
        `cross-affinity steal: reassigning pageId=${entry.pageId} ` +
          `from ${entry.affinityKey} to ${affinityKey} ` +
          `(standby refill produced no fresh tab in time; ` +
          `standbys=${this.#standbys.size} creating=${this.#creatingStandbys} ` +
          `active=${this.#poolEntryCount()} maxPages=${this.#maxPages})`,
      );
      entry = this.#reassignAffinityTab(entry, affinityKey);
      reused = false;
    }
    if (entry.transitioning) {
      entry.transitioning = false;
    }
    // The caller holds the tab, so it can't be its own eviction victim.
    this.#trimToCap();
    entry.currentQueue = queue;
    let semaphoreStart = Date.now();
    let releaseGlobal: (() => void) | undefined;
    try {
      releaseGlobal = this.#renderSemaphore
        ? await this.#renderSemaphore.acquire(signal, priority)
        : undefined;
    } catch (e) {
      // Semaphore cancelled before we got a slot. Release the tab
      // (we acquired it before queueing on the semaphore) so
      // downstream requests for the same affinity aren't stuck.
      releaseTab();
      releaseAdmission?.();
      entry.currentQueue = undefined;
      throw e;
    }
    let semaphoreMs = Date.now() - semaphoreStart;
    entry.lastUsedAt = Date.now();
    this.#touchLRU(affinityKey);
    this.#kickStandbyRefill('getPage post-acquire');
    let released = false;
    let release = () => {
      if (released) return;
      released = true;
      try {
        releaseGlobal?.();
      } catch (_e) {
        // best-effort release
      }
      releaseTab();
      entry.currentQueue = undefined;
      entry.lastUsedAt = Date.now();
      this.#discardConsoleStore(entry.pageId);
      releaseAdmission?.();
      // A caller parked on a spent budget needs this release to turn into a
      // tab: trimming an affinity it left idle frees budget for the refill,
      // and the release alone may leave a tab the caller can steal.
      if (this.#tabWaiters.size > 0) {
        this.#trimToCap();
        this.#wakeTabWaiters();
      }
    };
    return {
      page: entry.page,
      pageId: entry.pageId,
      reused,
      launchMs: Date.now() - t0,
      waits: { semaphoreMs, admissionMs, tabQueueMs, tabStartupMs, tabProbeMs },
      ...(fileAdmissionGeneration !== undefined
        ? { fileAdmissionGeneration }
        : {}),
      release,
    };
  }

  async disposeAffinity(
    affinityKey: string,
    options?: {
      awaitIdle?: boolean;
      retainConsoleErrors?: boolean;
      // CS-10817 step 6: when true, tear down the page(s) for this
      // affinity but keep the shared BrowserContext alive as an
      // orphan so the next visit for the same affinity can reuse its
      // warm HTTP cache + localStorage. Callers that need realm
      // state wiped (auth change, explicit reset) should leave this
      // false (default) so the context is closed too.
      retainSharedContext?: boolean;
    },
  ): Promise<void> {
    let entries = this.#affinityPages.get(affinityKey);
    let hasEntries = !!entries && entries.size > 0;
    let hasOrphan = this.#sharedContexts.has(affinityKey);
    if (!hasEntries && !hasOrphan) return;
    this.#lru.delete(affinityKey);
    let awaitIdle = options?.awaitIdle !== false;
    let retainConsoleErrors = options?.retainConsoleErrors ?? false;
    let retainSharedContext = options?.retainSharedContext === true;
    // Snapshot the shared-context entry we're tearing down BEFORE
    // any await. Marking `closing = true` synchronously here is the
    // key to closing the orphan-claim race: a concurrent
    // `#assignStandbyToAffinity` that arrives during the in-flight
    // close sees `existing.closing === true` in
    // `#recordSharedContextForFirstPage` and falls through to the
    // `set` branch, replacing the closing entry with its fresh
    // context. Pre-CS-11140, the closing flag was only set inside
    // `#closeSharedContext` at the very end of `disposeAffinity` —
    // long after the entry-close loop had given concurrent callers
    // plenty of microtask slots to enter and trigger the
    // `Shared-context invariant violated` warning.
    let oldShared = !retainSharedContext
      ? this.#sharedContexts.get(affinityKey)
      : undefined;
    if (oldShared) {
      oldShared.closing = true;
    }
    if (awaitIdle) {
      this.#affinityPages.delete(affinityKey);
      // Each tab's close parks on its lease until the render holding it
      // releases, and the shared context closes only after every one of its
      // pages has. So a teardown that outlives the bounded wait below never
      // closes a page or context out from under a live render; it finishes
      // in the background once that render lets go.
      // Detached tabs leave `#affinityPages` now but stay in the context
      // budget until Chrome lets them go, and each landing close kicks the
      // refill to fill the budget it frees.
      this.#detachedClosingCount += entries?.size ?? 0;
      let teardown = (async () => {
        if (entries) {
          await Promise.all(
            [...entries].map((entry) =>
              this.#closeEntry(entry, retainConsoleErrors).finally(() => {
                this.#detachedClosingCount--;
                this.#kickStandbyRefill('detached tab closed');
              }),
            ),
          );
        }
        if (oldShared) {
          // Close the specific BrowserContext we snapshotted, not
          // whatever is currently in `#sharedContexts` for this
          // affinity. A concurrent caller may have overwritten the map
          // entry with a fresh context (above), and `#closeEntry`'s
          // `entryOwnsContext` path also closed `oldShared.context`
          // directly if the map had been overwritten. `BrowserContext.close`
          // is idempotent, so the duplicate close in that case is a
          // no-op or a benign protocol-error caught here.
          try {
            await oldShared.context.close();
          } catch (e) {
            log.warn(`Error closing shared context for ${affinityKey}:`, e);
          }
          // Clean up the map entry only if it still points to our
          // snapshot. If overwritten by a concurrent caller, the new
          // entry stays in place — the affinity is live again under a
          // fresh context.
          if (this.#sharedContexts.get(affinityKey) === oldShared) {
            this.#sharedContexts.delete(affinityKey);
          }
        }
      })().catch((e) => {
        log.warn(`Error tearing down affinity ${affinityKey}:`, e);
      });
      let tornDown = await settlesWithin(
        teardown,
        this.#affinityTeardownWaitMs,
      );
      if (!tornDown) {
        log.warn(
          `disposeAffinity ${affinityKey}: tabs still held after ` +
            `${this.#affinityTeardownWaitMs}ms; returning without waiting ` +
            `further, and the close lands once the holding render releases`,
        );
      }
      await this.#notifyManagerAffinityEvicted(affinityKey);
    } else {
      // Keep entries in `#affinityPages` until their close
      // completes — `entry.closing = true` filters them from
      // routing via `#selectEntryForAffinity`, and counting them
      // toward `#poolEntryCount` prevents `#prepareSlotForStandby`
      // from oversubscribing the pool by creating a fresh standby
      // while the old contexts are still alive in memory.
      // The per-entry `.finally` removes each entry from
      // `#affinityPages` once Chrome has actually released it.
      let closePromises: Promise<void>[] = [];
      if (entries) {
        for (let entry of entries) {
          entry.closing = true;
          let p = this.#closeEntry(entry, retainConsoleErrors).finally(() => {
            let currentEntries = this.#affinityPages.get(affinityKey);
            if (!currentEntries) return;
            currentEntries.delete(entry);
            if (currentEntries.size === 0) {
              this.#affinityPages.delete(affinityKey);
            }
            // The closed tab's budget is free now, and the refill doesn't
            // evict to make room, so it has to be told.
            this.#kickStandbyRefill('affinity tab closed');
          });
          closePromises.push(p);
          void p;
        }
      }
      if (oldShared) {
        // Same race-closure as the awaitIdle path, just sequenced
        // after the async close-promise settle: close the snapshotted
        // context (idempotent) and clean up the map entry only if
        // it's still our snapshot.
        void Promise.allSettled(closePromises).then(async () => {
          try {
            await oldShared.context.close();
          } catch (e) {
            log.warn(`Error closing shared context for ${affinityKey}:`, e);
          }
          if (this.#sharedContexts.get(affinityKey) === oldShared) {
            this.#sharedContexts.delete(affinityKey);
          }
        });
      }
      void this.#notifyManagerAffinityEvicted(affinityKey);
    }
    // Notify subscribers (e.g. Prerenderer's batch-ownership tracker) that
    // this affinity has been torn down. Best-effort: subscriber failures
    // must not leak back into the dispose path.
    try {
      this.#onAffinityDisposed?.(affinityKey);
    } catch (e) {
      log.warn(`onAffinityDisposed subscriber threw for ${affinityKey}:`, e);
    }
    // Intentionally do NOT delete the file-queue admission semaphore
    // for this affinity here. `disposeAffinity` with `awaitIdle: false`
    // (the RenderRunner eviction path) returns before in-flight getPage
    // callers have released their admission permits — deleting the
    // semaphore now would let a subsequent file call on the same
    // affinity lazy-create a fresh full-capacity semaphore concurrently
    // with the old one's still-held permits, violating the
    // `fileTabsBusy <= affinityTabMax - 1` invariant and reopening the
    // deadlock. Let the existing semaphore persist; in-flight callers
    // drain it normally via their `releaseAdmission` closures, and a
    // resurrected affinity shares the same semaphore. Fully dead
    // affinities leak a small constant per key; cleared on
    // `closeAll()`.
    void this.#browserManager.cleanupUserDataDirs();
    this.#kickStandbyRefill('disposeAffinity');
  }

  async closeAll(): Promise<void> {
    if (this.#contractionInterval) {
      clearInterval(this.#contractionInterval);
      this.#contractionInterval = undefined;
    }
    // Awaiting an in-flight standby refill is a contract, not teardown
    // hygiene. A caller that closes the pool in order to replace the browser
    // under it — the host-shell recycle does this on every prerender boot,
    // where the initial warm is often still running — closes that browser as
    // soon as this resolves. A standby that completed afterwards would add
    // itself to `#standbys` holding a page on the replaced browser, where a
    // later `getPage` can commandeer it. Pinned by
    // `tests/page-pool-standby-refill-test.ts`.
    //
    // What this waits for is the refill unwinding, not the creation in
    // flight. Bumping the close generation stops the refill from starting
    // another attempt, and the creation in flight is abandoned at once, so
    // the refill returns without waiting for it. Waiting for either instead
    // would hold the close too long. The most common reason to close the pool
    // is to restart a browser that has stopped answering, and a creation on
    // that browser runs until its full deadline, past the deadline of the
    // render that asked for the restart; the remaining retries would add
    // `STANDBY_CREATION_RETRIES` standby timeouts plus backoff, past a
    // shutdown's budget. An abandoned creation releases its own count (the
    // counter is never reset; see below), and if it finishes later, what it
    // made is closed instead of joining `#standbys`. See `#createStandby`. A
    // creation abandoned while it launches Chrome is safe for the same
    // reason: the browser restart that follows waits for that launch and
    // closes what it started.
    this.#closeGeneration++;
    for (let abandon of [...this.#abandonCreations]) {
      abandon();
    }
    let ensuring = this.#ensuringStandbys;
    this.#ensuringStandbys = null;
    if (ensuring) {
      try {
        await ensuring;
      } catch (_e) {
        // best effort
      }
    }
    for (let entries of this.#affinityPages.values()) {
      for (let entry of entries) {
        await this.#closeEntry(entry);
      }
    }
    for (let entry of this.#standbys.values()) {
      await this.#closeEntry(entry);
    }
    // CS-10817 step 5: explicitly close orphans. `#closeEntry` retains
    // them on the assumption that the next visit will reuse; during
    // shutdown there is no next visit, so close them via the shared
    // helper (safe if already closing / missing).
    for (let affinityKey of [...this.#sharedContexts.keys()]) {
      await this.#closeSharedContext(affinityKey);
    }
    // The waits above leave room for a refill to start while the pool is
    // closing: the refill slot is cleared at the top, so any `getPage` or
    // landing close kicks a fresh one under the generation bumped there, and
    // it creates on the browser being replaced. Bumping again, in the same
    // synchronous step as the clears below, makes that refill stale too: it
    // stops at its next check, the creation it has in flight is abandoned
    // like the one at the top. What joined the pool after the loops above
    // read it is closed rather than dropped with the clears while its context
    // stays open: a standby that refill added, and a tab and shared context a
    // `getPage` made from it. Nothing after this bump is awaited: a wait here
    // would reopen the window it closes, letting a refill kicked under the
    // new generation add a standby on the browser being replaced before the
    // close resolves. So those strays close in the background; their browser
    // is going away regardless.
    //
    // `#creatingStandbys` is deliberately not reset. Every creation balances
    // its own increment in a `finally`, so a reset to zero would send the
    // counter negative when a creation that outlived it settles. A negative
    // count makes the context budget look free while it is spent: callers
    // that should wait for a tab throw "No standby page available" instead,
    // and the refill oversubscribes the browser, for the life of the process.
    this.#closeGeneration++;
    for (let abandon of [...this.#abandonCreations]) {
      abandon();
    }
    let strayEntries: Entry[] = [...this.#standbys];
    for (let entries of this.#affinityPages.values()) {
      strayEntries.push(...entries);
    }
    let straySharedContexts = new Map(this.#sharedContexts);
    this.#affinityPages.clear();
    this.#standbys.clear();
    this.#sharedContexts.clear();
    this.#lru.clear();
    this.#fileAdmission.clear();
    this.#reducedFileAdmission.clear();
    this.#unresponsiveTabSwaps.clear();
    this.#unresettableTabRetirements.clear();
    this.#tabsRetiredAfterThrow.clear();
    this.#ensuringStandbys = null;
    // Callers parked on the closed pool re-select against what comes next —
    // a restarted browser's standbys, or a throw if nothing can be made.
    this.#wakeTabWaiters();
    clearInterval(this.#tabWaiterRecheck);
    this.#tabWaiterRecheck = undefined;
    void this.#closeStrays(strayEntries, straySharedContexts);
  }

  // Closes what `closeAll` cleared from the pool without closing, from the
  // snapshot it took as it cleared. Tabs close against the snapshot's shared
  // contexts, since the pool's own map is already empty: a tab in a shared
  // context closes only its page, and each shared context closes once,
  // after its tabs. Entries the close already closed are skipped.
  async #closeStrays(
    entries: Entry[],
    sharedContexts: Map<string, SharedContext>,
  ): Promise<void> {
    await Promise.all(
      entries.map((entry) => this.#closeEntry(entry, false, sharedContexts)),
    );
    for (let shared of sharedContexts.values()) {
      if (shared.closing) {
        continue;
      }
      shared.closing = true;
      try {
        await shared.context.close();
      } catch (e) {
        log.warn(`Error closing shared context for ${shared.affinityKey}:`, e);
      }
    }
  }

  // Returns the shared refill promise itself, never a wrapper around it. A
  // refill can hang on a browser call that never answers, and every reaction
  // attached to it is then retained for as long as it hangs, so a wrapper
  // per call would grow with the request rate. Callers that only kick the
  // refill attach nothing; the one rejection handler is attached here, when
  // the refill starts.
  #ensureStandbyPool(): Promise<void> {
    if (this.#ensuringStandbys) {
      // A request that lands mid-refill may carry news the running pass has
      // already read past — a close that freed budget after the pass found
      // none — so it buys one more pass rather than vanishing into the dedup.
      this.#refillRequestedDuringRefill = true;
      return this.#ensuringStandbys;
    }
    let generation = this.#closeGeneration;
    let refill!: Promise<void>;
    refill = (async () => {
      try {
        do {
          this.#refillRequestedDuringRefill = false;
          await this.#ensureStandbyPoolInternal();
        } while (
          this.#refillRequestedDuringRefill &&
          this.#closeGeneration === generation
        );
      } finally {
        // Cleared in the same synchronous step as the loop's last check, so
        // no request can land between the two and be lost: it either buys
        // another pass or finds no refill running and starts one. A close
        // may already have cleared it and a new refill taken its place,
        // which stays.
        if (this.#ensuringStandbys === refill) {
          this.#ensuringStandbys = null;
        }
        // Parked callers re-select when the settle changed something they
        // can act on: a standby to take, or free budget meaning the refill
        // failed (they then steal or throw). A settle that found the budget
        // still spent changed nothing, and waking on it would livelock. A
        // woken caller's re-select starts a fresh refill that settles at
        // once with no budget, which would wake the next parked caller, and
        // so on — a microtask cycle that never yields to the release or
        // landing close that would end it. Those events wake waiters
        // themselves.
        if (
          this.#standbys.size > 0 ||
          this.#totalContextCount() < this.#maxPages + 1
        ) {
          this.#wakeTabWaiters();
        }
      }
    })();
    // A refill nobody awaits — e.g. one kicked while the browser is
    // unreachable — must not surface as an unhandled rejection, which
    // crashes the process under Node's `--unhandled-rejections=strict`.
    refill.catch((e) => {
      log.debug('standby refill failed:', e);
    });
    this.#ensuringStandbys = refill;
    return refill;
  }

  // Fire-and-forget kick used by call sites that don't need to await
  // refill completion (post-acquire warming, post-eviction warming,
  // pre-acquire warming inside `getPage`). The refill's failure handler
  // is attached once by `#ensureStandbyPool`.
  #kickStandbyRefill(reason: string): void {
    log.trace(`kicking standby refill (${reason})`);
    void this.#ensureStandbyPool();
  }

  async #ensureStandbyPoolInternal(): Promise<void> {
    // One snapshot for the whole refill, threaded into the retry loop below.
    // Every await in here is a window for a `closeAll` to bump the counter, so
    // a second read anywhere downstream would be a read of the new value.
    let generation = this.#closeGeneration;
    for (;;) {
      // A `closeAll` that began after this refill did has already decided the
      // pool's pages are going away, so anything created from here would be
      // orphaned on the outgoing browser.
      if (this.#closeGeneration !== generation) {
        return;
      }
      let desired = this.#desiredStandbyCount();
      let current = this.#currentStandbyCount();
      if (current >= desired) {
        return;
      }
      let prepared = await this.#prepareSlotForStandby();
      if (!prepared) {
        return;
      }
      let standby = await this.#createStandbyWithRetries(generation);
      if (!standby) {
        if (this.#closeGeneration === generation) {
          this.#refillFailures++;
          if (this.#pageCreationFailingSince === undefined) {
            this.#pageCreationFailingSince = Date.now();
            log.warn(
              `page creation failing: the standby refill gave up (page pool capacity ${this.#totalContextCount()}/${this.#maxPages + 1}); reporting it to the prerender manager until a standby is made`,
            );
          }
          // Waiting callers act on the failure now, rather than at the
          // settle, which their own kicks can postpone indefinitely.
          this.#wakeTabWaiters();
        }
        return;
      }
    }
  }

  #desiredStandbyCount(): number {
    let activeTabs = this.#poolEntryCount();
    if (this.#disableStandbyRefill && activeTabs > 0) {
      return 0;
    }
    if (activeTabs >= this.#maxPages) {
      return 1;
    }
    return this.#maxPages - activeTabs;
  }

  #currentStandbyCount(): number {
    return this.#standbys.size + this.#creatingStandbys;
  }

  #totalContextCount(): number {
    return (
      this.#poolEntryCount() +
      this.#detachedClosingCount +
      this.#standbys.size +
      this.#creatingStandbys
    );
  }

  // True when a caller with no tab should wait for one rather than give up:
  // the budget is spent, so the refill can't make a tab until something
  // frees it (a release that leaves an affinity idle for `#trimToCap`, a
  // close landing, a standby creation finishing), or a refill is already
  // running and will wake waiters when it settles — including one kicked by
  // a close that landed just after this caller's own refill found no
  // budget. Free budget with no refill running means the refill itself
  // failed; a caller then steals or throws. A refill that failed while
  // others' kicks keep it running is reported by `#refillFailures`.
  #shouldAwaitFreedTab(): boolean {
    return (
      !this.#disableStandbyRefill &&
      (this.#totalContextCount() >= this.#maxPages + 1 ||
        this.#ensuringStandbys !== null)
    );
  }

  // True while the refill can still hand a waiting caller a fresh standby:
  // one is being created, or the budget has room for one. With the budget
  // spent and nothing being created, no standby comes until something frees
  // budget, and that is not worth holding a caller back from a steal for.
  #standbyCanCome(): boolean {
    return (
      this.#desiredStandbyCount() > 0 &&
      (this.#creatingStandbys > 0 ||
        this.#totalContextCount() < this.#maxPages + 1)
    );
  }

  // Parks a caller that needs a fresh tab until something it can act on
  // happens, then re-runs selection: a standby is created, a tab is
  // released, the refill settles, the pool closes, the 1s recheck fires, or
  // `until` arrives — the caller's steal deadline. Without it the caller
  // would throw — which the Prerenderer answers by restarting the whole
  // browser — or, for a module / command sub-render, queue behind the very
  // render it is blocking. The wait ends with the caller's signal. `wait`
  // carries when the caller started waiting, so its deadline holds across
  // re-selections.
  async #selectOnceTabFrees(
    affinityKey: string,
    queue: PrerenderQueue,
    signal: AbortSignal | undefined,
    priority: number,
    tabStartupMs: number,
    wait: FreshTabWait,
    until?: number,
  ): Promise<{
    entry: PoolEntry;
    reused: boolean;
    releaseTab: () => void;
    tabStartupMs: number;
  }> {
    let startedAt = Date.now();
    await this.#waitForFreedTab(signal, until);
    // Only this park: a re-selection that parks again reports its own park
    // in `result.tabStartupMs`, and the tab acquire that follows a steal is
    // queue time, not startup.
    let parkedMs = Date.now() - startedAt;
    let result = await this.#selectEntryForAffinityOnce(
      affinityKey,
      queue,
      signal,
      priority,
      wait,
    );
    result.tabStartupMs += tabStartupMs + parkedMs;
    return result;
  }

  // Registers the waiter synchronously, so no wake can slip in between the
  // caller's budget check and the wait. `until` wakes this waiter alone at
  // that time.
  async #waitForFreedTab(signal?: AbortSignal, until?: number): Promise<void> {
    throwIfAborted(signal);
    // An over-cap pool with an idle affinity can free budget right now.
    this.#trimToCap();
    await new Promise<void>((resolve, reject) => {
      let deadline: NodeJS.Timeout | undefined;
      let onAbort = () => {
        clearTimeout(deadline);
        this.#tabWaiters.delete(wake);
        reject(
          new PrerenderCancelledError({
            state: 'queued',
            reason:
              typeof signal?.reason === 'string' ? signal.reason : undefined,
          }),
        );
      };
      let wake = () => {
        clearTimeout(deadline);
        this.#tabWaiters.delete(wake);
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      this.#tabWaiters.add(wake);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (until !== undefined) {
        deadline = setTimeout(wake, Math.max(0, until - Date.now()));
        deadline.unref?.();
      }
      this.#armTabWaiterRecheck();
    });
  }

  #wakeTabWaiters(): void {
    if (this.#tabWaiters.size === 0) return;
    let waiters = [...this.#tabWaiters];
    this.#tabWaiters.clear();
    for (let wake of waiters) {
      wake();
    }
  }

  // Safety net under the event-driven wakes. Some paths free a tab without
  // passing through one — a `getPage` that aborts or loses the render
  // semaphore after taking its tab, a re-selection dropping a doomed lease,
  // a pool close — and a parked caller would otherwise wait for an
  // unrelated event that, on a quiet server, may never come. While anyone
  // is parked, one shared timer wakes them every
  // `TAB_WAITER_RECHECK_MS` to re-select. Being a timer, it can't form the
  // microtask cycle the settle-wake guard in `#ensureStandbyPool` prevents.
  #armTabWaiterRecheck(): void {
    if (this.#tabWaiterRecheck) return;
    this.#tabWaiterRecheck = setInterval(() => {
      if (this.#tabWaiters.size === 0) {
        clearInterval(this.#tabWaiterRecheck);
        this.#tabWaiterRecheck = undefined;
        return;
      }
      this.#wakeTabWaiters();
    }, TAB_WAITER_RECHECK_MS);
    this.#tabWaiterRecheck.unref?.();
  }

  // The context budget is `#maxPages` tabs plus one standby, counting
  // standbys still being created and tabs whose close is in flight, whether
  // or not they are still attached to the pool. The refill only fills budget that is already
  // free; it never evicts to make room. Every brand-new affinity waits on this
  // refill for its first tab, so an eviction here — and the close it waits
  // on — would stall all of them. The cap is enforced where tabs are handed
  // out instead (`#trimToCap`), and whatever frees budget kicks the refill.
  //
  // Async so the refill yields here before `#createStandbyWithRetries`; see
  // the generation note on that method.
  async #prepareSlotForStandby(): Promise<boolean> {
    return this.#totalContextCount() < this.#maxPages + 1;
  }

  // Brings the live tab count back to `#maxPages` by evicting idle
  // affinities, least-recently-used first. Runs where the count can cross
  // the cap: once a caller holds the tab it was handed, and after
  // contraction lowers the cap. So a standby commandeered at the cap is
  // paid for in the same step by an idle affinity, and the pool rests at
  // the cap rather than above it.
  //
  // Busy affinities are never victims. LRU order is "last acquired", not
  // "last released", so the oldest key can belong to a tab that is
  // mid-render, and a render in an unresponsive tab can run for minutes.
  // When every tab is busy the pool stays over the cap — by at most the one
  // standby, since the refill can't create another while the budget is
  // spent — until an affinity goes idle. A release trims only when a caller
  // is parked waiting for a tab (`#waitForFreedTab`): otherwise the
  // affinity just released is the likeliest victim, and its next caller may
  // already be inside `getPage`, short of tab selection, about to lose the
  // warm tab it was coming back for. The next hand-out trims instead.
  //
  // Synchronous: the awaited dispose detaches the victim from the pool
  // before its first await, so its tabs stop counting as live at once. They
  // stay in the context budget until their close lands, which then kicks
  // the refill. Nothing waits on the dispose itself.
  #trimToCap(): void {
    let evicted = false;
    while (this.#liveEntryCount() > this.#maxPages) {
      let victim = this.#lruIdleAffinity();
      if (!victim) {
        break;
      }
      evicted = true;
      void this.disposeAffinity(victim).catch((e) => {
        log.warn(`Error evicting ${victim} to stay within the pool cap:`, e);
      });
      if (this.#affinityPages.has(victim)) {
        // The loop relies on the dispose detaching its victim synchronously;
        // stop rather than pick the same victim again if it ever doesn't.
        break;
      }
    }
    if (evicted) {
      this.#kickStandbyRefill('pool cap trim');
    }
  }

  #lruIdleAffinity(): string | undefined {
    for (let affinityKey of this.#lru) {
      let entries = this.#affinityPages.get(affinityKey);
      if (entries && entries.size > 0 && this.#isAffinityIdle(entries)) {
        return affinityKey;
      }
    }
    return undefined;
  }

  // An affinity is idle when every one of its tabs is: nobody holds or is
  // queued for the tab, and no close or cross-affinity migration is in
  // flight on it. Only an idle affinity can be disposed without waiting on
  // a render.
  #isAffinityIdle(entries: Set<PoolEntry>): boolean {
    for (let entry of entries) {
      if (
        entry.closing ||
        entry.transitioning ||
        entry.queue.pendingCount !== 0
      ) {
        return false;
      }
    }
    return true;
  }

  // Takes the refill's generation rather than reading the counter itself. The
  // caller yields at `#prepareSlotForStandby` between its own check and this
  // call, so a `closeAll` landing in that window has already bumped the
  // counter by the time this is entered: a fresh read here would compare the
  // new value against itself, find no mismatch, and run every attempt — the
  // exact wait the counter exists to cut short.
  async #createStandbyWithRetries(
    refillGeneration: number,
  ): Promise<StandbyEntry | undefined> {
    let attempt = 0;
    let backoffMs = STANDBY_BACKOFF_MS;
    while (attempt < STANDBY_CREATION_RETRIES) {
      // Checked before every attempt, so a close that lands during a backoff
      // ends the retries rather than being made to wait for them.
      if (this.#closeGeneration !== refillGeneration) {
        return undefined;
      }
      attempt++;
      try {
        return await this.#createStandby(refillGeneration);
      } catch (e) {
        let message = `Standby creation attempt ${attempt} failed (page pool capacity ${this.#totalContextCount()}/${this.#maxPages + 1}):`;
        if (
          isExpectedStandbyTargetNotReadyError(e) ||
          e instanceof StandbyCreationAbandonedError
        ) {
          log.debug(message, e);
        } else {
          log.error(message, e);
        }
        // A browser that left a call unanswered past the creation deadline
        // won't answer a retry either, and each retry would hold parked
        // callers for another full deadline. Failing the refill now lets
        // them throw, which restarts the browser. An abandoned creation
        // means the pool is closing, and the backoff before a retry would
        // only delay the close.
        if (
          e instanceof StandbyCreationTimeoutError ||
          e instanceof StandbyCreationAbandonedError ||
          attempt >= STANDBY_CREATION_RETRIES
        ) {
          return undefined;
        }
        await delay(backoffMs);
        backoffMs = Math.min(backoffMs * 2, STANDBY_BACKOFF_CAP_MS);
      }
    }
    return undefined;
  }

  // Bounded by `#standbyCreationTimeoutMs`. While a creation runs, the refill
  // that started it doesn't settle and `#creatingStandbys` counts it, and a
  // caller that needs a fresh tab parks for as long as that lasts (see
  // `#shouldAwaitFreedTab`). So one CDP call that never answers would park
  // every such caller until its own abort, for the life of the process, with
  // nothing reporting the refill as failed. Past the deadline the creation is
  // abandoned: the counter is released, the refill fails, and the parked
  // callers steal or throw. A throw from a render makes the Prerenderer
  // restart the browser. `closeAll` abandons a creation in flight the same
  // way. If an abandoned creation finishes later, what it made is closed and
  // never joins the pool.
  //
  // Resolves undefined when the pool was closed after the page booted but
  // before this creation added it, so the abandon came too late to win the
  // race: the page lives on the browser that close is replacing, so it is
  // closed rather than added to `#standbys`. That close runs in the
  // background, as it does for an abandoned creation: `closeAll` waits for
  // this refill to return, and awaiting `context.close()` on a browser that
  // has stopped answering would hold the close with no deadline.
  async #createStandby(
    refillGeneration: number,
  ): Promise<StandbyEntry | undefined> {
    this.#creatingStandbys++;
    let creation = this.#openStandby();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abandon!: () => void;
    let outcome = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new StandbyCreationTimeoutError(
              `Standby creation did not finish in ${this.#standbyCreationTimeoutMs}ms; abandoning it`,
            ),
          ),
        this.#standbyCreationTimeoutMs,
      );
      abandon = () =>
        reject(
          new StandbyCreationAbandonedError(
            'Standby creation abandoned because the pool is closing',
          ),
        );
    });
    this.#abandonCreations.add(abandon);
    try {
      let entry = await Promise.race([creation, outcome]);
      if (this.#closeGeneration !== refillGeneration) {
        void this.#closeEntry(entry);
        return undefined;
      }
      this.#standbys.add(entry);
      if (this.#pageCreationFailingSince !== undefined) {
        log.info(
          `page creation recovered after ${Date.now() - this.#pageCreationFailingSince}ms`,
        );
        this.#pageCreationFailingSince = undefined;
      }
      this.#wakeTabWaiters();
      return entry;
    } catch (e) {
      if (
        e instanceof StandbyCreationTimeoutError ||
        e instanceof StandbyCreationAbandonedError
      ) {
        if (e instanceof StandbyCreationTimeoutError) {
          log.error(e.message);
        } else {
          log.debug(e.message);
        }
        creation.then(
          (late) => {
            log.warn(
              `Abandoned standby creation finished later; closing pageId=${late.pageId}`,
            );
            return this.#closeEntry(late);
          },
          () => {
            // It failed on its own, and closed its context as it did.
          },
        );
      }
      throw e;
    } finally {
      clearTimeout(timer);
      this.#abandonCreations.delete(abandon);
      this.#creatingStandbys--;
    }
  }

  // The steps of one standby creation, from getting the browser to the
  // loaded standby page. On failure it closes the context it created. The
  // caller adds the entry to the pool.
  async #openStandby(): Promise<StandbyEntry> {
    let context: BrowserContext | undefined;
    try {
      let browser = await this.#browserManager.getBrowser();
      context = await browser.createBrowserContext();
      let page = await context.newPage();
      watchRendererCrash(page);
      if (page.browserContext() !== context) {
        throw new Error(
          'Expected each prerender page to use its own browser context for localStorage isolation',
        );
      }
      await this.#markPageAsInPrerender(page);
      let pageId = uuidv4();
      await this.#attachPageObservability(page, 'standby', pageId);
      await this.#loadStandbyPage(page, pageId);
      return {
        type: 'standby',
        context,
        page,
        pageId,
        lastUsedAt: Date.now(),
        queue: new TabQueue(),
      };
    } catch (e) {
      if (isExpectedStandbyTargetNotReadyError(e)) {
        log.debug('Standby page target is not ready yet:', e);
      } else {
        log.error('Error creating standby page:', e);
      }
      if (context) {
        try {
          await context.close();
        } catch (closeErr) {
          log.debug('Error closing failed standby context:', closeErr);
        }
      }
      throw e;
    }
  }

  async #loadStandbyPage(page: Page, pageId: string): Promise<void> {
    let standbyURL = `${this.#boxelHostURL}/_standby`;

    // If the page was created during Chrome's post-launch cert-verifier
    // reconfiguration window, its boot assets are fetched with
    // ERR_CERT_VERIFIER_CHANGED, the Ember app never boots, and
    // `#standby-ready` never appears. Without intervention the readiness
    // wait below burns the full `#standbyTimeoutMs` (30s by default) before
    // `#createStandbyWithRetries` retries on a fresh context — and during a
    // from-scratch index that wasted budget can push a caller (e.g. the
    // matrix-client realm-server startup probe) past its own deadline.
    // Watch for the signature on a critical asset and abort the wait
    // immediately so the retry — which lands once the verifier has settled —
    // happens in milliseconds rather than after the timeout.
    //
    // The watcher is installed BEFORE navigation: a parser-blocking boot
    // script (e.g. the vendor chunk) that cert-fails does so while
    // `domcontentloaded` is still pending, so `requestfailed` would fire
    // before a post-goto listener could attach and the signal would be
    // missed. Test stubs of Page don't all expose the event emitter, so
    // guard the wiring the same way `#markPageAsInPrerender` guards its
    // optional observability hook, falling back to the plain readiness wait.
    let canWatchRequests =
      typeof page.on === 'function' && typeof page.off === 'function';
    let abortOnCertVerifierChange: ((error: Error) => void) | undefined;
    let certVerifierChanged: Promise<never> | undefined;
    let onRequestFailed: ((request: HTTPRequest) => void) | undefined;
    if (canWatchRequests) {
      certVerifierChanged = new Promise<never>((_, reject) => {
        abortOnCertVerifierChange = reject;
      });
      // If the marker wins the race, this promise stays pending and is
      // discarded; mark it handled so it never surfaces as an unhandled
      // rejection should the context be torn down afterward.
      certVerifierChanged.catch(() => {});
      onRequestFailed = (request: HTTPRequest) => {
        let errorText = request.failure()?.errorText ?? '';
        if (!CERT_VERIFIER_CHANGED.test(errorText)) {
          return;
        }
        let resourceType = request.resourceType();
        if (
          resourceType !== 'document' &&
          resourceType !== 'script' &&
          resourceType !== 'stylesheet'
        ) {
          return;
        }
        if (!abortOnCertVerifierChange) {
          return;
        }
        let message =
          `Standby target ${standbyURL} hit a transient Chrome cert-verifier ` +
          `reconfiguration (${errorText} loading ${request.url()}); ` +
          `retrying on a fresh context`;
        log.debug('Standby page %s aborting early: %s', pageId, message);
        abortOnCertVerifierChange(new StandbyTargetNotReadyError(message));
        abortOnCertVerifierChange = undefined;
      };
      page.on('requestfailed', onRequestFailed);
    }

    try {
      try {
        let response = await page.goto(standbyURL, {
          waitUntil: 'domcontentloaded',
          timeout: this.#standbyTimeoutMs,
        });
        let status = response?.status();
        if (status === 502 || status === 503) {
          throw new StandbyTargetNotReadyError(
            `Standby target ${standbyURL} returned HTTP ${status}`,
          );
        }
      } catch (error) {
        if (
          error instanceof Error &&
          /ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED/.test(
            error.message,
          )
        ) {
          throw new StandbyTargetNotReadyError(
            `Standby target ${standbyURL} is not reachable yet: ${error.message}`,
          );
        }
        throw error;
      }

      // The navigation above resolves on `domcontentloaded` — the HTML shell,
      // not the booted Ember app — so the readiness marker is awaited next. A
      // cert-verifier failure seen during navigation has already rejected
      // `certVerifierChanged`, so the race short-circuits immediately.
      let ready = page.waitForFunction(() => {
        let marker = document.querySelector('#standby-ready');
        return !!marker;
      });
      // The loser of the race keeps running until the context is closed;
      // attach a handler so its eventual rejection is not reported as
      // unhandled.
      ready.catch(() => {});
      await this.#withStandbyTimeout(
        () =>
          certVerifierChanged
            ? Promise.race([ready, certVerifierChanged])
            : ready,
        pageId,
      );
    } finally {
      if (onRequestFailed) {
        page.off('requestfailed', onRequestFailed);
      }
    }
  }

  async #withStandbyTimeout<T>(
    fn: () => Promise<T>,
    pageId: string,
  ): Promise<T> {
    // Clear the timer once `fn` settles (resolve OR reject) so a fast
    // outcome — including the cert-verifier early-abort — doesn't leave a
    // standbyTimeoutMs-long timer pending, which would otherwise keep the
    // event loop alive well past the work it was guarding.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      let result: T | { timeout: true } = await Promise.race([
        fn(),
        new Promise<{ timeout: true }>((resolve) => {
          timer = setTimeout(
            () => resolve({ timeout: true }),
            this.#standbyTimeoutMs,
          );
        }),
      ]);
      if (result && typeof result === 'object' && 'timeout' in result) {
        let message = `Standby page ${pageId} timed out after ${this.#standbyTimeoutMs}ms`;
        log.error(message);
        throw new Error(message);
      }
      return result;
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  #touchLRU(affinityKey: string) {
    if (this.#lru.has(affinityKey)) this.#lru.delete(affinityKey);
    this.#lru.add(affinityKey);
  }

  // File-queue admission control: per-affinity semaphore with capacity
  // `#fileAdmissionCap` (default = `max(1, affinityTabMax − 1)`,
  // lowerable via `PRERENDER_AFFINITY_FILE_CONCURRENCY` but always
  // clamped at that ceiling). Guarantees at least one tab slot is
  // always available to module / command calls on a given affinity,
  // which is what breaks the self-referential prerender deadlock where
  // a file render's search is waiting on a module extraction that's
  // queued behind it. Lazy-initialized per affinity.
  async #acquireFileAdmission(
    affinityKey: string,
    signal?: AbortSignal,
    priority: number = 0,
  ): Promise<() => void> {
    if (this.#disableFileAdmission) {
      // Test opt-out — existing tab-routing unit tests predate the
      // admission feature and assert concurrency that an enabled
      // admission cap would block. Production PagePools never set
      // this flag.
      return () => {};
    }
    let admissionKey = realmAffinityKeyOf(affinityKey);
    let semaphore = this.#fileAdmission.get(admissionKey);
    if (!semaphore) {
      semaphore = new AsyncSemaphore(this.#fileAdmissionCapOf(admissionKey));
      this.#fileAdmission.set(admissionKey, semaphore);
    }
    let rawRelease = await semaphore.acquire(signal, priority);
    // Wrap the raw release so every release path (success or any of
    // `getPage`'s mid-setup error bailouts) also attempts idle cleanup
    // of the semaphore map entry. Without this, an erroring file call
    // would leave a permanently-idle semaphore in `#fileAdmission`
    // until the next successful file call on the same affinity swept
    // it away — bounded but not zero leak.
    return () => {
      rawRelease();
      this.#maybeDropIdleFileAdmission(admissionKey);
    };
  }

  #fileAdmissionCapOf(admissionKey: string): number {
    return (
      this.#reducedFileAdmission.get(admissionKey)?.cap ??
      this.#fileAdmissionCap
    );
  }

  #fileAdmissionGenerationOf(admissionKey: string): number {
    return this.#reducedFileAdmission.get(admissionKey)?.generation ?? 0;
  }

  // How a visit of the affinity's realm ended. A visit that timed out halves
  // the realm's file-admission cap, down to one. Visits already admitted keep
  // their tabs; the realm's waiting visits are admitted under the new cap.
  // After `ADMISSION_RECOVERY_VISITS` visits in a row finish in time, the cap
  // goes up by one, until it is back at `#fileAdmissionCap`. A visit that
  // ended another way (cancelled, failed before it rendered, or wedged by the
  // card it rendered) says nothing about the realm's load, and callers don't
  // report it.
  //
  // Only a visit admitted under the realm's current cap moves it:
  // `admissionGeneration` is the `fileAdmissionGeneration` of the visit's
  // lease, and each change of cap starts a new generation. When the realm
  // server is slow, a realm's visits in flight usually time out together, and
  // the first of them halves the cap once for all of them. A visit admitted
  // before the cap went down did not run under the lower cap, so its finishing
  // in time doesn't count toward raising it.
  recordVisitOutcome(
    affinityKey: string,
    outcome: 'in-time' | 'timed-out',
    admissionGeneration: number,
  ) {
    if (this.#disableFileAdmission) {
      return;
    }
    let admissionKey = realmAffinityKeyOf(affinityKey);
    if (admissionGeneration !== this.#fileAdmissionGenerationOf(admissionKey)) {
      return;
    }
    let reduced = this.#reducedFileAdmission.get(admissionKey);
    let cap = reduced?.cap ?? this.#fileAdmissionCap;
    let nextCap: number;
    if (outcome === 'timed-out') {
      nextCap = Math.max(1, Math.floor(cap / 2));
      this.#reducedFileAdmission.set(admissionKey, {
        cap: nextCap,
        generation: ++this.#lastFileAdmissionGeneration,
        visitsInTime: 0,
      });
    } else {
      if (!reduced) {
        return;
      }
      let visitsInTime = reduced.visitsInTime + 1;
      if (visitsInTime < ADMISSION_RECOVERY_VISITS) {
        reduced.visitsInTime = visitsInTime;
        return;
      }
      nextCap = Math.min(cap + 1, this.#fileAdmissionCap);
      if (nextCap >= this.#fileAdmissionCap) {
        this.#reducedFileAdmission.delete(admissionKey);
      } else {
        this.#reducedFileAdmission.set(admissionKey, {
          cap: nextCap,
          generation: ++this.#lastFileAdmissionGeneration,
          visitsInTime: 0,
        });
      }
    }
    if (nextCap === cap) {
      return;
    }
    this.#fileAdmission.get(admissionKey)?.setCapacity(nextCap);
    let message = `file-queue admission for ${admissionKey}: cap ${cap} -> ${nextCap} (full cap=${this.#fileAdmissionCap}) after ${
      outcome === 'timed-out'
        ? 'a visit timed out'
        : `${ADMISSION_RECOVERY_VISITS} visits in time`
    }`;
    if (outcome === 'timed-out') {
      log.warn(message);
    } else {
      log.info(message);
    }
  }

  // Called after each file release. Drops the semaphore entry for
  // `affinityKey` only when no callers hold permits and no waiters
  // are queued — safe because a subsequent file call on the same
  // affinity lazy-creates a new semaphore with the same capacity.
  // Keeps `#fileAdmission` bounded by the number of affinities
  // currently serving a file call, not by total affinities ever seen.
  #maybeDropIdleFileAdmission(affinityKey: string): void {
    let semaphore = this.#fileAdmission.get(affinityKey);
    if (!semaphore) return;
    if (semaphore.inUseCount === 0 && semaphore.pendingCount === 0) {
      this.#fileAdmission.delete(affinityKey);
    }
  }

  #poolEntryCount(): number {
    let count = 0;
    for (let entries of this.#affinityPages.values()) {
      count += entries.size;
    }
    return count;
  }

  // Tabs that can still be handed to a caller — `#poolEntryCount` less the
  // ones whose close is in flight. This is the count `#maxPages` caps;
  // closing tabs stay in the context budget until Chrome lets them go.
  #liveEntryCount(): number {
    let count = 0;
    for (let entries of this.#affinityPages.values()) {
      for (let entry of entries) {
        if (!entry.closing) count++;
      }
    }
    return count;
  }

  // Live pool capacity. Equal to the static `maxPages` when the pool
  // is configured at a legacy fixed size; mutates between `#minPages`
  // and `#maxBurstPages` under the dynamic-pool config. Exposed for
  // diagnostics and tests; production routing reads it indirectly via
  // the render semaphore's `capacity`.
  get currentMaxPages(): number {
    return this.#maxPages;
  }

  get minPages(): number {
    return this.#minPages;
  }

  get maxBurstPages(): number {
    return this.#maxBurstPages;
  }

  get highPriorityMaxPages(): number {
    return this.#highPriorityMaxPages;
  }

  get highPriorityThreshold(): number {
    return this.#highPriorityThreshold;
  }

  // Inspect the render-semaphore state and trigger expansion when the
  // arriving caller would otherwise queue on a saturated cap. Hot-path
  // hook off `getPage` — kept defensively narrow (only acts when the
  // semaphore is a concrete `AsyncSemaphore` with the expected fields)
  // so test stubs don't get unexpected expansion behaviour. The
  // arriving caller's `priority` is threaded through so the high-
  // priority tier can be unlocked when the caller qualifies.
  #maybeExpandUnderSaturation(priority: number = 0): void {
    if (this.#highPriorityMaxPages <= this.#minPages) return;
    let renderSem = this.#renderSemaphore;
    if (
      !renderSem ||
      !('inUseCount' in renderSem) ||
      typeof (renderSem as AsyncSemaphore).inUseCount !== 'number' ||
      typeof (renderSem as AsyncSemaphore).capacity !== 'number'
    ) {
      return;
    }
    let sem = renderSem as AsyncSemaphore;
    if (sem.inUseCount >= sem.capacity) {
      this.#tryExpand(priority);
    }
  }

  // Best-effort synchronous expansion of the live pool capacity. Bumps
  // `#maxPages` by one, forwards the resize to the render semaphore,
  // and resets the contraction loop's idle observation. Returns true
  // if `#maxPages` grew. Caller is expected to follow up with whatever
  // spawn / refill path it was about to take — expansion just lifts
  // the ceiling, it doesn't itself create a tab.
  //
  // Two-tier ceiling:
  //   - up to `#maxBurstPages`: any priority can drive expansion
  //     (default tier, available to background and user work alike)
  //   - past `#maxBurstPages` and up to `#highPriorityMaxPages`: only
  //     callers with `priority >= #highPriorityThreshold` can drive
  //     the expansion. The structural guarantee: a low-priority
  //     workload cannot consume the entire memory envelope on its own
  //     — there's always reserved expansion budget that requires a
  //     qualifying priority to claim.
  //
  // The defaults (`#highPriorityMaxPages === #maxBurstPages` and
  // `#highPriorityThreshold === +Infinity`) collapse this into the
  // single-tier behaviour from the previous PR.
  //
  // Requires a resize-capable render semaphore. Without `setCapacity`,
  // `#maxPages` would drift away from the actual global concurrency
  // gate (the semaphore's fixed capacity), and the saturation
  // heuristic would misreport state. Test stubs that supply only
  // `acquire` keep working by skipping expansion — same as legacy
  // fixed-pool mode for them.
  #tryExpand(priority: number = 0): boolean {
    let cap =
      priority >= this.#highPriorityThreshold
        ? this.#highPriorityMaxPages
        : this.#maxBurstPages;
    if (this.#maxPages >= cap) return false;
    if (!this.#renderSemaphore?.setCapacity) return false;
    let prev = this.#maxPages;
    this.#maxPages = prev + 1;
    this.#renderSemaphore.setCapacity(this.#maxPages);
    this.#idleObservedAt = undefined;
    let tier = this.#maxPages > this.#maxBurstPages ? 'high-priority' : 'burst';
    log.info(
      `pool expansion: maxPages=${prev}→${this.#maxPages} tier=${tier} (burst=${this.#maxBurstPages}, hp=${this.#highPriorityMaxPages}, priority=${priority})`,
    );
    return true;
  }

  // Periodic check that drives contraction. Runs on a `setInterval`
  // started in the constructor only when the pool is configured to
  // grow (`#maxBurstPages > #minPages`). All gates have to pass on a
  // single tick before any tab is dropped:
  //
  //   - the live cap must be above `#minPages` (room to shrink),
  //   - no waiters anywhere on the pool (per-tab queues, file-
  //     admission semaphores, render semaphore) — checked via
  //     `#observeIdleness`,
  //   - the idle state must have held continuously for at least
  //     `#idleContractionMs` (hysteresis),
  //   - at least two idle pool entries OR an idle standby exist
  //     (don't contract through saturation; the warmth-preserving
  //     drop rule below will pick one).
  //
  // Bounded rate: at most one tab is dropped per tick. When a drop
  // happens the loop continues running and will fire again after the
  // next cooldown window if conditions still hold, walking the pool
  // back to `#minPages` over multiple ticks instead of all at once.
  async #contractionTick(): Promise<void> {
    if (this.#contractionInFlight) return;
    this.#contractionInFlight = true;
    try {
      if (this.#maxPages <= this.#minPages) return;
      let idle = this.#observeIdleness();
      if (!idle) {
        this.#idleObservedAt = undefined;
        return;
      }
      let now = Date.now();
      if (this.#idleObservedAt === undefined) {
        this.#idleObservedAt = now;
        return;
      }
      if (now - this.#idleObservedAt < this.#idleContractionMs) return;
      // All gates passed: shrink. Reset the observation so the next
      // contraction respects the cooldown window from this point.
      this.#idleObservedAt = now;
      await this.#contractByOne();
    } catch (e) {
      log.warn('contraction tick failed:', e);
    } finally {
      this.#contractionInFlight = false;
    }
  }

  // Returns true when the pool has no work in flight and no waiters
  // queued — the precondition for considering contraction. Folds in
  // every queueing layer: per-tab queues, per-affinity file-admission
  // semaphores, and (when wired) the global render semaphore in both
  // its in-flight and queued-waiter dimensions. Standbys are not pool
  // entries and do not block idleness — they're the resource we may
  // be about to drop.
  #observeIdleness(): boolean {
    for (let entries of this.#affinityPages.values()) {
      for (let entry of entries) {
        if (entry.closing) continue;
        if (entry.queue.pendingCount !== 0) return false;
      }
    }
    for (let sem of this.#fileAdmission.values()) {
      if (sem.pendingCount > 0) return false;
      if (sem.inUseCount > 0) return false;
    }
    let renderSem = this.#renderSemaphore;
    if (renderSem) {
      let asAsync = renderSem as Partial<AsyncSemaphore>;
      if (typeof asAsync.inUseCount === 'number' && asAsync.inUseCount > 0) {
        return false;
      }
      if (
        typeof asAsync.pendingCount === 'number' &&
        asAsync.pendingCount > 0
      ) {
        return false;
      }
    }
    return true;
  }

  // Drop one slot. Warmth-preserving rule: prefer a standby (no
  // affinity warmth to lose) over an active pool entry. When dropping
  // an active entry, pick the affinity whose tabs have the oldest LRU
  // touch among currently-idle entries — that affinity has been
  // quietest, so dropping it sacrifices the least warm-routing
  // value. The dropped entry's BrowserContext is preserved as an
  // orphan in `#sharedContexts` (existing `disposeAffinity` /
  // `#closeEntry` behaviour), so an immediate re-burst can re-warm
  // via `#tryClaimOrphanContext` without re-fetching.
  async #contractByOne(): Promise<void> {
    // Pick a victim BEFORE shrinking the cap. If no eligible target
    // exists (no standby, no fully-idle affinity), abort the tick —
    // shrinking `#maxPages` without disposing anything would leave
    // the live cap inconsistent with the actual tab count and
    // artificially throttle concurrency.
    let standbyVictim: StandbyEntry | undefined;
    let oldestAffinity: string | undefined;
    // When the live tabs outnumber the lowered cap, only disposing an
    // affinity keeps the pool within it; dropping a standby would leave the
    // pool a tab over.
    let liveOverLoweredCap = this.#liveEntryCount() > this.#maxPages - 1;
    if (this.#standbys.size > 0 && !liveOverLoweredCap) {
      standbyVictim = this.#selectLRUTab([...this.#standbys]);
    } else {
      let oldestStamp = Infinity;
      for (let [affinityKey, entries] of this.#affinityPages.entries()) {
        if (!this.#isAffinityIdle(entries)) continue;
        let lastUsedAt = Math.max(
          ...[...entries].map((entry) => entry.lastUsedAt),
        );
        if (lastUsedAt < oldestStamp) {
          oldestStamp = lastUsedAt;
          oldestAffinity = affinityKey;
        }
      }
    }
    let actualTabs = this.#poolEntryCount() + this.#standbys.size;
    // Three cases allow shrinking the cap by one:
    //   1. A standby exists and the live tabs already fit the lowered
    //      cap → drop it.
    //   2. A fully-idle affinity exists → dispose it. When the live tabs
    //      don't fit the lowered cap this is the only case that applies,
    //      so the pool never rests above its cap after a contraction.
    //   3. No standbys and no eligible affinity, but the cap is
    //      over-provisioned vs the actual resource count
    //      (`#maxPages - 1 >= actualTabs`) → shrink alone. This case
    //      handles a fully-quiet pool where contraction can drop
    //      headroom without dropping any resource.
    // Any other state — there are tabs / standbys but none eligible
    // (closing, transitioning, pending) — leaves `#maxPages` alone;
    // the next tick retries once an idle window opens.
    let canShrinkCapAlone =
      !standbyVictim && !oldestAffinity && this.#maxPages - 1 >= actualTabs;
    if (!standbyVictim && !oldestAffinity && !canShrinkCapAlone) {
      return;
    }

    // Now shrink the cap and forward the resize to the render
    // semaphore. Doing the dispose first then the shrink would race
    // any expand call that observes the still-current cap; doing the
    // shrink first (after the victim is picked) keeps the visible
    // state consistent.
    let prev = this.#maxPages;
    this.#maxPages = prev - 1;
    if (this.#renderSemaphore?.setCapacity) {
      this.#renderSemaphore.setCapacity(this.#maxPages);
    }
    log.info(
      `pool contraction: maxPages=${prev}→${this.#maxPages} (min=${this.#minPages})`,
    );
    // Standby drop preferred first — it has no affinity warmth. Use
    // the canonical `#closeEntry` teardown path so per-page
    // diagnostic state (`#consoleErrorsByPageId`,
    // `#exceptionKeysByPageId`, `#affinityKeyByPageId`) is cleaned
    // up; otherwise repeated expand/contract cycles would leak stale
    // entries for dead standby pages.
    if (standbyVictim) {
      this.#standbys.delete(standbyVictim);
      try {
        await this.#closeEntry(standbyVictim);
      } catch (e) {
        log.debug('error closing standby during contraction:', e);
      }
      return;
    }
    // Otherwise dispose the whole affinity whose tabs are oldest in
    // LRU touch. The affinity's BrowserContext is kept in
    // `#sharedContexts` as an orphan for re-warming on the next
    // burst.
    if (oldestAffinity) {
      await this.disposeAffinity(oldestAffinity);
    }
    // A pool that was already over its cap can still be over the lowered
    // one after a single disposal.
    this.#trimToCap();
  }

  // Is this entry still a valid target to hand a caller? A tab is
  // doomed the moment a dispose path marks it `closing` (the
  // `awaitIdle: false` eviction lane) or detaches it from
  // `#affinityPages` (the `awaitIdle: true` cancel lane deletes the
  // affinity's set synchronously before it awaits the per-entry close).
  // A parked `TabQueue` waiter that receives the lease across that
  // boundary would otherwise render on a page about to be closed under
  // it. Membership keys off the entry's own current `affinityKey`, which
  // covers both selection shapes: commandeer / adoption paths re-tag the
  // entry to the requesting affinity in place (`#assignStandbyToAffinity`
  // / `#reassignAffinityTab`), while a cross-affinity steal returns the
  // entry still tagged with its donor affinity and defers the reassign to
  // `getPage`. Either way the entry is looked up under whatever affinity
  // currently owns it.
  #isEntryLive(entry: PoolEntry): boolean {
    if (entry.closing) return false;
    let affinityKey = entry.affinityKey;
    if (!affinityKey) return false;
    return this.#affinityPages.get(affinityKey)?.has(entry) ?? false;
  }

  // Liveness gate on tab reuse.
  //
  // Bookkeeping says nothing about whether a warm tab can run script at
  // all. A render that never settles leaves its tab holding the
  // renderer's JS thread — a runaway synchronous loop, an in-page timer
  // storm, an abandoned transition — and the tab stays in the pool because
  // eviction keys off the *outcome* of the visit that ran on it. That
  // covers a visit whose error reached `#maybeEvict`, but not a visit that
  // reported success and left the thread busy behind it. So the next visit
  // routed here stalls from its very first CDP call and only the render
  // timeout ends it, minutes of capacity later.
  //
  // The probe reads the state directly instead of inferring it from
  // history: a tab whose thread is free answers in about a millisecond, no
  // matter what its last render did. That's what keeps this from churning
  // warm tabs — a card that renders an error settles normally and answers
  // the probe, so deterministically-broken content does not cost the pool
  // its warm caches. Only a thread that cannot run our script at all
  // fails, which is the wedge the eviction rule already exists for.
  //
  // The probe races the caller's signal as well as its budget. A caller
  // that has gone away must not keep the tab lease and the affinity's
  // file-admission permit parked here for the rest of the budget — the
  // cancel path exists to hand the affinity's capacity back promptly. An
  // aborted probe draws no conclusion about the tab.
  //
  // Returns `undefined` when the gate is switched off, so callers can tell
  // "not probed" from "probed and responsive".
  async #probeReusedTab(
    entry: PoolEntry,
    affinityKey: string,
    signal?: AbortSignal,
  ): Promise<ResponsivenessProbe | undefined> {
    // A tab whose renderer has exited answers nothing: its probe would spend
    // the whole budget, and with the probe off the visit's setup calls would
    // wait out the protocol timeout. Its crash is already known, so it fails
    // here without asking Chrome, whether or not the probe is on.
    if (isRendererCrashed(entry.page)) {
      log.warn(
        `warm tab for ${affinityKey}: pageId=${entry.pageId} lost its renderer process; retiring it`,
      );
      return {
        responsive: false,
        elapsedMs: 0,
        error: 'renderer process exited',
      };
    }
    if (this.#tabHealthProbeMs <= 0) {
      return undefined;
    }
    let probe = await probePageResponsive(
      entry.page,
      this.#tabHealthProbeMs,
      signal,
    );
    if (!probe.responsive && !probe.aborted) {
      log.warn(
        `unresponsive warm tab for ${affinityKey}: pageId=${entry.pageId} ` +
          `did not answer a trivial evaluate within ${this.#tabHealthProbeMs}ms` +
          (probe.error ? `; evaluate failed: ${probe.error}` : ''),
      );
    }
    return probe;
  }

  // Per-affinity count of warm tabs retired by the reuse gate, accumulated
  // since the pool last started — `closeAll` clears it, so a browser
  // restart resets these counts along with the tabs they describe. A rising
  // count on one affinity is a
  // pointer at that realm's content rather than at the pool's sizing: its
  // renders are either leaving the tab's JS thread busy past the end of a
  // visit, or killing the renderer outright. The probe can't tell those
  // apart — the per-failure `log.warn` carries the discriminator.
  //
  // Floor, not a total: a failure on the last re-selection attempt hands
  // the tab back instead of retiring it, and isn't counted.
  getUnresponsiveTabSwaps(): Record<string, number> {
    return Object.fromEntries(this.#unresponsiveTabSwaps);
  }

  // Can the pool hand this affinity a different tab if the one it has is
  // retired?
  //
  // Retiring the last tab an affinity can get is a bad trade. Selection
  // would find nothing to return and throw `No standby page available for
  // prerender`, and the Prerenderer turns a non-cancel throw from a visit
  // into a full browser restart — every affinity on the server loses its
  // warm tab and BrowserContext because one realm's tab was wedged. Riding
  // the wedged tab to the render timeout costs one visit instead.
  //
  // Three ways a replacement can appear, cheapest first: another live tab
  // already bound to the affinity; a dormant standby waiting to be
  // commandeered; or expansion budget, which lets the refill create one.
  // Read synchronously, so a concurrent caller can still take the standby
  // out from under this decision — in that case selection throws as it
  // would have anyway. The point is to stop retiring when the pool
  // demonstrably has nothing, not to reserve the replacement.
  //
  // The expansion ceiling is the one THIS caller can reach: the
  // high-priority tier is only open to callers at or above the threshold,
  // so reading the tier ceiling for a background caller would claim
  // headroom it can't actually use.
  #canReplaceRetiredTab(affinityKey: string, priority: number): boolean {
    let entries = this.#affinityPages.get(affinityKey);
    // The condemned tab is itself live and counted here, so it takes a
    // second live entry for the affinity to have a tab of its own to fall
    // back on.
    let liveCount = entries
      ? [...entries].filter((entry) => !entry.closing).length
      : 0;
    if (liveCount > 1) return true;
    if (this.#standbys.size > 0) return true;
    let ceiling =
      priority >= this.#highPriorityThreshold
        ? this.#highPriorityMaxPages
        : this.#maxBurstPages;
    return this.#maxPages < ceiling;
  }

  // Retire a tab its render could not reset (see `tab-reset.ts`), or whose
  // render threw before it could be: the page may still be on the rendered
  // card, so whatever that card runs would carry on into the next render
  // routed there. The caller holds the lease, so the close lands once it
  // releases, as it does for the reuse probe's retirements, and as there a
  // tab that is its affinity's only live one takes the affinity down with it
  // (`#retireWedgedTab`): the affinity's bookkeeping goes and the manager is
  // told, while its BrowserContext stays as an orphan for the replacement
  // tab to claim, warm HTTP cache and all. `reason` picks
  // the count the retirement is recorded in. Returns whether a live entry
  // was found.
  async retireUnresettableTab(
    affinityKey: string,
    pageId: string,
    reason: 'reset-failed' | 'render-threw',
  ): Promise<boolean> {
    let entry = [...(this.#affinityPages.get(affinityKey) ?? [])].find(
      (e) => e.pageId === pageId && !e.closing,
    );
    if (!entry) {
      return false;
    }
    let counts =
      reason === 'reset-failed'
        ? this.#unresettableTabRetirements
        : this.#tabsRetiredAfterThrow;
    counts.set(affinityKey, (counts.get(affinityKey) ?? 0) + 1);
    await this.#retireWedgedTab(entry, affinityKey);
    return true;
  }

  // Per-affinity count of tabs retired because their post-render reset did
  // not land, since the pool last started (`closeAll` clears it), for the
  // fleet-health log line. A rising count points at that realm's content
  // keeping its tab's main thread busy after its render.
  getUnresettableTabRetirements(): Record<string, number> {
    return Object.fromEntries(this.#unresettableTabRetirements);
  }

  // Per-affinity count of tabs retired because the capture or command they
  // served threw, on the same terms as the count above.
  getTabsRetiredAfterThrow(): Record<string, number> {
    return Object.fromEntries(this.#tabsRetiredAfterThrow);
  }

  // Retire a tab that failed its reuse probe.
  //
  // Scope is the one tab the probe actually condemned. A wedge is a
  // property of the renderer process behind the page, and every pool entry
  // gets its own: `#tryClaimOrphanContext` only hands out a shared
  // BrowserContext whose `pageCount` is 0, and every other way an entry is
  // created (`#assignStandbyToAffinity`, `#reassignAffinityTab`) brings a
  // context of its own. So an affinity's other tabs are not implicated by
  // this one's failure, and each is gated by its own probe on its next
  // reuse.
  //
  // When the condemned tab is the affinity's only live one, retirement is
  // an affinity teardown, so it routes through `disposeAffinity` to pick up
  // the affinity-level bookkeeping: `#onAffinityDisposed` (batch ownership,
  // icon memo), the manager notification, and orphan retention of the
  // BrowserContext so the replacement tab inherits the realm's warm HTTP
  // cache. `retainConsoleErrors` is left off: nothing is going to read this
  // page's console bucket again — the visit that poisoned the tab has
  // already returned, and each visit resets the bucket at its start rather
  // than reading a previous visit's — so keeping it would only leak a
  // per-pageId map entry for a page that is going away.
  //
  // The caller holds the tab's lease either way, so `#closeEntry` parks on
  // the queue and the close lands once the caller releases.
  async #retireWedgedTab(entry: PoolEntry, affinityKey: string): Promise<void> {
    let entries = this.#affinityPages.get(affinityKey);
    let otherLive = entries
      ? [...entries].filter((e) => e !== entry && !e.closing)
      : [];
    if (otherLive.length === 0) {
      try {
        await this.disposeAffinity(affinityKey, {
          awaitIdle: false,
          retainSharedContext: true,
        });
      } catch (e) {
        log.warn(`Error disposing unresponsive affinity ${affinityKey}:`, e);
      }
      return;
    }
    entry.closing = true;
    // Keep the entry in `#affinityPages` until Chrome has actually let go:
    // `closing` filters it from routing, while still counting toward
    // `#poolEntryCount` so the standby refill can't oversubscribe the pool
    // against a page that is still resident. `#detachAffinityEntry` does
    // the rest of the unhooking — LRU key, affinity set, shared-context
    // accounting — so a retired tab can't strand an affinity key in the
    // LRU, which would pin `#evictLRUAffinity` on a dead entry forever.
    void this.#closeEntry(entry)
      .catch((e) => {
        log.warn(`Error closing unresponsive tab ${entry.pageId}:`, e);
      })
      .finally(() => {
        this.#detachAffinityEntry(entry);
        this.#kickStandbyRefill('unresponsive tab closed');
      });
    this.#kickStandbyRefill('unresponsive tab retirement');
  }

  // `#selectEntryForAffinityOnce` filters `entry.closing` at selection
  // time, but a caller that parks on a tab's `TabQueue` and receives the
  // lease later has no such guard: when a render ends on a pooled tab,
  // its `release()` hands the lease to the next same-affinity waiter
  // BEFORE the caller's error propagates to teardown, so a `rendering`-
  // state cancel or a render-error eviction can dispose the tab in the
  // window right after the handoff. The parked waiter would then start
  // its visit on a page being closed under it — its first CDP call
  // rejects with a raw protocol error (not a `PrerenderCancelledError`),
  // which routes the visit through `#restartBrowser`, a full-pool
  // restart paid by a bystander.
  //
  // Revalidate the entry after each selection resolves. If it was doomed
  // in that window, release the dead lease (which also lets the dispose
  // path's own `#closeEntry` acquire proceed) and re-select — the next
  // pass filters the now-`closing` entry out and lands on a fresh tab
  // (orphan-context spawn, standby commandeer, or cross-affinity steal).
  // Bounded so a sustained dispose storm degrades to the prior behavior
  // rather than spinning here.
  //
  // The same loop carries the second hand-off gate: a tab that has already
  // served a render is probed for main-thread liveness before it is handed
  // back out (see `#probeReusedTab`). Both gates share the retry budget,
  // since both mean "the lease we just won is worthless, pick another tab".
  async #selectEntryForAffinity(
    affinityKey: string,
    queue: PrerenderQueue,
    signal?: AbortSignal,
    priority: number = 0,
  ): Promise<{
    entry: PoolEntry;
    reused: boolean;
    releaseTab: () => void;
    tabStartupMs: number;
    // Wall time this call spent probing warm tabs for liveness, summed
    // across every re-selection attempt. Reported separately so it can be
    // taken back out of `tabQueueMs`, which is derived by subtraction.
    tabProbeMs: number;
  }> {
    const MAX_RESELECT_ATTEMPTS = 3;
    let carriedStartupMs = 0;
    let carriedProbeMs = 0;
    for (let attempt = 0; attempt < MAX_RESELECT_ATTEMPTS; attempt++) {
      let result = await this.#selectEntryForAffinityOnce(
        affinityKey,
        queue,
        signal,
        priority,
      );
      let lastAttempt = attempt === MAX_RESELECT_ATTEMPTS - 1;
      let reselectReason: string | undefined;
      // Set when a re-selection would be pointless or harmful, so the loop
      // hands the caller what it already holds instead of trying again.
      let handBack = false;
      if (!this.#isEntryLive(result.entry)) {
        reselectReason =
          `acquired lease on a doomed entry ` +
          `(pageId=${result.entry.pageId}) disposed after handoff`;
      } else {
        // Probe any selection that already served a render, because a wedge
        // belongs to the page's renderer process rather than to the realm
        // it rendered for. That's `reused: true` — a warm tab of this
        // affinity, whether idle or handed over by a parked-waiter
        // hand-off — plus the cross-affinity steal, which is a warm tab of
        // a *different* affinity and is identified here by still carrying
        // the donor's key (`getPage` re-tags it after selection). Freshly
        // spawned pages and commandeered standbys have no prior render to
        // have been poisoned by, so they skip it.
        let donorKey = result.entry.affinityKey;
        let stolen =
          !result.reused && donorKey !== null && donorKey !== affinityKey;
        if (result.reused || stolen) {
          // The condemned tab is retired under whichever affinity owns it,
          // which for a steal is the donor.
          let owningKey = donorKey ?? affinityKey;
          let probe = await this.#probeReusedTab(
            result.entry,
            owningKey,
            signal,
          );
          if (probe) {
            // Probe time is a distinct wait, not tab-queue contention:
            // `tabQueueMs` is derived by subtracting the startup wait from
            // the wall time in here, so an unreported probe would inflate
            // it and read as warm-tab serialization — the signal operators
            // size the pool from.
            carriedProbeMs += probe.elapsedMs;
          }
          // An aborted probe says nothing about the tab: the caller is
          // going away, and the abort check downstream in `getPage` is what
          // ends this call. Retiring on it would destroy a warm tab over a
          // cancellation.
          if (probe && !probe.responsive && !probe.aborted) {
            reselectReason =
              `warm tab (pageId=${result.entry.pageId}) failed the ` +
              `responsiveness probe after ${probe.elapsedMs}ms` +
              (probe.error ? ` (${probe.error})` : '');
            // Retirement is conditional on the pool being able to produce
            // something else, and is skipped on the final attempt where
            // there is no re-selection left to hand a replacement over.
            // Retiring with nowhere to go is worse than the stall it
            // prevents: selection would then have no tab to return and
            // would throw, and the Prerenderer answers a non-cancel throw
            // from a visit by restarting the whole browser — so one realm's
            // wedged tab would cost every affinity on this server its warm
            // state.
            if (isRendererCrashed(result.entry.page)) {
              // A tab whose renderer has exited is never worth handing back:
              // it fails every call, and only after the protocol timeout. So
              // it is retired whether or not the pool has a replacement, and
              // when this is the last attempt the caller gets a typed error
              // instead of the tab (`RendererCrashedTabError`).
              this.#unresponsiveTabSwaps.set(
                owningKey,
                (this.#unresponsiveTabSwaps.get(owningKey) ?? 0) + 1,
              );
              await this.#retireWedgedTab(result.entry, owningKey);
              if (
                lastAttempt ||
                !this.#canReplaceRetiredTab(owningKey, priority)
              ) {
                result.entry.transitioning = false;
                try {
                  result.releaseTab();
                } catch (_e) {
                  // best-effort — the retirement's own close cleans up.
                }
                throw new RendererCrashedTabError(
                  `the tab selected for ${affinityKey} lost its renderer process and the pool had no other tab to give`,
                );
              }
            } else if (
              !lastAttempt &&
              this.#canReplaceRetiredTab(owningKey, priority)
            ) {
              this.#unresponsiveTabSwaps.set(
                owningKey,
                (this.#unresponsiveTabSwaps.get(owningKey) ?? 0) + 1,
              );
              await this.#retireWedgedTab(result.entry, owningKey);
            } else {
              handBack = true;
            }
          } else if (probe && !this.#isEntryLive(result.entry)) {
            // The probe is the only await between winning the lease and
            // handing the tab over, so the doomed-lease window that
            // `#isEntryLive` guards is open across it: a concurrent dispose
            // (auth change, idle sweep, LRU eviction, a render error on a
            // sibling) can detach this entry while the probe runs.
            reselectReason =
              `entry (pageId=${result.entry.pageId}) was disposed while ` +
              `its liveness probe ran`;
          }
        }
      }
      if (!reselectReason || lastAttempt || handBack) {
        if (reselectReason) {
          // Nothing better to hand over. The visit proceeds on the tab we
          // have and the render-level timeout owns the outcome: one slow
          // failure on one affinity, which is the cheapest outcome still
          // available once every re-selection has been tried or the pool has
          // nothing to swap in.
          log.warn(
            `handing back tab for ${affinityKey} despite: ${reselectReason}` +
              (handBack
                ? ` (no replacement tab available to swap in)`
                : ` (exhausted ${MAX_RESELECT_ATTEMPTS} re-selection attempts)`),
          );
        }
        result.tabStartupMs += carriedStartupMs;
        return { ...result, tabProbeMs: carriedProbeMs };
      }
      carriedStartupMs += result.tabStartupMs;
      // A doomed cross-affinity donor was marked `transitioning` by the
      // steal path; clear it so the donor isn't left half-migrated.
      result.entry.transitioning = false;
      try {
        result.releaseTab();
      } catch (_e) {
        // best-effort — the dispose path's own close will clean up.
      }
      log.debug(
        `re-selecting tab for ${affinityKey}: ${reselectReason}; ` +
          `attempt ${attempt + 1}`,
      );
    }
    // Unreachable: the final iteration always returns above. Present so
    // the compiler sees a definite return.
    throw new Error('No standby page available for prerender');
  }

  async #selectEntryForAffinityOnce(
    affinityKey: string,
    queue: PrerenderQueue,
    signal?: AbortSignal,
    priority: number = 0,
    // This caller's wait for a fresh tab, carried in from a parked
    // selection; see `#selectOnceTabFrees`.
    parkedWait?: FreshTabWait,
  ): Promise<{
    entry: PoolEntry;
    reused: boolean;
    releaseTab: () => void;
    // Time this call spent parked waiting for a fresh tab
    // (`#selectOnceTabFrees`). Non-zero only on the paths that needed
    // a fresh standby because no warm tab / orphan / cross-affinity
    // tab was available. Reported to `getPage` so the caller's
    // `tabStartupMs` only attributes the wait actually paid for.
    tabStartupMs: number;
  }> {
    let tabStartupMs = 0;
    // A caller that needs a fresh tab never awaits the standby refill. The
    // refill is one promise for every caller on the server, it settles only
    // when its whole pass is done, and it can hang on a browser call that
    // never answers. The caller kicks it and parks (`#selectOnceTabFrees`),
    // which wakes on each standby the refill creates, and selects again.
    //
    // Selection stays synchronous up to the first tab acquire or park. An
    // `await` on a path that ends up doing nothing still yields a microtask,
    // and that lets a sibling caller on the simpler same-affinity
    // `least-pending` branch reach `entry.queue.acquire` first, inflate
    // `pendingCount` past the cross-affinity steal's donor filter, and leave
    // this caller throwing `'No standby page available for prerender'`
    // despite a valid stealable candidate. The
    // `queues same-realm request when tab is transitioning` test in
    // `prerendering-test.ts` pins that ordering.
    //
    // A pool close since the caller parked starts its wait over, against the
    // refill of whatever browser comes next.
    let parked =
      parkedWait !== undefined &&
      parkedWait.generation === this.#closeGeneration;
    let wait: FreshTabWait = parked
      ? parkedWait!
      : {
          since: Date.now(),
          generation: this.#closeGeneration,
          failures: this.#refillFailures,
        };
    // "Prefer a fresh standby over taking another affinity's warm tab" is a
    // deadline on the steal: the caller may steal once it has waited this
    // long for a standby. See `DEFAULT_STANDBY_REFILL_WAIT_MS`.
    let stealAt = wait.since + this.#standbyRefillWaitMs;
    // The refill failed to make a standby since this caller started waiting.
    // The caller stops waiting and goes on to steal or throw, rather than
    // kick another refill and park again; the throw is what lets the
    // Prerenderer restart a browser that can't make tabs.
    let refillGaveUp = this.#refillFailures !== wait.failures;
    let entries = this.#affinityPages.get(affinityKey);
    let entryList = entries
      ? [...entries].filter((entry) => !entry.closing)
      : [];
    let idle = entryList.filter((entry) => entry.queue.pendingCount === 0);
    if (idle.length > 0) {
      let entry = this.#selectLRUTab(idle);
      let releaseTab = await entry.queue.acquire(signal, priority);
      return { entry, reused: true, releaseTab, tabStartupMs };
    }
    // Per-affinity spawn gate. Two paths to admission here:
    //
    // 1. Headroom under the per-affinity cap: standard fairness rule
    //    — one realm can't claim more than `#affinityTabMax` tabs at
    //    once. Spawn into the affinity's shared context or commandeer
    //    a dormant standby.
    //
    // 2. The pool can still expand AND the request is `module` or
    //    `command`. This is the dynamic-pool deadlock escape hatch:
    //    `module` / `command` calls bypass file admission, so they
    //    can land on an affinity that's already at `#affinityTabMax`
    //    via in-flight file renders — the wait-shape that produces
    //    the self-referential deadlock if no tab can be conjured.
    //    Allowing the spawn here lets `#tryExpand` lift the global
    //    cap and the standby refill / commandeer path produce a tab
    //    for the queued sub-render. File renders still respect the
    //    per-affinity cap (via the admission semaphore upstream) so
    //    cross-realm fairness for the file workload is preserved.
    //
    // An automation run's affinity is held to one tab, with no escape hatch:
    // see `isRunAffinityKey`. Its runs queue on that tab, and a run never
    // waits on a sub-render of its own, so it can't deadlock there.
    let tabCap = this.#tabCapFor(affinityKey);
    let canExpandPastAffinityCap =
      this.#highPriorityMaxPages > this.#minPages &&
      this.#maxPages < this.#highPriorityMaxPages &&
      queue !== 'file' &&
      !isRunAffinityKey(affinityKey);
    if (entryList.length < tabCap || canExpandPastAffinityCap) {
      // Prefer spawning into the affinity's shared context over
      // adopting a fresh standby — whether that context is orphan
      // (carries the realm's warm HTTP cache from before eviction)
      // or already has active pages (keeps "one BrowserContext per
      // affinity" intact so additional standby contexts don't leak
      // through the close path).
      let shared = this.#tryClaimOrphanContext(affinityKey);
      if (shared) {
        return {
          ...(await this.#spawnPoolEntryInSharedContext(shared, affinityKey)),
          reused: false,
          tabStartupMs,
        };
      }
      let commandeered = this.#commandeerDormantTab(affinityKey, {
        standbyOnly: true,
      });
      if (commandeered) {
        let releaseTab = await commandeered.queue.acquire(signal, priority);
        return { entry: commandeered, reused: false, releaseTab, tabStartupMs };
      }
      // module / command callers must produce the reserved tab the
      // file-admission cap is supposed to keep room for. The cap
      // bounds file workload at `affinityTabMax − 1`, leaving global-
      // pool headroom for a non-file call — but the headroom is only
      // a reservation, not a spawned tab. Without waiting here for a
      // fresh tab, the call falls through to the busy-tab fallback
      // below and queues behind the file render that's awaiting this
      // sub-render: the self-referential prerender deadlock.
      // `#ensureStandbyPool` respects `#maxPages` via
      // `#prepareSlotForStandby`, so the refill kicked here can't
      // oversubscribe the global pool.
      //
      // Under the affinity cap the sub-render parks for a tab whether or
      // not a standby is on its way. A spent budget frees when a release
      // leaves an affinity idle for `#trimToCap`, or a close lands, and
      // either kicks the refill. Once its steal deadline passes it may take
      // an idle tab of another affinity, but only an idle one: a busy tab
      // may be held by the very render this sub-render is blocking.
      //
      // At the affinity cap (every tab held by file renders) it got here
      // through the dynamic-expansion escape hatch, and parks only while a
      // standby is on its way and its deadline hasn't passed. Past that it
      // falls through to the busy-tab fallback below. That residual
      // deadlock requires either operator-side capacity tuning or the
      // high-priority tier escape hatch.
      //
      // Once the refill has failed, the sub-render takes an idle tab of
      // another affinity if there is one and otherwise throws, as a file
      // caller does. The busy-tab fallback below would queue it behind the
      // render it is blocking until that render times out.
      if (queue !== 'file' && refillGaveUp) {
        let stolen = await this.#stealCrossAffinityTab(
          affinityKey,
          0,
          signal,
          priority,
        );
        if (stolen) {
          return { ...stolen, tabStartupMs };
        }
        throw new Error('No standby page available for prerender');
      }
      if (queue !== 'file') {
        // With the budget spent and nothing being created, lift the global
        // cap so the refill has room to make this sub-render's tab. Gated
        // on `#standbyCanCome` so a caller that wakes before its standby
        // lands doesn't expand the pool a second time.
        if (canExpandPastAffinityCap && !this.#standbyCanCome()) {
          this.#tryExpand(priority);
        }
        this.#kickStandbyRefill('selection needs a fresh tab');
        let beforeDeadline = Date.now() < stealAt;
        if (entryList.length < tabCap) {
          // False only when the refill is disabled; the kick above has
          // otherwise just started or joined one.
          if (this.#shouldAwaitFreedTab()) {
            if (!beforeDeadline) {
              let stolen = await this.#stealCrossAffinityTab(
                affinityKey,
                0,
                signal,
                priority,
              );
              if (stolen) {
                return { ...stolen, tabStartupMs };
              }
            }
            return await this.#selectOnceTabFrees(
              affinityKey,
              queue,
              signal,
              priority,
              tabStartupMs,
              wait,
              beforeDeadline ? stealAt : undefined,
            );
          }
        } else if (beforeDeadline && this.#standbyCanCome()) {
          return await this.#selectOnceTabFrees(
            affinityKey,
            queue,
            signal,
            priority,
            tabStartupMs,
            wait,
            stealAt,
          );
        }
      }
    }
    if (entryList.length > 0) {
      let entry = this.#selectLeastPendingTab(entryList);
      let releaseTab = await entry.queue.acquire(signal, priority);
      return { entry, reused: true, releaseTab, tabStartupMs };
    }
    let fallbackShared = this.#tryClaimOrphanContext(affinityKey);
    if (fallbackShared) {
      return {
        ...(await this.#spawnPoolEntryInSharedContext(
          fallbackShared,
          affinityKey,
        )),
        reused: false,
        tabStartupMs,
      };
    }
    let fallback = this.#commandeerDormantTab(affinityKey, {
      standbyOnly: true,
    });
    if (fallback) {
      let releaseTab = await fallback.queue.acquire(signal, priority);
      return { entry: fallback, reused: false, releaseTab, tabStartupMs };
    }
    if (entryList.length === 0) {
      // Brand-new affinity: no warm tabs of its own to fall back on.
      // While a fresh standby is on its way, park for it before
      // considering cross-affinity steals — queueing behind another
      // realm's in-flight render would serialize this caller against
      // unrelated work, and a fresh standby is typically much faster
      // than whatever a busy donor tab is currently rendering.
      //
      // The park ends at the caller's steal deadline. A refill stalled on
      // a hung browser call makes nothing for anyone, and past the deadline
      // the caller goes on to the steal instead of waiting on it while
      // other affinities' tabs sit idle. With no standby on its way at all
      // there is nothing to wait for, and the caller steals at once.
      if (!refillGaveUp) {
        if (!this.#standbyCanCome()) {
          // Tab/affinity exhaustion is itself a saturation signal — one the
          // render-semaphore-fullness heuristic in
          // `#maybeExpandUnderSaturation` (the acquire-time expansion hook)
          // cannot see. A distinct affinity has arrived with no warm tab of
          // its own, no orphan context, and no commandeer-able standby, and
          // the refill can't conjure one because the live cap
          // (`#maxPages`) is the binding limit here — not concurrent render
          // count. The tabs we'd otherwise steal below are idle, not
          // rendering, so the render semaphore reads as un-saturated and the
          // acquire-time hook never fires. Under a workload that contends on
          // many distinct affinities (N affinities, only `#maxPages` tabs)
          // this is the steady state: without expanding here the pool stays
          // pinned at its idle floor no matter how high `#maxBurstPages` is.
          // If the pool can still grow, lift the cap so the refill makes a
          // fresh tab for this affinity rather than stealing a warm tab from
          // another realm. (`#tryExpand` is a no-op at the tier ceiling or
          // under a fixed-size pool, so this degrades cleanly back to the
          // steal.)
          this.#tryExpand(priority);
        }
        this.#kickStandbyRefill('selection needs a fresh tab');
        if (this.#standbyCanCome() && Date.now() < stealAt) {
          return await this.#selectOnceTabFrees(
            affinityKey,
            queue,
            signal,
            priority,
            tabStartupMs,
            wait,
            stealAt,
          );
        }
      }
      // Refill couldn't produce a tab in time (e.g. `createBrowserContext`
      // exhausted retries or hung) or the pool is at its ceiling (or fixed
      // size). Fall back to cross-affinity steal so the caller has
      // *some* path to a tab — better than throwing while there are
      // idle tabs on other affinities.
      let stolen = await this.#stealCrossAffinityTab(
        affinityKey,
        1,
        signal,
        priority,
      );
      if (stolen) {
        return { ...stolen, tabStartupMs };
      }
      // Nothing to steal either: every other tab already has a holder and a
      // waiter. With the budget spent that is a wait, not a failure — a
      // release or a landing close frees a tab for this caller. After a
      // failed refill it is a failure.
      if (!refillGaveUp && this.#shouldAwaitFreedTab()) {
        return await this.#selectOnceTabFrees(
          affinityKey,
          queue,
          signal,
          priority,
          tabStartupMs,
          wait,
        );
      }
    }
    throw new Error('No standby page available for prerender');
  }

  // The most tabs `affinityKey` may hold at once.
  #tabCapFor(affinityKey: string): number {
    return isRunAffinityKey(affinityKey) ? 1 : this.#affinityTabMax;
  }

  // Takes a tab another affinity holds, leaving it tagged with the donor's
  // key; `getPage` re-tags it once the caller holds it. A donor qualifies
  // with at most `maxDonorPending` holders and waiters: 1 lets a caller queue
  // behind one render on the donor tab, 0 takes only an idle tab. Returns
  // `undefined` when no tab qualifies.
  async #stealCrossAffinityTab(
    affinityKey: string,
    maxDonorPending: number,
    signal: AbortSignal | undefined,
    priority: number,
  ): Promise<
    { entry: PoolEntry; reused: boolean; releaseTab: () => void } | undefined
  > {
    // An OAuth app's tab never changes hands either way: see
    // `isOAuthTabAffinityKey`. Such a render waits for a fresh standby, whose
    // BrowserContext is new, or fails as any render with no tab does.
    if (isOAuthTabAffinityKey(affinityKey)) {
      return undefined;
    }
    let crossAffinityEntries: PoolEntry[] = [];
    for (let [assignedAffinity, entries] of this.#affinityPages.entries()) {
      if (assignedAffinity === affinityKey) continue;
      if (isOAuthTabAffinityKey(assignedAffinity)) continue;
      for (let entry of entries) {
        if (entry.closing || entry.transitioning) continue;
        if (entry.queue.pendingCount > maxDonorPending) continue;
        if (this.#contextHostsAnotherTab(entry)) continue;
        crossAffinityEntries.push(entry);
      }
    }
    if (crossAffinityEntries.length === 0) {
      return undefined;
    }
    let entry = this.#selectLeastPendingTab(crossAffinityEntries);
    entry.transitioning = true;
    try {
      let releaseTab = await entry.queue.acquire(signal, priority);
      return { entry, reused: false, releaseTab };
    } catch (error) {
      entry.transitioning = false;
      throw error;
    }
  }

  // A stolen tab takes its BrowserContext, and the localStorage its renders
  // hand their sessions through, to the affinity that steals it. While
  // another tab still lives in that context, the two affinities would share
  // that storage, and one's sessions could replace the other's mid-render.
  #contextHostsAnotherTab(entry: PoolEntry): boolean {
    for (let entries of this.#affinityPages.values()) {
      for (let other of entries) {
        if (
          other !== entry &&
          !other.closed &&
          other.context === entry.context
        ) {
          return true;
        }
      }
    }
    for (let standby of this.#standbys) {
      if (!standby.closed && standby.context === entry.context) {
        return true;
      }
    }
    return false;
  }

  #selectLRUTab<T extends Entry>(entries: T[]): T {
    return entries.reduce((lru, entry) =>
      entry.lastUsedAt < lru.lastUsedAt ? entry : lru,
    );
  }

  #selectLeastPendingTab(entries: PoolEntry[]): PoolEntry {
    return entries.reduce((best, entry) => {
      let pending = entry.queue.pendingCount;
      let bestPending = best.queue.pendingCount;
      if (pending < bestPending) {
        return entry;
      }
      if (pending === bestPending) {
        return entry.lastUsedAt < best.lastUsedAt ? entry : best;
      }
      return best;
    });
  }

  // Synchronously claim an ORPHAN shared context (pageCount was 0,
  // not closing). Incrementing `pageCount` here is atomic w.r.t. the
  // microtask queue, so a concurrent caller sees the orphan as taken
  // and falls through to the standby path.
  //
  // Only orphans are claimed; an already-active shared context is
  // not incremented here because spawning an extra page inside it
  // would require a `/_standby` bootstrap on every additional
  // concurrent visit — measurably slower than adopting a standby's
  // pre-loaded page. The "additional standby has its own
  // BrowserContext" case is handled in `#closeEntry`, which closes
  // the entry's own context when it isn't the one tracked by
  // `#sharedContexts`.
  #tryClaimOrphanContext(affinityKey: string): SharedContext | undefined {
    let shared = this.#sharedContexts.get(affinityKey);
    if (!shared || shared.closing) return undefined;
    if (shared.pageCount !== 0) return undefined;
    shared.pageCount = 1;
    shared.lastUsedAt = Date.now();
    return shared;
  }

  // Spawn a pool entry inside a previously-claimed shared context.
  // Bootstraps the page via `/_standby` so render-runner can invoke
  // `globalThis.boxelTransitionTo` on first use (Copilot review
  // #2/#7 on PR #4465). The queue slot is acquired synchronously
  // before `#addAffinityEntry` so concurrent callers never observe
  // the new entry with `pendingCount === 0`.
  async #spawnPoolEntryInSharedContext(
    shared: SharedContext,
    affinityKey: string,
  ): Promise<{ entry: PoolEntry; releaseTab: () => void }> {
    let page: Page | undefined;
    try {
      page = await shared.context.newPage();
      watchRendererCrash(page);
      await this.#markPageAsInPrerender(page);
      let pageId = uuidv4();
      await this.#attachPageObservability(page, affinityKey, pageId);
      await this.#loadStandbyPage(page, pageId);
      let entry: PoolEntry = {
        type: 'pool',
        affinityKey,
        context: shared.context,
        page,
        pageId,
        lastUsedAt: Date.now(),
        queue: new TabQueue(),
      };
      let releaseTabPromise = entry.queue.acquire();
      this.#addAffinityEntry(affinityKey, entry);
      let releaseTab = await releaseTabPromise;
      return { entry, releaseTab };
    } catch (err) {
      if (page) {
        try {
          await page.close();
        } catch (closeErr) {
          log.debug(
            `Error closing half-initialized shared-context page for ${affinityKey}:`,
            closeErr,
          );
        }
      }
      let rollback = this.#releaseSharedContextForClosedPage(
        affinityKey,
        shared.context,
      );
      if (rollback) {
        await rollback.catch(() => {
          // close error is logged inside the helper
        });
      }
      throw err;
    }
  }

  #commandeerDormantTab(
    affinityKey: string,
    opts?: { standbyOnly?: boolean },
  ): PoolEntry | undefined {
    if (this.#standbys.size > 0) {
      let standby = this.#selectLRUTab([...this.#standbys]);
      this.#standbys.delete(standby);
      return this.#assignStandbyToAffinity(standby, affinityKey);
    }
    // CS-11139: `standbyOnly: true` in the eager step-2 path so a
    // caller doesn't preemptively cross-affinity-steal an idle tab
    // from another realm whose runtime state (cached modules,
    // localStorage, deps tracking) would leak into this caller's
    // prerender. The pre-CS-11139 upfront `await
    // #ensureStandbyPool()` in `getPage` made this implicit — by
    // the time `commandeerDormantTab` ran, a fresh standby was
    // always available. Cross-affinity steal is reserved for the
    // fallbacks in `#selectEntryForAffinityOnce` that run once a
    // caller's wait for a fresh standby is over.
    if (opts?.standbyOnly) {
      return undefined;
    }
    // An OAuth app's tab never changes hands either way: see
    // `isOAuthTabAffinityKey`.
    if (isOAuthTabAffinityKey(affinityKey)) {
      return undefined;
    }

    let idleCandidates: PoolEntry[] = [];
    for (let [assignedAffinity, entries] of this.#affinityPages.entries()) {
      if (assignedAffinity === affinityKey) continue;
      if (isOAuthTabAffinityKey(assignedAffinity)) continue;
      for (let entry of entries) {
        if (entry.closing) continue;
        if (this.#contextHostsAnotherTab(entry)) continue;
        if (entry.queue.pendingCount === 0) {
          idleCandidates.push(entry);
        }
      }
    }
    if (idleCandidates.length === 0) {
      return undefined;
    }
    let chosen = this.#selectLRUTab(idleCandidates);
    return this.#reassignAffinityTab(chosen, affinityKey);
  }

  #assignStandbyToAffinity(
    standby: StandbyEntry,
    affinityKey: string,
  ): PoolEntry {
    let entry: PoolEntry = {
      type: 'pool',
      affinityKey,
      context: standby.context,
      page: standby.page,
      pageId: standby.pageId,
      lastUsedAt: Date.now(),
      queue: standby.queue,
    };
    // Adoption path: the page is keeping its standby pageId, so the
    // CDP runtime-exception session attached at standby creation is
    // still valid and stays connected. The console listener gets
    // re-bound below to pick up the new affinityKey for its own log
    // lines. The CDP capture reads affinityKey via the lookup map
    // (see `#attachPageObservability`), so updating the map here
    // flows the new affinityKey into its log lines too without
    // re-attaching the CDP session.
    this.#affinityKeyByPageId.set(entry.pageId, affinityKey);
    entry.page.removeAllListeners('console');
    this.#attachPageConsole(entry.page, affinityKey, entry.pageId);
    this.#addAffinityEntry(affinityKey, entry);
    // Register the standby's BrowserContext as the affinity's primary
    // shared context — but ONLY when the affinity doesn't already have
    // an active one. A second concurrent caller on the same affinity
    // (typical: `file` render + same-affinity `module` sub-call) used
    // to register its standby's context unconditionally here, which:
    //   1. Fired `Shared-context invariant violated` because the
    //      already-tracked primary differed from the standby's context.
    //   2. Inflated `pageCount` on the existing primary every time,
    //      permanently preventing orphan-claim recovery for the
    //      affinity (CS-11140).
    // The standby's context is still owned by this entry — `#closeEntry`'s
    // `entryOwnsContext` path closes it directly when the entry is torn
    // down — but it's not the affinity's *shared* context for
    // bookkeeping purposes.
    let existing = this.#sharedContexts.get(affinityKey);
    if (!existing || existing.closing) {
      this.#recordSharedContextForFirstPage(standby.context, affinityKey);
    }
    return entry;
  }

  // Register an affinity's first adopted context. Callers are
  // expected to have gone through `#tryClaimOrphanContext` first:
  // that way, if the affinity already owns a non-closing shared
  // context we reuse it (via spawn) instead of ending up here with
  // a second BrowserContext. Hitting the "existing + different
  // context" branch below would be a leak — pool entries now close
  // through the shared bookkeeping and only the first-registered
  // context would get closed.
  #recordSharedContextForFirstPage(
    context: BrowserContext,
    affinityKey: string,
  ): void {
    let existing = this.#sharedContexts.get(affinityKey);
    if (existing && !existing.closing) {
      if (existing.context !== context) {
        log.error(
          `Shared-context invariant violated for ${affinityKey}: ` +
            `existing BrowserContext does not match the one being registered. ` +
            `This would leak the second context once its page closes. ` +
            `Callers must route through #tryClaimOrphanContext first.`,
        );
      }
      existing.pageCount++;
      existing.lastUsedAt = Date.now();
      return;
    }
    this.#sharedContexts.set(affinityKey, {
      context,
      affinityKey,
      pageCount: 1,
      lastUsedAt: Date.now(),
    });
  }

  #reassignAffinityTab(entry: PoolEntry, affinityKey: string): PoolEntry {
    let oldAffinityKey = entry.affinityKey;
    // The manager knows affinities only by realm. A tab moving between two
    // affinities of one realm still serves that realm here, so the realm is
    // not reported evicted on the way.
    this.#detachAffinityEntry(entry, {
      notifyManager:
        !oldAffinityKey ||
        realmAffinityKeyOf(oldAffinityKey) !== realmAffinityKeyOf(affinityKey),
    });
    // CS-10817 step 2/3: the moving page takes its BrowserContext with
    // it — the context is still in use, just under a different
    // affinity. Transfer the shared-context row rather than running
    // `#releaseSharedContextForClosedPage` on the old key (which would
    // close the context when pageCount hit zero and take the moving
    // page down with it).
    //
    // The entry's context is passed in so `#transferSharedContextBookkeeping`
    // can verify it's actually the old affinity's primary. With CS-11140's
    // supplementary-tab guard in `#assignStandbyToAffinity`, an entry on
    // a multi-tab affinity may have a context that's NOT the affinity's
    // primary shared context. Decrementing the primary's `pageCount` in
    // that case would wrongly evict the primary's bookkeeping while
    // some other (sibling) entry is still using it.
    if (oldAffinityKey) {
      this.#transferSharedContextBookkeeping(oldAffinityKey, entry.context);
    }
    entry.affinityKey = affinityKey;
    // Re-tagging path: pageId is unchanged, so the CDP runtime-
    // exception session stays attached to the same page. The console
    // listener gets re-bound below to pick up the new affinityKey;
    // the CDP capture reads affinityKey via the lookup map (see
    // `#attachPageObservability`), so updating the map here flows
    // the new affinityKey into its log lines too without re-attaching
    // the CDP session.
    this.#affinityKeyByPageId.set(entry.pageId, affinityKey);
    entry.page.removeAllListeners('console');
    this.#attachPageConsole(entry.page, affinityKey, entry.pageId);
    this.#addAffinityEntry(affinityKey, entry);
    // Same supplementary-context guard as `#assignStandbyToAffinity`:
    // only register this entry's BrowserContext as the new affinity's
    // primary when no active primary exists. The reassigned entry's
    // context is owned by the entry; `#closeEntry`'s `entryOwnsContext`
    // path handles its teardown without affecting whichever primary
    // shared context the new affinity already has.
    let existing = this.#sharedContexts.get(affinityKey);
    if (!existing || existing.closing) {
      this.#recordSharedContextForFirstPage(entry.context, affinityKey);
    }
    entry.lastUsedAt = Date.now();
    return entry;
  }

  // Drop the old affinity's shared-context row without closing the
  // underlying BrowserContext — used by `#reassignAffinityTab` when a
  // page moves between affinities but keeps its context.
  //
  // The `entryContext` argument is the moving entry's `BrowserContext`.
  // The bookkeeping only decrements if that context IS the old
  // affinity's primary shared context — supplementary tabs (whose
  // contexts aren't tracked in `#sharedContexts`, per CS-11140's
  // `#assignStandbyToAffinity` guard) leave the primary untouched.
  #transferSharedContextBookkeeping(
    oldAffinityKey: string,
    entryContext: BrowserContext,
  ): void {
    let shared = this.#sharedContexts.get(oldAffinityKey);
    if (!shared) return;
    if (shared.context !== entryContext) {
      // The moving entry was supplementary to the old affinity's
      // primary shared context — its context wasn't contributing to
      // `pageCount`. Leave the primary's bookkeeping intact.
      return;
    }
    shared.pageCount = Math.max(0, shared.pageCount - 1);
    shared.lastUsedAt = Date.now();
    if (shared.pageCount === 0) {
      this.#sharedContexts.delete(oldAffinityKey);
    }
  }

  #addAffinityEntry(affinityKey: string, entry: PoolEntry): void {
    let entries = this.#affinityPages.get(affinityKey);
    if (!entries) {
      entries = new Set();
      this.#affinityPages.set(affinityKey, entries);
    }
    entries.add(entry);
    this.#touchLRU(affinityKey);
  }

  #detachAffinityEntry(
    entry: PoolEntry,
    opts: { notifyManager?: boolean } = {},
  ): void {
    let affinityKey = entry.affinityKey;
    if (!affinityKey) return;
    let entries = this.#affinityPages.get(affinityKey);
    if (!entries) return;
    entries.delete(entry);
    if (entries.size === 0) {
      this.#affinityPages.delete(affinityKey);
      this.#lru.delete(affinityKey);
      if (opts.notifyManager !== false) {
        void this.#notifyManagerAffinityEvicted(affinityKey);
      }
    }
  }

  // The manager knows a realm's session affinities only as the realm, so the
  // realm is reported gone once no other affinity of it has a live tab here.
  async #notifyManagerAffinityEvicted(affinityKey: string): Promise<void> {
    if (!this.#registerWithManager) return;
    let realmKey = realmAffinityKeyOf(affinityKey);
    for (let [key, entries] of this.#affinityPages) {
      if (
        key !== affinityKey &&
        realmAffinityKeyOf(key) === realmKey &&
        [...entries].some((entry) => !entry.closing)
      ) {
        return;
      }
    }
    try {
      const managerURL = resolvePrerenderManagerURL();
      let target = new URL(
        `${managerURL}/prerender-servers/affinities/${encodeURIComponent(realmKey)}`,
      );
      target.searchParams.set('url', this.#serverURL);
      await fetchFromManager(target, { method: 'DELETE' }).catch((e) => {
        log.debug('Manager affinity eviction notify failed:', e);
      });
    } catch (_e) {
      // do best attempt
    }
  }

  // `sharedContexts` is where the entry's affinity context is looked up; the
  // pool's own map unless the pool has already been cleared around it.
  async #closeEntry(
    entry: Entry,
    retainConsoleErrors = false,
    sharedContexts = this.#sharedContexts,
  ): Promise<void> {
    // Idempotent. `closing` marks an in-flight close, so it can't stand in
    // for "already closed" — the flag is set the moment a close begins and
    // stays set while it parks on the tab lease. A second close of the same
    // entry would run `#releaseSharedContextForClosedPage` again and
    // decrement the shared context's `pageCount` for a page that was only
    // ever counted once, which can drop a context to `0` while a live page
    // is still attached to it and let the orphan claim hand that context
    // out for a second page. Reachable whenever a tab is retired
    // individually and its affinity is disposed before the close lands.
    if (entry.closed) {
      return;
    }
    entry.closed = true;
    let release: (() => void) | undefined;
    let affinityKey = entry.type === 'pool' ? entry.affinityKey : null;
    try {
      entry.closing = true;
      release = await entry.queue.acquire();
      if (entry.type === 'standby') {
        // Standbys own their BrowserContext entirely — no other pool
        // entry references it. Close the whole context.
        await entry.context.close();
      } else {
        // Pool entries: the entry's context is the affinity's shared
        // context in the common case, but when `affinityTabMax > 1`
        // a concurrent second-tab request can adopt another standby
        // whose BrowserContext is different from the one recorded in
        // `#sharedContexts` for this affinity. Closing only the page
        // in that scenario would leak the standby's context, because
        // the shared-context bookkeeping only ever tears down the
        // single tracked context. Detect the mismatch up front and
        // close the entry's own context directly.
        let shared = affinityKey ? sharedContexts.get(affinityKey) : undefined;
        let entryOwnsContext = !shared || shared.context !== entry.context;
        if (entryOwnsContext) {
          await entry.context.close();
        } else {
          // Close only this page; `#releaseSharedContextForClosedPage`
          // below decrements the shared row so orphan retention,
          // orphan LRU, and `disposeAffinity` can decide whether to
          // retain or close the context.
          //
          // The release runs in a `finally` so a `page.close()` throw
          // (target closed / protocol error) can't leave `pageCount`
          // permanently inflated — pageCount would otherwise wedge the
          // context, blocking both orphan LRU and dispose cleanup.
          let closePromise: Promise<void> | undefined;
          try {
            await entry.page.close();
          } finally {
            if (affinityKey) {
              closePromise = this.#releaseSharedContextForClosedPage(
                affinityKey,
                entry.context,
              );
            }
          }
          if (closePromise) {
            // `#closeEntry` returns only after the BrowserContext is
            // fully torn down. Awaiting here keeps an awaited
            // `disposeAffinity` from returning to code that starts a
            // new render while chrome is still disposing the old
            // context — confusing module errors during incremental
            // re-indexing otherwise. That guarantee holds within the
            // dispose's teardown bound (`#affinityTeardownWaitMs`). A
            // close still parked behind a render past it lands later,
            // and a render started in the meantime gets a fresh
            // context: the dispose marked the old shared context
            // `closing`, so it is never handed out again.
            await closePromise;
          }
        }
      }
    } catch (e) {
      log.warn(
        `Error closing entry for ${
          entry.type === 'pool' ? entry.affinityKey : 'standby'
        }:`,
        e,
      );
    } finally {
      release?.();
    }
    if (!retainConsoleErrors) {
      this.#consoleErrorsByPageId.delete(entry.pageId);
      this.#exceptionKeysByPageId.delete(entry.pageId);
    }
    // affinityKey lookup map mirrors the page's identity, not its
    // per-render state — clear it whenever the page itself is going
    // away, which is exactly when this method runs (regardless of
    // retainConsoleErrors, which is a separate per-render flag).
    this.#affinityKeyByPageId.delete(entry.pageId);
    this.#runtimeSessionByPageId.delete(entry.pageId);
    this.#consoleFormatsByPageId.delete(entry.pageId);
  }

  // Returns a Promise when the release forces a context close —
  // happens only via the orphan LRU sweep when the cap is exceeded,
  // so callers can still await for deterministic teardown. The common
  // case (pageCount hits zero) keeps the context alive as an orphan
  // so step-5's standby-adoption path can reuse it on the next
  // same-affinity getPage and inherit the realm's HTTP cache +
  // localStorage.
  //
  // `entryContext` is the closing entry's `BrowserContext`. If a
  // concurrent caller replaced the affinity's map entry with a fresh
  // context (e.g. `disposeAffinity` race where the old primary is
  // mid-`page.close()` and a sibling caller registered a new primary
  // for the same affinity), the entry we're closing and the entry in
  // `#sharedContexts` no longer refer to the same context. Skip the
  // decrement in that case — `disposeAffinity`'s snapshot-based
  // cleanup path is responsible for the old primary, and the new
  // primary's `pageCount` must stay intact.
  #releaseSharedContextForClosedPage(
    affinityKey: string,
    entryContext: BrowserContext,
  ): Promise<void> | undefined {
    let shared = this.#sharedContexts.get(affinityKey);
    if (!shared) return;
    if (shared.context !== entryContext) {
      // Map entry was replaced — leave the new primary's bookkeeping
      // alone. The closing context is being torn down by whichever
      // path owned the snapshot (typically `disposeAffinity`).
      return;
    }
    shared.pageCount = Math.max(0, shared.pageCount - 1);
    shared.lastUsedAt = Date.now();
    if (shared.pageCount !== 0) return;
    // CS-10817 step 5: retain as orphan for potential reuse.
    // `#maybeEvictOrphanContexts` only closes anything if we are over
    // the configured cap (`PRERENDER_SHARED_CONTEXT_CAP`).
    return this.#maybeEvictOrphanContexts();
  }

  // Close oldest orphans (pageCount === 0, not already closing) until
  // `#sharedContexts.size` is back under `#sharedContextCap`. Active
  // contexts are never evicted — they belong to live traffic.
  async #maybeEvictOrphanContexts(): Promise<void> {
    if (this.#sharedContexts.size <= this.#sharedContextCap) return;
    let orphans: SharedContext[] = [];
    for (let shared of this.#sharedContexts.values()) {
      if (shared.pageCount === 0 && !shared.closing) {
        orphans.push(shared);
      }
    }
    if (orphans.length === 0) return;
    let excess = this.#sharedContexts.size - this.#sharedContextCap;
    orphans.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    let toEvict = orphans.slice(0, excess);
    for (let shared of toEvict) {
      await this.#closeSharedContext(shared.affinityKey);
    }
  }

  // Detach a shared-context row from the map and tear down its
  // BrowserContext. Used by `#releaseSharedContextForClosedPage`,
  // `disposeAffinity`, `closeAll`, and the orphan-LRU sweep so every
  // close goes through a single code path.
  async #closeSharedContext(affinityKey: string): Promise<void> {
    let shared = this.#sharedContexts.get(affinityKey);
    if (!shared) return;
    if (shared.closing) {
      this.#sharedContexts.delete(affinityKey);
      return;
    }
    shared.closing = true;
    this.#sharedContexts.delete(affinityKey);
    try {
      await shared.context.close();
    } catch (e) {
      log.warn(`Error closing shared context for ${affinityKey}:`, e);
    }
  }

  // Inject a window global into every page before any document
  // loads, so the host SPA can synchronously detect at boot that it's
  // running inside a prerender tab. Used by the host's
  // realm-server fetch wrapper to attach `x-boxel-during-prerender`
  // on _federated-search / _search calls only — narrowly scoped so
  // unrelated services (icons, vite, etc.) don't see the header on
  // their CORS preflights. The inbound signal the realm server reads
  // tells it to pass cacheOnlyDefinitions:true to searchCards,
  // short-circuiting the recursive lookupDefinition fan-out in
  // populateQueryFields that causes self-referential prerender
  // deadlocks under parallel indexing.
  async #markPageAsInPrerender(page: Page): Promise<void> {
    // Test stubs of Page in prerender-deadlock-test.ts don't expose
    // every puppeteer method — guard the call so this stays optional
    // observability rather than a load-bearing side effect.
    if (typeof page.evaluateOnNewDocument !== 'function') {
      return;
    }
    await page.evaluateOnNewDocument(() => {
      (
        globalThis as unknown as { __boxelRenderContext?: boolean }
      ).__boxelRenderContext = true;
    });
  }

  // Attach all per-page error/exception observability surfaces. The
  // console-message listener catches things that surfaced via the JS
  // event layer (page logs, Chrome's late "Uncaught (in promise)..."
  // tracker output); the runtime-exception capture catches things at
  // V8's first-layer throw notification, even when the WebAPI dispatch
  // would later get retracted by an upstream `.catch` (the whitepaper-
  // class bug). Both feed the same per-page bucket so render-runner
  // sees a unified additionalErrors stream.
  //
  // Awaited (not fire-and-forget) so the CDP `Runtime.enable` round-
  // trip completes before callers begin page navigation — otherwise
  // we'd miss exceptions thrown during early page boot. Attach
  // failures inside the helper still resolve cleanly without throwing
  // (best-effort observability must not break the render path).
  async #attachPageObservability(
    page: Page,
    affinityKey: string,
    pageId: string,
  ): Promise<void> {
    // Seed the affinityKey lookup map BEFORE attaching the CDP
    // capture, so the capture's `getAffinityKey` callback can resolve
    // immediately if an exception lands during attach.
    this.#affinityKeyByPageId.set(pageId, affinityKey);
    this.#attachPageConsole(page, affinityKey, pageId);
    // Passive out-of-process CDP Network tracker. Runs for every page so
    // the timeout path can name the fetch a wedged render is waiting on
    // even when the page's JS thread is too pegged to answer an
    // in-page diagnostic. Best-effort: attach failures resolve cleanly.
    await attachNetworkInflightTracker(page);
    let runtimeSession = await attachRuntimeExceptionCapture({
      page,
      // Resolved at log-emit time so adoption / re-tagging that
      // updates `#affinityKeyByPageId` flows through to the capture's
      // log lines without re-attaching the CDP session.
      getAffinityKey: () =>
        this.#affinityKeyByPageId.get(pageId) ?? affinityKey,
      pageId,
      recorder: {
        recordThrown: (exceptionId, entry) =>
          this.#recordThrownException(pageId, exceptionId, entry),
        recordRevoked: (exceptionId) =>
          this.#recordRevokedException(pageId, exceptionId),
      },
    });
    if (runtimeSession) {
      this.#runtimeSessionByPageId.set(pageId, runtimeSession);
    }
  }

  // Returns false if the entry could not be recorded (storage at
  // limit or duplicate exceptionId), so the capture module knows
  // not to expect a matching `recordRevoked` to do anything.
  #recordThrownException(
    pageId: string,
    exceptionId: number,
    entry: ConsoleErrorEntry,
  ): boolean {
    let bucket = this.#consoleErrorsByPageId.get(pageId);
    if (!bucket) {
      bucket = new Map();
      this.#consoleErrorsByPageId.set(pageId, bucket);
    }
    if (bucket.size >= CONSOLE_ERROR_LIMIT) return false;
    let key = `exception:${exceptionId}`;
    if (bucket.has(key)) return false;
    bucket.set(key, entry);
    let exceptionKeys = this.#exceptionKeysByPageId.get(pageId);
    if (!exceptionKeys) {
      exceptionKeys = new Map();
      this.#exceptionKeysByPageId.set(pageId, exceptionKeys);
    }
    exceptionKeys.set(exceptionId, key);
    return true;
  }

  #recordRevokedException(pageId: string, exceptionId: number): void {
    let exceptionKeys = this.#exceptionKeysByPageId.get(pageId);
    let key = exceptionKeys?.get(exceptionId);
    if (!key) return;
    let bucket = this.#consoleErrorsByPageId.get(pageId);
    let entry = bucket?.get(key);
    if (entry) {
      // Tag the existing entry instead of deleting it. The whitepaper-
      // class render bug fits the "thrown then revoked" pattern (RSVP
      // / Backburner attaches a late `.catch` that retracts V8's
      // uncaught status), and dropping these entries was actively
      // discarding the actionable stack we'd captured. Render-runner
      // surfaces revoked entries with `(revoked by late .catch)` in
      // the title so operators can see the lifecycle without losing
      // the lead.
      entry.revoked = true;
    }
    // Keep the exceptionKeys mapping — there's no further follow-up
    // event to dispatch, but a stale-but-harmless entry is better
    // than a phantom remove if V8 ever re-fires for the same id.
  }

  // Test-only seam: drives one expansion tick. Production callers go
  // through `getPage` → `#maybeExpandUnderSaturation`, but unit tests
  // exercising the dynamic-pool envelope shouldn't need a real Chrome
  // round-trip. Returns `true` if `#maxPages` grew on this call.
  // `priority` selects which tier the expansion can reach:
  // `priority >= #highPriorityThreshold` unlocks the high-priority
  // ceiling; lower (or omitted) priorities stop at `#maxBurstPages`.
  __test_tryExpand(priority?: number): boolean {
    return this.#tryExpand(priority ?? 0);
  }

  // Test-only seam: the live tab count `#maxPages` caps, so tests can
  // assert the cap holds across commandeers, releases and contraction.
  __test_liveTabCount(): number {
    return this.#liveEntryCount();
  }

  // Test-only seam: the context-budget accounting the refill and the
  // wait-or-throw decision read, so tests can assert it stays balanced
  // across failed creations and closes.
  __test_contextBudget(): {
    creating: number;
    standbys: number;
    used: number;
    budget: number;
  } {
    return {
      creating: this.#creatingStandbys,
      standbys: this.#standbys.size,
      used: this.#totalContextCount(),
      budget: this.#maxPages + 1,
    };
  }

  // Test-only seam: invokes the saturation-detection hook the way
  // `getPage` does, so unit tests can assert that expansion fires
  // when the render semaphore is at capacity. Forwards `priority` so
  // the high-priority tier path can be exercised in unit tests too.
  __test_maybeExpandUnderSaturation(priority?: number): void {
    this.#maybeExpandUnderSaturation(priority ?? 0);
  }

  // Test-only seam: writes a `source: 'exception'` entry directly
  // into the per-page bucket and tags it as revoked, mimicking the
  // end state of a real CDP `Runtime.exceptionThrown` ->
  // `Runtime.exceptionRevoked` pair without needing V8 to actually
  // fire the events. We can't synthesize a card-level fixture that
  // produces real CDP exception events (Ember's runloop catches
  // synthetic throws before V8 classifies them as uncaught), so
  // this seam lets the integration tests pin down that the
  // bucket-to-additionalErrors merge happens at every error-doc
  // call site (timeout, render error, unusable, fileExtract,
  // fileRender). Production code never calls this.
  __test_seedRevokedException(
    pageId: string,
    entry: ConsoleErrorEntry,
    exceptionId: number,
  ): void {
    // Force `source: 'exception'` so the seam can't be silently
    // misused with a `source: 'console'` entry — that would serialize
    // through render-runner as a "Console error", not the
    // "Uncaught exception (revoked by late .catch)" we're trying to
    // pin down. Clone so we don't mutate the caller's object.
    let seededEntry: ConsoleErrorEntry = {
      ...entry,
      source: 'exception',
    };
    this.#recordThrownException(pageId, exceptionId, seededEntry);
    this.#recordRevokedException(pageId, exceptionId);
  }

  #attachPageConsole(page: Page, affinityKey: string, pageId: string): void {
    page.on('console', async (message: ConsoleMessage) => {
      try {
        let logFn = this.#logMethodForConsole(message.type());
        let formatted = await this.#trackConsoleFormat(
          pageId,
          this.#formatConsoleMessage(message),
        );
        let location = message.location();
        let locationData = location?.url
          ? {
              url: location.url,
              lineNumber: location.lineNumber,
              columnNumber: location.columnNumber,
            }
          : undefined;
        let locationInfo = '';
        if (locationData?.url) {
          let segments: number[] = [];
          if (typeof locationData.lineNumber === 'number') {
            segments.push(locationData.lineNumber + 1);
          }
          if (typeof locationData.columnNumber === 'number') {
            segments.push(locationData.columnNumber + 1);
          }
          let suffix = segments.length ? `:${segments.join(':')}` : '';
          locationInfo = ` (${locationData.url}${suffix})`;
        }
        let type = message.type();
        if (
          isExpectedStandbyConsoleError({
            affinityKey,
            type,
            formatted,
            locationURL: locationData?.url,
          })
        ) {
          return;
        }
        logFn(
          'Console[%s] affinity=%s pageId=%s%s %s',
          type,
          affinityKey,
          pageId,
          locationInfo,
          formatted,
        );
        if (type === 'error' || type === 'assert') {
          // Puppeteer's ConsoleMessage.stackTrace() returns the CDP-reported
          // call stack at the point the message was emitted. Chrome
          // populates this for "Uncaught (in promise) ..." logs even when
          // no JS-level error event fires, so it's our best lead for the
          // desync class of failures.
          let pptrStackTrace = message.stackTrace?.();
          let stackFrames: ConsoleErrorLocation[] | undefined =
            Array.isArray(pptrStackTrace) && pptrStackTrace.length > 0
              ? pptrStackTrace
                  .filter((frame) => !!frame?.url)
                  .map((frame) => ({
                    url: frame.url,
                    lineNumber: frame.lineNumber,
                    columnNumber: frame.columnNumber,
                  }))
              : undefined;
          if (stackFrames && stackFrames.length === 0) {
            stackFrames = undefined;
          }
          this.#recordConsoleError(pageId, {
            type,
            text: formatted,
            location: locationData,
            stackFrames,
          });
        }
      } catch (e) {
        log.debug(
          'Failed to process console output for affinity %s page %s:',
          affinityKey,
          pageId,
          e,
        );
      }
    });
  }

  #recordConsoleError(pageId: string, entry: ConsoleErrorEntry): void {
    let bucket = this.#consoleErrorsByPageId.get(pageId);
    if (!bucket) {
      bucket = new Map();
      this.#consoleErrorsByPageId.set(pageId, bucket);
    }
    if (bucket.size >= CONSOLE_ERROR_LIMIT) {
      return;
    }
    // Dedup key falls back to the top stack frame when the message has
    // no location of its own. Browser-internal "Uncaught (in promise)
    // ..." logs typically have no `message.location()`, so two distinct
    // throws with the same exception text but different originating sites
    // would otherwise collapse into one entry — and we'd lose the stack
    // frames that are the only debugging signal for the desync class.
    let location = entry.location ?? entry.stackFrames?.[0];
    let key = [
      entry.type,
      entry.text,
      location?.url ?? '',
      location?.lineNumber ?? '',
      location?.columnNumber ?? '',
    ].join('|');
    if (!bucket.has(key)) {
      bucket.set(key, entry);
    }
  }

  #logMethodForConsole(
    type: ReturnType<ConsoleMessage['type']>,
  ): (...args: any[]) => void {
    switch (type) {
      case 'assert':
      case 'error':
        return chromeLog.error.bind(chromeLog);
      case 'warn':
        return chromeLog.warn.bind(chromeLog);
      case 'info':
        return chromeLog.info.bind(chromeLog);
      case 'debug':
        return chromeLog.debug.bind(chromeLog);
      default:
        return chromeLog.info.bind(chromeLog);
    }
  }

  // Console messages being formatted through their arguments right now,
  // across every tab. Each one waits on CDP round-trips into its tab.
  #consoleFormatsInFlight = 0;

  // A console message's text, from its arguments' JSON values when that is
  // cheap, and from `message.text()` otherwise. Reading an argument's value is
  // a round-trip into the tab, so a tab that has stopped answering never
  // settles it: a hung tab that keeps logging (a fetch failing in a loop logs
  // an error per attempt) used to leave one suspended handler per message,
  // and millions of them ran this process out of heap. So the formatting is
  // bounded both ways: at most CONSOLE_FORMAT_CONCURRENCY messages wait on
  // their tabs at once, and each waits at most CONSOLE_FORMAT_TIMEOUT_MS.
  // Past either bound the message's own text is used, which needs nothing
  // from the tab.
  async #formatConsoleMessage(message: ConsoleMessage): Promise<string> {
    let args = message.args();
    if (
      !args.length ||
      this.#consoleFormatsInFlight >= CONSOLE_FORMAT_CONCURRENCY
    ) {
      return message.text();
    }
    this.#consoleFormatsInFlight++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      let deadline = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), CONSOLE_FORMAT_TIMEOUT_MS);
      });
      let formatted = await Promise.race([
        this.#formatConsoleArgs(message, args),
        deadline,
      ]);
      return formatted ?? message.text();
    } finally {
      clearTimeout(timer);
      this.#consoleFormatsInFlight--;
    }
  }

  async #formatConsoleArgs(
    message: ConsoleMessage,
    args: ReturnType<ConsoleMessage['args']>,
  ): Promise<string> {
    try {
      let parts = await Promise.all(
        args.map(async (arg) => {
          try {
            let value = await arg.jsonValue();
            if (typeof value === 'string') {
              return value;
            }
            if (typeof value === 'undefined') {
              return arg.toString();
            }
            return JSON.stringify(value);
          } catch (_e) {
            return arg.toString();
          }
        }),
      );
      let joined = parts.filter((part) => part.length > 0).join(' ');
      return joined.length ? joined : message.text();
    } catch (_e) {
      return message.text();
    }
  }
}
