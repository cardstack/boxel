import { getReasonPhrase } from 'http-status-codes';
import status from 'statuses';
import { createResponse } from './create-response.ts';
import type { RequestContext } from './realm.ts';
import type { SearchResultError } from './realm-index-query-engine.ts';

export interface ErrorDetails {
  status?: number;
  title?: string;
  responseText?: string;
  detail?: string;
  id?: string | null;
  source?: {
    pointer?: string;
    header?: string;
    parameter?: string;
  };
}

export interface SerializedError {
  message: string;
  status: number;
  title?: string;
  id?: string | null;
  source?: ErrorDetails['source'];
  additionalErrors: any[] | null;
  isCardError?: true;
  deps?: string[];
  stack?: string;
  // Structured render-timeout diagnostics (e.g. launchMs, waits,
  // renderStage, queryLoadsInFlight). The source of truth is the
  // `boxel_index.diagnostics` column; the IndexWriter copies
  // the payload onto this field when persisting an error row so the
  // existing UI read path (formattedError → CardErrorJSONAPI.meta.
  // diagnostics) continues to work unchanged.
  diagnostics?: Record<string, unknown>;
  // Set when the failure describes the visit's own request — it aborted or
  // errored before any response document existed — rather than a verdict
  // about the content. A `prerendered_html` error row carrying this marker
  // is eligible for the reconcile sweep's bounded retry lane, unlike a
  // deterministic render error.
  visitRequestFailure?: true;
  // Set by the prerender server on the error of a render that ran out of
  // time ("Render timed-out after N ms"). Typed, so classification never
  // reads the message (`isTransientRenderError`).
  renderTimeout?: true;
  // Set by the prerender server on the error of a render whose tab's renderer
  // process exited before it finished: out of memory, or killed by the
  // prerender server's renderer memory guard.
  rendererCrashed?: true;
  // Set by the index and prerendered-html writers on a transient failure they
  // stored as the row's error because the row had no good content to keep. It
  // counts like any error: the card shows as errored at once, never invisible.
  noGoodRowToKeep?: true;
  // How many consecutive `visitRequestFailure` rows this URL has recorded,
  // maintained by the prerendered-html writer: incremented while each
  // successive write carries the marker, cleared whenever a render
  // succeeds (the error row is simply replaced). The reconcile sweep stops
  // retrying once this reaches its cap, making the row terminal so a
  // persistently failing visit cannot keep consuming its realm's prerender
  // affinity lane.
  consecutiveVisitFailures?: number;
  // How many renders of a module in a row have failed to finish (a render
  // timeout, a fetch that failed at the network layer, or a 502/503/504 from
  // the prerender path), maintained by the definition cache on the module's
  // error row: incremented while each successive render fails that way, and
  // gone once the row is replaced by anything else. Past
  // `TRANSIENT_MODULE_FAILURE_LIMIT` the row is read as an ordinary module
  // error rather than a transient one.
  consecutiveTransientFailures?: number;
  // Set on the 404 a realm returns for an instance whose source file is on
  // disk but which the index has no row for yet. The reference is sound and
  // resolves once the indexing pass that the write kicked off lands, so a
  // consumer holds a placeholder and waits for the realm's index event
  // instead of committing to a broken reference.
  awaitingIndex?: true;
  // Set when a render failed because a fetch it made returned a gateway or
  // network failure — a balancer 502/503/504, a connection reset, or a body
  // that is not the content type the request asked for — rather than because
  // the card is broken. Stamped only at the fetch boundary that met the
  // failure (the render route's card-document fetch guard, and
  // `CardError.fromFetchResponse` for a gateway status), or by the prerender
  // server on a module render whose error carries Chrome's network-failure
  // message. Never inferred from status: a card-originated failure can carry a
  // gateway status too (a render timeout is a 504), so the marker, not the
  // number, is what tells a network event apart from the card. The prerender
  // classifier withholds a row whose failure carries this instead of latching
  // the transient failure as the card's verdict.
  gatewayFailure?: true;
  // Set when a request was refused because the session it carried had expired
  // or been revoked (a 401 that says so): in both cases the session is over, and
  // a new one is accepted. It describes the session, not the resource. Stamped
  // only where the response is read (`CardError.fromFetchResponse`), never
  // inferred from a 401, which a realm also answers a reader it refuses.
  sessionExpired?: true;
  // Set when a file's extract couldn't read the file: the request met a 5xx, a
  // 404 or a network failure, or its body broke off. It describes the read, not
  // the file, whose type and attributes stay unknown until a read succeeds.
  // Stamped only by the extract that made the read, never inferred from a
  // status.
  fileReadFailure?: true;
}

// What a card's data read reports about its failed render: the error's
// identity, and nothing the prerender pipeline keeps for its own use. The
// stored error document also carries the failing render's dependency list,
// its timing diagnostics and its retry bookkeeping. Each retry of a failing
// render rewrites the bookkeeping, so reporting the whole document would
// change the response, and its validator, on every retry of the same failure.
export type RenderErrorSummary = Pick<
  SerializedError,
  'status' | 'title' | 'message' | 'stack'
>;

export function renderErrorSummary(error: SerializedError): RenderErrorSummary {
  return {
    status: error.status,
    message: error.message,
    ...(error.title !== undefined ? { title: error.title } : {}),
    ...(error.stack !== undefined ? { stack: error.stack } : {}),
  };
}

// A persisted error document: the `SerializedError` plus the index metadata
// that rode with the row that failed. Stored in the `error_doc` column and
// carried on the wire by anything that stands in for a card/module/file that
// failed to render or index.
export interface ErrorEntry {
  type: 'instance-error' | 'module-error' | 'file-error';
  error: SerializedError;
  types?: string[];
  searchData?: Record<string, any>;
  cardType?: string;
}

