import { MAX_RUN_SECONDS } from '@cardstack/runtime-common/automation-declaration';
import { AUTOMATION_TAB_GRACE_MS } from '@cardstack/runtime-common/automation-run-command';

export const PRERENDER_SERVER_STATUS_HEADER = 'X-Boxel-Prerender-Server-Status';
export const PRERENDER_SERVER_STATUS_DRAINING = 'draining';
// Set on a 5xx that reports one request's failure on a server that is itself
// fine (a render whose tab lost its renderer process). The manager passes such
// a response through instead of pruning the server, as it does any other 5xx.
export const PRERENDER_SERVER_STATUS_HEALTHY = 'healthy';
export const PRERENDER_SERVER_DRAINING_STATUS_CODE = 410;

// Opaque token for the current host shell: a truncated hash of the host app's
// index.html as the realm server fetches it from its host-app URL, before the
// per-request config rewrite `serve-index` applies when serving that HTML. The
// realm server reports the token to the manager at boot and again from the
// post-deployment hook (POST /host-shell); the manager echoes the latest value
// on every heartbeat response via this header.
//
// A prerender server recycles its browser for any token that isn't the one it
// last warmed against — the first token it sees included, since a server that
// booted mid-deploy warmed against the outgoing shell and holds no baseline to
// compare against. The token only has to change when the host bundle changes;
// prerender servers treat it opaquely.
export const PRERENDER_HOST_SHELL_HASH_HEADER =
  'X-Boxel-Prerender-Host-Shell-Hash';

// The ordering position of the shell the header above names. The realm server
// claims it from `host_shell_generation` when it reports the token, and the
// manager echoes the pair on every heartbeat so a prerender server records a
// number alongside each token it adopts.
//
// The token alone cannot order two renders: it is a hash, so it answers "same
// shell?" and never "older shell?". A render carries the generation of the
// shell its page was warmed against onto the row it produces, which is what
// lets a repair pass select the rows a deploy left behind.
//
// Optional throughout. A manager that has been told no generation sends no
// header, and a prerender server that receives none records none — the token
// keeps working on its own, which is what keeps a rolling deploy of these two
// services from changing recycle behaviour.
export const PRERENDER_HOST_SHELL_GENERATION_HEADER =
  'X-Boxel-Prerender-Host-Shell-Generation';

// Read a host-shell generation off a header or a JSON body field. The value
// crosses a process boundary as text and is stamped onto a row, so anything
// that cannot order a render is discarded here rather than coerced.
//
// The accepted range is what a real generation can be, and both ends matter:
//
//   - Below 1 is not a generation. Zero is the seeded "no shell observed yet"
//     sentinel, and a real claim never returns it — the first transition takes
//     1. Letting it through would stamp rows with a number that reads as older
//     than everything and enlists them in every repair, and `?? null` at the
//     write site does not catch a zero.
//   - Above `INTEGER` cannot be stored. The column is `integer`, so a larger
//     value parses cleanly here and then fails at the write, turning a
//     malformed header into a failed index row.
//
// Deliberately not resting on the one producer that filters the sentinel
// upstream. This is the boundary every value crosses, and a guard that holds
// only because of its current caller is a guard that stops holding when a
// second one appears.
const MAX_HOST_SHELL_GENERATION = 2147483647;

export function parseHostShellGeneration(
  raw: string | number | null | undefined,
): number | undefined {
  if (raw === null || raw === undefined || raw === '') {
    return undefined;
  }
  let parsed = typeof raw === 'number' ? raw : Number(raw);
  if (
    !Number.isInteger(parsed) ||
    parsed < 1 ||
    parsed > MAX_HOST_SHELL_GENERATION
  ) {
    return undefined;
  }
  return parsed;
}

// CS-10872: correlates one client-initiated prerender call across
// remote-prerenderer → manager → prerender-server. The client assigns
// the ID on the first request; the manager and prerender-server echo
// it on both logs and response headers so operators can grep a single
// ID across all three processes when diagnosing an abort/timeout.
export const PRERENDER_REQUEST_ID_HEADER = 'x-boxel-prerender-request-id';

