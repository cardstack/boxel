// Decides what of an incoming request a Sentry event carries. Sentry's HTTP
// instrumentation records an incoming request's headers, cookies, query string
// and URL, plus up to 1 MB of any body a handler reads through `data`
// listeners, and attaches them to any event raised while that request is in
// flight. Sentry keeps up to `maxValueLength` characters of each value. So:
//
// - An event raised during a request to the secure origin, to a proxy route,
//   to a system-key route or to a key route keeps only the method and the
//   URL's origin and path. The secure origin is where credentials are typed. A
//   proxy route's body is the caller's own content (a forwarded request's URL,
//   headers and body, or a whole prompt), and its query string can carry a
//   token. A system-key route's body carries a key's value, and a key route's
//   body can carry a key's value or the ticket that authorizes writing one.
// - An event raised during a request to `/mcp` keeps no body, and otherwise
//   follows the next bullet (with the OAuth routes' rule below). Its body is
//   a tool call's arguments, card and file content among them.
// - An event raised during any other request keeps its request context, minus
//   the credential headers (`Authorization`, `Proxy-Authorization`, `Cookie`,
//   `Set-Cookie` and the request-signature headers) and the parsed cookies,
//   and with any `token` query parameter masked. The caller's session token
//   is no help in triage and is a liability once stored.
// - Telemetry about a request to an OAuth route (`/_oauth-provider/*`, which
//   is also a key route, the provider's `/.well-known/oauth-*` documents, and
//   `/mcp`) keeps no address of the caller's. Its event's request context
//   also drops the address headers (`X-Forwarded-For`, `X-Real-IP`,
//   `Forwarded`, `x-boxel-client-ip` and the like); its breadcrumbs have their
//   values masked in the request log's debug header line; and its spans drop
//   the address attributes (below). The same goes for every request the first
//   bullet covers.
// - On every event, a breadcrumb that names a proxy route's or a key route's
//   URL (the request log line, kept by Sentry's console integration) loses
//   that URL's query string. A breadcrumb that carries the realm sessions of
//   a render (the prerender server's reproduce line at debug) has them masked.
//   Nothing here looks for credential header values in a breadcrumb: the
//   request log's header line masks them before it is written.
// - A process that calls `keepMethodAndPathOnlyForEveryRequest()`, such as the
//   prerender server and the prerender manager, treats every request as the
//   first bullet does, and its breadcrumbs lose the query string of every URL
//   and path they name. Its callers are other boxel processes, and a render
//   request's body carries the sessions for the realms it renders.
// - A transaction carries the incoming URL again in its spans' data: the
//   server span's `http.url`, `http.target` and `http.query`, which the trace
//   context holds as the transaction's own data, and the like on each child
//   span. A breadcrumb for an outgoing request records its URL under the same
//   names. These URL attributes follow the request's rules: on a transaction
//   or event for a request that keeps only its method and path (the first
//   bullet), each keeps only its origin and path, with no query string or
//   fragment; on any other, each keeps its query with any `token` parameter
//   masked. A URL attribute that itself names such a request keeps only its
//   origin and path either way. The spans' data also records the peer's
//   address (`http.client_ip`, read from `X-Forwarded-For`, and the socket's),
//   from which the caller's network can be worked out. A span of a request
//   that keeps no address of the caller's drops those, as does a span whose
//   own URL names such a route. A transaction's name and its spans'
//   descriptions are the method and path alone already.
//
// Kept free of imports so `instrument.ts`, which runs before anything else,
// can install it.

// The routes that pass a caller's request on to an outside vendor.
export const REQUEST_FORWARD_PATH = '/_request-forward';
export const OPENROUTER_PASSTHROUGH_PATH = '/_openrouter/chat/completions';

const proxyRoutePaths = new Set([
  REQUEST_FORWARD_PATH,
  OPENROUTER_PASSTHROUGH_PATH,
]);

