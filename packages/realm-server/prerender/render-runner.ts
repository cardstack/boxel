import {
  type DeclaredCaptureVisitArgs,
  type DeclaredCaptureVisitResult,
  type FusedIndexMeta,
  type PrerenderMeta,
  type PrerenderTypes,
  type RenderError,
  type RenderResponse,
  type RenderTimeoutDiagnostics,
  type ModuleRenderResponse,
  type FileExtractResponse,
  type FileRenderResponse,
  type RenderRouteOptions,
  type RunCommandResponse,
  type CaptureRequestSpec,
  type OnDemandCaptureFormat,
  type CapturePrerenderResponse,
  type AffinityType,
  type PrerenderQueue,
  type RenderVisitResponse,
  type PrerenderVisitArgs,
  type UnresolvedHostRouteLinkRecord,
  type UnresolvedHostRouteLinkRecords,
  MAX_UNRESOLVED_HOST_ROUTE_LINK_RECORDS,
  UNRESOLVED_HOST_ROUTE_LINKS_GLOBAL,
  MAX_TEMPLATE_SEARCH_RESULTS,
  TEMPLATE_SEARCH_RESULTS_GLOBAL,
  type TemplateSearchResults,
  type RealmResourceIdentifier,
  VISIT_PASS_ORDER,
  serializeRenderRouteOptions,
  logger,
} from '@cardstack/runtime-common';
import type { SerializedError } from '@cardstack/runtime-common/error';
import { inMemorySessionsGlobal } from '@cardstack/runtime-common/in-memory-sessions';
import {
  COMMAND_REQUEST_STORAGE_KEY_PREFIX,
  COMMAND_REQUEST_TTL_MS,
  commandRequestId,
} from '@cardstack/runtime-common/command-request-storage';
import type { ConsoleErrorEntry, PagePool } from './page-pool.ts';
import {
  isRunAffinityKey,
  renderSessionOf,
  toAffinityKey,
} from './affinity.ts';
import { batchStaleAfterMs } from './prerender-constants.ts';
import { raceNodeTimeout, TIMED_OUT } from './node-race.ts';
import type { UnresponsiveTabReport } from './unresponsive-tab-tracker.ts';
import { getFailedNetworkRequests } from './network-inflight-tracker.ts';
import {
  abortable,
  PrerenderCancelledError,
  throwIfAborted,
} from './prerender-cancel.ts';
import {
  captureResult,
  captureModule,
  captureFileExtract,
  captureDeclared,
  runCapture,
  isRenderError,
  renderAncestors,
  renderHTML,
  renderIcon,
  renderMeta,
  type MetaStepRecord,
  renderTypes,
  type RenderCapture,
  type CaptureOptions,
  type ModuleCapture,
  type FileExtractCapture,
  type PrerenderCapture,
  cardRenderTimeout,
  waitForFunctionUntil,
  withTimeout,
  transitionTo,
  transitionToStartingStep,
  buildCommandRunnerURL,
  buildInvalidModuleResponseError,
  buildInvalidFileExtractResponseError,
  type RenderProfileContext,
} from './utils.ts';
import { randomUUID } from 'crypto';
import type { Page } from 'puppeteer';
import {
  readTabHeapUsage,
  readVisitMemory,
  type VisitMemory,
} from './chrome-memory.ts';
import { parsePostRenderResetMs, resetTabToStandby } from './tab-reset.ts';
import { deliverRunRequest, hasRunChannel, readRunEnd } from './run-channel.ts';

// Budget for reading an automation run's tab heap as its command ends. The
// read sits between the script's answer and the worker's commit, inside the
// margin the run keeps for its commit, so it is held short: a tab that has
// just answered reads in milliseconds, and one that doesn't loses the reading.
const RUN_TAB_HEAP_BUDGET_MS = 200;
const log = logger('prerenderer');
const reproduceLog = logger('prerenderer-reproduce');

// Surfaces the per-stage wait breakdown from PagePool.getPage so
// operators can tell "waited for the render semaphore" (saturation) apart
// from "waited for the per-affinity file-admission cap" apart from
// "waited for an affinity tab" (warm-tab serialization) apart from
// "warmed a new tab" apart from "probed a warm tab for liveness". All five
// arrive tagged on every prerender response.
export type LaunchWaits = {
  semaphoreMs: number;
  admissionMs: number;
  tabQueueMs: number;
  tabStartupMs: number;
  tabProbeMs: number;
};

export type Timings = {
  launchMs: number;
  renderMs: number;
  waits: LaunchWaits;
  // The post-render reset the visit waited out after its render and before
  // its response (see `tab-reset.ts`). Absent when no reset ran: the reset
  // is off, or the visit evicted its tab.
  resetMs?: number;
};

type PoolInfo = {
  pageId: string;
  affinityType: AffinityType;
  affinityValue: string;
  reused: boolean;
  evicted: boolean;
  timedOut: boolean;
};

// One indexing job's icon renderings for one affinity: the captured icon
// markup keyed by the type's internal key, plus hit/miss counters for the
// stats line emitted when the memo is released. `batchIds` are the batches
// whose visits used it, so a batch's release drops its own memo; `lastUsedAt`
// lets a memo whose release never arrived be dropped once it goes idle.
type IconMemo = {
  jobKey: string;
  icons: Map<string, string>;
  hits: number;
  misses: number;
  batchIds: Set<string>;
  lastUsedAt: number;
};

const CLEAR_CACHE_RETRY_SIGNATURES: readonly (readonly string[])[] = [
  // this is a side effect of glimmer scoped styles moving a DOM node that
  // glimmer is tracking. when we go to teardown the component glimmer gets mad
  // that a node it was tracking is no longer there. performing a new prerender
  // capture with a cleared store/loader cache will workaround this issue.
  [`Failed to execute 'removeChild' on 'Node'`, 'NotFoundError'],
];

// Chrome's message for a native `import()` whose fetch failed. In a prerender
// tab only the host bundle imports natively (card modules load through the
// Boxel loader, which rewrites their dynamic imports), so the URL it names is a
// host chunk. The document remembers the failure: every later `import()` of
// that chunk fails at once without asking the network again, so the tab cannot
// serve anything that needs the chunk until a fresh document replaces it. No
// in-page retry can recover it, which is why it evicts the tab.
const HOST_CHUNK_IMPORT_FAILURE_RE =
  /Failed to fetch dynamically imported module:?\s*(\S*)/;

// Chrome's message for a fetch that failed at the network layer, in the forms
// it reaches a capture's or a module render's error: bare (`Failed to fetch`,
// a `fetch()` that rejected with `TypeError: Failed to fetch`), after the `: `
// or inside the parentheses a wrapping message puts it in, or as a native
// `import()` whose fetch failed (HOST_CHUNK_IMPORT_FAILURE_RE). It is anchored
// because the host also writes "Failed to fetch <what> for <url>: <status>"
// for a request the server answered — a 403 or 404 that fails the same way
// every time.
const FETCH_FAILURE_RE =
  /(?:^|: |\()(?:TypeError: )?Failed to fetch(?:$|\)| dynamically imported module)/;

// Who a render runs as, read from the auth this server hands its tab: the
// user every session names, when they all name one user and none carries
// the `realmAuthority` claim, or the identity an automation run's token acts
// as. A realm rendering its own cards, an anonymous render, and anything that
// cannot be read run as nobody.
//
// It is answered here and pinned on the tab, rather than read back in the tab
// from the sessions it holds, because those sessions live in localStorage,
// which the tab shares with every other tab of its BrowserContext.
export function renderActorFor(auth: string): string | null {
  let session = renderSessionOf(auth);
  return session.kind === 'user' ||
    session.kind === 'run' ||
    session.kind === 'oauth-tab'
    ? session.user
    : null;
}

// Whether a capture's or module check's tab is handed its sessions in the
// page's memory rather than in localStorage: an automation run's token (ADR
// 026 §1.2), and an OAuth app's tab tokens, which reach code the app chose.
// Anything a tab keeps in storage its BrowserContext's other tabs can read. A
// command's tab always takes its sessions in memory (`runCommandAttempt`).
export function sessionsGoInMemory(auth: string): boolean {
  let kind = renderSessionOf(auth).kind;
  return kind === 'run' || kind === 'oauth-tab';
}

// A render timeout's diagnostics say whether the tab was still answering when
// the render timer fired. A tab that wasn't is pegged by the card it renders,
// or its browser is; a render that timed out on a responsive tab was waiting
// on something, usually a fetch.
function tabStoppedAnswering(err: RenderError): boolean {
  let diagnostics = err.diagnostics;
  return (
    diagnostics?.mainThreadResponsive === false ||
    diagnostics?.cdpSessionAttachTimedOut === true
  );
}

// Searches the error, and the errors nested in it, since the failed import is
// usually the cause of whatever the render reports on top.
function failedHostChunkImportIn(
  renderError: RenderError | undefined,
): string | undefined {
  let pending: unknown[] = renderError?.error ? [renderError.error] : [];
  let visited = new Set<unknown>();
  while (pending.length > 0) {
    let error = pending.shift();
    if (!error || typeof error !== 'object' || visited.has(error)) {
      continue;
    }
    visited.add(error);
    let { message, stack, additionalErrors } =
      error as Partial<SerializedError>;
    for (let text of [message, stack]) {
      if (typeof text !== 'string') {
        continue;
      }
      let match = HOST_CHUNK_IMPORT_FAILURE_RE.exec(text);
      if (match) {
        return match[1] || match[0];
      }
    }
    if (Array.isArray(additionalErrors)) {
      pending.push(...additionalErrors);
    }
  }
  return undefined;
}

// Title shown on the SerializedError that wraps a captured console
// or runtime-exception entry. Distinct labels make it obvious in the
// error doc which CDP layer surfaced the signal:
//
//   • 'Uncaught exception' → Runtime.exceptionThrown (V8 layer; the
//     primary signal for the whitepaper-class bug where unhandled-
//     rejection / window.error never fire)
//   • 'Uncaught exception (revoked by late .catch)' → V8 fired
//     `Runtime.exceptionRevoked` for this id, meaning RSVP / Backburner
//     attached a `.catch` after V8 had already reported the rejection
//     as uncaught. The render is still wedged (the late catch doesn't
//     un-poison Glimmer's render tree) — surfacing the entry preserves
//     the actionable stack while making the lifecycle visible.
//   • 'Console assert'     → console.assert(...) failure
//   • 'Console error'      → console.error(...) or Chrome's late
//     "Uncaught (in promise) ..." console tracker line
export function titleForConsoleErrorEntry(entry: ConsoleErrorEntry): string {
  if (entry.source === 'exception') {
    return entry.revoked
      ? 'Uncaught exception (revoked by late .catch)'
      : 'Uncaught exception';
  }
  return entry.type === 'assert' ? 'Console assert' : 'Console error';
}

// Stack-trace header line. Same source-distinction logic as the
// title above, formatted as `<HeaderName>: <message>` so the existing
// error viewer renders these identically to native Node stacks.
export function stackHeaderForConsoleErrorEntry(
  entry: ConsoleErrorEntry,
): string {
  if (entry.source === 'exception') {
    return entry.revoked ? 'UncaughtExceptionRevoked' : 'UncaughtException';
  }
  return entry.type === 'assert' ? 'AssertionError' : 'ConsoleError';
}

