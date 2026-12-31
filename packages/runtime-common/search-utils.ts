import { jsonNestsDeeperThan } from './json-validation.ts';
import { logger } from './log.ts';
import { ensureTrailingSlash } from './paths.ts';
import type { Query } from './query.ts';
import type { RequestTimings } from './request-timings.ts';
import { SupportedMimeType } from './router.ts';
import { isDefinitionNotReadyError } from './search-bounds.ts';
import type { PrerenderedHtmlFormat } from './prerendered-html-format.ts';
import type { DefinitionReadScope } from './definition-lookup.ts';
import type { CrossRealmReader } from './realm-index-query-engine.ts';
import type { AnonymousCaller } from './anonymous-admission.ts';
import type { LinkStrategy } from '@cardstack/base/operations';

export type SearchRequestErrorCode =
  | 'missing-realms'
  | 'invalid-json'
  | 'unsupported-method'
  | 'invalid-query'
  | 'invalid-render'
  | 'invalid-prerendered-html-format';

export class SearchRequestError extends Error {
  code: SearchRequestErrorCode;

  constructor(code: SearchRequestErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'SearchRequestError';
  }
}

export function parseRealmsParam(url: URL): string[] {
  return url.searchParams
    .getAll('realms')
    .flatMap((value) => value.split(','))
    .map((realm) => realm.trim())
    .filter(Boolean)
    .map((realm) => ensureTrailingSlash(realm));
}

