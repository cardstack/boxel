import {
  CardError,
  isCardError,
  isScopedCSSRequest,
  type FetcherMiddlewareHandler,
} from '@cardstack/runtime-common';
import { Deferred } from '@cardstack/runtime-common/deferred';

export const AUTH_ERROR_EVENT_NAME = 'boxel-auth-error';
const AUTH_STATUSES = new Set([401, 403]);
// Marks the event for a refused data request (see `authErrorEventMiddleware`).
const REFUSED_DATA = Symbol('refused-data');

export interface AuthErrorGuard {
  register(): void;
  // Whether a data request the realm refuses fails what this guard watches.
  // A render as a visitor who isn't signed in sets it to false: what such a
  // visitor is refused is something they can't see, as in the app. A refused
  // module still fails it.
  failOnRefusedData(fail: boolean): void;
  unregister(): void;
  race<T>(promiseFactory: () => Promise<T>): Promise<T>;
  isAuthError(err: unknown): err is Error & { status?: number };
  // The expired session reported since the guard was registered, if one was.
  // It stays after a `race` has thrown it: whatever else goes wrong in a
  // render that lost its session may only follow from that.
  readonly sessionExpiredError: CardError | undefined;
}

export function createAuthErrorGuard(
  target: EventTarget | undefined = typeof window !== 'undefined'
    ? window
    : undefined,
): AuthErrorGuard {
  const FLAG = Symbol(AUTH_ERROR_EVENT_NAME);
  let inFlight = new Set<Deferred<never>>();
  let listening = false;
  let latchedAuthError: CardError | undefined;
  let dataRefusalsFail = true;
  let sessionExpiredError: CardError | undefined;
  let latch = (event: Event): CardError => {
    let detail =
      'detail' in event ? (event as CustomEvent).detail : (event as any).detail;
    let error = coerceAuthError(detail);
    (error as any)[FLAG] = true;
    latchedAuthError = error;
    if (error.sessionExpired) {
      sessionExpiredError ??= error;
    }
    return error;
  };

  let handler = (event: Event) => {
    if (!dataRefusalsFail && (event as any)[REFUSED_DATA]) {
      return;
    }
    if (inFlight.size === 0) {
      latch(event);
      return;
    }
    let error = latch(event);
    for (let deferred of inFlight) {
      deferred.reject(error);
    }
    inFlight.clear();
  };

  function register() {
    if (listening || !target?.addEventListener) {
      return;
    }
    target.addEventListener(AUTH_ERROR_EVENT_NAME, handler);
    listening = true;
  }

  function unregister() {
    sessionExpiredError = undefined;
    if (!listening || !target?.removeEventListener) {
      inFlight.clear();
      listening = false;
      latchedAuthError = undefined;
      return;
    }
    target.removeEventListener(AUTH_ERROR_EVENT_NAME, handler);
    inFlight.clear();
    listening = false;
    latchedAuthError = undefined;
  }

  async function race<T>(promiseFactory: () => Promise<T>): Promise<T> {
    if (latchedAuthError) {
      let error = latchedAuthError;
      // Consume the latch on first observation so a past auth failure does not
      // poison independent future prerender runs that reuse this guard.
      latchedAuthError = undefined;
      throw error;
    }
    let deferred = new Deferred<never>();
    inFlight.add(deferred);
    try {
      let result = await Promise.race([promiseFactory(), deferred.promise]);
      if (result instanceof Response && isAuthStatus(result.status)) {
        let error: CardError;
        try {
          error = await CardError.fromFetchResponse(result.url, result.clone());
        } catch {
          error = new CardError(
            result.statusText || 'Authorization error while logging into realm',
            { status: result.status },
          );
        }
        (error as any)[FLAG] = true;
        latchedAuthError = error;
        throw error;
      }
      return result;
    } finally {
      inFlight.delete(deferred);
    }
  }

  function isAuthError(err: unknown): err is Error & { status?: number } {
    if (!err || typeof err !== 'object') {
      return false;
    }
    if ((err as any)[FLAG]) {
      return true;
    }
    let status = (err as any).status;
    return typeof status === 'number' && isAuthStatus(status);
  }

  return {
    register,
    failOnRefusedData(fail: boolean) {
      dataRefusalsFail = fail;
    },
    unregister,
    race,
    isAuthError,
    get sessionExpiredError() {
      return sessionExpiredError;
    },
  };
}