// HTTP statuses a load balancer or proxy returns when it, not the upstream,
// is the thing that failed: the upstream was unreachable, timed out, or
// answered unintelligibly. A fetch that came back with one of these met the
// network between the caller and the realm, not a broken resource. Used at the
// fetch boundary — the render route's card-document guard and
// `CardError.fromFetchResponse` — to recognize such a failure and stamp it
// with the `gatewayFailure` marker the prerender classifier withholds on. It
// is deliberately not used to classify a persisted error after the fact: the
// same status can originate from a card render, so classification keys on the
// marker rather than re-deriving intent from the number. (A render timeout is
// a 504 too; `isTransientRenderError` recognizes it by its `renderTimeout`
// marker.)
export const GATEWAY_ERROR_STATUSES = [502, 503, 504];

export function isGatewayFailureStatus(status: unknown): boolean {
  return typeof status === 'number' && GATEWAY_ERROR_STATUSES.includes(status);
}

// A render error that records the render failing to finish rather than a
// verdict about the card, read from its markers: a render that ran out of time
// (`renderTimeout`, stamped by the prerender server) or whose renderer process
// exited (`rendererCrashed`, likewise), a visit whose prerender
// request aborted, met a 5xx from the prerender path or lost its connection
// before any response existed (`visitRequestFailure`, which the visit loops
// stamp on a rejection the prerender client marked with
// `markVisitRequestFailure`), a fetch that met a gateway or network failure
// (`gatewayFailure`), one refused because the render's own session had
// expired or been revoked (`sessionExpired`), or a file extract that couldn't
// read the file (`fileReadFailure`). The render twin of
// `isTransientModuleError` (definition-lookup.ts). Never keyed on a bare
// status, which a card render can produce for its own reasons. A genuine
// render error (a template that throws, a 500 from the card) is not transient.
//
// The writers keep a row's last good content over such a failure, record it
// in diagnostics, and let the reconcile sweep retry it with backoff up to
// `TRANSIENT_RENDER_FAILURE_RETRY_CAP` times; past the cap the stale row stays
// and `_indexing-errors` lists it. With no good content to keep, the failure
// is stored as the row's error at once (`noGoodRowToKeep`).
export function isTransientRenderError(
  error: SerializedError | null | undefined,
): boolean {
  if (!error) {
    return false;
  }
  return (
    error.renderTimeout === true ||
    error.rendererCrashed === true ||
    error.visitRequestFailure === true ||
    error.gatewayFailure === true ||
    error.sessionExpired === true ||
    error.fileReadFailure === true ||
    isLegacyRenderTimeout(error) ||
    isLegacySessionExpiry(error)
  );
}

// LEGACY READER, delete once no stored row predates the `renderTimeout`
// marker: a render timeout recorded before the prerender server stamped it,
// recognized by its title or message. Mirrored in `transientRenderErrorSQL`.
function isLegacyRenderTimeout(error: SerializedError): boolean {
  return (
    error.title === RENDER_TIMEOUT_TITLE ||
    (typeof error.message === 'string' &&
      error.message.startsWith(RENDER_TIMEOUT_MESSAGE_PREFIX))
  );
}

// LEGACY READER, delete once no stored row holds such a refusal without the
// `sessionExpired` marker (a revocation's row can be newer than the marker): a
// refusal of the render's expired or revoked session recorded without
// `CardError.fromFetchResponse` stamping it, recognized by its status and the
// realm's wording at the end of its message. Only a render's own session can
// be refused in these words, so it is never the card's error. Mirrored in
// `transientRenderErrorSQL`.
function isLegacySessionExpiry(error: SerializedError): boolean {
  let { status, message } = error;
  return (
    status === 401 &&
    typeof message === 'string' &&
    SESSION_OVER_REFUSALS.some((refusal) => message.endsWith(`: ${refusal}`))
  );
}

// The refusals that say a session is over: `TokenExpired` and `SessionRevoked`
// of `AuthenticationErrorMessages`, repeated because router.ts imports this
// module.
const SESSION_OVER_REFUSALS = ['Token expired', 'Session revoked'];

export const RENDER_TIMEOUT_TITLE = 'Render timeout';
// The prerender server's message for a render timeout:
// `Render timed-out after ${timeoutMs} ms`.
export const RENDER_TIMEOUT_MESSAGE_PREFIX = 'Render timed-out after ';

// How many times the reconcile sweep re-renders (or re-indexes) a row whose
// render failed transiently, after the failure itself. Retry n waits
// `transientRenderRetryBackoffMs(n)` after the last attempt (5, 10, 20
// minutes), long enough for an overloaded prerender service to drain. The
// sweep's transient lane runs every minute, so a retry starts within about a
// minute of falling due. A row whose run of failed renders passes the cap keeps
// its stale content; `_indexing-errors` reports it
// (`transientRenderRetriesExhausted`).
export const TRANSIENT_RENDER_FAILURE_RETRY_CAP = 3;
export const TRANSIENT_RENDER_FAILURE_RETRY_BASE_MS = 5 * 60 * 1000;

// How long after a row's `failedRenders`-th failed attempt its next retry
// falls due. Mirrored in SQL by the reconcile sweep's due test.
export function transientRenderRetryBackoffMs(failedRenders: number): number {
  return (
    TRANSIENT_RENDER_FAILURE_RETRY_BASE_MS * 2 ** Math.max(failedRenders - 1, 0)
  );
}

// Whether a failed attempt at a row continues the row's run of transient
// failures (and so counts toward its cap) or starts a new run with retries of
// its own. A run is the failure plus the sweep's retries of it, and the sweep
// retries only a row whose run is within the cap, once its retry is due. So an
// attempt continues the prior run only when that run still had a retry left and
// the retry was due. One that comes earlier, or after the retries ran out, was
// made for its own reason: an edit, a change to something the card depends on,
// a reindex. A card whose render always times out still converges, since the
// sweep never retries a row past the cap.
//
// The prior run's failed attempts include the sweep's retries that died
// without writing the row, and its last attempt is the latest of those, as the
// sweep counts them (`unwrittenTransientAttempts`). "Due" allows
// `TRANSIENT_RENDER_RETRY_CLOCK_SLACK_MS`, so a worker clock that runs behind
// the database clock the sweep measures with still counts the sweep's retry as
// one; an attempt earlier than that is not the retry.
export const TRANSIENT_RENDER_RETRY_CLOCK_SLACK_MS = 60 * 1000;
export function continuesTransientRenderRun(
  prior: { failedRenders: unknown; attemptedAt: unknown } | undefined,
  now: number,
): boolean {
  let failedRenders = Number(prior?.failedRenders);
  let attemptedAt = Number(prior?.attemptedAt);
  if (
    !Number.isFinite(failedRenders) ||
    failedRenders < 1 ||
    failedRenders > TRANSIENT_RENDER_FAILURE_RETRY_CAP ||
    !Number.isFinite(attemptedAt)
  ) {
    return false;
  }
  return (
    now - attemptedAt >=
    transientRenderRetryBackoffMs(failedRenders) -
      TRANSIENT_RENDER_RETRY_CLOCK_SLACK_MS
  );
}

