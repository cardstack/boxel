import { Realm as RuntimeRealm } from '@cardstack/runtime-common';
import type { RequestListener } from 'http';
import type { HTTPRequest } from 'puppeteer';
import { PagePool } from '../../prerender/page-pool.ts';
import type { RealmHttpServer } from '../../server.ts';

export function installRealmServerAssertOwnRealmServerBypassPatch(): {
  restore: () => Promise<void>;
} {
  // Chrome patch setup:
  // We need a browser-side patch because prerender tests can run the host app
  // against dynamic realm origins (for example 127.0.0.1:4450), while the host's
  // RealmServerService.assertOwnRealmServer check assumes a single configured
  // realm server origin. Query-field search calls through that assertion before
  // it performs federated search, so without this patch search can bail out too
  // early and we never get to exercise query-load tracking behavior.
  let originalGetPage = PagePool.prototype.getPage;
  let patchedPages = new Map<any, (...args: any[]) => Promise<any>>();

  // Intercept page acquisition so we can inject one browser-runtime patch
  // before route transitions/captures run.
  PagePool.prototype.getPage = async function (this: PagePool, realm: string) {
    let pageInfo = await originalGetPage.call(this, realm);
    let page = pageInfo.page as any;
    let originalEvaluate = page?.evaluate?.bind(page);

    if (originalEvaluate && !patchedPages.has(page)) {
      patchedPages.set(page, originalEvaluate);
      // Per-page guard. A single page can be reused by the page pool; we only
      // need to install our patch once for that page instance.
      let injected = false;
      page.evaluate = async (...args: any[]) => {
        if (!injected) {
          injected = true;
          await originalEvaluate(() => {
            // Global guard in page context in case evaluate wrappers are
            // re-entered or patched multiple times.
            if ((globalThis as any).__boxelAssertOwnRealmServerPatched) {
              return;
            }
            // Vite builds the host as pure ESM — there is no classic AMD
            // module registry (window.requirejs.entries / _eak_seen) to walk.
            // The export-application-global instance-initializer stashes the
            // Ember ApplicationInstance on window['@cardstack/host'], so we
            // reach service classes through Ember's owner.factoryFor instead.
            let appInstance = (window as any)['@cardstack/host'];
            let RealmServerClass = appInstance?.factoryFor?.(
              'service:realm-server',
            )?.class;
            if (!RealmServerClass?.prototype) {
              return;
            }
            // Save original behavior so restore() can put it back and avoid
            // cross-test contamination.
            (globalThis as any).__boxelOriginalAssertOwnRealmServer =
              RealmServerClass.prototype.assertOwnRealmServer;
            // Patch objective:
            // Allow query-field search requests to proceed for dynamic test
            // realm origins. We are not changing search logic itself; this only
            // removes the single-origin assertion gate for this test runtime.
            RealmServerClass.prototype.assertOwnRealmServer = function () {
              return;
            };
            (globalThis as any).__boxelAssertOwnRealmServerPatched = true;
          });
        }
        // Delegate every evaluate call back to original behavior after patching.
        return originalEvaluate(...args);
      };
    }

    return { ...pageInfo, page };
  };

  return {
    restore: async () => {
      for (let [page, originalEvaluate] of patchedPages) {
        try {
          // Restore the original evaluate first to avoid leaving wrapped
          // evaluate functions behind on pooled pages that survive this test.
          page.evaluate = originalEvaluate;
          await originalEvaluate(() => {
            // Cleanup mirrors setup above: locate the same service class via
            // the Ember ApplicationInstance's factoryFor, then restore.
            let appInstance = (window as any)['@cardstack/host'];
            let RealmServerClass = appInstance?.factoryFor?.(
              'service:realm-server',
            )?.class;
            let originalAssertOwnRealmServer = (globalThis as any)
              .__boxelOriginalAssertOwnRealmServer;
            if (RealmServerClass?.prototype && originalAssertOwnRealmServer) {
              RealmServerClass.prototype.assertOwnRealmServer =
                originalAssertOwnRealmServer;
            }
            // Remove page globals used by this patch to keep runtime clean.
            delete (globalThis as any).__boxelOriginalAssertOwnRealmServer;
            delete (globalThis as any).__boxelAssertOwnRealmServerPatched;
          });
        } catch {
          // best effort cleanup: page may already be gone
        }
      }
      patchedPages.clear();
      // Always restore Node-side monkeypatch as well.
      PagePool.prototype.getPage = originalGetPage;
    },
  };
}