// The routes that manage a user's own keys: `/_user-keys`, each key beneath
// it, the key write tickets, the grants of keys to destinations, the bindings
// of keys to operations, and the shares of keys into realms with their notices. With them, the secure-origin sign-in routes, whose bodies carry a
// password or the session they sign in, and the routes that sign a user's
// secure sessions out, one of which takes the account's new password. And
// what the secure window asks about what it was opened for.
export const USER_KEYS_PATH = '/_user-keys';
export const KEY_WRITE_TICKETS_PATH = '/_key-write-tickets';
export const USER_KEY_GRANTS_PATH = '/_user-key-grants';
export const KEY_BINDINGS_PATH = '/_key-bindings';
export const KEY_SHARES_PATH = '/_key-shares';
export const KEY_SHARE_NOTICES_PATH = '/_key-share-notices';
export const KEY_POLICY_NOTICES_PATH = '/_key-policy-notices';
// The shared-key openings a realm's policy holds back until a person confirms
// them.
export const POLICY_HELD_OPENINGS_PATH = '/_policy-held-openings';
export const KEY_LIMIT_NOTICES_PATH = '/_key-limit-notices';
export const KEY_APPROVAL_NOTICES_PATH = '/_key-approval-notices';
export const SECURE_SESSION_PATH = '/_secure-session';
export const SECURE_SESSIONS_PATH = '/_secure-sessions';
export const SECURE_WINDOW_PATH = '/_secure-window';
// Connecting through an OAuth client, and the callback the vendor sends the
// person back to, whose query string carries the authorization code.
export const OAUTH_PATH = '/_oauth';
// Boxel's own OAuth provider, whose requests carry authorization codes, PKCE
// verifiers and refresh tokens in their query strings and bodies.
export const OAUTH_PROVIDER_PATH = '/_oauth-provider';
// A sign-in handed to an OAuth caller that may sign in as its user, whose
// answers carry a Matrix login token or a realm-server session.
export const OAUTH_SIGN_IN_TOKEN_PATH = '/_oauth-sign-in-token';
// The provider's routes outside that prefix: its discovery document (RFC 8414),
// each resource's metadata document beneath the protected-resource path (RFC
// 9728), and the MCP resource.
export const OAUTH_DISCOVERY_PATH = '/.well-known/oauth-authorization-server';
export const OAUTH_PROTECTED_RESOURCE_PATH =
  '/.well-known/oauth-protected-resource';
export const MCP_RESOURCE_PATH = '/mcp';
// Where the homeserver's `boxel_handoff` module redeems a hand-off token, which
// its body carries (ADR 061 §1.2).
export const HANDOFF_REDEEM_PATH = '/_handoff-redeem';

// The OAuth routes: the provider's and the MCP resource's. Telemetry about a
// request to one keeps no address of the caller's, since a network can be
// worked out from an address (ADR 021 §1.7).
const oauthRoutePaths = [
  OAUTH_PROVIDER_PATH,
  OAUTH_DISCOVERY_PATH,
  OAUTH_PROTECTED_RESOURCE_PATH,
  MCP_RESOURCE_PATH,
];

const keyRoutePaths = [
  USER_KEYS_PATH,
  KEY_WRITE_TICKETS_PATH,
  USER_KEY_GRANTS_PATH,
  KEY_BINDINGS_PATH,
  KEY_SHARES_PATH,
  KEY_SHARE_NOTICES_PATH,
  KEY_POLICY_NOTICES_PATH,
  POLICY_HELD_OPENINGS_PATH,
  KEY_LIMIT_NOTICES_PATH,
  KEY_APPROVAL_NOTICES_PATH,
  SECURE_SESSION_PATH,
  SECURE_SESSIONS_PATH,
  SECURE_WINDOW_PATH,
  OAUTH_PATH,
  OAUTH_PROVIDER_PATH,
  OAUTH_SIGN_IN_TOKEN_PATH,
  HANDOFF_REDEEM_PATH,
];

// The operator routes that store a system key, and everything beneath them.
export const SYSTEM_KEYS_PATH = '/_system-keys';
// The operator routes that store the platform's own OAuth clients.
export const PLATFORM_OAUTH_CLIENTS_PATH = '/_platform-oauth-clients';
// The operator routes that store platform secrets, the secrets the platform
// keeps and only reads.
export const PLATFORM_SECRETS_PATH = '/_platform-secrets';

