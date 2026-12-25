import http from 'http';
import https from 'https';
import { guardOf, tagGuard } from '../lib/route-guards.ts';
import type {
  DBAdapter,
  ResponseWithNodeStream,
} from '@cardstack/runtime-common';
import {
  logger as getLogger,
  webStreamToText,
  sanitizeLoggingCorrelationId,
  X_BOXEL_LOGGING_CORRELATION_ID_HEADER,
} from '@cardstack/runtime-common';
import type Koa from 'koa';
import { inferContentType } from '@cardstack/runtime-common/infer-content-type';
import { isWriteLockTimeout } from '@cardstack/runtime-common/card-operations';
import {
  withConnectionOrdering,
  withConnectionTenant,
} from '@cardstack/postgres';
import { nodeStreamToText } from '../stream.ts';
import { guardDeclaredLength } from '../lib/declared-length-guard.ts';
import { retrieveUserSessionClaim } from '../utils/jwt.ts';
import {
  admitOAuthCaller,
  presentedCredential,
  refuseOAuthToken,
  refusePresentation,
  resourceLabel,
  tabTokenResource,
  type BoxelApi,
} from '../lib/oauth-provider/boxel-api.ts';
import {
  resolveOAuthAccessToken,
  resolveOAuthGrant,
  type OAuthCaller,
} from '../lib/oauth-provider/lookup.ts';
import { verifyOAuthTabToken } from '../lib/oauth-tab-token.ts';
import { verifyRunToken } from '../lib/run-token.ts';
import { runTokenOf } from '@cardstack/runtime-common/run-token';
import { oauthTabTokenOf } from '@cardstack/runtime-common/oauth-tab-token';
import type {
  Requester,
  ServiceRequester,
} from '@cardstack/runtime-common/realm-procedures/requester';
import {
  anonymousRequester,
  requesterFromOAuthCaller,
  requesterFromRunToken,
  requesterFromSessionClaim,
  unidentifiedRequester,
} from '../realm-procedures/requester.ts';
import { getPublicInstanceId, INSTANCE_ID_HEADER } from '../lib/instance-id.ts';
import {
  verifyOperatorToken,
  type OperatorScope,
} from '../utils/operator-token.ts';
import { knownRealmURL, type RealmRoutingDeps } from '../lib/realm-routing.ts';
import {
  GRAFANA_ID_HEADER,
  GRAFANA_PROXY_HEADER,
  GrafanaIdentityError,
  type GrafanaIdentityVerifier,
} from '../lib/grafana-identity.ts';
import {
  isKeyRoutePath,
  keepsMethodAndPathOnly,
  withOAuthProviderSecretsLabeled,
  withCredentialHeadersMasked,
} from '../lib/request-telemetry.ts';
import {
  AuthenticationError,
  AuthenticationErrorMessages,
  SupportedMimeType,
} from '@cardstack/runtime-common/router';
import {
  DURING_PRERENDER_HEADER,
  PRERENDER_JOB_ID_HEADER,
  sanitizePrerenderJobId,
} from '../prerender/prerender-constants.ts';
import {
  admitSearch,
  admitSearchUnconditionally,
  beginSearchRequest,
  getSearchAdmissionLimit,
  getSearchInFlight,
  getSearchShedCount,
  type SearchRequest,
} from '../search-inflight.ts';

// Matches a realm's search endpoint (`<realm>/_search`) so the request
// middleware can put its searches through the admission gate and report how
// many are in flight to the health sampler. The router matches the route
// case-insensitively and with an optional trailing slash, so the pattern
// accepts every spelling the router does; otherwise a request written one of
// those ways would run a search without holding a slot. The realm server's
// own search, `/_federated-search`, is a procedure, and takes its slot in
// its Limits step instead (`searchShedding`, `realm-procedures/limits.ts`),
// once Clear admits it.
const SEARCH_PATH_PATTERN = /(^|\/)_search\/?$/i;

// Only the methods the search endpoints answer with a search are gated. A
// CORS preflight or a HEAD to the same path does no search work and must
// neither count against the ceiling nor be shed by it — a shed preflight would
// fail the QUERY behind it. The method-override middleware runs later, so a
// QUERY tunnelled as POST is still a POST here.
const SEARCH_METHODS = new Set(['POST', 'QUERY']);

// What a shed search tells the client to do. One second is the granularity
// `Retry-After` allows and is long enough for the burst that filled the gate
// to drain a slot or two.
export const SEARCH_SHED_RETRY_AFTER_SECONDS = 1;

const REQUEST_BODY_STATE = 'requestBody';

// HTTP/2 forbids connection-specific (hop-by-hop) headers (RFC 9113
// §8.2.2). Sending any of them on an h2 response makes Node's http2
// compat layer either strip them silently or — worse — drop the stream
// mid-flight. We also strip them from the upstream-asset response in
// `proxyAsset` for the same reason: even when the host-dist upstream
// is plain HTTP/1.1, we re-emit its response through the realm-server's
// (potentially h2) response and the forbidden list applies there too.
const H2_FORBIDDEN_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'proxy-connection',
  'http2-settings',
]);

interface ProxyOptions {
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
}

export function proxyAsset(
  from: string,
  assetsURL: URL,
  opts?: ProxyOptions,
): Koa.Middleware<Koa.DefaultState, Koa.DefaultContext> {
  let filename = from.split('/').pop()!;
  let upstreamPath = `${assetsURL.pathname.replace(/\/$/, '')}/${filename}`;
  let client = assetsURL.protocol === 'https:' ? https : http;
  // Direct upstream proxy. Replaces the previous koa-proxies + http-proxy
  // stack which forwarded `req.headers` verbatim into Node's
  // `http.ClientRequest`; under HTTP/2 that included pseudo-headers
  // (`:method`, `:path`, …) and tripped `ERR_INVALID_HTTP_TOKEN`. By
  // building the upstream request ourselves we choose exactly which
  // headers to forward, so the h2 / h1 callers share one code path.
  //
  // GET-only — `upstreamReq.end()` fires without a body. Add request-
  // body piping if you need to reuse this for POST/PUT/PATCH; the only
  // current caller is the host-dist asset hand-off (`/auth-service-worker.js`).
  return async (ctxt, next) => {
    if (ctxt.path !== from) {
      return next();
    }

    let forwardedHeaders: Record<string, string> = {};
    for (let [name, value] of Object.entries(ctxt.req.headers)) {
      if (name.startsWith(':')) continue;
      // Node's http.ClientRequest rejects connection-specific hop-by-hop
      // headers when targeting an HTTP/1.1 upstream.
      if (name === 'host') continue;
      if (typeof value === 'string') {
        forwardedHeaders[name] = value;
      } else if (Array.isArray(value)) {
        forwardedHeaders[name] = value.join(', ');
      }
    }
    for (let [key, value] of Object.entries(opts?.requestHeaders ?? {})) {
      forwardedHeaders[key] = value;
    }

    let upstreamRes = await new Promise<http.IncomingMessage>(
      (resolve, reject) => {
        let upstreamReq = client.request(
          {
            method: ctxt.method,
            hostname: assetsURL.hostname,
            // `assetsURL.port` is the empty string for default-port URLs;
            // fall through to the protocol default.
            port: assetsURL.port || (client === https ? 443 : 80),
            path: upstreamPath,
            headers: forwardedHeaders,
          },
          resolve,
        );
        upstreamReq.on('error', reject);
        upstreamReq.end();
      },
    );

    ctxt.status = upstreamRes.statusCode ?? 502;
    for (let [name, value] of Object.entries(upstreamRes.headers)) {
      if (value == null) continue;
      // Strip hop-by-hop headers (Node manages them per-connection) plus
      // anything else the h2 response layer will reject. `host` is
      // irrelevant on the response side.
      if (H2_FORBIDDEN_RESPONSE_HEADERS.has(name.toLowerCase())) {
        continue;
      }
      ctxt.set(name, Array.isArray(value) ? value.map(String) : String(value));
    }
    for (let [key, value] of Object.entries(opts?.responseHeaders ?? {})) {
      ctxt.set(key, value);
    }
    ctxt.body = upstreamRes;
  };
}