export function installDelayedRuntimeRealmSearchPatch(delayMs: number): {
  getRequestCount: () => number;
  restore: () => void;
} {
  // Server-side deterministic delay:
  // This makes query timing explicit/reproducible so tests can assert that
  // prerender waited for query resolution instead of "winning a race" by
  // chance. The prerender tab's host reaches the realm through the
  // federated search, so the hook point is `searchEntries`.
  let originalSearchEntries = RuntimeRealm.prototype.searchEntries;
  let delayedSearchRequestCount = 0;
  let restored = false;
  // Sleeps that have not yet resolved. On restore() we wake them early so
  // they skip the underlying search; otherwise a long delay (e.g. 8s) can
  // outlive the realm/db fixture and the resumed call hits a closed pg pool.
  let pendingSleepCancels = new Set<() => void>();

  RuntimeRealm.prototype.searchEntries = async function (
    this: RuntimeRealm,
    ...args: Parameters<RuntimeRealm['searchEntries']>
  ): Promise<Awaited<ReturnType<RuntimeRealm['searchEntries']>>> {
    // Exposed to tests as a stable signal that fallback search actually ran.
    delayedSearchRequestCount++;
    await new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout>;
      let wake = () => {
        pendingSleepCancels.delete(wake);
        clearTimeout(timer);
        resolve();
      };
      pendingSleepCancels.add(wake);
      timer = setTimeout(wake, delayMs);
    });
    if (restored) {
      // The patch has been torn down — the test no longer cares about this
      // search and the realm fixture (including its pg pool) may already be
      // closed. Return an empty collection rather than reaching into a
      // potentially-dead adapter; the caller (handle-search/
      // searchEntryRealms) will discard the result.
      return {
        data: [],
        meta: { page: { total: 0 } },
      } as Awaited<ReturnType<RuntimeRealm['searchEntries']>>;
    }
    return await originalSearchEntries.apply(this, args);
  };

  return {
    getRequestCount: () => delayedSearchRequestCount,
    restore: () => {
      restored = true;
      // Wake any in-flight sleepers immediately; the `restored` guard above
      // makes them skip the original searchEntries() so they don't query a
      // closed pool.
      let cancels = [...pendingSleepCancels];
      pendingSleepCancels.clear();
      for (let wake of cancels) {
        wake();
      }
      RuntimeRealm.prototype.searchEntries = originalSearchEntries;
    },
  };
}

export function installSearchRequestObserverPatch(): {
  getRequests: () => Array<{
    url: string;
    method: string;
    hasAuthorization: boolean;
  }>;
  restore: () => void;
} {
  let originalGetPage = PagePool.prototype.getPage;
  let observedRequests: Array<{
    url: string;
    method: string;
    hasAuthorization: boolean;
  }> = [];
  let pageRequestListeners = new Map<any, (request: any) => void>();

  PagePool.prototype.getPage = async function (this: PagePool, realm: string) {
    let pageInfo = await originalGetPage.call(this, realm);
    let page = pageInfo.page as any;
    if (page && !pageRequestListeners.has(page)) {
      let listener = (request: any) => {
        let url = request.url?.();
        if (
          !url ||
          (!url.endsWith('/_federated-search') && !url.endsWith('/_search'))
        ) {
          return;
        }
        let headers =
          (request.headers?.() as Record<string, string> | undefined) ?? {};
        observedRequests.push({
          url,
          method: request.method?.() ?? 'UNKNOWN',
          hasAuthorization: Boolean(
            headers.authorization ?? headers.Authorization,
          ),
        });
      };
      pageRequestListeners.set(page, listener);
      page.on?.('request', listener);
    }
    return { ...pageInfo, page };
  };

  return {
    getRequests: () => [...observedRequests],
    restore: () => {
      for (let [page, listener] of pageRequestListeners) {
        try {
          page.off?.('request', listener);
        } catch {
          // best-effort cleanup
        }
      }
      pageRequestListeners.clear();
      observedRequests = [];
      PagePool.prototype.getPage = originalGetPage;
    },
  };
}

