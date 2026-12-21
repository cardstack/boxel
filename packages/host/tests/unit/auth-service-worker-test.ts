import window from 'ember-window-mock';
import { setupWindowMock } from 'ember-window-mock/test-support';
import { module, test } from 'qunit';

import {
  clearInMemorySessions,
  inMemorySessionsGlobal,
} from '@cardstack/runtime-common/in-memory-sessions';

import { createTokenRequestHandler } from '@cardstack/host/utils/auth-service-worker-registration';
import { SessionLocalStorageKey } from '@cardstack/host/utils/local-storage-keys';
import {
  holdSharedSessions,
  releaseSharedSessions,
} from '@cardstack/host/utils/realm-sessions';

// Test the auth service worker's fetch interception logic by simulating
// the SW environment. The actual SW is at public/auth-service-worker.js.
//
// We duplicate the core logic here (token matching, fetch interception,
// on-miss client fallback, `_capture/` 503 absorption) to test it in a
// standard QUnit context where service workers aren't available. The
// mirrored logic can drift from the shipped file, so the "shipped worker"
// module at the bottom evaluates the real public/auth-service-worker.js
// bytes and exercises the same behavior against them — a change to the
// shipped constants or helpers that the mirror misses fails there.

function createServiceWorkerEnv(
  opts: {
    // Simulates the response the controlling client would send when the SW
    // requests a token via MessageChannel. Returns `undefined` to indicate
    // the page has no token for that request URL.
    clientTokenLookup?: (
      requestURL: string,
    ) => Promise<{ realmURL: string; token: string } | undefined>;
    // Two-phase variant: the test gets a `post` callback that can be
    // invoked multiple times to simulate the real page-side handler
    // sending `{type:'pending'}` first, then the actual reply later.
    // Mirrors auth-service-worker.js's MessageChannel handling.
    clientRespond?: (
      requestURL: string,
      post: (msg: any) => void,
    ) => Promise<void> | void;
    // Mirrors the SW's TOKEN_REQUEST_TIMEOUT_MS. When the client doesn't
    // settle within this timeout, the scaffold resolves to `undefined`
    // just like the real SW would.
    tokenRequestTimeoutMs?: number;
    // Mirrors TOKEN_REQUEST_REFRESH_TIMEOUT_MS — the extended budget
    // applied after the client posts `{type:'pending'}`.
    tokenRequestRefreshTimeoutMs?: number;
    // Network stub for the `_capture/` 503-absorption loop. Receives the
    // Request the SW would fetch on each attempt. Absorption paths require
    // it; leaving it unset makes any unexpected engagement of the loop fail
    // loudly.
    captureFetch?: (request: Request) => Promise<Response>;
  } = {},
) {
  const realmTokens = new Map<string, string>();
  const realmHosts = new Set<string>();
  const inflightTokenRequests = new Map<string, Promise<string | undefined>>();

  function recordRealmHost(realmURL: string) {
    try {
      realmHosts.add(new URL(realmURL).origin);
    } catch {
      /* ignore */
    }
  }

  let processMessage = (data: any) => {
    if (!data || !data.type) return;
    switch (data.type) {
      case 'set-realm-token':
        if (data.realmURL && data.token) {
          realmTokens.set(data.realmURL, data.token);
          recordRealmHost(data.realmURL);
        }
        break;
      case 'remove-realm-token':
        if (data.realmURL) {
          realmTokens.delete(data.realmURL);
        }
        break;
      case 'clear-tokens':
        realmTokens.clear();
        break;
      case 'sync-tokens':
        realmTokens.clear();
        if (data.tokens) {
          for (let [realmURL, token] of Object.entries(data.tokens)) {
            if (token) {
              realmTokens.set(realmURL, token as string);
              recordRealmHost(realmURL);
            }
          }
        }
        break;
    }
  };

  function lookupToken(url: string): string | undefined {
    let bestRealmURL: string | undefined;
    let bestToken: string | undefined;
    for (let [realmURL, token] of realmTokens) {
      if (url.startsWith(realmURL)) {
        if (!bestRealmURL || realmURL.length > bestRealmURL.length) {
          bestRealmURL = realmURL;
          bestToken = token;
        }
      }
    }
    return bestToken;
  }

  async function requestTokenFromClient(
    requestURL: string,
  ): Promise<string | undefined> {
    let existing = inflightTokenRequests.get(requestURL);
    if (existing) return existing;
    let promise = new Promise<string | undefined>((resolve) => {
      if (!opts.clientTokenLookup && !opts.clientRespond) {
        resolve(undefined);
        return;
      }
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (typeof opts.tokenRequestTimeoutMs === 'number') {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          resolve(undefined);
        }, opts.tokenRequestTimeoutMs);
      }
      let post = (msg: any) => {
        if (settled) return;
        // Two-phase extension: page asked for more time.
        if (msg && msg.type === 'pending') {
          if (timer) clearTimeout(timer);
          if (typeof opts.tokenRequestRefreshTimeoutMs === 'number') {
            timer = setTimeout(() => {
              if (settled) return;
              settled = true;
              resolve(undefined);
            }, opts.tokenRequestRefreshTimeoutMs);
          } else {
            timer = undefined;
          }
          return;
        }
        settled = true;
        if (timer) clearTimeout(timer);
        if (msg && msg.realmURL && msg.token) {
          realmTokens.set(msg.realmURL, msg.token);
          recordRealmHost(msg.realmURL);
          resolve(msg.token);
        } else {
          resolve(undefined);
        }
      };
      if (opts.clientRespond) {
        void opts.clientRespond(requestURL, post);
      } else if (opts.clientTokenLookup) {
        opts.clientTokenLookup(requestURL).then(
          (reply) => post(reply),
          () => post(undefined),
        );
      }
    });
    inflightTokenRequests.set(requestURL, promise);
    promise.finally(() => inflightTokenRequests.delete(requestURL));
    return promise;
  }

  function buildRealmRequest(request: Request, token?: string): Request {
    let headers = new Headers(request.headers);
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }
    return new Request(request, { headers, mode: 'cors' });
  }

  // Mirrors the CAPTURE_* constants and helpers in auth-service-worker.js.
  const CAPTURE_PATH_SEGMENT = '/_capture/';
  const LEGACY_CAPTURE_PATH_SEGMENT = '/_screenshot/';
  const CAPTURE_RETRY_BUDGET_MS = 90000;

  function isCaptureRoute(request: Request): boolean {
    if (request.method !== 'GET') {
      return false;
    }
    try {
      let { pathname } = new URL(request.url);
      return (
        pathname.includes(CAPTURE_PATH_SEGMENT) ||
        pathname.includes(LEGACY_CAPTURE_PATH_SEGMENT)
      );
    } catch {
      return false;
    }
  }

  function captureRetryDelayMs(response: Response): number | undefined {
    if (response.status !== 503) {
      return undefined;
    }
    let retryAfter = response.headers.get('Retry-After');
    if (retryAfter === null) {
      return undefined;
    }
    let seconds = Number(retryAfter);
    if (!Number.isFinite(seconds) || seconds < 0) {
      return undefined;
    }
    return Math.max(1000, seconds * 1000);
  }

  // Virtual clock for the absorption loop: sleeps advance it instantly and
  // are recorded so tests can assert on the server-suggested pacing without
  // holding real time.
  let clock = 0;
  let sleeps: number[] = [];
  let now = () => clock;
  let sleep = async (ms: number) => {
    sleeps.push(ms);
    clock += ms;
  };

  async function fetchCaptureAbsorbing503s(
    buildRequest: () => Request,
  ): Promise<Response> {
    let doFetch = opts.captureFetch;
    if (!doFetch) {
      throw new Error(
        'capture absorption engaged but no captureFetch was configured',
      );
    }
    let deadline = now() + CAPTURE_RETRY_BUDGET_MS;
    for (;;) {
      let response = await doFetch(buildRequest());
      let delayMs = captureRetryDelayMs(response);
      if (delayMs === undefined) {
        return response;
      }
      let remainingMs = deadline - now();
      if (remainingMs <= 0) {
        return response;
      }
      await sleep(Math.min(delayMs, remainingMs));
    }
  }

  // The on-miss branch mirrors the page's answer to the worker's ask for a
  // request whose tokenless answer isn't a success. The worker's race of that
  // ask against the tokenless request is exercised against the shipped worker
  // in the module at the bottom.
  //
  // Returns:
  //   - Request: the SW would respondWith fetch of this authed Request
  //   - Response: the `_capture/` absorption loop ran the network via
  //     opts.captureFetch and this is what the page would receive
  //   - 'pass-through': the SW would not intercept (returns from fetch handler)
  //   - 'fallthrough-fetch': the SW called respondWith but with the original
  //     request (client had no token); will hit the network unauth'd
  let processFetch = async (
    request: Request,
  ): Promise<Request | Response | 'pass-through' | 'fallthrough-fetch'> => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return 'pass-through';
    }
    if (request.headers.get('Authorization')) {
      return 'pass-through';
    }

    let url = request.url;
    let matchedToken = lookupToken(url);
    if (matchedToken) {
      if (isCaptureRoute(request)) {
        return fetchCaptureAbsorbing503s(() =>
          buildRealmRequest(request, lookupToken(url)),
        );
      }
      return buildRealmRequest(request, matchedToken);
    }

    let origin: string;
    try {
      origin = new URL(url).origin;
    } catch {
      return 'pass-through';
    }
    if (realmHosts.size > 0 && !realmHosts.has(origin)) {
      return 'pass-through';
    }

    let token = await requestTokenFromClient(url);
    if (token) {
      if (isCaptureRoute(request)) {
        return fetchCaptureAbsorbing503s(() =>
          buildRealmRequest(request, lookupToken(url) ?? token),
        );
      }
      return buildRealmRequest(request, token);
    }
    if (isCaptureRoute(request) && realmHosts.has(origin)) {
      return fetchCaptureAbsorbing503s(() =>
        buildRealmRequest(request, lookupToken(url)),
      );
    }
    return 'fallthrough-fetch';
  };

  return {
    processMessage,
    processFetch,
    realmTokens,
    realmHosts,
    inflightTokenRequests,
    sleeps,
  };
}

