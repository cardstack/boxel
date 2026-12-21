// Manages registration and token synchronization with the auth service worker.
//
// The auth service worker intercepts resource requests (images, CSS backgrounds)
// to realm servers and injects Authorization headers, solving the problem that
// <img> elements and CSS background-image: url(...) cannot send custom headers.

import { isTesting } from '@embroider/macros';

import window from 'ember-window-mock';

import { SessionLocalStorageKey } from './local-storage-keys';
import {
  areSharedSessionsHeld,
  realmSessionsAreInMemory,
  sessionsForWorkerRequests,
} from './realm-sessions';

// Structural so tests can stub without the full service surface.
export interface AuthServiceWorkerDeps {
  realmService: {
    realmOf(input: URL): string | undefined;
    reauthenticate(realmURL: string): Promise<string | undefined>;
  };
  matrixService: {
    readonly isLoggedIn: boolean;
  };
}

export function isServiceWorkerSupported(): boolean {
  return (
    !isTesting() &&
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator
  );
}

export async function registerAuthServiceWorker(
  deps: AuthServiceWorkerDeps,
): Promise<void> {
  if (!isServiceWorkerSupported()) {
    return;
  }

  // Listen for controller changes BEFORE registration so we don't miss the
  // event if the SW activates and calls clients.claim() quickly.
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    let tokens = readTokensFromStorage();
    if (tokens) {
      syncAllTokensToServiceWorker(tokens);
    }
  });

  navigator.serviceWorker.addEventListener(
    'message',
    createTokenRequestHandler(deps),
  );

  try {
    await navigator.serviceWorker.register('/auth-service-worker.js', {
      scope: '/',
    });

    // If a controller already exists (SW was previously registered), sync
    // tokens immediately since controllerchange won't fire.
    if (navigator.serviceWorker.controller) {
      let tokens = readTokensFromStorage();
      if (tokens) {
        syncAllTokensToServiceWorker(tokens);
      }
    }
  } catch (e) {
    console.warn('Failed to register auth service worker:', e);
  }
}

export function createTokenRequestHandler(deps: AuthServiceWorkerDeps) {
  return async (event: MessageEvent) => {
    if (!event.data || event.data.type !== 'request-realm-token') {
      return;
    }
    let port = event.ports?.[0];
    if (!port) {
      return;
    }
    // A tab another tab switched away from answers for no account: the
    // sessions it could read are the new account's (ADR 060 §1.3).
    if (areSharedSessionsHeld()) {
      port.postMessage({});
      return;
    }
    let requestURL: string | undefined = event.data.requestURL;

    let { realmURL, token, forThisRequestOnly } =
      resolveTokenForRequestURL(requestURL);
    if (realmURL && token) {
      port.postMessage(
        forThisRequestOnly
          ? { realmURL, token, forThisRequestOnly }
          : { realmURL, token },
      );
      return;
    }

    let owningRealm: string | undefined;
    if (requestURL) {
      try {
        owningRealm = deps.realmService.realmOf(new URL(requestURL));
      } catch {
        owningRealm = undefined;
      }
    }
    if (!owningRealm || !deps.matrixService.isLoggedIn) {
      port.postMessage({});
      return;
    }

    // Tell the SW to use its refresh budget; reauthenticate is single-flighted
    // per realm and syncs the new token to the SW as a side effect.
    try {
      port.postMessage({ type: 'pending' });
    } catch {
      return;
    }
    try {
      let refreshed = await deps.realmService.reauthenticate(owningRealm);
      port.postMessage(
        refreshed ? { realmURL: owningRealm, token: refreshed } : {},
      );
    } catch {
      try {
        port.postMessage({});
      } catch {
        // port closed (page navigated)
      }
    }
  };
}

// Once another tab switched this browser to another account, the worker
// attaches no session to this tab's requests: its map holds the new
// account's. It lets them through untouched, without asking this tab.
export function stopWorkerAuthorizingThisTab(): void {
  if (!isServiceWorkerSupported()) {
    return;
  }
  navigator.serviceWorker.controller?.postMessage({ type: 'hold-client' });
}

export function syncTokenToServiceWorker(
  realmURL: string,
  token: string | undefined,
): void {
  // A tab holding its sessions in memory never syncs one to the worker, but
  // still tells it to forget a session it drops.
  if (
    !isServiceWorkerSupported() ||
    areSharedSessionsHeld() ||
    (token !== undefined && realmSessionsAreInMemory())
  ) {
    return;
  }

  let controller = navigator.serviceWorker.controller;
  if (!controller) {
    // SW not yet active — tokens will be synced via controllerchange or
    // the post-registration sync in registerAuthServiceWorker.
    return;
  }

  if (token) {
    controller.postMessage({
      type: 'set-realm-token',
      realmURL,
      token,
    });
  } else {
    controller.postMessage({
      type: 'remove-realm-token',
      realmURL,
    });
  }
}

export function syncAllTokensToServiceWorker(
  tokens: Record<string, string>,
): void {
  if (
    !isServiceWorkerSupported() ||
    areSharedSessionsHeld() ||
    realmSessionsAreInMemory()
  ) {
    return;
  }

  let controller = navigator.serviceWorker.controller;
  if (!controller) {
    return;
  }

  controller.postMessage({
    type: 'sync-tokens',
    tokens,
  });
}

export function clearServiceWorkerTokens(): void {
  if (!isServiceWorkerSupported() || areSharedSessionsHeld()) {
    return;
  }

  let controller = navigator.serviceWorker.controller;
  if (!controller) {
    return;
  }

  controller.postMessage({ type: 'clear-tokens' });
}

// A tab holding its sessions in memory syncs none of them to the service
// worker, which keeps them past the tab's visit.
function readTokensFromStorage(): Record<string, string> | undefined {
  if (realmSessionsAreInMemory()) {
    return undefined;
  }
  try {
    let sessionsString = window.localStorage.getItem(SessionLocalStorageKey);
    if (sessionsString) {
      return JSON.parse(sessionsString);
    }
  } catch {
    // ignore parse errors
  }
  return undefined;
}

// The sessions the tab answers the worker's ask with. A tab holding its
// sessions in memory answers only for the request asked about, never with a
// run's token: the worker uses the session for that request and doesn't keep
// it (`forThisRequestOnly`).
function tokensToAnswerWith(): {
  tokens?: Record<string, string>;
  forThisRequestOnly?: true;
} {
  if (realmSessionsAreInMemory()) {
    let tokens = sessionsForWorkerRequests();
    return tokens ? { tokens, forThisRequestOnly: true } : {};
  }
  return { tokens: readTokensFromStorage() };
}

// Find the longest realm-URL prefix among the tab's sessions that matches
// the given request URL. Returns `undefined` for both fields when nothing
// matches — the SW will then preserve its existing pass-through behavior for
// that request.
function resolveTokenForRequestURL(requestURL: string | undefined): {
  realmURL?: string;
  token?: string;
  forThisRequestOnly?: true;
} {
  if (!requestURL) {
    return {};
  }
  let { tokens, forThisRequestOnly } = tokensToAnswerWith();
  if (!tokens) {
    return {};
  }
  let bestRealmURL: string | undefined;
  for (let realmURL of Object.keys(tokens)) {
    if (
      requestURL.startsWith(realmURL) &&
      (!bestRealmURL || realmURL.length > bestRealmURL.length)
    ) {
      bestRealmURL = realmURL;
    }
  }
  if (!bestRealmURL) {
    return {};
  }
  return {
    realmURL: bestRealmURL,
    token: tokens[bestRealmURL],
    ...(forThisRequestOnly ? { forThisRequestOnly } : {}),
  };
}
