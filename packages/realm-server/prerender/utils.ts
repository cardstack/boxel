import {
  cleanCapturedHTML,
  declaredCaptureSpecHash,
  DEFAULT_CAPTURE_VIEWPORT,
  shouldCarryForwardDeclaredEntry,
  delay,
  logger,
  CardError,
  CAPTURE_DEFAULT_BACKGROUND,
  DECLARED_CAPTURE_DEFAULT_DEVICE_SCALE_FACTOR,
  DEFAULT_RASTER_OUTPUT_TYPE,
  CAPTURE_MAX_BATCH_ENTRIES,
  CAPTURE_MAX_PDF_ENTRIES,
  CAPTURE_MAX_PHYSICAL_EDGE_PX,
  captureOutputContentType,
  checkPdfCaptureBounds,
  type CaptureOutputType,
  type CaptureContentType,
  type DeclaredCaptureResult,
  type DeclaredCaptureError,
  type DeclaredCaptureFormat,
  type DeclaredCaptureRoster,
  type DeclaredCaptureSpecPayload,
  type DeclaredCaptureVisitArgs,
  type DeclaredCaptureVisitResult,
  type PrerenderMeta,
  type CaptureRequestEntry,
  type CaptureResult,
  type OnDemandCaptureFormat,
  type RasterOutputType,
  type PrerenderTypes,
  type RenderError,
  type BuildModelStagesMs,
  type RenderTimeoutDiagnostics,
  type RenderSettleReport,
  type CaptureRequestSpec,
} from '@cardstack/runtime-common';
import { serializableError } from '@cardstack/runtime-common/error';
import {
  BROWSER_PROTOCOL_TIMEOUT_MS,
  prerenderRenderTimeoutMs,
  resolveRenderTimeoutDiagnosticsBudgetMs,
} from './prerender-constants.ts';
import {
  getPendingNetworkRequests,
  getRefusedNetworkRequests,
} from './network-inflight-tracker.ts';
import {
  profileWindow,
  formatTopFrames,
  getAffinityProfileTargets,
  shouldProfileAffinity,
} from './cpu-profiler.ts';
import { fromAffinityKey } from './affinity.ts';
import { captureTraceStream } from './trace-capture.ts';
import {
  capturePausedCallStack,
  formatPausedStack,
  type PausedStackCapture,
} from './pause-capture.ts';
import { v8ProfEnabled, uploadV8ProfLog } from './v8-prof.ts';
import {
  ensureHeapSampling,
  captureHeapSamplingProfile,
} from './heap-sampler.ts';
import {
  artifactSinkEnabled,
  shouldCaptureCpuProfile,
  shouldCaptureTrace,
  shouldCaptureHeap,
  uploadArtifact,
  type ArtifactKeyParts,
} from './artifact-sink.ts';
import { PrerenderCancelledError, throwIfAborted } from './prerender-cancel.ts';
import { raceNodeTimeout, TIMED_OUT } from './node-race.ts';
import { rendererCrash } from './renderer-crash.ts';
import { probePageResponsive } from './page-responsiveness.ts';
import {
  browserPidOf,
  CHROME_MEMORY_READ_BUDGET_MS,
  formatChromeProcessMemory,
  formatTabHeapUsage,
  readChromeProcessMemory,
} from './chrome-memory.ts';

import type { CDPSession, ElementHandle, EvaluateFunc, Page } from 'puppeteer';

const log = logger('prerenderer');

// Number of renders this prerender process is running concurrently.
// Every render funnels through `withTimeout`, which increments on entry
// and decrements when the race resolves, so on the timeout path this is
// the live count of co-tenant renders competing for the same Node
// process and shared Chrome — the signal that distinguishes a render
// starved by neighbours from one stalled on its own.
let activeRenderCount = 0;

// CDP `Performance` reports cumulative ScriptDuration / TaskDuration in
// seconds and JSHeapUsedSize in bytes. We sample twice across this
// window and diff against wall-clock to derive the busy fractions, so
// the window must be long enough for V8 to accrue a meaningful delta
// but short enough not to materially extend the already-timed-out call.
const CPU_SAMPLE_WINDOW_MS = 750;
// Budget for the timeout path's main-thread responsiveness probe. If a
// trivial `page.evaluate` can't return inside this, the JS thread is
// wedged — which is also the condition under which the in-page
// `__boxelRenderDiagnostics` hook goes dark, so the answer decides
// whether the richer in-page captures below are attempted at all.
const RESPONSIVENESS_PROBE_MS = 2000;
// How long the timeout-path CPU sampler runs. At the timeout cap a
// wedged render is still spinning, so a short window of out-of-process
// sampling catches the hot loop. Kept brief because this runs while the
// caller is owed a RenderError — long enough for the profiler to collect
// meaningful self-time, short enough not to materially extend teardown.
const TIMEOUT_PATH_CPU_SAMPLE_MS = 1500;
// Per-capture caps on the timeout path. `Performance.enable` and
// `Profiler.enable` are answered by the renderer, so against a wedged one
// they wait out Puppeteer's protocol timeout (minutes). Capping each lets the
// captures after it — the debugger pause above all, which is built for a
// pegged thread — still run inside the overall diagnostics budget.
const TIMEOUT_PATH_CPU_METRICS_BUDGET_MS = CPU_SAMPLE_WINDOW_MS + 1750;
const TIMEOUT_PATH_CPU_PROFILE_BUDGET_MS = TIMEOUT_PATH_CPU_SAMPLE_MS + 2500;
// Per-step budget for the timeout path's debugger pause (session attach, heap
// read, `Debugger.enable`, the pause itself). A starved peg answers none of
// the renderer-side steps, so it reports `debugger-enable-timeout` after the
// probe plus three of these — 17 s, inside the default diagnostics budget.
const TIMEOUT_PATH_PAUSE_STEP_BUDGET_MS = 5000;
// Sampling interval for the affinity-scoped trigger. Finer-grained than
// the timeout sampler's default because that trigger is opt-in on a
// single deliberately-targeted realm, where the extra resolution is
// worth the cost.
const AFFINITY_PROFILE_SAMPLING_INTERVAL_US = 250;
export const cardRenderTimeout = prerenderRenderTimeoutMs;
export const renderTimeoutMs = cardRenderTimeout;

export type RenderStatus = 'ready' | 'error' | 'unusable';

export interface RenderCapture {
  status: RenderStatus;
  value: string;
  alive?: 'true' | 'false';
  id?: string;
  nonce?: string;
  timedOut?: boolean;
}

export interface CaptureOptions {
  expectedId: string;
  expectedNonce?: string;
  simulateTimeoutMs?: number;
  timeoutMs?: number;
  // Capture-only: when the visit or on-demand render the capture belongs to
  // started, so what the realm refused an earlier one isn't taken for its own.
  renderStartedAt?: number;
  // Capture-only: per-capture viewport / scale / fullPage / clip overrides.
  // Ignored by the HTML/meta/module capture paths.
  captureSpec?: CaptureRequestSpec;
  // Declared-capture-only: per-entry (keyed by capture name) encoding and
  // page background for the capture. The on-demand surfaces never set this —
  // their captures are always PNG on the page's own background.
  entryOutput?: Record<string, DeclaredEntryOutput>;
  // Declared-capture-only: the resolved title of a declared pdf slot, written
  // into the document's metadata. Absent on the on-demand surfaces, whose pdf
  // takes the title of the card or file on the page.
  pdfTitle?: string;
}

// The output parameters a declared capture adds beyond the wire spec's
// geometry: the encoded image type and the page background painted behind
// the card ('transparent' captures with alpha).
export interface DeclaredEntryOutput {
  type: RasterOutputType;
  background: string;
}

export interface ModuleCapture {
  status: 'ready' | 'error';
  value: string;
  id?: string;
  nonce?: string;
}

export interface FileExtractCapture {
  status: 'ready' | 'error';
  value: string;
  id?: string;
  nonce?: string;
}

type TransitionParam =
  | string
  | {
      queryParams?: Record<string, string>;
    };

export async function transitionTo(
  page: Page,
  routeName: string,
  ...params: TransitionParam[]
): Promise<void> {
  await page.evaluate(
    (routeName, params) => {
      (globalThis as any).boxelTransitionTo(routeName, ...params);
    },
    routeName,
    params,
  );
}

// `transitionTo` for the call that starts a timed render step: the same
// evaluate also stamps the page's clock on `__boxelRenderStepStartedAt`, so
// the route the step lands on can measure the router's share of the step
// (the meta route reports it as `routerToModelMs`) without another CDP round
// trip.
export async function transitionToStartingStep(
  page: Page,
  routeName: string,
  ...params: TransitionParam[]
): Promise<void> {
  await page.evaluate(
    (routeName, params) => {
      (globalThis as any).__boxelRenderStepStartedAt = performance.now();
      (globalThis as any).boxelTransitionTo(routeName, ...params);
    },
    routeName,
    params,
  );
}

// The `render.meta` step's sub-step timings, filled by `renderMeta` as each
// sub-step completes so a step that fails part-way still reports the ones it
// finished. `stepMs` is persisted as `diagnostics.metaStepMs`.
export interface MetaStepRecord {
  stepMs: NonNullable<RenderTimeoutDiagnostics['metaStepMs']>;
  payloadBytes?: number;
  settle?: RenderSettleReport;
}

export function buildCommandRunnerURL(
  page: Page,
  nonce: string,
  requestId: string,
): string {
  let origin = page.url();
  try {
    origin = new URL(origin).origin;
  } catch (error) {
    let detail =
      error instanceof Error ? error.message : 'Unknown URL parsing error';
    throw new Error(
      `Could not build command-runner URL from page URL "${origin}": ${detail}`,
      { cause: error },
    );
  }
  return `${origin}/command-runner/${encodeURIComponent(requestId)}/${encodeURIComponent(
    nonce,
  )}`;
}

export async function renderHTML(
  page: Page,
  format: string,
  ancestorLevel: number,
  opts: CaptureOptions,
): Promise<string | RenderError> {
  log.debug(
    `renderHTML start format=${format} ancestorLevel=${ancestorLevel} url=${page.url()}`,
  );
  await transitionTo(page, 'render.html', format, String(ancestorLevel));
  await waitForRoutePathSuffix(page, `/html/${format}/${ancestorLevel}`, opts);
  await waitForPrerenderSettle(page);
  log.debug(
    `renderHTML capture format=${format} ancestorLevel=${ancestorLevel} url=${page.url()}`,
  );
  let captureMode: 'textContent' | 'innerHTML' | 'outerHTML';
  if (format === 'markdown') {
    // Markdown renders into a whitespace-preserving container (see CS-10781);
    // we capture textContent so the extracted string matches what the template
    // author wrote, without HTML markup or whitespace collapsing.
    captureMode = 'textContent';
  } else if (['isolated', 'atom', 'head'].includes(format)) {
    captureMode = 'innerHTML';
  } else {
    captureMode = 'outerHTML';
  }
  let result = await captureResult(page, captureMode, opts);
  log.debug(
    `renderHTML captured format=${format} ancestorLevel=${ancestorLevel} status=${result.status} id=${result.id} nonce=${result.nonce}`,
  );
  if (result.status === 'error' || result.status === 'unusable') {
    return renderCaptureToError(opts, result, 'render.html');
  }
  log.debug(
    `renderHTML success format=${format} ancestorLevel=${ancestorLevel} length=${result.value.length}`,
  );
  // Markdown output is plain text; the Ember-id/empty-data-attr cleanup only
  // makes sense for HTML captures, so pass markdown through untouched.
  return format === 'markdown' ? result.value : cleanCapturedHTML(result.value);
}

export async function renderIcon(
  page: Page,
  opts: CaptureOptions,
): Promise<string | RenderError> {
  log.debug(`renderIcon start url=${page.url()}`);
  await transitionTo(page, 'render.icon');
  await waitForRoutePathSuffix(page, '/icon', opts);
  await waitForPrerenderSettle(page);
  log.debug(`renderIcon capture url=${page.url()}`);
  let result = await captureResult(page, 'outerHTML', opts);
  log.debug(
    `renderIcon captured status=${result.status} id=${result.id} nonce=${result.nonce}`,
  );
  if (result.status === 'error' || result.status === 'unusable') {
    return renderCaptureToError(opts, result, 'render.icon');
  }
  log.debug(`renderIcon success length=${result.value.length}`);
  return cleanCapturedHTML(result.value);
}

// `startsStep` says this call's transition is the first of the meta step,
// so it carries the step's start stamp; a caller that already requested the
// step's transition passes false. `record` receives the sub-step timings.
export async function renderMeta(
  page: Page,
  opts: CaptureOptions,
  {
    startsStep = true,
    record,
  }: { startsStep?: boolean; record?: MetaStepRecord } = {},
): Promise<PrerenderMeta | RenderError> {
  log.debug(`renderMeta start url=${page.url()}`);
  let stepMs = record?.stepMs ?? {};
  let mark = performance.now();
  let lap = () => {
    let now = performance.now();
    let ms = Math.round(now - mark);
    mark = now;
    return ms;
  };
  if (startsStep) {
    await transitionToStartingStep(page, 'render.meta');
  } else {
    await transitionTo(page, 'render.meta');
  }
  stepMs.transition2 = lap();
  await waitForRoutePathSuffix(page, '/meta', opts);
  stepMs.routeWait = lap();
  let settle = await waitForPrerenderSettle(page);
  stepMs.settle = lap();
  if (record && settle) {
    record.settle = settle;
  }
  log.debug(`renderMeta capture url=${page.url()}`);
  let captureTimings: CaptureResultTimings = {};
  let result = await captureResult(page, 'textContent', opts, captureTimings);
  stepMs.captureWait = captureTimings.waitMs;
  stepMs.captureRead = captureTimings.readMs;
  if (record) {
    record.payloadBytes = Buffer.byteLength(result.value);
  }
  log.debug(
    `renderMeta captured status=${result.status} id=${result.id} nonce=${result.nonce}`,
  );
  if (result.status === 'error' || result.status === 'unusable') {
    return renderCaptureToError(opts, result, 'render.meta');
  }
  if (result.id && result.id !== opts.expectedId) {
    return buildInvalidRenderResponseError(
      opts.expectedId,
      `render.meta captured stale prerender output for ${result.id} (expected ${opts.expectedId})`,
      { title: 'Stale render response', evict: true },
    );
  }
  if (
    opts?.expectedNonce &&
    result.nonce &&
    result.nonce !== opts.expectedNonce
  ) {
    return buildInvalidRenderResponseError(
      opts.expectedId,
      `render.meta captured stale prerender output for nonce ${result.nonce} (expected ${opts.expectedNonce})`,
      { title: 'Stale render response', evict: true },
    );
  }
  try {
    let parseStart = performance.now();
    let parsed = JSON.parse(result.value) as PrerenderMeta;
    stepMs.parse = Math.round(performance.now() - parseStart);
    return parsed;
  } catch {
    await page.evaluate(() => {
      let el = document.querySelector('[data-prerender]') as HTMLElement;
      console.log(
        `capturing HTML for unknown meta result\n${el.outerHTML.trim()}`,
      );
    });
    return buildInvalidRenderResponseError(
      opts.expectedId,
      `render.meta returned a non-JSON response: ${result.value}`,
      { title: 'Invalid render meta response' },
    );
  }
}

// Lightweight first pass: the runner only needs the ancestor type chain
// to drive fitted/embedded format renders. Hitting /meta for that
// pulled in a full serializeCard + searchDoc walk we then threw away;
// /types returns just the type list. The full render.meta still runs
// after the format renders, where its searchDoc legitimately depends
// on the linksTo / linksToMany fields those renders marked as "used".
export async function renderTypes(
  page: Page,
  opts: CaptureOptions,
): Promise<PrerenderTypes | RenderError> {
  log.debug(`renderTypes start url=${page.url()}`);
  await transitionTo(page, 'render.types');
  await waitForRoutePathSuffix(page, '/types', opts);
  await waitForPrerenderSettle(page);
  log.debug(`renderTypes capture url=${page.url()}`);
  let result = await captureResult(page, 'textContent', opts);
  log.debug(
    `renderTypes captured status=${result.status} id=${result.id} nonce=${result.nonce}`,
  );
  if (result.status === 'error' || result.status === 'unusable') {
    return renderCaptureToError(opts, result, 'render.types');
  }
  if (result.id && result.id !== opts.expectedId) {
    return buildInvalidRenderResponseError(
      opts.expectedId,
      `render.types captured stale prerender output for ${result.id} (expected ${opts.expectedId})`,
      { title: 'Stale render response', evict: true },
    );
  }
  if (
    opts?.expectedNonce &&
    result.nonce &&
    result.nonce !== opts.expectedNonce
  ) {
    return buildInvalidRenderResponseError(
      opts.expectedId,
      `render.types captured stale prerender output for nonce ${result.nonce} (expected ${opts.expectedNonce})`,
      { title: 'Stale render response', evict: true },
    );
  }
  try {
    return JSON.parse(result.value) as PrerenderTypes;
  } catch {
    await page.evaluate(() => {
      let el = document.querySelector('[data-prerender]') as HTMLElement;
      console.log(
        `capturing HTML for unknown types result\n${el.outerHTML.trim()}`,
      );
    });
    return buildInvalidRenderResponseError(
      opts.expectedId,
      `render.types returned a non-JSON response: ${result.value}`,
      { title: 'Invalid render types response' },
    );
  }
}