/**
 * Answer the first `failuresBeforeSuccess` requests the realm server receives
 * for a chosen URL with a transient 5xx — or, with `dropConnection`, close
 * the connection unanswered, which the browser reports as a network-layer
 * `Failed to fetch` — and hand every other request to the server as usual. Used to assert that the loader's transient-retry path
 * actually fires during prerender — without the native-sleep wiring in
 * loader-service the retry hangs at `await sleep(delay)` and the render times
 * out instead of recovering on the next attempt.
 *
 * The failure is injected on the server, not in the browser. Turning on CDP
 * request interception in the render's tab, even for a pattern that matches
 * only the module, can make Chrome abort the card-document fetch: a cross-origin,
 * preflighted GET that the realm answers with a redirect, whose redirected
 * request then never gets its preflight answered.
 */
export function installFlakyRealmFetchPatch(
  // The test realm's plain HTTP server.
  server: RealmHttpServer,
  opts: {
    matcher: (url: string, method: string) => boolean;
    failuresBeforeSuccess: number;
    status?: number;
    dropConnection?: boolean;
  },
): {
  failuresInjected: () => number;
  trace: () => string;
  restore: () => void;
} {
  let originalListeners = server.listeners('request') as RequestListener[];
  let remainingFailures = opts.failuresBeforeSuccess;
  let failuresInjected = 0;
  let status = opts.status ?? 502;
  // The requests the server received while the patch was installed and what
  // the patch did with each. A test prints this when it fails.
  let traceStart = Date.now();
  let traceLines: string[] = [];
  let record = (line: string) => {
    traceLines.push(`+${Date.now() - traceStart}ms ${line}`);
  };

  let listener: RequestListener = (req, res) => {
    let url = new URL(req.url ?? '/', `http://${req.headers.host}`).href;
    // Preflights reach the server so its CORS middleware answers them; only
    // the actual request fails, the shape of a real transient failure.
    if (
      req.method !== 'OPTIONS' &&
      remainingFailures > 0 &&
      opts.matcher(url, req.method ?? 'GET')
    ) {
      remainingFailures--;
      failuresInjected++;
      if (opts.dropConnection) {
        record(`${req.method} ${url} -> drop connection`);
        req.socket.destroy();
        return;
      }
      record(`${req.method} ${url} -> respond ${status}`);
      // Mirror the realm-server's `cors({ origin: '*' })` so the browser
      // surfaces this 5xx to the host loader instead of blocking it as a
      // CORS-policy violation upstream of the retry path.
      res.writeHead(status, {
        'content-type': 'text/plain',
        'access-control-allow-origin': '*',
      });
      res.end('Bad Gateway (test injection)');
      return;
    }
    record(`${req.method} ${url} -> server`);
    for (let original of originalListeners) {
      original.call(server, req, res);
    }
  };
  server.removeAllListeners('request');
  server.on('request', listener);

  return {
    failuresInjected: () => failuresInjected,
    trace: () => traceLines.join('\n'),
    restore: () => {
      server.removeListener('request', listener);
      for (let original of originalListeners) {
        server.on('request', original);
      }
    },
  };
}

/**
 * Send the realm server's response bodies for the matched URLs no sooner than a
 * point in time. The server handles each request as it arrives, so a session
 * that expires during the hold has already been accepted for it.
 */
export function installHeldRealmResponsePatch(
  server: RealmHttpServer,
  opts: { matcher: (url: string) => boolean; until: number },
): { restore: () => void } {
  let originalListeners = server.listeners('request') as RequestListener[];
  let listener: RequestListener = (req, res) => {
    if (req.method !== 'OPTIONS' && opts.matcher(req.url ?? '')) {
      let released = new Promise<void>((resolve) =>
        setTimeout(resolve, Math.max(0, opts.until - Date.now())),
      );
      let write = res.write.bind(res) as (...args: unknown[]) => boolean;
      let end = res.end.bind(res) as (...args: unknown[]) => typeof res;
      res.write = ((...args: unknown[]) => {
        void released.then(() => write(...args));
        return true;
      }) as typeof res.write;
      res.end = ((...args: unknown[]) => {
        void released.then(() => end(...args));
        return res;
      }) as typeof res.end;
    }
    for (let original of originalListeners) {
      original.call(server, req, res);
    }
  };
  server.removeAllListeners('request');
  server.on('request', listener);
  return {
    restore: () => {
      server.removeListener('request', listener);
      for (let original of originalListeners) {
        server.on('request', original);
      }
    },
  };
}