// The headers whose value is a credential: the caller's session token, its
// cookies, the HMAC signatures that authenticate a worker request
// (`WORKER_REQUEST_SIGNATURE_HEADER`) and a session delegation
// (`DELEGATED_USER_REALM_SESSION_SIGNATURE_HEADER`), and any header whose name
// marks it as a signature, token, secret or API key. That last rule covers the
// webhook routes: `/_stripe-webhook` checks `Stripe-Signature`, and an
// incoming webhook checks whichever header its configuration names (such as
// `X-Hub-Signature-256`), which no fixed list can know. A signature is
// replayable with its body, so it is treated like a token. The names are
// spelled out here, not imported, to keep this module free of imports. The
// request log's header line masks these, and an event's request context drops
// them, and every server's debug header line masks them
// (`withCredentialHeadersMasked`).
const credentialHeaders = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-boxel-worker-request-signature',
  'x-boxel-delegation-signature',
  // Grafana's ID token for the user behind an operator action.
  'x-grafana-id',
]);

const credentialHeaderName = /signature|token|secret|api-?key/i;

// The headers whose value is a caller's address: the ones Sentry itself reads
// a client's address from, and `x-boxel-client-ip`, which the realm server
// sets from `X-Forwarded-For` (`CLIENT_IP_HEADER`) and a caller can also send.
// An event's request context drops them on an OAuth route, and a breadcrumb
// of such a request has their values masked wherever a header dump names
// them.
const addressHeaders = [
  'x-client-ip',
  'x-forwarded-for',
  'fly-client-ip',
  'cf-connecting-ip',
  'fastly-client-ip',
  'true-client-ip',
  'x-real-ip',
  'x-cluster-client-ip',
  'x-forwarded',
  'forwarded-for',
  'forwarded',
  'x-vercel-forwarded-for',
  'x-boxel-client-ip',
];

function isAddressHeader(name: string): boolean {
  return addressHeaders.includes(name.toLowerCase());
}

export function isCredentialHeader(name: string): boolean {
  return (
    credentialHeaders.has(name.toLowerCase()) || credentialHeaderName.test(name)
  );
}

// A request's headers with each credential header's value printed as
// `REDACTED`, for a log line that dumps them. Every other header is kept as
// sent, so the line still shows what the caller sent.
export function withCredentialHeadersMasked<
  V extends string | string[] | undefined,
>(headers: Record<string, V>): Record<string, V | 'REDACTED'> {
  let masked: Record<string, V | 'REDACTED'> = {};
  for (let [name, value] of Object.entries(headers)) {
    masked[name] = isCredentialHeader(name) ? 'REDACTED' : value;
  }
  return masked;
}

const secureOriginHosts = new Set<string>();

// Registers a host (`host[:port]`, as `URL#host` spells it) whose requests
// are secure-origin requests.
export function registerSecureOriginHost(host: string): void {
  secureOriginHosts.add(host.toLowerCase());
}

interface SentryRequestData {
  url?: string;
  method?: string;
  headers?: Record<string, string | string[] | undefined>;
  cookies?: unknown;
  query_string?: unknown;
  data?: unknown;
  env?: unknown;
}

