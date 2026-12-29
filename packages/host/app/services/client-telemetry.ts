import { registerDestructor } from '@ember/destroyable';
import type Owner from '@ember/owner';
import Service, { service } from '@ember/service';

import { isTesting } from '@embroider/macros';

import {
  reportFromCaughtError,
  reportFromErrorEvent,
  reportFromRejectionEvent,
  type ClientErrorKind,
  type ErrorReport,
} from '@cardstack/secure-origin/telemetry/error-report.ts';
import { v4 as uuidv4 } from 'uuid';

import {
  X_BOXEL_LOGGING_CORRELATION_ID_HEADER,
  type FetcherMiddlewareHandler,
  type LooseCardResource,
} from '@cardstack/runtime-common';

import config from '@cardstack/host/config/environment';
import {
  now,
  isDocumentHidden,
  browserFamily,
  byteLength,
  supportedEntryTypes,
  nextTick,
  isRenderContext,
} from '@cardstack/host/lib/client-telemetry-env';
import {
  normalizeEndpoint,
  codeRefURL,
} from '@cardstack/host/lib/client-telemetry-labels';
import { queueTimeOf } from '@cardstack/host/lib/request-limiter';
import ToolCallTelemetry from '@cardstack/host/lib/tool-call-telemetry';

import type MatrixService from './matrix-service';
import type NetworkService from './network';
import type OperatorModeStateService from './operator-mode-state-service';
import type RealmServerService from './realm-server';
import type { SessionParticipant } from './session';
import type SessionService from './session';
import type StoreService from './store';

// ── Event schema ───────────────────────────────────────────────────────────
// These shapes are consumed verbatim by the realm-server ingest endpoint and
// the downstream dashboard. Field names are load-bearing — do not rename.

type TelemetryRealm = string | null;

interface BaseEvent {
  event_type: string;
  ts: number; // epoch ms
  realm?: TelemetryRealm;
}

export interface ServerRequestEvent extends BaseEvent {
  event_type: 'server-request';
  endpoint: string;
  method: string;
  status: number;
  duration_ms: number;
  resp_bytes: number;
  correlation_id: string | null;
  retried: boolean;
  realm: TelemetryRealm;
  // How long the request waited in the tab's request limiter before it was
  // sent, included in `duration_ms`. Absent when the limiter is off or the
  // request did not pass through it.
  queue_ms?: number;
  // How the realm-server's live-search cache served this response — `hit`,
  // `join` or `miss`. Only the federated-search endpoint publishes it, so it is
  // absent from every other event rather than carried as an empty value on
  // requests the cache has nothing to say about.
  search_cache?: string;
}

export interface DeserializeEvent extends BaseEvent {
  event_type: 'deserialize';
  duration_ms: number;
  doc_bytes: number;
  included_count: number;
  card_type: string | null;
  realm: TelemetryRealm;
}

export interface CardLoadEvent extends BaseEvent {
  event_type: 'card-load';
  card_id: string;
  realm: TelemetryRealm;
  loading_ms: number;
  settle_ms: number;
  num_loads: number;
  loaded_ids: string[];
  slowest_loads: Array<{ id: string; ms: number; outcome: 'ok' | 'error' }>;
}

export interface WedgeEvent extends BaseEvent {
  event_type: 'wedge';
  duration_ms: number;
  worst_gap_ms: number;
  blocked_ms: number;
  longtask_count: number;
  // Scalar summary of the worst blocking script, surfaced as flat fields so the
  // dashboard can group by the wedging frame — Loki's `| json` does not extract
  // elements of the nested `loaf_scripts` array. Empty when no LoAF attribution
  // is available (e.g. the longtask fallback).
  top_frame_function: string;
  top_frame_url: string;
  // Source character offset of the worst frame — with a source map this
  // resolves to a line/column even for minified builds, where the function
  // name alone is unusable.
  top_frame_char: number;
  top_frame_blocked_ms: number;
  // A readable multi-frame summary (worst few blocking scripts,
  // `fn @ url:char`) so the frame can be reasoned about beyond a single name.
  top_frames: string;
  loaf_scripts: Array<{
    source_url: string;
    function_name: string;
    char_position: number;
    invoker: string;
    blocking_duration_ms: number;
  }>;
  profiler_stacks?: Array<{ sample_ms: number; frames: string[] }>;
}

export interface RebuildEvent extends BaseEvent {
  event_type: 'rebuild';
  // What drove the rebuild: an incoming realm index event, or this tab's own
  // write re-establishing the graph at save time. A save of a loaded module in
  // a realm the store is subscribed to pays both — one rebuild per source.
  // Named rebuild_source, not source: the firelens log router wraps each
  // deployed log line in an envelope that carries its own `source` key, and
  // the dashboard's wrapper-unwrap parse extracts the wrapper's value first.
  // When the second parse hits the same key, Loki keeps the first extraction
  // and drops the event's — the `_extracted` suffix it appends for conflicts
  // with stream labels does not apply to parsed-vs-parsed conflicts — so a
  // field named `source` would be unreachable on deployed environments while
  // working against a local file tail, which has no wrapper.
  rebuild_source: 'realm-event' | 'write';
  duration_ms: number;
  trigger_modules: string[];
  // Scalar grouping key (the first trigger module) — the dashboard groups
  // rebuild cost by this, since `| json` does not extract array elements.
  trigger_module: string;
  // How many trigger modules the loader had loaded and the re-established
  // graph re-fetches. Meaningful on the realm-event source only; a
  // write-sourced rebuild does not measure module re-imports and reports 0.
  modules_refetched: number;
  cards_reloaded: number;
  // How many incremental events collapsed into this single rebuild. 1 for an
  // isolated change; >1 when a write burst arrived faster than a rebuild
  // completes and the events coalesced into one in-flight plus one pending
  // rebuild. Always 0 for a write-sourced rebuild, which no event drove.
  coalesced_events: number;
}

export interface RealmEvent extends BaseEvent {
  event_type: 'realm-event';
  realm: TelemetryRealm;
  index_type: 'incremental' | 'full';
  invalidations_count: number;
  invalidated_ids: string[];
  reloads_triggered: number;
  own_write: boolean;
  processing_ms: number;
  // The raw realm event as received, minus its invalidation list (already
  // tracked as invalidated_ids). No panel reads it, but `| json` flattens
  // nested objects, so its members are queryable as `event_args_*` labels as
  // well as on the raw line.
  event_args: Record<string, unknown>;
}

export interface KeepaliveEvent extends BaseEvent {
  event_type: 'keepalive';
  window_ms: number;
  max_gap_ms: number;
}