/**
 * Fail every request a render's tab makes to URLs ending in `pathSuffix` at
 * the network layer, which the page sees as `TypeError: Failed to fetch`. For
 * a request that goes to a server the test doesn't run, such as the stack's
 * realm server; `installFlakyRealmFetchPatch` covers the test's own realm.
 * It uses Chrome's URL blocking, not request interception, which can abort
 * unrelated requests.
 */
export function installBlockedRequestPatch(pathSuffix: string): {
  failedRequests: () => string[];
  restore: () => Promise<void>;
} {
  let originalGetPage = PagePool.prototype.getPage;
  let failed: string[] = [];
  let unblocks = new Map<object, () => Promise<void>>();

  PagePool.prototype.getPage = async function (
    this: PagePool,
    ...args: Parameters<PagePool['getPage']>
  ) {
    let pageInfo = await originalGetPage.apply(this, args);
    let { page } = pageInfo;
    if (!unblocks.has(page)) {
      let onRequestFailed = (request: HTTPRequest) => {
        if (request.url().endsWith(pathSuffix)) {
          failed.push(request.url());
        }
      };
      let client = await page.createCDPSession();
      await client.send('Network.enable');
      await client.send('Network.setBlockedURLs', {
        urls: [`*${pathSuffix}`],
      });
      page.on('requestfailed', onRequestFailed);
      unblocks.set(page, async () => {
        page.off('requestfailed', onRequestFailed);
        await client.detach();
      });
    }
    return pageInfo;
  };

  return {
    failedRequests: () => [...failed],
    restore: async () => {
      PagePool.prototype.getPage = originalGetPage;
      for (let unblock of unblocks.values()) {
        try {
          await unblock();
        } catch {
          // best effort cleanup: the page may already be gone
        }
      }
      unblocks.clear();
    },
  };
}

/**
 * Simulate the background-tab RAF throttling that causes the render-ready
 * stability loop to stall. This replaces `requestAnimationFrame` inside
 * prerender pages with a version that delays each callback by `delayMs`.
 * With the default 20-pass stability loop this makes a card that would
 * normally settle in <1 s take 20 × delayMs.
 */
export function installThrottledRAFPatch(delayMs: number): {
  restore: () => void;
} {
  let originalGetPage = PagePool.prototype.getPage;
  let patchedPages = new WeakSet<object>();

  PagePool.prototype.getPage = async function (this: PagePool, realm: string) {
    let pageInfo = await originalGetPage.call(this, realm);
    let page = pageInfo.page as any;
    let originalEvaluate = page?.evaluate?.bind(page);

    if (originalEvaluate && !patchedPages.has(page)) {
      patchedPages.add(page);
      let injected = false;
      page.evaluate = async (...args: any[]) => {
        if (!injected) {
          injected = true;
          await originalEvaluate((delay: number) => {
            if ((globalThis as any).__boxelRAFThrottled) {
              return;
            }
            (globalThis as any).__boxelRAFThrottled = true;
            let nativeRAF = window.requestAnimationFrame.bind(window);
            window.requestAnimationFrame = (callback: FrameRequestCallback) => {
              return nativeRAF(() => {
                // Use the native setTimeout (before the render-timer-stub
                // replaces it) to add the delay.
                let nativeSetTimeout =
                  (globalThis as any).__boxelNativeSetTimeout ??
                  window.setTimeout;
                nativeSetTimeout(() => callback(performance.now()), delay);
              });
            };
            // Stash native setTimeout before the render-timer-stub replaces it.
            (globalThis as any).__boxelNativeSetTimeout = window.setTimeout;
          }, delayMs);
        }
        return originalEvaluate(...args);
      };
    }
    return { ...pageInfo, page };
  };

  return {
    restore: () => {
      PagePool.prototype.getPage = originalGetPage;
    },
  };
}