export async function parseSearchRequestPayload(
  request: Request,
): Promise<unknown> {
  let method = resolveSearchRequestMethod(request);
  if (method !== 'QUERY') {
    throw new SearchRequestError('unsupported-method', 'method must be QUERY');
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch (e: any) {
    throw new SearchRequestError(
      'invalid-json',
      `Request body is not valid JSON: ${e?.message ?? e}`,
    );
  }
  // Every reader of the body after this recurses through it, most of them
  // before the query is validated, so its depth is bounded here.
  if (jsonNestsDeeperThan(payload, MAX_SEARCH_PAYLOAD_DEPTH)) {
    throw new SearchRequestError(
      'invalid-query',
      `Request body may nest at most ${MAX_SEARCH_PAYLOAD_DEPTH} levels deep`,
    );
  }
  return payload;
}

// The deepest a search request's body may nest. A filter at
// `MAX_FILTER_DEPTH` spends at most two levels of the body on each of its
// levels, an `any` or `every` being an array of objects, which leaves the rest
// for the field values it compares.
export const MAX_SEARCH_PAYLOAD_DEPTH = 64;

// The parts of a VirtualNetwork `registeredRealmURL` reads.
interface RealmURLNetwork {
  isRegisteredPrefix(reference: string): boolean;
  toURL(reference: string): URL;
  mapURL(
    url: string,
    direction: 'virtual-to-real' | 'real-to-virtual',
  ): URL | undefined;
}

// The URL a realm server registers a realm under, for a realm a federated
// request names. A federated request may name a realm by its registered
// prefix (`@cardstack/catalog/`), by the URL it is registered under, or by the
// URL it is served from: the server's URL mappings run from each realm's
// registered `--fromUrl` to the URL it is served at, so mapping a served URL
// back names the realm it registered (the base realm is registered under
// `https://cardstack.com/base/` and served elsewhere). Anything else comes
// back unchanged, so an unknown realm is still reported as the caller named it.
export function registeredRealmURL(
  virtualNetwork: RealmURLNetwork,
  realm: string,
): string {
  let href = virtualNetwork.isRegisteredPrefix(realm)
    ? virtualNetwork.toURL(realm).href
    : realm;
  if (!href.startsWith('http://') && !href.startsWith('https://')) {
    return href;
  }
  return virtualNetwork.mapURL(href, 'real-to-virtual')?.href ?? href;
}

// `canonicalize`, when given, rewrites each realm to the form the caller keys
// realms by (see `registeredRealmURL`); the list is then deduped, first
// spelling first, so a realm named twice is searched once.
export function parseRealmsFromPayload(
  payload: unknown,
  canonicalize?: (realm: string) => string,
): string[] {
  let payloadRecord =
    payload && typeof payload === 'object'
      ? (payload as Record<string, unknown>)
      : {};
  if (
    !('realms' in payloadRecord) ||
    (Array.isArray(payloadRecord.realms) &&
      payloadRecord.realms
        .map((realm) => (typeof realm === 'string' ? realm.trim() : realm))
        .filter(Boolean).length == 0)
  ) {
    throw new SearchRequestError(
      'missing-realms',
      'realms must be supplied in request body',
    );
  }
  let realmsValue = payloadRecord.realms;
  if (
    !Array.isArray(realmsValue) ||
    !realmsValue.every((realm) => typeof realm === 'string')
  ) {
    throw new SearchRequestError(
      'missing-realms',
      'realms must be an array of strings',
    );
  }
  let realmList = realmsValue
    .map((realm) => realm.trim())
    .filter(Boolean)
    .map((realm) => ensureTrailingSlash(realm));
  if (!canonicalize) {
    return realmList;
  }
  return [...new Set(realmList.map((realm) => canonicalize(realm)))];
}

export async function parseRealmsFromRequest(
  request: Request,
): Promise<string[]> {
  let payload = await parseSearchRequestPayload(request);
  return parseRealmsFromPayload(payload);
}

export function resolveSearchRequestMethod(request: Request): string {
  let method = request.method.toUpperCase();
  if (method === 'POST') {
    // used for tests, supertest does not support HTTP QUERY
    let override = request.headers.get('x-http-method-override');
    if (override && override.toUpperCase() === 'QUERY') {
      return 'QUERY';
    }
  }
  return method;
}

// Shared opts contract for the federated-search path, kept in one place so
// SearchableRealm.search, searchRealms, and Realm.search can't drift —
// dropping a field here (e.g. priority) silently breaks the threading from
// the realm-server handler down to searchCards.
export type SearchOpts = {
  cacheOnlyDefinitions?: boolean;
  // Prerender searches set this so `searchCardsUncoalesced` skips the
  // `loadLinks` relationship-assembly pass entirely (the host re-resolves
  // every result from card+source and reads only `data[].id`). Live /
  // external callers leave it unset and receive fully-assembled documents.
  omitIncluded?: boolean;
  // How much of each result's link graph the response carries, in the
  // vocabulary an operation declares one in. Absent is `full`, the whole
  // closure. `ids` answers each result's relationships and side-loads none of
  // their targets, leaving the consumer to fetch the cards it displays; `none`
  // answers each result's card with no relationship data at all.
  //
  // The endpoint settles it from its two sources — the link-shape policy,
  // which asks for `ids` when the realm-server is shedding load, and the
  // declaration of a named query — through `effectiveLinkStrategy`, so it is
  // always the narrower of the two.
  links?: LinkStrategy;
  // Prerendered formats every row is served data-only for: the rows carry no
  // markup for them, and a consumer renders those rows from their data. Set
  // from the `html` declaration of a named query, and never on a render's own
  // search, which keeps every format's markup. Absent or empty, every format's
  // markup is served.
  unshareableFormats?: PrerenderedHtmlFormat[];
  // The caller isn't signed in, so a realm with a host URL serves each row's
  // markup from the copy rendered as such a visitor (see
  // `publicly-readable-prerender.ts`).
  publiclyReadablePrerender?: boolean;
  priority?: number;
  // Correlation id minted by the client — a prerendering host stamps
  // `x-boxel-logging-correlation-id` on its `_federated-search` fetch, and so
  // does a live browser whose client-telemetry instrument is armed — and read
  // back out by the request handler into opts. When present, `searchRealms`
  // instruments the server-side search pipeline and emits one
  // `realm:search-timing` line keyed by this id, so a client-observed
  // slow search can be joined to where the realm-server spent the time.
  loggingCorrelationId?: string;
  // Per-request wall-clock collector. `searchRealms` creates it when a
  // `loggingCorrelationId` is present and threads it down through `Realm.search` →
  // `searchCards` → `loadLinks` so each post-SQL stage stamps its
  // elapsed time. Callers never supply this directly.
  timings?: RequestTimings;
  // Restrict the result set to this subset of card URLs. The query engine
  // applies it as a SQL `i.url IN (...)` filter, so it must reach the engine
  // opts — not only the cache key — for the subset to actually narrow results.
  cardUrls?: string[];
  // Cooperative-cancellation signal for the per-request time budget. When the
  // search handler cuts an over-budget live search off, this aborts so the
  // engine's `loadLinks` fan-out stops promptly instead of running to
  // completion. Threaded the same way as `timings`.
  signal?: AbortSignal;
  // The read scope the search's definition lookups share with the caller's
  // other searches (see `DefinitionReadScope`). A search without one makes
  // its own. Read by `Realm.searchEntries` alone.
  definitionReadScope?: DefinitionReadScope;
  // Counts the matches only when the page comes back full (see
  // `QueryOptions.totalFromShortPage`). Read by `Realm.searchEntries` alone.
  totalFromShortPage?: true;
  // Who the results are served to, and what fires when a result's links or
  // query fields were read from another realm as them. Read by
  // `Realm.searchEntries` alone (see `CrossRealmReader`).
  crossRealmReader?: CrossRealmReader;
  onCrossRealmRead?: () => void;
  // The caller isn't signed in and reaches this realm only through its
  // policy, which admitted their search as this caller. The results then
  // side-load only the linked cards of this realm they may read and whose
  // code they may load, and a query field is answered with their own search's
  // rows (ADR 062 §1.5). Read by `Realm.searchEntries` alone, for the one
  // realm it admitted them to.
  anonymousVisitor?: AnonymousCaller;
  // The caller reaches this realm only through its policy, signed in or not,
  // so the results carry no `ownRealm` link to its config (ADR 077 §1.6).
  // Read by `Realm.searchEntries` alone, for the one realm whose policy
  // scoped the search.
  withholdOwnRealmConfig?: true;
};

// Indirection so a host integration test can deterministically capture
// the emitted timing line: loglevel rebinds a logger's methods on every
// `setLevel`, so a test that monkeypatches a direct logger handle would
// race the next `logger('realm:search-timing')` call. A settable sink
// sidesteps that. Defaults to the `realm:search-timing` logger.
let searchTimingSink: ((line: string) => void) | undefined;
let searchTimingLog: ReturnType<typeof logger> | undefined;
export function setSearchTimingSinkForTests(
  sink: ((line: string) => void) | undefined,
): void {
  searchTimingSink = sink;
}
export function emitSearchTiming(line: string): void {
  if (searchTimingSink) {
    searchTimingSink(line);
    return;
  }
  // Lazy: a module-load `logger()` call races the circular import that
  // installs the logger factory. First emission happens well after boot.
  (searchTimingLog ??= logger('realm:search-timing')).info(line);
}

// Shared fan-out for the federated search runners. Filters out dead realms,
// runs each surviving realm's search concurrently, logs (never throws on) a
// per-realm failure so one realm can't sink the whole federation, and returns
// the fulfilled docs in input order for the caller to merge. A runner supplies
// which per-realm method to call, how to label a failure, and which merge to
// apply; the settle semantics, input ordering, and per-realm error isolation
// are identical across runners and live here.
//
// A caller that reports a count must compare the docs returned against the
// realms it asked for: a realm that fails is dropped from this result rather
// than raised, so the shortfall is visible only in the arithmetic.
export async function fanOutRealmSearch<R extends { url?: string }, Doc>(
  realms: Array<R | null | undefined>,
  query: Query,
  call: (realm: R) => Promise<Doc>,
  describeFailure: (label: string, queryLabel: string) => string,
): Promise<Doc[]> {
  let realmEntries = realms
    .filter((realm): realm is R => Boolean(realm))
    .map((realm) => ({
      realm,
      label: realm.url ? String(realm.url) : undefined,
    }));
  let searchPromises = realmEntries.map(({ realm }) =>
    Promise.resolve().then(() => call(realm)),
  );
  let results = await Promise.allSettled(searchPromises);
  let queryLabel = '[unserializable query]';
  try {
    queryLabel = JSON.stringify(query);
  } catch {
    // ignore stringify errors, fallback label already set
  }
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      let label = realmEntries[index]?.label ?? `index ${index}`;
      console.error(describeFailure(label, queryLabel), result.reason);
    }
  });
  // No realm answered and a definition is what stopped them: the request as a
  // whole is the retryable refusal, not an empty merge.
  if (results.length > 0 && results.every((r) => r.status === 'rejected')) {
    let unavailable = results.find(
      (r) => r.status === 'rejected' && isDefinitionNotReadyError(r.reason),
    ) as PromiseRejectedResult | undefined;
    if (unavailable) {
      throw unavailable.reason;
    }
  }
  return results.flatMap((result) =>
    result.status === 'fulfilled' ? [result.value] : [],
  );
}

