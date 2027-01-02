import type { DBAdapter, TypeCoercion } from './db.ts';
import {
  addExplicitParens,
  any,
  dbExpression,
  every,
  param,
  query,
  separatedByCommas,
  type Expression,
  type Querier,
} from './expression.ts';
import {
  clampSerializedError,
  RENDER_TIMEOUT_TITLE,
  type SerializedError,
} from './error.ts';
import { DEFINITION_RETRY_AFTER_SECONDS } from './definition-not-ready.ts';
import {
  TabDefinitionBuilder,
  type DefinitionBuilder,
  type DefinitionBuildResult,
} from './definition-builder.ts';
import { describeErrorChain } from './describe-error.ts';
import { logger } from './log.ts';
import {
  emitNodeIndex,
  type DefinitionAnswerReason,
} from './node-index-log.ts';
import {
  isPromoted,
  type DefinitionTrust,
  type UntrustedReason,
} from './node-definitions/definition-trust.ts';

// Debug instrumentation for diagnosing pre-warm vs visit-phase cache-key
// mismatches: every cache read logs its exact key + HIT/MISS, every write
// logs its key, and each definition load is tagged pre-warm vs on-demand.
// Off unless `LOG_LEVELS` enables it, e.g. `*=info,definition-cache-key=debug`.
const log = logger('definition-lookup');
const keyLog = logger('definition-cache-key');
function fmtKey(
  moduleUrl: string,
  cacheScope: string,
  authUserId: string,
  resolvedRealmURL: string,
): string {
  return `module=${moduleUrl} scope=${cacheScope} user=${authUserId || '(empty)'} realm=${resolvedRealmURL}`;
}
import {
  flattenPrerenderMeta,
  internalKeyFor,
  type Definition,
  type ErrorEntry,
  type ModuleDefinitionResult,
  type Prerenderer,
  type CreatePrerenderAuth,
  type Realm,
  type ResolvedCodeRef,
  type Diagnostics,
  executableExtensions,
  hasExecutableExtension,
  trimExecutableExtension,
} from './index.ts';
import { rri, type RealmResourceIdentifier } from './realm-identifiers.ts';
import type { VirtualNetwork } from './virtual-network.ts';

const MODULES_TABLE = 'modules';
const PREFERRED_EXECUTABLE_EXTENSIONS = ['.gts', '.ts', '.gjs', '.js'];
// Postgres NOTIFY channel for cross-instance module-cache invalidation
// (CS-10952). Each invalidation path emits one or more notifications so
// peer realm-server processes can bump their in-memory generation counters
// in lockstep with the DB. Payload is JSON; one of:
//   {"k":"module","r":<resolvedRealmURL>,"m":[<moduleURL>,...]} — invalidate fan-out
//   {"k":"realm","r":<resolvedRealmURL>}                        — clearRealmDefinitions
//   {"k":"global"}                                              — clearAllDefinitions
// Self-notify is idempotent: the emitting process already bumped its
// counter synchronously before the DB delete, and a second bump on
// listener receive is observationally equivalent (counters are monotonic
// and only used for snapshot equality).
export const MODULE_CACHE_INVALIDATED_CHANNEL = 'module_cache_invalidated';
// Postgres caps NOTIFY payloads at 8000 bytes; stay well under so JSON
// encoding overhead and pathological URL lengths don't blow the limit.
const NOTIFY_PAYLOAD_BUDGET = 7000;
// Postgres NOTIFY channel for cross-instance prerender-coalesce wakeups.
// The winner for a given coalesce key emits this notify (with
// the key's hash as payload) once its populate is over: a definition
// populate after its persist has committed, a lock-holding populate in the
// same transaction as its persist. Either way the cache row is visible to
// a peer's re-read by the time its wait resolves. Loser path on
// missed-NOTIFY falls back to a bounded-timeout re-read.
export const MODULE_CACHE_POPULATED_CHANNEL = 'module_cache_populated';
// Postgres NOTIFY channel the shadow sends on once it records verdicts on a
// module's definitions, which can make one trusted or stop it being trusted.
// Payload: {"r":<realmURL>,"m":<moduleURL>}, the module without its extension.
// A lookup with the Node option moves its `definitionGeneration` on hearing it
// (`CachingDefinitionLookup.trustChanged`).
export const DEFINITION_TRUST_CHANGED_CHANNEL = 'definition_trust_changed';
// How many trust answers, and how many logged answers, a lookup keeps.
const MAX_REMEMBERED_ANSWERS = 10_000;
// How long a lookup keeps the trust it read. A change to the verdicts reaches
// it sooner through `DEFINITION_TRUST_CHANGED_CHANNEL`; this bounds how long
// a lost notification keeps a definition on the answer it had.
const TRUST_TTL_MS = 30_000;
// How long a lookup waits for the Node entry before answering with its own
// builder's, well under the deadline a request gives a definition
// (REQUEST_DEFINITION_DEADLINE_MS). A build left running stores its entry for
// a later lookup.
const NODE_ANSWER_WAIT_MS = 5_000;
// How long a Node build that threw keeps later lookups from trying again, as
// an error entry would. A build that throws stores nothing.
const NODE_FAILURE_TTL_MS = 30_000;
// Cached module errors expire after this interval. When a stale error entry
// is encountered, the prerenderer is called again to get a fresh result.
// This prevents transient prerender failures from being permanently cached.
const ERROR_CACHE_TTL_MS = 30_000; // 30 seconds
// A module error row that records a render failing to finish
// (`isTransientModuleError`) expires sooner: after the wait that a search or
// card operation refused over it tells its caller, so the caller's retry finds
// a fresh render rather than the same row.
const TRANSIENT_ERROR_CACHE_TTL_MS = DEFINITION_RETRY_AFTER_SECONDS * 1000;
// How many renders of a module in a row may fail to finish before its error
// row stops being read as transient. Each re-render of such a module can hold
// a prerender tab until it times out, and the short TTL above would otherwise
// queue one every few seconds for as long as anyone searches the type. Past
// the limit the row is an ordinary error row: it lasts ERROR_CACHE_TTL_MS, and
// a search over the type answers an empty page. A render that succeeds, or an
// edit to the module (which deletes the row), starts the count again.
export const TRANSIENT_MODULE_FAILURE_LIMIT = 3;
// How long a populate's lease lasts without renewal. The holder renews it
// on a timer for as long as its populate runs, so this is not a cap on the
// populate: it bounds how long a holder that died mid-populate keeps its
// peers from the module. It is also how long a waiting peer sleeps between
// re-reads when no NOTIFY wakes it, so a dead holder's key is claimed again
// within about one lease of its last renewal.
const COALESCE_LEASE_MS = 30_000;
// How long a peer keeps waiting on a live lease before giving up with an
// error. Long enough for a healthy holder to work through every population
// candidate, prerender retries included; a holder still renewing past it is
// stuck, and the error surfaces that instead of hanging the caller.
const COALESCE_MAX_WAIT_MS = 720_000;
// How many times `lookupDefinition` re-runs a populate whose result an
// invalidation discarded out from under it. A populate that loses this race
// returns the post-invalidate cache state — `undefined` once the invalidation
// has deleted the row — which is indistinguishable at the call site from "this
// module does not exist" even though the module is on disk and readable. A
// module write invalidates and then indexes, and the index job invalidates
// again, so any serialization that follows a module write can land inside that
// second invalidation's window. Retrying re-snapshots the generation and
// converges as soon as no invalidation lands mid-populate; the cap keeps an
// invalidation storm from spinning on prerenders instead of surfacing.
const POPULATE_RACE_MAX_ATTEMPTS = 3;
// A module in a realm this server does not host can only be placed by asking
// the realm that holds it, so `buildLookupContext` reaches the network — and
// the cost of that request is set by the far end, not by anything local. An
// origin that accepts no connections spends the platform's connect timeout
// (10s under Node's fetch) before rejecting, and none of that is per-module:
// a search whose filter names types from an unreachable realm pays it once
// per type, and the next search pays the whole bill again.
//
// Three bounds keep it flat. Each probe carries its own deadline, so an
// unreachable origin costs the deadline rather than the platform's timeout —
// generous enough that a realm answering slowly under load is still seen.
// Concurrent probes for the same module and requesting user share one
// request. And a transport failure that a second request does not recover
// from is remembered against the origin that produced it, short-circuiting
// later probes there until the window lapses:
// keyed by origin because a connection that never opens says nothing about
// the path. An HTTP answer — 404 included — is never remembered, since a
// server that answers at all is already fast.
//
// The record's window matches ERROR_CACHE_TTL_MS above, and for the same
// reason: it is long enough that a failure is not re-paid on every request
// that follows it, and short enough that a realm coming back is seen without
// anything having to be restarted or cleared.
const REALM_PROBE_TIMEOUT_MS = 5_000;
const REALM_PROBE_UNREACHABLE_TTL_MS = ERROR_CACHE_TTL_MS;
// How many requests one probe makes before a transport failure is recorded
// against the origin, and the pause between them. A failure that is not the
// deadline is usually fast — a connection refused, reset or dropped — so a
// second request costs little, and a record for a one-off failure costs every
// lookup under the origin for the whole window. See probeAttempts.
const REALM_PROBE_TRANSPORT_ATTEMPTS = 2;
const REALM_PROBE_RETRY_PAUSE_MS = 100;
// How many unreachable origins are remembered at once. Sized well above the
// number of realms any one deployment federates with, so the cap is a guard
// against caller-supplied origins accumulating rather than a working limit.
const REALM_PROBE_UNREACHABLE_MAX = 100;
const modulesTableCoerceTypes: TypeCoercion = Object.freeze({
  definitions: 'JSON',
  deps: 'JSON',
  error_doc: 'JSON',
});

function canonicalURL(
  url: string,
  relativeTo: string | undefined,
  virtualNetwork: VirtualNetwork,
): string {
  // Resolve registered prefix identifiers (e.g. @cardstack/catalog/foo)
  // to real URLs so that realm-membership checks and DB lookups work.
  if (virtualNetwork.isRegisteredPrefix(url)) {
    try {
      return toFetchableForm(virtualNetwork.toURL(url), virtualNetwork);
    } catch (_e) {
      // fall through to normal URL handling
    }
  }
  try {
    let parsed = new URL(url, relativeTo);
    parsed.search = '';
    parsed.hash = '';
    return toFetchableForm(parsed, virtualNetwork);
  } catch (_e) {
    let stripped = url.split('#')[0] ?? url;
    return stripped.split('?')[0] ?? stripped;
  }
}

// A base-realm module resolves to a real URL (e.g.
// `http://localhost:4201/base/X`), but that realm is reachable in-process
// only under its virtual-alias URL (`https://cardstack.com/base/X`) — the
// alias is what the loader's mounted handler / origin-matched auth
// interceptor recognizes. A direct fetch of the bare real URL bypasses
// that and fails at the transport, poisoning the module's definition
// entry. When a real→virtual URL mapping is registered (only base today),
// return the alias form so the definition-load target is fetchable.
// Realms with no alias map (user realms, catalog, …) are served at their
// real URL and are returned unchanged.
function toFetchableForm(real: URL, virtualNetwork: VirtualNetwork): string {
  let virtual = virtualNetwork.mapURL(real, 'real-to-virtual');
  return (virtual ?? real).href;
}

function normalizeExecutableURL(url: string): string {
  return trimExecutableExtension(rri(url));
}

// Application-level dedup key. Coalesces two concurrent lookups only when
// they would hit the same (resolvedRealmURL, cache_scope, auth_user_id,
// moduleURL) lookup context. This does NOT mirror the modules-table primary
// key exactly: file_alias variants are intentionally not coalesced, because
// a caller asking for an extensionless path walks a different
// populationCandidates loop than a caller asking for `foo.gts` directly —
// coalescing them could strand one behind the other's narrower search.
//
// A load of the lookup's second builder's entries keys apart from one of its
// own builder's, after the module, so an invalidation drops both.
function inFlightKey(args: {
  resolvedRealmURL: string;
  moduleURL: string;
  cacheScope: CacheScope;
  cacheUserId: string;
  builder?: DefinitionBuilder;
}): string {
  return `${args.resolvedRealmURL}|${args.moduleURL}|${args.cacheScope}|${args.cacheUserId}${args.builder ? `|${args.builder.name}` : ''}`;
}

// Module-generation key. Intentionally keyed on (realm, moduleURL) — not
// (realm, moduleURL, scope, user) — because the invalidation paths that
// bump it don't discriminate by cache scope or auth user (they delete all
// rows for the URL), so every scope/user combo for the same URL shares
// one counter.
function moduleGenerationKey(
  resolvedRealmURL: string,
  moduleURL: string,
): string {
  return `${resolvedRealmURL}|${moduleURL}`;
}

function parseJsonValue<T>(value: T | string | null): T | null {
  if (value == null) {
    return null;
  }
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T;
    } catch (_err) {
      return null;
    }
  }
  return value as T;
}

// Sets a key, keeping at most MAX_REMEMBERED_ANSWERS keys: the oldest set
// goes first.
function remember<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_REMEMBERED_ANSWERS) {
    map.delete(map.keys().next().value!);
  }
}

class NodeWaitExceeded extends Error {}

// What `promise` resolves to, unless it takes longer than NODE_ANSWER_WAIT_MS.
async function withinNodeWait<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new NodeWaitExceeded(
                `the Node entry took longer than ${NODE_ANSWER_WAIT_MS}ms`,
              ),
            ),
          NODE_ANSWER_WAIT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    // A build left running settles later; its rejection needs a sink.
    promise.catch(() => {});
  }
}

// Whether two trust answers trust the same definitions.
function sameTrust(
  a: Map<string, DefinitionTrust> | undefined,
  b: Map<string, DefinitionTrust>,
): boolean {
  return (
    a !== undefined &&
    a.size === b.size &&
    [...b].every(([name, { trusted }]) => a.get(name)?.trusted === trusted)
  );
}

export type CacheScope = 'public' | 'realm-auth';
type LocalRealm = Pick<Realm, 'url' | 'getRealmOwnerUserId' | 'visibility'> &
  // A realm that has this answers both questions from one read of its
  // permissions.
  Partial<Pick<Realm, 'ownerAndVisibility'>>;

export interface DefinitionCacheEntry {
  definitions: Record<string, ModuleDefinitionResult | ErrorEntry>;
  deps: string[];
  error?: ErrorEntry;
  cacheScope: CacheScope;
  authUserId?: string;
  resolvedRealmURL: string;
  createdAt?: number;
  // Which builder made the entry. Only a batch read and `nodeEntriesFor` say.
  builder?: string;
}

export interface DefinitionCacheEntryQuery {
  moduleUrls: string[];
  cacheScope: CacheScope;
  authUserId: string;
  resolvedRealmURL: string;
}

export type DefinitionCacheEntries = Record<string, DefinitionCacheEntry>;

interface WriteToDatabaseCacheParams {
  moduleUrl: string;
  moduleAlias: string;
  definitions: Record<string, ModuleDefinitionResult | ErrorEntry>;
  deps: string[];
  errorDoc: ErrorEntry | undefined;
  resolvedRealmURL: string;
  cacheScope: CacheScope;
  authUserId: string;
  // Server-observed render timings + host-side breadcrumbs flattened from
  // the prerender response's `meta` block (same shape as
  // `boxel_index.diagnostics`). Lets operators query slow / hung
  // module renders the same way they query slow / hung card renders.
  diagnostics?: Diagnostics;
  createdAt: number;
  builder: DefinitionBuilder;
}

export class FilterRefersToNonexistentTypeError extends Error {
  codeRef: ResolvedCodeRef;
  // Set when the lookup failed for a reason that says nothing about whether
  // the type exists: its module's prerender timed out or its server was
  // unavailable (a cached error row of that kind), or every populate was
  // discarded by an invalidation. A search must not read such a failure as
  // "this type has no cards" — that answer is a confident `ok, 0` for a type
  // that may have thousands — so it surfaces as a retryable 503 instead.
  transient: boolean;