async function waitForRoutePathSuffix(
  page: Page,
  suffix: string,
  opts: CaptureOptions,
): Promise<void> {
  let waitTimeoutMs = effectiveRouteWaitTimeoutMs(opts);
  log.debug(`waitForRoutePathSuffix start suffix=${suffix} url=${page.url()}`);
  await page.waitForFunction(
    (
      targetSuffix: string,
      expectedId: string | null,
      expectedNonce: string | null,
    ) => {
      // `expectedId` is the normalized card id (a card render strips the
      // `.json` before comparing it against `data-prerender-id`), while the
      // route segment is the raw url the transition was given — which for an
      // index visit still carries `.json`. Normalize both ends or every
      // visit would wait out its timeout here.
      let withoutJson = (value: string) => value.replace(/\.json$/i, '');
      // Set when the page is at the expected sub-route of another render.
      let pathIsAnotherRender = false;
      if (window.location.pathname.endsWith(targetSuffix)) {
        // The suffix names the sub-route (`/html/isolated/0`, `/icon`, …) and
        // nothing else, so every card's render route ends the same way. A
        // pooled page still sitting at the *previous* render therefore
        // satisfies it the moment this wait first evaluates, while this
        // render's transition is still in flight — and Ember keeps the old
        // URL up during a loading substate, so the page can be showing the
        // loading screen with none of this render's DOM on it. The waits that
        // follow do not catch it either: the settle hook a previous render
        // left behind resolves at once, and an absent `data-capture-pending`
        // reads as ready. So the route is only reached when the path carries
        // this render's own identity, which is what the id and nonce are for.
        // The render route is `/render/:id/:nonce/:options/…`, so the id and
        // nonce are the two segments right after the `render` route keyword.
        // Locate them by that keyword rather than by absolute position, so a
        // non-root `rootURL` (a path prefix ahead of `render`) can't shift the
        // slots out from under this check — the multi-status route wait below
        // finds them the same way. The card id is a single URL-encoded segment,
        // so only the route keyword itself reads as `render` here.
        let segments = window.location.pathname.split('/').filter(Boolean);
        let renderIdx = segments.indexOf('render');
        let idSegment = renderIdx === -1 ? undefined : segments[renderIdx + 1];
        let nonceSegment =
          renderIdx === -1 ? undefined : segments[renderIdx + 2];
        let decodeSegment = (value: string | undefined) => {
          if (value == null) {
            return '';
          }
          try {
            return decodeURIComponent(value);
          } catch {
            return value;
          }
        };
        let pathIsThisRender =
          (!expectedId ||
            withoutJson(decodeSegment(idSegment)) ===
              withoutJson(expectedId)) &&
          (!expectedNonce || decodeSegment(nonceSegment) === expectedNonce);
        if (pathIsThisRender) {
          return true;
        }
        // The path is the previous render's. Don't stop here: when this
        // render's transition fails in the render route's model hook (for
        // example, the card's module doesn't compile), the router aborts it
        // and shows the error route without changing the URL. The path then
        // never carries this render's id and nonce, and only the terminal
        // check below can see the error. That check must then accept only an
        // error that names this render: the page can still show the previous
        // render's error, which must not end this wait.
        pathIsAnotherRender = true;
      }
      let isThisRender = (element: HTMLElement) => {
        let id = element.dataset.prerenderId;
        let nonce = element.dataset.prerenderNonce;
        if (pathIsAnotherRender) {
          return (
            (!expectedId ||
              (id != null && withoutJson(id) === withoutJson(expectedId))) &&
            (!expectedNonce || nonce === expectedNonce)
          );
        }
        return (
          (!expectedId || !id || id === expectedId) &&
          (!expectedNonce || !nonce || nonce === expectedNonce)
        );
      };

      // If the render has already entered a terminal state (error/unusable),
      // do not wait for a route suffix that may never arrive.
      let elements = Array.from(
        document.querySelectorAll('[data-prerender]'),
      ) as HTMLElement[];
      if (!elements.length) {
        let errorElement = document.querySelector(
          '[data-prerender-error]',
        ) as HTMLElement | null;
        if (
          !errorElement ||
          (pathIsAnotherRender && !isThisRender(errorElement))
        ) {
          return false;
        }
        let raw = errorElement.textContent ?? errorElement.innerHTML ?? '';
        return raw.trim().length > 0;
      }
      for (let element of elements) {
        let status = element.dataset.prerenderStatus ?? '';
        let errorElement = element.querySelector(
          '[data-prerender-error]',
        ) as HTMLElement | null;
        let errorText = (
          errorElement?.textContent ??
          errorElement?.innerHTML ??
          ''
        ).trim();
        let isTerminal =
          status === 'error' || status === 'unusable' || errorText.length > 0;
        if (!isTerminal) {
          continue;
        }
        if (!isThisRender(element)) {
          continue;
        }
        return true;
      }
      return false;
    },
    { timeout: waitTimeoutMs },
    suffix,
    opts.expectedId,
    opts?.expectedNonce ?? null,
  );
  let matchedByPath: boolean;
  try {
    matchedByPath = new URL(page.url()).pathname.endsWith(suffix);
  } catch {
    matchedByPath = false;
  }
  log.debug(
    `waitForRoutePathSuffix done suffix=${suffix} url=${page.url()} matchedByPath=${matchedByPath}`,
  );
}

function effectiveRouteWaitTimeoutMs(opts?: CaptureOptions): number {
  if (typeof opts?.timeoutMs !== 'number') {
    return cardRenderTimeout;
  }

  // Keep the inner Puppeteer wait close to the caller timeout so it cannot
  // linger for the full cardRenderTimeout after withTimeout resolves, while
  // still allowing withTimeout to win the race and produce our canonical error.
  let withGrace = Math.ceil(opts.timeoutMs + 250);
  return Math.max(1, Math.min(cardRenderTimeout, withGrace));
}

// Resolves with the host's settle report when its settle hook produced one.
async function waitForPrerenderSettle(
  page: Page,
): Promise<RenderSettleReport | undefined> {
  log.debug(`waitForPrerenderSettle start url=${page.url()}`);
  let { state: settleState, report } = await page.evaluate(async () => {
    let hasTerminalPrerenderState = () => {
      let elements = Array.from(
        document.querySelectorAll('[data-prerender]'),
      ) as HTMLElement[];
      for (let element of elements) {
        let status = element.dataset.prerenderStatus ?? '';
        if (status === 'error' || status === 'unusable') {
          return true;
        }
        let errorElement = element.querySelector(
          '[data-prerender-error]',
        ) as HTMLElement | null;
        let errorText = (
          errorElement?.textContent ??
          errorElement?.innerHTML ??
          ''
        ).trim();
        if (errorText.length > 0) {
          return true;
        }
      }
      let detachedErrorElement = document.querySelector(
        '[data-prerender-error]',
      ) as HTMLElement | null;
      if (!detachedErrorElement) {
        return false;
      }
      let detachedErrorText = (
        detachedErrorElement.textContent ??
        detachedErrorElement.innerHTML ??
        ''
      ).trim();
      return detachedErrorText.length > 0;
    };

    if (hasTerminalPrerenderState()) {
      return { state: 'terminal-before-settle', report: undefined };
    }

    let settle = (globalThis as any).__waitForRenderLoadStability;
    if (typeof settle === 'function') {
      let stopPolling = false;
      let settleOutcome = settle()
        .then((report: unknown) => ({ type: 'settled' as const, report }))
        .catch((error: unknown) => ({
          type: 'settle-rejected' as const,
          error,
        }))
        .finally(() => {
          stopPolling = true;
        });
      let waitForTerminal = async () => {
        while (!stopPolling) {
          if (hasTerminalPrerenderState()) {
            return 'terminal-during-settle';
          }
          await new Promise<void>((resolve) =>
            requestAnimationFrame(() => resolve()),
          );
        }
        return 'polling-stopped';
      };

      let winner = await Promise.race([settleOutcome, waitForTerminal()]);

      if (winner === 'terminal-during-settle') {
        return { state: 'terminal-during-settle', report: undefined };
      }

      let finalOutcome = winner;
      if (winner === 'polling-stopped') {
        finalOutcome = await settleOutcome;
      }

      if (finalOutcome.type === 'settled') {
        return { state: 'settled', report: finalOutcome.report };
      }

      if (hasTerminalPrerenderState()) {
        return { state: 'settle-rejected-terminal', report: undefined };
      }
      throw finalOutcome.error;
    }
    return { state: 'missing-settle-hook', report: undefined };
  });
  log.debug(
    `waitForPrerenderSettle done url=${page.url()} state=${settleState}`,
  );
  return isRenderSettleReport(report) ? report : undefined;
}

function isRenderSettleReport(value: unknown): value is RenderSettleReport {
  if (!value || typeof value !== 'object') {
    return false;
  }
  let report = value as Record<string, unknown>;
  return (
    typeof report.passes === 'number' &&
    typeof report.storeLoadMs === 'number' &&
    typeof report.frameWaitMs === 'number' &&
    typeof report.totalMs === 'number'
  );
}

function stripJsonExtension(id: string): string {
  return id.replace(/\.json$/, '');
}

function renderCaptureToError(
  opts: Pick<CaptureOptions, 'expectedId' | 'expectedNonce'>,
  capture: RenderCapture,
  context: string,
): RenderError {
  let renderId = opts.expectedId;
  // An error the page wrote is only this render's error when the element it
  // came from belongs to this render. When no element matches, the capture
  // falls back to whatever result element the tab still holds, which can be a
  // previous render's error naming that render. Compare the element's own
  // id and nonce, not the payload's `error.id`, which legitimately names a
  // failing dependency.
  let staleBy =
    capture.id &&
    stripJsonExtension(capture.id) !== stripJsonExtension(renderId)
      ? `prerender output for ${capture.id} (expected ${renderId})`
      : capture.nonce &&
          opts.expectedNonce &&
          capture.nonce !== opts.expectedNonce
        ? `prerender output for nonce ${capture.nonce} (expected ${opts.expectedNonce})`
        : undefined;
  if (staleBy) {
    return buildInvalidRenderResponseError(
      renderId,
      `${context} captured a stale error from ${staleBy}`,
      { title: 'Stale render response', evict: true },
    );
  }
  try {
    let error = JSON.parse(capture.value) as RenderError;
    error.evict = capture.status === 'unusable';
    return error;
  } catch {
    let title =
      context === 'render.meta'
        ? 'Invalid render meta response'
        : 'Invalid render response';
    return buildInvalidRenderResponseError(
      renderId,
      `${context} returned an invalid error payload: ${capture.value}`,
      {
        evict: capture.status === 'unusable',
        title,
      },
    );
  }
}

// The error builders below take the id of the card, module, or file the job
// is rendering — never the tab's address. A pooled tab still shows the
// previous job's URL until the new route transition completes, so an id read
// from the page would attribute this job's failure to whatever the tab
// rendered before it, and the indexer would record that unrelated URL as a
// dependency of this row.
function buildInvalidRenderResponseError(
  renderId: string,
  message: string,
  options?: { title?: string; evict?: boolean },
): RenderError {
  let deps = fallbackRenderDeps(renderId);
  return {
    type: 'instance-error',
    error: {
      id: renderId,
      status: 500,
      title: options?.title ?? 'Invalid render response',
      message,
      additionalErrors: null,
      deps,
    },
    ...(options?.evict ? { evict: true } : {}),
  };
}

function fallbackRenderDeps(id: string): string[] {
  let deps = new Set<string>([id]);
  if (id.endsWith('.json')) {
    deps.add(id.replace(/\.json$/, ''));
  } else {
    deps.add(`${id}.json`);
  }
  return [...deps];
}

export function buildInvalidModuleResponseError(
  renderId: string,
  message: string,
  options?: { title?: string; evict?: boolean },
): RenderError {
  return {
    type: 'module-error',
    error: {
      id: renderId,
      status: 500,
      title: options?.title ?? 'Invalid module response',
      message,
      additionalErrors: null,
    },
    ...(options?.evict ? { evict: true } : {}),
  };
}

export async function renderAncestors(
  page: Page,
  format: 'embedded' | 'fitted',
  types: string[],
  opts: CaptureOptions,
): Promise<Record<string, string> | RenderError> {
  let ancestors: Record<string, string> = {};
  for (let i = 0; i < types.length; i++) {
    let res = await renderHTML(page, format, i, opts);
    if (isRenderError(res)) return res;
    ancestors[types[i]] = res as string;
  }
  return ancestors;
}

export async function captureModule(
  page: Page,
  opts: CaptureOptions,
): Promise<ModuleCapture | RenderError> {
  try {
    await page.waitForFunction(
      (expectedId: string | null, expectedNonce: string | null) => {
        let container = document.querySelector(
          '[data-prerender-module]',
        ) as HTMLElement | null;
        if (!container) {
          return false;
        }
        let status = container.dataset.prerenderModuleStatus ?? '';
        let id = container.dataset.prerenderModuleId ?? null;
        let nonce = container.dataset.prerenderModuleNonce ?? null;
        if (expectedId && id !== expectedId) {
          return false;
        }
        if (expectedNonce && nonce !== expectedNonce) {
          return false;
        }
        if (!status) {
          return false;
        }
        if (!id || !nonce) {
          return false;
        }
        let pre = container.querySelector('pre');
        let value = pre?.textContent ?? '';
        return value.trim().length > 0;
      },
      { timeout: cardRenderTimeout },
      opts.expectedId,
      opts?.expectedNonce ?? null,
    );
  } catch (_e) {
    return buildInvalidModuleResponseError(
      opts.expectedId,
      'module prerender timed out waiting for module output',
      { title: 'Module capture timeout', evict: true },
    );
  }

  let capture = await page.evaluate(() => {
    let container = document.querySelector(
      '[data-prerender-module]',
    ) as HTMLElement | null;
    if (!container) {
      return null;
    }
    let pre = container.querySelector('pre');
    let value = pre?.textContent ?? '';
    let status = (container.dataset.prerenderModuleStatus ?? 'ready') as
      | 'ready'
      | 'error';
    return {
      status,
      value,
      id: container.dataset.prerenderModuleId ?? undefined,
      nonce: container.dataset.prerenderModuleNonce ?? undefined,
    } satisfies ModuleCapture;
  });

  if (!capture) {
    return buildInvalidModuleResponseError(
      opts.expectedId,
      'module prerender did not produce output',
      { title: 'Invalid module response' },
    );
  }

  if (capture.id !== opts.expectedId) {
    return buildInvalidModuleResponseError(
      opts.expectedId,
      `module prerender captured stale output for ${capture.id ?? 'unknown id'} (expected ${opts.expectedId})`,
      { title: 'Stale module response', evict: true },
    );
  }
  if (opts?.expectedNonce && capture.nonce !== opts.expectedNonce) {
    return buildInvalidModuleResponseError(
      opts.expectedId,
      `module prerender captured stale nonce ${capture.nonce ?? 'unknown'} (expected ${opts.expectedNonce})`,
      { title: 'Stale module response', evict: true },
    );
  }

  if (opts?.simulateTimeoutMs) {
    await delay(opts.simulateTimeoutMs);
  }

  return capture;
}

export async function captureFileExtract(
  page: Page,
  opts: CaptureOptions,
): Promise<FileExtractCapture | RenderError> {
  try {
    await page.waitForFunction(
      (expectedId: string | null, expectedNonce: string | null) => {
        let container = document.querySelector(
          '[data-prerender-file-extract]',
        ) as HTMLElement | null;
        if (!container) {
          return false;
        }
        let status = container.dataset.prerenderFileExtractStatus ?? '';
        let id = container.dataset.prerenderFileExtractId ?? null;
        let nonce = container.dataset.prerenderFileExtractNonce ?? null;
        if (expectedId && id !== expectedId) {
          return false;
        }
        if (expectedNonce && nonce !== expectedNonce) {
          return false;
        }
        if (!status) {
          return false;
        }
        if (!id || !nonce) {
          return false;
        }
        let pre = container.querySelector('pre');
        let value = pre?.textContent ?? '';
        return value.trim().length > 0;
      },
      { timeout: cardRenderTimeout },
      opts.expectedId,
      opts?.expectedNonce ?? null,
    );
  } catch (_e) {
    return buildInvalidFileExtractResponseError(
      opts.expectedId,
      'file extract timed out waiting for output',
      { title: 'File extract capture timeout', evict: true },
    );
  }

  let capture = await page.evaluate(() => {
    let container = document.querySelector(
      '[data-prerender-file-extract]',
    ) as HTMLElement | null;
    if (!container) {
      return null;
    }
    let pre = container.querySelector('pre');
    let value = pre?.textContent ?? '';
    let status = (container.dataset.prerenderFileExtractStatus ?? 'ready') as
      | 'ready'
      | 'error';
    return {
      status,
      value,
      id: container.dataset.prerenderFileExtractId ?? undefined,
      nonce: container.dataset.prerenderFileExtractNonce ?? undefined,
    } satisfies FileExtractCapture;
  });

  if (!capture) {
    return buildInvalidFileExtractResponseError(
      opts.expectedId,
      'file extract did not produce output',
      { title: 'Invalid file extract response' },
    );
  }

  if (capture.id !== opts.expectedId) {
    return buildInvalidFileExtractResponseError(
      opts.expectedId,
      `file extract captured stale output for ${capture.id ?? 'unknown id'} (expected ${opts.expectedId})`,
      { title: 'Stale file extract response', evict: true },
    );
  }
  if (opts?.expectedNonce && capture.nonce !== opts.expectedNonce) {
    return buildInvalidFileExtractResponseError(
      opts.expectedId,
      `file extract captured stale nonce ${capture.nonce ?? 'unknown'} (expected ${opts.expectedNonce})`,
      { title: 'Stale file extract response', evict: true },
    );
  }

  if (opts?.simulateTimeoutMs) {
    await delay(opts.simulateTimeoutMs);
  }

  return capture;
}