// Whether a row's run of transient failures (its diagnostics'
// `transientRenderFailureRenders`, the failure plus each failed retry) has
// used up its retries.
export function transientRenderRetriesExhausted(
  failedRenders: number | null | undefined,
): boolean {
  return (failedRenders ?? 0) > TRANSIENT_RENDER_FAILURE_RETRY_CAP;
}

// Marks an error a prerender request rejected with as a transient failure of
// the request rather than a verdict about the file: it aborted, met a 5xx (or a
// draining server) on the prerender path after its retries, or lost its
// connection. The prerender client stamps it where it knows the cause. A
// request refused for its own reasons (a 4xx, an unreadable response) is not
// marked, and its error is recorded like any other. The visit loops stamp a
// marked error's doc `visitRequestFailure`. Returns the error for rethrowing.
const VISIT_REQUEST_FAILURE = Symbol.for('boxel.visitRequestFailure');
export function markVisitRequestFailure<T>(err: T): T {
  if (err && typeof err === 'object') {
    (err as Record<symbol, unknown>)[VISIT_REQUEST_FAILURE] = true;
  }
  return err;
}
export function isVisitRequestFailure(err: unknown): boolean {
  return Boolean(
    err &&
    typeof err === 'object' &&
    (err as Record<symbol, unknown>)[VISIT_REQUEST_FAILURE],
  );
}

// `isTransientRenderError` over a stored `error_doc`, for SQL: `alias` is a
// `prerendered_html` or `boxel_index` row. Text comparisons only, so it reads
// the same on Postgres (`->>` answers text) and SQLite (`->>` answers the
// JSON scalar, which the casts turn into text: `true` reads as '1').
// COALESCEd so a doc without these keys reads as not transient, never as
// NULL: a NULL here would drop a genuine error from a `NOT EXISTS` gate.
export function transientRenderErrorSQL(alias: string): string {
  let doc = `${alias}.error_doc`;
  let flag = (key: string) =>
    `CAST(${doc} ->> '${key}' AS TEXT) IN ('true', '1')`;
  return `COALESCE((${flag('renderTimeout')} OR ${flag('rendererCrashed')} OR ${flag('visitRequestFailure')} OR ${flag('gatewayFailure')} OR ${flag('sessionExpired')} OR ${flag('fileReadFailure')} OR ${
    // LEGACY READER (see `isLegacyRenderTimeout`): delete with it.
    `${doc} ->> 'title' = '${RENDER_TIMEOUT_TITLE}' OR ${doc} ->> 'message' LIKE '${RENDER_TIMEOUT_MESSAGE_PREFIX}%'`
  } OR ${
    // LEGACY READER (see `isLegacySessionExpiry`): delete with it.
    `(CAST(${doc} ->> 'status' AS TEXT) = '401' AND (${SESSION_OVER_REFUSALS.map(
      (refusal) => `${doc} ->> 'message' LIKE '%: ${refusal}'`,
    ).join(' OR ')}))`
  }), FALSE)`;
}

// A stored render error the liveness and search gates ignore: a transient
// failure stored as the row's error without `noGoodRowToKeep`. The writers never store one that way (they
// withhold a transient failure, or store it with `noGoodRowToKeep` when there
// is no good row to keep, and that one counts), so such a row is legacy data,
// and the reconcile sweep re-renders it.
//
// A `visitRequestFailure` error is the exception, and still counts: a visit
// loop that recorded one without the transient verdict marked every rejected
// prerender request, a refused request and an unreadable response included, so
// the marker does not say the failure was transient. The sweep re-renders it
// once as well, after its own lane's retries.
export function ungatedRenderErrorSQL(alias: string): string {
  let flag = (key: string) =>
    `COALESCE(CAST(${alias}.error_doc ->> '${key}' AS TEXT) IN ('true', '1'), FALSE)`;
  return `(${transientRenderErrorSQL(alias)} AND NOT ${flag('noGoodRowToKeep')} AND NOT ${flag('visitRequestFailure')})`;
}

// Postgres `jsonb` containers store child offsets in 28 bits, so a
// single jsonb array's elements must total < 256 MiB — a format-level
// constraint baked into jsonb, not a column setting we can raise.
// `clampSerializedError` is the chokepoint that guarantees an
// error_doc never reaches that ceiling on the upsert path.
//
// In normal operation it is a pure pass-through: if the doc already
// serializes under `ERROR_DOC_MAX_BYTES` we hand the input back
// unchanged. Only when over budget do we progressively shed
// structure, in this order, stopping as soon as we fit:
//
//   1. truncate each `additionalErrors[i].stack` to ~64 KiB
//   2. truncate the top-level `stack` to ~64 KiB
//   3. truncate each `additionalErrors[i].message` to ~16 KiB
//   4. collapse nested `additionalErrors` of inherited entries
//      (drop only the second level of nesting)
//   5. cap the array length to MAX_ADDITIONAL_ERRORS, with a
//      sentinel entry recording how many were omitted
//   6. drop `additionalErrors` entirely with a sentinel — last
//      resort, only reached if even one entry's scalars overflow
//   7. aggressively shrink the top-level `stack`/`message` if even
//      the bare envelope is still too big
//
// The budget is set to 8 MiB: 32× under the jsonb limit, plenty of
// debug headroom for healthy errors, and small enough to leave room
// for the rest of the row (`pristine_doc` / `search_doc` etc.).
// Postgres rejects the NUL character (`22P05`) and unpaired UTF-16
// surrogate halves inside a `jsonb` value's text. A single such code
// point — e.g. raw binary folded into an error message — aborts the
// whole upsert batch, so `sanitizeForJsonb` replaces them before write.
/* eslint-disable no-control-regex -- matching the NUL control character is the whole point */
const JSONB_ILLEGAL_CODE_POINTS =
  /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