  constructor(
    codeRef: ResolvedCodeRef,
    opts?: { cause?: unknown; transient?: boolean },
  ) {
    super(
      opts?.transient
        ? `The definition of ${codeRef.name} in "${codeRef.module}" could not be read just now (its module did not finish loading); retry the request`
        : `Your filter refers to a nonexistent type: import { ${codeRef.name} } from "${codeRef.module}". If this type exists, it may be caused by a stale modules cache. Clearing the "modules" table in the database can fix this.`,
    );
    this.name = 'FilterRefersToNonexistentTypeError';
    this.codeRef = codeRef;
    this.transient = Boolean(opts?.transient);
    if (opts?.cause !== undefined) {
      (this as any).cause = opts.cause;
    }
    // make sure instances of this Error subclass behave like instances of the subclass should
    Object.setPrototypeOf(this, new.target.prototype);
  }
}
export function isFilterRefersToNonexistentTypeError(
  error: unknown,
): error is FilterRefersToNonexistentTypeError {
  return error instanceof FilterRefersToNonexistentTypeError;
}

// A lookup failure that is not evidence the type is absent (see
// `FilterRefersToNonexistentTypeError#transient`).
export function isTransientDefinitionLookupError(
  error: unknown,
): error is FilterRefersToNonexistentTypeError {
  return isFilterRefersToNonexistentTypeError(error) && error.transient;
}

// A module error row that records the prerender failing to finish rather than
// the module failing to load, while the module's renders have failed that way
// no more than TRANSIENT_MODULE_FAILURE_LIMIT times in a row. A lookup that
// reads it does not know whether the type exists, and the row expires after
// TRANSIENT_ERROR_CACHE_TTL_MS rather than ERROR_CACHE_TTL_MS.
export function isTransientModuleError(error: ErrorEntry | undefined): boolean {
  return (
    isTransientModuleFailure(error) &&
    (error?.error.consecutiveTransientFailures ?? 1) <=
      TRANSIENT_MODULE_FAILURE_LIMIT
  );
}

// A module error that records the prerender failing to finish, however many
// times in a row: a render timeout (its `renderTimeout` marker, or the title a
// row stored before the marker existed), a renderer that exited mid-render
// (its `rendererCrashed` marker), a fetch that failed at the network layer
// (its `gatewayFailure` marker), or a 502/503/504 from the prerender
// path. Those statuses are read bare because nothing stamps a marker for them
// on a module row. A module whose own load answers one of them is read the
// same way, and the limit keeps that to a few quick re-renders.
function isTransientModuleFailure(error: ErrorEntry | undefined): boolean {
  let status = Number(error?.error?.status);
  return (
    error?.error?.renderTimeout === true ||
    error?.error?.rendererCrashed === true ||
    error?.error?.gatewayFailure === true ||
    error?.error?.title === RENDER_TIMEOUT_TITLE ||
    status === 502 ||
    status === 503 ||
    status === 504
  );
}

// CS-10953 cross-process prerender-coalesce dependency. When provided,
// CachingDefinitionLookup routes its uncached load through the coordinator
// so at most one realm-server process per coalesce key reaches the
// prerenderer; peer processes block on NOTIFY and re-read the populated
// row instead of redundant prerender round-trips.
//
// The winner and the loser are fundamentally different shapes: the
// winner claims the key (an advisory lock or a lease), runs its work and
// emits NOTIFY; the loser is a passive subscriber that the winner's NOTIFY
// (or a timeout) wakes. The two winner methods differ in what the claim
// costs while the work runs: `tryAcquireAndRun` pins one connection for a
// lock transaction, which suits short DB-bound work that can run on that
// connection; `tryLeaseAndRun` holds no connection, which suits work that
// waits on something outside the database.
//
// The winner methods return a discriminated union rather than throwing
// on contention because contention is the expected loser path, not an
// error condition.
//
// `waitForKey` resolves on either the NOTIFY or the timeout — both are
// acceptable handoffs back to the caller's loop. The loop's next
// iteration re-reads the cache; on healthy peer the row is now there
// and the loop exits.
//
// Sqlite/in-memory deployments don't construct a coordinator —
// CachingDefinitionLookup runs its uncoordinated path when this is
// undefined.
export interface PopulateCoordinator {
  // Try to acquire the cross-process coalesce lock for `coalesceKey`. If
  // acquired, run `fn` inside the same transaction as the lock + emit
  // pg_notify on the populate channel + commit. If contended, return
  // `{ acquired: false }` immediately so the caller can transition to
  // the loser path.
  //
  // `fn` receives the pinned querier that holds the advisory lock. DB
  // work it does through that querier shares the lock's single pinned
  // connection rather than checking out additional pool clients — which
  // matters because each distinct coalesce key wins its own lock, so a
  // burst of N distinct-key winners would otherwise pin N connections
  // AND each need another for its own queries, deadlocking the pool when
  // N approaches the pool ceiling. Work that waits on something outside
  // the database belongs in `tryLeaseAndRun`, since the lock connection
  // stays pinned for as long as `fn` runs.
  tryAcquireAndRun<T>(
    coalesceKey: string,
    fn: (querier: Querier) => Promise<T>,
  ): Promise<{ acquired: true; result: T } | { acquired: false }>;
  // Try to claim the cross-process lease for `coalesceKey`. If claimed, run
  // `fn` holding no database connection, renewing the lease every third of
  // `leaseMs` while it runs, then delete the lease and emit the same NOTIFY
  // `tryAcquireAndRun` does, whether `fn` resolved or threw. If another claim
  // is live, return `{ acquired: false }` immediately.
  //
  // For work that waits on something outside the database, such as a
  // prerender. A lock transaction would pin a pooled connection for that
  // whole wait, and the prerender's own module fetches back into the realm
  // server need pool connections of their own. `fn` checks out connections
  // through the shared dbAdapter one statement at a time, so it never holds
  // one while asking for another.
  //
  // Because a live holder keeps renewing, `leaseMs` does not limit how long
  // `fn` may run. It bounds how long a holder that died mid-`fn` keeps the
  // key from its peers, so peers waiting on the key should re-check at about
  // that interval rather than wait for a NOTIFY that a dead holder never
  // sends.
  tryLeaseAndRun<T>(
    coalesceKey: string,
    leaseMs: number,
    fn: () => Promise<T>,
  ): Promise<{ acquired: true; result: T } | { acquired: false }>;
  // Wait until a NOTIFY for `coalesceKey` arrives on the populate
  // channel, or `timeoutMs` elapses — whichever comes first. Resolves in
  // both cases. The caller's loop re-reads the cache regardless of
  // which path resolved.
  waitForKey(coalesceKey: string, timeoutMs: number): Promise<void>;
}

// Public option shape for definition lookup calls. `priority` is forwarded to
// the prerender server when a cache miss requires a sub-prerender — same
// numeric scale as worker-job priority (`systemInitiatedPriority` for
// background work, `userInitiatedPriority` for user-driven work). Callers in
// the indexer thread their job
// priority through here so user-initiated reindex work doesn't silently
// downgrade to background priority for its module sub-renders.
export interface DefinitionLookupOptions {
  priority?: number;
  // Shares what this lookup reads with the other lookups of the scope (see
  // `DefinitionReadScope`).
  readScope?: DefinitionReadScope;
}

// Which failed builds a populate leaves out of the cache.
type SkipErrorPersist = 'none' | 'unfinished' | 'all';

type LoadDefinitionCacheEntryArgs = {
  moduleURL: string;
  realmURL: string;
  resolvedRealmURL: string;
  cacheScope: CacheScope;
  cacheUserId: string;
  prerenderUserId: string;
  priority?: number;
  skipErrorPersist?: SkipErrorPersist;
  notBefore?: number;
  reloadModules?: boolean;
  acceptExpiredErrors?: boolean;
  // Loads the entries of this builder in place of the lookup's own. Only the
  // Node option's builder is passed.
  builder?: DefinitionBuilder;
};

type ResolvedLookupContext = {
  realmURL: string;
  resolvedRealmURL: string;
  cacheScope: CacheScope;
  cacheUserId: string;
  prerenderUserId: string;
  // Whether a realm this server serves holds the module.
  isLocal: boolean;
};

// The Node builder's definitions, which a lookup answers with where they are
// trusted (ADR 075). `NodeDefinitions.promotion` makes one.
export interface NodeDefinitionPromotion {
  builder: DefinitionBuilder;
  // Whether each definition of each module is trusted, by export
  // (`moduleTrust`), in the order given.
  trust(modules: NodeModuleEntry[]): Promise<Map<string, DefinitionTrust>[]>;
  // See `DefinitionLookup.nodeEntriesFor`.
  entriesFor(
    moduleURLs: string[],
    userId: string,
    deadline: number,
  ): Promise<DefinitionCacheEntry[]>;
  // Whether the Node builder reads the module: a realm on this server holds
  // it, and its owner is on this server's homeserver.
  serves(moduleURL: string): Promise<boolean>;
}

// A module's Node entry, with the module's URL as the lookup spells it.
interface NodeModuleEntry {
  moduleURL: string;
  entry: DefinitionCacheEntry;
}

export interface CachingDefinitionLookupOptions {
  // Answers a single definition with the Node builder's where it is trusted,
  // and a whole module with the Node builder's entry where the module is
  // promoted (`isPromoted`). Otherwise it answers with the lookup's own
  // builder's.
  node?: NodeDefinitionPromotion;
}

// A module's Node entry with the trust of its definitions, or why there is
// none to use.
type NodeModule =
  | {
      entry: DefinitionCacheEntry;
      trust: Map<string, DefinitionTrust>;
      reason?: undefined;
    }
  | {
      entry?: undefined;
      reason: Exclude<DefinitionAnswerReason, UntrustedReason>;
      error?: unknown;
    };

// One row of a batch read.
interface ReadModule {
  url: string;
  alias: string | null;
  entry: DefinitionCacheEntry;
}

// What the definition lookups of one piece of work read once and then share:
// each realm's lookup context, which a lookup reads from the realm's
// permissions (who owns the realm, and whether it is public), and each
// module's cached definitions. A search makes one for itself, so the lookups
// that compile its filter share their reads; a caller that runs several
// searches for one request can hand them all the same one. A lookup without a
// scope reads both again, so a change to a realm's permissions or to a module
// takes effect on its next lookup. A lookup with a scope answers as the
// scope's first lookup read them, so a scope lives no longer than the request
// it serves. An invalidation of a module is the exception: a lookup that
// starts after it reads the module again. A read that fails, finds no module,
// or finds a module whose render did not finish is not kept, so a later
// lookup in the scope tries again.
export class DefinitionReadScope {
  readonly contexts = new Map<string, Promise<ResolvedLookupContext | null>>();
  readonly entries = new Map<
    string,
    Promise<DefinitionCacheEntry | undefined>
  >();
}

// Explicit cache context for a read-through populate. Callers that
// already know the realm context (the worker's module pre-warm, which runs
// against a bare lookup that has no registered realm and thus cannot
// self-resolve a context) supply it directly instead of relying on
// `buildLookupContext`'s `#realms` / remote-probe resolution.
export interface PopulateDefinitionCacheEntryArgs {
  moduleURL: string;
  realmURL: string;
  resolvedRealmURL: string;
  cacheScope: CacheScope;
  cacheUserId: string;
  prerenderUserId: string;
  priority?: number;
  // Stores a failed build as an error entry, as an on-demand lookup does. Off
  // for a speculative populate, whose errors no reader asked for. `finished`
  // stores only an error a build ran to the end to find. One that didn't
  // finish, such as a render timeout, says nothing about the module, and a
  // reader whose own build could finish would be answered with it. Nor does it
  // store an error over an entry that has none, which readers can use.
  persistErrors?: boolean | 'finished';
  // Builds the module again when its entry was created before this time.
  notBefore?: number;
  // See `DefinitionBuildRequest`.
  reloadModules?: boolean;
  // Answers with an error entry past its lifetime instead of building the
  // module again, unless the build that left it didn't finish.
  acceptExpiredErrors?: boolean;
  // Answers with the Node entry of a promoted module, in a lookup with the
  // Node option. Without it a populate reads and builds only the lookup's own
  // builder's entries, as pre-warm and the shadow need.
  followPromotion?: boolean;
}

export interface DefinitionDropOptions {
  // The generation of the index pass whose settling drops the entries. The
  // pass's `shadow_index` job starts when it commits, so it may have built
  // Node entries by the time the pass settles. Those read the source the pass
  // indexed, and nothing would build them again, so a drop that names the
  // pass leaves the Node entries whose build started after its commit.
  committedGeneration?: number;
}

export type CachedDefinitionEntryResult =
  | { status: 'not-cached' }
  | { status: 'missing-export' }
  | { status: 'module-error' }
  | { status: 'found'; entry: ModuleDefinitionResult };

export interface DefinitionLookup {
  lookupDefinition(
    codeRef: ResolvedCodeRef,
    opts?: DefinitionLookupOptions,
  ): Promise<Definition>;
  // The type's whole entry: its definition together with the adoption chain
  // recorded beside it, the type itself and every type it descends from up to
  // the root of its family, each keyed the way an index row's `types` records
  // a card's. One read, so the two describe the same module. Resolved exactly
  // as `lookupDefinition` resolves the type, and refused where it would be.
  lookupDefinitionEntry(
    codeRef: ResolvedCodeRef,
    opts?: DefinitionLookupOptions,
  ): Promise<ModuleDefinitionResult>;
  // Like lookupDefinition but does not trigger a prerenderer call or
  // populate missing definitions. It may still perform lookup-context
  // resolution (including remote visibility probing) before reading from the
  // database cache. Returns undefined when the definition is not yet cached.
  lookupCachedDefinition(
    codeRef: ResolvedCodeRef,
  ): Promise<Definition | undefined>;
  // Like lookupCachedDefinition, never rendering a module, but it says why
  // there is no definition: the cache doesn't hold the module yet
  // (`not-cached`), the cached module has no such export
  // (`missing-export`), or the cached render of the module, or of the
  // export's definition, failed (`module-error`; an error row expires, so the
  // module renders again later). It answers with the whole entry, the type's
  // adoption chain included.
  lookupCachedDefinitionEntry(
    codeRef: ResolvedCodeRef,
  ): Promise<CachedDefinitionEntryResult>;
  // A module's whole cache entry, every export it defines, read without
  // rendering anything. Undefined when the cache doesn't hold the module yet.
  lookupCachedModuleEntry(
    moduleURL: string,
  ): Promise<DefinitionCacheEntry | undefined>;
  invalidate(
    moduleURL: string,
    opts?: DefinitionDropOptions,
  ): Promise<string[]>;
  clearRealmDefinitions(
    resolvedRealmURL: string,
    opts?: DefinitionDropOptions,
  ): Promise<void>;
  clearAllDefinitions(): Promise<void>;
  // A counter that moves whenever any definition this lookup serves may have
  // changed, here or in a peer process. A caller that derives an answer from
  // definitions alone can keep it for as long as the counter holds the value
  // it read before it started reading. A lookup without one offers no such
  // guarantee, and its callers read afresh each time.
  definitionGeneration?(): number;
  registerRealm(realm: LocalRealm): void;
  forRealm(realm: LocalRealm): DefinitionLookup;
  getCachedDefinitions(
    moduleUrl: string,
    opts?: DefinitionLookupOptions,
  ): Promise<DefinitionCacheEntry | undefined>;
  // Like getCachedDefinitions, but the caller supplies the cache context
  // explicitly rather than letting `buildLookupContext` self-resolve it.
  // Required by callers running against a lookup with no registered realm
  // (the worker's module pre-warm), where self-resolution returns
  // null and the populate silently no-ops.
  populateDefinitionCacheEntry(
    args: PopulateDefinitionCacheEntryArgs,
  ): Promise<DefinitionCacheEntry | undefined>;
  getCachedDefinitionsBatch(
    query: DefinitionCacheEntryQuery,
  ): Promise<DefinitionCacheEntries>;
  // The Node entries of modules in any realm on this server that `userId` may
  // read, building those the cache lacks. A Node build of a module leaves no
  // entry for the other modules it read, and a batch read finds only one
  // realm's. Leaves out what isn't there by `deadline`. Empty in a lookup
  // without the Node option.
  nodeEntriesFor?(
    moduleURLs: string[],
    userId: string,
    deadline: number,
  ): Promise<DefinitionCacheEntry[]>;
}