export type SearchErrorBody = {
  errors: { status: string; title: string; message: string; code?: string }[];
};

// `code` and `title` name a refusal the client acts on rather than a query it
// should fix (a 503 `definition-not-ready`); a query error leaves both unset.
export function buildSearchErrorBody(
  message: string,
  status = 400,
  opts: { code?: string; title?: string } = {},
): SearchErrorBody {
  return {
    errors: [
      {
        status: String(status),
        title: opts.title ?? 'Invalid Query',
        message,
        ...(opts.code ? { code: opts.code } : {}),
      },
    ],
  };
}

// The headers of a search refusal. `retryAfterSeconds` sets `Retry-After`, for
// a refusal the caller should retry (a 503 `definition-not-ready`).
export function searchErrorHeaders(
  retryAfterSeconds?: number,
): Record<string, string> {
  return {
    'content-type': SupportedMimeType.CardJson,
    ...(retryAfterSeconds !== undefined
      ? { 'Retry-After': String(retryAfterSeconds) }
      : {}),
  };
}

export function buildSearchErrorResponse(
  message: string,
  status = 400,
  opts: { code?: string; title?: string; retryAfterSeconds?: number } = {},
): Response {
  return new Response(
    JSON.stringify(buildSearchErrorBody(message, status, opts)),
    { status, headers: searchErrorHeaders(opts.retryAfterSeconds) },
  );
}
