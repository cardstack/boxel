import { logger as runtimeLogger } from '@cardstack/runtime-common';
import type { RenderSettleReport } from '@cardstack/runtime-common';

import { roundMs } from './render-diagnostics';
import { scheduleNativeTimeout } from './render-timer-stub';

import type RenderStoreService from '../services/render-store';

const renderReadyLogger = runtimeLogger('render-ready');
const READY_SETTLE_MAX_PASSES = 20;
const READY_SETTLE_REQUIRED_STABLE_PASSES = 2;
const SETTLE_LOG_PRECISION = 1;

// Waits until a render has stopped loading through the store: no load is in
// flight, and none started over two frames in a row. A render that keeps
// starting loads is given up on after `READY_SETTLE_MAX_PASSES`.
export async function waitForRenderLoadStability(
  store: Pick<RenderStoreService, 'loaded' | 'loadGeneration'>,
  cardId: string,
): Promise<RenderSettleReport> {
  (globalThis as any).__boxelSetRenderStage?.('waiting-stability');
  let settleStartMs = nowMs();
  let stablePasses = 0;
  let passesCompleted = 0;
  let generationChanges = 0;
  let storeLoadWaitMs = 0;
  let frameWaitMs = 0;
  let observedGeneration = store.loadGeneration;
  for (let pass = 0; pass < READY_SETTLE_MAX_PASSES; pass++) {
    let storeLoadStartMs = nowMs();
    await store.loaded();
    storeLoadWaitMs += nowMs() - storeLoadStartMs;
    let frameWaitStartMs = nowMs();
    await waitForNextRenderFrame();
    frameWaitMs += nowMs() - frameWaitStartMs;
    passesCompleted = pass + 1;
    let nextGeneration = store.loadGeneration;
    let generationChanged = nextGeneration !== observedGeneration;
    if (generationChanged) {
      observedGeneration = nextGeneration;
      stablePasses = 0;
      generationChanges++;
    } else {
      stablePasses++;
    }
    renderReadyLogger.debug(
      `waitForRenderLoadStability pass=${pass + 1}/${READY_SETTLE_MAX_PASSES} cardId=${cardId} generation=${nextGeneration} stablePasses=${stablePasses}`,
    );
    if (stablePasses >= READY_SETTLE_REQUIRED_STABLE_PASSES) {
      break;
    }
  }
  let finalStoreLoadStartMs = nowMs();
  await store.loaded();
  storeLoadWaitMs += nowMs() - finalStoreLoadStartMs;
  let totalSettleMs = nowMs() - settleStartMs;
  let reachedMaxPasses = passesCompleted >= READY_SETTLE_MAX_PASSES;

  renderReadyLogger.debug(
    `waitForRenderLoadStability settled cardId=${cardId} passes=${passesCompleted}/${READY_SETTLE_MAX_PASSES} stablePasses=${stablePasses} generationChanges=${generationChanges} totalMs=${formatMs(totalSettleMs)} storeLoadMs=${formatMs(storeLoadWaitMs)} frameWaitMs=${formatMs(frameWaitMs)} reachedMaxPasses=${reachedMaxPasses}`,
  );
  let gaveUp = stablePasses < READY_SETTLE_REQUIRED_STABLE_PASSES;
  if (gaveUp) {
    renderReadyLogger.warn(
      `waitForRenderLoadStability hit max passes cardId=${cardId} stablePasses=${stablePasses} requiredStablePasses=${READY_SETTLE_REQUIRED_STABLE_PASSES} totalMs=${formatMs(totalSettleMs)}`,
    );
  }
  return {
    passes: passesCompleted,
    storeLoadMs: roundMs(storeLoadWaitMs),
    frameWaitMs: roundMs(frameWaitMs),
    totalMs: roundMs(totalSettleMs),
    ...(gaveUp ? { gaveUp: true as const } : {}),
  };
}

async function waitForNextRenderFrame(): Promise<void> {
  if (typeof requestAnimationFrame !== 'function') {
    await Promise.resolve();
    return;
  }
  // In the prerender context, requestAnimationFrame is throttled in
  // background tabs (~1 frame/10s) and may be slow in headless browsers.
  // Use a native setTimeout(0) instead — this yields to the event loop so
  // Ember's runloop can flush, without being subject to RAF throttling.
  // The timer bypasses the prerender timer stub via scheduleNativeTimeout.
  if ((globalThis as any).__boxelRenderContext) {
    await new Promise<void>((resolve) => scheduleNativeTimeout(resolve, 0));
    return;
  }
  await new Promise<void>((resolve) =>
    // eslint-disable-next-line @cardstack/boxel/no-raf-for-state -- needs actual paint callback for render timing
    requestAnimationFrame(() => resolve()),
  );
}

function nowMs(): number {
  if (
    typeof performance !== 'undefined' &&
    typeof performance.now === 'function'
  ) {
    return performance.now();
  }
  return Date.now();
}

function formatMs(value: number): string {
  return value.toFixed(SETTLE_LOG_PRECISION);
}