interface LookupContext {
  requestingRealm?: LocalRealm;
  readScope?: DefinitionReadScope;
  // Worker-job priority forwarded into sub-`prerenderModule` calls for
  // definition cache misses. Origin is the `x-boxel-job-priority`
  // header on `_federated-search` calls during a prerendered card
  // render — `handle-search` sanitizes the header and passes it into
  // `RealmIndexQueryEngine`'s search opts; the search engine threads
  // it here when it calls `lookupDefinition`.
  priority?: number;
}

interface RemoteRealmProbe {
  isPublic: boolean;
  resolvedRealmURL?: string;
}

// The origin a probe's transport failure is recorded against. A module URL
// that cannot be parsed has no origin to blame, so such a probe is bounded by
// its deadline alone and nothing is remembered.
function originOf(moduleURL: string): string | undefined {
  try {
    return new URL(moduleURL).origin;
  } catch {
    return undefined;
  }
}

// One timer serving both halves of a probe's bound.
//
// `signal` goes on the request, and the reason it aborts with is named
// `AbortError` rather than the `TimeoutError` an `AbortSignal.timeout` would
// raise. That name is load-bearing: the virtual network's retry wrapper
// treats an `AbortError` as caller cancellation and rethrows it, while any
// other rejection enters its retry loop — so a `TimeoutError` here would
// leave attempts running in the background after the deadline had already
// been reported, which is the opposite of a bound.
//
// `expired` settles the caller's own race, so the bound holds even where the
// signal is dropped between here and the socket.
function probeDeadline(ms: number, description: string) {
  let controller = new AbortController();
  let rejectExpired: (reason: unknown) => void;
  let expired = new Promise<never>((_resolve, reject) => {
    rejectExpired = reject;
  });
  // Never surfaces as an unhandled rejection: `settle` attaches a sink, and
  // when the request wins the race the timer is cleared before it can fire.
  expired.catch(() => {});
  let timer = setTimeout(() => {
    let reason = new DOMException(
      `${description} exceeded ${ms}ms`,
      'AbortError',
    );
    controller.abort(reason);
    rejectExpired(reason);
  }, ms);
  return {
    signal: controller.signal,
    expired,
    settle() {
      clearTimeout(timer);
    },
  };
}

// Identifies the caller a probe is answered for, so probes are shared only
// among callers whose visibility answer must agree. `forEach` rather than
// `entries()`: `Headers` is iterable only under a `dom.iterable` lib, and
// this module is type-checked by packages that do not enable one.
function probeAuthKey(headers?: HeadersInit): string {
  if (!headers) {
    return '';
  }
  let parts: string[] = [];
  new Headers(headers).forEach((value, name) => {
    parts.push(`${name}:${value}`);
  });
  return parts.sort().join(',');
}

// The entries that reach a module, as URLs and aliases, by the builder that
// wrote them.
type ConsumersByBuilder = Map<string, Set<string>>;

export class CachingDefinitionLookup implements DefinitionLookup {
  #dbAdapter: DBAdapter;
  #builder: DefinitionBuilder;
  #fetch: typeof fetch;
  #virtualNetwork: VirtualNetwork;
  #realms: LocalRealm[] = [];
  // Dedupes concurrent loadDefinitionCacheEntry calls that would hit the same
  // cache row so a single prerenderer round-trip is shared by all waiters
  // instead of each caller racing to the prerenderer independently.
  #inFlight = new Map<string, Promise<DefinitionCacheEntry | undefined>>();
  // Invalidation generations. Bumped synchronously by invalidate /
  // clearRealmDefinitions / clearAllDefinitions before the DB delete.
  // loadDefinitionCacheEntryUncached snapshots all three values at entry and
  // re-checks them just before persist; if any changed, the in-flight
  // prerender's result is discarded rather than re-inserted, so the cache
  // wipe isn't undone by a prerender that started against pre-invalidation
  // state. Three scopes, matching the three invalidation paths exactly:
  //   - #moduleGenerations: keyed by `${resolvedRealmURL}|${moduleURL}`;
  //     bumped by invalidate() for each URL in its fan-out. Scoping to the
  //     specific URLs avoids spuriously discarding an in-flight prerender
  //     for an unrelated module in the same realm.
  //   - #realmGenerations: keyed by `resolvedRealmURL`; bumped by
  //     clearRealmDefinitions() so every in-flight prerender for that realm is
  //     invalidated, including modules not yet in #moduleGenerations.
  //   - #globalGeneration: bumped by clearAllDefinitions() so every in-flight
  //     prerender is invalidated regardless of realm or module URL.
  #moduleGenerations = new Map<string, number>();
  #realmGenerations = new Map<string, number>();
  #globalGeneration = 0;
  // What `definitionGeneration` reports. It moves with every bump above, and
  // again once an invalidation's delete has committed: between the bump and
  // the delete a reader can still read the row being removed, and an answer
  // derived from that row must not outlive the delete.
  #definitionGeneration = 0;
  // Remote-realm visibility probes. `#probeInFlight` shares one request among
  // concurrent probes of the same module and requesting user;
  // `#unreachableOrigins` maps an origin whose transport failed to the
  // timestamp its record stops applying. See REALM_PROBE_TIMEOUT_MS.
  #probeInFlight = new Map<string, Promise<RemoteRealmProbe | null>>();
  #unreachableOrigins = new Map<string, number>();
  // CS-10953 cross-process prerender coalescer. Optional — when undefined,
  // loadDefinitionCacheEntryUncached runs the original uncoordinated path.
  // Constructed only by the realm-server main when
  // PRERENDER_COALESCE_ACROSS_PROCESSES is enabled and the dbAdapter is pg.
  #populateCoordinator?: PopulateCoordinator;
  // See `CachingDefinitionLookupOptions.node`.
  #node?: NodeDefinitionPromotion;
  // The trust of each Node entry's definitions, by module and cache key, with
  // the entry, the `#trustGeneration` it was read under and when. A change to
  // the verdicts moves the generation (`trustChanged`), an edit replaces the
  // entry, and TRUST_TTL_MS covers a notification that never arrives.
  #trust = new Map<
    string,
    {
      createdAt: number | undefined;
      generation: number;
      readAt: number;
      trust: Promise<Map<string, DefinitionTrust>>;
    }
  >();
  // Moves when the verdicts may have changed: on `trustChanged`, and on a
  // global bump, which is also what a lost notification connection causes.
  // An invalidation of a module needn't move it, since it replaces the entry.
  #trustGeneration = 0;
  // The answer last logged for each definition, so that a line is written
  // only when it changes.
  #answered = new Map<string, string>();
  // Modules whose Node build threw, with when later lookups may try again.
  #nodeFailedUntil = new Map<string, number>();