function requestHost(request: SentryRequestData): string | undefined {
  let headers = request.headers ?? {};
  for (let name of [':authority', 'host']) {
    let value = headers[name];
    if (typeof value === 'string' && value) {
      return value.toLowerCase();
    }
  }
  if (request.url) {
    try {
      return new URL(request.url).host.toLowerCase();
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function isSecureOriginRequestData(request: SentryRequestData): boolean {
  let host = requestHost(request);
  if (!host) {
    return false;
  }
  if (secureOriginHosts.has(host)) {
    return true;
  }
  // A Host header may carry the scheme's default port explicitly.
  let withoutDefaultPort = host.replace(/:(80|443)$/, '');
  return secureOriginHosts.has(withoutDefaultPort);
}

function parseURL(url: string | undefined): URL | undefined {
  if (!url) {
    return undefined;
  }
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
}

// A path as the router matches it: it ignores case, and also accepts the
// path with a trailing slash.
function routerPath(pathname: string): string {
  let path = pathname.toLowerCase();
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
}

function isProxyRoutePath(pathname: string): boolean {
  return proxyRoutePaths.has(routerPath(pathname));
}

function isMcpPath(pathname: string): boolean {
  return routerPath(pathname) === MCP_RESOURCE_PATH;
}

// Whether an event raised during this request keeps no body: a request to
// `/mcp`, whose body is a tool call with its arguments. Its path is read
// against a placeholder origin, so a relative URL such as `/mcp` keeps no body
// either.
function keepsNoBody(request: { url?: string }): boolean {
  if (!request.url) {
    return false;
  }
  try {
    return isMcpPath(
      new URL(request.url, 'http://placeholder.invalid').pathname,
    );
  } catch {
    return false;
  }
}

// Matches a key route, or any path beneath one, in any case and with or
// without a trailing slash.
export function isKeyRoutePath(pathname: string): boolean {
  let path = pathname.toLowerCase();
  return keyRoutePaths.some(
    (keyPath) => path === keyPath || path.startsWith(`${keyPath}/`),
  );
}

// Matches an OAuth route, or any path beneath one, the same way.
function isOAuthRoutePath(pathname: string): boolean {
  let path = pathname.toLowerCase();
  return oauthRoutePaths.some(
    (oauthPath) => path === oauthPath || path.startsWith(`${oauthPath}/`),
  );
}

// The operator routes that store a secret of the platform's own: system keys,
// the platform's own OAuth clients, and platform secrets.
function isSystemKeysPath(pathname: string): boolean {
  let path = pathname.toLowerCase();
  return [
    SYSTEM_KEYS_PATH,
    PLATFORM_OAUTH_CLIENTS_PATH,
    PLATFORM_SECRETS_PATH,
  ].some(
    (operatorPath) =>
      path === operatorPath || path.startsWith(`${operatorPath}/`),
  );
}

function escapeRegExp(path: string): string {
  return path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// A proxy route's URL followed by a query string, wherever it is written: the
// request log line names the incoming URL, and Sentry keeps that line as a
// breadcrumb on every event raised during the request.
const proxyRouteQuery = new RegExp(
  `(${[...proxyRoutePaths].map(escapeRegExp).join('|')})(/?)\\?[^\\s"'<>]*`,
  'gi',
);

// The same for a key route or any path beneath one.
const keyRouteQuery = new RegExp(
  `(${keyRoutePaths.map(escapeRegExp).join('|')})((?:/[^\\s?#"'<>]*)?)\\?[^\\s"'<>]*`,
  'gi',
);

// The OAuth provider's routes whose path names a bearer secret: a flow's
// interaction ID (the interaction route and those beneath it, the library's
// resume route, and consent's details and decision) and an error reference.
// Also Connected apps' disconnect, whose path names a grant: no secret, but
// the provider's own log lines never name a grant either. Telemetry names
// each such route by a fixed label in place of the value, wherever its path
// is written.
const oauthProviderSecretSegment = new RegExp(
  `(${escapeRegExp(OAUTH_PROVIDER_PATH)}/(interaction|auth|error|consent|connections)/)[^/\\s?#"'<>]+`,
  'gi',
);

const OAUTH_PROVIDER_SEGMENT_LABELS: Record<string, string> = {
  error: ':ref',
  connections: ':grantId',
};

export function withOAuthProviderSecretsLabeled(value: string): string {
  return value.replace(
    oauthProviderSecretSegment,
    (_match, prefix: string, route: string) =>
      `${prefix}${OAUTH_PROVIDER_SEGMENT_LABELS[route.toLowerCase()] ?? ':uid'}`,
  );
}

// A header dump names an address header with its value, as the request log's
// debug header line (`JSON.stringify` of the headers) writes it: a string, or
// a list of strings.
const addressHeaderInDump = new RegExp(
  `("(?:${addressHeaders.map(escapeRegExp).join('|')})":)("(?:[^"\\\\]|\\\\.)*"|\\[[^\\]]*\\])`,
  'gi',
);

function withAddressHeadersMasked(value: string): string {
  return value.replace(addressHeaderInDump, `$1"${MASKED}"`);
}

// Every string in an event, with `edit` applied. An event is plain data, so
// this walks it whole, down to a depth no event reaches.
function withEveryString(
  value: unknown,
  edit: (value: string) => string,
  depth = 0,
): unknown {
  if (typeof value === 'string') {
    return edit(value);
  }
  if (depth > 16 || value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => withEveryString(item, edit, depth + 1));
  }
  // Only plain data: anything else (a class instance the SDK keeps for its own
  // processing) is never sent as it is.
  let prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      withEveryString(item, edit, depth + 1),
    ]),
  );
}