export interface ClientErrorEvent extends BaseEvent {
  event_type: 'client-error';
  // Which channel surfaced the failure: a `window` error event (an uncaught
  // throw), an unhandled promise rejection, or an error the app caught.
  kind: ClientErrorKind;
  message: string;
  // Low-cardinality grouping key: the message with the parts that vary per
  // occurrence — instance ids, uuids, hashes — collapsed to `*`. The dashboard
  // groups by this so one logical error is one row; `message` keeps the
  // verbatim text of the occurrence that opened the event.
  message_key: string;
  // The throw's own stack, newline-separated. The message the engine opens it
  // with is bounded separately from the frames, and frames are dropped from the
  // deep end, so the throw site survives the bound in every case where the
  // engine gave one. Read from the raw line — `| json` extracts it whole and it
  // is the field a diagnosis actually needs. Empty only when the throw carried
  // no error object to take a stack from.
  stack: string;
  // Scalar grouping key for where errors come from, mirroring the wedge event's
  // field of the same name. Empty when the stack names no function.
  top_frame_function: string;
  // Where it threw. Taken from the error event when it provides a location, and
  // otherwise parsed out of the stack's first frame, so a rejection — which
  // carries no location of its own — reports one too.
  source_url: string;
  line: number;
  col: number;
  // How many occurrences of this error this single event accounts for. A render
  // loop throwing the same error hundreds of times reports one event with a
  // count, so a storm cannot flood the flush budget; sum the field for the true
  // occurrence count.
  dedup_count: number;
  // 0 on an ordinary event, where dedup_count counts occurrences of the one
  // error this event describes. Nonzero on the shared slot a window falls back
  // to once its event budget is spent: the count then spans that many *distinct*
  // errors, of which the message and stack here are only a sample. Without this,
  // a folded group reads identically to a genuine loop.
  folded_signatures: number;
  realm: TelemetryRealm;
}

// One entry search the AI assistant made that was sent to a catalog realm:
// `realm.entries.search` in a run-realm-code script, or a search-entries tool
// call.
export interface CatalogSearchEvent extends BaseEvent {
  event_type: 'catalog-search';
  // The tool that searched: 'run-realm-code' or 'search-entries'.
  tool: string;
  // The query's full-text `matches` terms, space-separated. Empty for a
  // search by type alone.
  query_text: string;
  // The card type the query's filter names with `on` or `type`, as
  // `module#name`. Empty when it names none.
  query_type: string;
  // How many entries matched in the catalog realms searched, and how many of
  // the rows returned came from them. Realms searched beside the catalog are
  // not counted. Null when the search threw or a catalog realm did not
  // answer, and `total` is null when the answer gave no count per realm and a
  // realm other than a catalog was searched.
  total: number | null;
  returned: number | null;
  // Why the search failed: the message of the error it threw, that a catalog
  // realm did not answer, or that its answer was too large to return to the
  // script (which keeps the counts). Empty when it answered.
  error: string;
  // The workspace a run-realm-code script ran in. Null for a search-entries
  // call, which runs in none.
  realm: TelemetryRealm;
}

// A step of a tool call the assistant asked for, as this tab handled it (see
// lib/tool-call-telemetry.ts). The tab that recorded the step is the batch's
// `agent_id`; `call_agent_id` is the tab the call was addressed to.
export type ToolCallStep =
  | 'received'
  | 'waiting'
  | 'still-waiting'
  | 'validating'
  | 'started'
  | 'answered'
  | 'skipped';
// What a call waits on before it can start: an earlier drain pass, the room
// to finish processing, its message to reach its finalized state, or its own
// validation.
export type ToolCallWait =
  | 'queue'
  | 'room-processing'
  | 'message'
  | 'validation';
export type ToolCallSkipReason =
  // Addressed to another tab (another agent id).
  | 'another-tab'
  // ai-bot runs it itself.
  | 'run-by-ai-bot'
  | 'already-running'
  | 'already-run'
  | 'already-answered'
  | 'already-claimed'
  | 'no-name'
  // Valid, but waits for the user to run or approve it.
  | 'needs-approval'
  // The message never reached the room resource.
  | 'message-missing'
  // The room stayed busy processing, and the call is one the user runs by
  // hand, so it was left for them.
  | 'room-processing-stuck';

export interface ToolCallEvent extends BaseEvent {
  event_type: 'tool-call';
  step: ToolCallStep;
  tool_call_id: string;
  room_id: string;
  // The bot message carrying the call; null when the tab first heard of the
  // call as it ran or was answered.
  event_id: string | null;
  tool_name: string | null;
  call_agent_id: string | null;
  // Set on `waiting` and `still-waiting`.
  waiting_on: ToolCallWait | null;
  // Set on `skipped`.
  reason: ToolCallSkipReason | null;
  // Set on `answered`: the result's status.
  status: string | null;
  // Since this tab first saw the call; null when it first heard of it later.
  since_received_ms: number | null;
  // The call was in room history the tab replayed (see REPLAY_AGE_MS).
  replayed: boolean;
}

// The tab opened (telemetry started), was hidden or shown, or closed. A hidden
// tab's timers are throttled, so a wait in one can run far past its bound.
export interface TabEvent extends BaseEvent {
  event_type: 'tab';
  state: 'opened' | 'hidden' | 'shown' | 'closed';
}

export type TelemetryEvent =
  | ServerRequestEvent
  | DeserializeEvent
  | CardLoadEvent
  | WedgeEvent
  | RebuildEvent
  | RealmEvent
  | KeepaliveEvent
  | ClientErrorEvent
  | CatalogSearchEvent
  | ToolCallEvent
  | TabEvent;

// Distributive omit of `ts` — callers hand us the event minus its timestamp,
// which the service stamps as it enters the ring buffer.
type WithoutTs<T> = T extends unknown ? Omit<T, 'ts'> : never;
export type TelemetryEventInput = WithoutTs<TelemetryEvent>;

// ── Tunables ─────────────────────────────────────────────────────────────
const FLUSH_INTERVAL_MS = 1_000;
// A quiet tab still beacons its liveness on this cadence.
const KEEPALIVE_INTERVAL_MS = 25_000;
// Main-thread liveness probe; a callback arriving this late implies the thread
// was busy in between.
const HEARTBEAT_INTERVAL_MS = 100;
// A card-load window is abandoned if it hasn't settled within this long, so a
// single perpetually-in-flight load can't suppress all later card-load events.
const CARD_LOAD_WATCHDOG_MS = 30_000;
// A heartbeat gap this large or larger counts as a wedge: an incident-grade
// main-thread freeze, not the sub-second jank a keepalive's max_gap_ms already
// captures.
const WEDGE_GAP_MS = 10_000;
// A genuine freeze always leaves a LoAF/longtask entry, but that observer
// callback can be delivered a little after the heartbeat that detected the gap.
// Re-check for corroboration a few times across this grace window before
// concluding an uncorroborated gap was an OS sleep/suspend wake (which runs no
// task and so never corroborates, no matter how long we wait).
const WEDGE_CORROBORATION_GRACE_MS = 120;
const WEDGE_CORROBORATION_RETRIES = 2;
// Keep the buffer under the server's per-request event cap so a single flush
// never exceeds it; the flush also chunks by count and serialized-body size.
const MAX_BUFFERED_EVENTS = 400;
const MAX_EVENTS_PER_FLUSH = 400;
// `fetch(keepalive)` bodies share a ~64KB per-origin browser budget, so a flush
// must stay under that (it is also well under the server's 256KB cap). Measured
// in UTF-8 bytes, not UTF-16 code units.
const MAX_FLUSH_BODY_BYTES = 60 * 1024;
const MAX_LOADED_IDS = 50;
const MAX_SLOWEST_LOADS = 10;
// Error events emitted per flush window. Past this many distinct errors in one
// window, further ones fold into a single event whose count covers the group, so
// a storm of *distinct* errors is bounded like a storm of identical ones: a
// window costs at most this many of the ring buffer's 400 slots, leaving the
// other signal types their capacity. The bound is on emissions per window, not a
// hard cap on buffered error events — a buffer already at capacity evicts the
// slot an event is tracked by, and the next occurrence then starts a new event —
// so a saturated window can run somewhat over this before the buffer drains.
// A saturated window is ~29KB of ASCII against MAX_FLUSH_BODY_BYTES, which the
// flush's byte-aware chunking absorbs; a multi-byte-heavy stack costs more per
// character and simply chunks into more requests.
const MAX_ERROR_EVENTS_PER_FLUSH = 12;
// How many distinct signatures the shared slot will name. A storm of distinct
// errors is exactly when the slot is in use, so the identity set that counts them
// needs a ceiling; past it, folded_signatures is a floor rather than a total.
const MAX_FOLDED_SIGNATURES = 500;
const MAX_LOAF_SCRIPTS = 10;
const MAX_PROFILER_STACKS = 12;
const MAX_PROFILER_FRAMES = 32;
// Bounded ring of raw observer entries kept for wedge attribution.
const MAX_LOAF_HISTORY = 100;
const MAX_PROFILER_SAMPLES = 400;
// JS self-profiler sampling + harvest cadence.
const PROFILER_SAMPLE_INTERVAL_MS = 50;
const PROFILER_HARVEST_INTERVAL_MS = 2_000;
// A tool call that has not started this long after it arrived records one
// `still-waiting` step.
const TOOL_CALL_STILL_WAITING_MS = isTesting() ? 500 : 30_000;

