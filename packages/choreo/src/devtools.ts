/**
 * Reaching a region's run to check its motion by seeking it (ADR 015). A
 * test, or a person at the console, finds the run the region around an
 * element is playing, pauses it at a fraction of its span, and reads what
 * is on screen there. The application exposes nothing itself: a host
 * calls `installChoreoDevtools()` once in development, and tests import
 * the same functions from `@cardstack/choreo/test-support`.
 *
 *   const run = await __choreo.nextRun(stack, () => closeButton.click());
 *   await __choreo.seekRun(run, 0.6);   // the frame at 60% of the run
 */
import { choreoHostAt } from './registry.ts';
import type { ChoreoRun } from './run.ts';

/**
 * The path a render pass took through a region (ADR 019 §1.4):
 *
 * - `fast-keep`: declined before anything was measured, the tree and the
 *   layout being the ones the run compiled from;
 * - `ride-keep`: kept before the run was released, the pass having changed
 *   nothing but what is inside the flyers (ADR 018 §1.4);
 * - `let-go`: the run was cancelled, what it flew standing at its rest;
 * - `none`: nothing to play, and no run was kept or let go: a run still
 *   in flight is left as the release put it, which is the snap ADR 019 §1.3
 *   forbids and the harness reports;
 * - `played`: a run started, replacing one in flight or not.
 */
export type PassPath =
  | 'fast-keep'
  | 'held'
  | 'let-go'
  | 'none'
  | 'played'
  | 'ride-keep';

/** one render pass of one region, as the devtools report it */
export interface PassRecord {
  /** `performance.now()` when the barrier reached this region */
  at: number;
  /**
   * the barrier this pass ran in: every region a render touches passes in
   * the same one, and their costs add up to what that render's barrier
   * held the main thread for
   */
  barrier: number;
  /**
   * what the pass found, for one that took the full pipeline: how many
   * sprites arrived, left and moved, and the identities of the first few
   * of each, so a replacement names the change that caused it
   */
  change?: {
    inserted: string[];
    moved: string[];
    removed: string[];
  };
  /** where the milliseconds went, for a pass that took the full pipeline */
  cost?: {
    compileMs: number;
    executeMs: number;
    /** computed styles frozen onto copies and lifted leavers (copy.ts) */
    freezeMs: number;
    frozenElements: number;
    /**
     * the page's layout, forced by the pass's first read after the render
     * and by its reads after the run's writes: work the browser does before
     * it paints whether a pass asks or not, so a pass's own cost is `ms`
     * less this
     */
    layoutMs: number;
    /** releasing the run, measuring every participant, building the changeset, taking the press and the stills, the layout above included */
    measureMs: number;
    /** the finish before the compile: the match's results applied, faces and plates placed, the continuity read */
    prepareMs: number;
    /**
     * the leavers lifted back into the page, styled afresh as their origins
     * are read: like `layoutMs`, work their first paint needs whether a pass
     * asks or not
     */
    restyleMs: number;
    /** the finish after the execute: leavers lifted or let go, the page quieted, faces dropped */
    tailMs: number;
  };
  /**
   * why the keeps declined a pass that went on to the full pipeline: the
   * first thing the fast keep and the ride keep each found changed
   * (`arrived`, `claimed`, `presence`, `state`, `tree`, `layout`, `sizes`,
   * `detached`), or `no run`
   */
  declined?: { fast: string; ride: string };
  /**
   * the page's layout the pass's first read forced as it began, before the
   * keeps decide: the browser lays the page out before its next paint
   * regardless. Read only while somebody listens
   */
  firstReadLayoutMs?: number;
  /** a run was in flight in this region when the pass began */
  inFlight: boolean;
  /** this region's own measuring and finishing, in milliseconds */
  ms: number;
  path: PassPath;
  region: HTMLElement;
  /** a run in flight was cancelled for the one this pass played */
  replaced: boolean;
  /**
   * the page's layout the snapshot's first read forced, before the render
   * patched the DOM: a render that lands on a page some load or resize
   * dirtied lays it out here, and the browser lays it out again after the
   * patch
   */
  snapshotLayoutMs: number;
  /** snapshotting the participants before the render patched the DOM, the layout above included */
  snapshotMs: number;
}

const passListeners = new Set<(pass: PassRecord) => void>();

/**
 * Hear every render pass of every region, with the path it took and what
 * it cost: how a harness holds ADR 019 §1.3 and a pass budget to account.
 * Returns the function that stops listening.
 */
export function observePasses(fn: (pass: PassRecord) => void): () => void {
  passListeners.add(fn);
  return () => {
    passListeners.delete(fn);
  };
}

/** whether anybody is listening: the engine reads clocks only then */
export function passesObserved(): boolean {
  return passListeners.size > 0;
}

/** the engine's side: report a pass to whoever listens */
export function reportPass(pass: PassRecord) {
  for (const fn of passListeners) {
    fn(pass);
  }
}

/** the run the innermost region around `el` is playing or holding, or null */
export function runOf(el: Element): ChoreoRun | null {
  for (let at: Element | null = el; at; at = at.parentElement) {
    const host = choreoHostAt(at);
    if (host) {
      return host.currentRun();
    }
  }
  return null;
}

/**
 * Do `act` (a press, a key, a drop) and resolve with the run it starts in
 * the region around `el`, or null if none starts within `timeout` ms
 */
export async function nextRun(
  el: Element,
  act: () => unknown,
  timeout = 2000,
): Promise<ChoreoRun | null> {
  const prior = runOf(el);
  await act();
  const start = performance.now();
  while (performance.now() - start < timeout) {
    const run = runOf(el);
    if (run && run !== prior) {
      return run;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return null;
}

/**
 * Stand `run` still at `fraction` of its span and wait until that frame is
 * drawn. `run.play()` lets it go on.
 */
export async function seekRun(run: ChoreoRun, fraction: number) {
  run.pause();
  run.time = run.duration * Math.min(1, Math.max(0, fraction));
  await new Promise((resolve) => requestAnimationFrame(resolve));
}

/**
 * Put these on `globalThis.__choreo`; call once, in development only. The
 * last two hundred passes are kept on `__choreo.passes`, and
 * `__choreo.observePasses(fn)` hears each one as it happens.
 */
export function installChoreoDevtools(target: object = globalThis) {
  const passes: PassRecord[] = [];
  observePasses((pass) => {
    passes.push(pass);
    if (passes.length > 200) {
      passes.shift();
    }
  });
  (target as { __choreo?: unknown }).__choreo = {
    nextRun,
    observePasses,
    passes,
    runOf,
    seekRun,
  };
}