module('Unit | auth-service-worker', function () {
  module('token management via messages', function () {
    test('set-realm-token stores a token', function (assert) {
      let sw = createServiceWorkerEnv();

      sw.processMessage({
        type: 'set-realm-token',
        realmURL: 'http://localhost:4201/user/realm/',
        token: 'jwt-token-123',
      });

      assert.strictEqual(sw.realmTokens.size, 1);
      assert.strictEqual(
        sw.realmTokens.get('http://localhost:4201/user/realm/'),
        'jwt-token-123',
      );
    });

    test('remove-realm-token deletes a token', function (assert) {
      let sw = createServiceWorkerEnv();

      sw.processMessage({
        type: 'set-realm-token',
        realmURL: 'http://localhost:4201/user/realm/',
        token: 'jwt-token-123',
      });
      sw.processMessage({
        type: 'remove-realm-token',
        realmURL: 'http://localhost:4201/user/realm/',
      });

      assert.strictEqual(sw.realmTokens.size, 0);
    });

    test('clear-tokens removes all tokens', function (assert) {
      let sw = createServiceWorkerEnv();

      sw.processMessage({
        type: 'set-realm-token',
        realmURL: 'http://localhost:4201/realm-a/',
        token: 'token-a',
      });
      sw.processMessage({
        type: 'set-realm-token',
        realmURL: 'http://localhost:4201/realm-b/',
        token: 'token-b',
      });
      sw.processMessage({ type: 'clear-tokens' });

      assert.strictEqual(sw.realmTokens.size, 0);
    });

    test('sync-tokens replaces all tokens', function (assert) {
      let sw = createServiceWorkerEnv();

      sw.processMessage({
        type: 'set-realm-token',
        realmURL: 'http://localhost:4201/old-realm/',
        token: 'old-token',
      });

      sw.processMessage({
        type: 'sync-tokens',
        tokens: {
          'http://localhost:4201/realm-a/': 'token-a',
          'http://localhost:4201/realm-b/': 'token-b',
        },
      });

      assert.strictEqual(sw.realmTokens.size, 2);
      assert.strictEqual(
        sw.realmTokens.get('http://localhost:4201/realm-a/'),
        'token-a',
      );
      assert.strictEqual(
        sw.realmTokens.get('http://localhost:4201/realm-b/'),
        'token-b',
      );
      assert.strictEqual(
        sw.realmTokens.get('http://localhost:4201/old-realm/'),
        undefined,
        'old token was replaced',
      );
    });

    test('ignores messages with missing type', function (assert) {
      let sw = createServiceWorkerEnv();
      sw.processMessage({});
      sw.processMessage(null);
      sw.processMessage({ realmURL: 'http://example.com/', token: 'x' });
      assert.strictEqual(sw.realmTokens.size, 0);
    });

    test('realmHosts is populated on token sync', function (assert) {
      let sw = createServiceWorkerEnv();
      sw.processMessage({
        type: 'set-realm-token',
        realmURL: 'http://localhost:4201/user/realm/',
        token: 't',
      });
      assert.true(sw.realmHosts.has('http://localhost:4201'));

      sw.processMessage({
        type: 'sync-tokens',
        tokens: { 'https://app.boxel.ai/user/realm/': 't2' },
      });
      assert.true(sw.realmHosts.has('https://app.boxel.ai'));
    });
  });

  module('fetch interception', function () {
    test('injects Authorization header for matching realm URL', async function (assert) {
      let sw = createServiceWorkerEnv();

      sw.processMessage({
        type: 'set-realm-token',
        realmURL: 'http://localhost:4201/user/realm/',
        token: 'my-jwt-token',
      });

      let request = new Request(
        'http://localhost:4201/user/realm/images/photo.png',
      );
      let result = await sw.processFetch(request);

      assert.ok(result instanceof Request, 'request was intercepted');
      assert.strictEqual(
        (result as Request).headers.get('Authorization'),
        'Bearer my-jwt-token',
      );
    });

    test('passes through requests to non-realm hosts (no message round-trip)', async function (assert) {
      let sw = createServiceWorkerEnv({
        clientTokenLookup: async () => {
          assert.notOk(true, 'should not ask the client for unknown hosts');
          return undefined;
        },
      });

      sw.processMessage({
        type: 'set-realm-token',
        realmURL: 'http://localhost:4201/user/realm/',
        token: 'my-jwt-token',
      });

      let request = new Request('https://cdn.example.com/image.png');
      let result = await sw.processFetch(request);

      assert.strictEqual(result, 'pass-through');
    });

    test('passes through POST requests even for realm URLs', async function (assert) {
      let sw = createServiceWorkerEnv();

      sw.processMessage({
        type: 'set-realm-token',
        realmURL: 'http://localhost:4201/user/realm/',
        token: 'my-jwt-token',
      });

      let request = new Request('http://localhost:4201/user/realm/card.json', {
        method: 'POST',
      });
      let result = await sw.processFetch(request);

      assert.strictEqual(result, 'pass-through');
    });

    test('passes through requests that already have Authorization header', async function (assert) {
      let sw = createServiceWorkerEnv();

      sw.processMessage({
        type: 'set-realm-token',
        realmURL: 'http://localhost:4201/user/realm/',
        token: 'my-jwt-token',
      });

      let request = new Request('http://localhost:4201/user/realm/card.json', {
        headers: { Authorization: 'Bearer existing-token' },
      });
      let result = await sw.processFetch(request);

      assert.strictEqual(result, 'pass-through');
    });

    test('uses longest-prefix match when multiple realms match', async function (assert) {
      let sw = createServiceWorkerEnv();

      sw.processMessage({
        type: 'set-realm-token',
        realmURL: 'http://localhost:4201/',
        token: 'server-token',
      });
      sw.processMessage({
        type: 'set-realm-token',
        realmURL: 'http://localhost:4201/user/realm/',
        token: 'realm-specific-token',
      });

      let request = new Request(
        'http://localhost:4201/user/realm/images/photo.png',
      );
      let result = await sw.processFetch(request);

      assert.ok(result instanceof Request);
      assert.strictEqual(
        (result as Request).headers.get('Authorization'),
        'Bearer realm-specific-token',
      );
    });

    test('intercepts HEAD requests', async function (assert) {
      let sw = createServiceWorkerEnv();

      sw.processMessage({
        type: 'set-realm-token',
        realmURL: 'http://localhost:4201/user/realm/',
        token: 'my-jwt-token',
      });

      let request = new Request(
        'http://localhost:4201/user/realm/images/photo.png',
        { method: 'HEAD' },
      );
      let result = await sw.processFetch(request);

      assert.ok(result instanceof Request);
      assert.strictEqual(
        (result as Request).headers.get('Authorization'),
        'Bearer my-jwt-token',
      );
    });

    test('upgrades request mode to cors for intercepted requests', async function (assert) {
      let sw = createServiceWorkerEnv();

      sw.processMessage({
        type: 'set-realm-token',
        realmURL: 'http://localhost:4201/user/realm/',
        token: 'my-jwt-token',
      });

      let request = new Request(
        'http://localhost:4201/user/realm/images/photo.png',
        { mode: 'no-cors' },
      );
      let result = await sw.processFetch(request);

      assert.ok(result instanceof Request);
      assert.strictEqual((result as Request).mode, 'cors');
      assert.strictEqual(
        (result as Request).headers.get('Authorization'),
        'Bearer my-jwt-token',
      );
    });

    test('falls through (does not pass-through) at cold start with no client available', async function (assert) {
      // realmHosts is empty so the SW does not know which origins are realm
      // hosts and must try the on-miss client lookup. With no client and no
      // token, the SW lands in the unauthed-refetch path rather than
      // skipping interception entirely.
      let sw = createServiceWorkerEnv();

      let request = new Request('http://localhost:4201/user/realm/image.png');
      let result = await sw.processFetch(request);

      assert.strictEqual(result, 'fallthrough-fetch');
    });
  });

  module('on-miss client fallback', function () {
    test('asks the client for a token when the host is known but no token matches', async function (assert) {
      let askCount = 0;
      let sw = createServiceWorkerEnv({
        clientTokenLookup: async (requestURL) => {
          askCount += 1;
          assert.strictEqual(
            requestURL,
            'http://localhost:4201/other-realm/image.png',
          );
          return {
            realmURL: 'http://localhost:4201/other-realm/',
            token: 'late-arriving-token',
          };
        },
      });

      // Seed realmHosts via a prior token for a different realm on the same host.
      sw.processMessage({
        type: 'set-realm-token',
        realmURL: 'http://localhost:4201/user/realm/',
        token: 'existing-token',
      });

      let request = new Request('http://localhost:4201/other-realm/image.png');
      let result = await sw.processFetch(request);

      assert.strictEqual(askCount, 1, 'client was asked exactly once');
      assert.ok(result instanceof Request, 'request was retried with auth');
      assert.strictEqual(
        (result as Request).headers.get('Authorization'),
        'Bearer late-arriving-token',
      );
      // Token is now cached in the SW for next time.
      assert.strictEqual(
        sw.realmTokens.get('http://localhost:4201/other-realm/'),
        'late-arriving-token',
      );
    });

    test('single-flights concurrent miss requests for the same URL', async function (assert) {
      let askCount = 0;
      let release: () => void;
      let releaseSignal = new Promise<void>((resolve) => {
        release = resolve;
      });
      let sw = createServiceWorkerEnv({
        clientTokenLookup: async () => {
          askCount += 1;
          await releaseSignal;
          return {
            realmURL: 'http://localhost:4201/r/',
            token: 'tok',
          };
        },
      });
      sw.processMessage({
        type: 'set-realm-token',
        realmURL: 'http://localhost:4201/seed/',
        token: 'seed',
      });

      // Fire two concurrent requests for the same URL before the first
      // ask resolves.
      let p1 = sw.processFetch(
        new Request('http://localhost:4201/r/image.png'),
      );
      let p2 = sw.processFetch(
        new Request('http://localhost:4201/r/image.png'),
      );

      // The client should only have been asked once even though two requests
      // are in flight.
      release!();
      await Promise.all([p1, p2]);
      assert.strictEqual(askCount, 1, 'client asked exactly once');
    });

    test('falls through to unauthed fetch when client has no token', async function (assert) {
      let sw = createServiceWorkerEnv({
        clientTokenLookup: async () => undefined,
      });
      sw.processMessage({
        type: 'set-realm-token',
        realmURL: 'http://localhost:4201/seed/',
        token: 'seed',
      });

      let result = await sw.processFetch(
        new Request('http://localhost:4201/unknown/image.png'),
      );
      assert.strictEqual(result, 'fallthrough-fetch');
    });

    test('asks the client at cold start when realmHosts is empty', async function (assert) {
      // SW just activated, page has not synced yet: realmHosts is empty.
      // The page may still hold valid tokens in localStorage, so the SW
      // must reach out instead of silently passing through.
      let sw = createServiceWorkerEnv({
        clientTokenLookup: async (requestURL) => {
          assert.strictEqual(
            requestURL,
            'http://localhost:4201/realm/image.png',
          );
          return {
            realmURL: 'http://localhost:4201/realm/',
            token: 'late-synced-token',
          };
        },
      });

      let result = await sw.processFetch(
        new Request('http://localhost:4201/realm/image.png'),
      );

      assert.ok(result instanceof Request);
      assert.strictEqual(
        (result as Request).headers.get('Authorization'),
        'Bearer late-synced-token',
      );
      assert.true(
        sw.realmHosts.has('http://localhost:4201'),
        'realmHosts is populated after the cold-start lookup',
      );
    });

    test('times out and falls through when the client never replies', async function (assert) {
      // Simulates an old controlled tab that has no request-realm-token
      // listener installed. The SW must not hang waiting for it.
      let sw = createServiceWorkerEnv({
        tokenRequestTimeoutMs: 10,
        clientTokenLookup: () => new Promise(() => {}),
      });
      sw.processMessage({
        type: 'set-realm-token',
        realmURL: 'http://localhost:4201/seed/',
        token: 'seed',
      });

      let result = await sw.processFetch(
        new Request('http://localhost:4201/r/image.png'),
      );
      assert.strictEqual(result, 'fallthrough-fetch');
    });

    test('two-phase: pending extends timeout so a slow refresh still resolves', async function (assert) {
      // Initial budget is short (would normally fall through), but the
      // page first posts {type:'pending'} to claim the longer budget,
      // then posts the real reply after a delay that exceeds the short
      // budget but fits within the refresh budget.
      let sw = createServiceWorkerEnv({
        tokenRequestTimeoutMs: 10,
        tokenRequestRefreshTimeoutMs: 200,
        clientRespond: async (_url, post) => {
          post({ type: 'pending' });
          await new Promise((r) => setTimeout(r, 50));
          post({
            realmURL: 'http://localhost:4201/r/',
            token: 'refreshed-token',
          });
        },
      });

      let result = await sw.processFetch(
        new Request('http://localhost:4201/r/image.png'),
      );

      assert.ok(result instanceof Request, 'request was intercepted with auth');
      assert.strictEqual(
        (result as Request).headers.get('Authorization'),
        'Bearer refreshed-token',
      );
    });

    test('two-phase: pending without follow-up still times out within refresh budget', async function (assert) {
      // Page signals pending but never replies. The SW must still fall
      // through after the extended budget elapses.
      let sw = createServiceWorkerEnv({
        tokenRequestTimeoutMs: 5,
        tokenRequestRefreshTimeoutMs: 20,
        clientRespond: async (_url, post) => {
          post({ type: 'pending' });
          // intentionally never post the real reply
        },
      });
      sw.processMessage({
        type: 'set-realm-token',
        realmURL: 'http://localhost:4201/seed/',
        token: 'seed',
      });

      let result = await sw.processFetch(
        new Request('http://localhost:4201/r/image.png'),
      );
      assert.strictEqual(result, 'fallthrough-fetch');
    });
  });

  module('_capture/ 503 absorption', function () {
    const REALM_URL = 'http://localhost:4201/user/realm/';
    const CAPTURE_URL = `${REALM_URL}_capture/Card/1.png?w=800&h=600`;

    function response(status: number, retryAfter?: string) {
      return new Response(null, {
        status,
        headers: retryAfter !== undefined ? { 'Retry-After': retryAfter } : {},
      });
    }

    // Builds a SW env whose network answers the given responses in order,
    // recording each Request the absorption loop actually sent.
    function makeSw(responses: Response[], extraOpts = {}) {
      let fetched: Request[] = [];
      let sw = createServiceWorkerEnv({
        captureFetch: async (request) => {
          fetched.push(request);
          let next = responses.shift();
          if (!next) {
            throw new Error('captureFetch called more times than expected');
          }
          return next;
        },
        ...extraOpts,
      });
      sw.processMessage({
        type: 'set-realm-token',
        realmURL: REALM_URL,
        token: 'realm-token',
      });
      return { sw, fetched };
    }

    test('injects Authorization on query-param _capture URLs and resolves with the eventual 200 after absorbing 503s', async function (assert) {
      let { sw, fetched } = makeSw([
        response(503, '2'),
        response(503, '3'),
        response(200),
      ]);

      let result = await sw.processFetch(new Request(CAPTURE_URL));

      assert.ok(result instanceof Response, 'the page receives a Response');
      assert.strictEqual((result as Response).status, 200);
      assert.strictEqual(fetched.length, 3, 'fetched until the capture landed');
      for (let request of fetched) {
        assert.strictEqual(
          request.headers.get('Authorization'),
          'Bearer realm-token',
          'every attempt carries the realm JWT',
        );
        assert.strictEqual(request.mode, 'cors');
      }
      assert.deepEqual(
        sw.sleeps,
        [2000, 3000],
        'retries pace at the server-suggested Retry-After',
      );
    });

    test('a 503 without Retry-After is let through untouched', async function (assert) {
      let { sw, fetched } = makeSw([response(503)]);

      let result = await sw.processFetch(new Request(CAPTURE_URL));

      assert.strictEqual((result as Response).status, 503);
      assert.strictEqual(fetched.length, 1, 'no retry');
    });

    test('a 503 with an unparseable Retry-After is let through untouched', async function (assert) {
      let { sw, fetched } = makeSw([
        response(503, 'Wed, 21 Oct 2026 07:28:00 GMT'),
      ]);

      let result = await sw.processFetch(new Request(CAPTURE_URL));

      assert.strictEqual((result as Response).status, 503);
      assert.strictEqual(fetched.length, 1, 'no retry');
    });

    test('404s are never retried', async function (assert) {
      // An uncaptured `name=` miss answers 404; retrying it from a fitted
      // template rendered across a large grid would multiply into that many
      // synchronized poll loops.
      let { sw, fetched } = makeSw([response(404, '1')]);

      let result = await sw.processFetch(new Request(CAPTURE_URL));

      assert.strictEqual((result as Response).status, 404);
      assert.strictEqual(fetched.length, 1, 'no retry');
    });

    test('the 503 is let through once the absorption budget is exhausted', async function (assert) {
      // Budget is 90s; each 503 asks for a 30s pause. Attempts at t=0, 30s,
      // 60s, 90s; the window is closed after the t=90s attempt, so its 503
      // goes to the page.
      let { sw, fetched } = makeSw([
        response(503, '30'),
        response(503, '30'),
        response(503, '30'),
        response(503, '30'),
      ]);

      let result = await sw.processFetch(new Request(CAPTURE_URL));

      assert.strictEqual(
        (result as Response).status,
        503,
        'exhaustion surfaces the 503 so the <img> errors visibly',
      );
      assert.strictEqual(fetched.length, 4);
    });

    test('a Retry-After beyond the whole budget clamps to one deadline retry', async function (assert) {
      // The congestion 503's Retry-After can far overshoot the real wait
      // (it is pending × a coarse capture-time average), so the pause is
      // clamped to the remaining budget and retried once at the deadline
      // rather than surfacing the 503 immediately.
      let { sw, fetched } = makeSw([response(503, '600'), response(200)]);

      let result = await sw.processFetch(new Request(CAPTURE_URL));

      assert.strictEqual((result as Response).status, 200);
      assert.strictEqual(fetched.length, 2, 'exactly one deadline retry');
      assert.deepEqual(
        sw.sleeps,
        [90000],
        'the pause is clamped to the remaining budget',
      );
    });

    test('a 503 on the deadline retry is let through', async function (assert) {
      let { sw, fetched } = makeSw([response(503, '600'), response(503, '30')]);

      let result = await sw.processFetch(new Request(CAPTURE_URL));

      assert.strictEqual((result as Response).status, 503);
      assert.strictEqual(fetched.length, 2, 'no retries past the deadline');
    });

    test('sub-second Retry-After values are clamped to a 1s pause', async function (assert) {
      let { sw } = makeSw([response(503, '0'), response(200)]);

      await sw.processFetch(new Request(CAPTURE_URL));

      assert.deepEqual(sw.sleeps, [1000]);
    });

    test('each retry rebuilds the request with the freshest token', async function (assert) {
      let swRef: { sw?: ReturnType<typeof createServiceWorkerEnv> } = {};
      let fetched: Request[] = [];
      let responses = [response(503, '1'), response(200)];
      let sw = createServiceWorkerEnv({
        captureFetch: async (request) => {
          fetched.push(request);
          if (fetched.length === 1) {
            // Token rotates while the first attempt is being absorbed.
            swRef.sw!.processMessage({
              type: 'set-realm-token',
              realmURL: REALM_URL,
              token: 'rotated-token',
            });
          }
          return responses.shift()!;
        },
      });
      swRef.sw = sw;
      sw.processMessage({
        type: 'set-realm-token',
        realmURL: REALM_URL,
        token: 'original-token',
      });

      await sw.processFetch(new Request(CAPTURE_URL));

      assert.deepEqual(
        fetched.map((r) => r.headers.get('Authorization')),
        ['Bearer original-token', 'Bearer rotated-token'],
      );
    });

    test('a token removal mid-loop stops presenting the old JWT', async function (assert) {
      // Logout clears the token map while a grid may still be absorbing.
      // The next attempt must go out tokenless — a private realm then
      // answers an unabsorbable 401 and the loop ends — rather than keep
      // sending the pre-logout session token for the rest of the budget.
      let swRef: { sw?: ReturnType<typeof createServiceWorkerEnv> } = {};
      let fetched: Request[] = [];
      let responses = [response(503, '1'), response(401)];
      let sw = createServiceWorkerEnv({
        captureFetch: async (request) => {
          fetched.push(request);
          if (fetched.length === 1) {
            swRef.sw!.processMessage({ type: 'clear-tokens' });
          }
          return responses.shift()!;
        },
      });
      swRef.sw = sw;
      sw.processMessage({
        type: 'set-realm-token',
        realmURL: REALM_URL,
        token: 'original-token',
      });

      let result = await sw.processFetch(new Request(CAPTURE_URL));

      assert.deepEqual(
        fetched.map((r) => r.headers.get('Authorization')),
        ['Bearer original-token', null],
        'the attempt after removal carries no Authorization header',
      );
      assert.strictEqual(
        (result as Response).status,
        401,
        'the unabsorbable 401 ends the loop and reaches the page',
      );
    });

    test('non-_capture GETs never engage absorption', async function (assert) {
      // The captureFetch stub would throw if invoked with no responses
      // queued; a plain image URL must instead come back as an authed
      // Request for the ordinary single-fetch path.
      let { sw } = makeSw([]);

      let result = await sw.processFetch(
        new Request(`${REALM_URL}images/photo.png`),
      );

      assert.ok(
        result instanceof Request,
        'ordinary single-fetch interception',
      );
    });

    test('HEAD requests to _capture URLs keep single-fetch behavior', async function (assert) {
      let { sw } = makeSw([]);

      let result = await sw.processFetch(
        new Request(CAPTURE_URL, { method: 'HEAD' }),
      );

      assert.ok(
        result instanceof Request,
        'ordinary single-fetch interception',
      );
    });

    test('tokenless _capture requests on a known realm origin absorb via a cors request without Authorization', async function (assert) {
      // A public realm the page holds no session for: the client lookup
      // yields nothing, but the origin is a known realm host. The request
      // is rebuilt as cors (a no-cors response would be opaque, hiding the
      // 503) with no auth header.
      let fetched: Request[] = [];
      let responses = [response(503, '1'), response(200)];
      let sw = createServiceWorkerEnv({
        clientTokenLookup: async () => undefined,
        captureFetch: async (request) => {
          fetched.push(request);
          return responses.shift()!;
        },
      });
      // Seed realmHosts via a different realm on the same origin.
      sw.processMessage({
        type: 'set-realm-token',
        realmURL: 'http://localhost:4201/other/realm/',
        token: 'other-token',
      });

      let result = await sw.processFetch(
        new Request(
          'http://localhost:4201/public/realm/_capture/Card/1.png?w=800',
        ),
      );

      assert.strictEqual((result as Response).status, 200);
      assert.strictEqual(fetched.length, 2);
      for (let request of fetched) {
        assert.strictEqual(request.headers.get('Authorization'), null);
        assert.strictEqual(request.mode, 'cors');
      }
    });

    test('_capture requests on unknown origins pass through untouched', async function (assert) {
      let { sw } = makeSw([]);

      let result = await sw.processFetch(
        new Request('https://unrelated.example.com/x/_capture/Card/1.png'),
      );

      assert.strictEqual(result, 'pass-through');
    });
  });
});

