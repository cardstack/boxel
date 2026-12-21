import { Agent } from 'undici';

// The request headers that tell a realm's history how a write was made. The
// realm reads them in `writeContextFromHeaders`
// (packages/runtime-common/realm-history.ts), which pulls in more of
// runtime-common than the CLI type-checks, so the names are repeated here.
export const WRITE_CHANNEL_HEADER = 'X-Boxel-Write-Channel';
export const PUSH_ID_HEADER = 'X-Boxel-Push-Id';
export const PUSH_FINAL_HEADER = 'X-Boxel-Push-Final';

// fetch gives up on a response whose headers haven't arrived within five
// minutes. A realm answers a write only once it has written every file in it,
// so a large /_atomic request can take longer than that.
const HEADERS_TIMEOUT_MS = 15 * 60_000;

let dispatcher: Agent | undefined;

/**
 * fetch for a realm request, waiting up to 15 minutes for the response. A
 * write names boxel-cli as its channel, so the realm's history records how it
 * was made.
 */
export function realmFetch(
  input: string | URL | Request,
  init: RequestInit,
): Promise<Response> {
  dispatcher ??= new Agent({ headersTimeout: HEADERS_TIMEOUT_MS });
  const withDispatcher: RequestInit & { dispatcher: Agent } = {
    ...init,
    dispatcher,
  };
  if (isWrite(input, init)) {
    const headers = new Headers(
      init.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    if (!headers.has(WRITE_CHANNEL_HEADER)) {
      headers.set(WRITE_CHANNEL_HEADER, 'boxel-cli');
    }
    withDispatcher.headers = headers;
  }
  return fetch(input, withDispatcher);
}

// Any method but the reads, where a POST carrying a QUERY method override is
// a read.
function isWrite(input: string | URL | Request, init: RequestInit): boolean {
  const method = (
    init.method ?? (input instanceof Request ? input.method : 'GET')
  ).toUpperCase();
  if (['GET', 'HEAD', 'OPTIONS', 'QUERY'].includes(method)) {
    return false;
  }
  const headers = new Headers(
    init.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  return headers.get('X-HTTP-Method-Override')?.toUpperCase() !== 'QUERY';
}