// Add middleware to handle method override for QUERY
export function methodOverrideSupport(ctxt: Koa.Context, next: Koa.Next) {
  const methodOverride = ctxt.request.headers['x-http-method-override'];
  if (ctxt.method === 'POST' && methodOverride === 'QUERY') {
    // Change the request method to the overridden method
    // This is just for internal routing, the actual HTTP method remains POST
    Object.defineProperty(ctxt.request, 'method', {
      value: methodOverride,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return next();
}

export function livenessCheck(ctxt: Koa.Context, _next: Koa.Next) {
  ctxt.status = 200;
  ctxt.set('server', '@cardstack/host');
}

let parsedHealthCheckUserAgents:
  | { raw: string; prefixes: string[] }
  | undefined;

// The user-agent prefixes the deployment names in HEALTH_CHECK_USER_AGENTS
// (comma-separated), so the code carries no provider's name (ADR 003 §1.6).
// The parse is kept until the setting changes, so tests and operators can
// change it without a restart.
export function healthCheckUserAgents(): string[] {
  let raw = process.env.HEALTH_CHECK_USER_AGENTS ?? '';
  if (parsedHealthCheckUserAgents?.raw !== raw) {
    parsedHealthCheckUserAgents = {
      raw,
      prefixes: raw
        .split(',')
        .map((prefix) => prefix.trim())
        .filter(Boolean),
    };
  }
  return parsedHealthCheckUserAgents.prefixes;
}

// Answers the load balancer's health check from memory, ahead of the host-app
// and realm-serving middleware.
export function healthCheck(ctxt: Koa.Context, next: Koa.Next) {
  let userAgent = ctxt.req.headers['user-agent'];
  if (
    userAgent &&
    healthCheckUserAgents().some((prefix) => userAgent.startsWith(prefix))
  ) {
    ctxt.body = 'OK';
    return;
  }
  return next();
}

// The request URL as the log lines print it, with the credentials that
// travel in a query string masked, because these lines ship to Loki: a
// `token` (capture-URL tokens on `_capture/` GETs and full session JWTs on
// `_download-realm` links) and a `loginToken` (the single-use Matrix login
// token `boxel browse` hands the app page), and an `access_token`, an OAuth
// access token a client put in the query string, which a resource refuses
// unread (ADR 021 §1.5). ALB access logs still record the raw request line.
// For a capture or login token, its single-URL scope or single use and short
// TTL are the mitigation there. An OAuth access token has neither: it works
// at its resource for its whole lifetime, up to 60 minutes, so one a client
// sends in a query string can be replayed from those logs until it expires.
// Only the client can avoid that, by never sending one there.
const MASKED_QUERY_PARAMS = ['token', 'loginToken', 'access_token'];

function loggableRequestURL(ctxt: Koa.Context): string {
  return withOAuthProviderSecretsLabeled(unlabeledRequestURL(ctxt));
}

function unlabeledRequestURL(ctxt: Koa.Context): string {
  let url = fullRequestURL(ctxt);
  // A key route takes nothing in its query string, so whatever a client put
  // there (a misplaced ticket or value) is left out.
  if (url.search && isKeyRoutePath(url.pathname)) {
    return `${url.origin}${url.pathname}`;
  }
  let present = MASKED_QUERY_PARAMS.filter((name) =>
    url.searchParams.has(name),
  );
  if (present.length === 0) {
    return url.href;
  }
  let masked = new URL(url.href);
  for (let name of present) {
    masked.searchParams.set(name, 'REDACTED');
  }
  return masked.href;
}

// The request's headers as the debug line prints them. The line goes to Loki,
// and Sentry's console integration keeps it as a breadcrumb on any event raised
// during the request, so it carries no more than that event may:
// - On the secure origin, the proxy routes, the system-key routes and the key
//   routes, where an event keeps only the method and path, the line lists the
//   header names alone.
// - Elsewhere, a credential header (the session token, cookies, a signature)
//   keeps its name with its value masked, and every other header is printed as
//   sent, so the line still shows what the caller sent for diagnosis.
function loggableRequestHeaders(
  ctxt: Koa.Context,
): Record<string, string | string[] | undefined> | string[] {
  let headers = ctxt.req.headers;
  if (keepsMethodAndPathOnly({ url: fullRequestURL(ctxt).href, headers })) {
    return Object.keys(headers);
  }
  return withCredentialHeadersMasked(headers);
}

export function httpLogging(ctxt: Koa.Context, next: Koa.Next) {
  let logger = getLogger('realm:requests');
  // Stamp `[job: J.R]` onto the request log lines when the upstream
  // caller (typically the worker indexing pipeline) supplied an
  // `x-boxel-job-id` header. Lets a single substring filter pull
  // realm-server lines for an indexing job alongside worker lines.
  let jobId = sanitizePrerenderJobId(ctxt.get(PRERENDER_JOB_ID_HEADER));
  let jobTag = jobId ? ` [job: ${jobId}]` : '';
  // Correlation id minted by the client; echoed onto both request log
  // lines (and into the response header) so a client-observed slow search
  // joins to the realm-server's view of the same request. The matching
  // `realm:search-timing` line (emitted by `searchRealms`) is keyed by the
  // same value.
  let loggingCorrelationId = sanitizeLoggingCorrelationId(
    ctxt.get(X_BOXEL_LOGGING_CORRELATION_ID_HEADER),
  );
  let corrTag = loggingCorrelationId ? ` corr=${loggingCorrelationId}` : '';
  if (loggingCorrelationId) {
    ctxt.set(X_BOXEL_LOGGING_CORRELATION_ID_HEADER, loggingCorrelationId);
  }
  let startedAt = Date.now();

  logger.info(
    `<-- ${ctxt.method} ${ctxt.req.headers.accept} ${loggableRequestURL(
      ctxt,
    )}${jobTag}${corrTag}`,
  );

  // `finish` fires once the response has ended. A connection that closes
  // first, for example a client that hangs up as soon as it has the declared
  // Content-Length while the server still waits to end the stream, gives only
  // `close`. That request still gets its closing line, marked `aborted`.
  // When the connection closes before the response's headers were sent, Koa's
  // status is only its provisional 404, not one the request produced, so the
  // line gives `000`, which no 4xx or 5xx count reads as an error.
  let logged = false;
  let logClosingLine = (aborted: boolean) => {
    if (logged) {
      return;
    }
    logged = true;
    let status = ctxt.res.headersSent ? String(ctxt.status) : '000';
    logger.info(
      `--> ${ctxt.method} ${ctxt.req.headers.accept} ${loggableRequestURL(
        ctxt,
      )}: ${status}${jobTag}${corrTag} dur=${Date.now() - startedAt}ms${
        aborted ? ' aborted' : ''
      }`,
    );
    logger.debug(JSON.stringify(loggableRequestHeaders(ctxt)));
  };
  ctxt.res.on('finish', () => logClosingLine(false));
  ctxt.res.on('close', () => logClosingLine(!ctxt.res.writableFinished));
  return next();
}

// Where `searchAdmission` leaves the release for the slot it granted, so a
// handler can hand the slot back before the response ends.
const SEARCH_ADMISSION_RELEASE = 'searchAdmissionRelease';

// Where `searchAdmission` leaves the way to take a slot again (see
// `reacquireSearchSlot`).
const SEARCH_REACQUIRE_SLOT = 'searchReacquireSlot';

// Take a slot again for a search that handed its slot back to join another
// request's computation and then has to compute after all: the live-search
// cache's joiner that was handed a body made for another reader. It waits for
// a slot as an arriving search does. Answers false when none freed in time,
// having answered the request as shed, and true for a request that already
// holds a slot or that the gate never saw.
export async function reacquireSearchSlot(ctxt: Koa.Context): Promise<boolean> {
  let reacquire = ctxt.state[SEARCH_REACQUIRE_SLOT];
  return typeof reacquire === 'function' ? await reacquire() : true;
}

// Hand back the admission slot a search request holds, if it holds one. A
// request that the live-search cache satisfies from another request's
// computation — a `join` or a `hit` — builds no result document of its own, so
// it calls this the moment the cache says so and stops counting toward the
// ceiling; only the request doing the computing keeps its slot until its
// response ends. That holds for an indexing-lane admission too: an in-render
// search served from another request's computation holds no document either,
// and the count is of computations, whichever lane admitted them. Only the slot
// is handed back: the request goes on counting toward the link-shape policy's
// reading until its response ends, since it is still waiting on the
// computation it joined. Idempotent, and a no-op for requests the gate never
// saw.
export function releaseSearchAdmission(ctxt: Koa.Context): void {
  let release = ctxt.state[SEARCH_ADMISSION_RELEASE];
  if (typeof release === 'function') {
    release();
  }
}

// Where `searchAdmission` leaves the request it is counting, so the handler
// that learns which realms the search names can attribute it to them.
const SEARCH_REQUEST = 'searchRequest';

// Count a search request toward the realms it names, from now until its
// response ends — the reading each realm's link-shape level follows. Called by
// whichever handler first knows the realms: the gate runs before the body is
// parsed, and a federated search names its realms in the body. Idempotent per
// realm, and a no-op for requests the gate did not count.
export function attributeSearchRequest(
  ctxt: Koa.Context,
  realms: Iterable<string>,
): void {
  let searchRequest = ctxt.state[SEARCH_REQUEST] as SearchRequest | undefined;
  searchRequest?.attribute(realms);
}

// Run the rest of a search request with the database connections it draws on
// shared out as the realms it names, so that while another realm is searching
// on this replica its queries wait for their share of the pool rather than
// behind everything the other realm has queued (see the connection scheduler
// in `@cardstack/postgres`). The tenant is the set of realms the request
// names — for most searches, one realm. A request naming several is a tenant
// of its own rather than a share of each realm's, so two searches whose sets
// overlap without matching count as different tenants: a realm searched under
// two sets at once holds up to a share under each while the pool is
// oversubscribed. Keying by the whole set rather than treating overlapping
// sets as one keeps realms apart that each federate with a common system
// realm. Called by whichever handler first knows the realms, beside
// `attributeSearchRequest`; requests the admission gate did not count run
// untagged.
export async function withSearchConnectionTenant<T>(
  ctxt: Koa.Context,
  realms: readonly string[],
  fn: () => Promise<T>,
): Promise<T> {
  if (!ctxt.state[SEARCH_REQUEST]) {
    return await fn();
  }
  return await withRealmsConnectionTenant(realms, fn);
}

// Run a search's database work as the tenant of the realms it names, as
// `withSearchConnectionTenant` describes, for a search the admission gate
// admitted outside a request: one run in process.
export async function withRealmsConnectionTenant<T>(
  realms: readonly string[],
  fn: () => Promise<T>,
): Promise<T> {
  if (realms.length === 0) {
    return await fn();
  }
  return await withConnectionTenant([...new Set(realms)].sort().join(' '), fn);
}

// Order the database work of every request that names a realm as that realm,
// so a quiet realm's request is not queued behind a busy realm's non-search
// work, which would otherwise share one arrival-order queue with it (see the
// connection scheduler in `@cardstack/postgres`). A published site's page
// load is the case that matters: its queries run before any handler knows
// which realm it is, so the realm is resolved here, from memory only, ahead
// of every handler. The tenant is the realm's URL, the same key a search of
// that realm alone is charged to, so the two are ordered as one. A search
// the request turns out to be still opens its own tenant scope inside this
// one and is held to its share as before.
export function orderConnectionsByRealm(
  deps: Pick<RealmRoutingDeps, 'reconciler'>,
) {
  return async function (ctxt: Koa.Context, next: Koa.Next) {
    let realmURL: string | undefined;
    try {
      realmURL = knownRealmURL(fullRequestURL(ctxt), deps);
    } catch {
      // A request whose URL cannot be built is left to the handlers to
      // reject; its work runs untagged.
    }
    if (!realmURL) {
      return next();
    }
    await withConnectionOrdering(realmURL, () => next());
  };
}

// Puts a realm's search through the admission gate (`search-inflight.ts`),
// as `admitSearchRequest` does. Mounted after CORS so that a shed response
// carries the headers a cross-origin client needs to read its status and
// Retry-After; before the body is parsed so that a shed costs nothing.
export async function searchAdmission(ctxt: Koa.Context, next: Koa.Next) {
  if (!SEARCH_PATH_PATTERN.test(ctxt.path) || !isGatedSearchMethod(ctxt)) {
    return next();
  }
  let admission = await admitSearchRequest(ctxt);
  if (admission.admitted) {
    return next();
  }
  if ('shedAfterMs' in admission) {
    logShedSearch(ctxt, admission.shedAfterMs);
    await setContextResponse(ctxt, searchShedResponse(searchShedMessage()));
  }
}

// Whether a request to a search endpoint runs a search, and so goes through
// the admission gate.
export function isGatedSearchMethod(ctxt: Koa.Context): boolean {
  return SEARCH_METHODS.has(ctxt.method);
}

// What `admitSearchRequest` answers: the request holds a slot and is counted;
// the gate shed it after waiting `shedAfterMs`; or the client went away while
// it waited, and nothing is left to answer.
export type SearchRequestAdmission =
  | { admitted: true }
  | { admitted: false; shedAfterMs: number }
  | { admitted: false; gone: true };

// Takes a slot of the admission gate for a search request. A search that
// computes its own result holds its slot for the request's full lifecycle
// (parse → SQL → serialize → send), which is the window in which it holds heap
// and in which a saturated event loop would leave it unserviced; one that the
// live-search cache serves from another's computation hands the slot back
// early via `releaseSearchAdmission`. Every admitted request, whichever it
// is, is also counted as a request in flight until its response ends, which is
// the reading the link-shape policy decides on. Both end when the response
// does, so whoever calls this hands nothing back. Called by the middleware
// for a realm's search, and by the federated search's Limits step.
export async function admitSearchRequest(
  ctxt: Koa.Context,
): Promise<SearchRequestAdmission> {
  // Indexing traffic is admitted regardless of the ceiling — see the gate
  // for why. Both headers are only stamped by the worker-driven prerender
  // path; a caller that forges one bypasses the wait, the same trust the
  // cache-only definition lookup already places in them.
  let isIndexing =
    sanitizePrerenderJobId(ctxt.get(PRERENDER_JOB_ID_HEADER)) !== null ||
    ctxt.get(DURING_PRERENDER_HEADER).length > 0;
  // A search procedure asks after Clear, which awaits the database: a client
  // that went away meanwhile has already closed its response, and the
  // `close` listener below would never fire to hand back what it took.
  if (responseGone(ctxt)) {
    return { admitted: false, gone: true };
  }
  let arrivedAt = Date.now();
  let closed = false;
  let release: (() => void) | undefined;
  let searchRequest: SearchRequest | undefined;
  let releaseSlot = () => {
    release?.();
    release = undefined;
  };
  // The slot and the request end separately: a request the live-search cache
  // serves from another's computation hands its slot back early, but it is
  // still a request in flight — waiting on that computation — until its
  // response ends, and that is the count the link-shape policy reads.
  let end = () => {
    releaseSlot();
    searchRequest?.end();
    searchRequest = undefined;
  };
  ctxt.state[SEARCH_ADMISSION_RELEASE] = releaseSlot;
  ctxt.state[SEARCH_REACQUIRE_SLOT] = async () => {
    if (release) {
      return true;
    }
    let waitedFrom = Date.now();
    let admitted = isIndexing
      ? admitSearchUnconditionally()
      : await admitSearch();
    if (!admitted) {
      logShedSearch(ctxt, Date.now() - waitedFrom);
      await setContextResponse(ctxt, searchShedResponse(searchShedMessage()));
      return false;
    }
    if (closed) {
      admitted();
    } else {
      release = admitted;
    }
    return true;
  };
  // `finish` fires on a fully-sent response; `close` covers a connection
  // torn down before that, so neither count can leak on an abort.
  ctxt.res.on('finish', end);
  ctxt.res.on('close', () => {
    closed = true;
    end();
  });

  if (isIndexing) {
    release = admitSearchUnconditionally();
  } else {
    let admitted = await admitSearch();
    if (!admitted) {
      return { admitted: false, shedAfterMs: Date.now() - arrivedAt };
    }
    if (closed) {
      // The client went away while this request waited for a slot. The
      // `close` listener ran before there was anything to release, so hand
      // the slot back here rather than spend it on a response no one reads.
      admitted();
      return { admitted: false, gone: true };
    }
    release = admitted;
  }
  // Only a request whose connection is still open starts counting. The
  // `close` listener is what ends the count, so a request that began after
  // its close had already fired would never be ended — and a leaked request,
  // unlike a leaked slot, holds the replica's load reading up until restart.
  if (!closed) {
    searchRequest = beginSearchRequest();
    ctxt.state[SEARCH_REQUEST] = searchRequest;
  }
  return { admitted: true };
}

// Whether the request's response is closed already, its connection gone or
// its answer sent, over HTTP/1.1 or HTTP/2.
function responseGone(ctxt: Koa.Context): boolean {
  let res = ctxt.res as typeof ctxt.res & {
    closed?: boolean;
    stream?: { destroyed?: boolean };
  };
  return Boolean(
    res.destroyed ||
    res.closed ||
    res.writableEnded ||
    res.stream?.destroyed ||
    ctxt.req.socket?.destroyed,
  );
}

// What a shed search is told, by the route and by `/mcp` alike.
export function searchShedMessage(): string {
  return (
    `The realm server is already running its maximum of ${getSearchAdmissionLimit()} ` +
    `concurrent searches; retry after ${SEARCH_SHED_RETRY_AFTER_SECONDS}s.`
  );
}

// Logs a search the admission gate turned away, at warn, naming the request.
export function logShedSearch(ctxt: Koa.Context, waitedMs: number): void {
  let loggingCorrelationId = sanitizeLoggingCorrelationId(
    ctxt.get(X_BOXEL_LOGGING_CORRELATION_ID_HEADER),
  );
  let corrTag = loggingCorrelationId ? ` corr=${loggingCorrelationId}` : '';
  getLogger('realm:search-admission').warn(
    `shed ${ctxt.method} ${fullRequestURL(ctxt).href} after ${waitedMs}ms: ` +
      `inFlight=${getSearchInFlight()} limit=${getSearchAdmissionLimit()} shedTotal=${getSearchShedCount()}${corrTag}`,
  );
}

// The answer to a search the admission gate turned away. The response is
// nearly the whole cost of the shed. The body follows the search handlers'
// own error shape so a client already parsing search errors can read this
// one.
export function searchShedResponse(message: string): Response {
  return new Response(
    JSON.stringify({
      errors: [{ status: '429', title: 'Too Many Requests', message }],
    }),
    {
      status: 429,
      statusText: 'Too Many Requests',
      headers: {
        'content-type': SupportedMimeType.CardJson,
        'retry-after': String(SEARCH_SHED_RETRY_AFTER_SECONDS),
      },
    },
  );
}

// Names the replica that answered, by a digest of its instance id, so a client
// behind a load balancer can tell replicas apart and see when one is replaced.
export function instanceIdHeader(ctxt: Koa.Context, next: Koa.Next) {
  ctxt.set(INSTANCE_ID_HEADER, getPublicInstanceId());
  return next();
}

function isLoopbackAddress(address: string | undefined): boolean {
  return (
    address === '127.0.0.1' ||
    address === '::1' ||
    address === '::ffff:127.0.0.1'
  );
}

export function fullRequestURL(ctxt: Koa.Context): URL {
  // Three protocol signals, checked in order:
  //   1. `x-forwarded-proto: https` — set by a TLS-terminating proxy in front
  //      of us (ALB, Traefik, etc.). Trust it ahead of the socket check because
  //      the proxy may have negotiated TLS even when our socket is plain HTTP.
  //   2. The TLS socket flag — set when we terminate TLS ourselves (the local
  //      dev HTTPS/h2 listener). `tls.TLSSocket#encrypted` is true here; plain
  //      http.IncomingMessage sockets do not have the property.
  //   3. Default to http.
  let socket = ctxt.req.socket as { encrypted?: boolean } | undefined;
  let protocol =
    ctxt.req.headers['x-forwarded-proto'] === 'https' || socket?.encrypted
      ? 'https'
      : 'http';
  // HTTP/2 carries the authority in the `:authority` pseudo-header rather
  // than the legacy `Host` header. Node's http2 compat layer normally
  // populates `headers.host` from `:authority`, but only when the value
  // is set; falling back to `:authority` makes URL construction robust to
  // h2 clients (and proxies) that may omit `host`.
  let h2Headers = ctxt.req.headers as Record<string, string | undefined>;
  let host =
    typeof h2Headers.host === 'string' && h2Headers.host
      ? h2Headers.host
      : (h2Headers[':authority'] ?? '');
  let computedURL = new URL(`${protocol}://${host}${ctxt.req.url}`);
  let forwardedURL = ctxt.req.headers['x-boxel-forwarded-url'];
  if (
    process.env.BOXEL_TRUST_FORWARDED_URL === 'true' &&
    typeof forwardedURL === 'string' &&
    forwardedURL.trim() !== '' &&
    isLoopbackAddress(ctxt.req.socket?.remoteAddress)
  ) {
    try {
      let parsed = new URL(forwardedURL);
      if (
        parsed.pathname === computedURL.pathname &&
        parsed.search === computedURL.search
      ) {
        return parsed;
      }
    } catch {
      // Ignore malformed forwarded URLs and fall back to the computed request.
    }
  }
  return computedURL;
}

// A request's body as text, read once. The text is kept in `ctxt.state`, where
// `fetchRequestFromContext` reads it instead of the consumed stream. Only for a
// text body: a binary one must stay a stream.
export async function readRequestText(ctxt: Koa.Context): Promise<string> {
  let state = ctxt.state as Record<string, unknown>;
  if (REQUEST_BODY_STATE in state) {
    let body = state[REQUEST_BODY_STATE] as string | Buffer;
    return typeof body === 'string' ? body : body.toString('utf8');
  }
  let text = await nodeStreamToText(ctxt.req);
  state[REQUEST_BODY_STATE] = text;
  return text;
}

// A request's body as the bytes sent, read once and kept in `ctxt.state` as
// `readRequestText` keeps text, or undefined when it is longer than
// `maxBytes`, which stops the read there. For a route that must check a
// signature over the exact bytes before it trusts the body.
export async function readRequestBytes(
  ctxt: Koa.Context,
  maxBytes: number,
): Promise<Buffer | undefined> {
  let state = ctxt.state as Record<string, unknown>;
  if (REQUEST_BODY_STATE in state) {
    let body = state[REQUEST_BODY_STATE] as string | Buffer;
    let bytes = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
    return bytes.length > maxBytes ? undefined : bytes;
  }
  let declared = Number(ctxt.req.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) {
    return undefined;
  }
  let chunks: Buffer[] = [];
  let length = 0;
  for await (let chunk of ctxt.req) {
    let bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += bytes.length;
    if (length > maxBytes) {
      return undefined;
    }
    chunks.push(bytes);
  }
  let body = Buffer.concat(chunks);
  state[REQUEST_BODY_STATE] = body;
  return body;
}

// Replaces the body that every later reader of the request gets, and its
// declared length with it.
export function setRequestText(ctxt: Koa.Context, text: string): void {
  (ctxt.state as Record<string, unknown>)[REQUEST_BODY_STATE] = text;
  if (ctxt.req.headers['content-length'] !== undefined) {
    ctxt.req.headers['content-length'] = String(Buffer.byteLength(text));
  }
}

export async function fetchRequestFromContext(
  ctxt: Koa.Context,
): Promise<Request> {
  let reqBody: string | Buffer | ReadableStream<Uint8Array> | undefined;
  if (['POST', 'PATCH', 'PUT', 'QUERY', 'DELETE'].includes(ctxt.method)) {
    let state = ctxt.state as Record<string, unknown>;
    if (REQUEST_BODY_STATE in state) {
      reqBody = state[REQUEST_BODY_STATE] as string | Buffer;
    } else {
      let isBinary =
        ctxt.req.headers['content-type']?.split(';')[0].trim() ===
        'application/octet-stream';
      if (isBinary) {
        // One owner consumes this body. Text-only middleware may construct a
        // second request, but a binary upload must never be cached or tee'd.
        let iterator = ctxt.req.iterator({ destroyOnReturn: false });
        reqBody = new ReadableStream<Uint8Array>(
          {
            async pull(controller) {
              try {
                let result = await iterator.next();
                if (result.done) controller.close();
                else controller.enqueue(result.value);
              } catch (err) {
                controller.error(err);
              }
            },
            async cancel() {
              void iterator.return?.().catch(() => {});
              ctxt.req.pause();
            },
          },
          { highWaterMark: 0 },
        );
      } else {
        reqBody = await nodeStreamToText(ctxt.req);
        state[REQUEST_BODY_STATE] = reqBody;
      }
    }
  }

  let url = fullRequestURL(ctxt).href;
  // HTTP/2's compat layer presents pseudo-headers (`:method`, `:scheme`,
  // `:path`, `:authority`) alongside the regular headers. WHATWG `Headers`
  // rejects names starting with `:` as invalid, so the raw `ctxt.req.headers`
  // object cannot be passed to `new Request()` on h2 requests. Strip the
  // pseudo-headers — the URL and method are already extracted above, and
  // `:authority` is folded back into `host` by `fullRequestURL`.
  let headers: Record<string, string> = {};
  for (let [name, value] of Object.entries(ctxt.req.headers)) {
    if (name.startsWith(':')) continue;
    if (typeof value === 'string') {
      headers[name] = value;
    } else if (Array.isArray(value)) {
      headers[name] = value.join(', ');
    }
  }
  return new Request(url, {
    method: ctxt.method,
    headers,
    ...(reqBody !== undefined
      ? { body: reqBody as BodyInit, duplex: 'half' }
      : {}),
  });
}

const tabTokenLog = getLogger('boxel:oauth-provider');

// `expiredWithinSeconds` is for a route that a token outlived by design: one
// whose only effect is to end something, or the secure window's renewal,
// where the row the token names decides (see `retrieveTokenClaim`). Every
// other route takes only an unexpired token.
// The realm-server routes' controller for a user's own token: a realm-server
// session JWT, or an OAuth access token for the Boxel API (ADR 021 §1.5). A
// session token is checked as it always was. An OAuth token is looked up here,
// once, and must be for the Boxel API, on a route a scope it holds maps; the
// route then sees the verified caller as `ctxt.state.oauthCaller`, never a
// session token's claims, and no `Authorization` header. Without `boxelApi`
// (the OAuth provider is off), an OAuth token is refused as an invalid JWT.
//
// `admitsCommandTabTokens` is for the routes that spend the user's AI
// credits, which a command an OAuth app runs may call from its tab (ADR 021
// §1.5): there a command's tab token is judged as the OAuth caller its grant
// names, after the grant checks, and must then meet the route map like an
// access token. A capture's tab token is refused, since a capture only reads.
// On every other route a tab token fails as a session, on its signature.
export function jwtMiddleware(
  secretSeed: string,
  dbAdapter: DBAdapter,
  opts: {
    expiredWithinSeconds?: number;
    boxelApi?: BoxelApi;
    admitsCommandTabTokens?: boolean;
  } = {},
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  let { boxelApi, admitsCommandTabTokens, ...sessionOpts } = opts;
  let guard = async function (ctxt: Koa.Context, next: Koa.Next) {
    if (boxelApi) {
      let presented = await presentedCredential(ctxt);
      if (
        presented.kind === 'elsewhere' ||
        presented.kind === 'body-too-large'
      ) {
        refusePresentation(ctxt, presented.kind);
        return;
      }
      let tabToken =
        admitsCommandTabTokens && presented.kind === 'session'
          ? oauthTabTokenOf(ctxt.get('Authorization'))
          : undefined;
      if (tabToken) {
        let verified = verifyOAuthTabToken(
          tabToken,
          secretSeed,
          boxelApi.resource.id,
        );
        if (!verified.ok) {
          tabTokenLog.info(`tab token refused: ${verified.reason}, Boxel API`);
          refuseOAuthToken(ctxt, boxelApi);
          return;
        }
        let { grantId, user, scopes, purpose } = verified.context;
        let resource = tabTokenResource(boxelApi, verified.context.resource);
        if (!resource) {
          tabTokenLog.info(
            `tab token refused: names resource ${verified.context.resource}, which no tab token may name`,
          );
          refuseOAuthToken(ctxt, boxelApi);
          return;
        }
        if (purpose !== 'run-command') {
          tabTokenLog.info(
            `tab token refused: a ${purpose} tab token on a route that spends credits, ${resourceLabel(boxelApi, resource.id)}`,
          );
          refuseOAuthToken(ctxt, boxelApi);
          return;
        }
        let result = await resolveOAuthGrant(
          boxelApi.dbAdapter,
          { grantId, user, scopes },
          resource.id,
        );
        if (!result.ok) {
          refuseOAuthToken(ctxt, boxelApi);
          return;
        }
        if (!admitOAuthCaller(ctxt, boxelApi, result.caller, resource)) {
          return;
        }
        ctxt.state.oauthCaller = result.caller;
        setRequester(
          ctxt,
          requesterFromOAuthCaller(result.caller, resource, {
            purpose,
          }),
        );
        await next();
        return;
      }
      if (presented.kind === 'oauth') {
        let result = await resolveOAuthAccessToken(
          boxelApi.dbAdapter,
          presented.token,
          boxelApi.resource.id,
        );
        if (!result.ok) {
          refuseOAuthToken(ctxt, boxelApi);
          return;
        }
        if (!admitOAuthCaller(ctxt, boxelApi, result.caller)) {
          return;
        }
        ctxt.state.oauthCaller = result.caller;
        setRequester(
          ctxt,
          requesterFromOAuthCaller(result.caller, boxelApi.resource),
        );
        await next();
        return;
      }
    }

    let authorization = ctxt.req.headers['authorization'];
    if (!authorization) {
      await sendResponseForUnauthorizedRequest(
        ctxt,
        AuthenticationErrorMessages.MissingAuthHeader,
      );
      return;
    }

    try {
      // Currently the only permission possible for the realm-server is the
      // permission to create a realm which is available for any matrix user,
      // as such we are only checking that the jwt is valid as opposed to
      // fetching permissions and comparing the JWT to what is configured on
      // the server. If we introduce another type of realm-server permission,
      // then we will need to compare the token with what is configured on the
      // server.
      ctxt.state.token = await retrieveUserSessionClaim(
        authorization,
        secretSeed,
        dbAdapter,
        sessionOpts,
      );
      setRequester(ctxt, requesterFromSessionClaim(ctxt.state.token));
    } catch (e) {
      if (e instanceof AuthenticationError) {
        await sendResponseForUnauthorizedRequest(ctxt, e.message);
        return;
      }
      throw e;
    }

    await next();
  };
  return tagGuard(guard, {
    guard: 'jwtMiddleware',
    options: {
      ...sessionOpts,
      admitsCommandTabTokens,
      admitsOAuthTokens: boxelApi !== undefined,
    },
  });
}

// The user a request that passed `jwtMiddleware` acts for: the one its
// session token names, or the one its OAuth token's grant is for. A route
// that a Boxel API scope maps reads its user through this, since an OAuth
// caller carries no session claims. Undefined for a request that passed
// neither.
export function requestUser(ctxt: Koa.Context): string | undefined {
  let caller = ctxt.state.oauthCaller as OAuthCaller | undefined;
  if (caller) {
    return caller.user;
  }
  let token = ctxt.state.token as { user?: string } | undefined;
  return token?.user;
}

// Whether a request that passed `jwtMiddleware` carries an OAuth access
// token rather than a session token.
export function isOAuthRequest(ctxt: Koa.Context): boolean {
  return ctxt.state.oauthCaller !== undefined;
}

const REQUESTER_STATE = 'requester';

// The requester a request's credential names, as the middleware that
// verified it built it (`realm-procedures/requester.ts`): on a route behind
// `jwtMiddleware` or `identifyFederatedCaller`, the one shape that says who
// is calling. It is distinct from runtime-common's `requesterOf`, which
// reads a realm's own request context. Throws on a route whose middleware
// builds none, since a route that reads a requester it was never given has a
// wiring fault, not an anonymous caller.
export function requesterOfRequest(ctxt: Koa.Context): Requester {
  let requester = (ctxt.state as Record<string, unknown>)[REQUESTER_STATE] as
    | Requester
    | undefined;
  if (!requester) {
    throw new Error('the request was never identified');
  }
  return requester;
}

export function setRequester(ctxt: Koa.Context, requester: Requester): void {
  (ctxt.state as Record<string, unknown>)[REQUESTER_STATE] = requester;
}

// Identify for a route an automation run calls: a request carrying a run
// token is the run it names, once the token verifies under the run-token key
// and within its expiry, which is the run's time limit. Whether the run may
// call is Clear's to decide (`realm-procedures/clear.ts`, the run's
// admission). A run token that doesn't verify is refused here, as a
// credential that fails to verify is, with `invalid`. A request that carries
// no run token is identified by `otherwise`: the session middleware, on a
// route a user may call too, or `notARun`, on a route only a run may call.
export function runTokenMiddleware(
  realmSecretSeed: string,
  {
    invalid,
    otherwise,
  }: {
    invalid: string;
    otherwise: (ctxt: Koa.Context, next: Koa.Next) => Promise<void>;
  },
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  let guard = async function (ctxt: Koa.Context, next: Koa.Next) {
    let runToken = runTokenOf(ctxt.req.headers['authorization'] ?? null);
    if (!runToken) {
      await otherwise(ctxt, next);
      return;
    }
    let token = verifyRunToken(runToken, realmSecretSeed);
    if (!token) {
      await sendResponseForUnauthorizedRequest(ctxt, invalid);
      return;
    }
    setRequester(ctxt, requesterFromRunToken(token));
    await next();
  };
  return tagGuard(guard, {
    guard: 'runTokenMiddleware',
    options: { otherwise: guardOf(otherwise) },
  });
}

// Identify for a route only a run may call, for a request that carries no
// run token: nobody, when it carries no credential, and otherwise a caller
// nobody verified, since no other credential admits it. Clear refuses both,
// in the route's words.
export const notARun = tagGuard(
  async function (ctxt: Koa.Context, next: Koa.Next) {
    setRequester(
      ctxt,
      ctxt.req.headers['authorization']
        ? unidentifiedRequester()
        : anonymousRequester(),
    );
    await next();
  },
  { guard: 'no run token: anonymous or unidentified' },
);

// Identifies every caller as one who presented no credential, for a route
// whose answer is the same for anyone: it reads no credential, so a request
// that carries one is answered as if it didn't, never refused for it.
export function identifiesAnyone(): (
  ctxt: Koa.Context,
  next: Koa.Next,
) => Promise<void> {
  let guard = async function (ctxt: Koa.Context, next: Koa.Next) {
    setRequester(ctxt, anonymousRequester());
    await next();
  };
  return tagGuard(guard, { guard: 'identifiesAnyone' });
}

// The homeserver's Boxel modules, as Identify names them.
export const HOMESERVER: ServiceRequester = {
  kind: 'service',
  service: 'homeserver',
};

// Identify for a route the homeserver's Boxel modules call: a request whose
// `Authorization: Bearer <secret>` carries the Matrix module secret is the
// homeserver (ADR 011 §1.6). Any other request is refused here, as
// `sharedSecretAuthorization` refuses it. Without a configured secret nothing
// can authenticate as the homeserver, so the route is off and answers 503
// with `unconfigured`, which the modules read as a denial.
export function identifyHomeserver(
  secret: string | undefined,
  unconfigured: string,
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  let authorization = secret ? sharedSecretAuthorization(secret) : undefined;
  let guard = async function (ctxt: Koa.Context, next: Koa.Next) {
    if (!authorization) {
      await sendResponseForError(
        ctxt,
        503,
        'Service Unavailable',
        unconfigured,
      );
      return;
    }
    await authorization(ctxt, async () => {
      setRequester(ctxt, HOMESERVER);
      await next();
    });
  };
  return tagGuard(guard, { guard: 'identifyHomeserver' });
}

// Admits a request whose `Authorization: Bearer <token>` carries `secret`,
// for the endpoints another service calls with a secret both sides are
// configured with.
export function sharedSecretAuthorization(
  secret: string,
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  return async function (ctxt: Koa.Context, next: Koa.Next) {
    let authorization = ctxt.req.headers['authorization'];
    if (!authorization) {
      await sendResponseForUnauthorizedRequest(
        ctxt,
        AuthenticationErrorMessages.MissingAuthHeader,
      );
      return;
    }
    // RFC 6750: scheme name is case-insensitive and any 1+ whitespace
    // separator is allowed. Match only the first whitespace run so a
    // secret that itself contains whitespace stays intact in the
    // captured token (a greedy /\s+/ split would false-reject those).
    let bearerMatch = authorization.trim().match(/^bearer\s+(.+)$/i);
    if (!bearerMatch || bearerMatch[1] !== secret) {
      await sendResponseForUnauthorizedRequest(
        ctxt,
        AuthenticationErrorMessages.TokenInvalid,
      );
      return;
    }
    await next();
  };
}

// Operator actions (`/_grafana-*`) need the shared secret. A request that came
// through the Grafana datasource proxy (it carries the proxy header, which the
// datasource adds) must also carry a Grafana ID token for a signed-in user with
// the Editor or Admin role. Every Grafana identity can reach the datasource
// proxy, including the read-only preview service account, so the secret alone
// would let any of them act. A request sent straight to the realm server with
// the secret, as an operator holding it does from a shell, needs no token.
export function grafanaAuthorization(
  grafanaSecret: string,
  grafanaIdentity: GrafanaIdentityVerifier | undefined,
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  let secretAuthorization = sharedSecretAuthorization(grafanaSecret);
  let guard = async function (ctxt: Koa.Context, next: Koa.Next) {
    await secretAuthorization(ctxt, async () => {
      if (ctxt.req.headers[GRAFANA_PROXY_HEADER] !== undefined) {
        let idToken = ctxt.req.headers[GRAFANA_ID_HEADER];
        if (!grafanaIdentity) {
          await sendResponseForForbiddenRequest(
            ctxt,
            'Operator actions through Grafana are not available: GRAFANA_URL is not configured on the realm server',
          );
          return;
        }
        if (typeof idToken !== 'string' || !idToken) {
          await sendResponseForForbiddenRequest(
            ctxt,
            'Operator actions through Grafana need a Grafana ID token',
          );
          return;
        }
        try {
          let identity = await grafanaIdentity.verify(idToken);
          getLogger('realm:grafana-identity').info(
            `operator action ${ctxt.method} ${ctxt.path} by ${identity.username ?? '(no username)'} (${identity.subject}, ${identity.role})`,
          );
        } catch (e) {
          if (e instanceof GrafanaIdentityError) {
            await sendResponseForForbiddenRequest(ctxt, e.message);
            return;
          }
          throw e;
        }
      }
      await next();
    });
  };
  return tagGuard(guard, {
    guard: 'grafanaAuthorization',
    options: { checksGrafanaIdentity: grafanaIdentity !== undefined },
  });
}

export async function sendResponseForBadRequest(
  ctxt: Koa.Context,
  message: string,
) {
  await sendResponseForError(ctxt, 400, 'Bad Request', message);
}

export async function sendResponseForUnprocessableEntity(
  ctxt: Koa.Context,
  message: string,
) {
  await sendResponseForError(ctxt, 422, 'Unprocessable Entity', message);
}

export async function sendResponseForNotFound(
  ctxt: Koa.Context,
  message: string,
) {
  await sendResponseForError(ctxt, 404, 'Not Found', message);
}

export async function sendResponseForForbiddenRequest(
  ctxt: Koa.Context,
  message: string,
) {
  await sendResponseForError(ctxt, 403, 'Forbidden Request', message);
}

// Admits only an operator token for `scope`, signed with the realm secret
// seed for this server's origin (see utils/operator-token.ts). The verified
// claims are left on `ctxt.state.operatorToken` for the handler.
export function operatorAuthorization(
  secretSeed: string,
  scope: OperatorScope,
  serverURL: string | URL,
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  let audience = new URL(serverURL).origin;
  let guard = async function (ctxt: Koa.Context, next: Koa.Next) {
    let authorization = ctxt.req.headers['authorization'];
    if (!authorization) {
      await sendResponseForUnauthorizedRequest(
        ctxt,
        AuthenticationErrorMessages.MissingAuthHeader,
      );
      return;
    }
    try {
      ctxt.state.operatorToken = verifyOperatorToken(
        authorization,
        secretSeed,
        scope,
        audience,
      );
    } catch (e) {
      if (e instanceof AuthenticationError) {
        await sendResponseForUnauthorizedRequest(ctxt, e.message);
        return;
      }
      throw e;
    }
    await next();
  };
  return tagGuard(guard, {
    guard: 'operatorAuthorization',
    options: { scope },
  });
}

export async function sendResponseForUnauthorizedRequest(
  ctxt: Koa.Context,
  message: string,
) {
  await sendResponseForError(ctxt, 401, 'Unauthorized Request', message);
}

// `cause` is the error being answered, when there is one. A write that gave
// up waiting for its write locks is not a fault of the server's — another
// write held them for longer than a writer waits — so it is answered as the
// 503 with `Retry-After` that every other write surface gives it, rather than
// as a 500.
export async function sendResponseForSystemError(
  ctxt: Koa.Context,
  message: string,
  cause?: unknown,
) {
  if (isWriteLockTimeout(cause)) {
    await setContextResponse(
      ctxt,
      new Response(JSON.stringify({ errors: [cause.error.detail] }), {
        status: 503,
        statusText: 'Service Unavailable',
        headers: {
          'content-type': SupportedMimeType.JSONAPI,
          'Retry-After': String(cause.error.meta?.retryAfterSeconds),
        },
      }),
    );
    return;
  }
  await sendResponseForError(ctxt, 500, 'System Error', message);
}

export async function sendResponseForError(
  ctxt: Koa.Context,
  status: number,
  statusText: string,
  message: string,
) {
  await setContextResponse(
    ctxt,
    new Response(
      JSON.stringify({
        errors: [message],
      }),
      {
        status,
        statusText,
        headers: { 'content-type': SupportedMimeType.JSONAPI },
      },
    ),
  );
}

// A file body whose read fails because the file is no longer there: it was
// deleted, by this host or another, after the response that streams it was
// built. That is a file that is simply gone rather than a server fault, so the
// error is marked where the stream becomes the response body, and the
// server's error listener tells it apart from every other error by the mark.
const VANISHED_FILE_BODY = Symbol('vanished-file-body');

function markVanishedFileBody(error: unknown) {
  let code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    (error as { [VANISHED_FILE_BODY]?: true })[VANISHED_FILE_BODY] = true;
  }
}

export function isVanishedFileBody(error: unknown): boolean {
  return Boolean(
    (error as { [VANISHED_FILE_BODY]?: true } | undefined)?.[
      VANISHED_FILE_BODY
    ],
  );
}

const STORED_BYTES_STATE = 'boxelServesStoredBytes';

// Whether the realm answered with a file's stored bytes (see
// `ResponseWithNodeStream.servesStoredBytes`).
export function servesStoredBytes(ctxt: Koa.Context): boolean {
  return (ctxt.state as Record<string, unknown>)[STORED_BYTES_STATE] === true;
}

export async function setContextResponse(
  ctxt: Koa.Context,
  response: ResponseWithNodeStream,
) {
  let url = fullRequestURL(ctxt).href;

  let { status, statusText, headers, body, nodeStream } = response;
  if (response.servesStoredBytes) {
    (ctxt.state as Record<string, unknown>)[STORED_BYTES_STATE] = true;
  }
  ctxt.status = status;
  ctxt.message = statusText;
  for (let [header, value] of headers.entries()) {
    if (H2_FORBIDDEN_RESPONSE_HEADERS.has(header.toLowerCase())) continue;
    ctxt.set(header, value);
  }
  if (!headers.get('content-type')) {
    let fileName = url.split('/').pop()!;
    ctxt.type = inferContentType(fileName);
  }

  if (nodeStream) {
    // Attached before anything else listens, so the mark is on the error by
    // the time any wrapping stream passes it on to Koa.
    nodeStream.once('error', markVanishedFileBody);
    let declaredLength = headers.get('content-length');
    ctxt.body =
      declaredLength != null && ctxt.method !== 'HEAD'
        ? guardDeclaredLength({
            body: nodeStream,
            declaredLength: Number(declaredLength),
            url,
            response: ctxt.res,
          })
        : nodeStream;
  } else if (body instanceof ReadableStream) {
    // A quirk with native fetch Response in node is that it will be clever
    // and convert strings or buffers in the response.body into web-streams
    // automatically. This is not to be confused with actual file streams
    // that the Realm is creating. The node HTTP server does not play nice
    // with web-streams, so we will read these streams back into strings and
    // then include in our node ServerResponse. Actual node file streams
    // (i.e streams that we are intentionally creating in the Realm) will
    // not be handled here--those will be taken care of above.
    ctxt.body = await webStreamToText(body);
  } else if (body != null) {
    ctxt.body = body;
  }
}