// Direct tests of the page-side `request-realm-token` handler factory.
// These exercise the real exported function (not the SW-side scaffold
// above), including the on-miss reauthenticate path that lets the page
// refresh a stale/missing JWT in response to the SW.
module(
  'Unit | auth-service-worker | createTokenRequestHandler',
  function (hooks) {
    setupWindowMock(hooks);

    interface PostedMessage {
      realmURL?: string;
      token?: string;
      forThisRequestOnly?: true;
      type?: 'pending';
    }

    function makeEvent(
      requestURL: string | undefined,
      posted: PostedMessage[],
    ) {
      return {
        data: { type: 'request-realm-token', requestURL },
        ports: [
          {
            postMessage: (msg: PostedMessage) => posted.push(msg),
          },
        ],
      } as unknown as MessageEvent;
    }

    function makeDeps(opts: {
      isLoggedIn?: boolean;
      realmOf?: (url: URL) => string | undefined;
      reauthenticate?: (realmURL: string) => Promise<string | undefined>;
    }) {
      let reauthCalls: string[] = [];
      let deps = {
        matrixService: { isLoggedIn: opts.isLoggedIn ?? true },
        realmService: {
          realmOf: opts.realmOf ?? (() => undefined),
          reauthenticate: async (realmURL: string) => {
            reauthCalls.push(realmURL);
            return opts.reauthenticate
              ? opts.reauthenticate(realmURL)
              : undefined;
          },
        },
      };
      return { deps, reauthCalls };
    }

    test('localStorage hit posts token without calling reauthenticate', async function (assert) {
      window.localStorage.setItem(
        SessionLocalStorageKey,
        JSON.stringify({ 'http://realm/': 'tok-from-storage' }),
      );
      let posted: PostedMessage[] = [];
      let { deps, reauthCalls } = makeDeps({
        realmOf: () => 'http://realm/',
        reauthenticate: async () => 'should-not-be-called',
      });

      await createTokenRequestHandler(deps)(
        makeEvent('http://realm/img.png', posted),
      );

      assert.deepEqual(posted, [
        { realmURL: 'http://realm/', token: 'tok-from-storage' },
      ]);
      assert.deepEqual(reauthCalls, [], 'reauthenticate not invoked');
    });

    test('a tab another tab switched away from answers for no account', async function (assert) {
      window.localStorage.setItem(
        SessionLocalStorageKey,
        JSON.stringify({ 'http://realm/': 'new-account-session' }),
      );
      let posted: PostedMessage[] = [];
      let { deps, reauthCalls } = makeDeps({
        realmOf: () => 'http://realm/',
        reauthenticate: async () => 'new-account-refresh',
      });
      holdSharedSessions();
      try {
        await createTokenRequestHandler(deps)(
          makeEvent('http://realm/img.png', posted),
        );
      } finally {
        releaseSharedSessions();
      }

      assert.deepEqual(posted, [{}]);
      assert.deepEqual(reauthCalls, [], 'reauthenticate not invoked');
    });

    // A JWT-shaped token with the given payload; only its payload is read.
    function tokenWithClaims(claims: Record<string, unknown>) {
      return `header.${btoa(JSON.stringify(claims))}.signature`;
    }

    function holdSessionsInMemory(sessions: Record<string, string>) {
      (globalThis as Record<string, unknown>)[inMemorySessionsGlobal] =
        sessions;
    }

    test('an OAuth app’s tab answers with a tab token for this request only', async function (assert) {
      let tabToken = tokenWithClaims({
        user: '@user:localhost',
        oauthTab: { grant: 'grant-1', scopes: ['boxel:read'] },
      });
      holdSessionsInMemory({ 'http://realm/': tabToken });
      try {
        let posted: PostedMessage[] = [];
        let { deps, reauthCalls } = makeDeps({
          realmOf: () => 'http://realm/',
          reauthenticate: async () => 'should-not-be-called',
        });

        await createTokenRequestHandler(deps)(
          makeEvent('http://realm/img.png', posted),
        );

        assert.deepEqual(posted, [
          {
            realmURL: 'http://realm/',
            token: tabToken,
            forThisRequestOnly: true,
          },
        ]);
        assert.deepEqual(reauthCalls, [], 'reauthenticate not invoked');
      } finally {
        clearInMemorySessions();
      }
    });

    test('a command’s tab answers with its own in-memory session for this request only, never from storage', async function (assert) {
      let session = tokenWithClaims({ user: '@user:localhost' });
      holdSessionsInMemory({ 'http://realm/': session });
      window.localStorage.setItem(
        SessionLocalStorageKey,
        JSON.stringify({ 'http://realm/': 'tok-from-storage' }),
      );
      try {
        let posted: PostedMessage[] = [];
        let { deps, reauthCalls } = makeDeps({
          realmOf: () => 'http://realm/',
          reauthenticate: async () => 'should-not-be-called',
        });

        await createTokenRequestHandler(deps)(
          makeEvent('http://realm/img.png', posted),
        );

        assert.deepEqual(posted, [
          {
            realmURL: 'http://realm/',
            token: session,
            forThisRequestOnly: true,
          },
        ]);
        assert.deepEqual(reauthCalls, [], 'reauthenticate not invoked');
      } finally {
        clearInMemorySessions();
      }
    });

    test('a tab holding a run’s token in memory gives the worker none', async function (assert) {
      holdSessionsInMemory({
        'http://realm/': tokenWithClaims({
          user: '@user:localhost',
          run: { id: 'run-1' },
        }),
      });
      window.localStorage.setItem(
        SessionLocalStorageKey,
        JSON.stringify({ 'http://realm/': 'tok-from-storage' }),
      );
      try {
        let posted: PostedMessage[] = [];
        let { deps, reauthCalls } = makeDeps({
          isLoggedIn: false,
          realmOf: () => 'http://realm/',
        });

        await createTokenRequestHandler(deps)(
          makeEvent('http://realm/img.png', posted),
        );

        assert.deepEqual(posted, [{}], 'no token, not even from storage');
        assert.deepEqual(reauthCalls, []);
      } finally {
        clearInMemorySessions();
      }
    });

    test('localStorage miss + logged-in + known realm triggers reauthenticate and two-phase posts pending then fresh token', async function (assert) {
      let posted: PostedMessage[] = [];
      let { deps, reauthCalls } = makeDeps({
        isLoggedIn: true,
        realmOf: () => 'http://realm/',
        reauthenticate: async () => 'fresh-token',
      });

      await createTokenRequestHandler(deps)(
        makeEvent('http://realm/img.png', posted),
      );

      assert.deepEqual(reauthCalls, ['http://realm/']);
      assert.deepEqual(posted, [
        { type: 'pending' },
        { realmURL: 'http://realm/', token: 'fresh-token' },
      ]);
    });

    test('logged-out user posts empty reply without calling reauthenticate', async function (assert) {
      let posted: PostedMessage[] = [];
      let { deps, reauthCalls } = makeDeps({
        isLoggedIn: false,
        realmOf: () => 'http://realm/',
        reauthenticate: async () => 'should-not-be-called',
      });

      await createTokenRequestHandler(deps)(
        makeEvent('http://realm/img.png', posted),
      );

      assert.deepEqual(posted, [{}]);
      assert.deepEqual(reauthCalls, [], 'reauthenticate not invoked');
    });

    test('unknown realm posts empty reply without calling reauthenticate', async function (assert) {
      let posted: PostedMessage[] = [];
      let { deps, reauthCalls } = makeDeps({
        isLoggedIn: true,
        realmOf: () => undefined,
        reauthenticate: async () => 'should-not-be-called',
      });

      await createTokenRequestHandler(deps)(
        makeEvent('https://cdn.example.com/img.png', posted),
      );

      assert.deepEqual(posted, [{}]);
      assert.deepEqual(reauthCalls, [], 'reauthenticate not invoked');
    });

    test('reauthenticate returning undefined posts pending then empty reply', async function (assert) {
      let posted: PostedMessage[] = [];
      let { deps } = makeDeps({
        isLoggedIn: true,
        realmOf: () => 'http://realm/',
        reauthenticate: async () => undefined,
      });

      await createTokenRequestHandler(deps)(
        makeEvent('http://realm/img.png', posted),
      );

      assert.deepEqual(posted, [{ type: 'pending' }, {}]);
    });

    test('reauthenticate throwing posts pending then empty reply', async function (assert) {
      let posted: PostedMessage[] = [];
      let { deps } = makeDeps({
        isLoggedIn: true,
        realmOf: () => 'http://realm/',
        reauthenticate: async () => {
          throw new Error('matrix down');
        },
      });

      await createTokenRequestHandler(deps)(
        makeEvent('http://realm/img.png', posted),
      );

      assert.deepEqual(posted, [{ type: 'pending' }, {}]);
    });

    test('ignores events that are not request-realm-token', async function (assert) {
      let posted: PostedMessage[] = [];
      let { deps, reauthCalls } = makeDeps({});
      let handler = createTokenRequestHandler(deps);

      await handler({
        data: { type: 'some-other-message' },
        ports: [{ postMessage: (m: PostedMessage) => posted.push(m) }],
      } as unknown as MessageEvent);

      assert.deepEqual(posted, [], 'no reply posted');
      assert.deepEqual(reauthCalls, []);
    });
  },
);