  // A lookup reads and writes only the entries of its own builder: the
  // prerender tab's, unless it is given another. Invalidation removes every
  // builder's entries for a module, and each builder's entries that reach it
  // by that builder's own deps. The Node option adds the Node builder's
  // entries, where they are trusted (`CachingDefinitionLookupOptions.node`).
  constructor(
    dbAdapter: DBAdapter,
    prerenderer: Prerenderer,
    virtualNetwork: VirtualNetwork,
    createPrerenderAuth: CreatePrerenderAuth,
    populateCoordinator?: PopulateCoordinator,
    options?: CachingDefinitionLookupOptions,
  );
  constructor(
    dbAdapter: DBAdapter,
    builder: DefinitionBuilder,
    virtualNetwork: VirtualNetwork,
    options?: CachingDefinitionLookupOptions,
  );
  constructor(
    dbAdapter: DBAdapter,
    source: Prerenderer | DefinitionBuilder,
    virtualNetwork: VirtualNetwork,
    createPrerenderAuthOrOptions?:
      | CreatePrerenderAuth
      | CachingDefinitionLookupOptions,
    populateCoordinator?: PopulateCoordinator,
    options?: CachingDefinitionLookupOptions,
  ) {
    this.#dbAdapter = dbAdapter;
    if ('build' in source) {
      this.#builder = source;
      options = createPrerenderAuthOrOptions as
        | CachingDefinitionLookupOptions
        | undefined;
    } else {
      this.#builder = new TabDefinitionBuilder(
        dbAdapter,
        source,
        createPrerenderAuthOrOptions as CreatePrerenderAuth,
      );
    }
    this.#fetch = virtualNetwork.fetch;
    this.#virtualNetwork = virtualNetwork;
    this.#populateCoordinator = populateCoordinator;
    this.#node = options?.node;
  }

  async lookupDefinition(
    codeRef: ResolvedCodeRef,
    opts?: DefinitionLookupOptions,
  ): Promise<Definition> {
    return (
      await this.lookupDefinitionEntryWithContext(codeRef, {
        ...(opts?.priority !== undefined ? { priority: opts.priority } : {}),
        ...(opts?.readScope ? { readScope: opts.readScope } : {}),
      })
    ).definition;
  }

  async lookupDefinitionEntry(
    codeRef: ResolvedCodeRef,
    opts?: DefinitionLookupOptions,
  ): Promise<ModuleDefinitionResult> {
    return await this.lookupDefinitionEntryWithContext(codeRef, {
      ...(opts?.priority !== undefined ? { priority: opts.priority } : {}),
      ...(opts?.readScope ? { readScope: opts.readScope } : {}),
    });
  }

  async lookupCachedDefinition(
    codeRef: ResolvedCodeRef,
    contextOpts?: LookupContext,
  ): Promise<Definition | undefined> {
    let result = await this.lookupCachedDefinitionEntry(codeRef, contextOpts);
    return result.status === 'found' ? result.entry.definition : undefined;
  }

  async lookupCachedDefinitionEntry(
    codeRef: ResolvedCodeRef,
    contextOpts?: LookupContext,
  ): Promise<CachedDefinitionEntryResult> {
    let canonicalModuleURL = canonicalURL(
      codeRef.module,
      undefined,
      this.#virtualNetwork,
    );
    let context = await this.buildLookupContext(
      canonicalModuleURL,
      contextOpts,
    );
    if (!context) {
      return { status: 'not-cached' };
    }
    if (this.#node) {
      let node = await this.nodeDefinitionEntry(
        codeRef,
        canonicalModuleURL,
        context,
        () => this.readCachedEntry(canonicalModuleURL, context, this.#node),
      );
      if (node) {
        return { status: 'found', entry: node };
      }
    }
    let cached = await this.readCachedEntry(canonicalModuleURL, context);
    if (!cached) {
      return { status: 'not-cached' };
    }
    // A row can hold definitions and an error_doc together. The export's
    // definition, when the row has one, is the answer, as it always was for
    // lookupCachedDefinition; the error only explains a missing one.
    let entry = this.definitionEntryFor(
      cached.definitions,
      codeRef,
      canonicalModuleURL,
    );
    if (entry && 'definition' in entry) {
      return { status: 'found', entry };
    }
    if (entry || cached.error) {
      return { status: 'module-error' };
    }
    return { status: 'missing-export' };
  }

  async lookupCachedModuleEntry(
    moduleURL: string,
    contextOpts?: LookupContext,
  ): Promise<DefinitionCacheEntry | undefined> {
    let canonicalModuleURL = canonicalURL(
      moduleURL,
      undefined,
      this.#virtualNetwork,
    );
    let context = await this.buildLookupContext(
      canonicalModuleURL,
      contextOpts,
    );
    if (!context) {
      return undefined;
    }
    let promoted =
      this.#node &&
      (await this.promotedModuleEntry(canonicalModuleURL, context, () =>
        this.readCachedEntry(canonicalModuleURL, context, this.#node),
      ));
    return (
      promoted ?? (await this.readCachedEntry(canonicalModuleURL, context))
    );
  }

  // A module's cache entry under the first of its candidate URLs that has
  // one, read without building anything. The lookup's own builder's, unless
  // the Node option is given.
  private async readCachedEntry(
    canonicalModuleURL: string,
    { cacheUserId, cacheScope, resolvedRealmURL }: ResolvedLookupContext,
    node?: NodeDefinitionPromotion,
  ): Promise<DefinitionCacheEntry | undefined> {
    for (let candidateURL of this.populationCandidates(canonicalModuleURL)) {
      let cached = await this.readFromDatabaseCache(
        candidateURL,
        cacheScope,
        cacheUserId,
        resolvedRealmURL,
        node?.builder,
      );
      if (cached) {
        return cached;
      }
    }
    return undefined;
  }

  // The Node builder's entry for a definition, when the definition is trusted.
  // Otherwise undefined, and the caller answers with its own builder's entry
  // exactly as without the Node option. `readNodeEntry` reads, or builds, the
  // module's Node entry. Which builder answered, and why not Node, is logged
  // when it changes.
  private async nodeDefinitionEntry(
    codeRef: ResolvedCodeRef,
    canonicalModuleURL: string,
    context: ResolvedLookupContext,
    readNodeEntry: () => Promise<DefinitionCacheEntry | undefined>,
  ): Promise<ModuleDefinitionResult | undefined> {
    let answer: { entry: ModuleDefinitionResult; due: boolean } | undefined;
    let reason: DefinitionAnswerReason | undefined;
    let node = await this.nodeModule(
      canonicalModuleURL,
      context,
      readNodeEntry,
    );
    if (!node.entry) {
      reason = node.reason;
    } else {
      let found = this.definitionEntryFor(
        node.entry.definitions,
        codeRef,
        canonicalModuleURL,
      );
      if (found?.type !== 'definition') {
        reason = 'not-built';
      } else {
        let trust = node.trust.get(codeRef.name) ?? {
          trusted: false,
          reason: 'never-checked',
        };
        if (trust.trusted) {
          answer = { entry: found, due: trust.due };
        } else {
          reason = trust.reason;
        }
      }
    }
    if (
      this.logAnswer(codeRef, canonicalModuleURL, context, answer, reason) &&
      !node.entry &&
      node.error !== undefined
    ) {
      // Once per change, as the line is, rather than on every lookup while
      // the Node build keeps failing.
      log.warn(
        `could not read the Node definition of ${codeRef.name} in ${canonicalModuleURL}; answering with the ${this.#builder.name}'s: ${describeErrorChain(node.error)}`,
      );
    }
    return answer?.entry;
  }

  // The Node builder's entry for a whole module, when the module is promoted
  // (`isPromoted`). Otherwise undefined, as `nodeDefinitionEntry` answers.
  private async promotedModuleEntry(
    canonicalModuleURL: string,
    context: ResolvedLookupContext,
    readNodeEntry: () => Promise<DefinitionCacheEntry | undefined>,
  ): Promise<DefinitionCacheEntry | undefined> {
    let node = await this.nodeModule(
      canonicalModuleURL,
      context,
      readNodeEntry,
    );
    if (node.entry) {
      return isPromoted(node.trust) ? node.entry : undefined;
    }
    if (node.error !== undefined) {
      log.warn(
        `could not read the Node entry of ${canonicalModuleURL}; answering with the ${this.#builder.name}'s: ${describeErrorChain(node.error)}`,
      );
    }
    return undefined;
  }

  // A module's Node entry, read or built by `readNodeEntry`, with the trust of
  // its definitions, or why there is none to use. `error` is there only for
  // the read that failed, not for those that then don't try again for a while.
  private async nodeModule(
    canonicalModuleURL: string,
    context: ResolvedLookupContext,
    readNodeEntry: () => Promise<DefinitionCacheEntry | undefined>,
  ): Promise<NodeModule> {
    let failureKey = `${context.resolvedRealmURL}|${canonicalModuleURL}|${context.cacheScope}|${context.cacheUserId}`;
    let failedUntil = this.#nodeFailedUntil.get(failureKey);
    if (failedUntil !== undefined) {
      if (failedUntil > Date.now()) {
        return { reason: 'node-failed' };
      }
      this.#nodeFailedUntil.delete(failureKey);
    }
    if (!context.isLocal || !(await this.#node!.serves(canonicalModuleURL))) {
      // The Node builder reads only the modules of realms on this server
      // whose owners are on its homeserver.
      return { reason: 'unserved-realm' };
    }
    try {
      let entry = await withinNodeWait(readNodeEntry());
      return entry && !entry.error
        ? {
            entry,
            trust: (
              await this.trustOf(context, [
                { moduleURL: canonicalModuleURL, entry },
              ])
            )[0],
          }
        : { reason: 'not-built' };
    } catch (error) {
      if (!(error instanceof NodeWaitExceeded)) {
        remember(
          this.#nodeFailedUntil,
          failureKey,
          Date.now() + NODE_FAILURE_TTL_MS,
        );
      }
      return { reason: 'node-failed', error };
    }
  }

  // The trust of the definitions of each module's Node entry, read once for
  // each entry and `#trustGeneration`, and again after TRUST_TTL_MS. Those to
  // read are read together.
  private async trustOf(
    {
      resolvedRealmURL,
      cacheScope,
      cacheUserId,
    }: Pick<
      ResolvedLookupContext,
      'resolvedRealmURL' | 'cacheScope' | 'cacheUserId'
    >,
    modules: NodeModuleEntry[],
  ): Promise<Map<string, DefinitionTrust>[]> {
    let toRead: NodeModuleEntry[] = [];
    let startReading!: () => void;
    let reading = new Promise<void>((resolve) => (startReading = resolve)).then(
      () => this.#node!.trust(toRead),
    );
    let answers = modules.map((module) => {
      let { moduleURL, entry } = module;
      let key = `${resolvedRealmURL}|${moduleURL}|${cacheScope}|${cacheUserId}`;
      let cached = this.#trust.get(key);
      let isSame =
        cached?.createdAt === entry.createdAt &&
        cached?.generation === this.#trustGeneration;
      if (cached && isSame && Date.now() - cached.readAt < TRUST_TTL_MS) {
        return cached.trust;
      }
      let index = toRead.push(module) - 1;
      let trust = reading.then((read) => read[index]);
      if (cached && isSame) {
        // Read again only because it is old. If that finds a change no
        // notification told of, answers derived from definitions must not
        // outlive it.
        let before = cached.trust;
        trust = trust.then(async (now) => {
          if (!sameTrust(await before.catch(() => undefined), now)) {
            this.#definitionGeneration++;
          }
          return now;
        });
      }
      let read = {
        createdAt: entry.createdAt,
        generation: this.#trustGeneration,
        readAt: Date.now(),
        trust,
      };
      remember(this.#trust, key, read);
      trust.catch(() => {
        if (this.#trust.get(key) === read) {
          this.#trust.delete(key);
        }
      });
      return trust;
    });
    if (toRead.length > 0) {
      startReading();
    }
    return await Promise.all(answers);
  }

  // Logs which builder answered for a definition, and why not Node, when that
  // differs from what this lookup last logged for it. A lookup is made on
  // every request, so a line per answer would be far too many. True when it
  // logged.
  private logAnswer(
    codeRef: ResolvedCodeRef,
    canonicalModuleURL: string,
    { resolvedRealmURL, cacheScope, cacheUserId }: ResolvedLookupContext,
    answer: { due: boolean } | undefined,
    reason: DefinitionAnswerReason | undefined,
  ): boolean {
    let key = `${resolvedRealmURL}|${canonicalModuleURL}|${codeRef.name}|${cacheScope}|${cacheUserId}`;
    let logged = answer
      ? `node ${answer.due}`
      : `${this.#builder.name} ${reason}`;
    if (this.#answered.get(key) === logged) {
      return false;
    }
    remember(this.#answered, key, logged);
    emitNodeIndex({
      event: 'definition-answer',
      realmURL: resolvedRealmURL,
      module: trimExecutableExtension(canonicalModuleURL),
      name: codeRef.name,
      cacheScope,
      ...(answer
        ? { builder: 'node', due: answer.due }
        : { builder: this.#builder.name, reason: reason! }),
      indexerVersion: this.#node!.builder.version,
    });
    return true;
  }

  // Called when the verdicts on a module's definitions change, here or in a
  // peer process (`DEFINITION_TRUST_CHANGED_CHANNEL`), which can change which
  // builder a lookup with the Node option answers with. A lookup without it
  // answers as before, so nothing moves.
  trustChanged(): void {
    if (this.#node) {
      this.#trustGeneration++;
      this.#definitionGeneration++;
    }
  }

  async getCachedDefinitions(
    moduleUrl: string,
    opts?: DefinitionLookupOptions,
  ): Promise<DefinitionCacheEntry | undefined> {
    let canonicalModuleURL = canonicalURL(
      moduleUrl,
      undefined,
      this.#virtualNetwork,
    );
    let context = await this.buildLookupContext(canonicalModuleURL);
    if (!context) {
      return undefined;
    }
    let {
      realmURL,
      cacheUserId,
      prerenderUserId,
      cacheScope,
      resolvedRealmURL,
    } = context;
    let args: LoadDefinitionCacheEntryArgs = {
      moduleURL: canonicalModuleURL,
      realmURL,
      resolvedRealmURL,
      cacheScope,
      cacheUserId,
      prerenderUserId,
      priority: opts?.priority,
    };
    return (
      (await this.loadPromotedModuleEntry(context, args)) ??
      (await this.loadDefinitionCacheEntry(args))
    );
  }

  // The Node entry of a promoted module, built from source when the cache
  // lacks it, which renders nothing in a tab.
  private async loadPromotedModuleEntry(
    context: ResolvedLookupContext,
    args: LoadDefinitionCacheEntryArgs,
  ): Promise<DefinitionCacheEntry | undefined> {
    let node = this.#node;
    return (
      node &&
      (await this.promotedModuleEntry(
        args.moduleURL,
        context,
        async () =>
          (
            await this.loadRetryingInvalidated(undefined, {
              ...args,
              builder: node.builder,
            })
          ).moduleEntry,
      ))
    );
  }

  async populateDefinitionCacheEntry(
    args: PopulateDefinitionCacheEntryArgs,
  ): Promise<DefinitionCacheEntry | undefined> {
    let { persistErrors, followPromotion, ...context } = args;
    let moduleURL = canonicalURL(
      args.moduleURL,
      undefined,
      this.#virtualNetwork,
    );
    if (followPromotion) {
      // The caller has placed the module. `serves` says whether the Node
      // builder reads it.
      let promoted = await this.loadPromotedModuleEntry(
        { ...context, isLocal: true },
        { ...context, moduleURL },
      );
      if (promoted) {
        return promoted;
      }
    }
    return await this.loadDefinitionCacheEntry({
      ...context,
      moduleURL,
      // Pre-warm is speculative and best-effort: the module pre-warm sweeps
      // every realm `.gts`/`.gjs` to prime sibling card modules, so it
      // also touches modules that aren't cards and fail to prerender
      // (e.g. a non-card `realm.gts`). Persisting those errors would
      // pollute the modules cache with rows no reader asked for. Skip
      // error persistence here; if a module is genuinely needed and
      // genuinely errors, the on-demand lookup during the visit phase
      // re-derives and caches the error.
      skipErrorPersist:
        persistErrors === 'finished'
          ? 'unfinished'
          : persistErrors
            ? 'none'
            : 'all',
    });
  }

  private async query(expression: Expression, coerceTypes?: TypeCoercion) {
    return await query(this.#dbAdapter, expression, coerceTypes);
  }

  private async loadDefinitionCacheEntry(
    args: LoadDefinitionCacheEntryArgs,
  ): Promise<DefinitionCacheEntry | undefined> {
    let key = inFlightKey(args);
    let existing = this.#inFlight.get(key);
    if (existing) {
      return await existing;
    }
    let pending: Promise<DefinitionCacheEntry | undefined>;
    // Two paths inside #inFlight:
    //   - With a populate coordinator: coordinated path claims
    //     a lease on the coalesceKey around the prerender so at most one
    //     realm-server process per coalesceKey reaches the prerenderer;
    //     peer processes block on NOTIFY and re-read the populated row.
    //     Inert at N=1.
    //   - Without a coordinator (default): original uncoordinated path
    //     runs the prerender and persist directly. This is the path
    //     used by every test that doesn't construct a coordinator and
    //     by sqlite/in-memory deployments.
    // Callers searching different realms share this entry — the key names a
    // module and a cache scope, not a requester — so its database work runs as
    // shared work (see `DBAdapter.withSharedWork`).
    let load = () =>
      this.#populateCoordinator
        ? this.loadDefinitionCacheEntryCoordinated(
            args,
            this.#populateCoordinator,
          )
        : this.loadDefinitionCacheEntryUncached(args);
    let core: Promise<DefinitionCacheEntry | undefined> =
      this.#dbAdapter.withSharedWork?.(load) ?? load();
    pending = core.finally(() => {
      // Identity-check before deletion: an invalidation path may have
      // dropped our entry mid-flight, after which a newer caller can
      // install their own pending under the same key. Deleting
      // unconditionally would remove that newer entry and break coalescing
      // for its subsequent waiters. We only clean up if the map still
      // points at *this* pending promise.
      if (this.#inFlight.get(key) === pending) {
        this.#inFlight.delete(key);
      }
    });
    this.#inFlight.set(key, pending);
    return await pending;
  }

  // CS-10953 cross-process prerender coalescer. Wraps the uncoordinated
  // body in a lease + NOTIFY-wait loop so at most one process per
  // coalesceKey reaches the prerenderer.
  //
  // Iteration shape:
  //   1. Read the cache (cheap; avoids contending the lease on hits).
  //   2. Try to claim the lease via the coordinator.
  //   3. Winner: run the uncoordinated body under the lease — re-reads
  //      cache (double-check), prerenders, persists. Coordinator deletes
  //      the lease and emits NOTIFY. Return the result.
  //   4. Loser: wait for peer's NOTIFY (or timeout). Loop back.
  //
  // The lease, not a lock transaction, is what keeps peers out, so the
  // winner holds no pooled connection while it waits on the prerender.
  // That prerender fetches the module and its dependencies back from realm
  // servers that need pool connections of their own to answer; a burst of
  // cold modules holding one connection apiece for the length of their
  // prerenders would starve those fetches, and every other page load with
  // them. Each statement the body runs checks out one connection and
  // returns it, so no step of a populate waits for a connection while
  // holding another.
  //
  // The outer loop is bounded by COALESCE_MAX_WAIT_MS so a holder that
  // keeps renewing but never finishes surfaces as an error instead of
  // silently hanging its peers.
  //
  // Error semantics:
  //   - If the uncoordinated body throws, the coordinator deletes the
  //     lease, emits NOTIFY so waiting peers retry at once, and rethrows.
  //     Error caching persists transient errors as error rows with a
  //     TTL, so subsequent callers read the cached error rather than
  //     re-running the prerender — the retry loop terminates naturally.
  //   - Generation-changed (invalidate ran during prerender): the body
  //     returns the post-invalidate cache state (undefined or fresher
  //     row); coordinator notifies regardless so peer waiters wake
  //     promptly. Same observable behavior as N=1 generation-mismatch.
  private async loadDefinitionCacheEntryCoordinated(
    args: LoadDefinitionCacheEntryArgs,
    coordinator: PopulateCoordinator,
  ): Promise<DefinitionCacheEntry | undefined> {
    let coalesceKey = inFlightKey(args);
    let deadline = Date.now() + COALESCE_MAX_WAIT_MS;
    for (;;) {
      // Optimistic pre-claim cache read. On a hit we skip the lease
      // contention entirely; on a miss we proceed to the claim.
      // Mirrors the uncoordinated body's first read — when we win the
      // lease, the body re-reads under it and short-circuits if a peer
      // persisted in between (the double-check).
      let cached = await this.readFromDatabaseCache(
        args.moduleURL,
        args.cacheScope,
        args.cacheUserId,
        args.resolvedRealmURL,
        args.builder,
      );
      if (cached && this.isUsableEntry(cached, args)) {
        return cached;
      }

      let outcome = await coordinator.tryLeaseAndRun(
        coalesceKey,
        COALESCE_LEASE_MS,
        async () => this.loadDefinitionCacheEntryUncached(args),
      );
      if (outcome.acquired) {
        // Winner. Result might be undefined if all populationCandidates
        // produced missing-module errors — that's a legitimate "module
        // does not exist" answer and we surface it as undefined, same as
        // the uncoordinated path.
        return outcome.result;
      }

      // Loser. Block on the holder's NOTIFY, or for one lease length if none
      // comes. On wake, the next iteration's optimistic cache read picks up
      // the holder's populated row; if the holder died instead, its lease
      // has lapsed by then and the claim succeeds.
      let remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          `loadDefinitionCacheEntryCoordinated waited ${COALESCE_MAX_WAIT_MS}ms for ${coalesceKey}; the populate holding its lease appears stuck`,
        );
      }
      await coordinator.waitForKey(
        coalesceKey,
        Math.min(COALESCE_LEASE_MS, remaining),
      );
    }
  }

  private async loadDefinitionCacheEntryUncached({
    moduleURL,
    realmURL,
    resolvedRealmURL,
    cacheScope,
    cacheUserId,
    prerenderUserId,
    priority,
    skipErrorPersist = 'none',
    notBefore = 0,
    reloadModules,
    acceptExpiredErrors,
    builder,
  }: LoadDefinitionCacheEntryArgs): Promise<DefinitionCacheEntry | undefined> {
    let isUsable = (entry: DefinitionCacheEntry) =>
      this.isUsableEntry(entry, { notBefore, acceptExpiredErrors });
    // Real cache-effectiveness signal: a MISS is logged exactly once below,
    // only when the lookup exhausts the cache (primary + every alias/extension
    // candidate) and commits to a prerender. Per-probe DB reads are NOT logged
    // as misses — those alias probes inflate the count with non-real misses.
    // HITs are logged at the DB read itself (the choke point for all callers).
    let prerenderMissLogged = false;
    // Snapshot invalidation generations BEFORE the first await.
    // clearRealmDefinitions (and any future synchronous bump) runs entirely before
    // its first await, so a snapshot taken after an await above would already
    // include the bump and silently match at persist time. Invalidate happens
    // to await before bumping, so this point of failure is asymmetric — but
    // we want both paths to be caught uniformly, so the safe place is entry.
    // If the cache-hit short-circuits below, we never use this snapshot,
    // which is fine — capturing it is a few Map.get calls + struct alloc.
    let startSnapshot = this.snapshotGeneration(resolvedRealmURL, moduleURL);

    let cached = await this.readFromDatabaseCache(
      moduleURL,
      cacheScope,
      cacheUserId,
      resolvedRealmURL,
      builder,
    );
    if (cached && isUsable(cached)) {
      return cached;
    }

    for (let candidateURL of this.populationCandidates(moduleURL)) {
      // The expired row this candidate's render replaces, if any, so a render
      // that fails to finish again continues its count.
      let replaced = cached;
      if (candidateURL !== moduleURL) {
        let candidateCached = await this.readFromDatabaseCache(
          candidateURL,
          cacheScope,
          cacheUserId,
          resolvedRealmURL,
          builder,
        );
        if (candidateCached && isUsable(candidateCached)) {
          return candidateCached;
        }
        replaced = candidateCached ?? cached;
      }
      if (!prerenderMissLogged) {
        keyLog.debug(
          `MISS source=${skipErrorPersist === 'all' ? 'pre-warm' : 'on-demand'} ${fmtKey(moduleURL, cacheScope, cacheUserId, resolvedRealmURL)}`,
        );
        prerenderMissLogged = true;
      }
      let response = await (builder ?? this.#builder).build({
        moduleURL: candidateURL,
        realmURL,
        userId: prerenderUserId,
        priority,
        reloadModules,
      });
      if (
        response.status === 'error' &&
        this.isMissingModuleError(response, candidateURL)
      ) {
        continue;
      }
      if (
        response.status === 'error' &&
        (skipErrorPersist === 'all' ||
          (skipErrorPersist === 'unfinished' &&
            isTransientModuleFailure(response.error)))
      ) {
        // No reader asked for this build, so leave no error state behind
        // for a module that failed to prerender. Returning here without
        // persisting is the same outcome as a miss: whoever genuinely
        // needs the module re-derives and caches the error.
        return undefined;
      }
      if (this.generationChanged(resolvedRealmURL, moduleURL, startSnapshot)) {
        // Invalidate (or a wider cache wipe) ran while we were prerendering.
        // Discard our now-stale result rather than re-inserting it. Fall
        // back to whatever the DB currently has — undefined if the wipe
        // just deleted, or a fresher row if a peer has already
        // re-prerendered post-invalidation.
        let current = await this.readFromDatabaseCache(
          candidateURL,
          cacheScope,
          cacheUserId,
          resolvedRealmURL,
          builder,
        );
        return current && (current.createdAt ?? 0) >= notBefore
          ? current
          : undefined;
      }
      if (response.status === 'error' && skipErrorPersist === 'unfinished') {
        // This build can have waited long enough for a reader's to store an
        // entry meanwhile.
        let current = await this.readFromDatabaseCache(
          candidateURL,
          cacheScope,
          cacheUserId,
          resolvedRealmURL,
          builder,
        );
        if (current && !current.error) {
          return (current.createdAt ?? 0) >= notBefore ? current : undefined;
        }
      }
      return await this.persistDefinitionCacheEntry(
        candidateURL,
        response,
        resolvedRealmURL,
        cacheScope,
        prerenderUserId,
        replaced?.error,
        builder,
      );
    }
    return undefined;
  }

  private snapshotGeneration(
    resolvedRealmURL: string,
    moduleURL: string,
  ): { module: number; realm: number; global: number } {
    return {
      module:
        this.#moduleGenerations.get(
          moduleGenerationKey(resolvedRealmURL, moduleURL),
        ) ?? 0,
      realm: this.#realmGenerations.get(resolvedRealmURL) ?? 0,
      global: this.#globalGeneration,
    };
  }

  // Narrower than `generationChanged`: true only when THIS module was
  // invalidated, ignoring realm-wide and global wipes. `invalidate()` says
  // "these bytes changed, re-derive them", so a populate it discarded is
  // worth re-running. `clearRealmDefinitions` / `clearAllDefinitions` say
  // "drop this realm's (or every) definition now", so a populate they discard
  // stays discarded rather than refilling what the caller just cleared.
  //
  // A wipe landing in the same populate window as a module invalidation is
  // read as the module invalidation and does retry, refilling that one row.
  // That is the deliberate reading: the retry re-derives from current disk
  // bytes, which is the state a wipe exists to force, and answering the
  // caller beats failing a card write over a module that is readable.
  private moduleGenerationChanged(
    resolvedRealmURL: string,
    moduleURL: string,
    snapshot: { module: number; realm: number; global: number },
  ): boolean {
    return (
      (this.#moduleGenerations.get(
        moduleGenerationKey(resolvedRealmURL, moduleURL),
      ) ?? 0) !== snapshot.module
    );
  }

  private generationChanged(
    resolvedRealmURL: string,
    moduleURL: string,
    snapshot: { module: number; realm: number; global: number },
  ): boolean {
    return (
      (this.#moduleGenerations.get(
        moduleGenerationKey(resolvedRealmURL, moduleURL),
      ) ?? 0) !== snapshot.module ||
      (this.#realmGenerations.get(resolvedRealmURL) ?? 0) !== snapshot.realm ||
      this.#globalGeneration !== snapshot.global
    );
  }

  // Public so the cross-instance ModuleCacheInvalidationListener (CS-10952)
  // can replay an invalidation broadcast from a peer realm-server into this
  // process's counters. Internal callers in invalidate() / clearRealmDefinitions()
  // use the same methods. Bumping is idempotent w.r.t. correctness — a
  // double-bump from the self-notify echo is observationally indistinguishable
  // from a single bump because in-flight prerenders only test for snapshot
  // equality, not absolute value.
  //
  // Each bump drops the in-flight entries it invalidates, so the two always
  // move together no matter who bumps. A bump without the drop leaves a
  // populate that started before the invalidation joinable: a caller arriving
  // afterwards coalesces onto it, gets the discarded (empty) result, and —
  // because its own generation snapshot already includes the bump — reads that
  // as "this module has no definition" rather than as a race it should retry.
  // For a `fileSerialization` that is a failed card write for a module sitting
  // readable on disk.
  bumpModuleGeneration(resolvedRealmURL: string, moduleURL: string): void {
    this.#definitionGeneration++;
    let key = moduleGenerationKey(resolvedRealmURL, moduleURL);
    this.#moduleGenerations.set(
      key,
      (this.#moduleGenerations.get(key) ?? 0) + 1,
    );
    this.dropInFlightForRealm(resolvedRealmURL, [moduleURL]);
  }

  bumpRealmGeneration(resolvedRealmURL: string): void {
    this.#definitionGeneration++;
    this.#realmGenerations.set(
      resolvedRealmURL,
      (this.#realmGenerations.get(resolvedRealmURL) ?? 0) + 1,
    );
    this.dropInFlightForRealm(resolvedRealmURL);
  }

  bumpGlobalGeneration(): void {
    this.#definitionGeneration++;
    this.#trustGeneration++;
    this.#globalGeneration += 1;
    this.#inFlight.clear();
  }

  // Whether a populate answers with a cached entry rather than building the
  // module again.
  private isUsableEntry(
    entry: DefinitionCacheEntry,
    {
      notBefore = 0,
      acceptExpiredErrors = false,
    }: Pick<LoadDefinitionCacheEntryArgs, 'notBefore' | 'acceptExpiredErrors'>,
  ): boolean {
    return (
      (entry.createdAt ?? 0) >= notBefore &&
      (!this.isExpiredErrorEntry(entry) ||
        (acceptExpiredErrors && !isTransientModuleFailure(entry.error)))
    );
  }

  // Returns true if the cached entry has a top-level error and has exceeded
  // the error TTL. This causes the entry to be treated as a cache miss so
  // the prerenderer is called again to get a fresh result. This prevents
  // transient prerender failures from being permanently cached.
  private isExpiredErrorEntry(entry: DefinitionCacheEntry): boolean {
    if (!entry.error) {
      return false;
    }
    if (entry.createdAt == null) {
      // No timestamp — treat as expired so we re-validate
      return true;
    }
    let ttl = isTransientModuleError(entry.error)
      ? TRANSIENT_ERROR_CACHE_TTL_MS
      : ERROR_CACHE_TTL_MS;
    return Date.now() - entry.createdAt > ttl;
  }

  private populationCandidates(moduleURL: string): string[] {
    if (hasExecutableExtension(moduleURL)) {
      return [moduleURL];
    }
    return [
      ...PREFERRED_EXECUTABLE_EXTENSIONS.map(
        (extension) => `${moduleURL}${extension}`,
      ),
      moduleURL,
    ];
  }

  private isMissingModuleError(
    response: DefinitionBuildResult,
    moduleURL: string,
  ): boolean {
    if (
      response.error?.type !== 'module-error' ||
      response.error.error.status !== 404
    ) {
      return false;
    }
    let deps = response.error.error.deps ?? [];
    if (deps.length === 0) {
      return true;
    }
    let moduleVariants = new Set(this.moduleURLVariants(moduleURL));
    let moduleBaseURL: URL;
    try {
      moduleBaseURL = new URL(moduleURL);
    } catch (_err) {
      return false;
    }
    return deps.every((dep) => {
      let normalizedDep = this.normalizeDependencyForLookup(dep, moduleBaseURL);
      return moduleVariants.has(normalizedDep);
    });
  }

  // Two keys, because `internalKeyFor` is a total canonicalization only for a
  // realm that has a registered prefix mapping. For one that does, the prefix
  // identifier, the url-mapped alias and the served URL all reduce to the same
  // prefix-form string and the second lookup recomputes the first key.
  //
  // A realm reached through a URL mapping alone does not reduce: `unresolveURL`
  // finds no prefix to fold onto, so the key keeps whichever URL spelling it
  // arrived in, and `canonicalURL` deliberately produces the other one — it
  // maps real back to virtual for fetching. The two spellings therefore key
  // separate entries, and which one a module is stored under depends on the
  // spelling its writer held. The test realm in environment mode is exactly
  // this shape: mapped from `https://localhost:4202/test/` to a per-environment
  // host, with no prefix of its own.
  //
  // So this is not a cross-process concern — both keys come from one
  // VirtualNetwork. It is a same-network, two-URL-spellings concern, and it
  // stops being needed when every realm on this path has a prefix mapping (or
  // the key becomes a total fold over url-mapped aliases).
  private definitionEntryFor(
    definitions: Record<string, ModuleDefinitionResult | ErrorEntry>,
    codeRef: ResolvedCodeRef,
    canonicalModuleURL: string,
  ): ModuleDefinitionResult | ErrorEntry | undefined {
    let entry =
      definitions[internalKeyFor(codeRef, undefined, this.#virtualNetwork)];
    if (!entry && canonicalModuleURL !== codeRef.module) {
      let canonicalModuleId = internalKeyFor(
        { ...codeRef, module: canonicalModuleURL as RealmResourceIdentifier },
        undefined,
        this.#virtualNetwork,
      );
      entry = definitions[canonicalModuleId];
    }
    return entry;
  }

  private async lookupDefinitionEntryWithContext(
    codeRef: ResolvedCodeRef,
    contextOpts?: LookupContext,
  ): Promise<ModuleDefinitionResult> {
    let canonicalModuleURL = canonicalURL(
      codeRef.module,
      undefined,
      this.#virtualNetwork,
    );
    let context = await this.buildLookupContext(
      canonicalModuleURL,
      contextOpts,
    );
    if (!context) {
      throw new FilterRefersToNonexistentTypeError(codeRef, {
        cause: `Could not determine realm owner for module URL: ${codeRef.module}`,
      });
    }
    let {
      realmURL,
      cacheUserId,
      prerenderUserId,
      cacheScope,
      resolvedRealmURL,
    } = context;

    let args: LoadDefinitionCacheEntryArgs = {
      moduleURL: canonicalModuleURL,
      realmURL,
      resolvedRealmURL,
      cacheScope,
      cacheUserId,
      prerenderUserId,
      priority: contextOpts?.priority,
    };

    if (this.#node) {
      let builder = this.#node.builder;
      // A Node build reads the module's source and runs none of its code, so
      // a definition that is trusted renders nothing in a tab.
      let nodeEntry = await this.nodeDefinitionEntry(
        codeRef,
        canonicalModuleURL,
        context,
        async () =>
          (
            await this.loadRetryingInvalidated(contextOpts?.readScope, {
              ...args,
              builder,
            })
          ).moduleEntry,
      );
      if (nodeEntry) {
        return nodeEntry;
      }
    }

    let { moduleEntry, exhaustedByInvalidation } =
      await this.loadRetryingInvalidated(contextOpts?.readScope, args);

    if (!moduleEntry) {
      throw new FilterRefersToNonexistentTypeError(codeRef, {
        transient: exhaustedByInvalidation,
        cause: exhaustedByInvalidation
          ? `Module entry not found for URL: ${codeRef.module} — every one of ${POPULATE_RACE_MAX_ATTEMPTS} populate attempts was discarded by a concurrent invalidation, so the module may be readable on disk and this is not evidence that the type is absent`
          : `Module entry not found for URL: ${codeRef.module}`,
      });
    }

    if (moduleEntry.error) {
      throw new FilterRefersToNonexistentTypeError(codeRef, {
        cause: moduleEntry.error,
        transient: isTransientModuleError(moduleEntry.error),
      });
    }

    let defOrError = this.definitionEntryFor(
      moduleEntry.definitions,
      codeRef,
      canonicalModuleURL,
    );
    if (!defOrError) {
      throw new FilterRefersToNonexistentTypeError(codeRef, {
        cause: `Definition for ${codeRef.name} in module ${codeRef.module} not found`,
      });
    }

    if (defOrError.type === 'definition') {
      return defOrError;
    }

    throw new FilterRefersToNonexistentTypeError(codeRef, {
      cause: `Definition for ${codeRef.name} in module ${codeRef.module} had an error: ${defOrError.error.message ?? 'unknown error'}`,
    });
  }

  // A module's cache entry, read or built, as a lookup of a definition loads
  // it. An empty result means one of two things, and only the generation
  // separates them: the module genuinely has no definition to load, or a
  // populate ran and an invalidation discarded its result before it could
  // persist. Retry only the second — the module is on disk, and the next
  // populate reads it under the post-invalidate generation.
  // `exhaustedByInvalidation` is set when the final attempt ended on a
  // generation change rather than on an empty cache: the two are
  // indistinguishable in the result and only this separates "no such module"
  // from "every populate was discarded".
  private async loadRetryingInvalidated(
    readScope: DefinitionReadScope | undefined,
    args: LoadDefinitionCacheEntryArgs,
  ): Promise<{
    moduleEntry: DefinitionCacheEntry | undefined;
    exhaustedByInvalidation: boolean;
  }> {
    let { resolvedRealmURL, moduleURL } = args;
    for (let attempt = 0; attempt < POPULATE_RACE_MAX_ATTEMPTS; attempt++) {
      let snapshot = this.snapshotGeneration(resolvedRealmURL, moduleURL);
      let moduleEntry = await this.loadDefinitionCacheEntryInScope(
        readScope,
        snapshot,
        args,
      );
      if (
        moduleEntry ||
        !this.moduleGenerationChanged(resolvedRealmURL, moduleURL, snapshot)
      ) {
        return { moduleEntry, exhaustedByInvalidation: false };
      }
      if (attempt + 1 < POPULATE_RACE_MAX_ATTEMPTS) {
        log.debug(
          `definition populate for ${moduleURL} was discarded by a concurrent invalidation; retrying (attempt ${attempt + 2} of ${POPULATE_RACE_MAX_ATTEMPTS})`,
        );
      }
    }
    return { moduleEntry: undefined, exhaustedByInvalidation: true };
  }

  async invalidate(
    moduleURL: string,
    opts?: DefinitionDropOptions,
  ): Promise<string[]> {
    let canonicalModuleURL = canonicalURL(
      moduleURL,
      undefined,
      this.#virtualNetwork,
    );
    let resolvedRealmURL = this.resolveLocalRealmURL(canonicalModuleURL);
    if (!resolvedRealmURL) {
      return [];
    }
    let moduleVariants = this.moduleURLVariants(canonicalModuleURL);
    let consumers: ConsumersByBuilder = new Map();
    await this.collectConsumers(
      canonicalModuleURL,
      resolvedRealmURL,
      consumers,
    );
    let uniqueInvalidations = [
      ...new Set([
        ...moduleVariants,
        ...[...consumers.values()].flatMap((urls) => [...urls]),
      ]),
    ];
    // Order matters: bump the affected modules' generations + drop in-flight
    // synchronously BEFORE awaiting the DB delete. Any in-flight prerender
    // for one of these URLs that completes between this point and the
    // DELETE commit will see the new generation at persist time and discard
    // its result instead of re-inserting a row that this invalidation just
    // removed. Scoping to uniqueInvalidations (rather than the whole realm)
    // leaves unrelated in-flight prerenders in the same realm untouched —
    // their generations are unchanged, their persists proceed normally.
    for (let invalidatedURL of uniqueInvalidations) {
      // Drops the matching in-flight entries as it bumps.
      this.bumpModuleGeneration(resolvedRealmURL, invalidatedURL);
    }
    await this.deleteModuleAliases(
      resolvedRealmURL,
      moduleVariants,
      consumers,
      opts,
    );
    this.#definitionGeneration++;
    await this.notifyDefinitionCacheInvalidations(
      resolvedRealmURL,
      uniqueInvalidations,
    );
    return uniqueInvalidations;
  }

  async clearRealmDefinitions(
    resolvedRealmURL: string,
    opts?: DefinitionDropOptions,
  ): Promise<void> {
    // Realm-scope bump: every in-flight prerender for this realm (any
    // module URL, any scope/user) sees the mismatch at persist time.
    this.bumpRealmGeneration(resolvedRealmURL);
    await this.query([
      'DELETE FROM',
      MODULES_TABLE,
      'WHERE',
      ...(every([
        ['resolved_realm_url =', param(resolvedRealmURL)],
        ...this.exceptBuiltSince(resolvedRealmURL, opts),
      ]) as Expression),
    ]);
    this.#definitionGeneration++;
    await this.notifyRealmDefinitionCacheInvalidation(resolvedRealmURL);
  }

  async clearAllDefinitions(): Promise<void> {
    this.bumpGlobalGeneration();
    await this.query(['DELETE FROM', MODULES_TABLE]);
    this.#definitionGeneration++;
    await this.notifyGlobalDefinitionCacheInvalidation();
  }

  // pg_notify emission helpers. Mirror Realm.#notifyFileChange's best-effort
  // pattern: the local instance's counters and DB row are already updated
  // synchronously before this runs, so a notify failure is a bounded
  // cross-instance staleness window — peers self-heal on their next
  // prerender of the same key. Sequenced after the DELETE rather than
  // wrapped in BEGIN/COMMIT because each invalidation path is a single
  // autocommit DELETE; sequential pg_notify after the DELETE has the same
  // observable effect (peer sees notify only after delete commits).
  // Suppressed for sqlite/in-memory DBAdapters where NOTIFY isn't
  // available; the cross-instance scenario only applies to pg.
  //
  // Payloads are JSON-encoded so a single invalidate() fan-out (which can
  // include the source URL plus its extension variants plus transitive
  // consumers from collectConsumers()) emits one pg_notify carrying
  // the full URL list instead of one per URL. With M peer processes that
  // turns M*N listener wakeups into M; the listener does the same N bumps
  // either way. Postgres caps NOTIFY payloads at 8000 bytes, so the module
  // emitter chunks the URL list to stay under a 7000-byte budget — common
  // case is one notify; pathological fan-out becomes a handful.
  private async notifyDefinitionCacheInvalidations(
    resolvedRealmURL: string,
    moduleURLs: string[],
  ): Promise<void> {
    if (this.#dbAdapter.kind !== 'pg' || moduleURLs.length === 0) {
      return;
    }
    const wrapperBytes = JSON.stringify({
      k: 'module',
      r: resolvedRealmURL,
      m: [],
    }).length;
    const budget = NOTIFY_PAYLOAD_BUDGET - wrapperBytes;
    let chunk: string[] = [];
    let chunkBytes = 0;
    const flush = async () => {
      if (chunk.length === 0) return;
      await this.bestEffortNotify(
        JSON.stringify({ k: 'module', r: resolvedRealmURL, m: chunk }),
      );
      chunk = [];
      chunkBytes = 0;
    };
    for (let moduleURL of moduleURLs) {
      const encodedLen = JSON.stringify(moduleURL).length;
      const addedCost = encodedLen + (chunk.length === 0 ? 0 : 1);
      if (chunkBytes + addedCost > budget && chunk.length > 0) {
        await flush();
      }
      chunk.push(moduleURL);
      chunkBytes += chunk.length === 1 ? encodedLen : addedCost;
    }
    await flush();
  }

  private async notifyRealmDefinitionCacheInvalidation(
    resolvedRealmURL: string,
  ): Promise<void> {
    if (this.#dbAdapter.kind !== 'pg') {
      return;
    }
    await this.bestEffortNotify(
      JSON.stringify({ k: 'realm', r: resolvedRealmURL }),
    );
  }

  private async notifyGlobalDefinitionCacheInvalidation(): Promise<void> {
    if (this.#dbAdapter.kind !== 'pg') {
      return;
    }
    await this.bestEffortNotify(JSON.stringify({ k: 'global' }));
  }

  private async bestEffortNotify(payload: string): Promise<void> {
    try {
      await this.query([
        'SELECT pg_notify(',
        param(MODULE_CACHE_INVALIDATED_CHANNEL),
        ',',
        param(payload),
        ')',
      ]);
    } catch (err: unknown) {
      // Local state is already consistent; cross-instance staleness is
      // bounded and self-healing. Don't fail the invalidation.
      log.warn(
        `pg_notify ${MODULE_CACHE_INVALIDATED_CHANNEL} failed for "${payload}": ${String(err)}`,
      );
    }
  }

  // Drops in-flight entries whose pending prerender result would no longer
  // be valid after a cache wipe, so post-invalidation callers don't join a
  // pre-invalidation promise. If `moduleURLs` is provided, only entries
  // under that realm matching one of those URLs are dropped; otherwise every
  // in-flight entry for the realm is dropped. The already-running prerender
  // round-trip cannot be cancelled and still completes, but because the
  // invalidation path also bumps the module / realm / global generation
  // synchronously before awaiting the DB delete, the in-flight's generation
  // check in loadDefinitionCacheEntryUncached observes the bump before
  // persistDefinitionCacheEntry runs and discards the result via
  // readFromDatabaseCache instead of repopulating the cleared row. This
  // drop step is the in-flight-map half of the same fix: it ensures new
  // callers arriving after the invalidation don't attach to the now-
  // soon-to-be-discarded promise.
  private dropInFlightForRealm(
    resolvedRealmURL: string,
    moduleURLs?: string[],
  ): void {
    if (this.#inFlight.size === 0) {
      return;
    }
    if (!moduleURLs) {
      let prefix = `${resolvedRealmURL}|`;
      for (let key of [...this.#inFlight.keys()]) {
        if (key.startsWith(prefix)) {
          this.#inFlight.delete(key);
        }
      }
      return;
    }
    let prefixes = moduleURLs.map(
      (moduleURL) => `${resolvedRealmURL}|${moduleURL}|`,
    );
    for (let key of [...this.#inFlight.keys()]) {
      if (prefixes.some((prefix) => key.startsWith(prefix))) {
        this.#inFlight.delete(key);
      }
    }
  }

  definitionGeneration(): number {
    return this.#definitionGeneration;
  }

  registerRealm(realm: LocalRealm): void {
    this.#realms.push(realm);
  }

  forRealm(realm: LocalRealm): DefinitionLookup {
    this.registerRealm(realm);
    return new RealmScopedDefinitionLookup(this, realm);
  }

  async lookupDefinitionForRealm(
    codeRef: ResolvedCodeRef,
    realm: LocalRealm,
    opts?: DefinitionLookupOptions,
  ): Promise<Definition> {
    return (
      await this.lookupDefinitionEntryWithContext(codeRef, {
        requestingRealm: realm,
        ...(opts?.priority !== undefined ? { priority: opts.priority } : {}),
        ...(opts?.readScope ? { readScope: opts.readScope } : {}),
      })
    ).definition;
  }

  async lookupDefinitionEntryForRealm(
    codeRef: ResolvedCodeRef,
    realm: LocalRealm,
    opts?: DefinitionLookupOptions,
  ): Promise<ModuleDefinitionResult> {
    return await this.lookupDefinitionEntryWithContext(codeRef, {
      requestingRealm: realm,
      ...(opts?.priority !== undefined ? { priority: opts.priority } : {}),
      ...(opts?.readScope ? { readScope: opts.readScope } : {}),
    });
  }

  // A module's cache entry, read once per `readScope` (see
  // `DefinitionReadScope`) and per `generation`, the caller's snapshot of the
  // module's invalidation generations. An invalidation discards the populates
  // that started before it, and a discarded populate answers the same as a
  // module with no definition. A lookup that starts after the invalidation
  // has a later snapshot, so it never joins such a read (the scope's
  // counterpart of `dropInFlightForRealm`).
  private async loadDefinitionCacheEntryInScope(
    readScope: DefinitionReadScope | undefined,
    generation: { module: number; realm: number; global: number },
    args: LoadDefinitionCacheEntryArgs,
  ): Promise<DefinitionCacheEntry | undefined> {
    if (!readScope) {
      return await this.loadDefinitionCacheEntry(args);
    }
    let key = JSON.stringify([
      args.moduleURL,
      args.resolvedRealmURL,
      args.cacheScope,
      args.cacheUserId,
      generation.module,
      generation.realm,
      generation.global,
      ...(args.builder ? [args.builder.name] : []),
    ]);
    let pending = readScope.entries.get(key);
    if (!pending) {
      pending = this.loadDefinitionCacheEntry(args);
      readScope.entries.set(key, pending);
    }
    // Only this read's own promise: a later lookup may have started another
    // under the same key after an earlier waiter dropped this one.
    let drop = () => {
      if (readScope.entries.get(key) === pending) {
        readScope.entries.delete(key);
      }
    };
    try {
      let entry = await pending;
      if (!entry || isTransientModuleError(entry.error)) {
        drop();
      }
      return entry;
    } catch (e) {
      drop();
      throw e;
    }
  }

  // The lookup context of a module, read once per realm in a `readScope`
  // (see `DefinitionReadScope`).
  private async buildLookupContext(
    moduleURL: string,
    contextOpts?: LookupContext,
  ): Promise<ResolvedLookupContext | null> {
    let readScope = contextOpts?.readScope;
    if (!readScope) {
      return await this.readLookupContext(moduleURL, contextOpts);
    }
    let localRealm = this.localRealmFor(moduleURL);
    let key = localRealm
      ? `local ${localRealm.url}`
      : `remote ${moduleURL} ${contextOpts?.requestingRealm?.url ?? ''}`;
    let pending = readScope.contexts.get(key);
    if (!pending) {
      pending = this.readLookupContext(moduleURL, contextOpts);
      readScope.contexts.set(key, pending);
    }
    let drop = () => {
      if (readScope.contexts.get(key) === pending) {
        readScope.contexts.delete(key);
      }
    };
    try {
      let context = await pending;
      if (!context) {
        drop();
      }
      return context;
    } catch (e) {
      drop();
      throw e;
    }
  }

  // The realm this server serves that holds `moduleURL`, if any.
  private localRealmFor(moduleURL: string): LocalRealm | undefined {
    // `canonicalURL` of an RRI-prefix input resolves to the realm's
    // RESOLVED real URL via `vn.toURL` (e.g. `@cardstack/base/foo` →
    // `https://localhost:4201/base/foo`), while `#realms` is keyed by
    // the user-facing realm URL — typically the virtual alias like
    // `https://cardstack.com/base/`. The direct startsWith check
    // therefore misses local realms whenever the input was RRI form
    // (or whenever realm.url is the virtual alias and the input
    // canonicalised to the resolved URL).
    //
    // Normalize both sides to RRI form via `unresolveURL` (which
    // chases through any registered virtual → real URL mapping and
    // matches against realm-prefix targets) so the comparison is
    // form-agnostic. After normalization, `https://localhost:4201/base/foo`,
    // `https://cardstack.com/base/foo`, and `@cardstack/base/foo` all
    // become `@cardstack/base/foo`.
    let vn = this.#virtualNetwork;
    let normalizedModuleURL = vn.unresolveURL(moduleURL);
    return this.#realms.find((realm) => {
      if (moduleURL.startsWith(realm.url)) {
        return true;
      }
      let normalizedRealmURL = vn.unresolveURL(realm.url);
      return normalizedModuleURL.startsWith(normalizedRealmURL);
    });
  }

  private async readLookupContext(
    moduleURL: string,
    contextOpts?: LookupContext,
  ): Promise<ResolvedLookupContext | null> {
    let localRealm = this.localRealmFor(moduleURL);

    if (localRealm) {
      let { ownerUserId: prerenderUserId, visibility } =
        localRealm.ownerAndVisibility
          ? await localRealm.ownerAndVisibility()
          : {
              ownerUserId: await localRealm.getRealmOwnerUserId(),
              visibility: await localRealm.visibility(),
            };
      let isPublic = visibility === 'public';
      let cacheScope: CacheScope = isPublic ? 'public' : 'realm-auth';

      return {
        realmURL: localRealm.url,
        resolvedRealmURL: localRealm.url,
        cacheScope,
        cacheUserId: isPublic ? '' : prerenderUserId,
        prerenderUserId,
        isLocal: true,
      };
    } else {
      if (!contextOpts?.requestingRealm) {
        return null;
      }
      let requestingOwnerId =
        (await contextOpts.requestingRealm.getRealmOwnerUserId()) ?? '';
      let authHeaders = { 'X-Boxel-Assume-User': requestingOwnerId };
      let probeResult = await this.probeRemoteRealm(moduleURL, authHeaders);
      let isPublic = probeResult?.isPublic ?? false;
      let resolvedRealmURL = probeResult?.resolvedRealmURL;
      if (!resolvedRealmURL) {
        return null;
      }
      let cacheScope: CacheScope = isPublic ? 'public' : 'realm-auth';

      return {
        realmURL: resolvedRealmURL,
        resolvedRealmURL,
        cacheScope,
        cacheUserId: isPublic ? '' : requestingOwnerId,
        prerenderUserId: requestingOwnerId,
        isLocal: false,
      };
    }
  }

  private async probeRemoteRealm(
    moduleURL: string,
    headers?: HeadersInit,
  ): Promise<RemoteRealmProbe | null> {
    let origin = originOf(moduleURL);
    if (origin) {
      let unreachableUntil = this.#unreachableOrigins.get(origin);
      if (unreachableUntil !== undefined) {
        if (unreachableUntil > Date.now()) {
          log.debug(
            `Skipping remote realm visibility probe for ${moduleURL}: ${origin} is recorded unreachable for another ${unreachableUntil - Date.now()}ms`,
          );
          return null;
        }
        this.#unreachableOrigins.delete(origin);
      }
    }

    // The requesting user is part of the key: visibility is answered per
    // caller, so two users probing one module must not share a result.
    let key = `${moduleURL}|${probeAuthKey(headers)}`;
    let inFlight = this.#probeInFlight.get(key);
    if (inFlight) {
      return await inFlight;
    }
    let probe = this.probeRemoteRealmUncoalesced(moduleURL, origin, headers);
    this.#probeInFlight.set(key, probe);
    try {
      return await probe;
    } finally {
      if (this.#probeInFlight.get(key) === probe) {
        this.#probeInFlight.delete(key);
      }
    }
  }

  private async probeRemoteRealmUncoalesced(
    moduleURL: string,
    origin: string | undefined,
    headers?: HeadersInit,
  ): Promise<RemoteRealmProbe | null> {
    let startedAt = Date.now();
    // The deadline is enforced on the caller, not only on the request. The
    // signal is passed as well so the socket is torn down wherever the fetch
    // stack honors it, but a probe must be bounded even where it does not:
    // the request travels through the virtual network's remapping, retry and
    // dispatcher layers, each of which rebuilds it, and a platform connect
    // timeout an order of magnitude longer than this deadline sits underneath
    // them all. Racing here makes the bound hold regardless of which layer
    // the signal survives.
    let deadline = probeDeadline(
      REALM_PROBE_TIMEOUT_MS,
      `remote realm visibility probe for ${moduleURL}`,
    );
    try {
      let result = await this.probeAttempts(
        moduleURL,
        headers,
        deadline,
        startedAt,
      );
      if ('error' in result) {
        let { error, attempts } = result;
        if (origin) {
          this.recordUnreachableOrigin(origin);
        }
        // The error goes into the message itself: a browser console capture
        // renders a separate error argument as "[object Object]", and the
        // cause chain is where a transport failure says what happened (a
        // reset socket, a refused connection, the probe's own deadline).
        log.warn(
          `Failed to probe remote realm visibility for ${moduleURL} after ${attempts} attempt${attempts === 1 ? '' : 's'} in ${Date.now() - startedAt}ms${
            origin
              ? `; treating ${origin} as unreachable for the next ${REALM_PROBE_UNREACHABLE_TTL_MS}ms`
              : ''
          }: ${describeErrorChain(error)}`,
        );
        return null;
      }
      let { response } = result;
      // Any HTTP answer proves the origin is reachable, whatever its status.
      // Clearing here matters when probes for the same origin overlap: one
      // may fail at the transport and record the origin while another is
      // being answered, and leaving that record standing would hide a
      // demonstrably reachable realm — reporting its types as nonexistent —
      // until the window lapsed.
      if (origin) {
        this.#unreachableOrigins.delete(origin);
      }
      if (!response.ok) {
        log.debug(
          `Remote realm visibility probe for ${moduleURL} answered ${response.status} in ${Date.now() - startedAt}ms`,
        );
        return null;
      }
      let publicReadable = response.headers.get(
        'x-boxel-realm-public-readable',
      );
      let resolvedRealmURL =
        response.headers.get('x-boxel-realm-url') ?? undefined;
      return {
        isPublic: Boolean(
          publicReadable &&
          ['true', '1', 'yes'].includes(publicReadable.toLowerCase()),
        ),
        resolvedRealmURL,
      };
    } finally {
      deadline.settle();
    }
  }

  // One probe's requests, all under its single deadline. A request that
  // fails at the transport is made again once, after a short pause, while
  // the deadline still stands: a reset or vanished connection is often a
  // one-off, and the record it would otherwise leave hides every type in the
  // realm for REALM_PROBE_UNREACHABLE_TTL_MS. The deadline itself is never
  // retried. It is the slow, costly failure the record exists to stop
  // paying for, and its abort also ends the pause. A probe that gets no
  // answer resolves with its last error and how many requests it made.
  private async probeAttempts(
    moduleURL: string,
    headers: HeadersInit | undefined,
    deadline: ReturnType<typeof probeDeadline>,
    startedAt: number,
  ): Promise<{ response: Response } | { error: unknown; attempts: number }> {
    for (let attempt = 1; ; attempt++) {
      let request = this.#fetch(moduleURL, {
        method: 'HEAD',
        headers,
        signal: deadline.signal,
      });
      // The abandoned request settles after the race is already lost, so its
      // rejection needs a sink of its own.
      request.catch(() => {});
      try {
        return { response: await Promise.race([request, deadline.expired]) };
      } catch (err) {
        if (
          deadline.signal.aborted ||
          attempt >= REALM_PROBE_TRANSPORT_ATTEMPTS
        ) {
          return { error: err, attempts: attempt };
        }
        // Logged even when the next attempt is answered, so a log shows how
        // often an origin drops a connection that a retry recovers.
        log.warn(
          `Remote realm visibility probe for ${moduleURL} failed at the transport on attempt ${attempt} after ${Date.now() - startedAt}ms; trying again in ${REALM_PROBE_RETRY_PAUSE_MS}ms: ${describeErrorChain(err)}`,
        );
        let pause: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            new Promise((resolve) => {
              pause = setTimeout(resolve, REALM_PROBE_RETRY_PAUSE_MS);
            }),
            deadline.expired,
          ]);
        } catch (deadlineErr) {
          return { error: deadlineErr, attempts: attempt };
        } finally {
          clearTimeout(pause);
        }
      }
    }
  }

  // A filter carries arbitrary module URLs, so the origins reaching this are
  // caller-supplied and unbounded in variety. Expiry alone would not contain
  // the map — a record is only read, and so only retired, when that same
  // origin is probed again, which for a one-off origin never happens — so
  // sweep what has lapsed on the way in and cap what remains. Evicting the
  // oldest insertion is the right sacrifice: it costs one probe the next time
  // that origin is named, and the origins worth remembering are the ones
  // being named repeatedly.
  private recordUnreachableOrigin(origin: string): void {
    let now = Date.now();
    for (let [recorded, expiresAt] of this.#unreachableOrigins) {
      if (expiresAt <= now) {
        this.#unreachableOrigins.delete(recorded);
      }
    }
    // Re-inserting moves the origin to the end of the Map's insertion order,
    // which is what makes the eviction below oldest-first.
    this.#unreachableOrigins.delete(origin);
    this.#unreachableOrigins.set(origin, now + REALM_PROBE_UNREACHABLE_TTL_MS);
    while (this.#unreachableOrigins.size > REALM_PROBE_UNREACHABLE_MAX) {
      let oldest = this.#unreachableOrigins.keys().next();
      if (oldest.done) {
        break;
      }
      this.#unreachableOrigins.delete(oldest.value);
    }
  }

  // The entries of a builder: the lookup's own unless another is given.
  private ownEntries(builder = this.#builder): Expression[] {
    return [
      ['builder =', param(builder.name)],
      ['indexer_version =', param(builder.version)],
    ];
  }

  private async readFromDatabaseCache(
    moduleUrl: string,
    cacheScope: CacheScope,
    authUserId: string,
    resolvedRealmURL: string,
    builder?: DefinitionBuilder,
  ): Promise<DefinitionCacheEntry | undefined> {
    let moduleAlias = normalizeExecutableURL(moduleUrl);
    let rows = (await this.query(
      [
        'SELECT definitions, deps, error_doc, cache_scope, auth_user_id, resolved_realm_url, created_at',
        'FROM',
        MODULES_TABLE,
        'WHERE',
        ...(every([
          ['resolved_realm_url =', param(resolvedRealmURL)],
          ['cache_scope =', param(cacheScope)],
          ['auth_user_id =', param(authUserId)],
          ...this.ownEntries(builder),
          any([
            ['url =', param(moduleUrl)],
            ['file_alias =', param(moduleAlias)],
          ]) as Expression,
        ]) as Expression),
      ],
      modulesTableCoerceTypes,
    )) as {
      definitions: Record<string, ModuleDefinitionResult | ErrorEntry> | null;
      deps: string[] | null;
      error_doc: ErrorEntry | null;
      cache_scope: CacheScope;
      auth_user_id: string | null;
      resolved_realm_url: string | null;
      created_at: string | null;
    }[];

    // Only HITs are logged here — a HIT (row found) is unambiguous. A "no
    // rows" result is just one probe (primary URL or an alias/extension
    // candidate) and is NOT a real miss on its own; the real miss is logged
    // once at the prerender-commit point in loadDefinitionCacheEntryUncached.
    if (!rows.length) {
      return undefined;
    }

    keyLog.debug(
      `HIT ${fmtKey(moduleUrl, cacheScope, authUserId, resolvedRealmURL)} alias=${moduleAlias}`,
    );

    let row = rows[0];
    let definitions =
      parseJsonValue<Record<string, ModuleDefinitionResult | ErrorEntry>>(
        row.definitions,
      ) ?? {};
    let deps = parseJsonValue<string[]>(row.deps) ?? [];
    if (!Array.isArray(deps)) {
      deps = [];
    }
    let error = parseJsonValue<ErrorEntry>(row.error_doc) ?? undefined;
    let createdAt = row.created_at ? parseInt(row.created_at) : undefined;
    return {
      definitions,
      deps,
      error,
      cacheScope: row.cache_scope,
      authUserId: row.auth_user_id || undefined,
      resolvedRealmURL: row.resolved_realm_url || '',
      createdAt,
    };
  }

  // The cached entries of several modules, each under its URL and its alias.
  // With the Node option, a promoted module answers with its Node entry and
  // any other with its tab entry. One that has only the other builder's entry
  // answers with that, so that its error and its deps aren't lost. A Node
  // entry that answers for a module that isn't promoted comes without its
  // definitions, which a reader may not use (ADR 075 §1.7).
  async getCachedDefinitionsBatch(
    query: DefinitionCacheEntryQuery,
  ): Promise<DefinitionCacheEntries> {
    if (query.moduleUrls.length === 0) {
      return {};
    }
    let candidateUrls = new Set<string>();
    for (let moduleUrl of query.moduleUrls) {
      let canonicalModuleUrl = canonicalURL(
        moduleUrl,
        undefined,
        this.#virtualNetwork,
      );
      candidateUrls.add(canonicalModuleUrl);
      candidateUrls.add(normalizeExecutableURL(canonicalModuleUrl));
    }
    let params = [...candidateUrls].map((moduleUrl) => [param(moduleUrl)]);
    let moduleList = addExplicitParens(separatedByCommas(params)) as Expression;
    let rows = (await this.query(
      [
        `SELECT url, definitions, deps, error_doc, cache_scope, auth_user_id, resolved_realm_url, file_alias, created_at, builder`,
        'FROM',
        MODULES_TABLE,
        'WHERE',
        ...(every([
          ['resolved_realm_url =', param(query.resolvedRealmURL)],
          ['cache_scope =', param(query.cacheScope)],
          ['auth_user_id =', param(query.authUserId)],
          ...(this.#node
            ? [
                any([
                  every(this.ownEntries()),
                  every(this.ownEntries(this.#node.builder)),
                ]) as Expression,
              ]
            : this.ownEntries()),
          any([
            ['url IN', ...moduleList],
            ['file_alias IN', ...moduleList],
          ]) as Expression,
        ]) as Expression),
      ],
      modulesTableCoerceTypes,
    )) as {
      url: string;
      file_alias: string | null;
      definitions: Record<string, ModuleDefinitionResult | ErrorEntry> | null;
      deps: string[] | null;
      error_doc: ErrorEntry | null;
      cache_scope: CacheScope;
      auth_user_id: string | null;
      resolved_realm_url: string | null;
      created_at: string | null;
      builder: string;
    }[];

    let read = rows.map((row): ReadModule => {
      let deps = parseJsonValue<string[]>(row.deps) ?? [];
      let entry: DefinitionCacheEntry = {
        definitions:
          parseJsonValue<Record<string, ModuleDefinitionResult | ErrorEntry>>(
            row.definitions,
          ) ?? {},
        deps: Array.isArray(deps) ? deps : [],
        error: parseJsonValue<ErrorEntry>(row.error_doc) ?? undefined,
        cacheScope: row.cache_scope,
        authUserId: row.auth_user_id || undefined,
        resolvedRealmURL: row.resolved_realm_url || '',
        ...(row.created_at ? { createdAt: parseInt(row.created_at) } : {}),
        builder: row.builder,
      };
      return { url: row.url, alias: row.file_alias, entry };
    });
    let entries: DefinitionCacheEntries = {};
    for (let { url, alias, entry } of this.#node
      ? await this.oneBuilderPerModule(read, query)
      : read) {
      for (let key of alias ? [url, alias] : [url]) {
        if (!entries[key] || entry.cacheScope === 'realm-auth') {
          entries[key] = entry;
        }
      }
    }
    return entries;
  }

  async nodeEntriesFor(
    moduleURLs: string[],
    userId: string,
    deadline: number,
  ): Promise<DefinitionCacheEntry[]> {
    if (!this.#node || moduleURLs.length === 0) {
      return [];
    }
    try {
      return await this.#node.entriesFor(moduleURLs, userId, deadline);
    } catch (error) {
      log.warn(
        `could not read the Node entries of ${moduleURLs.length} modules: ${describeErrorChain(error)}`,
      );
      return [];
    }
  }

  // Leaves each module in a batch read the entries of one builder (see
  // `getCachedDefinitionsBatch`).
  private async oneBuilderPerModule(
    read: ReadModule[],
    { resolvedRealmURL, cacheScope, authUserId }: DefinitionCacheEntryQuery,
  ): Promise<ReadModule[]> {
    let byModule = new Map<string, { own: ReadModule[]; node: ReadModule[] }>();
    for (let row of read) {
      let module = row.alias ?? row.url;
      let found = byModule.get(module);
      if (!found) {
        found = { own: [], node: [] };
        byModule.set(module, found);
      }
      found[
        row.entry.builder === this.#node!.builder.name ? 'node' : 'own'
      ].push(row);
    }
    // An error, or a module with no definitions, has nothing to trust.
    let candidates = [...byModule].flatMap(([moduleURL, { node }]) =>
      node[0] &&
      !node[0].entry.error &&
      Object.keys(node[0].entry.definitions).length > 0
        ? [{ moduleURL, entry: node[0].entry }]
        : [],
    );
    let trust: Map<string, DefinitionTrust>[] = [];
    try {
      trust = await this.trustOf(
        { resolvedRealmURL, cacheScope, cacheUserId: authUserId },
        candidates,
      );
    } catch (error) {
      log.warn(
        `could not read which modules of ${resolvedRealmURL} are promoted; answering with the ${this.#builder.name}'s entries: ${describeErrorChain(error)}`,
      );
    }
    let promoted = new Set(
      candidates
        .filter((_, i) => trust[i] && isPromoted(trust[i]))
        .map(({ moduleURL }) => moduleURL),
    );
    return [...byModule].flatMap(([moduleURL, { own, node }]) => {
      if (promoted.has(moduleURL)) {
        return [node[0]];
      }
      return own.length > 0
        ? own
        : node.map((row) => ({
            ...row,
            entry: { ...row.entry, definitions: {} },
          }));
    });
  }

  private async writeToDatabaseCache({
    moduleUrl,
    moduleAlias,
    definitions,
    deps,
    errorDoc,
    resolvedRealmURL,
    cacheScope,
    authUserId,
    diagnostics,
    createdAt,
    builder,
  }: WriteToDatabaseCacheParams): Promise<void> {
    await this.query([
      'INSERT INTO',
      MODULES_TABLE,
      ...(addExplicitParens(
        separatedByCommas([
          ['url'],
          ['file_alias'],
          ['definitions'],
          ['deps'],
          ['error_doc'],
          ['created_at'],
          ['resolved_realm_url'],
          ['cache_scope'],
          ['auth_user_id'],
          ['diagnostics'],
          ['builder'],
          ['indexer_version'],
        ]),
      ) as Expression),
      'VALUES',
      ...(addExplicitParens(
        separatedByCommas([
          [param(moduleUrl)],
          [param(moduleAlias)],
          [param(JSON.stringify(definitions ?? {}))],
          [param(JSON.stringify(deps ?? []))],
          [
            param(
              errorDoc
                ? JSON.stringify({
                    ...errorDoc,
                    error: clampSerializedError(errorDoc.error),
                  })
                : null,
            ),
          ],
          [param(createdAt)],
          [param(resolvedRealmURL)],
          [param(cacheScope)],
          [param(authUserId)],
          [param(diagnostics ? JSON.stringify(diagnostics) : null)],
          [param(builder.name)],
          [param(builder.version)],
        ]),
      ) as Expression),
      'ON CONFLICT ON CONSTRAINT modules_pkey DO UPDATE SET',
      ...(separatedByCommas([
        ['file_alias = excluded.file_alias'],
        ['definitions = excluded.definitions'],
        ['deps = excluded.deps'],
        ['error_doc = excluded.error_doc'],
        ['created_at = excluded.created_at'],
        ['resolved_realm_url = excluded.resolved_realm_url'],
        ['diagnostics = excluded.diagnostics'],
      ]) as Expression),
    ]);
  }

  // `replacedError` is the error of the expired row this render replaces, if
  // any. A render that fails to finish after one that also did continues its
  // count (`consecutiveTransientFailures`); any other outcome starts afresh.
  private async persistDefinitionCacheEntry(
    moduleUrl: string,
    response: DefinitionBuildResult,
    resolvedRealmURL: string,
    cacheScope: CacheScope,
    userId: string,
    replacedError?: ErrorEntry,
    builder = this.#builder,
  ): Promise<DefinitionCacheEntry> {
    keyLog.debug(
      `WRITE ${response.status === 'error' ? '(error) ' : ''}${fmtKey(moduleUrl, cacheScope, cacheScope === 'public' ? '' : userId, resolvedRealmURL)}`,
    );
    let entryURL = new URL(moduleUrl);
    let normalizedDeps = this.normalizeDependencies(
      response.deps ?? [],
      entryURL,
    );
    let errorEntry = response.error ?? undefined;
    if (errorEntry) {
      errorEntry = {
        ...errorEntry,
        error: {
          ...errorEntry.error,
          additionalErrors: errorEntry.error.additionalErrors ?? null,
        },
      };
      errorEntry = this.mergeErrorDeps(errorEntry, normalizedDeps, entryURL);
      errorEntry = await this.appendDependencyErrors(
        errorEntry,
        entryURL,
        resolvedRealmURL,
        cacheScope,
        cacheScope === 'public' ? '' : userId,
        builder,
      );
      if (isTransientModuleFailure(errorEntry)) {
        let priorRun = isTransientModuleFailure(replacedError)
          ? (replacedError?.error.consecutiveTransientFailures ?? 1)
          : 0;
        errorEntry = {
          ...errorEntry,
          error: {
            ...errorEntry.error,
            consecutiveTransientFailures: priorRun + 1,
          },
        };
      }
    }
    let deps = normalizedDeps;
    if (errorEntry?.error.deps?.length) {
      deps = [...new Set([...deps, ...errorEntry.error.deps])];
    }
    let createdAt = response.startedAt ?? Date.now();
    let cacheEntry: DefinitionCacheEntry = {
      definitions: response.definitions ?? {},
      deps,
      error: errorEntry,
      cacheScope,
      authUserId: cacheScope === 'public' ? undefined : userId,
      resolvedRealmURL,
      createdAt,
    };
    await this.writeToDatabaseCache({
      moduleUrl,
      moduleAlias: normalizeExecutableURL(moduleUrl),
      definitions: cacheEntry.definitions,
      deps: cacheEntry.deps,
      errorDoc: cacheEntry.error,
      resolvedRealmURL,
      cacheScope,
      authUserId: cacheScope === 'public' ? '' : userId,
      diagnostics: flattenPrerenderMeta(response.meta),
      createdAt,
      builder,
    });
    return cacheEntry;
  }

  private resolveLocalRealmURL(moduleURL: string): string | null {
    let localRealm = this.#realms.find((realm) =>
      moduleURL.startsWith(realm.url),
    );
    return localRealm?.url ?? null;
  }

  private normalizeDependencyForLookup(dep: string, relativeTo: URL): string {
    let canonical = canonicalURL(dep, relativeTo.href, this.#virtualNetwork);
    try {
      let url = new URL(canonical);
      if (hasExecutableExtension(url.href)) {
        return trimExecutableExtension(rri(url.href));
      }
      return url.href;
    } catch (_err) {
      return canonical;
    }
  }

  private normalizeDependencies(deps: string[], relativeTo: URL): string[] {
    let normalized = new Set<string>();
    for (let dep of deps ?? []) {
      let value = this.normalizeDependencyForLookup(dep, relativeTo);
      if (value) {
        normalized.add(value);
      }
    }
    return [...normalized];
  }

  private errorKey(error: SerializedError): string {
    return JSON.stringify({
      id: error.id ?? null,
      message: error.message ?? null,
      status: error.status ?? null,
    });
  }

  private async getModuleErrors(
    deps: string[],
    resolvedRealmURL: string,
    cacheScope: CacheScope,
    authUserId: string,
    builder: DefinitionBuilder,
  ): Promise<SerializedError[]> {
    if (deps.length === 0) {
      return [];
    }
    let depList = addExplicitParens(
      separatedByCommas(deps.map((dep) => [param(dep)])),
    ) as Expression;
    let rows = (await this.query(
      [
        'SELECT error_doc',
        'FROM',
        MODULES_TABLE,
        'WHERE',
        ...(every([
          ['resolved_realm_url =', param(resolvedRealmURL)],
          ['cache_scope =', param(cacheScope)],
          ['auth_user_id =', param(authUserId)],
          ...this.ownEntries(builder),
          any([
            ['url IN', ...depList],
            ['file_alias IN', ...depList],
          ]) as Expression,
        ]) as Expression),
      ],
      modulesTableCoerceTypes,
    )) as { error_doc: ErrorEntry | null }[];

    let errors: SerializedError[] = [];
    for (let row of rows) {
      if (!row.error_doc?.error) {
        continue;
      }
      let normalized = {
        ...row.error_doc.error,
        additionalErrors: row.error_doc.error.additionalErrors ?? null,
      };
      errors.push(normalized);
    }
    return errors;
  }

  private async collectModuleErrors(
    deps: string[],
    relativeTo: URL,
    resolvedRealmURL: string,
    cacheScope: CacheScope,
    authUserId: string,
    builder: DefinitionBuilder,
  ): Promise<SerializedError[]> {
    let pending = new Set<string>();
    let visited = new Set<string>();
    let enqueue = (dep: string, base: URL) => {
      let normalized = this.normalizeDependencyForLookup(dep, base);
      if (!normalized || normalized.endsWith('.json')) {
        return;
      }
      if (visited.has(normalized)) {
        return;
      }
      visited.add(normalized);
      pending.add(normalized);
    };

    for (let dep of deps) {
      enqueue(dep, relativeTo);
    }

    let collected: SerializedError[] = [];
    let seenErrors = new Set<string>();

    while (pending.size > 0) {
      let batchDeps = [...pending];
      pending.clear();
      let errors = await this.getModuleErrors(
        batchDeps,
        resolvedRealmURL,
        cacheScope,
        authUserId,
        builder,
      );
      for (let error of errors) {
        let key = this.errorKey(error);
        if (!seenErrors.has(key)) {
          collected.push(error);
          seenErrors.add(key);
        }
        let base = relativeTo;
        if (error.id) {
          try {
            base = this.#virtualNetwork.toURL(error.id);
          } catch (_err) {
            base = relativeTo;
          }
        }
        for (let dep of error.deps ?? []) {
          enqueue(dep, base);
        }
      }
    }

    return collected;
  }

  private async appendDependencyErrors(
    entry: ErrorEntry,
    entryURL: URL,
    resolvedRealmURL: string,
    cacheScope: CacheScope,
    authUserId: string,
    builder: DefinitionBuilder,
  ): Promise<ErrorEntry> {
    let deps = entry.error.deps ?? [];
    if (deps.length === 0) {
      return entry;
    }
    let dependencyErrors = await this.collectModuleErrors(
      deps,
      entryURL,
      resolvedRealmURL,
      cacheScope,
      authUserId,
      builder,
    );
    if (dependencyErrors.length === 0) {
      return entry;
    }

    let existing = Array.isArray(entry.error.additionalErrors)
      ? [...entry.error.additionalErrors]
      : [];
    let seen = new Set(existing.map((error) => this.errorKey(error)));
    seen.add(this.errorKey(entry.error));
    let added = false;
    for (let error of dependencyErrors) {
      let key = this.errorKey(error);
      if (!seen.has(key)) {
        existing.push(error);
        seen.add(key);
        added = true;
      }
    }
    if (!added) {
      return entry;
    }
    return {
      ...entry,
      error: {
        ...entry.error,
        additionalErrors: existing,
      },
    };
  }

  private mergeErrorDeps(
    entry: ErrorEntry,
    deps: string[] | undefined,
    relativeTo: URL,
  ): ErrorEntry {
    if (!deps || deps.length === 0) {
      return entry;
    }
    let normalizedDeps = deps
      .map((dep) => this.normalizeDependencyForLookup(dep, relativeTo))
      .filter(Boolean);
    let merged = new Set([...(entry.error.deps ?? []), ...normalizedDeps]);
    return {
      ...entry,
      error: {
        ...entry.error,
        deps: [...merged],
      },
    };
  }

  private async itemsThatReference(
    moduleAliases: string[],
    resolvedRealmURL: string,
    builder: string | undefined,
  ): Promise<{ url: string; alias: string; builder: string }[]> {
    if (moduleAliases.length === 0) {
      return [];
    }
    let moduleAliasList = addExplicitParens(
      separatedByCommas(
        moduleAliases.map((moduleAlias) => [param(moduleAlias)]),
      ),
    ) as Expression;
    let rows = (await this.query([
      'SELECT DISTINCT url, file_alias, builder',
      'FROM',
      MODULES_TABLE,
      dbExpression({
        pg: `CROSS JOIN LATERAL jsonb_array_elements_text(
               COALESCE(deps, '[]'::jsonb)
             ) AS dep(value)`,
        sqlite: `CROSS JOIN json_each(COALESCE(deps, '[]')) AS dep`,
      }),
      'WHERE',
      ...(every([
        ['resolved_realm_url =', param(resolvedRealmURL)],
        ['dep.value IN', ...moduleAliasList],
        ...(builder === undefined ? [] : [['builder =', param(builder)]]),
      ]) as Expression),
    ])) as { url: string; file_alias: string | null; builder: string }[];

    return rows.map((row) => ({
      url: row.url,
      alias: row.file_alias ?? row.url,
      builder: row.builder,
    }));
  }

  // Adds to `consumers` the entries whose deps lead to a module. Each step
  // stays among one builder's entries. Builders record different deps for the
  // same module, and what one records is no reason to drop another's entry.
  private async collectConsumers(
    moduleAlias: string,
    resolvedRealmURL: string,
    consumers: ConsumersByBuilder,
    builder?: string,
  ): Promise<void> {
    for (let consumer of await this.itemsThatReference(
      this.moduleURLVariants(moduleAlias),
      resolvedRealmURL,
      builder,
    )) {
      let found = consumers.get(consumer.builder);
      if (!found) {
        found = new Set();
        consumers.set(consumer.builder, found);
      }
      if (found.has(consumer.url)) {
        continue;
      }
      found.add(consumer.url);
      found.add(consumer.alias);
      await this.collectConsumers(
        consumer.alias,
        resolvedRealmURL,
        consumers,
        consumer.builder,
      );
    }
  }

  private moduleURLVariants(moduleURL: string): string[] {
    let canonical = canonicalURL(moduleURL, undefined, this.#virtualNetwork);
    if (!canonical) {
      return [];
    }
    let variants = new Set<string>();
    variants.add(canonical);
    let alias = normalizeExecutableURL(canonical);
    if (alias) {
      variants.add(alias);
      // Also consider extension-based variants so callers can invalidate
      // module cache rows regardless of whether they have a file extension.
      if (!canonical.endsWith('/')) {
        for (let extension of executableExtensions) {
          variants.add(`${alias}${extension}`);
        }
      }
    }
    return [...variants];
  }

  // Leaves out of a delete the entries `DefinitionDropOptions` says to. A pass
  // the ledger doesn't list leaves none out.
  private exceptBuiltSince(
    resolvedRealmURL: string,
    { committedGeneration }: DefinitionDropOptions = {},
  ): Expression[] {
    if (committedGeneration === undefined) {
      return [];
    }
    return [
      [
        `NOT EXISTS (SELECT 1 FROM realm_index_commits c
           WHERE ${MODULES_TABLE}.builder = 'node'
             AND ${MODULES_TABLE}.created_at >= c.committed_at
             AND c.realm_url =`,
        param(resolvedRealmURL),
        'AND c.generation =',
        param(committedGeneration),
        ')',
      ],
    ];
  }

  // Deletes every builder's entries for `moduleAliases`, and each builder's
  // own among `consumers`.
  private async deleteModuleAliases(
    resolvedRealmURL: string,
    moduleAliases: string[],
    consumers: ConsumersByBuilder,
    opts?: DefinitionDropOptions,
  ): Promise<void> {
    if (moduleAliases.length === 0) {
      return;
    }
    let named = (aliases: Iterable<string>) => {
      let aliasList = addExplicitParens(
        separatedByCommas([...aliases].map((alias) => [param(alias)])),
      ) as Expression;
      return any([
        ['url IN', ...aliasList],
        ['file_alias IN', ...aliasList],
      ]) as Expression;
    };
    await this.query([
      'DELETE FROM',
      MODULES_TABLE,
      'WHERE',
      ...(every([
        ['resolved_realm_url =', param(resolvedRealmURL)],
        any([
          named(moduleAliases),
          ...[...consumers].map(
            ([builder, urls]) =>
              every([['builder =', param(builder)], named(urls)]) as Expression,
          ),
        ]) as Expression,
        ...this.exceptBuiltSince(resolvedRealmURL, opts),
      ]) as Expression),
    ]);
  }
}

// Tells every lookup with the Node option, in this process and its peers,
// that the verdicts on a module's definitions changed (see
// `DEFINITION_TRUST_CHANGED_CHANNEL`). Best effort: a peer that misses it
// moves its `definitionGeneration` when its notification connection comes back.
export async function notifyDefinitionTrustChanged(
  dbAdapter: DBAdapter,
  realmURL: string,
  moduleURL: string,
): Promise<void> {
  if (dbAdapter.kind !== 'pg') {
    return;
  }
  let payload = JSON.stringify({ r: realmURL, m: moduleURL });
  try {
    await query(dbAdapter, [
      'SELECT pg_notify(',
      param(DEFINITION_TRUST_CHANGED_CHANNEL),
      ',',
      param(payload),
      ')',
    ]);
  } catch (err: unknown) {
    log.warn(
      `pg_notify ${DEFINITION_TRUST_CHANGED_CHANNEL} failed for "${payload}": ${String(err)}`,
    );
  }
}

export interface RealmOwnerLookup {
  fromModule(
    moduleURL: string,
  ): Promise<{ realmURL: string; userId: string } | null>;
}

class RealmScopedDefinitionLookup implements DefinitionLookup {
  #inner: CachingDefinitionLookup;
  #realm: LocalRealm;

  constructor(inner: CachingDefinitionLookup, realm: LocalRealm) {
    this.#inner = inner;
    this.#realm = realm;
  }

  async lookupDefinition(
    codeRef: ResolvedCodeRef,
    opts?: DefinitionLookupOptions,
  ): Promise<Definition> {
    return await this.#inner.lookupDefinitionForRealm(
      codeRef,
      this.#realm,
      opts,
    );
  }

  async lookupDefinitionEntry(
    codeRef: ResolvedCodeRef,
    opts?: DefinitionLookupOptions,
  ): Promise<ModuleDefinitionResult> {
    return await this.#inner.lookupDefinitionEntryForRealm(
      codeRef,
      this.#realm,
      opts,
    );
  }

  async lookupCachedDefinition(
    codeRef: ResolvedCodeRef,
  ): Promise<Definition | undefined> {
    return await this.#inner.lookupCachedDefinition(codeRef, {
      requestingRealm: this.#realm,
    });
  }

  async lookupCachedDefinitionEntry(
    codeRef: ResolvedCodeRef,
  ): Promise<CachedDefinitionEntryResult> {
    return await this.#inner.lookupCachedDefinitionEntry(codeRef, {
      requestingRealm: this.#realm,
    });
  }

  async lookupCachedModuleEntry(
    moduleURL: string,
  ): Promise<DefinitionCacheEntry | undefined> {
    return await this.#inner.lookupCachedModuleEntry(moduleURL, {
      requestingRealm: this.#realm,
    });
  }

  async invalidate(
    moduleURL: string,
    opts?: DefinitionDropOptions,
  ): Promise<string[]> {
    return await this.#inner.invalidate(moduleURL, opts);
  }

  async clearRealmDefinitions(
    resolvedRealmURL: string,
    opts?: DefinitionDropOptions,
  ): Promise<void> {
    await this.#inner.clearRealmDefinitions(resolvedRealmURL, opts);
  }

  async clearAllDefinitions(): Promise<void> {
    await this.#inner.clearAllDefinitions();
  }

  definitionGeneration(): number {
    return this.#inner.definitionGeneration();
  }

  registerRealm(realm: LocalRealm): void {
    this.#inner.registerRealm(realm);
  }

  forRealm(realm: LocalRealm): DefinitionLookup {
    return this.#inner.forRealm(realm);
  }

  async getCachedDefinitions(
    moduleUrl: string,
    opts?: DefinitionLookupOptions,
  ): Promise<DefinitionCacheEntry | undefined> {
    return await this.#inner.getCachedDefinitions(moduleUrl, opts);
  }

  async populateDefinitionCacheEntry(
    args: PopulateDefinitionCacheEntryArgs,
  ): Promise<DefinitionCacheEntry | undefined> {
    return await this.#inner.populateDefinitionCacheEntry(args);
  }

  async getCachedDefinitionsBatch(
    query: DefinitionCacheEntryQuery,
  ): Promise<DefinitionCacheEntries> {
    return await this.#inner.getCachedDefinitionsBatch(query);
  }

  async nodeEntriesFor(
    moduleURLs: string[],
    userId: string,
    deadline: number,
  ): Promise<DefinitionCacheEntry[]> {
    return await this.#inner.nodeEntriesFor(moduleURLs, userId, deadline);
  }
}