/* eslint-enable no-control-regex */

export function sanitizeForJsonb<T>(value: T): T {
  if (typeof value === 'string') {
    return value.replace(JSONB_ILLEGAL_CODE_POINTS, '\uFFFD') as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeForJsonb(item)) as unknown as T;
  }
  if (value !== null && typeof value === 'object') {
    let result: Record<string, unknown> = {};
    for (let [key, val] of Object.entries(value)) {
      result[sanitizeForJsonb(key)] = sanitizeForJsonb(val);
    }
    return result as T;
  }
  return value;
}

export const ERROR_DOC_MAX_BYTES = 8 * 1024 * 1024;
export const ERROR_DOC_MAX_ADDITIONAL_ERRORS = 200;
const ENTRY_STACK_BUDGET = 64 * 1024;
const ENTRY_MESSAGE_BUDGET = 16 * 1024;

function clampString(s: string, maxBytes: number): string {
  // Per-character clamp — UTF-16 code units are a close-enough proxy
  // for byte budgeting at this scale. The goal is "stay under 256 MB
  // of jsonb", not byte-exact.
  if (s.length <= maxBytes) return s;
  let suffix = ' …[truncated]';
  return s.slice(0, Math.max(0, maxBytes - suffix.length)) + suffix;
}

function jsonByteSize(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

export function clampSerializedError(error: SerializedError): SerializedError {
  if (jsonByteSize(error) <= ERROR_DOC_MAX_BYTES) {
    return error;
  }

  // Deep-copy so the input remains untouched. JSON round-trip is
  // safe here because SerializedError is already a JSON-shape value
  // (it is what we persist into a jsonb column).
  let working: SerializedError = JSON.parse(JSON.stringify(error));

  let entries = (): any[] | null =>
    Array.isArray(working.additionalErrors) ? working.additionalErrors : null;

  // Capture once up front so the omitted-sentinel messages emitted by
  // steps 5 and 6 can report the *original* count even after step 5
  // has already replaced the array with a (preserved + sentinel)
  // shorter form.
  let originalAdditionalCount = entries()?.length ?? 0;

  // 1. Per-entry stacks.
  let arr = entries();
  if (arr) {
    for (let entry of arr) {
      if (typeof entry?.stack === 'string') {
        entry.stack = clampString(entry.stack, ENTRY_STACK_BUDGET);
      }
    }
  }
  if (jsonByteSize(working) <= ERROR_DOC_MAX_BYTES) return working;

  // 2. Top-level stack.
  if (typeof working.stack === 'string') {
    working.stack = clampString(working.stack, ENTRY_STACK_BUDGET);
  }
  if (jsonByteSize(working) <= ERROR_DOC_MAX_BYTES) return working;

  // 3. Per-entry messages.
  arr = entries();
  if (arr) {
    for (let entry of arr) {
      if (typeof entry?.message === 'string') {
        entry.message = clampString(entry.message, ENTRY_MESSAGE_BUDGET);
      }
    }
  }
  if (jsonByteSize(working) <= ERROR_DOC_MAX_BYTES) return working;

  // 4. Collapse nested additionalErrors on inherited entries — only
  //    the second level of nesting is dropped, not the parent's
  //    flat list of contributors.
  arr = entries();
  if (arr) {
    for (let entry of arr) {
      if (
        Array.isArray(entry?.additionalErrors) &&
        entry.additionalErrors.length > 0
      ) {
        entry.additionalErrors = null;
      }
    }
  }
  if (jsonByteSize(working) <= ERROR_DOC_MAX_BYTES) return working;

  // 5. Cap entry count. The final array length is exactly
  //    ERROR_DOC_MAX_ADDITIONAL_ERRORS — `MAX - 1` real entries plus
  //    one sentinel summarising the rest — so the constant name and
  //    the resulting array length agree.
  arr = entries();
  if (arr && arr.length > ERROR_DOC_MAX_ADDITIONAL_ERRORS) {
    let preservedCount = Math.max(ERROR_DOC_MAX_ADDITIONAL_ERRORS - 1, 0);
    working.additionalErrors =
      preservedCount > 0
        ? [
            ...arr.slice(0, preservedCount),
            omittedSentinel(originalAdditionalCount - preservedCount),
          ]
        : [omittedSentinel(originalAdditionalCount - preservedCount)];
  }
  if (jsonByteSize(working) <= ERROR_DOC_MAX_BYTES) return working;

  // 6. Drop additionalErrors entirely. The sentinel reports the
  //    original count regardless of how many entries step 5 left
  //    behind.
  working.additionalErrors =
    originalAdditionalCount > 0
      ? [omittedSentinel(originalAdditionalCount)]
      : null;
  if (jsonByteSize(working) <= ERROR_DOC_MAX_BYTES) return working;

  // 7. Aggressively shrink the envelope itself.
  if (typeof working.stack === 'string') {
    working.stack = clampString(working.stack, 1024);
  }
  working.message = clampString(working.message ?? '', 1024);
  return working;
}

function omittedSentinel(count: number): {
  status: number;
  title: string;
  message: string;
  additionalErrors: null;
} {
  return {
    status: 500,
    title: 'Errors omitted',
    message: `${count} additional error${
      count === 1 ? '' : 's'
    } omitted to satisfy error_doc size budget`,
    additionalErrors: null,
  };
}

// Identity used to dedupe error documents when folding one into another —
// two documents describing the same failure (same target, message, status)
// are the same error even if one rode in via a different path.
function errorDocIdentity(error: {
  id?: string | null;
  message?: string;
  status?: number;
}): string {
  return JSON.stringify({
    id: error.id ?? null,
    message: error.message ?? null,
    status: error.status ?? null,
  });
}

// Fold `secondary`'s error detail into `primary` without changing which
// document is authoritative: `primary` keeps its message / status / stack
// (the reader-facing text), and `secondary`'s detail is added to
// `primary.additionalErrors` so a dependency error only one document captured
// survives. `secondary`'s own top-level error is added as a flat entry (its
// nested `additionalErrors` are spread in alongside rather than nested), and
// `deps` are unioned. Entries are deduped by (id, message, status).
export function mergeErrorDetail(
  primary: SerializedError,
  secondary: SerializedError,
): SerializedError {
  let merged = Array.isArray(primary.additionalErrors)
    ? [...primary.additionalErrors]
    : [];
  let seen = new Set<string>([
    errorDocIdentity(primary),
    ...merged.map(errorDocIdentity),
  ]);
  let candidates = [
    { ...secondary, additionalErrors: null },
    ...(Array.isArray(secondary.additionalErrors)
      ? secondary.additionalErrors
      : []),
  ];
  for (let candidate of candidates) {
    let key = errorDocIdentity(candidate);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(candidate);
    }
  }
  let deps =
    primary.deps || secondary.deps
      ? [...new Set([...(primary.deps ?? []), ...(secondary.deps ?? [])])]
      : undefined;
  return {
    ...primary,
    additionalErrors: merged.length > 0 ? merged : null,
    ...(deps ? { deps } : {}),
  };
}