let everyRequestKeepsMethodAndPathOnly = false;

// Makes telemetry about every request this process handles or sends keep only
// its method and the origin and path of its URLs, whatever the route. For a
// process whose callers are other boxel processes that put realm sessions in
// the request body, such as the prerender server and the prerender manager.
// `false` turns it off again.
export function keepMethodAndPathOnlyForEveryRequest(on = true): void {
  everyRequestKeepsMethodAndPathOnly = on;
}

// Any URL or absolute path followed by a query string, for a process in which
// every request keeps only its method and path.
const anyURLQuery =
  /((?:https?:\/\/[^\s/?#"'<>]+)?\/[^\s?#"'<>]*)\?[^\s"'<>]*/gi;

// The prerender server's debug line that tells a developer how to reproduce a
// render ends with the realm sessions the render used.
const renderSessions = /(boxel-session = ).*$/s;

// A string with the query strings removed from the URLs it names (those of
// proxy routes and key routes, and of every URL in a process that keeps only
// the method and path of every request) and any realm sessions masked.
function scrubbedStrings(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    let withoutSessions = value.replace(renderSessions, `$1${MASKED}`);
    if (everyRequestKeepsMethodAndPathOnly) {
      return withoutSessions.replace(anyURLQuery, '$1');
    }
    return withoutSessions
      .replace(proxyRouteQuery, '$1$2')
      .replace(keyRouteQuery, '$1$2');
  }
  if (depth > 4 || value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubbedStrings(item, depth + 1));
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      scrubbedStrings(item, depth + 1),
    ]),
  );
}

interface Breadcrumb {
  message?: string;
  data?: unknown;
}

// The query parameters that carry a bearer credential on ordinary routes: a
// `token` (a capture-URL token, or a session JWT on a `_download-realm` link)
// a `loginToken` (the single-use Matrix login token handed to the app
// page), and an `access_token` (an OAuth access token a client put in the
// query string, which a resource refuses unread). Masked the same way the
// request log masks them.
const TOKEN_PARAMS = ['token', 'loginToken', 'access_token'];
const MASKED = 'REDACTED';

function withTokenMasked(url: string | undefined): string | undefined {
  let parsed = parseURL(url);
  if (!parsed || !TOKEN_PARAMS.some((name) => parsed.searchParams.has(name))) {
    return url;
  }
  for (let name of TOKEN_PARAMS) {
    if (parsed.searchParams.has(name)) {
      parsed.searchParams.set(name, MASKED);
    }
  }
  return parsed.href;
}

// Masks `names` in a query string or a form-encoded body, whichever shape
// Sentry recorded it in: a string, a list of pairs, or an object.
function queryWithTokenMasked(
  query: unknown,
  names: readonly string[] = TOKEN_PARAMS,
): unknown {
  if (typeof query === 'string') {
    let params = new URLSearchParams(query);
    if (!names.some((name) => params.has(name))) {
      return query;
    }
    for (let name of names) {
      if (params.has(name)) {
        params.set(name, MASKED);
      }
    }
    return params.toString();
  }
  if (Array.isArray(query)) {
    return query.map((pair) =>
      Array.isArray(pair) && names.includes(pair[0]) ? [pair[0], MASKED] : pair,
    );
  }
  if (query && typeof query === 'object') {
    let present = names.filter((name) => name in query);
    if (present.length > 0) {
      return {
        ...query,
        ...Object.fromEntries(present.map((name) => [name, MASKED])),
      };
    }
  }
  return query;
}

