import type { Page } from 'puppeteer';

// A tab whose renderer process has exited (out of memory, or killed by the
// renderer memory guard) never answers again: an `evaluate` on it waits out the
// browser's protocol timeout and a `waitForFunction` its own, minutes either
// way. Puppeteer reports the exit at once as the page's `error` event ("Page
// crashed!"). The page pool watches for it on every tab it opens, and
// `withTimeout` races `rendererCrash(page)` so a render on a crashed tab fails
// immediately and retires the tab, rather than holding the render (and the
// caller's job) until a timeout. A crash between renders is remembered
// (`isRendererCrashed`), so the pool retires the tab when it next hands it out
// instead of sending a visit's setup calls to a renderer that is gone.

// Thrown by the page pool instead of handing a caller a tab whose renderer
// has exited when it has no other tab to give: every call on that tab would
// wait out the protocol timeout. The Prerenderer answers it without
// restarting the browser, and the server returns it as a 503, which the
// visit and module callers count as a transient failure of the prerender
// path rather than a verdict on the card. The 503 carries
// `PRERENDER_SERVER_STATUS_HEALTHY`, so the manager passes it through
// instead of pruning a server that is otherwise fine.
export class RendererCrashedTabError extends Error {
  name = 'RendererCrashedTabError';
}

const crashedPages = new WeakSet<Page>();
const crashWaiters = new WeakMap<Page, Set<() => void>>();

export function watchRendererCrash(page: Page): void {
  // Test stubs of Page don't all expose an event emitter; without one there is
  // no renderer to crash.
  if (typeof page.on !== 'function') {
    return;
  }
  page.on('error', () => {
    crashedPages.add(page);
    for (let wake of crashWaiters.get(page) ?? []) {
      wake();
    }
    crashWaiters.delete(page);
  });
}

export function isRendererCrashed(page: Page): boolean {
  return crashedPages.has(page);
}

// How many renders are waiting on this page's crash event. Tests read it to
// check that a settled render leaves no waiter behind.
export function pendingCrashWaiters(page: Page): number {
  return crashWaiters.get(page)?.size ?? 0;
}

// Resolves when the page's renderer has exited, at once if it already has.
// `dispose` drops the waiter once the caller's race has settled another way.
export function rendererCrash(page: Page): {
  crashed: Promise<{ rendererCrashed: true }>;
  dispose: () => void;
} {
  let wake: (() => void) | undefined;
  let crashed = new Promise<{ rendererCrashed: true }>((resolve) => {
    wake = () => resolve({ rendererCrashed: true });
    if (crashedPages.has(page)) {
      wake();
      return;
    }
    let waiters = crashWaiters.get(page) ?? new Set<() => void>();
    waiters.add(wake);
    crashWaiters.set(page, waiters);
  });
  return {
    crashed,
    dispose: () => {
      if (wake) {
        crashWaiters.get(page)?.delete(wake);
      }
    },
  };
}
