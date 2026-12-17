import {
  TtlResponseCache,
  type ResponseCacheOutcome,
  type ResponseCacheSummary,
  type Query,
} from '@cardstack/runtime-common';
import { md5 } from 'super-fast-md5';
import { searchRequestKeyHash } from './job-scoped-search-cache.ts';

// Defaults are deliberately conservative: the TTL only needs to cover the
// window in which a burst of clients issues the same query (an index event
// fanning out to every subscribed browser), and the byte cap bounds how much
// heap the cache can hold at its worst — entry bodies are fully-assembled
// federated-search documents that can run to many MB each.
const DEFAULT_TTL_MS = 5_000;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
// Floor between telemetry summary lines. Emission piggybacks on request
// activity, so an idle cache emits nothing and a busy one emits at most one
// line per interval.
const DEFAULT_TELEMETRY_INTERVAL_MS = 30_000;

export const LIVE_SEARCH_CACHE_CHANNEL = 'boxel:live-search-cache';

export type LiveSearchOutcome = ResponseCacheOutcome;
export type LiveSearchCacheSummary = ResponseCacheSummary;

// Per-process coalescing + short-TTL cache for LIVE `_federated-search`
// requests — the callers the job-scoped cache deliberately excludes (no
// `x-boxel-job-id`). Live searches are dominated by many clients rendering
// the same cards: their queries are byte-identical, and every incremental
// index event makes every subscribed client re-issue them at once. Without
// this layer each of those requests runs its own SQL + `loadLinks` assembly
// and stringifies its own multi-MB document — concurrent identical requests
// scale heap linearly and have OOM'd the realm-server in production.
//
// The key is the same canonical `(realms, query, opts)` hash the job-scoped
// cache uses. Freshness is structural rather than temporal: the caller folds
// a generation fingerprint for each searched realm into `opts`, so a swap the
// fingerprint covers changes the key and the next request recomputes.
//
// That fingerprint is scoped to the card types the query's filter is anchored
// on (`search-type-watermarks.ts`), which is what stops one write from
// unreaching every cached search in the realm.
//
// A side-loaded link target is covered by that key even though its own type
// is not anchored: a `linksTo` / `linksToMany` target is a dependency edge, so
// writing it invalidates every row that links to it, those rows are
// re-indexed in the same pass, and the pass stamps their adoption chains.
// What is not covered is a relationship backed by a query field, which the
// dependency extractor deliberately leaves out of `deps`. For that one edge
// the TTL is the staleness bound rather than a retention bound, so it has to
// stay short — here and through `LIVE_SEARCH_CACHE_TTL_MS`.
//
// Sharing across users is safe because the body is a pure function of
// `(realms, query, opts)`, and every input that tells one caller's answer from
// another's is in it: which of the named realms the caller reads outright
// decides whether the key carries a `policyScope` at all, and what each realm
// the caller does not read contributed — the grant filters composed into its
// query, or no rows — is that `policyScope`. Two callers share a body only
// where every realm answered both of them the same way.
//
// That holds while a result's links and query fields are read from other
// realms the same way for everyone. A served search reads them as its reader
// (see `CrossRealmReader`), so a body that read another realm holds what that
// realm let its reader have. Such a body is kept only under its reader's own
// key, and once a query is seen to produce one, later requests for it look up
// their reader's key from the start. A request that joined the computation
// before that was known, and got a body made for someone else, takes an
// admission slot again and computes its own.
//
// One deliberate looseness: `_federated-search` drops a realm that fails to
// mount rather than failing the whole request, so a body computed during a
// transient per-realm failure can be served to TTL-window stragglers. Those
// callers would have received the same degraded body from their own compute
// moments earlier; the short TTL bounds the recovery lag.
// A body, and the reader it was made for where it read another realm as them.
// `shared` says it was computed under the key every reader shares, which is
// where such a body is never kept.
type LiveSearchEntry = { body: string; reader?: string; shared: boolean };

// How many queries the cache remembers as reading another realm, and for how
// long. Forgetting one costs a request that joins a computation for another
// reader a computation of its own, never a body it may not have.
const PER_READER_QUERIES = 1024;
const PER_READER_MEMORY_MS = 10 * 60_000;

export class LiveSearchCache {
  readonly #cache: TtlResponseCache<LiveSearchEntry>;
  readonly #perReader = new Map<string, number>();