// A refused stylesheet is not an auth failure of whatever is rendering: a
// stylesheet that won't load leaves its entry unstyled and nothing else (see
// the search resource's `loadStylesheets`). A row carries stylesheets served
// from the realm that answered with it, which can still refuse the request (a
// session it has not signed in to, say), and failing the render on one would
// drop the whole render for the sake of its styling.
export function authErrorEventMiddleware(
  target: EventTarget | undefined = typeof window !== 'undefined'
    ? window
    : undefined,
): FetcherMiddlewareHandler {
  return async (req, next) => {
    let response = await next(req);
    if (
      isAuthStatus(response.status) &&
      !isScopedCSSRequest(new URL(req.url).pathname)
    ) {
      dispatchAuthError(
        await CardError.fromFetchResponse(req.url, response.clone()),
        target,
        { refusedData: isDataRequest(req) },
      );
    }
    return response;
  };
}

// A request that names what it wants back is one for data: a card, a search,
// a realm's type summary. The loader imports a module with no `Accept`, so a
// request that names nothing is taken as code, and one for data that names
// nothing fails what the guard watches, as every refusal did before.
function isDataRequest(req: Request): boolean {
  let accept = req.headers.get('Accept');
  return Boolean(accept) && accept !== '*/*';
}

// Reports a request to the render only when the session behind it had expired
// or been revoked (`sessionExpired`). It is for a request a render can do
// without, whose other refusals say something about the realms it names and
// leave the render to carry on. A session that is over says nothing about them,
// and a render that carried on would record the missing answer as the card's
// own.
//
// `heldSessionExpired` answers for a caller that leaves an expired session off
// the request. The server then answers for someone who isn't signed in: it may
// refuse, without saying that a session expired, or send only the rows such a
// caller may read. So whatever it answers, the answer isn't the session's. It
// is asked again once the answer is in, because reauthentication may have
// replaced the session and sent the request again.
export function expiredSessionEventMiddleware(
  heldSessionExpired: () => boolean,
): FetcherMiddlewareHandler {
  return async (req, next) => {
    let expiredBeforeSend = heldSessionExpired();
    let response = await next(req);
    if (expiredBeforeSend && heldSessionExpired()) {
      let error = new CardError(
        `unable to fetch ${req.url}: the session for this request has expired`,
        { id: req.url, title: 'Unauthorized', status: 401 },
      );
      error.sessionExpired = true;
      dispatchAuthError(error);
    } else if (response.status === 401) {
      let error = await CardError.fromFetchResponse(req.url, response.clone());
      if (isCardError(error) && error.sessionExpired) {
        dispatchAuthError(error);
      }
    }
    return response;
  };
}

export function dispatchAuthError(
  detail: unknown,
  target: EventTarget | undefined = typeof window !== 'undefined'
    ? window
    : undefined,
  { refusedData = false }: { refusedData?: boolean } = {},
) {
  if (!target?.dispatchEvent) {
    return;
  }
  let event = new CustomEvent(AUTH_ERROR_EVENT_NAME, { detail });
  if (refusedData) {
    (event as any)[REFUSED_DATA] = true;
  }
  target.dispatchEvent(event);
}

function isAuthStatus(status?: number): boolean {
  return typeof status === 'number' && AUTH_STATUSES.has(status);
}

function coerceAuthError(detail: unknown): CardError {
  if (detail instanceof Error) {
    if (isCardError(detail)) {
      return detail;
    }
    let error = new CardError(detail.message, {
      status: (detail as any).status ?? 401,
    });
    error.stack = detail.stack;
    return error;
  }
  let status =
    detail && typeof detail === 'object' && 'status' in detail
      ? Number((detail as any).status)
      : 401;
  let message =
    typeof detail === 'string'
      ? detail
      : detail && typeof detail === 'object' && 'message' in detail
        ? String((detail as any).message)
        : 'Authorization error while logging into realm';
  let error = new CardError(message, { status });
  if (
    detail &&
    typeof detail === 'object' &&
    Array.isArray((detail as any).deps)
  ) {
    error.deps = (detail as any).deps;
  }
  return error;
}