// Combine two error documents for the same indexed entry, using their index
// generation as the authority. A higher generation is more recent, so it wins
// outright: the lower-generation document may be stale — the dependency graph
// it recorded may have changed since. At the same generation neither
// supersedes the other (e.g. the two prerender visits of a single indexing
// job): keep `a` as the authoritative envelope and fold `b`'s detail into it
// via `mergeErrorDetail`.
export function mergeErrorsByGeneration(
  a: SerializedError,
  aGeneration: number,
  b: SerializedError,
  bGeneration: number,
): SerializedError {
  if (aGeneration > bGeneration) {
    return a;
  }
  if (bGeneration > aGeneration) {
    return b;
  }
  return mergeErrorDetail(a, b);
}

export interface CardErrorJSONAPI {
  id?: string; // 404 errors won't necessarily have an id
  status: number;
  title: string;
  message: string;
  realm: string | undefined;
  // Mirrors `SerializedError['awaitingIndex']`: the realm holds this
  // instance's source but has not indexed it yet, so this 404 is a wait
  // rather than an absence.
  awaitingIndex?: true;
  meta: {
    lastKnownGoodHtml: string | null;
    cardTitle: string | null;
    scopedCssUrls: string[];
    stack: string | null;
    // The realm's index row for this card records the error, so it is the
    // card's own failure to index rather than a read that failed for another
    // reason, such as permissions or the network.
    indexError?: true;
    isCreationError?: true;
    responseHeaders?: { [header: string]: string };
    remoteId?: string;
    // CS-10872: structured prerender-timeout diagnostics carried over
    // from the persisted error document so the in-UI error banner can
    // surface launchMs/waits/renderStage/in-flight loads without
    // operators having to hit the DB. Absent for non-timeout errors.
    diagnostics?: Record<string, unknown>;
  };
  additionalErrors?: (CardError | SearchResultError['error'] | Error)[] | null;
}

export interface CardErrorsJSONAPI {
  errors: CardErrorJSONAPI[];
}

export function formattedError(
  url: string | undefined,
  error: any,
  err?: CardError | Partial<CardErrorJSONAPI>,
): CardErrorsJSONAPI {
  if (isCardError(err)) {
    let cardError;
    let meta: CardErrorJSONAPI['meta'] | undefined;
    let message: string | undefined;
    let additionalError = err.additionalErrors?.[0];

    let remoteId = err?.id;

    if (additionalError && 'errorDetail' in additionalError) {
      cardError = additionalError.errorDetail;
      let { lastKnownGoodHtml, scopedCssUrls, cardTitle } = additionalError;
      let diagnostics =
        (cardError as any)?.diagnostics ?? (err as any)?.diagnostics;
      meta = {
        lastKnownGoodHtml,
        scopedCssUrls,
        stack: cardError.stack ?? err.stack ?? error?.stack ?? null,
        cardTitle,
        ...(remoteId ? { remoteId } : {}),
        ...(diagnostics && typeof diagnostics === 'object'
          ? { diagnostics }
          : {}),
      };
    } else if (isCardError(additionalError)) {
      cardError = additionalError;
    } else {
      message = additionalError?.message;
      cardError = err;
    }

    remoteId = remoteId ?? cardError?.id;

    return {
      errors: [
        {
          id: url,
          message: message ?? cardError.message,
          status: cardError.status,
          title:
            cardError.title ??
            status.message[cardError.status] ??
            cardError.message,
          realm: error?.responseHeaders?.get('X-Boxel-Realm-Url'),
          ...(cardError.awaitingIndex || err.awaitingIndex
            ? { awaitingIndex: true as const }
            : {}),
          meta:
            meta ??
            (() => {
              let diagnostics =
                (cardError as any)?.diagnostics ?? (err as any)?.diagnostics;
              return {
                lastKnownGoodHtml: null,
                scopedCssUrls: [],
                stack: cardError.stack ?? err.stack ?? error?.stack ?? null,
                cardTitle: null,
                ...(cardError.id ? { isCreationError: true } : {}),
                ...(remoteId ? { remoteId } : {}),
                ...(diagnostics && typeof diagnostics === 'object'
                  ? { diagnostics }
                  : {}),
              };
            })(),
          additionalErrors:
            cardError.additionalErrors as CardErrorJSONAPI['additionalErrors'],
        },
      ],
    };
  }

  let responseHeaders = error.responseHeaders
    ? Object.fromEntries<string>(error.responseHeaders.entries())
    : undefined;

  let errorStatus = err?.status ?? error.status;
  let errorMessage =
    err?.message ??
    (errorStatus
      ? `Received HTTP ${errorStatus} from server ${
          error.responseText ?? ''
        }`.trim()
      : error.message);

  return {
    errors: [
      {
        id: url,
        status: errorStatus ?? 500,
        title: err?.title ?? status.message[errorStatus] ?? errorMessage,
        message: errorMessage,
        realm: err?.realm ?? error.responseHeaders?.get('X-Boxel-Realm-Url'),
        ...(err?.awaitingIndex || error?.awaitingIndex
          ? { awaitingIndex: true as const }
          : {}),
        meta:
          err?.meta ??
          (() => {
            let diagnostics = (error as any)?.diagnostics;
            return {
              lastKnownGoodHtml: null,
              scopedCssUrls: [],
              stack: error.stack ?? null,
              cardTitle: null,
              ...(err?.id ? { isCreationError: true } : {}),
              ...(responseHeaders ? { responseHeaders } : {}),
              ...(err?.id ? { remoteId: err.id } : {}),
              ...(diagnostics && typeof diagnostics === 'object'
                ? { diagnostics }
                : {}),
            };
          })(),
      },
    ],
  };
}