// The body fields that carry a bearer credential: an OAuth access token a
// client put in a form-encoded body, which a resource refuses unread. Sentry
// records a request body only from `data` listeners, and a resource's
// controller reads the body without one, so this masks the token for any
// other reader of such a body.
//
// Only a form-encoded body is masked, and the rest of it is kept: RFC 6750
// defines a token in a body only in that form, and no resource reads one
// from any other, so a JSON or text body is left exactly as recorded.
const BODY_TOKEN_PARAMS = ['access_token'];

function bodyWithTokenMasked(request: SentryRequestData): unknown {
  let { data, headers } = request;
  if (typeof data !== 'string') {
    return queryWithTokenMasked(data, BODY_TOKEN_PARAMS);
  }
  let contentType = Object.entries(headers ?? {}).find(
    ([name]) => name.toLowerCase() === 'content-type',
  )?.[1];
  let type = String(contentType ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  return type === 'application/x-www-form-urlencoded'
    ? queryWithTokenMasked(data, BODY_TOKEN_PARAMS)
    : data;
}

// The request context minus its credentials, and minus the caller's address
// when `withoutAddress` is set.
function withoutCredentials(
  request: SentryRequestData,
  withoutAddress: boolean,
  withoutBody: boolean,
): SentryRequestData {
  let { cookies: _cookies, headers, data, ...rest } = request;
  let kept: SentryRequestData = {
    ...rest,
    ...(rest.url !== undefined ? { url: withTokenMasked(rest.url) } : {}),
    ...(rest.query_string !== undefined
      ? { query_string: queryWithTokenMasked(rest.query_string) }
      : {}),
    ...(data !== undefined && !withoutBody
      ? { data: bodyWithTokenMasked(request) }
      : {}),
  };
  if (!headers) {
    return kept;
  }
  let keptHeaders: Record<string, string | string[] | undefined> = {};
  for (let [name, value] of Object.entries(headers)) {
    if (
      !isCredentialHeader(name) &&
      !(withoutAddress && isAddressHeader(name))
    ) {
      keptHeaders[name] = value;
    }
  }
  return { ...kept, headers: keptHeaders };
}

// Whether telemetry about this request keeps only its method and the origin
// and path of its URLs: every request in a process that asked for that, and
// otherwise a request to the secure origin, to a proxy route, to a system-key
// route or to a key route (whose bodies can carry a key's value). `url` is the
// full request URL; `headers` supply the host when they carry one.
export function keepsMethodAndPathOnly(request: {
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
}): boolean {
  if (everyRequestKeepsMethodAndPathOnly) {
    return true;
  }
  if (isSecureOriginRequestData(request)) {
    return true;
  }
  let parsed = parseURL(request.url);
  return (
    parsed !== undefined &&
    (isProxyRoutePath(parsed.pathname) ||
      isSystemKeysPath(parsed.pathname) ||
      isKeyRoutePath(parsed.pathname))
  );
}

// Whether telemetry about this request keeps no address of the caller's: a
// request that keeps only its method and path, and a request to an OAuth
// route.
function keepsNoAddress(request: {
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
}): boolean {
  if (keepsMethodAndPathOnly(request)) {
    return true;
  }
  let parsed = parseURL(request.url);
  return parsed !== undefined && isOAuthRoutePath(parsed.pathname);
}

type SpanData = Record<string, unknown>;

interface SpanJSON {
  data?: SpanData;
}

interface TraceContexts {
  trace?: { data?: SpanData };
}

// The span attributes that record a URL, by which part of it they hold. Sentry
// copies the OpenTelemetry HTTP instrumentation's attributes into a span's
// data and adds `url` and `http.query` (and `http.fragment`) of its own.
const fullURLAttributes = ['url', 'http.url', 'url.full'];
const pathAndQueryAttributes = ['http.target'];
const queryAttributes = ['http.query', 'url.query'];
const fragmentAttributes = ['http.fragment', 'url.fragment'];
// The span attributes that record a peer's address: on a server span the
// caller's, as `X-Forwarded-For` names it (`http.client_ip`, `client.address`),
// and the socket peer's (`net.peer.ip` and its successors); on a child span,
// the remote server's.
const addressAttributes = [
  'http.client_ip',
  'client.address',
  'net.peer.ip',
  'net.sock.peer.addr',
  'network.peer.address',
];

// The request a span's attributes describe, as `event.request` would.
function spanRequest(data: SpanData): SentryRequestData {
  let url = fullURLAttributes
    .map((name) => data[name])
    .find((value): value is string => typeof value === 'string');
  let host = data['http.host'] ?? data['server.address'];
  return {
    ...(url !== undefined ? { url } : {}),
    ...(typeof host === 'string' ? { headers: { host } } : {}),
  };
}

function withPathOnly(pathAndQuery: string): string {
  return pathAndQuery.replace(/[?#].*$/s, '');
}

function pathAndQueryWithTokenMasked(pathAndQuery: string): string {
  let queryStart = pathAndQuery.indexOf('?');
  if (queryStart === -1) {
    return pathAndQuery;
  }
  let fragmentStart = pathAndQuery.indexOf('#', queryStart);
  let queryEnd = fragmentStart === -1 ? pathAndQuery.length : fragmentStart;
  let query = pathAndQuery.slice(queryStart + 1, queryEnd);
  let masked = queryWithTokenMasked(query);
  return masked === query
    ? pathAndQuery
    : `${pathAndQuery.slice(0, queryStart + 1)}${masked}${pathAndQuery.slice(queryEnd)}`;
}

// A query attribute may or may not keep the URL's leading `?`.
function queryAttributeWithTokenMasked(query: unknown): unknown {
  if (typeof query !== 'string' || !query.startsWith('?')) {
    return queryWithTokenMasked(query);
  }
  return `?${queryWithTokenMasked(query.slice(1)) as string}`;
}

// What telemetry about the incoming request keeps (`keepsMethodAndPathOnly`,
// `keepsNoAddress`).
interface RequestRules {
  methodAndPathOnly: boolean;
  noAddress: boolean;
}

// The URL attributes of a span or breadcrumb follow the incoming request's
// rules. A URL attribute that itself names a route that keeps only its method
// and path keeps only its origin and path whatever the request. The
// peer's address is dropped where the request keeps no address of the
// caller's, or the span's own URL names a route that keeps none.
function scrubURLAttributes(data: SpanData, rules: RequestRules): SpanData {
  let own = spanRequest(data);
  let pathOnly = rules.methodAndPathOnly || keepsMethodAndPathOnly(own);
  let noAddress = pathOnly || rules.noAddress || keepsNoAddress(own);
  let scrubbed: SpanData = {};
  for (let [name, value] of Object.entries(data)) {
    if (noAddress && addressAttributes.includes(name)) {
      continue;
    } else if (typeof value !== 'string') {
      scrubbed[name] = scrubbedStrings(value);
    } else if (fullURLAttributes.includes(name)) {
      let parsed = parseURL(value);
      scrubbed[name] = pathOnly
        ? parsed
          ? `${parsed.origin}${parsed.pathname}`
          : withPathOnly(value)
        : withTokenMasked(value);
    } else if (pathAndQueryAttributes.includes(name)) {
      scrubbed[name] = pathOnly
        ? withPathOnly(value)
        : pathAndQueryWithTokenMasked(value);
    } else if (queryAttributes.includes(name)) {
      if (!pathOnly) {
        scrubbed[name] = queryAttributeWithTokenMasked(value);
      }
    } else if (fragmentAttributes.includes(name)) {
      if (!pathOnly) {
        scrubbed[name] = value;
      }
    } else {
      scrubbed[name] = scrubbedStrings(value);
    }
  }
  return scrubbed;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// The request log's lines that name the incoming request (`httpLogging` in
// `middleware/index.ts`): `<-- METHOD accept URL…` as it starts, and
// `--> METHOD accept URL: status…` as it finishes, just before the debug
// header line. An event raised after the response finishes carries no request
// context, so these lines are what tell the route of the breadcrumbs after
// them. The caller writes the `Accept` header, which can hold a URL of its
// own, so the request's URL is the last one that whitespace comes before and
// the status, job tag, correlation tag or end of line follows. The request's
// URL holds no whitespace, and neither do the tags after it.
const requestLogLineURL =
  /^(?:<--|-->) .*\s(https?:\/\/\S+?)(?=: \d{3}(?: |$)| \[job: | corr=|$)/;

function requestNamedBy(breadcrumb: Breadcrumb): SentryRequestData | undefined {
  let match =
    typeof breadcrumb.message === 'string'
      ? requestLogLineURL.exec(breadcrumb.message)
      : null;
  return match ? { url: match[1] } : undefined;
}

// An outgoing request's breadcrumb records its URL under the same attribute
// names a span does. A breadcrumb of a request that keeps no address of the
// caller's (by the event's request, or by the request log line before it) has
// the address headers' values masked wherever a header dump names them.
function scrubBreadcrumbs(
  breadcrumbs: Breadcrumb[],
  rules: RequestRules,
): Breadcrumb[] {
  let noAddress = rules.noAddress;
  return breadcrumbs.map((breadcrumb) => {
    let named = requestNamedBy(breadcrumb);
    if (named) {
      noAddress = rules.noAddress || keepsNoAddress(named);
    }
    let scrubbed: Breadcrumb = {
      ...breadcrumb,
      ...(breadcrumb.message !== undefined
        ? { message: scrubbedStrings(breadcrumb.message) as string }
        : {}),
      ...(breadcrumb.data !== undefined
        ? {
            data: isPlainObject(breadcrumb.data)
              ? scrubURLAttributes(breadcrumb.data, rules)
              : scrubbedStrings(breadcrumb.data),
          }
        : {}),
    };
    return noAddress
      ? (withEveryString(scrubbed, withAddressHeadersMasked) as Breadcrumb)
      : scrubbed;
  });
}

// A transaction's spans: the trace context holds the root span's data, and
// `spans` each child's.
function scrubSpans(
  event: { contexts?: TraceContexts; spans?: SpanJSON[] },
  rules: RequestRules,
): void {
  let trace = event.contexts?.trace;
  if (trace?.data) {
    trace.data = scrubURLAttributes(trace.data, rules);
  }
  if (Array.isArray(event.spans)) {
    event.spans = event.spans.map((span) =>
      span.data
        ? { ...span, data: scrubURLAttributes(span.data, rules) }
        : span,
    );
  }
}

// Sentry `beforeSend` / `beforeSendTransaction` hook.
export function scrubRequestTelemetry<
  E extends {
    request?: SentryRequestData;
    breadcrumbs?: Breadcrumb[];
    contexts?: TraceContexts;
    spans?: SpanJSON[];
  },
>(event: E): E {
  let request = event.request;
  // A transaction need not carry the request: its root span records it.
  let rootSpanData = event.contexts?.trace?.data;
  let described =
    request ??
    (rootSpanData !== undefined ? spanRequest(rootSpanData) : undefined);
  let rules: RequestRules = {
    methodAndPathOnly:
      described !== undefined && keepsMethodAndPathOnly(described),
    noAddress: described !== undefined && keepsNoAddress(described),
  };
  if (Array.isArray(event.breadcrumbs)) {
    (event as { breadcrumbs?: Breadcrumb[] }).breadcrumbs = scrubBreadcrumbs(
      event.breadcrumbs,
      rules,
    );
  }
  scrubSpans(event, rules);
  if (request) {
    let parsed = parseURL(request.url);
    (event as { request?: SentryRequestData }).request = rules.methodAndPathOnly
      ? {
          ...(request.method ? { method: request.method } : {}),
          ...(parsed ? { url: `${parsed.origin}${parsed.pathname}` } : {}),
        }
      : withoutCredentials(request, rules.noAddress, keepsNoBody(request));
  }
  return withEveryString(event, withOAuthProviderSecretsLabeled) as E;
}