export function buildInvalidFileExtractResponseError(
  renderId: string,
  message: string,
  options?: { title?: string; evict?: boolean },
): RenderError {
  return {
    type: 'file-error',
    error: {
      id: renderId,
      status: 500,
      title: options?.title ?? 'Invalid file extract response',
      message,
      additionalErrors: null,
    },
    ...(options?.evict ? { evict: true } : {}),
  };
}

// The two halves of a capture: waiting for the result element to reach a
// terminal status, and the call that reads its content out of the page.
export interface CaptureResultTimings {
  waitMs?: number;
  readMs?: number;
}

// captureResult is only used by card prerenders. Cards surface their id/nonce
// through `[data-prerender]` elements, but those attributes can appear after
// the DOM has settled so we tolerate them being absent while waiting. Module
// prerenders capture via `captureModule`, which performs strict id/nonce parity
// checks once the module container is present.
export async function captureResult(
  page: Page,
  capture: 'textContent' | 'innerHTML' | 'outerHTML',
  opts: CaptureOptions,
  timings?: CaptureResultTimings,
): Promise<RenderCapture> {
  const statuses: RenderStatus[] = ['ready', 'error', 'unusable'];
  let waitStart = performance.now();
  await page.waitForFunction(
    (
      statuses: string[],
      expectedId: string | null,
      expectedNonce: string | null,
    ) => {
      let elements = Array.from(
        document.querySelectorAll('[data-prerender]'),
      ) as HTMLElement[];
      if (!elements.length) {
        let errorElement = document.querySelector(
          '[data-prerender-error]',
        ) as HTMLElement | null;
        if (!errorElement) {
          return false;
        }
        let raw = errorElement.textContent ?? errorElement.innerHTML ?? '';
        return raw.trim().length > 0;
      }
      let path = window.location.pathname;
      let expectingRender = path.includes('/render/');
      let targetId = expectedId;
      let targetNonce = expectedNonce;
      if (!expectingRender) {
        targetId = null;
        targetNonce = null;
      } else if (!targetNonce) {
        try {
          let segments = path.split('/').filter(Boolean);
          let renderIdx = segments.indexOf('render');
          if (renderIdx !== -1) {
            if (!targetNonce && segments[renderIdx + 2]) {
              targetNonce = segments[renderIdx + 2];
            }
          }
        } catch {
          // ignore malformed URLs
        }
      }
      for (let element of elements) {
        let status = element.dataset.prerenderStatus ?? '';
        const errorElement = element.querySelector(
          '[data-prerender-error]',
        ) as HTMLElement | null;
        const errorText = (
          errorElement?.textContent ??
          errorElement?.innerHTML ??
          ''
        ).trim();
        const errorHasText = errorText.length > 0;
        const hasError = errorElement !== null && errorHasText;
        if (!statuses.includes(status) && !hasError) {
          continue;
        }
        if (
          targetId &&
          element.dataset.prerenderId &&
          element.dataset.prerenderId !== targetId
        ) {
          continue;
        }
        if (
          targetNonce &&
          element.dataset.prerenderNonce &&
          element.dataset.prerenderNonce !== targetNonce
        ) {
          continue;
        }
        return true;
      }
      if (!expectingRender) {
        return elements.some((element) => {
          let status = element.dataset.prerenderStatus ?? '';
          const errorElement = element.querySelector(
            '[data-prerender-error]',
          ) as HTMLElement | null;
          const errorText = (
            errorElement?.textContent ??
            errorElement?.innerHTML ??
            ''
          ).trim();
          const errorHasText = errorText.length > 0;
          const hasError = errorElement !== null && errorHasText;
          if (statuses.includes(status)) {
            return true;
          }
          if (hasError) {
            return true;
          }
          return false;
        });
      }
      return false;
    },
    { timeout: cardRenderTimeout },
    statuses,
    opts.expectedId,
    opts?.expectedNonce ?? null,
  );
  let readStart = performance.now();
  if (timings) {
    timings.waitMs = Math.round(readStart - waitStart);
  }
  let result = await page.evaluate(
    (
      capture: 'textContent' | 'innerHTML' | 'outerHTML',
      statuses: string[],
      expectedId: string | null,
      expectedNonce: string | null,
    ) => {
      let elements = Array.from(
        document.querySelectorAll('[data-prerender]'),
      ) as HTMLElement[];
      let path = window.location.pathname;
      let expectingRender = path.includes('/render/');
      let targetId = expectedId;
      let targetNonce = expectedNonce;
      if (!expectingRender) {
        targetId = null;
        targetNonce = null;
      } else if (!targetNonce) {
        try {
          let segments = path.split('/').filter(Boolean);
          let renderIdx = segments.indexOf('render');
          if (renderIdx !== -1) {
            if (!targetNonce && segments[renderIdx + 2]) {
              targetNonce = segments[renderIdx + 2];
            }
          }
        } catch {
          // ignore malformed URLs
        }
      }
      let element =
        elements.find((candidate) => {
          let status = candidate.dataset.prerenderStatus ?? '';
          const errorElement = candidate.querySelector(
            '[data-prerender-error]',
          ) as HTMLElement | null;
          const errorText = (
            errorElement?.textContent ??
            errorElement?.innerHTML ??
            ''
          ).trim();
          const errorHasText = errorText.length > 0;
          const hasError = errorElement !== null && errorHasText;
          if (!statuses.includes(status) && !hasError) {
            return false;
          }
          let candidateId =
            candidate.dataset.prerenderId ??
            errorElement?.dataset.prerenderId ??
            null;
          let candidateNonce =
            candidate.dataset.prerenderNonce ??
            errorElement?.dataset.prerenderNonce ??
            null;
          if (targetId && candidateId && candidateId !== targetId) {
            return false;
          }
          if (targetNonce && candidateNonce && candidateNonce !== targetNonce) {
            return false;
          }
          return true;
        }) ??
        elements.find((candidate) => {
          let status = candidate.dataset.prerenderStatus ?? '';
          if (statuses.includes(status)) {
            return true;
          }
          const fallbackErrorElement = candidate.querySelector(
            '[data-prerender-error]',
          ) as HTMLElement | null;
          const fallbackText = (
            fallbackErrorElement?.textContent ??
            fallbackErrorElement?.innerHTML ??
            ''
          ).trim();
          const fallbackHasError =
            fallbackErrorElement !== null && fallbackText.length > 0;
          return fallbackHasError;
        });
      let strayErrorElement: HTMLElement | null = null;
      if (!element) {
        strayErrorElement = document.querySelector(
          '[data-prerender-error]',
        ) as HTMLElement | null;
      }
      if (!element && !strayErrorElement) {
        throw new Error('Unable to locate prerender result element');
      }
      if (!element && strayErrorElement) {
        let raw =
          strayErrorElement.textContent ?? strayErrorElement.innerHTML ?? '';
        let start = raw.indexOf('{');
        let end = raw.lastIndexOf('}');
        let json =
          start !== -1 && end !== -1 && end > start
            ? raw.slice(start, end + 1)
            : raw;
        return {
          status: 'error',
          value: json.trim(),
          id: strayErrorElement.getAttribute('data-prerender-id') ?? undefined,
          nonce:
            strayErrorElement.getAttribute('data-prerender-nonce') ?? undefined,
        } as RenderCapture;
      }
      let resolvedElement = element as HTMLElement;
      let statusAttr = resolvedElement.dataset.prerenderStatus ?? '';
      let alive =
        (resolvedElement.dataset.emberAlive as 'true' | 'false' | undefined) ??
        undefined;
      let errorElement = resolvedElement.querySelector(
        '[data-prerender-error]',
      ) as HTMLElement | null;
      let finalStatus: RenderStatus = statuses.includes(statusAttr)
        ? (statusAttr as RenderStatus)
        : 'error';
      if (finalStatus === 'unusable' && !errorElement?.textContent?.trim()) {
        // An error raised before the render template mounts is written to a
        // container the host adds for it. The template's own container then
        // mounts `unusable` with no error in it, so read the other one's.
        errorElement =
          elements
            .filter(
              ({ dataset }) =>
                dataset.prerenderStatus === 'unusable' &&
                (!targetNonce ||
                  !dataset.prerenderNonce ||
                  dataset.prerenderNonce === targetNonce),
            )
            .map((candidate) =>
              candidate.querySelector<HTMLElement>('[data-prerender-error]'),
            )
            .find((candidate) => candidate?.textContent?.trim()) ??
          errorElement;
      }
      if (finalStatus === 'unusable' || errorElement) {
        // Extract only the JSON payload (between the first '{' and the last '}')
        let raw =
          errorElement?.textContent ??
          errorElement?.innerHTML ??
          resolvedElement.innerHTML ??
          '';
        let start = raw.indexOf('{');
        let end = raw.lastIndexOf('}');
        let json =
          start !== -1 && end !== -1 && end > start
            ? raw.slice(start, end + 1)
            : raw;
        let status: RenderStatus =
          finalStatus === 'unusable' ? 'unusable' : 'error';
        return {
          status,
          value: json.trim(),
          alive,
          id:
            resolvedElement.dataset.prerenderId ??
            errorElement?.dataset.prerenderId ??
            undefined,
          nonce:
            resolvedElement.dataset.prerenderNonce ??
            errorElement?.dataset.prerenderNonce ??
            undefined,
        } as RenderCapture;
      } else {
        // A field's value is a property, which HTML text leaves out, so a
        // stored page would show a filled field empty until the app draws it.
        for (let input of resolvedElement.querySelectorAll('input')) {
          let typed = !['password', 'checkbox', 'radio', 'file'].includes(
            input.type,
          );
          if (typed && input.value !== input.defaultValue) {
            input.setAttribute('value', input.value);
          }
        }
        if (capture === 'innerHTML') {
          return {
            status: finalStatus,
            value: resolvedElement.innerHTML ?? '',
            alive,
            id: resolvedElement.dataset.prerenderId ?? undefined,
            nonce: resolvedElement.dataset.prerenderNonce ?? undefined,
          } as RenderCapture;
        }
        if (capture === 'textContent') {
          // For markdown-format renders, prefer the most specific container.
          //   1. `[data-markdown-output]` (CS-10784) — emitted by the default
          //      `static markdown` fallback on CardDef/FieldDef/FileDef. The
          //      fallback also renders a hidden HTML source sibling that
          //      `display:none` does NOT exclude from `textContent`, so we
          //      MUST narrow the capture to this output node specifically;
          //      otherwise the source HTML's text would contaminate the
          //      converted markdown.
          //   2. `[data-markdown-render-container]` (CS-10781) — the route-
          //      level whitespace-preserving wrapper around any markdown
          //      template's output. Authored markdown templates render
          //      directly into this container.
          //   3. The resolved element itself — covers `renderMeta`, which
          //      uses textContent but has no markdown wrapper.
          let markdownOutput = resolvedElement.querySelector(
            '[data-markdown-output]',
          ) as HTMLElement | null;
          let markdownContainer = resolvedElement.querySelector(
            '[data-markdown-render-container]',
          ) as HTMLElement | null;
          let target = markdownOutput ?? markdownContainer ?? resolvedElement;
          return {
            status: finalStatus,
            value: target.textContent ?? '',
            alive,
            id: resolvedElement.dataset.prerenderId ?? undefined,
            nonce: resolvedElement.dataset.prerenderNonce ?? undefined,
          } as RenderCapture;
        }
        const firstChild = resolvedElement.children[0] as
          | (HTMLElement & {
              textContent: string;
              innerHTML: string;
              outerHTML: string;
            })
          | undefined;
        if (!firstChild) {
          let cardId = resolvedElement.dataset.prerenderId ?? null;
          let deps = cardId
            ? Array.from(
                new Set(
                  cardId.endsWith('.json')
                    ? [cardId, cardId.replace(/\.json$/, '')]
                    : [cardId, `${cardId}.json`],
                ),
              )
            : [];
          return {
            status: 'error',
            value: JSON.stringify({
              type: 'instance-error',
              error: {
                id: cardId,
                status: 500,
                title: 'Invalid render response',
                message:
                  '[data-prerender] has no child element to capture (render produced no root element)',
                additionalErrors: null,
                deps,
              },
            }),
            alive,
            id: resolvedElement.dataset.prerenderId ?? undefined,
            nonce: resolvedElement.dataset.prerenderNonce ?? undefined,
          } as RenderCapture;
        }
        return {
          status: finalStatus,
          value: (firstChild as any)[capture]!,
          alive,
          id: resolvedElement.dataset.prerenderId ?? undefined,
          nonce: resolvedElement.dataset.prerenderNonce ?? undefined,
        } as RenderCapture;
      }
    },
    capture,
    statuses,
    opts.expectedId,
    opts?.expectedNonce ?? null,
  );
  if (timings) {
    timings.readMs = Math.round(performance.now() - readStart);
  }
  if (opts?.simulateTimeoutMs) {
    await delay(opts.simulateTimeoutMs);
  }
  return result;
}

// The engine-side name for one captured image; aliased to the wire type so
// the two cannot drift — `render-runner.ts` assigns these straight into the
// response's `captures`.
export type CaptureRequestItem = CaptureResult;

export interface PrerenderCapture {
  // One item per requested capture; a single "default" entry for a singular
  // (non-batch) request. Always at least one item on success.
  captures: CaptureRequestItem[];
  // The encoding of every capture in this render: pdf output is singular-only
  // (the shared parse refuses it in batch entries), so a batch is always
  // raster and the response-level contentType stays single-valued.
  contentType: CaptureContentType;
  // Per-step wall-clock across the shared render, for stage telemetry:
  // navigation (route transition + path settle), the prerender settle wait
  // (including any envelope-box wait), the image/font paint wait, and the
  // capture stage (viewport switches + CDP captures). One record per
  // render; a batch whose entries span several envelopes re-renders per
  // envelope, and each stage sums across those re-renders. Together these
  // account for nearly all of the render wall; the remainder is the terminal
  // error probe and dimension reads.
  stepTimings: CaptureStepTimings;
}

export interface CaptureStepTimings {
  navMs: number;
  settleMs: number;
  imagePaintMs: number;
  cdpCaptureMs: number;
}

// Block in the browser context until images, CSS background-image URLs, and
// fonts have finished loading, then yield one animation frame so the browser
// actually paints the result. Resolves on `error` events too — we'd rather
// capture a broken-image placeholder than hang the capture. (An image refused
// because the render's session is over fails the capture afterwards: see
// `sessionOverError`.) Internal timeout (10s) guards against a slow or
// auth-failing image stalling the whole flow indefinitely.
// The full budget for the pre-loop wait that covers the initial resource load.
const IMAGE_PAINT_WAIT_MS = 10_000;
// A far tighter budget for the per-viewport-switch re-wait inside a batch. This
// call runs once per switch (up to `CAPTURE_MAX_BATCH_ENTRIES - 1` times), so a
// single slow or hanging image must not spend the full initial budget here and
// multiply across entries — that would blow past the render timeout and fail
// the whole batch instead of returning one stale capture among good ones.
const VIEWPORT_SWITCH_PAINT_WAIT_MS = 2_000;
// How long the requests that ask why a capture was refused something may take
// together. One whose answer doesn't arrive in time doesn't fail the capture.
const REFUSAL_CHECK_MS = 2_000;