// The refusal of a session that expired or was revoked, when a response says
// that: as a realm words it (plain text) or as the realm server does
// (`{"errors":["Token expired"]}`).
function sessionOverRefusal(text: string, json: any): string | undefined {
  return SESSION_OVER_REFUSALS.find(
    (refusal) =>
      text === refusal ||
      (Array.isArray(json?.errors) && json.errors[0] === refusal),
  );
}

export class CardError extends Error implements SerializedError {
  message: string;
  status: number;
  title?: string;
  id?: string | null;
  source?: ErrorDetails['source'];
  responseText?: string;
  isCardError: true = true;
  additionalErrors:
    | (CardError | SearchResultError['error'] | Error | CardErrorJSONAPI)[]
    | null = null;
  deps?: string[];
  awaitingIndex?: true;
  gatewayFailure?: true;
  sessionExpired?: true;
  fileReadFailure?: true;
  // Structured detail about what the error concerns, for a caller that acts on
  // it rather than reading the message.
  meta?: Record<string, unknown>;

  constructor(
    message: string,
    { status, title, source, responseText, id }: ErrorDetails = {},
  ) {
    super(message);
    this.id = id || null;
    this.message = message;
    this.status = status || 500;
    this.title = title || getReasonPhrase(this.status);
    this.responseText = responseText;
    this.source = source;
  }
  toJSON() {
    return {
      id: this.id,
      title: this.title,
      message: this.message,
      code: this.status,
      status: this.status,
      source: this.source,
      stack: this.stack,
    };
  }

  static fromSerializableError(err: any): any {
    if (!err || typeof err !== 'object' || !isCardError(err)) {
      return err;
    }
    let result = new CardError(err.message, {
      status: err.status,
      title: err.title,
      source: err.source,
      id: err.id,
    });
    result.stack = err.stack;
    if (err.awaitingIndex) {
      result.awaitingIndex = true;
    }
    if (err.gatewayFailure) {
      result.gatewayFailure = true;
    }
    if (err.sessionExpired) {
      result.sessionExpired = true;
    }
    if (err.additionalErrors) {
      result.additionalErrors = err.additionalErrors.map((inner) =>
        CardError.fromSerializableError(inner),
      );
    }
    return result;
  }

  static fromCardErrorJsonAPI(
    errorJSONAPI: CardErrorJSONAPI,
    url?: string,
    httpStatus?: number,
  ) {
    let error = CardError.fromSerializableError(errorJSONAPI);
    if (url && httpStatus != null && [404, 406].includes(httpStatus)) {
      error.deps = [url];
    }
    error.stack = errorJSONAPI.meta.stack;

    return error;
  }

  static async fromFetchResponse(
    url: string,
    response: Response,
  ): Promise<CardError> {
    if (!response.ok) {
      let text = await response.text();
      let maybeErrorJSON: any;
      try {
        maybeErrorJSON = text ? JSON.parse(text) : undefined;
      } catch (err) {
        /* it's ok if we can't parse it*/
      }
      // A gateway status is the network between us and the realm failing, not
      // the fetched resource being broken — mark it so a render that met it
      // withholds the failure rather than latching it as the card's verdict.
      // Stamped here, at the boundary that actually saw the status, so the
      // downstream classifier keys on the marker and never re-infers intent
      // from a number a card render can also produce.
      let gatewayFailure = isGatewayFailureStatus(response.status);
      let sessionOver =
        response.status === 401
          ? sessionOverRefusal(text, maybeErrorJSON)
          : undefined;
      if (sessionOver) {
        let error = new CardError(`unable to fetch ${url}: ${sessionOver}`, {
          id: url,
          title: response.statusText,
          status: response.status,
          responseText: text,
        });
        error.sessionExpired = true;
        return error;
      }
      // TODO probably we should refactor this--i don't think our errors follow
      // this shape anymore
      if (
        maybeErrorJSON &&
        typeof maybeErrorJSON === 'object' &&
        'errors' in maybeErrorJSON &&
        Array.isArray(maybeErrorJSON.errors) &&
        maybeErrorJSON.errors.length > 0
      ) {
        let error = CardError.fromSerializableError(maybeErrorJSON.errors[0]);
        if ([404, 406].includes(response.status)) {
          error.deps = [response.url];
        }
        if (gatewayFailure) {
          error.gatewayFailure = true;
        }

        return error;
      }
      let error = new CardError(
        `unable to fetch ${url}${!maybeErrorJSON ? ': ' + text : ''}`,
        {
          id: url,
          title: response.statusText,
          status: response.status,
          responseText: text,
        },
      );
      // 406 errors matter to us because in the scenario were you are depending on a
      // module that is depending on another module, like a -> b -> c. if module c
      // doesn't exist then module b is in an error state. when module a asks for
      // module b, we return an error code, 406, meaning that we know about module b,
      // but we can't give it to you because it is in an error state.
      if ([404, 406].includes(response.status)) {
        error.deps = [response.url];
      }
      if (gatewayFailure) {
        error.gatewayFailure = true;
      }
      return error;
    }
    throw new CardError(
      `tried to create a card error from a successful fetch response from ${url}, status ${
        response.status
      }, with body: ${await response.text()}`,
    );
  }
}