// Evaluates the REAL public/auth-service-worker.js — the bytes the browser
// registers — inside a stubbed SW global scope, so the shipped constants and
// helpers are what these assertions run against. The scaffold modules above
// exercise a mirror of the worker's logic; this module is the drift guard:
// an edit to the shipped parse/clamp/loop that the mirror misses fails here.
module('Unit | auth-service-worker | shipped worker', function () {
  interface ShippedWorker {
    isCaptureRoute: (request: Request) => boolean;
    captureRetryDelayMs: (response: Response) => number | undefined;
    fetchCaptureAbsorbing503s: (
      buildRequest: () => Request,
    ) => Promise<Response>;
    CAPTURE_RETRY_BUDGET_MS: number;
    // `source` stands for the client that posted the message.
    dispatchMessage: (data: unknown, source?: { id: string }) => void;
    // Drives the shipped fetch listener; resolves with the Response the SW
    // would respondWith, or 'pass-through' when the listener declined to
    // intercept. `clientId` is the requesting tab's.
    dispatchFetch: (
      request: Request,
      clientId?: string,
    ) => Promise<Response | 'pass-through'>;
    fetched: Request[];
    // The page's asks for a token, by request URL.
    asked: string[];
    // Virtual-clock sleep log: the worker's `setTimeout`/`Date` are bound to
    // a clock that sleeps advance instantly, so budget arithmetic runs
    // against shipped bytes without holding real time.
    sleeps: number[];
  }

  async function loadShippedWorker(
    // A pending promise stands for a request the network hasn't answered.
    networkResponses: (Response | Promise<Response>)[],
    opts: {
      // The controlling page's reply when the worker asks it for a token.
      // With it, the worker runs on real timers, since its ask waits on a
      // timer it races the page's reply against.
      answerTokenRequest?: (requestURL: string) => unknown;
      // A controlling page that never answers the worker's ask, as a
      // published site's page doesn't before the app boots. The worker's
      // timers never fire, so only an answer that doesn't wait on the ask
      // settles.
      silentPage?: boolean;
    } = {},
  ): Promise<ShippedWorker> {
    let source = await (await fetch('/auth-service-worker.js')).text();
    let listeners = new Map<string, ((event: unknown) => void)[]>();
    let { answerTokenRequest, silentPage } = opts;
    let asked: string[] = [];
    let page =
      answerTokenRequest || silentPage
        ? {
            type: 'window',
            postMessage: (
              message: { requestURL: string },
              [port]: MessagePort[],
            ) => {
              asked.push(message.requestURL);
              if (answerTokenRequest) {
                port.postMessage(answerTokenRequest(message.requestURL));
              }
            },
          }
        : undefined;
    let selfStub = {
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        let list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      skipWaiting: () => {},
      clients: {
        claim: async () => {},
        get: async () => undefined,
        matchAll: async () => (page ? [page] : []),
      },
    };
    let fetched: Request[] = [];
    // Bound over the worker source's free `fetch` identifier, so the shipped
    // absorption loop fetches from this queue.
    // A fetch whose signal is already aborted rejects without taking a
    // response, as the browser's does.
    let fetchStub = async (request: Request, init?: RequestInit) => {
      if (init?.signal?.aborted) {
        throw new DOMException('The operation was aborted.', 'AbortError');
      }
      fetched.push(request);
      let next = networkResponses.shift();
      if (!next) {
        throw new Error('network stub called more times than expected');
      }
      return next;
    };
    // Virtual clock: the worker's free `Date` and `setTimeout` identifiers
    // bind to these stubs, so retry sleeps advance the clock instantly and
    // the shipped budget arithmetic is testable without real waits.
    let clock = 0;
    let sleeps: number[] = [];
    let setTimeoutStub = ((fn: () => void, ms?: number) => {
      sleeps.push(ms ?? 0);
      clock += ms ?? 0;
      fn();
      return 0;
    }) as unknown as typeof setTimeout;
    let dateStub = { now: () => clock };
    let neverFiringSetTimeout = (() => 0) as unknown as typeof setTimeout;
    // The worker source declares its helpers at (function-body) top level, so
    // appending a return statement exposes them without any module plumbing —
    // a classic `public/` SW cannot be imported as ESM.
    let factory = new Function(
      'self',
      'fetch',
      'setTimeout',
      'Date',
      `${source}
      ;return { isCaptureRoute, captureRetryDelayMs,
        fetchCaptureAbsorbing503s, CAPTURE_RETRY_BUDGET_MS };`,
    );
    let exported = factory(
      selfStub,
      fetchStub,
      answerTokenRequest
        ? setTimeout
        : silentPage
          ? neverFiringSetTimeout
          : setTimeoutStub,
      answerTokenRequest || silentPage ? Date : dateStub,
    ) as Pick<
      ShippedWorker,
      | 'isCaptureRoute'
      | 'captureRetryDelayMs'
      | 'fetchCaptureAbsorbing503s'
      | 'CAPTURE_RETRY_BUDGET_MS'
    >;
    return {
      ...exported,
      fetched,
      asked,
      sleeps,
      dispatchMessage: (data: unknown, source?: { id: string }) => {
        for (let fn of listeners.get('message') ?? []) {
          fn({ data, source });
        }
      },
      dispatchFetch: async (request: Request, clientId = '') => {
        let responded: Promise<Response> | undefined;
        let event = {
          request,
          clientId,
          respondWith: (promise: Promise<Response>) => {
            responded = promise;
          },
          waitUntil: () => {},
        };
        for (let fn of listeners.get('fetch') ?? []) {
          fn(event);
        }
        return responded ? await responded : 'pass-through';
      },
    };
  }

  test('shipped captureRetryDelayMs implements the 503 + numeric Retry-After contract', async function (assert) {
    let sw = await loadShippedWorker([]);
    let response = (status: number, retryAfter?: string) =>
      new Response(null, {
        status,
        headers: retryAfter !== undefined ? { 'Retry-After': retryAfter } : {},
      });

    assert.strictEqual(sw.captureRetryDelayMs(response(503, '2')), 2000);
    assert.strictEqual(
      sw.captureRetryDelayMs(response(503, '0')),
      1000,
      'sub-second values clamp to 1s',
    );
    assert.strictEqual(
      sw.captureRetryDelayMs(response(503)),
      undefined,
      'a 503 without Retry-After is not absorbable',
    );
    assert.strictEqual(
      sw.captureRetryDelayMs(response(503, 'Wed, 21 Oct 2026 07:28:00 GMT')),
      undefined,
      'an HTTP-date Retry-After is not absorbable',
    );
    assert.strictEqual(
      sw.captureRetryDelayMs(response(404, '1')),
      undefined,
      'only status 503 absorbs',
    );
  });

  test('shipped isCaptureRoute matches GET _capture/ and legacy _screenshot/ requests only', async function (assert) {
    let sw = await loadShippedWorker([]);

    assert.true(
      sw.isCaptureRoute(
        new Request(
          'http://localhost:4201/user/realm/_capture/Card/1.png?w=800',
        ),
      ),
    );
    assert.true(
      sw.isCaptureRoute(
        new Request(
          'http://localhost:4201/user/realm/_screenshot/Card/1.png?w=800',
        ),
      ),
      'the legacy prefix engages absorption too',
    );
    assert.false(
      sw.isCaptureRoute(
        new Request('http://localhost:4201/user/realm/_capture/Card/1.png', {
          method: 'HEAD',
        }),
      ),
    );
    assert.false(
      sw.isCaptureRoute(
        new Request('http://localhost:4201/user/realm/images/photo.png'),
      ),
    );
  });

  test('shipped absorption loop exhausts the budget at the shipped constant', async function (assert) {
    // Budget is 90s; each 503 asks for a 30s pause. Attempts at t=0, 30s,
    // 60s, 90s; the window is closed after the t=90s attempt, so its 503
    // goes to the page. Runs against the shipped loop and constant — a
    // change to either that the mirror module misses fails here.
    let retryAfter30 = () =>
      new Response(null, { status: 503, headers: { 'Retry-After': '30' } });
    let sw = await loadShippedWorker([
      retryAfter30(),
      retryAfter30(),
      retryAfter30(),
      retryAfter30(),
    ]);

    let result = await sw.fetchCaptureAbsorbing503s(
      () => new Request('http://localhost:4201/user/realm/_capture/Card/1.png'),
    );

    assert.strictEqual(sw.CAPTURE_RETRY_BUDGET_MS, 90000);
    assert.strictEqual(result.status, 503, 'exhaustion surfaces the 503');
    assert.strictEqual(sw.fetched.length, 4);
    assert.deepEqual(sw.sleeps, [30000, 30000, 30000]);
  });

  test('shipped absorption loop clamps an oversized Retry-After to one deadline retry', async function (assert) {
    let sw = await loadShippedWorker([
      new Response(null, { status: 503, headers: { 'Retry-After': '600' } }),
      new Response(null, { status: 200 }),
    ]);

    let result = await sw.fetchCaptureAbsorbing503s(
      () => new Request('http://localhost:4201/user/realm/_capture/Card/1.png'),
    );

    assert.strictEqual(result.status, 200);
    assert.strictEqual(sw.fetched.length, 2, 'exactly one deadline retry');
    assert.deepEqual(
      sw.sleeps,
      [90000],
      'the pause is clamped to the remaining budget',
    );
  });

  test('shipped fetch listener absorbs a 503 end-to-end and resolves with the 200', async function (assert) {
    let sw = await loadShippedWorker([
      new Response(null, { status: 503, headers: { 'Retry-After': '0' } }),
      new Response(null, { status: 200 }),
    ]);
    sw.dispatchMessage({
      type: 'set-realm-token',
      realmURL: 'http://localhost:4201/user/realm/',
      token: 'shipped-token',
    });

    let result = await sw.dispatchFetch(
      new Request(
        'http://localhost:4201/user/realm/_capture/Card/1.png?w=800&h=600',
      ),
    );

    assert.ok(result instanceof Response, 'the listener intercepted');
    assert.strictEqual((result as Response).status, 200);
    assert.strictEqual(sw.fetched.length, 2, 'retried once, per Retry-After');
    for (let request of sw.fetched) {
      assert.strictEqual(
        request.headers.get('Authorization'),
        'Bearer shipped-token',
      );
    }
  });

  test('shipped fetch listener leaves non-capture requests on the single-fetch path', async function (assert) {
    let sw = await loadShippedWorker([
      new Response(null, { status: 503, headers: { 'Retry-After': '1' } }),
    ]);
    sw.dispatchMessage({
      type: 'set-realm-token',
      realmURL: 'http://localhost:4201/user/realm/',
      token: 'shipped-token',
    });

    let result = await sw.dispatchFetch(
      new Request('http://localhost:4201/user/realm/images/photo.png'),
    );

    assert.strictEqual(
      (result as Response).status,
      503,
      'the 503 reaches the page unabsorbed',
    );
    assert.strictEqual(sw.fetched.length, 1, 'no retry outside _capture/');
  });
  test('shipped worker attaches no session to a tab another tab switched away from', async function (assert) {
    let sw = await loadShippedWorker([new Response(null, { status: 200 })]);
    sw.dispatchMessage({
      type: 'set-realm-token',
      realmURL: 'http://localhost:4201/user/realm/',
      token: 'new-account-session',
    });
    sw.dispatchMessage({ type: 'hold-client' }, { id: 'held-tab' });

    assert.strictEqual(
      await sw.dispatchFetch(
        new Request('http://localhost:4201/user/realm/images/a.png'),
        'held-tab',
      ),
      'pass-through',
      'the held tab’s request goes out untouched',
    );
    await sw.dispatchFetch(
      new Request('http://localhost:4201/user/realm/images/a.png'),
      'other-tab',
    );
    assert.deepEqual(
      sw.fetched.map((request) => request.headers.get('Authorization')),
      ['Bearer new-account-session'],
      'another tab’s request still gets the session',
    );
  });

  test('shipped worker uses a token the page gives for one request only, and keeps none', async function (assert) {
    let sw = await loadShippedWorker(
      [
        new Response(null, { status: 401 }),
        new Response(null, { status: 200 }),
        new Response(null, { status: 200 }),
      ],
      {
        answerTokenRequest: () => {
          return {
            realmURL: 'http://localhost:4201/user/realm/',
            token: 'tab-token',
            forThisRequestOnly: true,
          };
        },
      },
    );

    await sw.dispatchFetch(
      new Request('http://localhost:4201/user/realm/images/a.png'),
    );
    await sw.dispatchFetch(
      new Request('http://localhost:4201/user/realm/images/b.png'),
    );

    assert.deepEqual(
      sw.asked,
      [
        'http://localhost:4201/user/realm/images/a.png',
        'http://localhost:4201/user/realm/images/b.png',
      ],
      'the worker asks the page again for the next request',
    );
    assert.deepEqual(
      sw.fetched.map((request) => request.headers.get('Authorization')),
      [null, 'Bearer tab-token', 'Bearer tab-token'],
      'once the page has given a token for one request, the next asks first and goes out once with its token',
    );
  });

  test('shipped worker keeps a token the page gives without limiting it', async function (assert) {
    let sw = await loadShippedWorker(
      [
        new Response(null, { status: 401 }),
        new Response(null, { status: 200 }),
        new Response(null, { status: 200 }),
      ],
      {
        answerTokenRequest: () => {
          return {
            realmURL: 'http://localhost:4201/user/realm/',
            token: 'session-token',
          };
        },
      },
    );

    await sw.dispatchFetch(
      new Request('http://localhost:4201/user/realm/images/a.png'),
    );
    await sw.dispatchFetch(
      new Request('http://localhost:4201/user/realm/images/b.png'),
    );

    assert.deepEqual(
      sw.asked,
      ['http://localhost:4201/user/realm/images/a.png'],
      'the second request uses the kept token',
    );
    assert.deepEqual(
      sw.fetched.map((request) => request.headers.get('Authorization')),
      [null, 'Bearer session-token', 'Bearer session-token'],
    );
  });

  // Resolves with what the worker answers, or with 'still waiting' once a
  // second has passed with no answer.
  async function answerWithin(
    answer: Promise<Response | 'pass-through'>,
  ): Promise<Response | 'pass-through' | 'still waiting'> {
    return Promise.race([
      answer,
      new Promise<'still waiting'>((resolve) =>
        setTimeout(() => resolve('still waiting'), 1000),
      ),
    ]);
  }

  test('shipped worker answers a tokenless success without waiting on a page that never answers', async function (assert) {
    let sw = await loadShippedWorker([new Response('photo', { status: 200 })], {
      silentPage: true,
    });

    let result = await answerWithin(
      sw.dispatchFetch(new Request('https://site.example/images/hero.jpg')),
    );

    assert.ok(result instanceof Response, 'the worker answered');
    assert.strictEqual((result as Response).status, 200);
    assert.strictEqual(await (result as Response).text(), 'photo');
    assert.deepEqual(
      sw.asked,
      ['https://site.example/images/hero.jpg'],
      'the page was asked for a token',
    );
    assert.strictEqual(
      sw.fetched[0].headers.get('Authorization'),
      null,
      'the request went out without one',
    );
  });

  test('shipped worker waits on the page for a tokenless 401', async function (assert) {
    let sw = await loadShippedWorker([new Response(null, { status: 401 })], {
      silentPage: true,
    });

    let result = await answerWithin(
      sw.dispatchFetch(new Request('https://site.example/images/hero.jpg')),
    );

    assert.strictEqual(
      result,
      'still waiting',
      'a refusal waits for the page, which may have a token',
    );
  });

  test('shipped worker answers with the tokenless 401 when the page has no token', async function (assert) {
    let sw = await loadShippedWorker([new Response(null, { status: 401 })], {
      answerTokenRequest: () => ({}),
    });

    let result = await answerWithin(
      sw.dispatchFetch(
        new Request('http://localhost:4201/user/realm/images/a.png'),
      ),
    );

    assert.strictEqual((result as Response).status, 401);
    assert.strictEqual(sw.fetched.length, 1, 'the request went out once');
  });

  test('shipped worker waits on the page for an opaque answer, whose status it cannot read', async function (assert) {
    // A Response built in a page can't be opaque, so the network answers
    // with the fields an opaque response has.
    let opaque = { ok: false, status: 0, type: 'opaque' } as Response;
    let sw = await loadShippedWorker([opaque], { silentPage: true });

    let result = await answerWithin(
      sw.dispatchFetch(new Request('https://cdn.example/photo.jpg')),
    );

    assert.strictEqual(result, 'still waiting');
  });

  test('shipped worker stops a tokenless capture loop once the page gives a token', async function (assert) {
    let sw = await loadShippedWorker(
      [
        new Response(null, { status: 503, headers: { 'Retry-After': '0' } }),
        new Response('authorized capture', { status: 200 }),
        new Response('tokenless capture', { status: 200 }),
      ],
      {
        answerTokenRequest: () => ({
          realmURL: 'http://localhost:4201/other/realm/',
          token: 'session-token',
        }),
      },
    );
    // A token for another realm on the same origin makes it a known realm
    // origin, so a tokenless capture request there absorbs 503s.
    sw.dispatchMessage({
      type: 'set-realm-token',
      realmURL: 'http://localhost:4201/user/realm/',
      token: 'seed',
    });

    let result = await answerWithin(
      sw.dispatchFetch(
        new Request('http://localhost:4201/other/realm/_capture/Card/1.png'),
      ),
    );
    assert.strictEqual(await (result as Response).text(), 'authorized capture');

    // The tokenless loop's next attempt is due a second after its 503.
    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.deepEqual(
      sw.fetched.map((request) => request.headers.get('Authorization')),
      [null, 'Bearer session-token'],
      'the tokenless loop made no attempt after the token arrived',
    );
  });

  test('shipped worker sends a request again with a token the page gives before the network answers', async function (assert) {
    let sw = await loadShippedWorker(
      [new Promise<Response>(() => {}), new Response(null, { status: 200 })],
      {
        answerTokenRequest: () => ({
          realmURL: 'http://localhost:4201/user/realm/',
          token: 'session-token',
        }),
      },
    );

    let result = await answerWithin(
      sw.dispatchFetch(
        new Request('http://localhost:4201/user/realm/images/a.png'),
      ),
    );

    assert.strictEqual((result as Response).status, 200);
    assert.deepEqual(
      sw.fetched.map((request) => request.headers.get('Authorization')),
      [null, 'Bearer session-token'],
    );
  });

  test('shipped worker leaves pages, scripts and stylesheets it holds no token for to the browser', async function (assert) {
    let sw = await loadShippedWorker([], { silentPage: true });

    for (let { mode, destination } of [
      { mode: 'navigate', destination: 'document' },
      { mode: 'no-cors', destination: 'script' },
      { mode: 'no-cors', destination: 'style' },
    ]) {
      // A Request built in a page can't carry a navigation mode or a
      // destination, so the worker gets the fields it reads.
      let request = {
        method: 'GET',
        url: `https://site.example/${destination}`,
        headers: new Headers(),
        mode,
        destination,
      } as unknown as Request;
      assert.strictEqual(
        await sw.dispatchFetch(request),
        'pass-through',
        `a ${destination} request is not intercepted`,
      );
    }
    assert.deepEqual(sw.asked, [], 'the page was never asked');
    assert.strictEqual(sw.fetched.length, 0);
  });

  test('shipped worker still asks the page for a stylesheet from a realm origin', async function (assert) {
    let sw = await loadShippedWorker([new Response(null, { status: 401 })], {
      silentPage: true,
    });
    sw.dispatchMessage({
      type: 'set-realm-token',
      realmURL: 'http://localhost:4201/user/realm/',
      token: 'seed',
    });

    let request = {
      method: 'GET',
      url: 'http://localhost:4201/other/realm/theme.css',
      headers: new Headers(),
      mode: 'no-cors',
      destination: 'style',
    } as unknown as Request;
    let result = await answerWithin(sw.dispatchFetch(request));

    assert.strictEqual(result, 'still waiting', 'the request is intercepted');
    assert.deepEqual(sw.asked, ['http://localhost:4201/other/realm/theme.css']);
  });
});