// Wait for `<img>` element loads, CSS background-image fetches, and fonts that
// the settle hook does not track, so the capture doesn't race them. The
// browser-side work (a `document.querySelectorAll('*')` walk to find background
// URLs, a probe `Image()` per distinct URL, `document.fonts.ready`) runs every
// call regardless of whether anything is pending, all raced against
// `timeoutMs`; the timeout bounds the combined wait, so one slow/hanging
// resource costs the whole budget. Callers pass a small budget where this runs
// repeatedly (see `VIEWPORT_SWITCH_PAINT_WAIT_MS`).
async function waitForImagePaint(
  page: Page,
  timeoutMs = IMAGE_PAINT_WAIT_MS,
): Promise<void> {
  let log = logger('prerenderer');
  let summary = await page.evaluate(async (TIMEOUT_MS) => {
    let race = <T>(p: Promise<T>): Promise<T | 'timeout'> =>
      Promise.race([
        p,
        // The render route holds back the page's own timers, so the limit is
        // an abort signal's.
        new Promise<'timeout'>((r) =>
          AbortSignal.timeout(TIMEOUT_MS).addEventListener(
            'abort',
            () => r('timeout'),
            { once: true },
          ),
        ),
      ]);

    let pendingImgs = Array.from(document.images).filter((i) => !i.complete);
    let imgWait = Promise.all(
      pendingImgs.map(
        (i) =>
          new Promise<void>((res) => {
            i.addEventListener('load', () => res(), { once: true });
            i.addEventListener('error', () => res(), { once: true });
          }),
      ),
    );

    let bgUrls = new Set<string>();
    for (let el of Array.from(document.querySelectorAll('*'))) {
      let bg = getComputedStyle(el as HTMLElement).backgroundImage;
      if (!bg || bg === 'none') continue;
      for (let m of bg.matchAll(/url\((["']?)(.+?)\1\)/g)) {
        let url = m[2];
        if (url && !url.startsWith('data:')) bgUrls.add(url);
      }
    }
    let bgWait = Promise.all(
      Array.from(bgUrls).map(
        (u) =>
          new Promise<void>((res) => {
            let probe = new Image();
            probe.addEventListener('load', () => res(), { once: true });
            probe.addEventListener('error', () => res(), { once: true });
            probe.src = u;
          }),
      ),
    );

    let fontWait = (document as any).fonts
      ? (document as any).fonts.ready
      : Promise.resolve();

    let outcome = await race(Promise.all([imgWait, bgWait, fontWait]));
    await new Promise<void>((r) => requestAnimationFrame(() => r()));
    return {
      pendingImgs: pendingImgs.length,
      bgUrls: bgUrls.size,
      timedOut: outcome === 'timeout',
    };
  }, timeoutMs);
  log.debug(
    `waitForImagePaint done url=${page.url()} pendingImgs=${summary.pendingImgs} bgUrls=${summary.bgUrls} timedOut=${summary.timedOut}`,
  );
}

// The error of a render that was refused something because its session had
// expired or been revoked, or undefined when the capture can go ahead. A file
// refused or missing for another reason is the card's to show as it does.
//
// It is for requests that never pass through the host's fetch, where the
// render's auth guard hears of a refusal: images, videos, and a file a
// capture-only component fetches itself. It reads them from the tab's network
// events, since the page may no longer show what was refused: a component can
// replace a broken image with a fallback.
//
// Those events don't carry the refusal's wording, so each refused URL is
// requested again from the page, through the auth service worker that puts
// the tab's session on such requests. A session that is over stays over, so
// the realm refuses the second request as it did the first.
async function sessionOverError(
  page: Page,
  opts: Pick<CaptureOptions, 'expectedId' | 'renderStartedAt'>,
): Promise<RenderError | undefined> {
  let urls = getRefusedNetworkRequests(page, opts.renderStartedAt ?? 0);
  if (urls.length === 0) {
    return undefined;
  }
  let refusals = await page.evaluate(
    async (refusedUrls, timeoutMs) => {
      // The render route holds back the page's own timers, so the limit is
      // the signal's.
      let signal = AbortSignal.timeout(timeoutMs);
      let answers = await Promise.all(
        refusedUrls.map(async (url) => {
          try {
            let response = await fetch(url, { signal });
            if (response.status !== 401) {
              await response.body?.cancel();
              return undefined;
            }
            return { url, body: await response.text() };
          } catch {
            // Another origin that doesn't allow the read, a network failure,
            // or no answer in time.
            return undefined;
          }
        }),
      );
      return answers.filter((answer) => answer !== undefined);
    },
    urls,
    REFUSAL_CHECK_MS,
  );
  for (let { url, body } of refusals) {
    let error = await CardError.fromFetchResponse(
      url,
      new Response(body, { status: 401, statusText: 'Unauthorized' }),
    );
    if (error.sessionExpired) {
      return {
        type: 'instance-error',
        error: {
          ...serializableError(error),
          deps: fallbackRenderDeps(opts.expectedId),
        },
      };
    }
  }
  return undefined;
}

// Puppeteer's default launch viewport (no `defaultViewport` override). Used to
// restore a pooled page when we can't read its prior viewport — the canonical
interface ResolvedViewport {
  width: number;
  height: number;
  deviceScaleFactor: number;
}

// Turn a capture spec into the list of entries to capture. A batch spec
// (`captures`) is taken as-is (already merged + validated by the shared
// capture-spec parse); a singular spec becomes a single entry named
// "default".
function normalizeCaptureEntries(
  captureSpec: CaptureRequestSpec | undefined,
): CaptureRequestEntry[] {
  if (captureSpec?.captures && captureSpec.captures.length > 0) {
    return captureSpec.captures;
  }
  let {
    viewport,
    deviceScaleFactor,
    fullPage,
    clip,
    target,
    envelope,
    type,
    media,
  } = captureSpec ?? {};
  return [
    {
      name: 'default',
      viewport,
      deviceScaleFactor,
      fullPage,
      clip,
      target,
      envelope,
      type,
      media,
    },
  ];
}

// Whether an entry asks for a viewport different from the page default.
function entryOverridesViewport(entry: CaptureRequestEntry): boolean {
  return entry.viewport != null || entry.deviceScaleFactor != null;
}

// Resolve an entry's target viewport, filling unspecified fields from the base
// (the page's original viewport, or the launch default).
function resolveViewport(
  entry: CaptureRequestEntry,
  base: ResolvedViewport,
): ResolvedViewport {
  return {
    width: entry.viewport?.width ?? base.width,
    height: entry.viewport?.height ?? base.height,
    deviceScaleFactor: entry.deviceScaleFactor ?? base.deviceScaleFactor,
  };
}

function sameViewport(a: ResolvedViewport, b: ResolvedViewport): boolean {
  return (
    a.width === b.width &&
    a.height === b.height &&
    a.deviceScaleFactor === b.deviceScaleFactor
  );
}

// Whether an entry renders into a parent-owned envelope box (fitted) rather
// than filling the viewport (isolated/embedded).
function entryHasEnvelope(
  entry: CaptureRequestEntry,
): entry is CaptureRequestEntry & {
  envelope: { width: number; height: number };
} {
  return entry.envelope != null;
}

function sameEnvelope(
  a: { width: number; height: number } | undefined,
  b: { width: number; height: number } | undefined,
): boolean {
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  return a.width === b.width && a.height === b.height;
}

// The page viewport an entry captures at. An envelope entry pins its box to
// the viewport origin at the envelope's size, so the viewport IS the envelope
// and the plain viewport capture captures the box whole. A non-envelope
// entry uses its resolved viewport override.
function viewportForEntry(
  entry: CaptureRequestEntry,
  base: ResolvedViewport,
): ResolvedViewport {
  if (entryHasEnvelope(entry)) {
    return {
      width: entry.envelope.width,
      height: entry.envelope.height,
      deviceScaleFactor: entry.deviceScaleFactor ?? base.deviceScaleFactor,
    };
  }
  return resolveViewport(entry, base);
}

// Surface a terminal prerender error (error/unusable) after a settle so we
// return it rather than capturing a skeleton/error frame. Reuses the
// same data-attribute signaling as the HTML capture path.
async function detectTerminalPrerenderError(
  page: Page,
): Promise<{ status: 'error' | 'unusable'; raw: string } | null> {
  return await page.evaluate(() => {
    let elements = Array.from(
      document.querySelectorAll('[data-prerender]'),
    ) as HTMLElement[];
    // An error raised before the render template mounts is written to a
    // container the host adds for it, and the template's own container then
    // mounts with the failed status and no error in it. So a container with no
    // error text is reported only when no other one says what failed.
    let withoutText: { status: 'error' | 'unusable'; raw: string } | null =
      null;
    for (let element of elements) {
      let status = element.dataset.prerenderStatus ?? '';
      if (status === 'error' || status === 'unusable') {
        let errorElement = element.querySelector(
          '[data-prerender-error]',
        ) as HTMLElement | null;
        let raw = (
          errorElement?.textContent ??
          errorElement?.innerHTML ??
          ''
        ).trim();
        let terminal = { status: status as 'error' | 'unusable', raw };
        if (raw.length > 0) {
          return terminal;
        }
        withoutText ??= terminal;
      }
    }
    if (withoutText) {
      return withoutText;
    }
    let stray = document.querySelector(
      '[data-prerender-error]',
    ) as HTMLElement | null;
    if (stray) {
      let raw = (stray.textContent ?? stray.innerHTML ?? '').trim();
      if (raw.length > 0) {
        return { status: 'error' as const, raw };
      }
    }
    return null;
  });
}

// Wait until the envelope box reflects the requested size — the deterministic
// signal that a (query-param-only) re-transition's model refresh has flushed
// to the DOM. The parent render status stays 'ready' across an envelope
// change, so waitForPrerenderSettle alone can't distinguish the new box from
// the old one.
// When `slotName` is given, only an envelope whose `data-render-capture`
// names that slot satisfies the wait — the stale-render guard for
// consecutive render-based captures whose declared boxes coincide (the box
// dimensions alone can't tell slot A's settled render from slot B's).
async function waitForEnvelopeBox(
  page: Page,
  envelope: { width: number; height: number },
  opts: CaptureOptions,
  slotName?: string,
): Promise<void> {
  await page.waitForFunction(
    (w: number, h: number, name: string | null) => {
      let el: HTMLElement | null = null;
      for (let candidate of document.querySelectorAll<HTMLElement>(
        '[data-render-envelope]',
      )) {
        if (
          name === null ||
          candidate.getAttribute('data-render-capture') === name
        ) {
          el = candidate;
          break;
        }
      }
      if (!el) {
        return false;
      }
      return el.offsetWidth === w && el.offsetHeight === h;
    },
    { timeout: effectiveRouteWaitTimeoutMs(opts) },
    envelope.width,
    envelope.height,
    slotName ?? null,
  );
}

// Prove this slot's own render is on the page before a pdf capture. The raster
// path gets this ordering from waitForEnvelopeBox (it matches the slot's named
// envelope at its declared size); a pdf slot declares no box, so its template
// carries a boxless `display: contents` marker (`data-render-capture` named
// for the slot) that this waits on instead. Without it, a fully settled
// *previous* render already satisfies every other wait on this path — the route
// path suffix and prerender settle stay ready across a same-card sub-route
// transition, and the pending-clear wait reads a prior render's absent
// `data-capture-pending` as ready on its first evaluation — so `page.pdf()`
// could paginate the wrong document (the prior pdf slot, or a preceding format
// group's display-format DOM) into this slot's manifest entry.
async function waitForRenderSlotMarker(
  page: Page,
  slotName: string,
  opts: CaptureOptions,
): Promise<void> {
  await page.waitForFunction(
    (name: string) => {
      for (let el of document.querySelectorAll('[data-render-capture]')) {
        if (el.getAttribute('data-render-capture') === name) {
          return true;
        }
      }
      return false;
    },
    { timeout: effectiveRouteWaitTimeoutMs(opts) },
    slotName,
  );
}

// Let a viewport change reflow + paint without re-running the full settle hook
// (two animation frames). Batch captures share one settle; only the viewport
// resize between entries needs to flush.
async function waitForReflow(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
}

// Paint the declared background behind the whole page for the duration of a
// capture. Inline styles on <html> and <body> win over app CSS and restore
// cleanly to '' after. 'transparent' pairs with `omitBackground` in the
// capture call — both html and body must be non-opaque or Chromium's
// compositor paints them over the removed default background.
async function setCaptureBackground(
  page: Page,
  background: string | null,
): Promise<void> {
  await page.evaluate((value: string) => {
    document.documentElement.style.background = value;
    if (document.body) {
      document.body.style.background = value;
    }
  }, background ?? '');
}

// `page.pdf()` writes the page's `document.title` into the PDF's Title
// metadata — the name a PDF viewer shows for the document — and a render
// page's own title is the host app's. Retitle the page for the print job with
// the declared slot's resolved title, else the title of the card or file the
// render route has on the page. Returns the page's prior title so the pooled
// page can be restored.
async function retitleForPdf(
  page: Page,
  declaredTitle: string | undefined,
): Promise<string> {
  return await page.evaluate((declared: string | null) => {
    let prior = document.title;
    let title = declared;
    if (title === null) {
      let instance = (globalThis as any).__renderModel?.instance;
      title =
        instance?.cardTitle ??
        (typeof instance?.name === 'string'
          ? instance.name.replace(/\.[^.]+$/, '')
          : null);
    }
    if (typeof title === 'string' && title.trim() !== '') {
      document.title = title;
    }
    return prior;
  }, declaredTitle ?? null);
}

async function captureOneEntry(
  page: Page,
  renderId: string,
  entry: CaptureRequestEntry,
  deviceScaleFactor: number,
  output?: DeclaredEntryOutput,
  pdfTitle?: string,
): Promise<CaptureRequestItem | RenderError> {
  // A pdf capture paginates the settled render onto paper instead of
  // rasterizing the viewport: same settle sequence and emulated media as a
  // raster capture, but `page.pdf()` lays the document out at the paper's
  // content width (the card's own `@page { size }` rule, or Chrome's default
  // paper), not at a capture viewport — which is why the shared parse refuses
  // a viewport on a pdf spec. The bounds (page count, byte size) exist only
  // once Chrome has paginated, so they are enforced here, the fullPage
  // late-check pattern.
  if (entry.type === 'pdf') {
    // Defensive: every wire surface (the realm-server request bodies and the
    // prerender server's /prerender-capture route) refuses these
    // combinations through the shared parse; this guards the in-process
    // callers that assemble capture entries directly.
    if (entry.target || entry.clip || entry.fullPage || entry.viewport) {
      return buildInvalidRenderResponseError(
        renderId,
        `capture "${entry.name}" cannot combine pdf output with target, clip, fullPage, or viewport`,
        { title: 'Invalid capture spec' },
      );
    }
    // The render already settled under the spec's media (emulated in
    // `runCapture` so the layout and image-paint wait ran under it).
    // `page.pdf()`, though, forces `print` media for the print job whatever
    // the page currently emulates — so a `media=screen` pdf would still
    // paginate the print layout unless screen is emulated first. Pin the
    // emulated media to the spec's own value: `print` re-asserts what the
    // settle already used, `screen` overrides `page.pdf()`'s print default so
    // the paged document matches the raster path's render. Cleared in
    // `finally` so a reused pooled page carries no media override into the
    // next capture (the outer `runCapture` restore is idempotent with
    // this one).
    let media = entry.media ?? 'screen';
    await page.emulateMediaType(media);
    let priorTitle: string | undefined;
    try {
      priorTitle = await retitleForPdf(page, pdfTitle);
      let bytes = await page.pdf({
        printBackground: true,
        // The author's own `@page { size: … }` rule wins; Chrome's default
        // paper applies when the card declares none.
        preferCSSPageSize: true,
      });
      let bounds = checkPdfCaptureBounds(entry.name, bytes);
      if (bounds.error !== undefined) {
        return buildInvalidRenderResponseError(renderId, bounds.error, {
          title: 'PDF capture too large',
        });
      }
      return {
        name: entry.name,
        base64: Buffer.from(bytes).toString('base64'),
        // Pagination has no single pixel extent; the scale is the render's,
        // reported for parity with raster captures.
        deviceScaleFactor,
        pageCount: bounds.pageCount,
      };
    } finally {
      // Restore the default (screen) media and the page's own title so the
      // next capture on this pooled page renders exactly as an un-emulated one
      // would.
      try {
        await page.emulateMediaType();
        if (priorTitle !== undefined) {
          await page.evaluate((title: string) => {
            document.title = title;
          }, priorTitle);
        }
      } catch {
        // Page may be closing/evicted; a best-effort restore is enough.
      }
    }
  }
  // A `target` is an element-handle capture, a capture call distinct from
  // the page-level one below: it crops to the first match's box and honors no
  // clip/fullPage (rejected above). `page.$` runs the selector through
  // `document.querySelector`, so a selector that matches nothing, or is not a
  // valid CSS selector (including an XPath-shaped string, which querySelector
  // cannot execute), is a capture error naming the selector rather than an
  // uncaught throw or a wrong crop.
  if (entry.target) {
    let handle: ElementHandle<Element> | null;
    try {
      handle = await page.$(entry.target);
    } catch (err) {
      return buildInvalidRenderResponseError(
        renderId,
        `capture "${entry.name}" target selector is invalid: ${entry.target}`,
        { title: 'Invalid capture spec' },
      );
    }
    if (!handle) {
      return buildInvalidRenderResponseError(
        renderId,
        `capture "${entry.name}" target matched no element: ${entry.target}`,
        { title: 'Capture target not found' },
      );
    }
    try {
      // An element's extent is as unknowable at parse time as a fullPage
      // document's, so the same physical-pixel cap is enforced here, before
      // Chromium is asked for a texture past it.
      let box = await handle.boundingBox();
      if (
        box &&
        (box.width * deviceScaleFactor > CAPTURE_MAX_PHYSICAL_EDGE_PX ||
          box.height * deviceScaleFactor > CAPTURE_MAX_PHYSICAL_EDGE_PX)
      ) {
        return buildInvalidRenderResponseError(
          renderId,
          `target capture "${entry.name}" of ${Math.round(box.width)}x${Math.round(box.height)} CSS px at ${deviceScaleFactor}x exceeds ${CAPTURE_MAX_PHYSICAL_EDGE_PX} physical pixels per edge`,
          { title: 'Capture too large' },
        );
      }
      let base64 = (await handle.screenshot({
        encoding: 'base64',
        type: 'png',
      })) as string;
      // The element capture's extent is Chromium's, not ours to predict, so
      // the reported CSS dims come from the PNG's IHDR (physical px at bytes
      // 16..23) divided back by the scale in effect — report and bytes cannot
      // disagree.
      let header = Buffer.from(base64.slice(0, 48), 'base64');
      return {
        name: entry.name,
        base64,
        width: Math.round(header.readUInt32BE(16) / deviceScaleFactor),
        height: Math.round(header.readUInt32BE(20) / deviceScaleFactor),
        deviceScaleFactor,
      };
    } finally {
      await handle.dispose();
    }
  }
  // Reported CSS dimensions of the capture. `fullPage` reports the captured
  // document (derived from the PNG itself below, so report and bytes cannot
  // disagree); `clip` reports its own region; otherwise the viewport. Device
  // scale multiplies the PNG's physical pixels but not these CSS dims.
  let dims: { width: number; height: number };
  if (entry.fullPage) {
    // A fullPage capture's extent is the document's scroll size — a bound
    // no request-time validation can know, so the physical-pixel cap the
    // parse enforces for viewport/clip is enforced here. Chromium cannot
    // produce a texture past the cap anyway; failing by name beats
    // returning silently truncated bytes.
    dims = await page.evaluate(() => ({
      width: document.documentElement.scrollWidth,
      height: document.documentElement.scrollHeight,
    }));
    if (
      dims.width * deviceScaleFactor > CAPTURE_MAX_PHYSICAL_EDGE_PX ||
      dims.height * deviceScaleFactor > CAPTURE_MAX_PHYSICAL_EDGE_PX
    ) {
      return buildInvalidRenderResponseError(
        renderId,
        `fullPage capture "${entry.name}" of ${dims.width}x${dims.height} CSS px at ${deviceScaleFactor}x exceeds ${CAPTURE_MAX_PHYSICAL_EDGE_PX} physical pixels per edge`,
        { title: 'Capture too large' },
      );
    }
  } else if (entry.clip) {
    dims = { width: entry.clip.width, height: entry.clip.height };
  } else {
    dims = await page.evaluate(() => ({
      width: window.innerWidth,
      height: window.innerHeight,
    }));
  }
  // The fullPage dimension re-derivation below parses a PNG IHDR, so a
  // fullPage capture stays PNG regardless of a declared type (declared
  // entries never set fullPage; this is a defensive pin, not a reachable
  // branch).
  let imageType: RasterOutputType = entry.fullPage
    ? 'png'
    : (output?.type ?? 'png');
  let transparent = output?.background === 'transparent';
  let backgroundApplied = false;
  if (output) {
    await setCaptureBackground(
      page,
      transparent ? 'transparent' : output.background,
    );
    backgroundApplied = true;
  }
  let base64: string;
  try {
    base64 = (await page.screenshot({
      encoding: 'base64',
      type: imageType,
      // Pinned so the encoder's default can't drift the byte hash of a
      // stable render between puppeteer versions.
      ...(imageType === 'png' ? {} : { quality: CAPTURE_LOSSY_QUALITY }),
      ...(transparent ? { omitBackground: true } : {}),
      ...(entry.fullPage ? { fullPage: true } : {}),
      ...(entry.clip ? { clip: entry.clip } : {}),
    })) as string;
  } finally {
    if (backgroundApplied) {
      try {
        await setCaptureBackground(page, null);
      } catch {
        // Page may be closing/evicted; a best-effort restore is enough.
      }
    }
  }
  if (entry.fullPage) {
    // The scroll-size read above and the capture are two separate
    // measurements (Chromium sizes fullPage from its own layout metrics),
    // so the reported dims come from the PNG's IHDR: physical pixels at
    // bytes 16..23, divided back to CSS px by the scale in effect.
    let header = Buffer.from(base64.slice(0, 48), 'base64');
    dims = {
      width: Math.round(header.readUInt32BE(16) / deviceScaleFactor),
      height: Math.round(header.readUInt32BE(20) / deviceScaleFactor),
    };
  }
  return {
    name: entry.name,
    base64,
    width: dims.width,
    height: dims.height,
    deviceScaleFactor,
  };
}

// JPEG/WebP encoder quality for declared captures, pinned (see the quality
// note in captureOneEntry).
const CAPTURE_LOSSY_QUALITY = 90;

// How long a capture-only component may hold its `data-capture-pending`
// readiness signal before its slot's capture fails. Longer than the image
// paint budget: this covers real media decode (a video seek, a PDF page
// paint, a WebGL first frame) that image-paint waiting can't see. Keep it
// above runtime-common's `SHIM_RESOLVE_DEADLINE_MS`, so a component stalled
// on a shimmed `import()` fails with the specifier named rather than with
// this wait's own timeout.
const CAPTURE_PENDING_WAIT_MS = 15_000;

export async function runCapture(
  page: Page,
  // Declared captures capture `atom` too; the on-demand surfaces stay on
  // the narrower roster their parsers enforce.
  format: OnDemandCaptureFormat | DeclaredCaptureFormat,
  ancestorLevel: number,
  opts: CaptureOptions,
): Promise<PrerenderCapture | RenderError> {
  let captureSpec = opts?.captureSpec;
  let entries = normalizeCaptureEntries(captureSpec);
  log.debug(
    `runCapture start format=${format} ancestorLevel=${ancestorLevel} url=${page.url()} captures=${entries.length} captureSpec=${
      captureSpec ? JSON.stringify(captureSpec) : 'none'
    }`,
  );

  // Defensive: `fullPage`, `clip`, and `target` are mutually exclusive — a
  // fullPage capture ignores a clip, and an element (`target`) capture
  // honors neither. Every wire surface (the realm-server request bodies and
  // the prerender server's /prerender-capture route) already 400s these
  // through the shared capture-spec parse; this guards the in-process callers
  // that assemble capture options directly — fail cleanly rather than return
  // a silently-wrong capture.
  for (let entry of entries) {
    if (entry.fullPage && entry.clip) {
      return buildInvalidRenderResponseError(
        opts.expectedId,
        `capture "${entry.name}" cannot set both fullPage and clip`,
        { title: 'Invalid capture spec' },
      );
    }
    if (entry.target && entry.clip) {
      return buildInvalidRenderResponseError(
        opts.expectedId,
        `capture "${entry.name}" cannot set both target and clip`,
        { title: 'Invalid capture spec' },
      );
    }
    if (entry.target && entry.fullPage) {
      return buildInvalidRenderResponseError(
        opts.expectedId,
        `capture "${entry.name}" cannot set both target and fullPage`,
        { title: 'Invalid capture spec' },
      );
    }
    // pdf output is singular-only (one contentType per response); every wire
    // surface refuses a pdf batch through the shared parse, so this guards
    // the in-process callers that assemble capture options directly.
    if (entry.type === 'pdf' && entries.length > 1) {
      return buildInvalidRenderResponseError(
        opts.expectedId,
        `capture "${entry.name}" requests pdf output, which is only valid on a singular capture`,
        { title: 'Invalid capture spec' },
      );
    }
  }

  // A batch settles once and every entry captures that one render, so a
  // batch's entries must all render under the same CSS media — media emulation
  // is page-level and the settle can't be replayed per-entry. The shared parse
  // refuses a mixed-media batch; this guards direct prerender-server callers.
  let firstMedia = entries[0].media ?? 'screen';
  for (let entry of entries) {
    if ((entry.media ?? 'screen') !== firstMedia) {
      return buildInvalidRenderResponseError(
        opts.expectedId,
        `capture batch mixes media values (${firstMedia} and ${entry.media ?? 'screen'}); a batch renders under one media`,
        { title: 'Invalid capture spec' },
      );
    }
  }

  // Pooled pages are reused by the indexing HTML-capture path; a viewport left
  // at a caller-specified size (or 2× scale) would silently change subsequent
  // index prerenders. Snapshot the current viewport before overriding and
  // restore it in `finally`.
  //
  // The base geometry is the engine default, never the page's current
  // viewport: the ledger identity elides a default-valued viewport, so an
  // entry that specifies none *asserts* the default — a capture taken at
  // whatever geometry a pooled page was left in would persist and serve under
  // a hash claiming DEFAULT_CAPTURE_VIEWPORT until the source generation
  // bumps. A viewport override is therefore any explicit viewport /
  // deviceScaleFactor, an envelope (whose box is sized to the viewport), OR a
  // page not currently at the default — so every capture starts from the
  // geometry its identity claims.
  let originalViewport = page.viewport();
  let baseViewport: ResolvedViewport = { ...DEFAULT_CAPTURE_VIEWPORT };
  let pageAtBase =
    originalViewport != null &&
    sameViewport(
      {
        width: originalViewport.width,
        height: originalViewport.height,
        deviceScaleFactor:
          originalViewport.deviceScaleFactor ??
          DEFAULT_CAPTURE_VIEWPORT.deviceScaleFactor,
      },
      baseViewport,
    );
  let anyViewportOverride =
    !pageAtBase ||
    entries.some(
      (entry) => entryOverridesViewport(entry) || entryHasEnvelope(entry),
    );
  let viewportOverridden = false;
  let currentViewport = baseViewport;
  let currentEnvelope: { width: number; height: number } | undefined;

  // The CSS media the whole render settles under. A batch is uniform (guarded
  // above), so the first entry's media is the render's. `print` engages the
  // card's print CSS — `@page`, `@media print`, `break-*` — across the settle
  // and the image-paint wait, so the capture (a paged pdf or a raster of the
  // print layout) is of the print render, not a print veneer over a screen
  // one. `screen`, the default, needs no emulation: it is the media every
  // capture and the indexing HTML path have always rendered under, so the
  // common path never touches the pooled page's media state. Emulation is
  // sticky per-page, so a non-default media is restored in `finally`, the same
  // save/restore discipline the viewport gets.
  let renderMedia = firstMedia;
  let mediaEmulated = false;

  // Per-stage wall-clock accumulators for the capture's stepTimings.
  // `renderFor` can run more than once per batch (once per distinct
  // envelope), so the nav/settle/image stages sum across re-renders; the
  // capture stage sums the viewport switches and CDP captures, keeping
  // the stages disjoint.
  let navMs = 0;
  let settleMs = 0;
  let imagePaintMs = 0;
  let cdpCaptureMs = 0;

  // Transition render.html for the given envelope (undefined =
  // viewport-filling format) and wait for the render to settle. Returns a
  // RenderError on a terminal prerender error.
  let renderFor = async (
    envelope: { width: number; height: number } | undefined,
  ): Promise<RenderError | undefined> => {
    let htmlParams: TransitionParam[] = [format, String(ancestorLevel)];
    if (envelope) {
      // Envelope rides as query params on the render.html sub-route so a
      // batch of differing envelopes re-transitions the SAME hydrated card
      // (parent render model unchanged) into a new box — cheap vs
      // re-hydrating.
      htmlParams.push({
        queryParams: {
          envelopeWidth: String(envelope.width),
          envelopeHeight: String(envelope.height),
        },
      });
    }
    let stepStart = Date.now();
    await transitionTo(page, 'render.html', ...htmlParams);
    await waitForRoutePathSuffix(
      page,
      `/html/${format}/${ancestorLevel}`,
      opts,
    );
    navMs += Date.now() - stepStart;
    stepStart = Date.now();
    await waitForPrerenderSettle(page);
    if (envelope) {
      // A query-param-only re-transition leaves the path (and the parent
      // 'ready' status) unchanged, so wait on the box's applied size as the
      // signal that the model refresh flushed the new envelope to the DOM.
      await waitForEnvelopeBox(page, envelope, opts);
    }
    settleMs += Date.now() - stepStart;
    let terminal = await detectTerminalPrerenderError(page);
    if (terminal) {
      return renderCaptureToError(
        opts,
        { status: terminal.status, value: terminal.raw },
        'render.capture',
      );
    }
    // Settle hook only tracks store/loader generation + animation frames; it
    // does NOT wait for `<img>` element loads, CSS background-image fetches,
    // or fonts. Without this extra wait the capture races those resources
    // and produces empty avatars / missing thumbnails — and a container query
    // can reveal an image at one envelope size that a smaller one never
    // loaded, so every re-transition waits, not just the first render.
    // Bounded by an internal timeout so a slow / 401-looping image can't hang
    // the capture; an image-free render pays only the fast
    // no-pending-resources path.
    stepStart = Date.now();
    await waitForImagePaint(page);
    let sessionOver = await sessionOverError(page, opts);
    imagePaintMs += Date.now() - stepStart;
    return sessionOver;
  };

  try {
    // Set the first entry's viewport BEFORE the render transition so the card
    // lays out at the target size before we settle.
    let firstViewport = viewportForEntry(entries[0], baseViewport);
    if (anyViewportOverride) {
      await page.setViewport(firstViewport);
      viewportOverridden = true;
      currentViewport = firstViewport;
    }
    // Emulate the render's media BEFORE the transition so the card settles —
    // and the image-paint wait probes resources — under it, not after. Only a
    // non-default media touches the pooled page's state; `screen` renders as
    // it always has.
    if (renderMedia !== 'screen') {
      await page.emulateMediaType(renderMedia);
      mediaEmulated = true;
    }
    currentEnvelope = entries[0].envelope;

    let firstError = await renderFor(currentEnvelope);
    if (firstError) {
      return firstError;
    }

    let captures: CaptureRequestItem[] = [];
    for (let entry of entries) {
      let entryEnvelope = entry.envelope;
      let entryViewport = viewportForEntry(entry, baseViewport);
      if (!sameEnvelope(entryEnvelope, currentEnvelope)) {
        // Envelope changed: re-lay-out the same hydrated card in the new box
        // at the matching viewport, then re-settle (which also waits out any
        // image loads the new box triggers). `renderFor` accounts its own
        // time into the nav/settle/image stages.
        if (!sameViewport(entryViewport, currentViewport)) {
          await page.setViewport(entryViewport);
          currentViewport = entryViewport;
        }
        let stepError = await renderFor(entryEnvelope);
        if (stepError) {
          return stepError;
        }
        currentEnvelope = entryEnvelope;
      } else if (!sameViewport(entryViewport, currentViewport)) {
        // Same render, different viewport (a viewport-filling batch, or a
        // device-scale change): resize + reflow without a full re-settle.
        // Reflow first so the resize's srcset / media-query re-evaluation has
        // kicked off, then wait out any image loads it started — a width or
        // scale change can begin fetches that two animation frames alone
        // would race, capturing half-loaded imagery. Bounded far tighter than
        // the initial wait: this runs once per switch, so a slow/hanging image
        // can't spend the full budget and multiply across entries. When
        // nothing new loads, the wait costs only the DOM walk plus a frame.
        let switchStart = Date.now();
        await page.setViewport(entryViewport);
        await waitForReflow(page);
        await waitForImagePaint(page, VIEWPORT_SWITCH_PAINT_WAIT_MS);
        let sessionOver = await sessionOverError(page, opts);
        currentViewport = entryViewport;
        cdpCaptureMs += Date.now() - switchStart;
        if (sessionOver) {
          return sessionOver;
        }
      }
      let captureStart = Date.now();
      let item = await captureOneEntry(
        page,
        opts.expectedId,
        entry,
        currentViewport.deviceScaleFactor,
        opts?.entryOutput?.[entry.name],
        opts?.pdfTitle,
      );
      cdpCaptureMs += Date.now() - captureStart;
      if ('type' in item) {
        return item;
      }
      captures.push(item);
    }
    log.debug(
      `runCapture success format=${format} ancestorLevel=${ancestorLevel} captures=${captures.length} dims=${captures
        .map(
          (c) =>
            `${c.name}:${c.width ?? '-'}x${c.height ?? '-'}@${c.deviceScaleFactor}`,
        )
        .join(',')}`,
    );
    return {
      captures,
      // pdf is singular-only, so a batch is always raster; declared entries
      // carry their own per-slot contentType and never read this field.
      contentType: captureOutputContentType(
        entries.length === 1 ? (entries[0].type ?? 'png') : 'png',
      ),
      stepTimings: { navMs, settleMs, imagePaintMs, cdpCaptureMs },
    };
  } finally {
    if (viewportOverridden) {
      // Restore so the next reuse of this pooled page (including the indexing
      // HTML-capture path) sees the original viewport, not the caller's.
      try {
        await page.setViewport(originalViewport ?? DEFAULT_CAPTURE_VIEWPORT);
      } catch {
        // Page may be closing/evicted; a best-effort restore is enough.
      }
    }
    if (mediaEmulated) {
      // Clear the media override so the next reuse of this pooled page (the
      // indexing HTML-capture path, a screen-media capture) renders under
      // screen media, not this capture's print emulation.
      try {
        await page.emulateMediaType();
      } catch {
        // Page may be closing/evicted; a best-effort restore is enough.
      }
    }
  }
}

// One declared slot's effective capture parameters: the roster payload with
// declaration defaults applied plus its capture identity hash.
interface ResolvedDeclaredEntry {
  name: string;
  payload: DeclaredCaptureSpecPayload;
  specHash: string;
  deviceScaleFactor: number;
  // The encoded output. Raster types (`png`/`jpeg`/`webp`) rasterize a capture
  // box; `pdf` paginates the print-media render onto paper instead.
  outputType: CaptureOutputType;
  background: string;
  keyBy: 'generation' | 'file-content';
}

function renderErrorMessage(e: RenderError): string {
  return e.error?.message ?? 'capture failed';
}

// Wait for the capture-only component's explicit readiness signal: while its
// async content (media decode, canvas paint) is unready it renders a
// `data-capture-pending` attribute and removes it when painted. No such
// element means ready. A component that learns its content can never be
// ready (a corrupt or encrypted document, an undecodable video) swaps in a
// `data-capture-failed` attribute instead, which fails the slot
// immediately — a definitive failure shouldn't hold the affinity lane for
// the full pending budget on every retry. A component that resolves neither
// signal fails the slot at the timeout — persisting a byte-hashed unready
// frame would cache the wrong pixels until the next generation.
async function waitForCapturePendingClear(
  page: Page,
  renderId: string,
  name: string,
): Promise<RenderError | undefined> {
  try {
    // Mutation polling, not 'raf' and not an interval: pooled tabs are
    // backgrounded, where Chromium throttles animation frames AND timers —
    // under intensive timer throttling an in-page interval poll can fire
    // less than once per wait budget, timing this wait out after the
    // attribute was already removed (observed: removal ~100ms into the
    // wait, next poll never came within 15s). Mutation polling evaluates
    // once at injection (covering an already-clear or already-failed
    // document) and then on DOM changes, which is exactly when either
    // signal attribute flips. This pairs with the component-side contract
    // that both signals are written by direct DOM mutation — a tracked
    // re-render's flush rides the same throttled timers and would not
    // produce the mutation in time.
    await page.waitForFunction(
      () =>
        document.querySelector('[data-capture-failed]') != null ||
        document.querySelector('[data-capture-pending]') == null,
      { timeout: CAPTURE_PENDING_WAIT_MS, polling: 'mutation' },
    );
    // A component still signalling under either attribute's former name
    // reads here as no signal at all, so the wait above clears at once and
    // the capture persists whatever frame is on screen — a half-painted one,
    // or one the component already declared broken — as plausible bytes with
    // no error anywhere. Fail the slot instead, naming the attribute to
    // rename.
    let legacySignal = await page.evaluate(
      () =>
        ['data-screenshot-pending', 'data-screenshot-failed'].find(
          (attribute) => document.querySelector(`[${attribute}]`) != null,
        ) ?? null,
    );
    if (legacySignal) {
      return buildInvalidRenderResponseError(
        renderId,
        `capture-only component for capture "${name}" signals with ${legacySignal}, which is no longer read — rename it to ${legacySignal.replace('screenshot', 'capture')}`,
        { title: 'Capture render never painted' },
      );
    }
  } catch {
    return buildInvalidRenderResponseError(
      renderId,
      `capture-only component for capture "${name}" still signals data-capture-pending after ${CAPTURE_PENDING_WAIT_MS}ms`,
      { title: 'Capture render never painted' },
    );
  }
  // The failure attribute's value carries the component's stated cause into
  // the slot's error, so an unreadable document is distinguishable from a
  // hung component in the failure diagnostics.
  let failure = await page.evaluate(
    () =>
      document
        .querySelector('[data-capture-failed]')
        ?.getAttribute('data-capture-failed') ?? null,
  );
  if (failure != null) {
    return buildInvalidRenderResponseError(
      renderId,
      `capture-only component for capture "${name}" signaled data-capture-failed${
        failure && failure !== 'true' ? `: ${failure}` : ''
      }`,
      { title: 'Capture render reported failure' },
    );
  }
  return undefined;
}

// Capture one render-based declared entry through the dedicated
// render.capture route (format-based entries batch through
// runCapture instead). Two output shapes share this route because the
// component owns the same readiness contract (clearing `data-capture-pending`
// once painted) either way:
//   - raster: the route's template renders the capture-only component into a
//     fixed box sized to the declaration, so the viewport is set to that box
//     and the plain viewport capture captures it whole.
//   - pdf: the component renders the full document flow itself (multi-page via
//     print `break-*`/`@page` rules), so there is no capture box — the render
//     settles under emulated print media and `page.pdf()` paginates it onto
//     paper. The media emulation is restored in a `finally` so the pooled page
//     carries no print state into the next capture.
async function captureRenderBasedEntry(
  page: Page,
  resolved: ResolvedDeclaredEntry,
  opts: CaptureOptions,
): Promise<CaptureRequestItem | RenderError> {
  let { name, payload, deviceScaleFactor } = resolved;
  let isPdf = resolved.outputType === 'pdf';
  // A raster render-based slot always declares a capture box; a pdf one never
  // does (validation refuses raster geometry there).
  let box = isPdf
    ? undefined
    : { width: payload.width!, height: payload.height! };
  if (box) {
    await page.setViewport({ ...box, deviceScaleFactor });
  } else {
    // Emulate print media BEFORE the transition so the component settles — and
    // the image-paint wait probes resources — under it, matching how
    // runCapture emulates a batch's media.
    await page.emulateMediaType('print');
  }
  try {
    await transitionTo(page, 'render.capture', name);
    await waitForRoutePathSuffix(page, `/capture/${name}`, opts);
    await waitForPrerenderSettle(page);
    if (box) {
      await waitForEnvelopeBox(page, box, opts, name);
    } else {
      // pdf: no envelope box to size-match — wait on the slot's boxless marker
      // so a prior render's still-mounted DOM can't be paginated into this slot.
      await waitForRenderSlotMarker(page, name, opts);
    }
    let terminal = await detectTerminalPrerenderError(page);
    if (terminal) {
      return renderCaptureToError(
        opts,
        { status: terminal.status, value: terminal.raw },
        'render.capture',
      );
    }
    await waitForImagePaint(page);
    let pendingError = await waitForCapturePendingClear(
      page,
      opts.expectedId,
      name,
    );
    // Asked first, since a component whose media was refused signals a failure
    // that says nothing of the session.
    let sessionOver = await sessionOverError(page, opts);
    if (sessionOver) {
      return sessionOver;
    }
    if (pendingError) {
      return pendingError;
    }
    return await captureOneEntry(
      page,
      opts.expectedId,
      isPdf
        ? { name, type: 'pdf', media: 'print' }
        : { name, viewport: box, deviceScaleFactor },
      deviceScaleFactor,
      // A raster slot's output is an image type; a pdf slot carries its output
      // on the capture entry itself, so it needs no per-entry output override.
      isPdf
        ? undefined
        : {
            type: resolved.outputType as RasterOutputType,
            background: resolved.background,
          },
      payload.title,
    );
  } finally {
    if (isPdf) {
      try {
        await page.emulateMediaType();
      } catch {
        // Page may be closing/evicted; a best-effort restore is enough.
      }
    }
  }
}

// Capture the current rendering's declared captures (`static
// captures`) on the same warm tab a prerender-html visit just rendered
// on. `kind` names which of the URL's renderings is on the page — the card
// instance or the FileDef family — and selects that row's prior manifest
// from the shared args for carry-forward. Reads the merged roster from the
// render.captures route, carries forward file-content-keyed slots whose
// source bytes are unchanged, batches format-based entries per format
// through runCapture, and renders capture-only components through
// render.capture. Per-slot failures land in `errors` (the broken-links
// model: the visit publishes normally, the manifest omits the name). Only a
// roster-level failure, or a slot whose render lost its session, returns a
// RenderError: every later slot would meet the same refusal, and the visit
// that fails for it keeps the row's last good captures and is retried.
export async function captureDeclared(
  page: Page,
  args: DeclaredCaptureVisitArgs,
  kind: 'instance' | 'file',
  opts: CaptureOptions,
): Promise<DeclaredCaptureVisitResult | RenderError> {
  let priorManifest = args.priorManifests?.[kind] ?? null;
  log.debug(`captureDeclared start url=${page.url()}`);
  await transitionTo(page, 'render.captures');
  await waitForRoutePathSuffix(page, '/captures', opts);
  await waitForPrerenderSettle(page);
  let result = await captureResult(page, 'textContent', opts);
  if (result.status === 'error' || result.status === 'unusable') {
    return renderCaptureToError(opts, result, 'render.captures');
  }
  let roster: DeclaredCaptureRoster;
  try {
    let parsed = JSON.parse(result.value) as {
      roster?: DeclaredCaptureRoster;
    } | null;
    roster = parsed?.roster ?? {};
  } catch {
    return buildInvalidRenderResponseError(
      opts.expectedId,
      `render.captures returned a non-JSON response: ${result.value}`,
      { title: 'Invalid captures roster response' },
    );
  }
  let names = Object.keys(roster).sort();
  if (names.length === 0) {
    return { entries: [] };
  }

  let entries: DeclaredCaptureResult[] = [];
  let errors: DeclaredCaptureError[] = [];

  // The batch cap protects the visit's time budget the same way it protects
  // the on-demand sync wait; names are sorted, so which slots overflow is
  // deterministic rather than declaration-order-dependent.
  for (let name of names.slice(CAPTURE_MAX_BATCH_ENTRIES)) {
    errors.push({
      name,
      message: `declared captures exceed the capture cap of ${CAPTURE_MAX_BATCH_ENTRIES}; "${name}" was not captured`,
    });
  }

  let fresh: ResolvedDeclaredEntry[] = [];
  for (let name of names.slice(0, CAPTURE_MAX_BATCH_ENTRIES)) {
    let payload = roster[name];
    let specHash = await declaredCaptureSpecHash(name, payload);
    let outputType = payload.type ?? DEFAULT_RASTER_OUTPUT_TYPE;
    let resolved: ResolvedDeclaredEntry = {
      name,
      payload,
      specHash,
      deviceScaleFactor:
        payload.deviceScaleFactor ??
        DECLARED_CAPTURE_DEFAULT_DEVICE_SCALE_FACTOR,
      outputType,
      background: payload.background ?? CAPTURE_DEFAULT_BACKGROUND,
      keyBy: payload.keyBy ?? 'generation',
    };
    if (
      shouldCarryForwardDeclaredEntry({
        keyBy: resolved.keyBy,
        specHash,
        prior: priorManifest?.[name],
        contentHash: args.contentHash,
      })
    ) {
      // A carry-forward copies the prior manifest entry in persist, so its
      // geometry/page facts ride there, not on this result — carry the identity
      // fields plus the filename this render resolved, which replaces the prior
      // entry's. A pdf slot has no raster box to report.
      entries.push({
        name,
        specHash,
        ...(outputType === 'pdf'
          ? {}
          : {
              width: payload.width,
              height: payload.height,
              deviceScaleFactor: resolved.deviceScaleFactor,
            }),
        contentType: captureOutputContentType(outputType),
        outputType,
        keyBy: resolved.keyBy,
        ...(payload.useAsThumbnail ? { useAsThumbnail: true } : {}),
        ...(payload.filename !== undefined
          ? { filename: payload.filename }
          : {}),
        carriedForward: true,
      });
      continue;
    }
    fresh.push(resolved);
  }

  let finish = (
    resolved: ResolvedDeclaredEntry,
    item: CaptureRequestItem,
    captureMs: number,
  ) => {
    entries.push({
      name: resolved.name,
      specHash: resolved.specHash,
      // Raster captures carry pixel dimensions; a pdf carries a page count and
      // no single pixel extent — and no device scale, matching the manifest and
      // the carry-forward branch, which both omit it for a pdf. The item
      // reflects which one this render made.
      ...(resolved.outputType === 'pdf'
        ? {
            pageCount: item.pageCount,
          }
        : {
            width: item.width!,
            height: item.height!,
            deviceScaleFactor: item.deviceScaleFactor,
          }),
      contentType: captureOutputContentType(resolved.outputType),
      outputType: resolved.outputType,
      keyBy: resolved.keyBy,
      ...(resolved.payload.useAsThumbnail ? { useAsThumbnail: true } : {}),
      ...(resolved.payload.filename !== undefined
        ? { filename: resolved.payload.filename }
        : {}),
      base64: item.base64,
      captureMs,
    });
  };

  // A pdf entry paginates one print-media render onto paper — it cannot ride a
  // shared raster batch (pdf is singular-only) — so pdf slots are captured one
  // at a time, apart from the raster format groups and render-based slots.
  // Their per-card sub-cap is far lower than the raster batch cap because each
  // is much heavier; name-sorted, so which slots overflow is deterministic.
  let pdfEntries: ResolvedDeclaredEntry[] = [];
  let byFormat = new Map<DeclaredCaptureFormat, ResolvedDeclaredEntry[]>();
  let renderBased: ResolvedDeclaredEntry[] = [];
  for (let resolved of fresh) {
    if (resolved.outputType === 'pdf') {
      if (pdfEntries.length >= CAPTURE_MAX_PDF_ENTRIES) {
        errors.push({
          name: resolved.name,
          message: `declared pdf captures exceed the pdf capture cap of ${CAPTURE_MAX_PDF_ENTRIES}; "${resolved.name}" was not captured`,
        });
        continue;
      }
      pdfEntries.push(resolved);
    } else if (resolved.payload.render) {
      renderBased.push(resolved);
    } else {
      let format = resolved.payload.format!;
      let group = byFormat.get(format) ?? [];
      group.push(resolved);
      byFormat.set(format, group);
    }
  }

  for (let format of [...byFormat.keys()].sort()) {
    let group = byFormat.get(format)!;
    let captures: CaptureRequestEntry[] = group.map((resolved) =>
      // A format group holds only raster slots (pdf captures on its own path),
      // so every member declares a capture box.
      format === 'fitted'
        ? {
            name: resolved.name,
            envelope: {
              width: resolved.payload.width!,
              height: resolved.payload.height!,
            },
            deviceScaleFactor: resolved.deviceScaleFactor,
          }
        : {
            name: resolved.name,
            viewport: {
              width: resolved.payload.width!,
              height: resolved.payload.height!,
            },
            deviceScaleFactor: resolved.deviceScaleFactor,
          },
    );
    let entryOutput = Object.fromEntries(
      group.map((resolved) => [
        resolved.name,
        // pdf slots are captured on their own path below, never in a raster
        // format group, so this output type is always a raster image type.
        {
          type: resolved.outputType as RasterOutputType,
          background: resolved.background,
        },
      ]),
    );
    // One shared render serves the whole group, so each member records the
    // group's elapsed time — an upper bound on its own share, but the right
    // signal for "this slot's capture is slow" since the member cannot be
    // captured without paying for the group render.
    let groupStart = Date.now();
    let shot = await runCapture(page, format, 0, {
      ...opts,
      captureSpec: { captures },
      entryOutput,
    });
    let groupMs = Date.now() - groupStart;
    if ('type' in shot) {
      if (shot.error.sessionExpired) {
        return shot;
      }
      // A format group shares one render, so its failure fails every slot in
      // the group — but never the other groups or the visit.
      for (let resolved of group) {
        errors.push({
          name: resolved.name,
          message: renderErrorMessage(shot),
          captureMs: groupMs,
        });
      }
      continue;
    }
    for (let item of shot.captures) {
      let resolved = group.find((g) => g.name === item.name);
      if (resolved) {
        finish(resolved, item, groupMs);
      }
    }
  }

  // Each pdf slot renders and paginates on its own — pdf output is
  // singular-only, so it can't share a batch render — under print media. Its
  // source is either a viewport-filling format (batched through
  // runCapture, one entry) or a capture-only component (driven through
  // the render.capture route, which emulates print media itself). A per-slot
  // failure never fails the visit; it records under the broken-links model.
  if (pdfEntries.length > 0) {
    let originalViewport = page.viewport();
    try {
      for (let resolved of pdfEntries) {
        let entryStart = Date.now();
        try {
          let outcome: CaptureRequestItem | RenderError;
          if (resolved.payload.render) {
            outcome = await captureRenderBasedEntry(page, resolved, opts);
          } else {
            let entry: CaptureRequestEntry = {
              name: resolved.name,
              type: 'pdf',
              media: 'print',
            };
            let shot = await runCapture(page, resolved.payload.format!, 0, {
              ...opts,
              captureSpec: { captures: [entry] },
              pdfTitle: resolved.payload.title,
            });
            outcome =
              'type' in shot
                ? shot
                : (shot.captures.find((c) => c.name === resolved.name) ??
                  buildInvalidRenderResponseError(
                    opts.expectedId,
                    `pdf capture "${resolved.name}" produced no document`,
                    { title: 'PDF capture produced no document' },
                  ));
          }
          if ('type' in outcome) {
            if (outcome.error.sessionExpired) {
              return outcome;
            }
            errors.push({
              name: resolved.name,
              message: renderErrorMessage(outcome),
              captureMs: Date.now() - entryStart,
            });
          } else {
            finish(resolved, outcome, Date.now() - entryStart);
          }
        } catch (e: any) {
          errors.push({
            name: resolved.name,
            message: e?.message ?? String(e),
            captureMs: Date.now() - entryStart,
          });
        }
      }
    } finally {
      // A format-based pdf leaves runCapture's own restore in place; a
      // render-based one never overrode the viewport. Restore anyway so this
      // loop is self-contained regardless of which path ran.
      try {
        await page.setViewport(originalViewport ?? DEFAULT_CAPTURE_VIEWPORT);
      } catch {
        // Page may be closing/evicted; a best-effort restore is enough.
      }
    }
  }

  if (renderBased.length > 0) {
    let originalViewport = page.viewport();
    try {
      for (let resolved of renderBased) {
        let entryStart = Date.now();
        try {
          let outcome = await captureRenderBasedEntry(page, resolved, opts);
          if ('type' in outcome) {
            if (outcome.error.sessionExpired) {
              return outcome;
            }
            errors.push({
              name: resolved.name,
              message: renderErrorMessage(outcome),
              captureMs: Date.now() - entryStart,
            });
          } else {
            finish(resolved, outcome, Date.now() - entryStart);
          }
        } catch (e: any) {
          errors.push({
            name: resolved.name,
            message: e?.message ?? String(e),
            captureMs: Date.now() - entryStart,
          });
        }
      }
    } finally {
      // Restore so the next reuse of this pooled page sees the original
      // viewport, not the last capture box.
      try {
        await page.setViewport(originalViewport ?? DEFAULT_CAPTURE_VIEWPORT);
      } catch {
        // Page may be closing/evicted; a best-effort restore is enough.
      }
    }
  }

  log.debug(
    `captureDeclared done entries=${entries.length} errors=${errors.length}`,
  );
  return { entries, ...(errors.length > 0 ? { errors } : {}) };
}

// Best-effort CPU / heap capture via the CDP `Performance` domain. Runs
// out-of-process, so it works even when the page's JS thread is pegged
// and `page.evaluate` would block. Samples `Performance.getMetrics`
// twice ~CPU_SAMPLE_WINDOW_MS apart and diffs the cumulative
// ScriptDuration / TaskDuration (seconds) against wall-clock to derive
// the fraction of the window the main thread spent running JS / any
// task; reads JSHeapUsedSize (bytes) for the in-use heap. Any field
// that can't be read is omitted. Never throws.
async function captureCpuMetrics(page: Page): Promise<{
  scriptBusyFraction?: number;
  taskBusyFraction?: number;
  jsHeapUsedMB?: number;
}> {
  let client: CDPSession | undefined;
  try {
    client = await page.createCDPSession();
    await client.send('Performance.enable');
    let readMetrics = async (): Promise<Map<string, number>> => {
      let { metrics } = (await client!.send('Performance.getMetrics')) as {
        metrics: Array<{ name: string; value: number }>;
      };
      let map = new Map<string, number>();
      for (let m of metrics) {
        map.set(m.name, m.value);
      }
      return map;
    };
    let firstWall = Date.now();
    let first = await readMetrics();
    await new Promise((r) => setTimeout(r, CPU_SAMPLE_WINDOW_MS));
    let secondWall = Date.now();
    let second = await readMetrics();

    let wallSec = (secondWall - firstWall) / 1000;
    let result: {
      scriptBusyFraction?: number;
      taskBusyFraction?: number;
      jsHeapUsedMB?: number;
    } = {};

    let s1 = first.get('ScriptDuration');
    let s2 = second.get('ScriptDuration');
    if (typeof s1 === 'number' && typeof s2 === 'number' && wallSec > 0) {
      result.scriptBusyFraction = (s2 - s1) / wallSec;
    }
    let t1 = first.get('TaskDuration');
    let t2 = second.get('TaskDuration');
    if (typeof t1 === 'number' && typeof t2 === 'number' && wallSec > 0) {
      result.taskBusyFraction = (t2 - t1) / wallSec;
    }
    let heap = second.get('JSHeapUsedSize');
    if (typeof heap === 'number') {
      result.jsHeapUsedMB = heap / (1024 * 1024);
    }
    return result;
  } catch {
    // CDP unavailable (page closing, session race) — omit these fields.
    return {};
  } finally {
    try {
      await client?.detach();
    } catch {
      // Session may already be gone with the page; ignore.
    }
  }
}

// Optional metadata about the render `withTimeout` is wrapping. Carries
// the affinity key (so the affinity-scoped CPU profiler can gate on the
// exact target realm) and a human-readable label keyed by card url +
// format/pass, surfaced in the profiler's per-render log line. Both
// triggers degrade gracefully when this is omitted — the timeout-path
// sampler runs regardless, and the affinity trigger simply never fires
// without an affinity key.
export interface RenderProfileContext {
  affinityKey?: string;
  // e.g. `<card-url> isolated/0` — identifies which render produced the
  // profile in the per-render affinity-trigger log line.
  label?: string;
  // Structured identifiers for keying the heavyweight artifacts in the S3
  // sink (`env/realm/jobId/card/step/...`). `card` and `step` mirror what
  // `label` concatenates; `jobId` is the indexing job and is set only for
  // visits. The realm is recovered from `affinityKey`, so it isn't carried
  // here. All optional — the sink falls back to `no-<field>` segments.
  card?: string;
  step?: string;
  jobId?: string;
}

// Derives the S3 artifact-key fields from a render's profile context. The
// realm is recovered from the affinity key (which encodes it); card / step
// / jobId pass through. Used only for keying the heavyweight artifacts.
function artifactKeyPartsFor(
  profileContext: RenderProfileContext | undefined,
): Omit<ArtifactKeyParts, 'kind'> {
  let realm: string | undefined;
  if (profileContext?.affinityKey) {
    realm = fromAffinityKey(profileContext.affinityKey)?.affinityValue;
  }
  return {
    realm,
    jobId: profileContext?.jobId,
    card: profileContext?.card,
    step: profileContext?.step,
  };
}

// Runs `fn` under the affinity-scoped CPU profile (always: logs the top
// self-time frames, keyed by the render's label and wall-duration) and,
// when the artifact sink is configured and the matching per-mode flag is
// on, also persists the heavyweight blobs that don't fit a log line:
//
//   * full `.cpuprofile` — the raw of the same profile the summary comes
//     from, so it adds a flush, not a second CPU profiler;
//   * a streaming CDP trace — the one capture that survives a fully-wedged
//     renderer (browser-process drain, no main-thread `stop`);
//   * the cumulative heap allocation-sampling profile, read after the
//     render window so its per-render series shows what kept allocating.
//
// Used only by the affinity-scoped trigger, for renders whose affinity
// exactly matches the configured target.
//
// The render promise drives the return value directly — this resolves or
// rejects exactly as `fn` does, so the caller's error/timeout handling is
// unchanged and a render that hangs leaves this awaiting (the outer
// `withTimeout` race owns the timeout). Every capture runs alongside as a
// detached best-effort task bounded by `timeoutMs`: a render that hangs
// past its own timeout still stops the profiler / ends the trace at the
// bound rather than holding a CDP session open on the wedged page, and any
// capture or upload failure is swallowed so it never perturbs the render.
async function runWithAffinityProfile<T>(
  page: Page,
  fn: () => Promise<T>,
  timeoutMs: number,
  profileContext: RenderProfileContext | undefined,
): Promise<T> {
  // The heavyweight captures only matter when the sink is configured AND
  // the operator has flipped the matching flag — every gate short-circuits
  // on a cheap env read otherwise, so the default affinity behaviour
  // (summary log only) issues no extra CDP calls and pays nothing.
  let sinkOn = artifactSinkEnabled();
  let wantCpuProfile = sinkOn && shouldCaptureCpuProfile();
  let wantTrace = sinkOn && shouldCaptureTrace();
  let wantHeap = sinkOn && shouldCaptureHeap();
  let keyParts = artifactKeyPartsFor(profileContext);

  // Heap sampling is cumulative across the tab and must be running BEFORE
  // the render starts: otherwise the first targeted render's early (route
  // transition / module load) allocations land before the sampler attaches,
  // and that early growth is exactly what this mode is meant to diagnose.
  // `ensureHeapSampling` is idempotent per tab and never throws, so this
  // awaits a one-time setup on the first profiled render and is a no-op
  // thereafter.
  if (wantHeap) {
    await ensureHeapSampling(page);
  }

  let render = fn();
  let observe = () =>
    render.then(
      () => undefined,
      () => undefined,
    );

  // The streaming trace starts as early as possible and ends at
  // render-settle / `timeoutMs`. Drained straight into the sink's managed
  // upload so memory stays bounded even for a large trace.
  if (wantTrace) {
    void captureTraceStream(page, { run: observe, maxRunMs: timeoutMs })
      .then((stream) => {
        if (stream) {
          return uploadArtifact({ ...keyParts, kind: 'trace', body: stream });
        }
        return undefined;
      })
      .catch(() => {
        // Best-effort: a missing trace is a missing diagnostic.
      });
  }

  // Detached: the profile's log line is diagnostic and must not gate the
  // render's return. `profileWindow` observes `render` only for timing
  // (it never consumes the result/rejection) and stops on whichever of
  // render-settles / `timeoutMs` comes first. When the cpuprofile flag is
  // on, the same run's raw profile is flushed to the sink.
  void profileWindow(page, {
    samplingIntervalUs: AFFINITY_PROFILE_SAMPLING_INTERVAL_US,
    maxRunMs: timeoutMs,
    run: observe,
    onRawProfile: wantCpuProfile
      ? async (rawProfile) => {
          await uploadArtifact({
            ...keyParts,
            kind: 'cpuprofile',
            body: Buffer.from(JSON.stringify(rawProfile), 'utf8'),
          });
        }
      : undefined,
  })
    .then(async (summary) => {
      let top = formatTopFrames(summary);
      if (top && summary) {
        log.warn(
          `affinity CPU profile ${profileContext?.label ?? '<render>'}` +
            ` durationMs=${summary.durationMs}` +
            ` samples=${summary.totalSamples}` +
            ` topFrames: ${top}`,
        );
      }
      // The profiler window has closed (render settled or bound elapsed),
      // so the cumulative heap profile now reflects this render. Read and
      // flush it — each upload is a point in the per-render growth series.
      if (wantHeap) {
        let heapProfile = await captureHeapSamplingProfile(page);
        if (heapProfile) {
          await uploadArtifact({
            ...keyParts,
            kind: 'heap',
            body: heapProfile,
          });
        }
      }
    })
    .catch(() => {
      // Best-effort: profiling failures never perturb the render.
    });
  return render;
}

// What the host's `__boxelRenderDiagnostics` hook reports about a render in
// progress.
interface InPageTimeoutDiagnostics {
  cardDocsInFlight?: string[];
  fileMetaDocsInFlight?: string[];
  cardDocLoadsInFlight?: Array<{ url: string; ageMs: number }>;
  fileMetaDocLoadsInFlight?: Array<{ url: string; ageMs: number }>;
  recentCardDocLoads?: Array<{ url: string; ms: number }>;
  recentFileMetaLoads?: Array<{ url: string; ms: number }>;
  renderStage?: string;
  stageAgeMs?: number;
  buildModelMs?: BuildModelStagesMs;
  hydrateFieldsMs?: Record<string, number>;
  inFlightModuleImports?: string[];
  currentlyEvaluatingModule?: string | null;
  recentModuleEvaluations?: Array<{ url: string; ms: number }>;
  queryLoadsInFlight?: unknown[];
  recentQueryLoads?: unknown[];
}

// The timeout path's captures. Each field is written the moment its capture
// lands, so a collector cut off by the diagnostics budget still leaves
// everything it finished.
interface TimeoutPathCaptures {
  mainThreadResponsive: boolean | null;
  cpuMetrics: {
    scriptBusyFraction?: number;
    taskBusyFraction?: number;
    jsHeapUsedMB?: number;
  };
  cpuProfileTopFrames: string | null;
  pausedStack: PausedStackCapture | null;
  v8ProfStatus: string | null;
  dom: string | null;
  docsInFlight: number | null;
  richDiagnostics: InPageTimeoutDiagnostics | null;
  timerSummary: string | null;
  // Set by the caller once it stops waiting. The collector checks it before
  // starting each capture, so nothing new reaches a tab the render has
  // already handed back — a timed-out command render keeps its tab, and the
  // next command may already be rendering on it.
  abandoned: boolean;
}

function emptyTimeoutPathCaptures(): TimeoutPathCaptures {
  return {
    mainThreadResponsive: null,
    cpuMetrics: {},
    cpuProfileTopFrames: null,
    pausedStack: null,
    v8ProfStatus: null,
    dom: null,
    docsInFlight: null,
    richDiagnostics: null,
    timerSummary: null,
    abandoned: false,
  };
}

// Render-hang discriminators, captured only on the timeout path — the
// responsiveness probe and CPU sampling do real work, so they must never
// touch the success path. Order matters: the out-of-process / bounded
// signals run FIRST because they survive a wedged JS thread (the probe
// races a short timer; CPU capture and the debugger pause read via CDP).
// The in-page `page.evaluate` diagnostics run LAST and only when the thread
// is responsive — on a CPU-spinning render (exactly what this is meant to
// diagnose) an evaluate blocks until the protocol timeout.
//
// Never throws. The caller races this against the diagnostics budget, so it
// writes each result into `out` as it lands rather than returning them.
async function captureTimeoutPathDiagnostics(
  page: Page,
  out: TimeoutPathCaptures,
): Promise<void> {
  let wanted = () => !out.abandoned && !page.isClosed();

  let captureCpu = async () => {
    if (wanted()) {
      let cpuMetrics = await raceNodeTimeout(
        captureCpuMetrics(page),
        TIMEOUT_PATH_CPU_METRICS_BUDGET_MS,
      );
      out.cpuMetrics = cpuMetrics === TIMED_OUT ? {} : cpuMetrics;
    }
    // Out-of-process V8 CPU sample of the still-spinning renderer. At the
    // timeout cap a wedged render is still in its hot loop, and the CDP
    // sampling profiler keeps collecting stack samples even when the JS
    // thread is too pegged for `Performance.getMetrics` or `page.evaluate`
    // to answer — so this names the hot function the other timeout-path
    // signals can only point at. Runs for ALL realms (the cost lands only
    // on a render that already failed) and never on the success path.
    // Best-effort: resolves to null on any CDP error, and the whole capture
    // is capped so a renderer that never answers `Profiler.enable` can't
    // stall here.
    if (wanted()) {
      let summary = await raceNodeTimeout(
        profileWindow(page, {
          run: () =>
            new Promise<void>((resolve) =>
              setTimeout(resolve, TIMEOUT_PATH_CPU_SAMPLE_MS),
            ),
        }),
        TIMEOUT_PATH_CPU_PROFILE_BUDGET_MS,
      );
      out.cpuProfileTopFrames =
        summary === TIMED_OUT ? null : formatTopFrames(summary);
    }
  };

  // One-shot stack capture of the still-pegged renderer via
  // `Debugger.pause`. Where the CPU profiler above structurally can't
  // capture a hard wedge (its `stop` needs the pegged thread to serialize
  // the profile), a debugger pause lands inside the synchronous loop at the
  // next V8 interrupt check and reports the call frames directly — and it
  // adds zero overhead until the single pause, so it can't mask a
  // timing-sensitive wedge the way continuous sampling can. Out-of-process
  // (CDP), so it survives a pegged JS thread; only on the timeout path, so
  // it's free on a healthy render.
  let captureStack = async () => {
    if (wanted()) {
      out.pausedStack = await capturePausedCallStack(page, {
        budgetMs: TIMEOUT_PATH_PAUSE_STEP_BUDGET_MS,
      });
    }
  };

  try {
    if (wanted()) {
      try {
        out.mainThreadResponsive = (
          await probePageResponsive(page, RESPONSIVENESS_PROBE_MS)
        ).responsive;
      } catch {
        out.mainThreadResponsive = null;
      }
    }
    if (out.mainThreadResponsive === true) {
      await captureCpu();
      await captureStack();
    } else {
      // A thread that didn't answer the probe is the hard-peg case, where
      // the CPU captures typically wait out their caps for nothing. The
      // debugger pause is the capture built for it, so it goes first and is
      // sure to fit the budget.
      await captureStack();
      await captureCpu();
    }

    // In-page diagnostics last. Together with the signals above they tell
    // apart a CPU-spinning render (unresponsive thread, scriptBusyFraction
    // ≈ 1) from a render waiting on a resource (responsive thread, low
    // script fraction → look at pendingNetworkRequests for the hung fetch).
    // Gate on a responsive thread: a wedged one can't service
    // `page.evaluate`, so these would block until the protocol timeout —
    // skip them and lean on the out-of-process signals above.
    if (out.mainThreadResponsive === true && wanted()) {
      try {
        out.dom = await page.evaluate(() => {
          let el = document.querySelector('[data-prerender]');
          if (el) {
            return el.outerHTML;
          }
          let err = document.querySelector('[data-prerender-error]');
          return err?.outerHTML ?? null;
        });
        // Prefer the richer per-URL diagnostic hook when the host exposes
        // it; fall back to the count-only `__docsInFlight` so the old host
        // build path still produces a sensible log.
        out.richDiagnostics = await page.evaluate(() => {
          try {
            let diag = (globalThis as any).__boxelRenderDiagnostics;
            if (typeof diag === 'function') {
              let result = diag();
              return result && typeof result === 'object' ? result : null;
            }
          } catch {
            return null;
          }
          return null;
        });
        out.docsInFlight = await page.evaluate(() => {
          try {
            return (globalThis as any).__docsInFlight();
          } catch (error) {
            return null;
          }
        });
        out.timerSummary = await page.evaluate(() => {
          try {
            let summary = (globalThis as any).__boxelRenderTimerSummary;
            if (typeof summary === 'function') {
              return summary();
            }
            if (typeof summary === 'string') {
              return summary;
            }
          } catch {
            return null;
          }
          return null;
        });
      } catch {
        out.dom = null;
        out.docsInFlight = null;
        out.richDiagnostics = null;
        out.timerSummary = null;
      }
    }
  } catch (e) {
    log.debug('timeout-path diagnostics failed:', e);
  }
}

// The longest any one `waitForFunction` in `waitForFunctionUntil` runs: well
// inside the browser's protocol timeout, so the protocol call that carries
// the wait always ends before Chrome is taken to have stopped answering.
export const WAIT_SLICE_MS = 60_000;

// `page.waitForFunction` for a wait that may run longer than the browser's
// protocol timeout (`BROWSER_PROTOCOL_TIMEOUT_MS`). One `waitForFunction` holds
// a single protocol call open until its predicate passes, and Puppeteer fails
// that call, as a bare "Waiting failed", once the protocol timeout has gone
// by. So the wait is made of waits no longer than `WAIT_SLICE_MS`, each
// starting where the last one timed out, until the predicate passes or
// `timeoutMs` has gone by; then it throws Puppeteer's `TimeoutError`, as a
// single wait would. Any other failure is thrown with what caused it (see
// `describeWaitFailure`).
export async function waitForFunctionUntil<
  Params extends unknown[],
  Func extends EvaluateFunc<Params> = EvaluateFunc<Params>,
>(
  page: Pick<Page, 'waitForFunction'>,
  pageFunction: Func,
  options: {
    timeoutMs: number;
    signal?: AbortSignal;
    // Tests shrink it along with the browser's protocol timeout.
    sliceMs?: number;
  },
  ...args: Params
) {
  let sliceMs = options.sliceMs ?? WAIT_SLICE_MS;
  let deadline = Date.now() + options.timeoutMs;
  let signal = options.signal;
  for (;;) {
    // Puppeteer hears only an abort that lands while a wait is running, so a
    // signal that aborted before this slice, or between two slices, is
    // checked here. An abort ends the wait with the signal's reason, as
    // Puppeteer's own does, whatever that reason is named.
    if (signal?.aborted) {
      throw signal.reason;
    }
    let remainingMs = Math.max(1, deadline - Date.now());
    try {
      return await page.waitForFunction(
        pageFunction,
        {
          timeout: Math.min(remainingMs, sliceMs),
          ...(signal ? { signal } : {}),
        },
        ...args,
      );
    } catch (err) {
      if (signal?.aborted) {
        throw signal.reason;
      }
      if (isPuppeteerTimeoutError(err) && Date.now() < deadline) {
        continue;
      }
      throw describeWaitFailure(err);
    }
  }
}

function isPuppeteerTimeoutError(err: unknown): boolean {
  return err instanceof Error && err.name === 'TimeoutError';
}

// Puppeteer reports a wait whose protocol call failed as "Waiting failed" and
// keeps the reason in `cause`. The reason is what tells a reader which layer
// gave up, so it goes into the message; a protocol call that timed out also
// names the timeout it ran into.
export function describeWaitFailure(err: unknown): unknown {
  if (
    !(err instanceof Error) ||
    isPuppeteerTimeoutError(err) ||
    !(err.cause instanceof Error)
  ) {
    return err;
  }
  let cause = err.cause;
  let protocolTimeout =
    cause.name === 'ProtocolError' && /timed out/i.test(cause.message)
      ? ` (the browser's DevTools protocol timeout is ${BROWSER_PROTOCOL_TIMEOUT_MS} ms)`
      : '';
  let described = new Error(
    `${err.message}: ${cause.name}: ${cause.message}${protocolTimeout}`,
    { cause },
  );
  described.name = err.name;
  return described;
}

export async function withTimeout<T>(
  page: Page,
  // The id of the card, module, or file this render is for. A timeout error
  // carries it as its `id`; see `buildInvalidRenderResponseError` for why the
  // page's own address can't stand in for it.
  renderId: string,
  fn: () => Promise<T>,
  timeoutMs = cardRenderTimeout,
  profileContext?: RenderProfileContext,
  signal?: AbortSignal,
): Promise<T | RenderError> {
  // A caller that has already gone away gets no render at all — bail
  // before the render bookkeeping below so the counter stays balanced.
  throwIfAborted(signal, 'rendering');
  // Every render funnels through here, so this counter is the live
  // count of concurrent renders in this process. Capture it (including
  // this render) at the moment the race resolves — the timeout block
  // below reports it to distinguish a render starved by neighbours from
  // one stalled on its own.
  activeRenderCount++;
  let concurrentRenders: number;
  // Affinity-scoped CPU profiling (opt-in). When
  // `PRERENDER_PROFILE_AFFINITY` lists one or more affinity keys and
  // this render's affinity key is one of them, wrap the render work in a
  // CDP CPU profile and log the top self-time frames once it completes.
  // The gate short-circuits on the env read for every other realm, so
  // unrelated affinities issue no CDP calls and pay nothing. Profiling
  // the targeted realms' renders (fine-grained sampling, every render)
  // is the accepted cost of this trigger.
  let affinityTargets = getAffinityProfileTargets();
  let profileThisRender = shouldProfileAffinity(
    profileContext?.affinityKey,
    affinityTargets,
  );
  let renderFn = fn;
  if (profileThisRender) {
    renderFn = () =>
      runWithAffinityProfile(page, fn, timeoutMs, profileContext);
  }
  let result!: T | { timeout: true } | { rendererCrashed: true };
  let crashWatch = rendererCrash(page);
  // Capture the timeout timer so we can clear it once the race settles —
  // otherwise a render that finishes fast leaves a pending timer holding
  // the event loop for the full `timeoutMs`.
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let abortListener: (() => void) | undefined;
  try {
    let racers: Array<
      Promise<T | { timeout: true } | { rendererCrashed: true }>
    > = [
      crashWatch.crashed,
      renderFn().catch((err) => {
        // Puppeteer's own TimeoutError (from waitForFunction/waitForSelector)
        // should be treated the same as our outer timeout
        if (err instanceof Error && err.name === 'TimeoutError') {
          return { timeout: true } as { timeout: true };
        }
        throw err;
      }),
      new Promise<{ timeout: true }>((r) => {
        timeoutTimer = setTimeout(() => {
          r({ timeout: true });
        }, timeoutMs);
      }),
    ];
    if (signal) {
      // A client abort mid-render must interrupt the wait NOW — a
      // wedged renderer can pin the render promise until a protocol
      // timeout, long after anyone is listening for the result. Reject
      // (rather than resolve a timeout marker) so the cancel surfaces
      // as `PrerenderCancelledError` and skips the timeout-path
      // diagnostics below: those burn seconds of CDP probing to
      // explain a hang to a caller, and this caller is gone. The
      // abandoned render promise stays pending until the cancel
      // handler disposes the page; its eventual rejection is absorbed
      // by this settled race.
      racers.push(
        new Promise<never>((_resolve, reject) => {
          abortListener = () =>
            reject(
              new PrerenderCancelledError({
                state: 'rendering',
                reason:
                  typeof signal.reason === 'string' ? signal.reason : undefined,
              }),
            );
          // AbortSignal never replays `abort` for listeners attached
          // after the fact, so re-check before attaching. No await
          // separates the entry check above from this attach, so no
          // abort can land between them — the re-check keeps the
          // no-missed-abort guarantee local instead of resting on that
          // ordering.
          if (signal.aborted) {
            abortListener();
          } else {
            signal.addEventListener('abort', abortListener, { once: true });
          }
        }),
      );
    }
    result = await Promise.race(racers);
    concurrentRenders = activeRenderCount;
  } finally {
    activeRenderCount--;
    clearTimeout(timeoutTimer);
    crashWatch.dispose();
    // The signal spans the whole request while this race is per-step:
    // detach so a multi-step visit doesn't stack one listener per step
    // on the shared signal.
    if (signal && abortListener) {
      signal.removeEventListener('abort', abortListener);
    }
  }
  if (
    result &&
    typeof result == 'object' &&
    'rendererCrashed' in (result as { rendererCrashed?: boolean })
  ) {
    // No diagnostics: every one of them asks the renderer, which is gone.
    log.warn(
      `render of ${renderId} failed: the tab's renderer process exited during the render concurrentRenders=${concurrentRenders}`,
    );
    return {
      type: 'instance-error',
      error: {
        id: renderId,
        status: 500,
        title: 'Renderer crashed',
        message:
          "The tab's renderer process exited before the render finished, usually because the render used more memory than the prerender server allows",
        additionalErrors: null,
        // The typed marker the index and prerendered-html writers classify
        // a transient failure on (`isTransientRenderError`).
        rendererCrashed: true,
      },
      evict: true,
    };
  }
  if (
    result &&
    typeof result == 'object' &&
    'timeout' in (result as { timeout?: boolean })
  ) {
    let message = `Render timed-out after ${timeoutMs} ms`;

    // Every capture below asks Chrome for something, and a renderer whose
    // main thread has stopped answering can leave a CDP call pending for the
    // protocol timeout — minutes — while this render still holds its tab
    // lease. So the captures run against a Node timer: when the budget runs
    // out, the error goes back with whatever was captured by then, and the
    // captures still pending settle on their own once the tab is retired.
    let diagnosticsStartedAt = Date.now();
    let collected = emptyTimeoutPathCaptures();
    // Read from `/proc`, not from Chrome, so it lands even when the renderer
    // has stopped answering, and it is taken before the tab is evicted, which
    // is when a renderer that grew during the render still holds its memory.
    let chromeMemoryRead = raceNodeTimeout(
      readChromeProcessMemory(browserPidOf(page)),
      CHROME_MEMORY_READ_BUDGET_MS,
    ).catch(() => null);
    // Hard-peg capture (armed only when `PRERENDER_V8_PROF=true`): ship the
    // pegged isolate's raw kernel-sampled V8 `--prof` log to the artifact
    // bucket, keyed by this render's realm/card/job, to be symbolized
    // offline. This is the capture that survives a peg so hard it starves
    // CDP — i.e. exactly when `pausedStack` comes back
    // `debugger-enable-timeout`. It reads a file and talks to S3, never to
    // Chrome, so it starts at once beside the CDP captures rather than
    // queueing behind them.
    let v8ProfUpload = v8ProfEnabled()
      ? uploadV8ProfLog(artifactKeyPartsFor(profileContext)).then((status) => {
          collected.v8ProfStatus = status;
        })
      : undefined;
    let diagnosticsBudgetExceeded =
      (await raceNodeTimeout(
        Promise.all([
          captureTimeoutPathDiagnostics(page, collected),
          v8ProfUpload,
        ]),
        resolveRenderTimeoutDiagnosticsBudgetMs(),
      )) === TIMED_OUT;
    collected.abandoned = true;
    if (v8ProfUpload && collected.v8ProfStatus === null) {
      collected.v8ProfStatus = 'still uploading at the diagnostics budget';
    }
    let chromeMemory = await chromeMemoryRead;
    let diagnosticsMs = Date.now() - diagnosticsStartedAt;
    // Read once: a capture that lands after the budget must not change the
    // error already being built from these.
    let {
      mainThreadResponsive,
      cpuMetrics,
      cpuProfileTopFrames,
      pausedStack,
      v8ProfStatus,
      dom,
      docsInFlight,
      richDiagnostics,
      timerSummary,
    } = collected;
    // The CDP session attach is answered by the browser process, not the
    // tab's renderer, so a timed-out attach means Chrome itself has stopped
    // answering — not just this tab.
    let cdpSessionAttachTimedOut =
      pausedStack?.reason === 'cdp-session-timeout';
    // Out-of-band CDP view of fetches still outstanding — survives a
    // wedged JS thread, so it's available even when the in-page hooks
    // are skipped. The longest-lived entry is what a waiting render is
    // hung on.
    let pendingNetworkRequests = getPendingNetworkRequests(page);

    let topPending = pendingNetworkRequests?.[0];
    let pausedStackStr = formatPausedStack(pausedStack);
    let buildModelSummary = Object.entries(richDiagnostics?.buildModelMs ?? {})
      .map(([stage, ms]) => `${stage}=${ms}ms`)
      .join(' ');
    log.warn(
      `render of ${renderId} timed out after ${timeoutMs}ms` +
        ` stage=${richDiagnostics?.renderStage ?? '<unknown>'}` +
        ` stageAgeMs=${richDiagnostics?.stageAgeMs ?? '<unknown>'}` +
        // The model-build stages that closed before the stall, so the
        // breadcrumb above reads against what the build already spent
        // rather than in isolation. Omitted when the render never entered
        // the build (or the host build predates the stamping).
        (buildModelSummary ? ` buildModel: ${buildModelSummary}` : '') +
        ` cardDocsInFlight=${richDiagnostics?.cardDocsInFlight?.length ?? docsInFlight ?? 0}` +
        ` fileMetaDocsInFlight=${richDiagnostics?.fileMetaDocsInFlight?.length ?? 0}` +
        ` inFlightModuleImports=${richDiagnostics?.inFlightModuleImports?.length ?? 0}` +
        ` evaluating=${richDiagnostics?.currentlyEvaluatingModule ?? 'none'}` +
        ` mainThreadResponsive=${mainThreadResponsive ?? '<unknown>'}` +
        ` scriptBusy=${
          typeof cpuMetrics.scriptBusyFraction === 'number'
            ? cpuMetrics.scriptBusyFraction.toFixed(2)
            : '<unknown>'
        }` +
        ` pendingFetches=${pendingNetworkRequests?.length ?? '<unknown>'}` +
        (topPending ? `(top: ${topPending.url} ${topPending.ageMs}ms)` : '') +
        ` concurrentRenders=${concurrentRenders}` +
        (cpuProfileTopFrames ? ` cpuTopFrames: ${cpuProfileTopFrames}` : '') +
        (pausedStack?.heapUsedMB != null
          ? ` jsHeapUsedMB=${pausedStack.heapUsedMB.toFixed(0)}`
          : '') +
        (pausedStack?.heapUsage
          ? ` ${formatTabHeapUsage(pausedStack.heapUsage)}`
          : '') +
        (chromeMemory && chromeMemory !== TIMED_OUT
          ? ` ${formatChromeProcessMemory(chromeMemory)}`
          : '') +
        (pausedStackStr ? ` pausedStack: ${pausedStackStr}` : '') +
        (v8ProfStatus ? ` v8ProfLog: ${v8ProfStatus}` : '') +
        // How long the diagnostics above held the tab past the render
        // timeout. Capped by the diagnostics budget; `budgetExceeded` says a
        // capture was still waiting on Chrome when it ran out.
        ` diagnosticsMs=${diagnosticsMs}` +
        (diagnosticsBudgetExceeded ? ' diagnosticsBudgetExceeded=true' : '') +
        (cdpSessionAttachTimedOut ? ' cdpSessionAttachTimedOut=true' : '') +
        ` DOM:\n${dom?.trim()}`,
    );
    // Diagnostics ride on the outer `RenderError.diagnostics` as a
    // transient transport; the Prerenderer lifts them to
    // `response.meta.diagnostics` before returning, where the indexer
    // reads them and persists into `diagnostics`. The field is
    // dropped from the final response.
    let diagnostics: RenderTimeoutDiagnostics = {
      ...(richDiagnostics?.renderStage
        ? { renderStage: richDiagnostics.renderStage }
        : {}),
      ...(typeof richDiagnostics?.stageAgeMs === 'number'
        ? { stageAgeMs: richDiagnostics.stageAgeMs }
        : {}),
      // The model-build stages that completed before the stall. The stage
      // the render is IN never closes, so it is absent here and named by
      // `renderStage` / `stageAgeMs` instead — the two together account for
      // the whole build.
      ...(richDiagnostics?.buildModelMs &&
      Object.keys(richDiagnostics.buildModelMs).length > 0
        ? { buildModelMs: richDiagnostics.buildModelMs }
        : {}),
      // The per-field hydration collected before the stall. A stall inside
      // the `hydrate` stage leaves that stage's bucket absent, so this is
      // the only thing that names the field it is stuck deserializing.
      ...(richDiagnostics?.hydrateFieldsMs &&
      Object.keys(richDiagnostics.hydrateFieldsMs).length > 0
        ? { hydrateFieldsMs: richDiagnostics.hydrateFieldsMs }
        : {}),
      ...(Array.isArray(richDiagnostics?.cardDocsInFlight)
        ? { cardDocsInFlight: richDiagnostics!.cardDocsInFlight }
        : {}),
      ...(Array.isArray(richDiagnostics?.fileMetaDocsInFlight)
        ? { fileMetaDocsInFlight: richDiagnostics!.fileMetaDocsInFlight }
        : {}),
      ...(Array.isArray(richDiagnostics?.inFlightModuleImports)
        ? { inFlightModuleImports: richDiagnostics!.inFlightModuleImports }
        : {}),
      ...(richDiagnostics?.currentlyEvaluatingModule !== undefined
        ? {
            currentlyEvaluatingModule:
              richDiagnostics.currentlyEvaluatingModule,
          }
        : {}),
      ...(Array.isArray(richDiagnostics?.recentModuleEvaluations)
        ? {
            recentModuleEvaluations: richDiagnostics!.recentModuleEvaluations,
          }
        : {}),
      ...(Array.isArray(richDiagnostics?.queryLoadsInFlight)
        ? {
            queryLoadsInFlight: richDiagnostics!.queryLoadsInFlight as Array<
              Record<string, unknown>
            >,
          }
        : {}),
      ...(Array.isArray(richDiagnostics?.recentQueryLoads)
        ? {
            recentQueryLoads: richDiagnostics!.recentQueryLoads as Array<
              Record<string, unknown>
            >,
          }
        : {}),
      ...(Array.isArray(richDiagnostics?.cardDocLoadsInFlight)
        ? { cardDocLoadsInFlight: richDiagnostics!.cardDocLoadsInFlight }
        : {}),
      ...(Array.isArray(richDiagnostics?.fileMetaDocLoadsInFlight)
        ? {
            fileMetaDocLoadsInFlight: richDiagnostics!.fileMetaDocLoadsInFlight,
          }
        : {}),
      ...(Array.isArray(richDiagnostics?.recentCardDocLoads)
        ? { recentCardDocLoads: richDiagnostics!.recentCardDocLoads }
        : {}),
      ...(Array.isArray(richDiagnostics?.recentFileMetaLoads)
        ? { recentFileMetaLoads: richDiagnostics!.recentFileMetaLoads }
        : {}),
      ...(typeof docsInFlight === 'number' ? { docsInFlight } : {}),
      ...(dom ? { capturedDom: dom } : {}),
      ...(typeof timerSummary === 'string' && timerSummary.trim()
        ? { blockedTimerSummary: timerSummary.trim() }
        : {}),
      ...(typeof mainThreadResponsive === 'boolean'
        ? { mainThreadResponsive }
        : {}),
      ...(cdpSessionAttachTimedOut ? { cdpSessionAttachTimedOut } : {}),
      ...(typeof cpuMetrics.scriptBusyFraction === 'number'
        ? { scriptBusyFraction: cpuMetrics.scriptBusyFraction }
        : {}),
      ...(typeof cpuMetrics.taskBusyFraction === 'number'
        ? { taskBusyFraction: cpuMetrics.taskBusyFraction }
        : {}),
      ...(typeof cpuMetrics.jsHeapUsedMB === 'number'
        ? { jsHeapUsedMB: cpuMetrics.jsHeapUsedMB }
        : {}),
      ...(pendingNetworkRequests ? { pendingNetworkRequests } : {}),
      concurrentRenders,
    };
    let timeoutError: RenderError = {
      type: 'instance-error',
      error: {
        id: renderId,
        status: 504,
        title: 'Render timeout',
        message,
        additionalErrors: null,
        // The typed marker the index and prerendered-html writers classify
        // a transient failure on (`isTransientRenderError`).
        renderTimeout: true,
      },
      evict: true,
      diagnostics,
    };
    if (typeof timerSummary === 'string' && timerSummary.trim()) {
      timeoutError.error.stack = timerSummary.trim();
    }
    (timeoutError as any).capturedDom = dom ?? null;
    (timeoutError as any).docsInFlight = docsInFlight ?? null;
    return timeoutError;
  } else {
    return result as T;
  }
}

export function isRenderError(value: any): value is RenderError {
  return typeof value === 'object' && value !== null && 'error' in value;
}