// The import map (host network.ts) resolves every `@cardstack/boxel-icons/<name>`
// import to `<iconsURL>/@cardstack/boxel-icons/v1/icons/<name>.js`. This path
// segment is the same in every environment (local http-server, per-slug
// Traefik host, and the production CDN), so a path match is a reliable,
// config-free way to recognize an icon module from inside runtime-common.
const BOXEL_ICONS_MODULE_PATH = '/@cardstack/boxel-icons/v1/icons/';

// A missing icon key returns 403 from the production S3-backed CDN (the bucket
// withholds `s3:ListBucket` from the public principal, so absent keys 403
// instead of 404) and 404 from the local http-server. Either way it means the
// named icon does not exist. Translate that into a message that points the user
// at the real fix — correcting the import — instead of surfacing the raw S3
// AccessDenied XML. Returns undefined when `moduleHref`/`status` are not a
// missing-icon fetch, so callers fall back to their normal error handling.
export function iconNotFoundMessage(
  moduleHref: string,
  status: number,
): string | undefined {
  if (status !== 403 && status !== 404) {
    return undefined;
  }
  let pathname: string;
  try {
    pathname = new URL(moduleHref).pathname;
  } catch {
    return undefined;
  }
  let index = pathname.indexOf(BOXEL_ICONS_MODULE_PATH);
  if (index === -1) {
    return undefined;
  }
  let rest = pathname.slice(index + BOXEL_ICONS_MODULE_PATH.length);
  if (!rest.endsWith('.js')) {
    return undefined;
  }
  let iconName = rest.slice(0, -'.js'.length);
  if (!iconName) {
    return undefined;
  }
  return `Icon "${iconName}" was not found in @cardstack/boxel-icons. Check the import path against the available icons.`;
}

export function isCardErrorJSONAPI(err: any): err is CardErrorJSONAPI {
  return (
    err != null &&
    typeof err === 'object' &&
    err.status &&
    err.title &&
    err.meta
  );
}

export function isCardError(err: any): err is CardError {
  return err != null && typeof err === 'object' && err.isCardError;
}

export function printCompilerError(err: any) {
  if (isAcceptableError(err)) {
    return String(err);
  }

  return `${err.message}\n\n${err.stack}`;
}

function isAcceptableError(err: any) {
  return err.isCardstackError || err.code === 'BABEL_PARSE_ERROR';
}

export function serializableError(err: any): any {
  if (!err || typeof err !== 'object' || !isCardError(err)) {
    // rely on the best-effort serialization that we'll get from, for example,
    // "pg" as it puts this object into jsonb
    return err;
  }

  let result = Object.assign({}, err, {
    stack: err.stack,
    message: err.message,
  });
  result.additionalErrors =
    result.additionalErrors?.map((inner) => serializableError(inner)) ?? null;
  return result;
}

// Coerce an arbitrary thrown / serialized value into a non-empty
// human-readable string. Used to guarantee the `message` of an
// instance-/file-/module-error row carries enough text to debug.
// Order of preference:
//   1. err.message (if a non-empty string)
//   2. err.title (if a non-empty string)
//   3. err.stack first line (if available)
//   4. For object-shaped errors, String(err) — but only if it's not
//      the useless default Object.prototype.toString output. A class
//      with a custom toString() (or some host-provided error wrapper)
//      may surface real failure text here even when message/title/
//      stack are absent. The "[object Object]" / "[object …]" output
//      from the default toString is filtered out: it carries no
//      diagnostic value, and the placeholder (which names the URL)
//      is strictly more informative.
//   5. For primitives, String(err) (numbers, booleans, symbols).
//   6. the supplied placeholder
export function coerceErrorMessage(err: unknown, placeholder: string): string {
  let candidates: unknown[] = [];
  if (err != null && typeof err === 'object') {
    candidates.push(
      (err as { message?: unknown }).message,
      (err as { title?: unknown }).title,
    );
    let stack = (err as { stack?: unknown }).stack;
    if (typeof stack === 'string') {
      let firstLine = stack.split('\n', 1)[0]?.trim();
      if (firstLine) {
        candidates.push(firstLine);
      }
    }
    let stringified: string;
    try {
      stringified = String(err);
    } catch {
      stringified = '';
    }
    if (stringified && !/^\[object [^\]]*\]$/.test(stringified)) {
      candidates.push(stringified);
    }
  } else if (typeof err === 'string') {
    candidates.push(err);
  } else if (err !== undefined && err !== null) {
    candidates.push(String(err));
  }
  for (let candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate;
    }
  }
  return placeholder;
}

// Render an unknown error as a single log-safe string. Passing an Error (or any
// object) as a console argument serializes to "[object Object]" in
// text-captured console output (e.g. CI test logs), and `JSON.stringify` of an
// Error yields "{}" because its `message`/`stack` are non-enumerable — both
// drop the stack, which is the detail that localizes a transient failure.
// Prefer the stack for Errors, a JSON dump for plain / JSON:API error objects,
// and fall back to `coerceErrorMessage` for everything else.
export function stringifyErrorForLog(err: unknown): string {
  if (err instanceof Error) {
    return err.stack ?? `${err.name}: ${err.message}`;
  }
  if (err != null && typeof err === 'object') {
    try {
      let json = JSON.stringify(err);
      if (json && json !== '{}') {
        return json;
      }
    } catch {
      // not serializable (e.g. circular references) — fall through
    }
  }
  return coerceErrorMessage(err, '(no error detail available)');
}