  constructor(opts?: {
    ttlMs?: number;
    maxBytes?: number;
    // Floor between telemetry summaries; 0 disables emission.
    telemetryIntervalMs?: number;
    // Test seam: when set, summaries go here instead of the logger.
    emitTelemetry?: (summary: LiveSearchCacheSummary) => void;
  }) {
    this.#cache = new TtlResponseCache<LiveSearchEntry>({
      channel: LIVE_SEARCH_CACHE_CHANNEL,
      envPrefix: 'LIVE_SEARCH_CACHE',
      defaults: {
        ttlMs: DEFAULT_TTL_MS,
        maxBytes: DEFAULT_MAX_BYTES,
        telemetryIntervalMs: DEFAULT_TELEMETRY_INTERVAL_MS,
      },
      // Bodies are JSON and thus overwhelmingly single-byte characters, so
      // string length approximates heap cost.
      sizeOf: (entry) => entry.body.length,
      retain: (entry) => entry.reader === undefined || !entry.shared,
      ...opts,
    });
  }

  #readsPerReader(sharedKey: string): boolean {
    let until = this.#perReader.get(sharedKey);
    if (until === undefined) {
      return false;
    }
    if (until <= Date.now()) {
      this.#perReader.delete(sharedKey);
      return false;
    }
    return true;
  }

  #rememberPerReader(sharedKey: string): void {
    this.#perReader.delete(sharedKey);
    this.#perReader.set(sharedKey, Date.now() + PER_READER_MEMORY_MS);
    if (this.#perReader.size > PER_READER_QUERIES) {
      let oldest = this.#perReader.keys().next().value;
      if (oldest !== undefined) {
        this.#perReader.delete(oldest);
      }
    }
  }

  // `onOutcome` fires the moment the cache decides how it will satisfy the
  // request — before a joiner starts waiting on the in-flight compute, before
  // a hit returns, and as a miss starts its populate — so a caller can act on
  // the decision while the request is still in progress. The realm-server's
  // search admission uses it to hand back the slot of a request that holds no
  // result document of its own.
  //
  // `reader` names who the body is for, and says, once `populate` has
  // resolved, whether that computation read another realm as them.
  async getOrPopulate(args: {
    realms: string[];
    query: Query;
    opts: unknown | undefined;
    populate: () => Promise<string>;
    reader?: { key: string; readOtherRealm: () => boolean };
    // Takes back the admission slot a joiner handed back, before a joiner
    // that was handed a body made for another reader computes its own.
    // Rejects to abandon the request.
    reacquireSlot?: () => Promise<void>;
    onOutcome?: (outcome: LiveSearchOutcome) => void;
  }): Promise<{ body: string; outcome: LiveSearchOutcome }> {
    let { reader } = args;
    let sharedKey = searchRequestKeyHash(args.realms, args.query, args.opts);
    let readerKey = md5(JSON.stringify([sharedKey, reader?.key ?? null]));
    let compute = async (key: string): Promise<LiveSearchEntry> => {
      let body = await args.populate();
      if (!reader?.readOtherRealm()) {
        return { body, shared: key === sharedKey };
      }
      if (key === sharedKey) {
        this.#rememberPerReader(sharedKey);
      }
      return { body, reader: reader.key, shared: key === sharedKey };
    };
    let key = reader && this.#readsPerReader(sharedKey) ? readerKey : sharedKey;
    let { value, outcome } = await this.#cache.getOrPopulate({
      key,
      populate: () => compute(key),
      ...(args.onOutcome ? { onOutcome: args.onOutcome } : {}),
    });
    if (value.reader === undefined || value.reader === reader?.key) {
      return { body: value.body, outcome };
    }
    // Joined a computation made for another reader before this query was
    // known to read another realm. Its admission slot went back as a
    // joiner's, so it takes one again, and its outcome is this lookup's.
    await args.reacquireSlot?.();
    let own = await this.#cache.getOrPopulate({
      key: readerKey,
      populate: () => compute(readerKey),
      ...(args.onOutcome ? { onOutcome: args.onOutcome } : {}),
    });
    return { body: own.value.body, outcome: own.outcome };
  }

  // Observability for tests and debugging.
  get stats() {
    return this.#cache.stats;
  }
}