export class RenderRunner {
  #pagePool: PagePool;
  #boxelHostURL: string;
  #nonce = 0;
  #evictionMetrics = {
    byAffinity: new Map<string, { unusable: number; timeout: number }>(),
  };
  #lastAuthByAffinity = new Map<string, string>();
  // Job-scoped icon memo, one slot per (affinity, job key). Icon HTML is a
  // pure function of the card's type — the type's static `icon` component,
  // never the instance — so within one indexing job the first visit for a
  // type renders the icon and every later visit of that type reuses the
  // captured markup, skipping the icon route. A realm's affinity can carry
  // several index jobs at once, one per writer lane, so each job key (jobId +
  // loader epoch) has a slot of its own and one job never replaces another's.
  // A module edit arrives as a new job with a new key, so stale markup cannot
  // leak across module changes. Visits without a jobId (on-demand renders)
  // never touch the memo. A slot goes when its batch releases the affinity,
  // when the affinity is disposed, or when it has sat unused for
  // `batchStaleAfterMs` and another job opens a slot on the affinity.
  #iconMemosByAffinity = new Map<string, Map<string, IconMemo>>();

  // Told about every render that timed out on a tab that had stopped
  // answering, so the owner can decide whether the browser itself needs
  // recycling. The tab itself is retired by the eviction either way.
  #onUnresponsiveTab: ((report: UnresponsiveTabReport) => void) | undefined;

  // Budget for moving a tab off its rendered card before the visit releases
  // it; `0` turns the reset off. See `tab-reset.ts`.
  #postRenderResetMs: number;

  constructor(options: {
    pagePool: PagePool;
    boxelHostURL: string;
    onUnresponsiveTab?: (report: UnresponsiveTabReport) => void;
    postRenderResetMs?: number;
  }) {
    this.#pagePool = options.pagePool;
    this.#boxelHostURL = options.boxelHostURL;
    this.#onUnresponsiveTab = options.onUnresponsiveTab;
    this.#postRenderResetMs =
      options.postRenderResetMs ?? parsePostRenderResetMs();
  }

  // Runs on the return path of a visit, capture or command, after its last
  // read of the page and before `release()`, so no card outlives the render
  // that mounted it on a pooled tab: the tab goes back to the host's empty
  // standby route, which destroys the card's components and everything
  // scheduled under their lifetimes. A tab that can't make that transition
  // inside the budget is retired rather than handed to the next render with
  // its card still running.
  //
  // Not run for a tab the caller already evicted (it never renders again,
  // and a timed-out tab is the one least likely to answer), nor for a
  // cancelled or thrown render: a cancel disposes or recycles the tab on its
  // own path, a visit that threw is answered by a browser restart, and a
  // capture or command that threw retires its tab
  // (`#retireTabAfterThrow`). It runs even when the caller has gone away
  // after its render, since the tab goes back to the pool either way.
  //
  // A command that timed out without being evicted still tries the reset
  // rather than retiring its tab outright. Its command may be waiting on
  // the network rather than holding the main thread, and then the reset
  // lands, ends the command and keeps a warm tab. On a pinned tab it costs
  // the budget before the retirement that would have followed anyway.
  //
  // Returns how long the reset held the caller, which it waits out before
  // its response goes back, or `undefined` when the reset is off.
  async #resetRenderedTab(
    page: Page,
    affinityKey: string,
    pageId: string,
  ): Promise<number | undefined> {
    if (this.#postRenderResetMs <= 0) {
      return undefined;
    }
    let outcome = await resetTabToStandby(page, this.#postRenderResetMs);
    if (outcome.status === 'reset') {
      return outcome.elapsedMs;
    }
    log.warn(
      `post-render reset of tab ${pageId} for ${affinityKey} ` +
        (outcome.status === 'timed-out'
          ? `did not reach the standby route within ${this.#postRenderResetMs}ms`
          : `failed after ${outcome.elapsedMs}ms: ${outcome.error ?? 'unknown error'}`) +
        `; retiring the tab so its rendered card cannot keep running into the next render`,
    );
    await this.#retireUnresetTab(affinityKey, pageId, 'reset-failed');
    return outcome.elapsedMs;
  }

  // A capture or command that threw left its tab in whatever state the
  // throw found it, possibly still on the rendered card, and unlike a visit
  // its throw restarts no browser. The tab is retired instead of reset: a
  // page that just failed a CDP call is a poor bet to make a route
  // transition, and a retirement costs the realm one warm tab, not its
  // BrowserContext (see `PagePool.retireUnresettableTab` for when it is the
  // realm's only tab). Skipped when the reset is off, which leaves every tab
  // as it was before the reset existed.
  async #retireTabAfterThrow(affinityKey: string, pageId: string) {
    if (this.#postRenderResetMs <= 0) {
      return;
    }
    log.warn(
      `retiring tab ${pageId} for ${affinityKey}: its render threw, so it was not reset`,
    );
    await this.#retireUnresetTab(affinityKey, pageId, 'render-threw');
  }

  async #retireUnresetTab(
    affinityKey: string,
    pageId: string,
    reason: 'reset-failed' | 'render-threw',
  ) {
    try {
      await this.#pagePool.retireUnresettableTab(affinityKey, pageId, reason);
    } catch (e) {
      log.warn(`Error retiring unresettable tab ${pageId}:`, e);
    }
  }

  async #getPageForAffinity(
    affinityKey: string,
    auth: string,
    queue: PrerenderQueue,
    signal?: AbortSignal,
    priority?: number,
  ) {
    let lastAuth = this.#lastAuthByAffinity.get(affinityKey);
    if (lastAuth) {
      let lastKeys = this.#authKeys(lastAuth);
      let nextKeys = this.#authKeys(auth);
      let authChanged =
        lastKeys && nextKeys
          ? lastKeys.length !== nextKeys.length ||
            lastKeys.some((k) => !nextKeys.includes(k))
          : lastAuth !== auth;
      if (authChanged) {
        await this.#pagePool.disposeAffinity(affinityKey);
        this.#lastAuthByAffinity.delete(affinityKey);
      }
    }
    let pageInfo = await this.#pagePool.getPage(affinityKey, queue, {
      signal,
      ...(priority !== undefined ? { priority } : {}),
    });
    this.#lastAuthByAffinity.set(affinityKey, auth);
    return pageInfo;
  }

  clearAuthCache(affinityKey: string) {
    this.#lastAuthByAffinity.delete(affinityKey);
  }

  // Drops the auth kept for every affinity not in `liveAffinityKeys`. A key
  // can lose its last tab without being disposed through here (an eviction
  // or a retired wedged tab), and its auth would otherwise stay for the life
  // of the process.
  pruneAuthCache(liveAffinityKeys: Set<string>) {
    for (let affinityKey of [...this.#lastAuthByAffinity.keys()]) {
      if (!liveAffinityKeys.has(affinityKey)) {
        this.#lastAuthByAffinity.delete(affinityKey);
      }
    }
  }

  // The affinities that hold an icon memo for some job.
  get iconMemoAffinityKeys(): string[] {
    return [...this.#iconMemosByAffinity.keys()];
  }

  // Resolve the icon memo for a visit. Only indexing visits participate
  // (they carry a jobId); the loader epoch rides the job key as
  // belt-and-braces so a memo can never outlive the module surface it was
  // rendered against.
  #iconMemoFor(
    affinityKey: string,
    jobId: string | undefined,
    loaderEpoch: string | undefined,
    batchId: string | undefined,
  ): IconMemo | undefined {
    if (!jobId) {
      return undefined;
    }
    let now = Date.now();
    let jobKey = `${jobId}|${loaderEpoch ?? ''}`;
    let memos = this.#iconMemosByAffinity.get(affinityKey);
    if (!memos) {
      memos = new Map();
      this.#iconMemosByAffinity.set(affinityKey, memos);
    }
    let memo = memos.get(jobKey);
    if (!memo) {
      // Memory hygiene for a job whose release never reached this server:
      // opening a slot drops the affinity's slots nobody has used lately.
      for (let [key, idle] of memos) {
        if (now - idle.lastUsedAt > batchStaleAfterMs) {
          this.#logIconMemoStats(affinityKey, idle, 'idle');
          memos.delete(key);
        }
      }
      memo = {
        jobKey,
        icons: new Map(),
        hits: 0,
        misses: 0,
        batchIds: new Set(),
        lastUsedAt: now,
      };
      memos.set(jobKey, memo);
    }
    memo.lastUsedAt = now;
    if (batchId) {
      memo.batchIds.add(batchId);
    }
    return memo;
  }

  // Drop every icon memo an affinity holds, with the rest of its warm state
  // when the affinity is disposed.
  clearIconMemo(affinityKey: string) {
    let memos = this.#iconMemosByAffinity.get(affinityKey);
    if (memos) {
      for (let memo of memos.values()) {
        this.#logIconMemoStats(affinityKey, memo, 'released');
      }
      this.#iconMemosByAffinity.delete(affinityKey);
    }
  }

  // Drop the icon memos `batchId`'s visits used on an affinity, when that
  // batch releases it. A concurrent job's memo on the same affinity stays.
  // The job-key check in #iconMemoFor already guarantees a later job never
  // reads another job's entries, so this is memory hygiene, not a
  // correctness gate.
  releaseIconMemo(affinityKey: string, batchId: string) {
    let memos = this.#iconMemosByAffinity.get(affinityKey);
    if (!memos) {
      return;
    }
    for (let [key, memo] of memos) {
      if (memo.batchIds.has(batchId)) {
        this.#logIconMemoStats(affinityKey, memo, 'released');
        memos.delete(key);
      }
    }
    if (memos.size === 0) {
      this.#iconMemosByAffinity.delete(affinityKey);
    }
  }

  // Read-only observability accessor used by tests. Callers outside of
  // tests should not rely on this shape; it's a debugging surface, not a
  // stable API. Returns `jobId`'s memo on the affinity, or without one the
  // most recently used.
  getIconMemo(
    affinityKey: string,
    jobId?: string,
  ):
    | {
        jobKey: string;
        types: string[];
        hits: number;
        misses: number;
      }
    | undefined {
    let memos = [
      ...(this.#iconMemosByAffinity.get(affinityKey)?.values() ?? []),
    ];
    let memo =
      jobId !== undefined
        ? memos.find((m) => m.jobKey.startsWith(`${jobId}|`))
        : memos.sort((a, b) => b.lastUsedAt - a.lastUsedAt)[0];
    return memo
      ? {
          jobKey: memo.jobKey,
          types: [...memo.icons.keys()],
          hits: memo.hits,
          misses: memo.misses,
        }
      : undefined;
  }

  #logIconMemoStats(affinityKey: string, memo: IconMemo, reason: string) {
    log.debug(
      `icon memo stats affinity=${affinityKey} types=${memo.icons.size} hits=${memo.hits} misses=${memo.misses} (${reason})`,
    );
  }

  // Builds the per-render profile context threaded into `withTimeout`.
  // The affinity key drives the airtight affinity-scoped CPU-profiler
  // gate (only the render whose affinity exactly matches
  // `PRERENDER_PROFILE_AFFINITY` is ever profiled); the label keys the
  // profiler's per-render log line by card url + render step.
  #profileContext(
    affinityKey: string,
    url: string,
    step: string,
    jobId?: string,
  ): RenderProfileContext {
    // `card`/`step` mirror what `label` concatenates but stay structured so
    // the artifact sink can key on them; `jobId` is threaded only by the
    // visit path (on-demand capture/module/command renders carry none).
    return { affinityKey, label: `${url} ${step}`, card: url, step, jobId };
  }

  #authKeys(auth: string): string[] | null {
    try {
      let parsed = JSON.parse(auth) as Record<string, string>;
      return Object.keys(parsed).sort();
    } catch (_e) {
      return null;
    }
  }

  async runCommandAttempt({
    affinityType,
    affinityValue,
    auth,
    command,
    commandInput,
    opts,
    priority,
    signal,
  }: {
    affinityType: AffinityType;
    affinityValue: string;
    auth: string;
    command: string;
    commandInput?: Record<string, unknown> | null;
    opts?: {
      timeoutMs?: number;
      tabWaitMs?: number;
      simulateTimeoutMs?: number;
    };
    priority?: number;
    signal?: AbortSignal;
  }): Promise<{
    response: RunCommandResponse;
    timings: Timings;
    pool: PoolInfo;
  }> {
    this.#nonce++;
    let affinityKey = toAffinityKey({ affinityType, affinityValue, auth });
    log.info(
      `running command ${command ?? '<unknown>'}, nonce=${this.#nonce} affinity=${affinityKey}`,
    );
    let isRun = renderSessionOf(auth).kind === 'run';

    // A command given `tabWaitMs` waits no longer than that for a tab. When
    // the wait runs out it answers that it never got one, rather than leaving
    // its caller to give up on a request that says nothing of why. An
    // automation run gives what is left of its time limit, past which its
    // script couldn't start.
    let tabWaitLimitMs = opts?.tabWaitMs;
    let tabWaitStart = Date.now();
    let tabWaitOver =
      tabWaitLimitMs !== undefined ? new AbortController() : undefined;
    let tabWaitTimer = tabWaitOver
      ? setTimeout(
          () => tabWaitOver.abort('the command waited out its tabWaitMs'),
          tabWaitLimitMs,
        )
      : undefined;
    tabWaitTimer?.unref?.();
    let pageInfo: Awaited<ReturnType<PagePool['getPage']>>;
    try {
      pageInfo = await this.#getPageForAffinity(
        affinityKey,
        auth,
        'command',
        tabWaitOver
          ? AbortSignal.any(
              signal ? [signal, tabWaitOver.signal] : [tabWaitOver.signal],
            )
          : signal,
        priority,
      );
    } catch (e) {
      if (
        e instanceof PrerenderCancelledError &&
        tabWaitOver?.signal.aborted &&
        !signal?.aborted
      ) {
        return this.#commandWaitedOutItsTabWait({
          heldByAnotherRun: isRun && e.waitedForTabHolder,
          affinityKey,
          affinityType,
          affinityValue,
          command,
          waitedMs: Date.now() - tabWaitStart,
        });
      }
      throw e;
    } finally {
      clearTimeout(tabWaitTimer);
    }
    const { page, reused, launchMs, waits, pageId, release } = pageInfo;
    const poolInfo: PoolInfo = {
      pageId: pageId ?? 'unknown',
      affinityType,
      affinityValue,
      reused,
      evicted: false,
      timedOut: false,
    };
    this.#pagePool.resetConsoleErrors(pageId);
    // A command's sessions go to the tab in memory only, never into anything
    // the tab keeps (ADR 026 §1.2): an automation run's token, an OAuth app's
    // tab tokens, and the sessions any other command holds for its realm and
    // the realms its caller named. The host drops them as the command
    // answers, and a command that doesn't answer loses its tab, so the next
    // command in the tab never finds them. The tab holds no other session,
    // so its storage is cleared of any.
    const markTimeout = (status?: RunCommandResponse['status']) => {
      if (!poolInfo.timedOut && status === 'unusable') {
        poolInfo.timedOut = true;
      }
    };
    // When the command started in the tab, so a command that fails partway
    // still reports the tab time it held.
    let renderStart: number | undefined;
    // The request this attempt stored, removed as the attempt ends.
    let storageKey: string | undefined;
    try {
      // Page acquired but untouched — a cancel in this window doesn't
      // need eviction (the tab is still clean), so tag it `'queued'`.
      // Once `page.evaluate` runs below, any further cancel becomes a
      // `'rendering'` cancel and does trigger affinity disposal. The
      // check lives inside the try so `finally { release() }` frees the
      // tab slot if the caller aborted during the getPage handoff.
      throwIfAborted(signal, 'queued');
      if (isRun && !hasRunChannel(page)) {
        // A run's request goes in, and how its script ended comes out, only
        // through the host's run channel, which page code can't reach (ADR
        // 025 §1.4). A tab whose host offered none runs no automation. The
        // tab is retired, counted with the tabs retired after a throw, so
        // the affinity's next run gets a fresh tab, which takes the channel
        // as it boots, rather than this one again.
        log.warn(
          `tab ${pageId} for ${affinityKey} has no run channel; it runs no automation, and is retired`,
        );
        await this.#retireUnresetTab(affinityKey, pageId, 'render-threw');
        return {
          response: {
            status: 'error',
            error:
              "The run's tab has no run channel to its host, so it runs no automation",
          },
          timings: { launchMs, renderMs: 0, waits },
          pool: poolInfo,
        };
      }
      renderStart = Date.now();
      let createdAt = Date.now();
      let requestId = commandRequestId(createdAt, randomUUID());
      let nonce = String(this.#nonce);
      let requestKey = `${COMMAND_REQUEST_STORAGE_KEY_PREFIX}${requestId}`;
      // A run's request goes through its tab's run channel, where page code
      // can't rewrite it; any other command's goes through storage.
      storageKey = isRun ? undefined : requestKey;
      await abortable(signal, () =>
        page.evaluate(
          (
            sessionAuth,
            sessionsGlobal,
            actor,
            key,
            commandToRun,
            input,
            requestNonce,
            createdAt,
            requestPrefix,
            abandonedBefore,
          ) => {
            localStorage.removeItem('boxel-session');
            (globalThis as any)[sessionsGlobal] = JSON.parse(sessionAuth);
            (globalThis as any).__boxelRenderActor = actor;
            // Other tabs sharing this browser context may have stored
            // requests their commands haven't read yet, so only a request
            // older than the host reads is removed: one a closed or wedged
            // tab left behind. Its id starts with the time it was stored.
            // That keeps the origin's storage free for this request, which
            // can be millions of characters (an automation's script and
            // webhook body).
            for (let i = localStorage.length - 1; i >= 0; i--) {
              let stored = localStorage.key(i);
              if (!stored?.startsWith(requestPrefix)) {
                continue;
              }
              let storedAt = /^(\d+)-/.exec(stored.slice(requestPrefix.length));
              if (storedAt && Number(storedAt[1]) < abandonedBefore) {
                localStorage.removeItem(stored);
              }
            }
            if (key) {
              localStorage.setItem(
                key,
                JSON.stringify({
                  command: commandToRun,
                  input,
                  nonce: requestNonce,
                  createdAt,
                }),
              );
            }
          },
          auth,
          inMemorySessionsGlobal,
          renderActorFor(auth),
          storageKey ?? null,
          // A run's request goes to the tab once, through its run channel
          // below, so nothing is stored for it and its input (a script and
          // any webhook body, which can be large) isn't sent here.
          isRun ? null : command,
          isRun ? null : (commandInput ?? null),
          nonce,
          createdAt,
          COMMAND_REQUEST_STORAGE_KEY_PREFIX,
          createdAt - COMMAND_REQUEST_TTL_MS,
        ),
      );
      if (isRun) {
        let delivered = await abortable(signal, () =>
          deliverRunRequest(page, requestId, nonce, {
            command,
            input: commandInput ?? null,
            nonce,
            createdAt,
          }),
        );
        if (!delivered) {
          throw new Error(
            "The run's request couldn't be delivered through its tab's run channel",
          );
        }
      }
      await abortable(signal, () =>
        transitionTo(page, 'command-runner', requestId, nonce),
      );
      log.info(
        'command-runner url: %s',
        buildCommandRunnerURL(page, nonce, requestId),
      );

      let waitResult = await withTimeout(
        page,
        requestId,
        async () => {
          // A command waits as long as its caller gave it (an automation
          // run's time limit), which can outlast a single protocol call.
          const jsHandle = await waitForFunctionUntil(
            page,
            (expectedNonce: string) => {
              let containers = Array.from(
                document.querySelectorAll(
                  '[data-prerender][data-prerender-id="command-runner"]',
                ),
              ) as HTMLElement[];
              let container =
                containers.find(
                  (candidate) =>
                    candidate.dataset.prerenderNonce === expectedNonce,
                ) ?? null;
              if (!container) {
                return false;
              }
              let status = container.dataset.prerenderStatus ?? '';
              if (!['ready', 'error', 'unusable'].includes(status)) {
                return false;
              }
              let errorElement = container.querySelector(
                '[data-prerender-error]',
              ) as HTMLElement | null;
              let cardResultStringElement = container.querySelector(
                '[data-command-result]',
              ) as HTMLElement | null;
              let domError = (errorElement?.textContent ?? '').trim() || null;
              let cardResultString = (
                cardResultStringElement?.textContent ?? ''
              ).trim();
              return {
                status: status as 'ready' | 'error' | 'unusable',
                domError,
                cardResultString:
                  cardResultString.length > 0 ? cardResultString : null,
              };
            },
            { timeoutMs: opts?.timeoutMs ?? cardRenderTimeout, signal },
            nonce,
          );
          try {
            const payload = (await jsHandle.jsonValue()) as {
              status: 'ready' | 'error' | 'unusable';
              domError: string | null;
              cardResultString: string | null;
            };
            if (opts?.simulateTimeoutMs) {
              await new Promise((resolve) =>
                setTimeout(resolve, opts.simulateTimeoutMs),
              );
            }
            return payload;
          } finally {
            await jsHandle.dispose();
          }
        },
        opts?.timeoutMs,
        this.#profileContext(affinityKey, command, 'command-runner'),
        signal,
      );

      if (isRenderError(waitResult)) {
        let response: RunCommandResponse = {
          status: 'unusable',
          error: waitResult.error.message,
        };
        markTimeout(response.status);
        await this.#closeUnansweredCommandTab(
          affinityKey,
          pageId,
          poolInfo,
          'timeout',
        );
        let renderMs = Date.now() - renderStart;
        let resetMs = poolInfo.evicted
          ? undefined
          : await this.#resetRenderedTab(page, affinityKey, pageId);
        return {
          response,
          timings: {
            launchMs,
            renderMs,
            waits,
            ...(resetMs !== undefined ? { resetMs } : {}),
          },
          pool: poolInfo,
        };
      }

      const payload = waitResult;
      // The command-runner route answered, so it read the request and
      // removed it.
      storageKey = undefined;

      let consoleErrors = this.#pagePool.takeConsoleErrors(pageId);

      let response: RunCommandResponse = {
        status: payload.status,
        cardResultString: payload.cardResultString ?? undefined,
      };
      if (isRun) {
        // The page's answer is only what the page shows, and page code can
        // write it. How the run's script ended comes from the host's own
        // report, through the run channel, keyed by this attempt's request.
        // It is read whatever the page answered, so no report outlives its
        // attempt.
        let scriptEnded = await readRunEnd(page, requestId);
        if (payload.status === 'ready' && scriptEnded) {
          response.scriptEnded = scriptEnded;
        }
      }

      if (payload.status !== 'ready') {
        let consoleErrorSummary =
          consoleErrors.length > 0
            ? consoleErrors.map((e) => this.#formatConsoleError(e)).join('\n')
            : undefined;
        let errorDetail = [payload.domError, consoleErrorSummary]
          .filter(Boolean)
          .join('\n---\n');
        response.error = errorDetail.length > 0 ? errorDetail : undefined;

        log.error(
          `command runner returned error status command=${command} domError=${payload.domError ?? 'null'} consoleErrors=${consoleErrors.length}`,
        );
      }

      markTimeout(response.status);
      // Taken before the memory reading, which is not part of the command.
      let renderMs = Date.now() - renderStart;
      if (isRun) {
        // The whole tab's heap as this run's command ended: the host app's,
        // and whatever earlier runs on the tab left uncollected, beside the
        // run's own. The run's telemetry reads it from the response's
        // diagnostics.
        let tabMemory = await readTabHeapUsage(page, RUN_TAB_HEAP_BUDGET_MS);
        if (tabMemory) {
          response.meta = {
            ...response.meta,
            diagnostics: { ...response.meta?.diagnostics, tabMemory },
          };
        }
      }
      // Last, after every read of the page, including the heap above.
      let resetMs = await this.#resetRenderedTab(page, affinityKey, pageId);

      return {
        response,
        timings: {
          launchMs,
          renderMs,
          waits,
          ...(resetMs !== undefined ? { resetMs } : {}),
        },
        pool: poolInfo,
      };
    } catch (e) {
      // Cancellations must reach the Prerenderer's cancel handler —
      // converting one into an error response here would return the
      // abandoned (possibly wedged) tab to the pool with no disposal,
      // and there is no caller left to read the response anyway.
      if (e instanceof PrerenderCancelledError) {
        throw e;
      }
      log.error('Error running command in headless chrome:', e);
      await this.#closeUnansweredCommandTab(
        affinityKey,
        pageId,
        poolInfo,
        'unusable',
      );
      if (!poolInfo.evicted) {
        await this.#retireTabAfterThrow(affinityKey, pageId);
      }
      let response: RunCommandResponse = {
        status: 'error',
        error: e instanceof Error ? `${e.name}: ${e.message}` : `${e}`,
      };
      return {
        response,
        timings: {
          launchMs,
          renderMs: renderStart === undefined ? 0 : Date.now() - renderStart,
          waits,
        },
        pool: poolInfo,
      };
    } finally {
      // A command whose route never answered may have left its request
      // stored, holding room in storage this context's other tabs share
      // until it ages out.
      if (storageKey && !page.isClosed()) {
        await removeStoredRequest(page, storageKey);
      }
      release();
    }
  }

  // The answer of a command that waited out its `tabWaitMs` without a tab.
  // `heldByAnotherRun` is true for a run that was queued behind the holder of
  // its affinity's tab: a run affinity has one tab, so the holder was another
  // run of the same realm and identity. A command that waited for anything
  // else (a render slot, a fresh tab, file admission) had no tab free.
  #commandWaitedOutItsTabWait({
    heldByAnotherRun,
    affinityKey,
    affinityType,
    affinityValue,
    command,
    waitedMs,
  }: {
    heldByAnotherRun: boolean;
    affinityKey: string;
    affinityType: AffinityType;
    affinityValue: string;
    command: string;
    waitedMs: number;
  }): { response: RunCommandResponse; timings: Timings; pool: PoolInfo } {
    log.warn(
      `command ${command} got no tab within its tabWaitMs: waited ${waitedMs}ms affinity=${affinityKey} heldByAnotherRun=${heldByAnotherRun}`,
    );
    return {
      response: {
        status: 'error',
        error: heldByAnotherRun
          ? `waited ${waitedMs} ms for a tab while another run of the same realm and identity held it`
          : `waited ${waitedMs} ms for a tab while the prerender server had no tab free for it`,
        tabWait: { waitedMs, heldByAnotherRun },
      },
      // The whole wait is the call's launch. Only a wait behind another run
      // in the tab's queue is tab-queue time: `getPage` threw, so a wait that
      // ran out elsewhere has no measure of its stages.
      timings: {
        launchMs: waitedMs,
        renderMs: 0,
        waits: {
          semaphoreMs: 0,
          admissionMs: 0,
          tabQueueMs: heldByAnotherRun ? waitedMs : 0,
          tabStartupMs: 0,
          tabProbeMs: 0,
        },
      },
      pool: {
        pageId: 'unknown',
        affinityType,
        affinityValue,
        reused: false,
        evicted: false,
        timedOut: false,
      },
    };
  }

  async runCaptureAttempt({
    affinityType,
    affinityValue,
    realm,
    url,
    auth,
    format,
    captureSpec,
    renderOptions: callerRenderOptions,
    opts,
    priority,
    signal,
  }: {
    affinityType: AffinityType;
    affinityValue: string;
    realm: string;
    url: string;
    auth: string;
    format: OnDemandCaptureFormat;
    captureSpec?: CaptureRequestSpec;
    renderOptions?: RenderRouteOptions;
    opts?: { timeoutMs?: number; simulateTimeoutMs?: number };
    priority?: number;
    signal?: AbortSignal;
  }): Promise<{
    response: CapturePrerenderResponse;
    timings: Timings;
    pool: PoolInfo;
  }> {
    this.#nonce++;
    let affinityKey = toAffinityKey({ affinityType, affinityValue, auth });
    log.info(
      `capture prerendering url=${url} format=${format} nonce=${this.#nonce} affinity=${affinityKey} realm=${realm} priority=${priority ?? 0}`,
    );

    const { page, reused, launchMs, waits, pageId, release } =
      await this.#getPageForAffinity(
        affinityKey,
        auth,
        'file',
        signal,
        priority,
      );
    const poolInfo: PoolInfo = {
      pageId: pageId ?? 'unknown',
      affinityType,
      affinityValue,
      reused,
      evicted: false,
      timedOut: false,
    };
    this.#pagePool.resetConsoleErrors(pageId);
    const markTimeout = (err?: RenderError) => {
      if (!poolInfo.timedOut && err?.error?.title === 'Render timeout') {
        poolInfo.timedOut = true;
      }
    };

    try {
      // See runCommandAttempt: tag as 'queued' and keep the check inside the
      // try so `finally { release() }` frees the tab slot if the caller
      // aborted during the getPage handoff.
      throwIfAborted(signal, 'queued');
      // An OAuth app's capture holds tab tokens, which go to the tab in
      // memory only, as a command's do.
      let sessionsInMemory = sessionsGoInMemory(auth);
      await abortable(signal, () =>
        page.evaluate(
          (sessionAuth, inMemory, actor, sessionsGlobal) => {
            if (inMemory) {
              localStorage.removeItem('boxel-session');
              (globalThis as any)[sessionsGlobal] = JSON.parse(sessionAuth);
            } else {
              localStorage.setItem('boxel-session', sessionAuth);
              delete (globalThis as any)[sessionsGlobal];
            }
            (globalThis as any).__boxelRenderActor = actor;
            // A capture renders through the same card branch as a visit, on a
            // tab drawn from the same affinity queue — and it names the card a
            // visit's stash would name, so the route's URL check cannot tell a
            // leftover apart from a stash meant for this render. Clear both
            // stashes here for the same reason a visit clears them at its start:
            // this render reads current bytes, never what some earlier visit
            // read.
            delete (globalThis as any).__boxelFileRenderData;
            delete (globalThis as any).__boxelCardRenderData;
          },
          auth,
          sessionsInMemory,
          renderActorFor(auth),
          inMemorySessionsGlobal,
        ),
      );

      let renderStart = Date.now();
      // A capture is a card render, or — when the caller asks for
      // `fileRender` — a file render: the file's resource is extracted in
      // this tab first, then rendered through its FileDef, the two steps an
      // index visit takes for a file. Besides that choice the only caller
      // option a capture honors is the realm's `loaderEpoch`, which resets a
      // pooled tab holding a superseded module graph before this render (see
      // the render route's loader-epoch synchronization) rather than
      // capturing the old module. The options are built from those fields
      // rather than by spreading the caller's, so a capture is never handed
      // two conflicting render kinds.
      let loaderEpochOption =
        callerRenderOptions?.loaderEpoch !== undefined
          ? { loaderEpoch: callerRenderOptions.loaderEpoch }
          : {};
      let isFileCapture = callerRenderOptions?.fileRender === true;
      // A file capture's extract and render share the one time limit a card
      // capture's render has, so the capture as a whole stays inside the
      // request and job deadlines sized for a single render, and running out
      // reads as a render timeout either way.
      let captureDeadline = Date.now() + (opts?.timeoutMs ?? cardRenderTimeout);
      let remainingOpts = () => ({
        ...opts,
        timeoutMs: Math.max(1, captureDeadline - Date.now()),
      });
      let extractError: RenderError | undefined;
      let renderOptions: RenderRouteOptions | undefined;
      if (isFileCapture) {
        let fileDefCodeRef = callerRenderOptions?.fileDefCodeRef;
        let extracted = fileDefCodeRef
          ? await this.#extractFileForCapture({
              page,
              url,
              options: {
                fileExtract: true,
                fileDefCodeRef,
                ...loaderEpochOption,
              },
              opts: remainingOpts(),
              affinityKey,
              signal,
            })
          : {
              error: buildInvalidFileExtractResponseError(
                url,
                'a file capture needs the file definition to render it with',
                { title: 'Invalid capture request' },
              ),
            };
        if ('error' in extracted) {
          extractError = extracted.error;
        } else {
          // The render route reads a file render's model from this stash,
          // with the realm alongside it (a file render has no response
          // header to learn its realm from). It stays on the tab after this
          // render; every capture and every visit clears both stashes before
          // its own render, so no later render reads it.
          await abortable(signal, () =>
            page.evaluate(
              (data) => {
                (globalThis as any).__boxelFileRenderData = data;
              },
              { resource: extracted.resource, fileDefCodeRef, realmURL: realm },
            ),
          );
          renderOptions = {
            fileRender: true,
            fileDefCodeRef,
            ...loaderEpochOption,
          };
        }
      } else {
        renderOptions = { cardRender: true, ...loaderEpochOption };
      }

      let capture: PrerenderCapture | RenderError;
      if (extractError || !renderOptions) {
        capture = extractError!;
      } else {
        let nonce = String(isFileCapture ? ++this.#nonce : this.#nonce);
        let serializedOptions = serializeRenderRouteOptions(renderOptions);
        let renderOpts = isFileCapture ? remainingOpts() : opts;
        const captureOptions: CaptureOptions = {
          // A card render reports the extensionless card id; a file render
          // reports the file's own URL.
          expectedId: isFileCapture ? url : url.replace(/\.json$/i, ''),
          expectedNonce: nonce,
          simulateTimeoutMs: renderOpts?.simulateTimeoutMs,
          timeoutMs: renderOpts?.timeoutMs,
          renderStartedAt: renderStart,
          ...(captureSpec ? { captureSpec } : {}),
        };
        capture = await withTimeout(
          page,
          url,
          async () => {
            await transitionTo(
              page,
              'render.html',
              url,
              nonce,
              serializedOptions,
              format,
              '0',
            );
            return await runCapture(page, format, 0, captureOptions);
          },
          renderOpts?.timeoutMs,
          this.#profileContext(affinityKey, url, `capture ${format}`),
          signal,
        );
      }

      let response: CapturePrerenderResponse;
      if (isRenderError(capture)) {
        let renderError = capture as RenderError;
        markTimeout(renderError);
        if (
          await this.#maybeEvict(affinityKey, 'capture render', renderError)
        ) {
          poolInfo.evicted = true;
        }
        let isUnusable = poolInfo.evicted || renderError.evict === true;
        if (
          isUnusable ||
          FETCH_FAILURE_RE.test(renderError.error?.message ?? '')
        ) {
          this.#logFailedCapture({
            isUnusable,
            url,
            pageId,
            page,
            renderError,
            renderStart,
          });
        }
        response = {
          status: isUnusable ? 'unusable' : 'error',
          error: renderError.error.message ?? 'capture render failed',
        };
      } else {
        let shot = capture as PrerenderCapture;
        // Top-level base64/width/height mirror captures[0] for back-compat with
        // the shipped host tool + staging capture command, which read the
        // singular fields.
        let first = shot.captures[0];
        response = {
          status: 'ready',
          captures: shot.captures,
          base64: first.base64,
          width: first.width,
          height: first.height,
          contentType: shot.contentType,
          // Step timings ride on meta.diagnostics so they survive the remote
          // wire: `decorateRenderErrorsWithTimings` merges its own (disjoint)
          // timing fields onto this block, and the remote prerenderer client
          // returns `data.attributes` — meta included — while dropping the
          // response envelope's `meta.timing`/`meta.pool`.
          meta: {
            diagnostics: {
              captureNavMs: shot.stepTimings.navMs,
              captureSettleMs: shot.stepTimings.settleMs,
              captureImagePaintMs: shot.stepTimings.imagePaintMs,
              cdpCaptureMs: shot.stepTimings.cdpCaptureMs,
            },
          },
        };
      }

      let renderMs = Date.now() - renderStart;
      let resetMs = poolInfo.evicted
        ? undefined
        : await this.#resetRenderedTab(page, affinityKey, pageId);
      return {
        response,
        timings: {
          launchMs,
          renderMs,
          waits,
          ...(resetMs !== undefined ? { resetMs } : {}),
        },
        pool: poolInfo,
      };
    } catch (e) {
      if (!(e instanceof PrerenderCancelledError) && !poolInfo.evicted) {
        await this.#retireTabAfterThrow(affinityKey, pageId);
      }
      throw e;
    } finally {
      release();
    }
  }

  // The extract half of a file capture: a standalone `render.file-extract`
  // transition, as an index visit's extract pass runs it, yielding the
  // resource the capture's file render is hydrated from. A failed extract
  // comes back as the render error the capture reports.
  async #extractFileForCapture({
    page,
    url,
    options,
    opts,
    affinityKey,
    signal,
  }: {
    page: Page;
    url: string;
    options: RenderRouteOptions;
    opts?: { timeoutMs?: number; simulateTimeoutMs?: number };
    affinityKey: string;
    signal?: AbortSignal;
  }): Promise<
    | { resource: NonNullable<FileExtractResponse['resource']> }
    | { error: RenderError }
  > {
    let nonce = String(++this.#nonce);
    let captureOptions: CaptureOptions = {
      expectedId: url,
      expectedNonce: nonce,
      simulateTimeoutMs: opts?.simulateTimeoutMs,
      timeoutMs: opts?.timeoutMs,
    };
    let capture = await withTimeout(
      page,
      url,
      async () => {
        await transitionTo(
          page,
          'render.file-extract',
          url,
          nonce,
          serializeRenderRouteOptions(options),
        );
        return await captureFileExtract(page, captureOptions);
      },
      opts?.timeoutMs,
      this.#profileContext(affinityKey, url, 'capture file-extract'),
      signal,
    );
    if (isRenderError(capture)) {
      return { error: capture as RenderError };
    }
    let extract: FileExtractResponse;
    try {
      extract = JSON.parse(
        (capture as FileExtractCapture).value,
      ) as FileExtractResponse;
    } catch {
      return {
        error: buildInvalidFileExtractResponseError(
          url,
          'file extract returned an invalid payload',
          { title: 'Invalid file extract response' },
        ),
      };
    }
    if (extract.status !== 'ready' || !extract.resource) {
      return {
        error:
          extract.error ??
          buildInvalidFileExtractResponseError(
            url,
            `file extract of ${url} produced no resource`,
            { title: 'Invalid file extract response' },
          ),
      };
    }
    return { resource: extract.resource };
  }

  async prerenderModuleAttempt({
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
    onTabAcquired,
  }: {
    affinityType: AffinityType;
    affinityValue: string;
    realm: string;
    url: string;
    auth: string;
    opts?: { timeoutMs?: number; simulateTimeoutMs?: number };
    renderOptions?: RenderRouteOptions;
    separateTab?: boolean;
    priority?: number;
    signal?: AbortSignal;
    // Fires after `getPageForAffinity` resolves AND the per-page
    // console/exception bucket has been reset — i.e. when this attempt
    // has a page AND the bucket is empty for THIS render. The reset
    // happens before the callback so a test fixture that seeds the
    // bucket via `Prerenderer.__test_seedRevokedException` doesn't
    // get its seed wiped out by reset. Originally introduced as a
    // CS-10872 diagnostic hook (used by the Prerenderer to flip
    // `affinitySnapshot.sameAffinityActivity[*].state` from `queued`
    // to `running`); the post-reset position adds a fraction of a
    // ms to that transition but keeps the deadlock fingerprint
    // accurate.
    onTabAcquired?: (info: { pageId: string }) => void;
  }): Promise<{
    response: ModuleRenderResponse;
    timings: Timings;
    pool: PoolInfo;
  }> {
    this.#nonce++;
    let affinityKey = toAffinityKey({
      affinityType,
      affinityValue,
      auth,
      separateTab,
    });
    log.info(
      `module prerendering url ${url}, nonce=${this.#nonce} affinity=${affinityKey} realm=${realm} loaderEpoch=${renderOptions?.loaderEpoch ?? 'none'}`,
    );

    const { page, reused, launchMs, waits, pageId, release } =
      await this.#getPageForAffinity(
        affinityKey,
        auth,
        'module',
        signal,
        priority,
      );
    const poolInfo: PoolInfo = {
      pageId: pageId ?? 'unknown',
      affinityType,
      affinityValue,
      reused,
      evicted: false,
      timedOut: false,
    };
    this.#pagePool.resetConsoleErrors(pageId);
    onTabAcquired?.({ pageId: pageId ?? 'unknown' });
    const markTimeout = (err?: RenderError) => {
      if (!poolInfo.timedOut && err?.error?.title === 'Render timeout') {
        poolInfo.timedOut = true;
      }
    };
    try {
      // See runCommandAttempt: tag as 'queued' and keep the check
      // inside the try so `finally { release() }` frees the tab slot
      // if the caller aborted during the getPage handoff.
      throwIfAborted(signal, 'queued');
      // An OAuth app's module check holds tab tokens, which go to the tab in
      // memory only, as a capture's do.
      let sessionsInMemory = sessionsGoInMemory(auth);
      await abortable(signal, () =>
        page.evaluate(
          (sessionAuth, inMemory, actor, sessionsGlobal) => {
            if (inMemory) {
              localStorage.removeItem('boxel-session');
              (globalThis as any)[sessionsGlobal] = JSON.parse(sessionAuth);
            } else {
              localStorage.setItem('boxel-session', sessionAuth);
              delete (globalThis as any)[sessionsGlobal];
            }
            (globalThis as any).__boxelRenderActor = actor;
          },
          auth,
          sessionsInMemory,
          renderActorFor(auth),
          inMemorySessionsGlobal,
        ),
      );

      let renderStart = Date.now();
      let options = renderOptions ?? {};
      let serializedOptions = serializeRenderRouteOptions(options);
      const captureOptions: CaptureOptions = {
        expectedId: url,
        expectedNonce: String(this.#nonce),
        simulateTimeoutMs: opts?.simulateTimeoutMs,
        timeoutMs: opts?.timeoutMs,
      };

      let capture = await withTimeout(
        page,
        url,
        async () => {
          await transitionTo(
            page,
            'module',
            url,
            String(this.#nonce),
            serializedOptions,
          );
          return await captureModule(page, captureOptions);
        },
        opts?.timeoutMs,
        this.#profileContext(affinityKey, url, 'module'),
        signal,
      );

      let response: ModuleRenderResponse;
      if (isRenderError(capture)) {
        let renderError = capture as RenderError;
        renderError.type = 'module-error';
        markTimeout(renderError);
        if (await this.#maybeEvict(affinityKey, 'module render', renderError)) {
          poolInfo.evicted = true;
        }
        response = {
          id: url,
          status: 'error',
          nonce: String(this.#nonce),
          isShimmed: false,
          lastModified: 0,
          createdAt: 0,
          deps: renderError.error.deps ?? [],
          definitions: {},
          error: renderError,
        };
      } else {
        let moduleCapture = capture as ModuleCapture;
        try {
          response = JSON.parse(moduleCapture.value) as ModuleRenderResponse;
          if (response.status !== moduleCapture.status) {
            let renderError = buildInvalidModuleResponseError(
              url,
              `module prerender status mismatch (${moduleCapture.status} vs ${response.status})`,
              { title: 'Invalid module response', evict: true },
            );
            markTimeout(renderError);
            if (
              await this.#maybeEvict(affinityKey, 'module render', renderError)
            ) {
              poolInfo.evicted = true;
            }
            response = {
              id: url,
              status: 'error',
              nonce: moduleCapture.nonce ?? String(this.#nonce),
              isShimmed: false,
              lastModified: 0,
              createdAt: 0,
              deps: renderError.error.deps ?? [],
              definitions: {},
              error: {
                type: 'module-error',
                error: renderError.error,
              },
            };
          } else if (
            // A module error the route reports leaves the tab usable, except
            // one caused by a host chunk the tab failed to import: that
            // failure sticks to the document, so the eviction reason treats
            // the tab as unusable and it is replaced.
            response.status === 'error' &&
            this.failedHostChunkImport(response.error) &&
            (await this.#maybeEvict(
              affinityKey,
              'module render',
              response.error,
            ))
          ) {
            poolInfo.evicted = true;
          }
        } catch (_e) {
          let renderError = buildInvalidModuleResponseError(
            url,
            `module prerender returned invalid payload: ${moduleCapture.value}`,
            { title: 'Invalid module response' },
          );
          markTimeout(renderError);
          if (
            await this.#maybeEvict(affinityKey, 'module render', renderError)
          ) {
            poolInfo.evicted = true;
          }
          response = {
            id: url,
            status: 'error',
            nonce: moduleCapture.nonce ?? String(this.#nonce),
            isShimmed: false,
            lastModified: 0,
            createdAt: 0,
            deps: renderError.error.deps ?? [],
            definitions: {},
            error: renderError,
          };
        }
      }

      response.error = this.#mergeConsoleErrors(pageId, response.error);
      let fetchFailure = this.moduleFetchFailure({ response, pool: poolInfo });
      if (fetchFailure) {
        // The error carries only Chrome's `Failed to fetch`. The tab's failed
        // requests name the URL and the `net::ERR_*` reason, which a retry
        // that succeeds would otherwise lose.
        log.error(
          `module render of ${url} failed a fetch after ${
            Date.now() - renderStart
          }ms: ${fetchFailure}; failedRequests=${JSON.stringify(
            getFailedNetworkRequests(page, renderStart),
          )}`,
        );
      }
      return {
        response,
        timings: { launchMs, renderMs: Date.now() - renderStart, waits },
        pool: poolInfo,
      };
    } finally {
      release();
    }
  }

  // Composite "visit" prerender — acquires one page and runs whichever of the
  // fileExtract/cardRender/fileRender passes the caller requests, returning a
  // union response. Passes execute in VISIT_PASS_ORDER and short-circuit when
  // the page becomes unusable (eviction or auth failure).
  //
  // `visitType` bifurcates the pass internals along the search-doc/HTML seam
  // (see PrerenderVisitType): an 'index' visit runs the extract, the card's
  // icon + meta and the file's icon — never the `html` route; a
  // 'prerender-html' visit runs only the `html` route formats + markdown for
  // the card and file renderings. No `visitType` runs the fused union.
  async prerenderVisitAttempt({
    affinityType,
    affinityValue,
    realm,
    url,
    auth,
    visitType,
    opts,
    renderOptions,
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
  }: PrerenderVisitArgs & {
    opts?: {
      timeoutMs?: number;
      simulateTimeoutMs?: number;
      // Test-only: pretend the page's host build doesn't advertise the
      // `fusedIndexMeta` capability, exercising the per-pass transition
      // path a page pinned to such a build takes.
      simulateLegacyHost?: true;
    };
    signal?: AbortSignal;
    // See the matching param on `prerenderModuleAttempt`.
    onTabAcquired?: (info: { pageId: string }) => void;
  }): Promise<{
    response: RenderVisitResponse;
    timings: Timings;
    pool: PoolInfo;
    memory?: VisitMemory;
  }> {
    let affinityKey = toAffinityKey({ affinityType, affinityValue, auth });
    // Which halves of the bifurcated visit run. The fused visit (no
    // visitType) runs both.
    let runIndexSteps = visitType !== 'prerender-html';
    let runHtmlSteps = visitType !== 'index';
    let requested = {
      // The extract belongs to the index half. A standalone 'prerender-html'
      // visit still runs it when its fileRender pass wasn't handed
      // `fileData` — that is what makes the visit self-sufficient: it
      // resolves the file's resource + types from source instead of
      // chaining off a prior index visit's outputs.
      fileExtract:
        Boolean(renderOptions?.fileExtract) &&
        (runIndexSteps ||
          (Boolean(renderOptions?.fileRender) && fileData == null)),
      cardRender: Boolean(renderOptions?.cardRender),
      fileRender: Boolean(renderOptions?.fileRender),
    };
    log.info(
      `visit prerender url=${url} affinity=${affinityKey} realm=${realm} visitType=${
        visitType ?? 'fused'
      } passes=${VISIT_PASS_ORDER.filter((p) => requested[p]).join(',')}`,
    );

    const {
      page,
      reused,
      launchMs,
      waits,
      pageId,
      fileAdmissionGeneration,
      release,
    } = await this.#getPageForAffinity(
      affinityKey,
      auth,
      'file',
      signal,
      priority,
    );
    const poolInfo: PoolInfo = {
      pageId: pageId ?? 'unknown',
      affinityType,
      affinityValue,
      reused,
      evicted: false,
      timedOut: false,
    };
    this.#pagePool.resetConsoleErrors(pageId);
    onTabAcquired?.({ pageId: pageId ?? 'unknown' });
    // Whether a step timed out on a tab that had stopped answering.
    let timedOutOnWedgedTab = false;
    const markTimeout = (err?: RenderError) => {
      if (err?.error?.title !== 'Render timeout') {
        return;
      }
      poolInfo.timedOut = true;
      if (tabStoppedAnswering(err)) {
        timedOutOnWedgedTab = true;
      }
    };

    let renderStart = Date.now();
    let response: RenderVisitResponse = {};
    let baseOptions: RenderRouteOptions = { ...(renderOptions ?? {}) };
    let didStashFileRenderData = false;
    let didStashCardRenderData = false;
    // Per-format wall-clock of the html-route steps, recorded directly onto
    // `response.meta.diagnostics.renderFormatsMs` as each step completes so
    // every return path — including the early short-circuits — carries
    // whatever formats had run by then. A step that errors still records:
    // its time-to-failure is exactly what a triage of `renderElapsedMs`
    // wants to see. `decorateRenderErrorsWithTimings` merges its own timing
    // fields around this block without disturbing it.
    let recordFormatMs = (
      rendering: 'card' | 'file',
      format: string,
      ms: number,
    ) => {
      let meta = (response.meta ??= {});
      let diagnostics = (meta.diagnostics ??= {});
      let renderFormatsMs: NonNullable<
        RenderTimeoutDiagnostics['renderFormatsMs']
      > = (diagnostics.renderFormatsMs ??= {});
      (renderFormatsMs[rendering] ??= {})[format] = ms;
    };
    // The index-half sibling of `recordFormatMs`: per-route wall-clock of the
    // index-visit route steps (`meta` / `icon` for a card, `fileExtract` /
    // `icon` for a file), recorded onto `response.meta.diagnostics.indexRoutesMs`
    // as each step completes. Decomposes the index visit's per-visit floor
    // into measured route buckets instead of leaving it inferred from
    // `renderElapsedMs`. Recorded wherever the step runs — a fused index
    // pass folds the extract into the `meta` bucket (no `fileExtract` leg;
    // the extract's share is itemized as `diagnostics.fileExtractMs`); a
    // self-sufficient prerender-html visit records only its `fileExtract`
    // leg.
    let recordIndexRouteMs = (
      rendering: 'card' | 'file',
      route: string,
      ms: number,
    ) => {
      let meta = (response.meta ??= {});
      let diagnostics = (meta.diagnostics ??= {});
      let indexRoutesMs: NonNullable<
        RenderTimeoutDiagnostics['indexRoutesMs']
      > = (diagnostics.indexRoutesMs ??= {});
      (indexRoutesMs[rendering] ??= {})[route] = ms;
    };
    // The `render.meta` step's sub-step breakdown, recorded beside its
    // `indexRoutesMs.card.meta` bucket. The record is filled as each sub-step
    // completes and written out once the step ends, so a step that failed
    // part-way reports the sub-steps it finished.
    let newMetaStepRecord = (): MetaStepRecord => ({ stepMs: {} });
    let recordMetaStep = (record: MetaStepRecord) => {
      if (Object.keys(record.stepMs).length === 0) {
        return;
      }
      let meta = (response.meta ??= {});
      let diagnostics = (meta.diagnostics ??= {});
      // Copied: a step abandoned at its timeout keeps running in the page
      // and would otherwise keep writing into the response.
      diagnostics.metaStepMs = { ...record.stepMs };
      if (record.payloadBytes !== undefined) {
        diagnostics.metaPayloadBytes = record.payloadBytes;
      }
      if (record.settle) {
        diagnostics.metaSettle = record.settle;
      }
    };

    let threw = false;
    try {
      // Page acquired but untouched — tag as 'queued'. The between-pass
      // checks below use 'rendering' since by then page.evaluate has run.
      // The check lives inside the try so `finally { release() }` frees
      // the tab slot if the caller aborted during the getPage handoff.
      throwIfAborted(signal, 'queued');
      // Single CDP round-trip that sets the session auth and the
      // indexing job's id + priority on the page. Both surface to the
      // host's `_federated-search` fetch wrapper via
      // `globalThis.__boxelJobId` / `__boxelJobPriority` — the
      // realm-server's handle-search gate pairs the id with
      // `x-boxel-consuming-realm` to decide whether to consult the
      // JobScopedSearchCache, and threads the priority into
      // `LookupContext.priority` so any sub-`prerenderModule` fired by
      // `CachingDefinitionLookup` for a missed definition inherits the
      // originating priority instead of silently dropping to 0. Always
      // overwrite (including with undefined) so a tab reused across
      // multiple visits never bleeds a prior visit's values into the
      // next render. The same round-trip reads back the page's host
      // capabilities: the page pins whatever host build it loaded, and the
      // host deploys independently of this server, so render strategies the
      // host must understand are gated per page on its advertised
      // `__boxelHostCapabilities`.
      let hostCapabilities = await abortable(signal, () =>
        page.evaluate(
          (
            sessionAuth: string,
            actor: string | null,
            id: string | undefined,
            jobPriority: number | undefined,
            scope: string | undefined,
            sessionsGlobal: string,
          ) => {
            localStorage.setItem('boxel-session', sessionAuth);
            delete (globalThis as any)[sessionsGlobal];
            (
              globalThis as unknown as { __boxelRenderActor?: string | null }
            ).__boxelRenderActor = actor;
            (globalThis as unknown as { __boxelJobId?: string }).__boxelJobId =
              id;
            (
              globalThis as unknown as { __boxelJobPriority?: number }
            ).__boxelJobPriority = jobPriority;
            // The realm view this visit renders against. An index pass and the
            // prerender-html job it spawned are separate jobs over one view, so
            // this is what the page keys reusable state on — see the store's
            // `observeIndexingJob`.
            (
              globalThis as unknown as { __boxelRenderScope?: string }
            ).__boxelRenderScope = scope;
            return (
              (
                globalThis as unknown as {
                  __boxelHostCapabilities?: Record<string, boolean>;
                }
              ).__boxelHostCapabilities ?? {}
            );
          },
          auth,
          renderActorFor(auth),
          jobId,
          priority,
          renderScope,
          inMemorySessionsGlobal,
        ),
      );
      // A card-instance index visit fuses the file extract into the
      // render.meta transition — one transition + settle for both the
      // instance row and the file row — when the page's host build supports
      // it. Other visit shapes keep per-pass transitions: the fused (union)
      // visit runs meta last (after the html renders mark linksTo fields
      // used), and a prerender-html visit's extract is its own
      // self-sufficiency step.
      let fusedIndexPass =
        visitType === 'index' &&
        requested.cardRender &&
        requested.fileExtract &&
        Boolean(hostCapabilities?.fusedIndexMeta) &&
        !opts?.simulateLegacyHost;
      if (fusedIndexPass) {
        requested.fileExtract = false;
        log.debug(
          `visit prerender url=${url} affinity=${affinityKey} fusing fileExtract into render.meta`,
        );
      }
      // defense-in-depth: clear any stale render data left on globalThis from a
      // prior visit before we start running passes. The card stash is also
      // keyed on its URL and checked by the route, so a survivor is inert
      // rather than wrong; this keeps one visit's bytes from outliving it on a
      // shared tab regardless.
      await abortable(signal, () =>
        page
          .evaluate(() => {
            delete (globalThis as any).__boxelFileRenderData;
            delete (globalThis as any).__boxelCardRenderData;
          })
          .catch(() => {
            /* best-effort */
          }),
      );

      // Serialized options carry the pass flags into the route — the host
      // render/module routes consume these to decide which mode to run. The
      // first pass in the visit keeps any clearCache / resetStore flag;
      // subsequent passes must not reset anything, so both are stripped after
      // first use. A later pass in the same visit renders against what the
      // earlier ones loaded, so a second reset would discard the visit's own
      // work rather than a previous pass's.
      let clearCacheConsumed = false;
      let resetStoreConsumed = false;
      let optionsForPass = (
        pass: 'fileExtract' | 'cardRender' | 'fileRender' | 'fusedIndex',
      ) => {
        let optionsForThisPass: RenderRouteOptions = {
          ...baseOptions,
          // Set only the flag(s) for the current pass so the host route
          // picks the right branch in #buildModel regardless of what other
          // passes are part of this visit. The fused index pass carries both
          // flags — the host serves it from the card branch and folds the
          // file extract into the render.meta payload.
          fileExtract:
            pass === 'fileExtract' || pass === 'fusedIndex' ? true : undefined,
          fileRender: pass === 'fileRender' ? true : undefined,
          cardRender:
            pass === 'cardRender' || pass === 'fusedIndex' ? true : undefined,
        };
        if (!clearCacheConsumed && baseOptions.clearCache) {
          optionsForThisPass.clearCache = true;
          clearCacheConsumed = true;
        } else {
          delete optionsForThisPass.clearCache;
        }
        if (!resetStoreConsumed && baseOptions.resetStore) {
          optionsForThisPass.resetStore = true;
          resetStoreConsumed = true;
        } else {
          delete optionsForThisPass.resetStore;
        }
        // Clean undefined keys so serializeRenderRouteOptions stays stable.
        for (let k of Object.keys(
          optionsForThisPass,
        ) as (keyof RenderRouteOptions)[]) {
          if (optionsForThisPass[k] === undefined) {
            delete optionsForThisPass[k];
          }
        }
        return optionsForThisPass;
      };

      // Runs a standalone render.file-extract transition and stores its
      // result on `response.fileExtract`. Serves the fileExtract pass and
      // the fused-index fallback (a card render error must still yield a
      // file row). Returns 'short-circuit' when the visit must stop here:
      // the page was evicted (unusable), or the extract hit an auth wall
      // every later pass would hit too.
      let runFileExtractPass = async (): Promise<'ok' | 'short-circuit'> => {
        let extractOptions = optionsForPass('fileExtract');
        let serializedOptions = serializeRenderRouteOptions(extractOptions);
        let captureOptions: CaptureOptions = {
          expectedId: url,
          expectedNonce: String(++this.#nonce),
          simulateTimeoutMs: opts?.simulateTimeoutMs,
          timeoutMs: opts?.timeoutMs,
        };
        let extractStart = Date.now();
        let capture = await withTimeout(
          page,
          url,
          async () => {
            await transitionTo(
              page,
              'render.file-extract',
              url,
              captureOptions.expectedNonce!,
              serializedOptions,
            );
            return await captureFileExtract(page, captureOptions);
          },
          opts?.timeoutMs,
          this.#profileContext(affinityKey, url, 'file-extract', jobId),
          signal,
        );
        recordIndexRouteMs('file', 'fileExtract', Date.now() - extractStart);
        let extractResponse: FileExtractResponse;
        if (isRenderError(capture)) {
          let renderError = capture as RenderError;
          markTimeout(renderError);
          if (
            await this.#maybeEvict(
              affinityKey,
              'visit file extract',
              renderError,
            )
          ) {
            poolInfo.evicted = true;
          }
          extractResponse = {
            id: url,
            nonce: captureOptions.expectedNonce!,
            status: 'error',
            searchDoc: null,
            deps: renderError.error.deps ?? [],
            error: renderError,
          };
          if (poolInfo.evicted) {
            response.fileExtract = extractResponse;
            response.pageUnusableError = renderError;
            return 'short-circuit';
          }
          if (this.#isAuthError(renderError)) {
            // Auth failure means the caller isn't allowed — the page itself
            // is still healthy. Record the per-pass error and short-circuit
            // subsequent passes (they'd hit the same auth failure) without
            // marking the page unusable.
            response.fileExtract = extractResponse;
            return 'short-circuit';
          }
        } else {
          let fileCapture = capture as FileExtractCapture;
          try {
            extractResponse = JSON.parse(
              fileCapture.value,
            ) as FileExtractResponse;
            if (extractResponse.status !== fileCapture.status) {
              let renderError = buildInvalidFileExtractResponseError(
                url,
                `file extract status mismatch (${fileCapture.status} vs ${extractResponse.status})`,
                { title: 'Invalid file extract response', evict: true },
              );
              markTimeout(renderError);
              if (
                await this.#maybeEvict(
                  affinityKey,
                  'visit file extract',
                  renderError,
                )
              ) {
                poolInfo.evicted = true;
              }
              extractResponse = {
                id: url,
                nonce: fileCapture.nonce ?? captureOptions.expectedNonce!,
                status: 'error',
                searchDoc: null,
                deps: renderError.error.deps ?? [],
                error: renderError,
              };
            }
          } catch (_e) {
            let renderError = buildInvalidFileExtractResponseError(
              url,
              `file extract returned invalid payload: ${fileCapture.value}`,
              { title: 'Invalid file extract response' },
            );
            markTimeout(renderError);
            if (
              await this.#maybeEvict(
                affinityKey,
                'visit file extract',
                renderError,
              )
            ) {
              poolInfo.evicted = true;
            }
            extractResponse = {
              id: url,
              nonce: fileCapture.nonce ?? captureOptions.expectedNonce!,
              status: 'error',
              searchDoc: null,
              deps: renderError.error.deps ?? [],
              error: renderError,
            };
          }
        }
        // The merge always runs so the pass drains the page's console-error
        // buffer, but only a produced error is assigned: an unconditional
        // assignment would plant an `error: undefined` own-key, making a
        // standalone extract deep-unequal to a fused one that carries no
        // error key at all.
        let mergedExtractError = this.#mergeConsoleErrors(
          pageId,
          extractResponse.error,
        );
        if (mergedExtractError) {
          extractResponse.error = mergedExtractError;
        }
        response.fileExtract = extractResponse;
        if (poolInfo.evicted) {
          response.pageUnusableError =
            extractResponse.error ?? response.pageUnusableError;
          return 'short-circuit';
        }
        return 'ok';
      };

      // ── fileExtract pass ───────────────────────────────────────────────
      if (requested.fileExtract) {
        if ((await runFileExtractPass()) === 'short-circuit') {
          return await this.#finalizeVisit(
            page,
            response,
            pageId,
            renderStart,
            launchMs,
            waits,
            poolInfo,
            affinityKey,
          );
        }
      }

      // ── cardRender pass ────────────────────────────────────────────────
      throwIfAborted(signal, 'rendering');
      if (requested.cardRender) {
        // Stash the card's stored source for the render route's model hook,
        // the way the fileRender pass below stashes its file data. A caller
        // that already read these bytes sends them along, and the card branch
        // builds its model from them instead of fetching the instance's source
        // back out of the realm — a round-trip that crosses the public balancer
        // from here. The visit's URL rides along so the route can confirm the
        // stash names the card it is rendering: a tab serves many cards, and a
        // mismatch has to fall back to the fetch rather than render another
        // card's document. No stash means the route fetches, which is how an
        // on-demand render of a live card still works.
        if (cardSource) {
          await abortable(signal, () =>
            page.evaluate(
              (data) => {
                (globalThis as any).__boxelCardRenderData = data;
              },
              { ...cardSource, url },
            ),
          );
          didStashCardRenderData = true;
        }
        let cardOptions = optionsForPass(
          fusedIndexPass ? 'fusedIndex' : 'cardRender',
        );
        let serializedOptions = serializeRenderRouteOptions(cardOptions);
        let optionsSegment = encodeURIComponent(serializedOptions);
        let nonce = String(++this.#nonce);
        let captureOptions: CaptureOptions = {
          expectedId: url.replace(/\.json$/i, ''),
          expectedNonce: nonce,
          simulateTimeoutMs: opts?.simulateTimeoutMs,
          timeoutMs: opts?.timeoutMs,
          renderStartedAt: renderStart,
        };
        if (runHtmlSteps) {
          reproduceLog.debug(
            `manually visit prerendered url ${url} at: ${this.#boxelHostURL}/render/${encodeURIComponent(url)}/${nonce}/${optionsSegment}/html/isolated/0 (with sessions from \`boxel realm-server render-token\`)`,
          );
        }

        let cardError: RenderError | undefined;
        let cardShortCircuit = false;
        let isolatedHTML: string | null = null;
        let iconHTML: string | null = null;
        let capturedDeps: string[] | null = null;
        let applyStepError = (stepError: RenderError, evicted: boolean) => {
          cardError = cardError ?? stepError;
          markTimeout(stepError);
          if (evicted) {
            poolInfo.evicted = true;
            cardShortCircuit = true;
          }
          if (this.#isAuthError(cardError)) {
            cardShortCircuit = true;
          }
        };
        let runTimedStep = async <T>(
          step: string,
          fn: () => Promise<T | RenderError>,
          format?: string,
          indexRoute?: string,
        ): Promise<T | undefined> => {
          if (cardShortCircuit) {
            return;
          }
          let stepStart = Date.now();
          let stepResult = await this.#step(affinityKey, step, () =>
            withTimeout(
              page,
              url,
              fn,
              opts?.timeoutMs,
              this.#profileContext(affinityKey, url, step, jobId),
              signal,
            ),
          );
          let elapsed = Date.now() - stepStart;
          if (format) {
            recordFormatMs('card', format, elapsed);
          }
          if (indexRoute) {
            recordIndexRouteMs('card', indexRoute, elapsed);
          }
          if (stepResult.ok) {
            return stepResult.value as T;
          }
          applyStepError(stepResult.error, stepResult.evicted);
          return;
        };

        let emptyMeta: PrerenderMeta = {
          serialized: null,
          searchDoc: null,
          displayNames: null,
          deps: null,
          types: null,
        };
        let meta: PrerenderMeta = emptyMeta;

        if (runHtmlSteps) {
          let isolatedStart = Date.now();
          let isolatedResult = await withTimeout(
            page,
            url,
            async () => {
              await transitionTo(
                page,
                'render.html',
                url,
                nonce,
                serializedOptions,
                'isolated',
                '0',
              );
              return await renderHTML(page, 'isolated', 0, captureOptions);
            },
            opts?.timeoutMs,
            this.#profileContext(affinityKey, url, 'card isolated/0', jobId),
            signal,
          );
          recordFormatMs('card', 'isolated', Date.now() - isolatedStart);
          if (isRenderError(isolatedResult)) {
            cardShortCircuit = true;
            let renderError = isolatedResult as RenderError;
            let evicted = await this.#maybeEvict(
              affinityKey,
              'visit card isolated render',
              renderError,
            );
            applyStepError(renderError, evicted);
          } else {
            isolatedHTML = isolatedResult as string;
          }
          if (!cardShortCircuit) {
            // The render route publishes the settle-time dependency snapshot
            // (unresolved form) on a global; read it here so the visit reports
            // what the HTML rendering pulled in, scoped CSS included, which
            // render.meta leaves out of its deps. A prerender-html visit runs
            // no render.meta, and the indexing job unions these deps with the
            // index visit's.
            capturedDeps = await abortable(signal, () =>
              this.#readCapturedDeps(page),
            );
          }
        } else {
          // An index visit never touches the html route, so render.meta is
          // its entry into the render app; the icon runs after it as an
          // in-page child transition. Meta goes first because the icon is a
          // pure function of the card's type (`types[0]`, which meta
          // resolves): the job-scoped memo lets the first visit for a type
          // render the icon and every later visit of that type reuse the
          // captured markup, skipping the icon route. On a fused index pass
          // this one transition also returns the file row's extract inside
          // the payload.
          let metaStep = newMetaStepRecord();
          let metaResult = await runTimedStep<FusedIndexMeta>(
            'visit card render.meta',
            async () => {
              let transitionStart = performance.now();
              await transitionToStartingStep(
                page,
                'render.meta',
                url,
                nonce,
                serializedOptions,
              );
              metaStep.stepMs.transition = Math.round(
                performance.now() - transitionStart,
              );
              return await renderMeta(page, captureOptions, {
                startsStep: false,
                record: metaStep,
              });
            },
            undefined,
            'meta',
          );
          recordMetaStep(metaStep);
          if (metaResult !== undefined) {
            // Split the extract off before `meta` is spread into
            // `cardResponse` below — the card row's payload must never
            // carry the file half.
            let { fileExtract: fusedExtract, ...cardMeta } = metaResult;
            meta = cardMeta;
            if (fusedExtract) {
              response.fileExtract = fusedExtract;
            }
          } else {
            // The entry step failed, so the page is showing the error
            // route: a subsequent capture would wait on fresh render
            // output the page can no longer produce and ride out the
            // full render timeout, evicting the tab. Skip the icon —
            // the row is an error row either way. (A card whose meta
            // errors deterministically — e.g. a computed that reads a
            // broken link — takes this path on every visit.)
            cardShortCircuit = true;
          }
          if (!cardShortCircuit) {
            let iconMemo = this.#iconMemoFor(
              affinityKey,
              jobId,
              baseOptions.loaderEpoch,
              batchId,
            );
            let iconTypeKey = meta.types?.[0];
            // A clearCache visit is asked for a pristine render, so it
            // bypasses the memo read; its fresh capture overwrites the
            // entry below.
            let memoizedIconHTML =
              iconMemo && iconTypeKey !== undefined && !baseOptions.clearCache
                ? iconMemo.icons.get(iconTypeKey)
                : undefined;
            if (memoizedIconHTML !== undefined) {
              iconMemo!.hits++;
              iconHTML = memoizedIconHTML;
              log.debug(
                `card icon memo hit type=${iconTypeKey} url=${url} affinity=${affinityKey}`,
              );
            } else {
              let iconResult = await runTimedStep<string>(
                'visit card icon render',
                () => renderIcon(page, captureOptions),
                undefined,
                'icon',
              );
              if (iconResult !== undefined) {
                iconHTML = iconResult;
                if (iconMemo && iconTypeKey !== undefined) {
                  iconMemo.misses++;
                  iconMemo.icons.set(iconTypeKey, iconHTML);
                }
              }
            }
          }
        }

        let typesForAncestors: PrerenderTypes = { types: null };
        let headHTML: string | null = null;
        let atomHTML: string | null = null;
        let embeddedHTML: Record<string, string> | null = null;
        let fittedHTML: Record<string, string> | null = null;
        let markdown: string | null = null;

        if (!cardShortCircuit && runHtmlSteps) {
          const formatSteps: Array<{
            name: string;
            cb: () => Promise<string | RenderError>;
            assign: (v: string) => void;
            // html-route format key for `renderFormatsMs`; the icon step is
            // index-half work and records an `indexRoutesMs` route timing
            // instead of a format one.
            format?: string;
            // index-route key for `indexRoutesMs` (the icon step).
            indexRoute?: string;
          }> = [
            {
              name: 'visit card head render',
              cb: () => renderHTML(page, 'head', 0, captureOptions),
              assign: (v: string) => {
                headHTML = v;
              },
              format: 'head',
            },
            {
              name: 'visit card atom render',
              cb: () => renderHTML(page, 'atom', 0, captureOptions),
              assign: (v: string) => {
                atomHTML = v;
              },
              format: 'atom',
            },
            // The icon belongs to the index half; the fused visit renders it
            // between atom and markdown.
            ...(runIndexSteps
              ? [
                  {
                    name: 'visit card icon render',
                    cb: () => renderIcon(page, captureOptions),
                    assign: (v: string) => {
                      iconHTML = v;
                    },
                    indexRoute: 'icon',
                  },
                ]
              : []),
            {
              name: 'visit card markdown render',
              cb: () => renderHTML(page, 'markdown', 0, captureOptions),
              assign: (v: string) => {
                markdown = v;
              },
              format: 'markdown',
            },
          ];
          for (let step of formatSteps) {
            if (cardShortCircuit) break;
            let v = await runTimedStep<string>(
              step.name,
              step.cb,
              step.format,
              step.indexRoute,
            );
            if (v !== undefined) step.assign(v);
          }
        }

        // The ancestor type chain drives the fitted/embedded format renders.
        // A caller that already holds the chain passes it in (the indexing
        // job forwards the index visit's types); otherwise the lightweight
        // /types route resolves it — just the chain, not the full
        // render.meta (serialized + searchDoc + deps + displayNames), which
        // belongs to the index half.
        if (!cardShortCircuit && runHtmlSteps) {
          if (cardTypes?.length) {
            typesForAncestors = { types: cardTypes };
          } else {
            let typesResult = await runTimedStep<PrerenderTypes>(
              'visit card render.types',
              () => renderTypes(page, captureOptions),
            );
            if (typesResult !== undefined) {
              typesForAncestors = typesResult;
            }
          }
        }

        if (!cardShortCircuit && runHtmlSteps && typesForAncestors.types) {
          const ancestorSteps = [
            {
              name: 'visit card fitted render',
              cb: () =>
                renderAncestors(
                  page,
                  'fitted',
                  typesForAncestors.types!,
                  captureOptions,
                ),
              assign: (v: Record<string, string>) => {
                fittedHTML = v;
              },
              format: 'fitted',
            },
            {
              name: 'visit card embedded render',
              cb: () =>
                renderAncestors(
                  page,
                  'embedded',
                  typesForAncestors.types!,
                  captureOptions,
                ),
              assign: (v: Record<string, string>) => {
                embeddedHTML = v;
              },
              format: 'embedded',
            },
          ];
          for (let step of ancestorSteps) {
            if (cardShortCircuit) break;
            let v = await runTimedStep<Record<string, string>>(
              step.name,
              step.cb,
              step.format,
            );
            if (v !== undefined) step.assign(v);
          }
        }

        // The `hrefTo` links that didn't resolve in the format renders
        // above, which the prerender-html visit stores on the card's row.
        // Read before the captures, whose renders store no HTML. Also read
        // after a format render failed, since the error row needs them
        // most, unless the tab was evicted or timed out and may not answer.
        let unresolvedHostRouteLinks: UnresolvedHostRouteLinkRecords | null =
          null;
        // The cards a search in the card's templates returned, read with
        // the links above.
        let templateSearchResults: TemplateSearchResults | null = null;
        if (
          visitType === 'prerender-html' &&
          !poolInfo.evicted &&
          !poolInfo.timedOut
        ) {
          unresolvedHostRouteLinks = await abortable(signal, () =>
            this.#readUnresolvedHostRouteLinks(page),
          );
          templateSearchResults = await abortable(signal, () =>
            this.#readTemplateSearchResults(page),
          );
        }

        // Declared captures capture on the same warm tab, after the
        // format renders (the hydrated card and its images are already
        // settled and cached). Only the prerender-html half captures — the
        // caller opts in by sending `captures` when it has a MediaCache
        // to persist into.
        let cardCaptures: DeclaredCaptureVisitResult | undefined;
        if (!cardShortCircuit && runHtmlSteps && !runIndexSteps && captures) {
          let { result, escalation } = await this.#declaredCapturesStep({
            page,
            kind: 'instance',
            bucket: 'card',
            captures,
            captureOptions,
            affinityKey,
            url,
            jobId,
            timeoutMs: opts?.timeoutMs,
            signal,
            recordStepMs: (ms) => recordFormatMs('card', 'captures', ms),
          });
          cardCaptures = result;
          if (escalation) {
            applyStepError(escalation.error, escalation.evicted);
          }
        }

        if (runHtmlSteps && !cardShortCircuit) {
          // The settle-time deps snapshot read after the isolated render
          // predates the renders above. What only another format reads (a
          // linked card that only the fitted template shows), and a
          // capture-only component's loads (linked cards, their images),
          // land in the tracker during those renders. Re-snapshot now so
          // those loads fan into the row's deps and edits to that data
          // render the row again. Best-effort like the initial read: a null
          // refresh (stale host build, dead page) keeps the settle-time
          // deps.
          let refreshedDeps = await abortable(signal, () =>
            this.#refreshCapturedDeps(page),
          );
          if (refreshedDeps) {
            capturedDeps = [
              ...new Set([...(capturedDeps ?? []), ...refreshedDeps]),
            ].sort();
          }
        }

        // The fused visit runs meta last, after the format renders above
        // marked the linksTo / linksToMany fields they read as "used"; the
        // index visit ran meta as its entry instead.
        if (!cardShortCircuit && runIndexSteps && runHtmlSteps) {
          let metaStep = newMetaStepRecord();
          let finalMetaResult = await runTimedStep<PrerenderMeta>(
            'visit card render.meta',
            () => renderMeta(page, captureOptions, { record: metaStep }),
            undefined,
            'meta',
          );
          recordMetaStep(metaStep);
          if (finalMetaResult !== undefined) {
            meta = finalMetaResult;
          }
        }

        let cardResponse: RenderResponse = {
          ...(meta as PrerenderMeta),
          // A fused visit reports both halves' deps: the meta step's and the
          // HTML renders'.
          ...(capturedDeps
            ? {
                deps: [...new Set([...(meta.deps ?? []), ...capturedDeps])],
              }
            : {}),
          ...(cardError ? { error: cardError } : {}),
          ...(cardCaptures ? { captures: cardCaptures } : {}),
          ...(unresolvedHostRouteLinks?.links.length
            ? { unresolvedHostRouteLinks: unresolvedHostRouteLinks.links }
            : {}),
          ...(unresolvedHostRouteLinks?.dropped
            ? {
                unresolvedHostRouteLinksDropped:
                  unresolvedHostRouteLinks.dropped,
              }
            : {}),
          ...(templateSearchResults?.ids.length
            ? { templateSearchResults }
            : {}),
          iconHTML,
          isolatedHTML,
          headHTML,
          atomHTML,
          embeddedHTML,
          fittedHTML,
          markdown,
        };
        cardResponse.error = this.#mergeConsoleErrors(
          pageId,
          cardResponse.error,
        );
        response.card = cardResponse;
        if (poolInfo.evicted) {
          response.pageUnusableError =
            cardResponse.error ?? response.pageUnusableError;
          return await this.#finalizeVisit(
            page,
            response,
            pageId,
            renderStart,
            launchMs,
            waits,
            poolInfo,
            affinityKey,
          );
        }

        // ── fused-extract fallback ─────────────────────────────────────
        // A fused index pass carries the file extract inside render.meta,
        // so a card render error leaves the file half missing. The page is
        // still operational here — the eviction path returned above, and
        // eviction is reserved for errors that wedge the Ember run loop
        // (the window-level trap in the host's render route); a route-level
        // card error leaves the page fully able to serve transitions. A
        // broken card must still yield a good file row, so run the
        // standalone extract transition. On the eviction path no fallback
        // is possible (nothing can run on an unusable page), so the file
        // half is absent for that attempt and the indexer gives the file
        // row the page's error instead (`routeIndexVisitResult`). Auth
        // failure is the other exception: the extract would hit the same
        // wall, so mirror the card error onto the file half and end the
        // visit — the same short-circuit a standalone extract pass takes on
        // auth failure.
        if (fusedIndexPass && !response.fileExtract) {
          if (cardError && this.#isAuthError(cardError)) {
            response.fileExtract = {
              id: url,
              nonce,
              status: 'error',
              searchDoc: null,
              deps: cardError.error.deps ?? [],
              error: cardError,
            };
            return await this.#finalizeVisit(
              page,
              response,
              pageId,
              renderStart,
              launchMs,
              waits,
              poolInfo,
              affinityKey,
            );
          }
          if ((await runFileExtractPass()) === 'short-circuit') {
            return await this.#finalizeVisit(
              page,
              response,
              pageId,
              renderStart,
              launchMs,
              waits,
              poolInfo,
              affinityKey,
            );
          }
        }
      }

      // ── fileRender pass ────────────────────────────────────────────────
      throwIfAborted(signal, 'rendering');
      if (requested.fileRender) {
        // If fileExtract ran earlier in this visit and produced a resource,
        // use it to populate fileData/types so the caller doesn't need to
        // thread extract output back through a second round-trip.
        let effectiveFileData =
          fileData ??
          (response.fileExtract?.resource && baseOptions.fileDefCodeRef
            ? {
                resource: response.fileExtract.resource,
                fileDefCodeRef: baseOptions.fileDefCodeRef,
              }
            : undefined);
        let effectiveTypes = types ?? response.fileExtract?.types ?? undefined;
        if (!effectiveFileData) {
          // Without fileData we can't populate the host route's model. Mark the
          // sub-response accordingly rather than throwing so the other passes'
          // results remain usable. When the extract failed, its error is why
          // there is none, and says whether the failure is transient; otherwise
          // this is a caller error.
          let extractError =
            response.fileExtract?.status === 'error'
              ? response.fileExtract.error
              : undefined;
          response.fileRender = {
            isolatedHTML: null,
            headHTML: null,
            atomHTML: null,
            embeddedHTML: null,
            fittedHTML: null,
            iconHTML: null,
            markdown: null,
            error: {
              type: 'file-error',
              error: extractError?.error ?? {
                message:
                  'prerenderVisit requested fileRender pass without fileData (and fileExtract did not supply a resource)',
                status: 500,
                additionalErrors: null,
              },
            },
          };
        } else {
          let fileOptions: RenderRouteOptions = {
            ...optionsForPass('fileRender'),
            fileDefCodeRef: effectiveFileData.fileDefCodeRef,
          };
          let serializedOptions = serializeRenderRouteOptions(fileOptions);
          let nonce = String(++this.#nonce);
          let captureOptions: CaptureOptions = {
            expectedId: url,
            expectedNonce: nonce,
            simulateTimeoutMs: opts?.simulateTimeoutMs,
            timeoutMs: opts?.timeoutMs,
            renderStartedAt: renderStart,
          };

          // The index visit's only page work for a file is its icon, which
          // is a pure function of the file's type (`effectiveTypes[0]`,
          // resolved by the extract pass): on a memo hit the pass touches
          // the page not at all — including the file-data stash, which only
          // the render routes consume. A clearCache visit bypasses the memo
          // read (see the card pass).
          let iconMemo = runHtmlSteps
            ? undefined
            : this.#iconMemoFor(
                affinityKey,
                jobId,
                baseOptions.loaderEpoch,
                batchId,
              );
          let iconTypeKey = effectiveTypes?.[0];
          let memoizedIconHTML =
            iconMemo && iconTypeKey !== undefined && !baseOptions.clearCache
              ? iconMemo.icons.get(iconTypeKey)
              : undefined;

          if (memoizedIconHTML === undefined) {
            // stash file data for the render route model hook to consume,
            // with the visit's realm alongside — a file render has no
            // response header to learn its realm from (the card branch reads
            // x-boxel-realm-url off the card GET), and the route needs it to
            // compose declaration-derived capture URLs.
            await abortable(signal, () =>
              page.evaluate(
                (data) => {
                  (globalThis as any).__boxelFileRenderData = data;
                },
                { ...effectiveFileData, realmURL: realm },
              ),
            );
            didStashFileRenderData = true;
          }

          let fileError: RenderError | undefined;
          let fileShortCircuit = false;
          let isolatedHTML: string | null = null;
          let headHTML: string | null = null;
          let atomHTML: string | null = null;
          let iconHTML: string | null = null;
          let embeddedHTML: Record<string, string> | null = null;
          let fittedHTML: Record<string, string> | null = null;
          let markdown: string | null = null;

          let applyStepError = (stepError: RenderError, evicted: boolean) => {
            fileError = fileError ?? stepError;
            markTimeout(stepError);
            if (evicted) {
              poolInfo.evicted = true;
              fileShortCircuit = true;
            }
            if (this.#isAuthError(fileError)) {
              fileShortCircuit = true;
            }
          };

          if (runHtmlSteps) {
            let isolatedStart = Date.now();
            let isolatedResult = await withTimeout(
              page,
              url,
              async () => {
                await transitionTo(
                  page,
                  'render.html',
                  url,
                  nonce,
                  serializedOptions,
                  'isolated',
                  '0',
                );
                return await captureResult(page, 'innerHTML', captureOptions);
              },
              opts?.timeoutMs,
              this.#profileContext(affinityKey, url, 'file isolated/0', jobId),
              signal,
            );
            recordFormatMs('file', 'isolated', Date.now() - isolatedStart);
            if (isRenderError(isolatedResult)) {
              let renderError = isolatedResult as RenderError;
              let evicted = await this.#maybeEvict(
                affinityKey,
                'visit file isolated render',
                renderError,
              );
              applyStepError(renderError, evicted);
            } else {
              let capture = isolatedResult as RenderCapture;
              if (capture.status === 'ready') {
                isolatedHTML = capture.value;
              } else {
                let capErr = this.#captureToError(capture);
                let evicted = await this.#maybeEvict(
                  affinityKey,
                  'visit file isolated render',
                  capErr,
                );
                if (capErr) {
                  applyStepError(capErr, evicted);
                }
              }
            }
          } else if (memoizedIconHTML !== undefined) {
            iconMemo!.hits++;
            iconHTML = memoizedIconHTML;
            log.debug(
              `file icon memo hit type=${iconTypeKey} url=${url} affinity=${affinityKey}`,
            );
          } else {
            // The file's icon belongs to the index half, and an index visit
            // never touches the html route — so the icon render is its entry
            // into the render app for this file.
            let iconStart = Date.now();
            let iconResult = await withTimeout(
              page,
              url,
              async () => {
                await transitionTo(
                  page,
                  'render.icon',
                  url,
                  nonce,
                  serializedOptions,
                );
                return await renderIcon(page, captureOptions);
              },
              opts?.timeoutMs,
              this.#profileContext(affinityKey, url, 'file icon', jobId),
              signal,
            );
            recordIndexRouteMs('file', 'icon', Date.now() - iconStart);
            if (isRenderError(iconResult)) {
              let renderError = iconResult as RenderError;
              let evicted = await this.#maybeEvict(
                affinityKey,
                'visit file icon render',
                renderError,
              );
              applyStepError(renderError, evicted);
            } else {
              iconHTML = iconResult as string;
              if (iconMemo && iconTypeKey !== undefined) {
                iconMemo.misses++;
                iconMemo.icons.set(iconTypeKey, iconHTML);
              }
            }
          }

          if (!fileShortCircuit && runHtmlSteps) {
            let headStart = Date.now();
            let headHTMLResult = await this.#step(
              affinityKey,
              'visit file head render',
              () =>
                withTimeout(
                  page,
                  url,
                  () => renderHTML(page, 'head', 0, captureOptions),
                  opts?.timeoutMs,
                  this.#profileContext(affinityKey, url, 'file head/0', jobId),
                  signal,
                ),
            );
            recordFormatMs('file', 'head', Date.now() - headStart);
            if (headHTMLResult.ok) {
              headHTML = headHTMLResult.value as string;
            } else {
              applyStepError(headHTMLResult.error, headHTMLResult.evicted);
            }
          }

          if (!fileShortCircuit && runHtmlSteps) {
            let steps: Array<{
              name: string;
              cb: () => Promise<string | Record<string, string> | RenderError>;
              assign: (value: string | Record<string, string>) => void;
              // html-route format key for `renderFormatsMs`; the icon step
              // is index-half work and records an `indexRoutesMs` route
              // timing instead of a format one.
              format?: string;
              // index-route key for `indexRoutesMs` (the icon step).
              indexRoute?: string;
            }> = [];

            if (effectiveTypes && effectiveTypes.length > 0) {
              steps.push(
                {
                  name: 'visit file fitted render',
                  cb: () =>
                    renderAncestors(
                      page,
                      'fitted',
                      effectiveTypes!,
                      captureOptions,
                    ),
                  assign: (v) => {
                    fittedHTML = v as Record<string, string>;
                  },
                  format: 'fitted',
                },
                {
                  name: 'visit file embedded render',
                  cb: () =>
                    renderAncestors(
                      page,
                      'embedded',
                      effectiveTypes!,
                      captureOptions,
                    ),
                  assign: (v) => {
                    embeddedHTML = v as Record<string, string>;
                  },
                  format: 'embedded',
                },
              );
            }

            steps.push({
              name: 'visit file atom render',
              cb: () => renderHTML(page, 'atom', 0, captureOptions),
              assign: (v) => {
                atomHTML = v as string;
              },
              format: 'atom',
            });
            if (runIndexSteps) {
              // The icon belongs to the index half; the fused visit renders
              // it between atom and markdown.
              steps.push({
                name: 'visit file icon render',
                cb: () => renderIcon(page, captureOptions),
                assign: (v) => {
                  iconHTML = v as string;
                },
                indexRoute: 'icon',
              });
            }
            steps.push({
              name: 'visit file markdown render',
              cb: () => renderHTML(page, 'markdown', 0, captureOptions),
              assign: (v) => {
                markdown = v as string;
              },
              format: 'markdown',
            });

            for (let step of steps) {
              if (fileShortCircuit) break;
              let stepStart = Date.now();
              let res = await this.#step(affinityKey, step.name, () =>
                withTimeout(
                  page,
                  url,
                  step.cb,
                  opts?.timeoutMs,
                  this.#profileContext(affinityKey, url, step.name, jobId),
                  signal,
                ),
              );
              let elapsed = Date.now() - stepStart;
              if (step.format) {
                recordFormatMs('file', step.format, elapsed);
              }
              if (step.indexRoute) {
                recordIndexRouteMs('file', step.indexRoute, elapsed);
              }
              if (res.ok) {
                step.assign(res.value);
              } else {
                applyStepError(res.error, res.evicted);
                if (fileShortCircuit) break;
              }
            }
          }

          // The file rendering's declared captures, mirroring the card
          // pass's capture step above: same warm tab, after the file's format
          // renders, and only when the caller can persist the bytes. The
          // render.captures roster and render.capture captures read the
          // parent render model's instance, which the fileRender transitions
          // above have set to the hydrated FileDef — so the roster here is
          // the file family's `static captures`, not the card's.
          //
          // Unlike the card half, no `#refreshCapturedDeps` follows these
          // captures — deliberately: a file row's deps are the extract
          // pass's, and a poster component decodes the file itself, which is
          // already the row. The cost falls on any family whose capture-only
          // component loads *linked* data: those loads never fan into the
          // file row's deps, so edits to that data won't invalidate the
          // capture. A family like that needs this gate to grow the card
          // half's re-snapshot before it can rely on recapture.
          let fileCaptures: DeclaredCaptureVisitResult | undefined;
          if (!fileShortCircuit && runHtmlSteps && !runIndexSteps && captures) {
            let { result, escalation } = await this.#declaredCapturesStep({
              page,
              kind: 'file',
              bucket: 'file',
              captures,
              captureOptions,
              affinityKey,
              url,
              jobId,
              timeoutMs: opts?.timeoutMs,
              signal,
              recordStepMs: (ms) => recordFormatMs('file', 'captures', ms),
            });
            fileCaptures = result;
            if (escalation) {
              applyStepError(escalation.error, escalation.evicted);
            }
          }

          let fileResponse: FileRenderResponse = {
            ...(fileError ? { error: fileError } : {}),
            ...(fileCaptures ? { captures: fileCaptures } : {}),
            iconHTML,
            isolatedHTML,
            headHTML,
            atomHTML,
            embeddedHTML,
            fittedHTML,
            markdown,
          };
          fileResponse.error = this.#mergeConsoleErrors(
            pageId,
            fileResponse.error,
          );
          response.fileRender = fileResponse;
          if (poolInfo.evicted) {
            response.pageUnusableError =
              fileResponse.error ?? response.pageUnusableError;
          }
        }
      }

      return await this.#finalizeVisit(
        page,
        response,
        pageId,
        renderStart,
        launchMs,
        waits,
        poolInfo,
        affinityKey,
      );
    } catch (e) {
      threw = true;
      throw e;
    } finally {
      // Before `release()`, so the slot this visit frees is handed out under
      // the realm's new cap. A visit that threw was cancelled or failed
      // before it rendered, and a tab that stopped answering was pegged by
      // the card it rendered. Neither says how loaded the realm server is.
      if (fileAdmissionGeneration !== undefined) {
        if (poolInfo.timedOut) {
          if (!timedOutOnWedgedTab) {
            this.#pagePool.recordVisitOutcome(
              affinityKey,
              'timed-out',
              fileAdmissionGeneration,
            );
          }
        } else if (!threw) {
          this.#pagePool.recordVisitOutcome(
            affinityKey,
            'in-time',
            fileAdmissionGeneration,
          );
        }
      }
      // An evicted tab never renders again, so its stash goes with it. Skip
      // the evaluate there: eviction is how a render timeout ends, and a tab
      // that timed out is exactly the one whose renderer may not answer it.
      // Skip it too when the post-render reset is on: the reset clears the
      // stashes inside its own budget, and a tab whose reset didn't land is
      // retired and pinned, so an evaluate here would only wait on it.
      if (
        (didStashFileRenderData || didStashCardRenderData) &&
        !poolInfo.evicted &&
        this.#postRenderResetMs <= 0
      ) {
        // The stash only matters to a page that will render again, and
        // against a wedged page this evaluate can hang until the
        // protocol timeout — so race it against the signal and swallow
        // the cancellation: a cancelled visit's page is about to be
        // disposed, and holding up `release()` (and the disposal
        // behind it) for cosmetic cleanup would pin the affinity for
        // exactly the window this cancellation exists to reclaim.
        await abortable(signal, () =>
          page
            .evaluate(() => {
              delete (globalThis as any).__boxelFileRenderData;
              delete (globalThis as any).__boxelCardRenderData;
            })
            .catch(() => {
              /* best-effort cleanup */
            }),
        ).catch(() => {
          /* caller gone — the page is being disposed, stash and all */
        });
      }
      release();
    }
  }

  // Awaited by every return path inside the visit's `try`, so the memory
  // reading and the post-render reset finish on a tab this visit still
  // holds: the `finally` that releases it runs only after.
  async #finalizeVisit(
    page: Page,
    response: RenderVisitResponse,
    pageId: string,
    renderStart: number,
    launchMs: number,
    waits: LaunchWaits,
    poolInfo: PoolInfo,
    affinityKey: string,
  ): Promise<{
    response: RenderVisitResponse;
    timings: Timings;
    pool: PoolInfo;
    memory: VisitMemory;
  }> {
    if (response.pageUnusableError) {
      response.pageUnusableError = this.#mergeConsoleErrors(
        pageId,
        response.pageUnusableError,
      );
    }
    // Taken before the memory reading, which is not part of the render.
    let renderMs = Date.now() - renderStart;
    let memory = await readVisitMemory(page, {
      // A tab that timed out stopped answering, and an evicted one is gone;
      // neither can report its own heap, while `/proc` still can.
      includeTab: !poolInfo.timedOut && !poolInfo.evicted,
    });
    // Last, after every read of the rendered page, including the heap above.
    let resetMs = poolInfo.evicted
      ? undefined
      : await this.#resetRenderedTab(page, affinityKey, pageId);
    return {
      response,
      timings: {
        launchMs,
        renderMs,
        waits,
        ...(resetMs !== undefined ? { resetMs } : {}),
      },
      pool: poolInfo,
      memory,
    };
  }

  shouldRetryWithClearCache(
    response:
      | RenderResponse
      | ModuleRenderResponse
      | FileExtractResponse
      | FileRenderResponse,
  ): readonly string[] | undefined {
    let renderError = response.error?.error;
    if (!renderError) {
      return undefined;
    }
    let parts = [renderError.message, renderError.stack].filter(
      (part): part is string => typeof part === 'string' && part.length > 0,
    );
    if (parts.length === 0) {
      return undefined;
    }
    let haystack = parts.join('\n');
    for (let signature of CLEAR_CACHE_RETRY_SIGNATURES) {
      if (signature.every((fragment) => haystack.includes(fragment))) {
        return signature;
      }
    }
    return undefined;
  }

  // The host chunk a render failed to import, if its error says one failed —
  // see HOST_CHUNK_IMPORT_FAILURE_RE. The chunk's URL when the error names it,
  // or the matched message when it does not.
  failedHostChunkImport(
    renderError: RenderError | undefined,
  ): string | undefined {
    return failedHostChunkImportIn(renderError);
  }

  // The failed fetch a capture's error reports, if that is why it failed:
  // Chrome's network-layer failure, from a bare `fetch()`
  // (`TypeError: Failed to fetch`) — the realm's `_info`, the card's
  // document, a card module — or a host chunk's native import (see
  // HOST_CHUNK_IMPORT_FAILURE_RE). Such a failure says the connection
  // dropped, not that the card is broken, so the capture is worth another
  // attempt. It comes back `unusable` when it evicted the tab and `error`
  // when the render caught it. The capture's own failures — a target that
  // matches nothing, a page cap — and a request the server answered with an
  // error status never name one (see FETCH_FAILURE_RE). A capture that ran out
  // of time is not retried either: its time is spent.
  captureFetchFailure(result: {
    response: CapturePrerenderResponse;
    pool: PoolInfo;
  }): string | undefined {
    let { response, pool } = result;
    if (response.status === 'ready' || pool.timedOut) {
      return undefined;
    }
    let message = response.error ?? '';
    return FETCH_FAILURE_RE.test(message) ? message : undefined;
  }

  // The failed fetch a module render's error reports, if that is why it
  // failed: Chrome's network-layer failure for the module's source, for a
  // module it imports, or for the HEAD request that reads the module's
  // timestamps, or a host chunk whose failed import evicted the tab. A chunk
  // named only by the tab's console errors is not why the render failed, and
  // didn't evict the tab.
  //
  // Such a failure usually says the connection dropped, but Chrome words a
  // CORS refusal, a hostname that doesn't resolve and an unsupported URL
  // scheme the same way, so a module that imports from such a URL matches on
  // every render. `TRANSIENT_MODULE_FAILURE_LIMIT` bounds how long a
  // definition lookup reads that as transient.
  moduleFetchFailure(result: {
    response: ModuleRenderResponse;
    pool: PoolInfo;
  }): string | undefined {
    let { response, pool } = result;
    if (response.status === 'ready') {
      return undefined;
    }
    let message = response.error?.error.message ?? '';
    if (FETCH_FAILURE_RE.test(message)) {
      return message;
    }
    let failedChunk = pool.evicted
      ? this.failedHostChunkImport(response.error)
      : undefined;
    return failedChunk && `host chunk ${failedChunk}`;
  }

  #isAuthError(err?: RenderError): boolean {
    let status = Number(err?.error?.status);
    return status === 401 || status === 403;
  }

  // Settle-time runtime-dependency snapshot the render route publishes on
  // `globalThis.__boxelRenderCapturedDeps` (already in unresolved/prefix
  // form). Best-effort: a page that died mid-read reports null rather than
  // failing the visit.
  async #readCapturedDeps(page: Page): Promise<string[] | null> {
    try {
      let deps = await page.evaluate(
        () =>
          (globalThis as { __boxelRenderCapturedDeps?: unknown })
            .__boxelRenderCapturedDeps ?? null,
      );
      if (!Array.isArray(deps)) {
        return null;
      }
      return deps.filter((dep): dep is string => typeof dep === 'string');
    } catch (_e) {
      return null;
    }
  }

  // The links that didn't resolve, which the host's link service records on
  // a page global while the card renders. Best-effort like
  // #readCapturedDeps: a page that died mid-read, or a host build that
  // predates the record, reports null. Only well-formed entries are kept,
  // and no more than the host keeps.
  async #readUnresolvedHostRouteLinks(
    page: Page,
  ): Promise<UnresolvedHostRouteLinkRecords | null> {
    try {
      let record = (await page.evaluate((name: string) => {
        let value = (globalThis as Record<string, unknown>)[name] as
          | { links?: unknown; dropped?: unknown }
          | undefined;
        return value ? { links: value.links, dropped: value.dropped } : null;
      }, UNRESOLVED_HOST_ROUTE_LINKS_GLOBAL)) as {
        links?: unknown;
        dropped?: unknown;
      } | null;
      if (!record || !Array.isArray(record.links)) {
        return null;
      }
      let links = record.links
        .filter(
          (entry): entry is UnresolvedHostRouteLinkRecord =>
            entry !== null &&
            typeof entry === 'object' &&
            typeof entry.form === 'string' &&
            typeof entry.target === 'string' &&
            typeof entry.reason === 'string' &&
            typeof entry.realmURL === 'string' &&
            Array.isArray(entry.formats),
        )
        .slice(0, MAX_UNRESOLVED_HOST_ROUTE_LINK_RECORDS);
      let dropped =
        typeof record.dropped === 'number' && record.dropped > 0
          ? record.dropped
          : 0;
      return { links, dropped };
    } catch (_e) {
      return null;
    }
  }

  // The record of the cards a search in the card's templates returned
  // (`TemplateSearchResults`). Best-effort: null when the host build has no
  // record or the page died mid-call.
  async #readTemplateSearchResults(
    page: Page,
  ): Promise<TemplateSearchResults | null> {
    try {
      let record = (await page.evaluate((name: string) => {
        let value = (globalThis as Record<string, unknown>)[name] as
          | { ids?: unknown; truncated?: unknown }
          | undefined;
        return value ? { ids: value.ids, truncated: value.truncated } : null;
      }, TEMPLATE_SEARCH_RESULTS_GLOBAL)) as {
        ids?: unknown;
        truncated?: unknown;
      } | null;
      if (!record || !Array.isArray(record.ids)) {
        return null;
      }
      let ids = record.ids.filter(
        (id): id is RealmResourceIdentifier => typeof id === 'string',
      );
      return {
        ids: ids.slice(0, MAX_TEMPLATE_SEARCH_RESULTS),
        truncated:
          record.truncated === true || ids.length > MAX_TEMPLATE_SEARCH_RESULTS,
      };
    } catch (_e) {
      return null;
    }
  }

  // Post-settle re-snapshot via the render route's refresh hook: the card's
  // tracking session accumulates through child-route renders (the other
  // formats, capture-only capture components), so a late snapshot is a
  // superset of the settle-time one. Best-effort like #readCapturedDeps; null when the hook
  // is absent (stale host build) or the page died mid-call.
  async #refreshCapturedDeps(page: Page): Promise<string[] | null> {
    try {
      let deps = await page.evaluate(() =>
        (globalThis as { __boxelRenderRefreshCapturedDeps?: unknown })
          .__boxelRenderRefreshCapturedDeps instanceof Function
          ? (
              globalThis as unknown as {
                __boxelRenderRefreshCapturedDeps: () => unknown;
              }
            ).__boxelRenderRefreshCapturedDeps()
          : null,
      );
      if (!Array.isArray(deps)) {
        return null;
      }
      return deps.filter((dep): dep is string => typeof dep === 'string');
    } catch (_e) {
      return null;
    }
  }

  async #step<T>(
    affinityKey: string,
    step: string,
    fn: () => Promise<T | RenderError>,
  ): Promise<
    { ok: true; value: T } | { ok: false; error: RenderError; evicted: boolean }
  > {
    log.debug(`prerender step start affinity=${affinityKey} step=${step}`);
    let r = await fn();
    if (isRenderError(r)) {
      let evicted = await this.#maybeEvict(affinityKey, step, r as RenderError);
      log.debug(
        `prerender step error affinity=${affinityKey} step=${step} status=${
          (r as RenderError).error?.status
        } title=${(r as RenderError).error?.title} evicted=${evicted}`,
      );
      return { ok: false, error: r as RenderError, evicted };
    }
    log.debug(`prerender step done affinity=${affinityKey} step=${step}`);
    return { ok: true, value: r as T };
  }

  // One rendering's declared-capture step, shared by the card and
  // file passes: runs the capture against the pass's settled page and
  // normalizes a step failure into the all-slots-errored result — a failed
  // capture is an absent capture, never an errored row (the broken-links
  // model). Only an eviction or an auth failure comes back as an escalation
  // for the caller to fold into its pass error, since the page is then
  // unusable for anyone.
  async #declaredCapturesStep({
    page,
    kind,
    bucket,
    captures,
    captureOptions,
    affinityKey,
    url,
    jobId,
    timeoutMs,
    signal,
    recordStepMs,
  }: {
    page: Page;
    kind: 'instance' | 'file';
    bucket: 'card' | 'file';
    captures: DeclaredCaptureVisitArgs;
    captureOptions: CaptureOptions;
    affinityKey: string;
    url: string;
    jobId?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    recordStepMs: (ms: number) => void;
  }): Promise<{
    result: DeclaredCaptureVisitResult;
    escalation?: { error: RenderError; evicted: boolean };
  }> {
    let label = `visit ${bucket} declared captures`;
    let stepStart = Date.now();
    let stepResult = await this.#step(affinityKey, label, () =>
      withTimeout(
        page,
        url,
        () => captureDeclared(page, captures, kind, captureOptions),
        timeoutMs,
        this.#profileContext(affinityKey, url, label, jobId),
        signal,
      ),
    );
    let stepMs = Date.now() - stepStart;
    recordStepMs(stepMs);
    if (!stepResult.ok) {
      return {
        result: {
          entries: [],
          errors: [
            {
              name: '*',
              message:
                stepResult.error.error?.message ?? 'declared capture failed',
              // The step failed as a unit, so this is the whole step's
              // elapsed time, not one slot's share.
              captureMs: stepMs,
            },
          ],
        },
        ...(stepResult.evicted || this.#isAuthError(stepResult.error)
          ? {
              escalation: {
                error: stepResult.error,
                evicted: stepResult.evicted,
              },
            }
          : {}),
      };
    }
    return { result: stepResult.value as DeclaredCaptureVisitResult };
  }

  // A capture that failed a fetch, or whose tab came back unusable, reports
  // only the render error's message to its caller — for a network failure,
  // often a bare `Failed to fetch` that names neither the URL nor the
  // cause. Log what the tab saw during this render: the render error's
  // stack, the console errors, and each network-layer failure with its
  // `net::ERR_*` detail.
  #logFailedCapture({
    isUnusable,
    url,
    pageId,
    page,
    renderError,
    renderStart,
  }: {
    isUnusable: boolean;
    url: string;
    pageId: string;
    page: Page;
    renderError: RenderError;
    renderStart: number;
  }) {
    try {
      let consoleErrors = this.#pagePool
        .takeConsoleErrors(pageId)
        .map((entry) => this.#formatConsoleError(entry));
      let failedRequests = getFailedNetworkRequests(page, renderStart);
      log.error(
        `capture of ${url} ${
          isUnusable ? 'left its tab unusable' : 'failed a fetch'
        } after ${
          Date.now() - renderStart
        }ms: ${renderError.error?.title ?? ''}: ${
          renderError.error?.message ?? ''
        }; stack=${JSON.stringify(
          renderError.error?.stack ?? null,
        )} consoleErrors=${JSON.stringify(
          consoleErrors,
        )} failedRequests=${JSON.stringify(failedRequests)}`,
      );
    } catch (e) {
      log.warn(
        `could not gather diagnostics for the failed capture of ${url}:`,
        e,
      );
    }
  }

  #captureToError(capture: RenderCapture): RenderError | undefined {
    if (capture.status === 'error' || capture.status === 'unusable') {
      let parsed: RenderError | undefined;
      try {
        parsed = JSON.parse(capture.value);
      } catch (_e) {
        parsed = {
          type: 'instance-error',
          error: {
            status: 500,
            title: 'Render capture parse error',
            message: `Error during prerendering: "${capture.value}"`,
            additionalErrors: null,
          },
        } as RenderError;
      }
      if (parsed) {
        let parsedType = (parsed as { type?: string }).type;
        if (parsedType === 'error') {
          parsed.type = 'instance-error';
        }
        return {
          ...parsed,
          evict: capture.status === 'unusable',
        } as RenderError;
      }
    }
    return undefined;
  }

  #mergeConsoleErrors<T extends { error: SerializedError }>(
    pageId: string,
    error?: T,
  ): T | undefined {
    let consoleErrors = this.#pagePool.takeConsoleErrors(pageId);
    if (consoleErrors.length === 0 || !error) {
      return error;
    }
    let existing = Array.isArray(error.error.additionalErrors)
      ? [...error.error.additionalErrors]
      : [];
    let consoleAdditional = this.#serializeConsoleErrors(consoleErrors);
    if (consoleAdditional.length === 0) {
      return error;
    }
    return {
      ...error,
      error: {
        ...error.error,
        additionalErrors: [...existing, ...consoleAdditional],
      },
    };
  }

  #serializeConsoleErrors(
    consoleErrors: ConsoleErrorEntry[],
  ): SerializedError[] {
    return consoleErrors.map((entry) => ({
      status: 500,
      title: titleForConsoleErrorEntry(entry),
      message: this.#formatConsoleError(entry),
      stack: this.#formatConsoleErrorStack(entry),
      additionalErrors: null,
    }));
  }

  // Assembles a Node-style stack string (header line +
  // `    at <url>:<line>:<col>` frames) from whatever frames CDP
  // attached to the entry. Used for both console-error and
  // runtime-exception sources — the header line distinguishes them.
  // For the desync-detector path (host-side surfacing of a render
  // wedge with no JS-observable throw), this is the only lead back
  // at the offending template / getter / helper, since Chrome
  // populates the stack on its "Uncaught (in promise)" console line.
  #formatConsoleErrorStack(entry: ConsoleErrorEntry): string | undefined {
    let frames = entry.stackFrames;
    if (!Array.isArray(frames) || frames.length === 0) {
      return undefined;
    }
    let lines: string[] = [];
    for (let frame of frames) {
      if (!frame?.url) {
        continue;
      }
      let segments: number[] = [];
      if (typeof frame.lineNumber === 'number') {
        segments.push(frame.lineNumber + 1);
      }
      if (typeof frame.columnNumber === 'number') {
        segments.push(frame.columnNumber + 1);
      }
      let suffix = segments.length ? `:${segments.join(':')}` : '';
      lines.push(`    at ${frame.url}${suffix}`);
    }
    if (lines.length === 0) {
      return undefined;
    }
    let header = stackHeaderForConsoleErrorEntry(entry);
    return [`${header}: ${entry.text}`, ...lines].join('\n');
  }

  #formatConsoleError(entry: ConsoleErrorEntry): string {
    let message = entry.text;
    let location = entry.location?.url;
    if (location) {
      let segments: number[] = [];
      if (typeof entry.location?.lineNumber === 'number') {
        segments.push(entry.location.lineNumber + 1);
      }
      if (typeof entry.location?.columnNumber === 'number') {
        segments.push(entry.location.columnNumber + 1);
      }
      let suffix = segments.length ? `:${segments.join(':')}` : '';
      message = `${message} (${location}${suffix})`;
    }
    return message;
  }

  #evictionReason(renderError: RenderError): 'timeout' | 'unusable' | null {
    let status = Number(renderError.error?.status);
    let normalizedTitle = (renderError.error?.title ?? '').trim().toLowerCase();
    if (status === 401 || status === 403) {
      // Auth failures are not signs of a bad page; do not evict on auth errors.
      return null;
    }
    if (renderError.error?.title === 'Render timeout') {
      return 'timeout';
    }
    if ((renderError as any).evict) {
      return 'unusable';
    }
    if (failedHostChunkImportIn(renderError)) {
      return 'unusable';
    }
    let normalizedMessage = (renderError.error?.message ?? '')
      .trim()
      .toLowerCase();
    if (
      status >= 500 &&
      (normalizedTitle === '' || normalizedTitle === 'unknown') &&
      (normalizedMessage.includes('reject') ||
        normalizedMessage.includes('rsvp'))
    ) {
      // Promise rejections can leave pooled pages in an unreliable state,
      // even when the payload is not explicitly marked as evictable.
      return 'unusable';
    }
    return null;
  }

  #incEvictionMetric(affinityKey: string, reason: 'unusable' | 'timeout') {
    let current = this.#evictionMetrics.byAffinity.get(affinityKey) ?? {
      unusable: 0,
      timeout: 0,
    };
    current[reason]++;
    this.#evictionMetrics.byAffinity.set(affinityKey, current);
  }

  async #maybeEvict(
    affinityKey: string,
    step: string,
    err?: RenderError,
  ): Promise<boolean> {
    if (!err) {
      return false;
    }
    let status = Number(err.error?.status);
    if (status === 401 || status === 403) {
      return false;
    }
    let reason = this.#evictionReason(err);
    if (!reason) {
      return false;
    }
    await this.#evictAffinity(affinityKey, step, reason);
    if (reason === 'timeout') {
      this.#reportUnresponsiveTab(affinityKey, err);
    }
    return true;
  }

  // Only a tab that stopped answering is worth reporting: a render that timed
  // out waiting on a fetch left a healthy renderer behind.
  #reportUnresponsiveTab(affinityKey: string, err: RenderError) {
    if (!tabStoppedAnswering(err)) {
      return;
    }
    let browserUnresponsive =
      err.diagnostics?.cdpSessionAttachTimedOut === true;
    try {
      this.#onUnresponsiveTab?.({ affinityKey, browserUnresponsive });
    } catch (e) {
      log.warn(`onUnresponsiveTab subscriber threw for ${affinityKey}:`, e);
    }
  }

  // A command that didn't answer may still be running in the tab, holding
  // its sessions in the page's memory: the host drops a command's sessions
  // only as the command answers. Closing the tab ends both, so the pool never
  // hands that page to another visit. A run's affinity holds its one tab, so
  // the affinity goes. Any other command's affinity may hold tabs still
  // serving other commands, and a tab never passes to another affinity, so
  // only this tab is retired.
  async #closeUnansweredCommandTab(
    affinityKey: string,
    pageId: string,
    poolInfo: PoolInfo,
    reason: 'timeout' | 'unusable',
  ) {
    if (isRunAffinityKey(affinityKey)) {
      await this.#evictAffinity(affinityKey, 'command-runner', reason);
    } else {
      log.warn(
        `retiring tab ${pageId} for ${affinityKey}: its command did not answer (${reason})`,
      );
      try {
        await this.#pagePool.retireUnresettableTab(
          affinityKey,
          pageId,
          'render-threw',
        );
      } catch (e) {
        log.warn(`Error retiring unanswered command tab ${pageId}:`, e);
      }
    }
    poolInfo.evicted = true;
  }

  async #evictAffinity(
    affinityKey: string,
    step: string,
    reason: 'timeout' | 'unusable',
  ) {
    this.#incEvictionMetric(affinityKey, reason);
    log.warn(
      `Evicting affinity %s due to %s during %s`,
      affinityKey,
      reason,
      step,
    );
    try {
      // CS-10817 step 6: the tab is dead but the realm's cache/auth
      // in the BrowserContext is still valid — keep it as an orphan
      // so the next visit for this affinity spawns a fresh page in
      // the warm context and skips the cold module-source waterfall.
      // An automation run's affinity is the exception: the pool closes
      // its context with its tab, since a run never opens a page in one.
      await this.#pagePool.disposeAffinity(affinityKey, {
        awaitIdle: false,
        retainConsoleErrors: true,
        retainSharedContext: true,
      });
    } catch (e) {
      log.warn(`Error disposing affinity %s on %s:`, affinityKey, reason, e);
    }
  }
}

// How long an attempt waits to remove its own stored request from a tab, so
// a tab that has stopped answering holds its slot no longer than this.
const REMOVE_STORED_REQUEST_BUDGET_MS = 1_000;

// Removes one stored command request from the tab's localStorage, at most
// `REMOVE_STORED_REQUEST_BUDGET_MS` later. A request it can't remove ages out
// under the sweep the next request's handoff makes.
async function removeStoredRequest(page: Page, key: string): Promise<void> {
  let removal = page.evaluate((storedKey) => {
    localStorage.removeItem(storedKey);
  }, key);
  try {
    if (
      (await raceNodeTimeout(removal, REMOVE_STORED_REQUEST_BUDGET_MS)) ===
      TIMED_OUT
    ) {
      removal.catch(() => {});
    }
  } catch {
    // A tab that closed or navigated away has nothing to remove.
  }
}