// The frames Node's event loop puts at the bottom of a stack name what woke
// the code that threw: a tick-queue drain, a timer, or nothing at all when an
// I/O callback ran the microtasks directly. They say nothing about which code
// path raised the error, but they do differ between two paths that awaited
// different kinds of I/O. A response that must be identical for a card that
// exists and one that does not (see `Realm#cardWriteRefusalValue`) would otherwise
// differ by one of these frames, so they are left out of every error body.
const SCHEDULING_FRAME =
  /^\s*at .*\(node:internal\/(process\/task_queues|timers):\d+:\d+\)$/;

function withoutSchedulingFrames(stack: string): string {
  return stack
    .split('\n')
    .filter((line) => !SCHEDULING_FRAME.test(line))
    .join('\n');
}

export function responseWithError(
  error: CardError,
  requestContext: RequestContext,
): Response;
export function responseWithError(
  body: Record<string, any> | undefined,
  error: CardError,
  requestContext: RequestContext,
): Response;
export function responseWithError(
  bodyOrError: CardError | Record<string, any> | undefined,
  errorOrRequestContext: RequestContext | CardError,
  maybeRequestContext?: RequestContext,
): Response {
  let body: Record<string, any> | undefined;
  let error: CardError | undefined;
  let requestContext: RequestContext | undefined;
  if (bodyOrError instanceof CardError) {
    error = bodyOrError;
  } else {
    body = bodyOrError;
  }
  if (errorOrRequestContext instanceof CardError) {
    error = errorOrRequestContext;
  } else {
    requestContext = errorOrRequestContext;
  }
  if (maybeRequestContext) {
    requestContext = maybeRequestContext;
  }
  if (!error) {
    throw new Error(`Could not fashion error response, error is missing`);
  }
  if (!requestContext) {
    throw new Error(
      `Could not fashion error response, requestContext is missing`,
    );
  }
  let realmURL = requestContext.disclosure?.realmURL;
  let responseBody = body ? { ...body } : serializableError(error);
  if (typeof responseBody.stack === 'string') {
    responseBody.stack = withoutSchedulingFrames(responseBody.stack);
  }
  if (realmURL && responseBody.realm === undefined) {
    responseBody.realm = realmURL;
  }
  // A refusal that says when to come back — a 429 or a 503 carrying
  // `meta.retryAfterSeconds` — says it in the header a client reads, too.
  let retryAfterSeconds = error.meta?.retryAfterSeconds;
  let headers: Record<string, string> = { 'content-type': 'application/json' };
  if (
    (error.status === 429 || error.status === 503) &&
    typeof retryAfterSeconds === 'number'
  ) {
    headers['Retry-After'] = String(retryAfterSeconds);
  }
  return createResponse({
    body: JSON.stringify({ errors: [responseBody] }),
    init: {
      status: error.status,
      statusText: error.title,
      headers,
    },
    requestContext,
  });
}

export function unsupportedMediaType(
  request: Request,
  requestContext: RequestContext,
): Response {
  return responseWithError(
    new CardError(
      `request for ${request.url} can't be fulfilled for accept header ${request.headers.get('accept')}`,
      {
        status: 415,
      },
    ),
    requestContext,
  );
}

export function notFound(
  request: Request,
  requestContext: RequestContext,
  message = `Could not find ${request.url}`,
): Response {
  return responseWithError(
    new CardError(message, { status: 404, id: request.url }),
    requestContext,
  );
}

// The instance's source file is on the realm but the index — which is what
// card+json is served from — has no row for it yet. Still a 404, because there
// is no card document to hand back; the `awaitingIndex` marker is what tells
// the caller apart from `notFound`, so it can wait for the realm's index event
// rather than treat the reference as broken.
export function notIndexedYet(
  request: Request,
  requestContext: RequestContext,
  message = `${request.url} has not finished indexing`,
): Response {
  let error = new CardError(message, { status: 404, id: request.url });
  error.awaitingIndex = true;
  return responseWithError(error, requestContext);
}

export function notAcceptable(
  request: Request,
  requestContext: RequestContext,
  message = `No representation available for ${request.url} that matches accept header ${request.headers.get('accept')}`,
): Response {
  return responseWithError(
    new CardError(message, { status: 406, id: request.url }),
    requestContext,
  );
}

export function badRequest({
  message,
  requestContext,
  id,
  lid,
}: {
  message: string;
  requestContext: RequestContext;
  id?: string;
  lid?: string;
}): Response {
  return responseWithError(
    new CardError(message, {
      status: 400,
      ...(id ? { id } : {}),
      ...(lid ? { lid } : {}),
    }),
    requestContext,
  );
}

export function systemUnavailable(
  message: string,
  requestContext: RequestContext,
): Response {
  return responseWithError(
    new CardError(message, { status: 503 }),
    requestContext,
  );
}

export function systemError({
  requestContext,
  message,
  additionalError,
  body,
  id,
  lid,
  status: httpStatus = 500,
  meta,
}: {
  requestContext: RequestContext;
  message: string;
  additionalError?: CardError | Error;
  body?: Record<string, any>;
  id?: string;
  lid?: string;
  // Carried onto the error, so a `retryAfterSeconds` in it becomes the
  // response's `Retry-After` (see `responseWithError`).
  meta?: Record<string, unknown>;
  // HTTP status for the response. Defaults to 500; callers serving an
  // index error row pass the underlying error's status so a card whose
  // recorded failure is, say, an auth or validation error returns that
  // status rather than masquerading as a realm outage.
  status?: number;
}): Response {
  let err = new CardError(message, {
    status: httpStatus,
    // Supply a title explicitly so the CardError constructor never falls
    // back to `getReasonPhrase`, which throws for unregistered codes — a
    // mirrored upstream status (e.g. a proxied 520/499) would otherwise
    // turn the error response itself into an unhandled failure. The
    // `statuses` lookup returns undefined for unknown codes rather than
    // throwing, and we backstop that with a generic phrase.
    title: status.message[httpStatus] || `HTTP ${httpStatus}`,
    ...(id ? { id } : {}),
    ...(lid ? { lid } : {}),
  });
  if (additionalError) {
    err.additionalErrors = [additionalError];
  }
  if (meta) {
    err.meta = meta;
  }
  return responseWithError(body, err, requestContext);
}