// CS-10872: sanitize an inbound `x-boxel-prerender-request-id`. The
// value gets echoed into log lines and response headers, so we want
// it tight enough that an attacker (or a buggy internal caller)
// can't inject CR/LF (Node fetch/http rejects these already, but be
// defensive), whitespace, or pathologically long strings that bloat
// every log line. A UUID v4 is the expected shape, and we accept
// anything in the UUID alphabet up to 64 chars; anything else
// returns null and callers mint a fresh UUID.
const REQUEST_ID_PATTERN = /^[0-9a-fA-F-]{1,64}$/;
export function sanitizePrerenderRequestId(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== 'string') return null;
  let trimmed = raw.trim();
  if (!trimmed) return null;
  return REQUEST_ID_PATTERN.test(trimmed) ? trimmed : null;
}

// Threads the indexing job's `<jobId>.<reservationId>` identifier from
// the worker through the prerender call chain (worker → manager →
// prerender-server). Any service that handles the request stamps
// `[job: J.R]` onto its `<--`/`-->` HTTP-log lines and the manager's
// `proxying`/`proxied` lines so a single job's prerender activity is
// greppable across services with the same `[job: J.R]` substring used
// in worker logs.
//
// CS-11115 Phase 2: the canonical definition now lives in runtime-
// common's prerender-headers.ts (as `X_BOXEL_JOB_ID_HEADER`) so the
// host SPA can import it without taking a realm-server dependency.
// Re-exported here under the legacy name so existing realm-server
// imports keep working unchanged.
export { X_BOXEL_JOB_ID_HEADER as PRERENDER_JOB_ID_HEADER } from '@cardstack/runtime-common';

// Worker-job priority of the request that triggered this prerender.
// Producer side stamps this header so any sub-`prerenderModule` the
// host fires during render inherits the originating priority instead
// of silently dropping to 0 — see prerender-headers.ts for the full
// chain rationale.
export {
  X_BOXEL_JOB_PRIORITY_HEADER as PRERENDER_JOB_PRIORITY_HEADER,
  sanitizeJobPriorityHeader,
} from '@cardstack/runtime-common';

// Stamped on the host's outbound _federated-search / _search calls
// when the host SPA detects it's running inside a prerender tab. The
// prerender server signals "you are in a prerender" by injecting
// `globalThis.__boxelRenderContext = true` via evaluateOnNewDocument
// before the host SPA boots. The host's realm-server fetch wrapper
// reads that flag and attaches this header to the request; the
// search handlers read it inbound and pass `cacheOnlyDefinitions:true`
// to searchCards, short-circuiting the recursive lookupDefinition
// fan-out in populateQueryFields that causes self-referential
// prerender deadlocks under parallel indexing.
//
// Defined in runtime-common's realm.ts as the single source of truth
// so the Realm class can read it without depending on realm-server.
// Re-exported here for the host fetch wrapper's import-locality.
export { DURING_PRERENDER_HEADER } from '@cardstack/runtime-common';

// Sanitize the inbound job-id header (`<digits>.<digits>` = job.id +
// reservation.id). Defined in runtime-common alongside
// `X_BOXEL_JOB_ID_HEADER` so the Realm class can normalize the identity
// without depending on realm-server; re-exported here for import-locality.
export { sanitizePrerenderJobId } from '@cardstack/runtime-common';

// Base timeout for a single prerender capture on the prerender server
// (DOM rendering + data loading inside the headless browser). A healthy
// render completes in well under 30s; 60s cleanly separates a genuine
// wedge from the slowest legitimate cards, and (with the request-timeout
// overhead below) fires the render-level timeout — and its hang
// diagnostics — before the request-level abort gives up on the render.
const DEFAULT_RENDER_TIMEOUT_MS = 60_000;
// Additional budget for request-level timeouts that wrap render work across
// process/network boundaries (manager proxying, serialization, retries, etc).
// Request timeout defaults are computed as:
//   render timeout + overhead
// so request-level aborts happen after render-level timeouts, not before.
const DEFAULT_RENDER_TIMEOUT_OVERHEAD_MS = 60_000;
// Global lower bound used when parsing timeout env vars so invalid/too-small
// values (0, negative, NaN) do not cause immediate aborts or tight retry loops.
const MIN_TIMEOUT_MS = 1_000;

function parseTimeoutMs(raw: string | undefined, fallback: number): number {
  let parsed = raw != null ? Number(raw) : NaN;
  if (!Number.isFinite(parsed)) {
    return Math.max(MIN_TIMEOUT_MS, fallback);
  }
  return Math.max(MIN_TIMEOUT_MS, parsed);
}

