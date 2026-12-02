import type { Page } from 'puppeteer';

// A tab whose renderer process has exited (out of memory, or killed by the
// renderer memory guard) never answers again: an `evaluate` on it waits out the
// browser's protocol timeout and a `waitForFunction` its own, minutes either
// way. Puppeteer reports the exit at once as the page's `error` event ("Page
// crashed!"). The page pool watches for it on every tab it opens, and
// `withTimeout` races `rendererCrash(page)` so a render on a crashed tab fails
// immediately and retires the tab, rather than holding the render (and the
// caller's job) until a timeout. A crash between renders is remembered, so the
// next render on that tab fails at once too.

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