interface LoafEntry {
  startTime: number;
  duration: number;
  blockingDuration: number;
  scripts: Array<Record<string, unknown>>;
}

interface ProfilerSample {
  sample_ms: number;
  frames: string[];
}

export default class ClientTelemetryService
  extends Service
  implements SessionParticipant
{
  @service declare private realmServer: RealmServerService;
  @service declare private matrixService: MatrixService;
  @service declare private session: SessionService;
  @service declare private store: StoreService;
  @service declare private operatorModeStateService: OperatorModeStateService;

  // Stable for the tab's lifetime; deliberately survives logout so a single
  // browsing session reads as one session server-side.
  #sessionId = uuidv4();
  #matrixUserId: string | null = null;
  #browser = browserFamily();

  // The steps of the assistant's tool calls in this tab.
  readonly toolCalls = new ToolCallTelemetry(
    (event) => this.recordEvent(event),
    () => this.#started,
    TOOL_CALL_STILL_WAITING_MS,
  );

  #buffer: TelemetryEvent[] = [];
  #started = false;
  #testOptIn = false;

  // Timers / observers / listeners — all created only while started and all
  // torn down in stop().
  #flushTimer: ReturnType<typeof setInterval> | undefined;
  #heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  #profilerHarvestTimer: ReturnType<typeof setInterval> | undefined;
  #loafObserver: PerformanceObserver | undefined;
  #longtaskObserver: PerformanceObserver | undefined;
  #profiler: { stop(): Promise<unknown> } | undefined;
  #profilerSampled: boolean | undefined;
  #visibilityHandler: (() => void) | undefined;
  #pagehideHandler: ((event?: Event) => void) | undefined;
  // The page unloaded (a pagehide it won't come back from).
  #closed = false;
  #errorHandler: ((event: Event) => void) | undefined;
  #rejectionHandler: ((event: Event) => void) | undefined;

  // Flush gating.
  #lastKeepaliveAt = now();
  #maxGapSinceKeepalive = 0;

  // Heartbeat / wedge state.
  #lastHeartbeatAt = now();
  #loafHistory: LoafEntry[] = [];
  #longtaskHistory: Array<{ startTime: number; duration: number }> = [];
  #profilerSamples: ProfilerSample[] = [];

  // Card-load window tracking.
  #lastLoadGeneration = 0;
  #cardLoadWindowOpen = false;

  // Error dedup: signature → the still-buffered event counting its occurrences.
  #errorDedup = new Map<string, ClientErrorEvent>();
  // Which distinct signatures the shared overflow slot currently stands for.
  // Counting them needs identity, not a tally: every occurrence past the budget
  // increments the slot's dedup_count, and only the ones never seen before make
  // it a wider group. Bounded, and cleared with the slot at each flush.
  #foldedSignatures = new Set<string>();
  #errorEventsSinceFlush = 0;
  #reportingError = false;

  constructor(owner: Owner) {
    super(owner);
    this.session.register(this);
    this.start();
    registerDestructor(this, () => this.teardown());
  }

  // Idempotent final teardown: flush anything buffered, then release every
  // timer / observer / listener. Safe to call more than once (the service's
  // own destructor and the instance initializer both invoke it).
  teardown(): void {
    // Release even if the final flush throws: the listeners and timers hold this
    // service, and through it the owner, so leaking them on the way out would
    // pin the whole application instance.
    try {
      this.#flush('teardown');
    } finally {
      this.stop();
    }
  }

  // Whether the instrument is currently armed. Hooks read this to stay a
  // no-op when telemetry is off (tests, prerender, unsupported browser).
  get isEnabled(): boolean {
    return this.#started;
  }

  // Opt-in used by the instrument's own tests, which are otherwise gated off
  // by isTesting().
  enableForTest(): void {
    this.#testOptIn = true;
    this.start();
  }

  // Test-only: return and clear the buffered events so a test can assert on the
  // event shapes the hooks produced without depending on the flush timer,
  // session token, or network.
  drainBufferForTest(): TelemetryEvent[] {
    let events = this.#buffer;
    this.#buffer = [];
    // Draining is a buffer-clearing path like the others, so the dedup slots go
    // with it. Otherwise a test that drains past the window's event budget and
    // then reports one more error would see it fold into the shared slot, hiding
    // exactly the behavior such a test is written to check.
    this.#forgetErrorEvents(events);
    return events;
  }

  // ── SessionParticipant ───────────────────────────────────────────────────
  sessionStarted(): void {
    this.#captureMatrixUserId();
    this.start();
  }

  resetState(): void {
    // Whatever the flush could not take goes no further — and that has to hold
    // even if the flush throws, which serializing a buffered event can. The
    // beacon envelope stamps matrix_user_id when it sends, not when an event is
    // recorded, so a remainder held across a logout would transmit under the next
    // account: one person's error text and stack under another person's id.
    try {
      this.#flush('reset');
    } finally {
      this.#buffer = [];
      this.#matrixUserId = null;
      this.stop();
    }
  }

  // ── Public emit API ────────────────────────────────────────────────────
  recordEvent(evt: TelemetryEventInput): void {
    if (!this.#started) {
      return;
    }
    try {
      this.#push({ ...evt, ts: Date.now() } as TelemetryEvent);
    } catch (e) {
      // Telemetry must never break the path that emitted the event.
      console.error('client-telemetry recordEvent failed', e);
    }
  }

  // Reports an error the app caught and handled, which raises no `error` or
  // `unhandledrejection` event for the instrument to hear.
  reportCaughtError(error: unknown): void {
    this.#reportError(() => reportFromCaughtError(error));
  }

  // Builds and records a server-request event from a completed fetch. Called
  // by the passive timing middleware in the authed-fetch stack.
  recordServerRequestTiming(
    req: Request,
    response: Response,
    durationMs: number,
    retried: boolean,
  ): void {
    if (!this.#started) {
      return;
    }
    try {
      let realm = response.headers.get('x-boxel-realm-url') || null;
      // The realm-server names its live-search cache's outcome on the response
      // and exposes the header cross-origin, so the outcome of an individual
      // request is readable here. Its own summary counters are per-process and
      // span every realm, which is why they cannot speak for one request.
      let searchCache = response.headers.get('x-boxel-live-search-cache');
      let contentLength = response.headers.get('content-length');
      let respBytes = contentLength ? Number(contentLength) : 0;
      let endpoint = normalizeEndpoint(req.url, req.method);
      let queueMs = queueTimeOf(response);
      // A retried attempt means the auth stack reauthenticated past a transient
      // 401 on the previous attempt. Drop that buffered 401 so it doesn't count
      // as an error rate. Best-effort: it may already have flushed, and a
      // genuinely-repeated 401 (reauth failed) still leaves one event.
      if (retried) {
        for (let i = this.#buffer.length - 1; i >= 0; i--) {
          let ev = this.#buffer[i];
          if (
            ev.event_type === 'server-request' &&
            ev.endpoint === endpoint &&
            ev.status === 401
          ) {
            this.#buffer.splice(i, 1);
            break;
          }
        }
      }
      this.recordEvent({
        event_type: 'server-request',
        endpoint,
        method: req.method,
        status: response.status,
        duration_ms: Math.round(durationMs),
        resp_bytes: Number.isFinite(respBytes) ? respBytes : 0,
        correlation_id:
          req.headers.get(X_BOXEL_LOGGING_CORRELATION_ID_HEADER) || null,
        retried,
        realm,
        ...(queueMs !== undefined ? { queue_ms: Math.round(queueMs) } : {}),
        ...(searchCache ? { search_cache: searchCache } : {}),
      });
    } catch (e) {
      console.error('client-telemetry recordServerRequestTiming failed', e);
    }
  }

  // Builds and records a deserialize event from a completed
  // createFromSerialized call in the store.
  recordDeserialize(args: {
    durationMs: number;
    doc: unknown;
    resource: LooseCardResource;
  }): void {
    if (!this.#started) {
      return;
    }
    try {
      let { durationMs, doc, resource } = args;
      // The fetch stamps the response body size on the doc (O(1)); read it
      // rather than re-serializing the whole document. 0 when the doc came from
      // a source that didn't provide a size (e.g. a locally-built instance).
      let stamped = (doc as { [k: symbol]: unknown } | null | undefined)?.[
        Symbol.for('boxel-doc-response-bytes')
      ];
      let docBytes = typeof stamped === 'number' ? stamped : 0;
      let included = (doc as { included?: unknown[] } | undefined)?.included;
      let realm =
        typeof resource?.meta?.realmURL === 'string'
          ? resource.meta.realmURL
          : null;
      this.recordEvent({
        event_type: 'deserialize',
        duration_ms: Math.round(durationMs),
        doc_bytes: docBytes,
        included_count: Array.isArray(included) ? included.length : 0,
        card_type: codeRefURL(resource?.meta?.adoptsFrom, resource?.id),
        realm,
      });
    } catch (e) {
      console.error('client-telemetry recordDeserialize failed', e);
    }
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────
  private start(): void {
    if (this.#started || !this.#isAllowed()) {
      return;
    }
    this.#started = true;
    this.#captureMatrixUserId();
    this.#lastLoadGeneration = this.#safeLoadGeneration();
    let n = now();
    this.#lastKeepaliveAt = n;
    this.#lastHeartbeatAt = n;
    this.#maxGapSinceKeepalive = 0;
    this.#startFlushLoop();
    this.#startHeartbeat();
    this.#startWedgeObservers();
    this.#startProfiler();
    this.#attachLifecycleListeners();
    this.recordEvent({ event_type: 'tab', state: 'opened' });
  }

  private stop(): void {
    if (!this.#started) {
      return;
    }
    this.#started = false;
    if (this.#flushTimer !== undefined) {
      clearInterval(this.#flushTimer);
      this.#flushTimer = undefined;
    }
    if (this.#heartbeatTimer !== undefined) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = undefined;
    }
    if (this.#profilerHarvestTimer !== undefined) {
      clearInterval(this.#profilerHarvestTimer);
      this.#profilerHarvestTimer = undefined;
    }
    if (this.#loafObserver) {
      try {
        this.#loafObserver.disconnect();
      } catch {
        // ignore
      }
      this.#loafObserver = undefined;
    }
    if (this.#longtaskObserver) {
      try {
        this.#longtaskObserver.disconnect();
      } catch {
        // ignore
      }
      this.#longtaskObserver = undefined;
    }
    if (this.#profiler) {
      // Detach without awaiting — a stopped profiler's trace is not harvested
      // during teardown.
      let p = this.#profiler;
      this.#profiler = undefined;
      Promise.resolve()
        .then(() => p.stop())
        .catch(() => {});
    }
    this.#detachLifecycleListeners();
    this.toolCalls.clear();
    this.#loafHistory = [];
    this.#longtaskHistory = [];
    this.#profilerSamples = [];
    this.#cardLoadWindowOpen = false;
    this.#errorDedup.clear();
    this.#foldedSignatures.clear();
    this.#errorEventsSinceFlush = 0;
  }

  #isAllowed(): boolean {
    // Never instrument a prerender tab — the render path is hot and headless,
    // and a render that throws is an expected indexing outcome rather than a
    // client fault.
    if (isRenderContext()) {
      return false;
    }
    // Off under tests unless a test opts in explicitly.
    if (isTesting() && !this.#testOptIn) {
      return false;
    }
    // Needs a working timer/window baseline.
    if (typeof window === 'undefined' || typeof setInterval !== 'function') {
      return false;
    }
    return true;
  }

  #captureMatrixUserId(): void {
    try {
      this.#matrixUserId = this.matrixService.userId ?? null;
    } catch {
      // Matrix SDK not loaded yet / anonymous.
      this.#matrixUserId = null;
    }
  }

  #agentId(): string | null {
    try {
      return this.matrixService.agentId ?? null;
    } catch {
      return null;
    }
  }

  #safeLoadGeneration(): number {
    try {
      return this.store.loadGeneration ?? 0;
    } catch {
      return 0;
    }
  }

  // ── Flush loop ───────────────────────────────────────────────────────────
  #startFlushLoop(): void {
    this.#flushTimer = setInterval(() => {
      try {
        this.#onFlushTick();
      } catch (e) {
        console.error('client-telemetry flush tick failed', e);
      }
    }, FLUSH_INTERVAL_MS);
  }

  #onFlushTick(): void {
    let hasSignal = this.#buffer.some((e) => e.event_type !== 'keepalive');
    if (hasSignal) {
      this.#flush('signal');
      // A real transmission resets the keepalive window: the beacon only fires
      // after a genuinely quiet stretch, not a fixed period after the last one.
      this.#lastKeepaliveAt = now();
      this.#maxGapSinceKeepalive = 0;
      return;
    }
    // Quiet: beacon a compact keepalive on its own cadence.
    let elapsed = now() - this.#lastKeepaliveAt;
    if (elapsed >= KEEPALIVE_INTERVAL_MS) {
      this.recordEvent({
        event_type: 'keepalive',
        window_ms: Math.round(elapsed),
        max_gap_ms: Math.round(this.#maxGapSinceKeepalive),
      });
      this.#lastKeepaliveAt = now();
      this.#maxGapSinceKeepalive = 0;
      this.#flush('keepalive');
    }
  }

  #flush(_reason: string): void {
    if (this.#buffer.length === 0) {
      return;
    }
    let token: string | undefined;
    try {
      token = this.realmServer.token;
    } catch {
      token = undefined;
    }
    if (!token) {
      // Hold events until a session token exists; the buffer is bounded so it
      // cannot grow without limit.
      return;
    }
    let origin: string;
    try {
      origin = this.realmServer.url.origin;
    } catch {
      return;
    }
    // Send a single chunk that respects the server's per-request event-count
    // and byte caps; the remainder stays buffered for the next flush tick.
    let chunk = this.#buffer.slice(0, MAX_EVENTS_PER_FLUSH);
    let body = this.#buildBody(chunk);
    while (chunk.length > 1 && byteLength(body) > MAX_FLUSH_BODY_BYTES) {
      chunk = chunk.slice(0, Math.ceil(chunk.length / 2));
      body = this.#buildBody(chunk);
    }
    this.#buffer.splice(0, chunk.length);
    this.#closeErrorWindow(chunk);
    try {
      // Raw fetch (not authedFetch) so the telemetry POST is neither timed by
      // our own middleware nor rewritten by the auth stack. keepalive lets the
      // final flush complete during page unload.
      void globalThis
        .fetch(`${origin}/_client-telemetry`, {
          method: 'POST',
          keepalive: true,
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body,
        })
        .catch(() => {});
    } catch {
      // ignore — telemetry loss is acceptable.
    }
  }

  #buildBody(events: TelemetryEvent[]): string {
    let appVersion =
      typeof config.APP?.version === 'string' ? config.APP.version : undefined;
    return JSON.stringify({
      v: 1,
      session_id: this.#sessionId,
      // The tab's agent id, the one its Matrix events carry. Unlike the
      // session id it survives a reload of the tab.
      agent_id: this.#agentId(),
      browser: this.#browser,
      matrix_user_id: this.#matrixUserId,
      env: config.hostedEnvironment,
      ...(appVersion ? { app_version: appVersion } : {}),
      events,
    });
  }

  #push(evt: TelemetryEvent): void {
    this.#buffer.push(evt);
    if (this.#buffer.length > MAX_BUFFERED_EVENTS) {
      // Evicting the oldest events drops error events the dedup slots point at,
      // so the slots go with them: a slot naming an event nobody will send would
      // silently absorb occurrences that never reach the wire.
      this.#forgetErrorEvents(
        this.#buffer.splice(0, this.#buffer.length - MAX_BUFFERED_EVENTS),
      );
    }
  }

  // The dedup map holds exactly the error events still in the buffer, which is
  // what makes a hit on it mean "still unsent". Maintaining that here — at the
  // three places events leave the buffer — is what lets #reportError trust a map
  // lookup instead of scanning the buffer on every occurrence, and keeps the
  // window's event count from drifting above what is really outstanding.
  #forgetErrorEvents(departed: TelemetryEvent[]): void {
    if (this.#errorDedup.size > 0 && departed.length > 0) {
      let gone = new Set(departed);
      for (let [key, evt] of this.#errorDedup) {
        if (gone.has(evt)) {
          this.#errorDedup.delete(key);
        }
      }
    }
    this.#errorEventsSinceFlush = this.#errorDedup.size;
  }

  // ── Errors ───────────────────────────────────────────────────────────────
  #onWindowError(event: Event): void {
    // Only an ErrorEvent describes a throw. A failed subresource dispatches a
    // plain Event at its element, and those reach a window listener only in the
    // capture phase — so registering without `capture` is what keeps a broken
    // image out of this channel, and this check is what keeps it out if that ever
    // changes. Reporting one would beacon a message of "undefined".
    if (!(event instanceof ErrorEvent)) {
      return;
    }
    this.#reportError(() => reportFromErrorEvent(event));
  }

  #onUnhandledRejection(event: Event): void {
    this.#reportError(() => reportFromRejectionEvent(event));
  }

  #reportError(buildReport: () => ErrorReport): void {
    // The render-context check is repeated here rather than left to arm-time
    // gating so the guarantee is local to this path: a render that throws never
    // beacons, however the instrument came to be armed — including a live tab
    // that navigates onto a render-surface route, where it armed legitimately
    // at boot and the route then sets the flag.
    if (!this.#started || this.#reportingError || isRenderContext()) {
      return;
    }
    // A throw from inside this handler would itself dispatch `error` and recurse.
    this.#reportingError = true;
    try {
      let { signature, ...fields } = buildReport();
      let key = signature;
      let folded = 0;
      // A hit means the event is still buffered, since the map is pruned wherever
      // events leave. Counting a repeat on it costs no extra event: the flush
      // serializes the buffer at send time, after this mutation.
      let pending = this.#errorDedup.get(signature);
      if (pending) {
        pending.dedup_count++;
        return;
      }
      if (this.#errorEventsSinceFlush >= MAX_ERROR_EVENTS_PER_FLUSH - 1) {
        // Budget spent. Distinct errors past this point share one slot, so the
        // event's message is a representative sample of the group and its
        // dedup_count covers all of it — a storm of distinct errors stays as
        // bounded as a storm of identical ones.
        let overflow = this.#errorDedup.get(OVERFLOW_ERROR_KEY);
        if (overflow) {
          overflow.dedup_count++;
          if (
            !this.#foldedSignatures.has(signature) &&
            this.#foldedSignatures.size < MAX_FOLDED_SIGNATURES
          ) {
            this.#foldedSignatures.add(signature);
            overflow.folded_signatures = this.#foldedSignatures.size;
          }
          return;
        }
        key = OVERFLOW_ERROR_KEY;
        this.#foldedSignatures.clear();
        this.#foldedSignatures.add(signature);
        folded = 1;
      }
      let evt: ClientErrorEvent = {
        event_type: 'client-error',
        ts: Date.now(),
        ...fields,
        dedup_count: 1,
        folded_signatures: folded,
        realm: this.#currentCardContext().realm,
      };
      this.#push(evt);
      this.#errorDedup.set(key, evt);
      this.#errorEventsSinceFlush++;
    } catch (e) {
      console.error('client-telemetry error report failed', e);
    } finally {
      this.#reportingError = false;
    }
  }

  // A transmission opens a new error window: an event that has been sent can no
  // longer absorb a repeat, so its dedup slot goes. What survives is exactly the
  // error events still buffered, which is also what the next window's budget has
  // to account for.
  #closeErrorWindow(sent: TelemetryEvent[]): void {
    // The shared slot goes unconditionally, even while still buffered: it is the
    // one slot that mixes unrelated errors, so letting it span windows would
    // keep folding new ones onto a message and a timestamp from an older window.
    // A window boundary always starts a fresh group.
    this.#errorDedup.delete(OVERFLOW_ERROR_KEY);
    this.#foldedSignatures.clear();
    this.#forgetErrorEvents(sent);
  }

  // ── Heartbeat: wedge detection + card-load windows ─────────────────────
  #startHeartbeat(): void {
    this.#lastHeartbeatAt = now();
    this.#heartbeatTimer = setInterval(() => {
      try {
        this.#onHeartbeat();
      } catch (e) {
        console.error('client-telemetry heartbeat failed', e);
      }
    }, HEARTBEAT_INTERVAL_MS);
  }

  #onHeartbeat(): void {
    let n = now();
    let gap = n - this.#lastHeartbeatAt;
    this.#lastHeartbeatAt = n;
    // A hidden/backgrounded tab has its timers throttled (clamped to ~1s, then
    // to ~60s), so a large gap there is throttling, not a main-thread wedge.
    // Don't emit wedges or measure card-load windows while hidden — just keep
    // the heartbeat clock current so the first post-resume tick isn't misread
    // as a stall.
    if (isDocumentHidden()) {
      return;
    }
    if (gap > this.#maxGapSinceKeepalive) {
      this.#maxGapSinceKeepalive = gap;
    }
    if (gap >= WEDGE_GAP_MS) {
      // Defer a macrotask so the long-animation-frame / longtask observer
      // callbacks for this gap are delivered (they queue behind the same long
      // task) before we attribute the wedge.
      let windowStart = n - gap;
      setTimeout(() => this.#emitWedge(windowStart, n, gap), 0);
    }
    this.#pollCardLoad();
  }

  #emitWedge(
    windowStart: number,
    windowEnd: number,
    gap: number,
    retriesLeft = WEDGE_CORROBORATION_RETRIES,
  ): void {
    if (!this.#started) {
      return;
    }
    let loafInWindow = this.#loafHistory.filter(
      (e) => e.startTime >= windowStart && e.startTime <= windowEnd,
    );
    let longtasksInWindow = this.#longtaskHistory.filter(
      (e) => e.startTime >= windowStart && e.startTime <= windowEnd,
    );
    // A wake from OS sleep/suspend surfaces as a huge heartbeat gap with no task
    // actually having run — drop it rather than reporting a phantom freeze. A
    // real freeze of this length always leaves a longtask/LoAF entry, but that
    // observer callback can lag the detecting heartbeat, so re-check across a
    // short grace window before giving up. Only enforce this where an observer
    // is active; with neither, the heartbeat is the only signal we have.
    let hasObserver = Boolean(this.#loafObserver || this.#longtaskObserver);
    if (
      hasObserver &&
      loafInWindow.length === 0 &&
      longtasksInWindow.length === 0
    ) {
      if (retriesLeft > 0) {
        setTimeout(
          () => this.#emitWedge(windowStart, windowEnd, gap, retriesLeft - 1),
          WEDGE_CORROBORATION_GRACE_MS,
        );
      }
      return;
    }
    let blockedMs = 0;
    let scripts: WedgeEvent['loaf_scripts'] = [];
    for (let entry of loafInWindow) {
      blockedMs += entry.blockingDuration || 0;
      for (let s of entry.scripts) {
        scripts.push({
          source_url: String(s.sourceURL ?? s.name ?? ''),
          function_name: String(s.sourceFunctionName ?? ''),
          char_position: Number(s.sourceCharPosition ?? -1),
          invoker: String(s.invoker ?? ''),
          blocking_duration_ms: Math.round(Number(s.duration ?? 0)),
        });
      }
    }
    if (loafInWindow.length === 0) {
      for (let entry of longtasksInWindow) {
        blockedMs += entry.duration || 0;
      }
    }
    scripts.sort((a, b) => b.blocking_duration_ms - a.blocking_duration_ms);
    let topFrame = scripts[0];
    let topFrames = scripts
      .slice(0, 3)
      .map(
        (s) =>
          `${s.function_name || '(anonymous)'} @ ${s.source_url || '?'}:${
            s.char_position
          }`,
      )
      .join('  |  ');
    let longtaskCount =
      loafInWindow.length > 0 ? loafInWindow.length : longtasksInWindow.length;
    let profilerStacks = this.#profilerSamplesInWindow(windowStart, windowEnd);
    this.recordEvent({
      event_type: 'wedge',
      duration_ms: Math.round(gap),
      worst_gap_ms: Math.round(gap),
      blocked_ms: Math.round(blockedMs),
      longtask_count: longtaskCount,
      top_frame_function: topFrame?.function_name ?? '',
      top_frame_url: topFrame?.source_url ?? '',
      top_frame_char: topFrame?.char_position ?? -1,
      top_frame_blocked_ms: topFrame?.blocking_duration_ms ?? 0,
      top_frames: topFrames,
      loaf_scripts: scripts.slice(0, MAX_LOAF_SCRIPTS),
      ...(profilerStacks.length > 0
        ? { profiler_stacks: profilerStacks.slice(0, MAX_PROFILER_STACKS) }
        : {}),
    });
  }

  #pollCardLoad(): void {
    let gen = this.#safeLoadGeneration();
    if (gen < this.#lastLoadGeneration) {
      // store.reset() / loadGeneration→0 is a boundary: abandon any open
      // window rather than emitting a spurious span across the reset.
      this.#lastLoadGeneration = gen;
      this.#cardLoadWindowOpen = false;
      return;
    }
    if (gen > this.#lastLoadGeneration) {
      let startGeneration = this.#lastLoadGeneration;
      this.#lastLoadGeneration = gen;
      if (!this.#cardLoadWindowOpen) {
        this.#openCardLoadWindow(startGeneration);
      }
    }
  }

  #openCardLoadWindow(startGeneration: number): void {
    this.#cardLoadWindowOpen = true;
    let startedAt = now();
    let { cardId, realm } = this.#currentCardContext();
    void this.#awaitCardLoad(startGeneration, startedAt, cardId, realm);
  }

  async #awaitCardLoad(
    startGeneration: number,
    startedAt: number,
    cardId: string,
    realm: TelemetryRealm,
  ): Promise<void> {
    try {
      // Race against a watchdog so a stuck load doesn't hold the window open
      // for the tab's lifetime (which would suppress every later card-load).
      await Promise.race([
        this.store.loaded(),
        new Promise<void>((resolve) =>
          setTimeout(resolve, CARD_LOAD_WATCHDOG_MS),
        ),
      ]);
      let loadingMs = now() - startedAt;
      await nextTick();
      let settleMs = now() - startedAt;
      let endGeneration = this.#safeLoadGeneration();
      let numLoads = Math.max(0, endGeneration - startGeneration);
      // Scope to doc loads that completed inside this card-load window
      // (generation advanced past the window's start), so a slow background
      // reload from an earlier window is not misattributed to this card.
      let recent = this.#recentCardDocLoads().filter(
        (r) => (r.generation ?? 0) > startGeneration,
      );
      let loadedIds = recent.map((r) => r.url).slice(0, MAX_LOADED_IDS);
      let slowest = [...recent]
        .sort((a, b) => b.ms - a.ms)
        .slice(0, MAX_SLOWEST_LOADS)
        .map((r) => ({
          id: r.url,
          ms: Math.round(r.ms),
          outcome: r.outcome ?? 'ok',
        }));
      this.recordEvent({
        event_type: 'card-load',
        card_id: cardId,
        realm,
        loading_ms: Math.round(loadingMs),
        settle_ms: Math.round(settleMs),
        num_loads: numLoads,
        loaded_ids: loadedIds,
        slowest_loads: slowest,
      });
    } catch (e) {
      console.error('client-telemetry card-load window failed', e);
    } finally {
      this.#cardLoadWindowOpen = false;
    }
  }

  #currentCardContext(): { cardId: string; realm: TelemetryRealm } {
    let cardId: string;
    let realm: TelemetryRealm;
    try {
      let items = this.operatorModeStateService.topMostStackItems();
      let top = items[items.length - 1];
      cardId = top?.id ?? '';
    } catch {
      cardId = '';
    }
    try {
      realm = this.operatorModeStateService.realmURL ?? null;
    } catch {
      realm = null;
    }
    return { cardId, realm };
  }

  #recentCardDocLoads(): Array<{
    url: string;
    ms: number;
    outcome?: 'ok' | 'error';
    generation?: number;
  }> {
    try {
      return this.store.recentCardDocLoads();
    } catch {
      return [];
    }
  }

  // ── Wedge observers ──────────────────────────────────────────────────────
  #startWedgeObservers(): void {
    if (typeof PerformanceObserver === 'undefined') {
      return;
    }
    let supported = supportedEntryTypes();
    if (supported.includes('long-animation-frame')) {
      try {
        this.#loafObserver = new PerformanceObserver((list) => {
          for (let entry of list.getEntries()) {
            let e = entry as unknown as {
              startTime: number;
              duration: number;
              blockingDuration?: number;
              scripts?: Array<Record<string, unknown>>;
            };
            this.#loafHistory.push({
              startTime: e.startTime,
              duration: e.duration,
              blockingDuration: e.blockingDuration ?? 0,
              scripts: Array.isArray(e.scripts) ? e.scripts : [],
            });
          }
          if (this.#loafHistory.length > MAX_LOAF_HISTORY) {
            this.#loafHistory.splice(
              0,
              this.#loafHistory.length - MAX_LOAF_HISTORY,
            );
          }
        });
        this.#loafObserver.observe({
          type: 'long-animation-frame',
          buffered: true,
        } as PerformanceObserverInit);
      } catch {
        this.#loafObserver = undefined;
      }
    } else if (supported.includes('longtask')) {
      // Fallback attribution when LoAF is unavailable.
      try {
        this.#longtaskObserver = new PerformanceObserver((list) => {
          for (let entry of list.getEntries()) {
            this.#longtaskHistory.push({
              startTime: entry.startTime,
              duration: entry.duration,
            });
          }
          if (this.#longtaskHistory.length > MAX_LOAF_HISTORY) {
            this.#longtaskHistory.splice(
              0,
              this.#longtaskHistory.length - MAX_LOAF_HISTORY,
            );
          }
        });
        this.#longtaskObserver.observe({
          type: 'longtask',
          buffered: true,
        } as PerformanceObserverInit);
      } catch {
        this.#longtaskObserver = undefined;
      }
    }
  }

  // ── Tier-2 JS self-profiling (opt-out) ─────────────────────────────────
  // Decide once per tab whether this session runs the profiler.
  #profilerSampledIn(): boolean {
    if (this.#profilerSampled === undefined) {
      let cfg = config as {
        clientTelemetryProfiler?: boolean;
        clientTelemetryProfilerSampleRate?: number;
      };
      if (cfg.clientTelemetryProfiler === false) {
        this.#profilerSampled = false;
      } else {
        let rate =
          typeof cfg.clientTelemetryProfilerSampleRate === 'number'
            ? cfg.clientTelemetryProfilerSampleRate
            : config.environment === 'production'
              ? 0.05
              : 1;
        this.#profilerSampled =
          rate >= 1 ? true : rate <= 0 ? false : Math.random() < rate;
      }
    }
    return this.#profilerSampled;
  }

  #startProfiler(): void {
    // The JS self-profiler is opt-out but sampled per session: continuous
    // sampling has real CPU cost, so only a fraction of sessions run it (all in
    // dev, a small fraction in production), and `clientTelemetryProfiler: false`
    // is a hard kill switch. Decided once per tab so it doesn't flip across
    // session edges.
    if (!this.#profilerSampledIn()) {
      return;
    }
    let ProfilerCtor = (
      globalThis as {
        Profiler?: new (opts: {
          sampleInterval: number;
          maxBufferSize: number;
        }) => { stop(): Promise<unknown> };
      }
    ).Profiler;
    if (typeof ProfilerCtor !== 'function') {
      return;
    }
    if (!this.#spawnProfiler(ProfilerCtor)) {
      return;
    }
    this.#profilerHarvestTimer = setInterval(() => {
      void this.#harvestProfiler(ProfilerCtor);
    }, PROFILER_HARVEST_INTERVAL_MS);
  }

  #spawnProfiler(
    ProfilerCtor: new (opts: {
      sampleInterval: number;
      maxBufferSize: number;
    }) => { stop(): Promise<unknown> },
  ): boolean {
    try {
      this.#profiler = new ProfilerCtor({
        sampleInterval: PROFILER_SAMPLE_INTERVAL_MS,
        maxBufferSize: 10_000,
      });
      return true;
    } catch {
      // No js-profiling document policy — stay dormant.
      this.#profiler = undefined;
      return false;
    }
  }

  async #harvestProfiler(
    ProfilerCtor: new (opts: {
      sampleInterval: number;
      maxBufferSize: number;
    }) => { stop(): Promise<unknown> },
  ): Promise<void> {
    if (!this.#profiler) {
      return;
    }
    let old = this.#profiler;
    // Restart before awaiting the old trace so sampling has minimal gaps.
    this.#spawnProfiler(ProfilerCtor);
    try {
      let trace = await old.stop();
      this.#ingestProfilerTrace(trace);
    } catch {
      // ignore — a failed harvest just drops that window's samples.
    }
  }

  #ingestProfilerTrace(trace: unknown): void {
    if (!this.#started) {
      return;
    }
    let t = trace as
      | {
          frames?: Array<{ name?: string }>;
          stacks?: Array<{ frameId: number; parentId?: number }>;
          samples?: Array<{ timestamp: number; stackId?: number }>;
        }
      | undefined;
    if (!t?.samples || !t.stacks || !t.frames) {
      return;
    }
    let { frames, stacks, samples } = t;
    for (let sample of samples) {
      let stackFrames: string[] = [];
      let stackId = sample.stackId;
      let guard = 0;
      while (stackId != null && guard++ < MAX_PROFILER_FRAMES) {
        let stack = stacks[stackId];
        if (!stack) {
          break;
        }
        let frame = frames[stack.frameId];
        stackFrames.push(frame?.name || '(anonymous)');
        stackId = stack.parentId;
      }
      this.#profilerSamples.push({
        sample_ms: sample.timestamp,
        frames: stackFrames,
      });
    }
    if (this.#profilerSamples.length > MAX_PROFILER_SAMPLES) {
      this.#profilerSamples.splice(
        0,
        this.#profilerSamples.length - MAX_PROFILER_SAMPLES,
      );
    }
  }

  #profilerSamplesInWindow(
    windowStart: number,
    windowEnd: number,
  ): ProfilerSample[] {
    return this.#profilerSamples.filter(
      (s) => s.sample_ms >= windowStart && s.sample_ms <= windowEnd,
    );
  }

  // ── Page lifecycle ───────────────────────────────────────────────────────
  #attachLifecycleListeners(): void {
    if (typeof window === 'undefined' || !window.addEventListener) {
      return;
    }
    this.#pagehideHandler = (event?: Event) => {
      // A page kept in the back-forward cache may be shown again; its hiding
      // was already recorded.
      if (!(event as PageTransitionEvent | undefined)?.persisted) {
        this.#closed = true;
        this.recordEvent({ event_type: 'tab', state: 'closed' });
      }
      this.#flush('pagehide');
    };
    this.#visibilityHandler = () => {
      // An unloading page fires visibilitychange after pagehide: its last
      // event stays `closed`, and nothing is left to send.
      if (typeof document === 'undefined' || this.#closed) {
        return;
      }
      if (document.visibilityState === 'hidden') {
        this.recordEvent({ event_type: 'tab', state: 'hidden' });
        this.#flush('hidden');
      } else {
        this.recordEvent({ event_type: 'tab', state: 'shown' });
        // Resuming from hidden: discard the throttled hidden interval so the
        // first visible heartbeat gap isn't misread as a wedge, and fast-forward
        // the load-generation cursor past any background reloads that advanced
        // it while hidden. Card-load windows aren't measured while hidden, so a
        // hidden-period generation jump must not open a window on resume — that
        // would attribute background reloads to the now-focused card.
        this.#lastHeartbeatAt = now();
        this.#lastLoadGeneration = this.#safeLoadGeneration();
      }
    };
    this.#errorHandler = (event: Event) => this.#onWindowError(event);
    this.#rejectionHandler = (event: Event) =>
      this.#onUnhandledRejection(event);
    window.addEventListener('pagehide', this.#pagehideHandler);
    window.addEventListener('visibilitychange', this.#visibilityHandler);
    // Passive observers of what broke: neither handler consumes the event, so
    // the browser's own reporting (and anything else listening) is unaffected.
    window.addEventListener('error', this.#errorHandler);
    window.addEventListener('unhandledrejection', this.#rejectionHandler);
  }

  #detachLifecycleListeners(): void {
    if (typeof window === 'undefined' || !window.removeEventListener) {
      return;
    }
    if (this.#pagehideHandler) {
      window.removeEventListener('pagehide', this.#pagehideHandler);
      this.#pagehideHandler = undefined;
    }
    if (this.#visibilityHandler) {
      window.removeEventListener('visibilitychange', this.#visibilityHandler);
      this.#visibilityHandler = undefined;
    }
    if (this.#errorHandler) {
      window.removeEventListener('error', this.#errorHandler);
      this.#errorHandler = undefined;
    }
    if (this.#rejectionHandler) {
      window.removeEventListener('unhandledrejection', this.#rejectionHandler);
      this.#rejectionHandler = undefined;
    }
  }
}

// ── Passive server-request timing middleware ─────────────────────────────
// Kept in module scope so a retried request (the auth middleware re-runs the
// inner chain on a 401 with the same Request object) is counted across the two
// attempts.
const requestAttemptCounts = new WeakMap<Request, number>();

// A Matrix client-server API call, which is served by Synapse rather than the
// realm server. Recognized by path, so it holds for any homeserver origin.
function isMatrixRequest(req: Request): boolean {
  try {
    return new URL(req.url).pathname.startsWith('/_matrix/');
  } catch {
    return false;
  }
}

// Only the realm server reads the correlation id back out, and a browser
// sends a custom header to another origin only after a CORS preflight that
// origin must allow. Synapse does not, and neither does a third-party host a
// card or a script fetches from (an image on Wikimedia, a raw GitHub file):
// stamping those makes the preflight fail and the request never leaves. So
// the id goes only on requests to the realm server and to realms it knows.
function readsCorrelationId(owner: Owner, req: Request): boolean {
  if (isMatrixRequest(req)) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return false;
  }
  if (typeof window !== 'undefined' && url.origin === window.location.origin) {
    return true;
  }
  let network = owner.lookup('service:network') as NetworkService | undefined;
  // a virtual URL as the request carries it: the real URL it maps to
  let real = (virtual: URL) => {
    try {
      return network?.virtualNetwork.mapURL(virtual, 'virtual-to-real');
    } catch {
      return undefined;
    }
  };
  let servesThis = (candidate: URL | undefined) =>
    Boolean(
      candidate &&
      (candidate.origin === url.origin ||
        real(candidate)?.origin === url.origin),
    );
  let realmServer = owner.lookup('service:realm-server') as
    | RealmServerService
    | undefined;
  if (servesThis(realmServer?.url)) {
    return true;
  }
  // the realm server the base realm lives on is the host's own
  if (
    URL.canParse(config.resolvedBaseRealmURL) &&
    new URL(config.resolvedBaseRealmURL).origin === url.origin
  ) {
    return true;
  }
  let realm = owner.lookup('service:realm') as
    | {
        realmOf(input: URL): unknown;
        realms: ReadonlyMap<string, unknown>;
      }
    | undefined;
  try {
    if (realm?.realmOf(url)) {
      return true;
    }
  } catch {
    // not a realm URL
  }
  // a realm server's own endpoints (its search, its auth) sit at the root
  // of an origin that serves realms the host knows
  for (let key of realm?.realms.keys() ?? []) {
    let realmURL: URL | undefined;
    try {
      realmURL = URL.canParse(key)
        ? new URL(key)
        : network?.virtualNetwork.toURL(key);
    } catch {
      continue;
    }
    if (servesThis(realmURL)) {
      return true;
    }
  }
  return false;
}

export function createServerRequestTimingMiddleware(
  owner: Owner,
): FetcherMiddlewareHandler {
  return async (req, next) => {
    if (isRenderContext()) {
      return next(req);
    }
    // A late-settling fetch can run against a torn-down owner (common in tests);
    // a throwing lookup must not reject the fetch chain.
    let telemetry: ClientTelemetryService | undefined;
    try {
      telemetry = owner.lookup('service:client-telemetry') as
        | ClientTelemetryService
        | undefined;
    } catch {
      return next(req);
    }
    if (!telemetry?.isEnabled) {
      return next(req);
    }
    // Stamp a logging correlation id on the outgoing request (when it doesn't
    // already carry one) so the server's realm:requests / realm:search-timing
    // log lines — which echo `corr=<id>` for the id they receive — can be joined
    // to this client-side timing. Set before `next(req)` so the id that reaches
    // the server is the same one recorded on the event below.
    let attempt = (requestAttemptCounts.get(req) ?? 0) + 1;
    requestAttemptCounts.set(req, attempt);
    // Only for hosts that read it back; see readsCorrelationId.
    if (
      readsCorrelationId(owner, req) &&
      !req.headers.get(X_BOXEL_LOGGING_CORRELATION_ID_HEADER)
    ) {
      try {
        req.headers.set(X_BOXEL_LOGGING_CORRELATION_ID_HEADER, uuidv4());
      } catch {
        // Some Request instances have immutable headers; correlation is then
        // best-effort and the event simply carries a null id.
      }
    }
    let start = now();
    let response = await next(req);
    telemetry.recordServerRequestTiming(
      req,
      response,
      now() - start,
      attempt > 1,
    );
    return response;
  };
}

// The shared dedup slot for errors past a window's event budget.
const OVERFLOW_ERROR_KEY = 'overflow';

declare module '@ember/service' {
  interface Registry {
    'client-telemetry': ClientTelemetryService;
  }
}