// How long Puppeteer waits for Chrome to answer any one DevTools protocol call
// before failing it. This is Puppeteer's own default, passed explicitly
// because a wait in a tab is bounded by it too: `waitForFunction` holds a
// single protocol call open until its predicate passes, so one wait can never
// outlast this, whatever `timeout` it is given. A wait that may run longer
// goes through `waitForFunctionUntil` (utils.ts).
export const BROWSER_PROTOCOL_TIMEOUT_MS = 180_000;

// How long a browser restart waits for Chrome to answer `Browser.getVersion`
// before treating it as hung and killing its process. The restart then closes
// every tab and context over CDP, and against a connected but hung browser each
// of those calls waits out `BROWSER_PROTOCOL_TIMEOUT_MS` in turn, so a pool of
// a dozen entries holds the restart for half an hour. A browser that is only
// busy answers `getVersion` from its UI thread in milliseconds.
export const BROWSER_RESTART_PROBE_TIMEOUT_MS = 5_000;

// Primary knob for prerender timeout behavior across layers.
export const prerenderRenderTimeoutMs = parseTimeoutMs(
  process.env.RENDER_TIMEOUT_MS,
  DEFAULT_RENDER_TIMEOUT_MS,
);

const defaultPrerenderRequestTimeoutMs =
  prerenderRenderTimeoutMs + DEFAULT_RENDER_TIMEOUT_OVERHEAD_MS;

export const prerenderRequestTimeoutMs = parseTimeoutMs(
  process.env.PRERENDER_REQUEST_TIMEOUT_MS,
  defaultPrerenderRequestTimeoutMs,
);

// Ceiling on the hang diagnostics a timed-out render gathers before it hands
// back its RenderError, counted from the moment the render timer fires. The
// render holds its tab lease for that whole window, and every capture in it
// talks to Chrome, so a renderer that has stopped answering CDP must not be
// able to stretch it: whatever has been captured when the budget runs out is
// what the error reports. Well inside the request-timeout overhead above, so
// the caller still gets the RenderError rather than a request-level abort.
// A hard CPU peg reports its debugger-pause outcome (and with it whether the
// browser answered a CDP session attach) about 17 s in, so a budget below
// that loses those signals on exactly the renders they exist for.
const DEFAULT_RENDER_TIMEOUT_DIAGNOSTICS_BUDGET_MS = 20_000;

// Read on every timeout rather than once at load, so a test can shrink it.
export function resolveRenderTimeoutDiagnosticsBudgetMs(): number {
  return parseTimeoutMs(
    process.env.RENDER_TIMEOUT_DIAGNOSTICS_BUDGET_MS,
    DEFAULT_RENDER_TIMEOUT_DIAGNOSTICS_BUDGET_MS,
  );
}

// How long an indexing batch on an affinity may go without starting a visit,
// with nothing of its in flight there, before the prerender server takes it
// for finished: its hold on the affinity is dropped (see
// `batch-ownership-gate.ts`) and its icon memo with it. One visit's whole
// request budget — within a live batch, visits follow one another with only
// the pass's own bookkeeping between them, so a gap that long means the batch
// has stopped visiting.
export const batchStaleAfterMs = prerenderRequestTimeoutMs;

export function resolvePrerenderManagerRequestTimeoutMs(): number {
  return parseTimeoutMs(
    process.env.PRERENDER_MANAGER_REQUEST_TIMEOUT_MS,
    prerenderRequestTimeoutMs,
  );
}

export function resolvePrerenderServerProxyTimeoutMs(): number {
  return parseTimeoutMs(
    process.env.PRERENDER_SERVER_TIMEOUT_MS,
    prerenderRequestTimeoutMs,
  );
}

// The longest a command may be given to run (`RunCommandArgs.timeoutMs`): an
// automation run's longest time limit, plus the time its tab is given past
// it to answer.
export const MAX_COMMAND_TIMEOUT_MS =
  MAX_RUN_SECONDS * 1000 + AUTOMATION_TAB_GRACE_MS;

// A command's own time limit, when it was given a valid one, held to
// `MAX_COMMAND_TIMEOUT_MS`.
export function commandTimeoutMs(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return undefined;
  }
  return Math.min(Math.ceil(raw), MAX_COMMAND_TIMEOUT_MS);
}

// The timeout a layer that carries a command request uses: its own, or the
// command's time limit plus the same overhead every request timeout carries
// past its render timeout, whichever is longer. So the tab's own timer fires
// first, and the layers around it hand back its answer.
export function commandRequestTimeoutMs(
  layerTimeoutMs: number,
  rawCommandTimeoutMs: unknown,
): number {
  let commandMs = commandTimeoutMs(rawCommandTimeoutMs);
  return commandMs === undefined
    ? layerTimeoutMs
    : Math.max(layerTimeoutMs, commandMs + DEFAULT_RENDER_TIMEOUT_OVERHEAD_MS);
}

// Whether any prerender server received this request before the manager
// answered it. The manager stamps this on every response it produces itself.
// `none` is the manager's guarantee that no prerender server saw the request,
// which is what makes the failure safe to retry even for a request that must
// not run twice; `delivered` — and an absent header, which reads the same way —
// means a server may have received it and acted on it.
export const PRERENDER_DISPATCH_HEADER = 'x-boxel-prerender-dispatch';
export const PRERENDER_DISPATCH_NONE = 'none';
export const PRERENDER_DISPATCH_DELIVERED = 'delivered';

// How far a failed prerender request may be retried.
//
// A render is a pure read of a card: repeating it costs time and nothing else,
// so any failure is worth another attempt. Running a command is not — it
// creates cards, matrix rooms and outbound calls, and the queue deliberately
// declines to collapse two identical invocations (see `dedupeKey` in
// runtime-common's `tasks/run-command.ts`), so a retry of an invocation whose
// outcome is unknown executes it a second time while the caller still sees a
// single call. Such a request is retried only on a failure that proves it
// never reached a prerender server.
export type PrerenderRetryPolicy = 'any-failure' | 'only-when-undelivered';

// Every endpoint that either retrying layer can address. Both take this as
// their path parameter, so the map below is exhaustive over it and a new
// endpoint does not compile until it has declared a policy — the alternative,
// defaulting an unlisted endpoint, makes forgetting to list one mean "retry
// everything", which is the single outcome this table exists to prevent.
export type PrerenderEndpoint =
  | 'prerender-module'
  | 'prerender-definition-icon'
  | 'prerender-visit'
  | 'prerender-capture'
  | 'run-command';

// The policy for each endpoint, read by both layers that retry — the client's
// per-request loop and the manager's failover across servers. They enforce
// different halves of the same guarantee, so an endpoint given one policy on
// one side and another on the other would keep retrying through the remaining
// half in silence; naming it once is what makes that impossible.
const RETRY_POLICY_BY_PATH: Record<PrerenderEndpoint, PrerenderRetryPolicy> = {
  'prerender-module': 'any-failure',
  'prerender-definition-icon': 'any-failure',
  'prerender-visit': 'any-failure',
  'prerender-capture': 'any-failure',
  'run-command': 'only-when-undelivered',
};

export function retryPolicyForPath(
  path: PrerenderEndpoint,
): PrerenderRetryPolicy {
  return RETRY_POLICY_BY_PATH[path];
}

// Network error codes that mean no connection to the peer was ever
// established, so the request cannot have been received, let alone acted on.
// A reset or a timeout proves nothing: either can land after the peer read the
// request and started work on it.
//
// Membership turns on the phase an error can be raised in, not on how it
// reads. Routing failures (`EHOSTUNREACH`, `ENETUNREACH`) are deliberately
// absent even though they usually do come from a failed `connect`: undici
// forwards a socket error raw from an established connection too, so a route
// that dies while the request is in flight surfaces under the same code as one
// that died before the SYN. `UND_ERR_CONNECT_TIMEOUT` is included because it
// carries the distinction itself — undici raises it only from the timer it
// clears once the socket connects, so it cannot describe a request that was
// already written.
const UNDELIVERED_ERROR_CODES = new Set([
  'ECONNREFUSED', // the peer refused the connection
  'ENOTFOUND', // DNS resolved to nothing
  'EAI_AGAIN', // DNS resolution failed
  'UND_ERR_CONNECT_TIMEOUT', // the connection was never established
]);

// Node's fetch wraps network errors in a TypeError carrying the underlying
// error in `cause`, so the code sits at either level.
export function isUndeliveredRequestError(err: unknown): boolean {
  let code =
    (err as { code?: unknown; cause?: { code?: unknown } })?.code ??
    (err as { cause?: { code?: unknown } })?.cause?.code;
  return typeof code === 'string' && UNDELIVERED_ERROR_CODES.has(code);
}
