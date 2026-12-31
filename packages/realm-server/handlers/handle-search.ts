import type Koa from 'koa';
import {
  buildSearchErrorResponse,
  DURING_PRERENDER_HEADER,
  emitSearchShape,
  emitSearchTiming,
  fetchDefinitionIconFingerprint,
  ifNoneMatchMatches,
  readPubliclyReadablePrerenderEpochs,
  requestedLinkShape,
  sanitizeLoggingCorrelationId,
  SearchBoundError,
  SupportedMimeType,
  X_BOXEL_LINK_SHAPE_HEADER,
  X_BOXEL_LOGGING_CORRELATION_ID_HEADER,
  type CodeRef,
  type DBAdapter,
  type Query,
  type Realm,
  type SearchEntryFieldset,
  type SearchShapeCacheOutcome,
  type VirtualNetwork,
} from '@cardstack/runtime-common';
import type { Requester } from '@cardstack/runtime-common/realm-procedures/requester';
import {
  attributeSearchRequest,
  fetchRequestFromContext,
  reacquireSearchSlot,
  releaseSearchAdmission,
  requesterOfRequest,
  setContextResponse,
  withSearchConnectionTenant,
} from '../middleware/index.ts';
import {
  federatedPayloadOf,
  federatedReadInput,
  federatedRealmsTarget,
  type FederatedTargetDeps,
} from './federated-read-codec.ts';
import type { RealmRegistryReconciler } from '../lib/realm-registry-reconciler.ts';
import type { JobScopedSearchCache } from '../job-scoped-search-cache.ts';
import { LiveSearchCache } from '../live-search-cache.ts';
import {
  resolveSearchGenerations,
  warmSearchTypeWatermarkKeys,
} from '../search-type-watermarks.ts';
import type { ServeCodec } from '../realm-procedures/http.ts';
import type {
  PreparedSearch,
  SearchEntriesInput,
} from '../realm-procedures/procedures/search-entries.ts';
import {
  PRERENDER_JOB_ID_HEADER,
  PRERENDER_JOB_PRIORITY_HEADER,
  sanitizeJobPriorityHeader,
  sanitizePrerenderJobId,
} from '../prerender/prerender-constants.ts';

// Response header naming how the live-search cache satisfied a request:
// `miss` (fresh compute), `join` (awaited an identical in-flight compute), or
// `hit` (served from the TTL window). Diagnostic only — the body is
// byte-identical across the three. Added to the CORS `exposeHeaders` list
// (server.ts) so a cross-origin browser caller can read it, not just
// server-side supertest/curl.
export const LIVE_SEARCH_CACHE_HEADER = 'x-boxel-live-search-cache';

// The federated search's codec (ADR 055 §1.1): the route's own half of
// `/_federated-search`, around the `searchEntries` procedure
// (`realm-procedures/procedures/search-entries.ts`) that `serve` runs. It
// reads the realms `identifyFederatedCaller` found and the headers that
// carry meaning, and answers the prepared search: from the job-scoped cache
// with its ETag and `304`, from the live-search cache, or by computing it,
// cut off at the time budget with a `408`. Cache + ETag ride the job-scoped
// search-cache protocol; the inner key folds every request member that
// changes the body, which the procedure settles, so two requests differing
// on any of them get distinct entries + ETags.
export default function searchCodec(opts: {
  reconciler: RealmRegistryReconciler;
  searchCache?: JobScopedSearchCache;
  // Reads each searched realm's generation fingerprints (the freshness signal
  // the live-search cache keys on). Required — every route wiring passes it.
  dbAdapter: DBAdapter;
  // Resolves a query's type anchors to the `realm_type_generations` keys the
  // live-search cache key is scoped by. The process-wide network every realm
  // is mounted on, so a module named by prefix, real URL or virtual alias
  // normalizes to the one spelling the indexer stamps.
  virtualNetwork: VirtualNetwork;
  // Injectable per test; when unset the handler builds one with production
  // defaults. A test supplies a `ttlMs: 0` cache (coalescing on, retention
  // off) to make two sequential callers each compute.
  liveSearchCache?: LiveSearchCache;
}): ServeCodec<
  SearchEntriesInput,
  PreparedSearch,
  Requester,
  FederatedTargetDeps
> {
  let { reconciler, searchCache, dbAdapter, virtualNetwork } = opts;
  let liveSearchCache = opts.liveSearchCache ?? new LiveSearchCache();
  return {
    target: federatedRealmsTarget,
    input: async (ctxt) => ({
      ...federatedReadInput(ctxt),
      payload: federatedPayloadOf(ctxt),
      duringPrerender: ctxt.get(DURING_PRERENDER_HEADER).length > 0,
      jobPriority: sanitizeJobPriorityHeader(
        ctxt.get(PRERENDER_JOB_PRIORITY_HEADER),
      ),
      prerenderJobId: sanitizePrerenderJobId(ctxt.get(PRERENDER_JOB_ID_HEADER)),
      requestedLinkShape: requestedLinkShape(
        ctxt.get(X_BOXEL_LINK_SHAPE_HEADER),
      ),
      loggingCorrelationId: sanitizeLoggingCorrelationId(
        ctxt.get(X_BOXEL_LOGGING_CORRELATION_ID_HEADER),
      ),
      // A realm's policy admits a caller who presented no credential by the
      // request it sent.
      ...(requesterOfRequest(ctxt).kind === 'anonymous'
        ? { anonymousRequest: await fetchRequestFromContext(ctxt) }
        : {}),
      withTenant: (realms, work) =>
        withSearchConnectionTenant(ctxt, realms, work),
    }),
    // The realms this search does work for: those it reads rows from. Each
    // one's link-shape level follows the requests that name it, and the
    // database connections the search draws on are shared out by them.
    async encode(ctxt, prepared) {
      attributeSearchRequest(ctxt, prepared.working);
      await withSearchConnectionTenant(ctxt, prepared.working, () =>
        respond(ctxt, prepared),
      );
    },
  };

  async function respond(ctxt: Koa.Context, prepared: PreparedSearch) {
    let { shape, timings, startedAt, counts } = prepared;
    let { loggingCorrelationId, prerenderJobId, consumingRealm } =
      prepared.request;
    let cacheOutcome: SearchShapeCacheOutcome = 'none';

    // Called once by whichever path answers the request — a fresh compute, any
    // of the cache outcomes, a 304, the time-budget cutoff, or a throw. The
    // stage timeline rides the caller's correlation id and so is emitted only
    // for an instrumented request; the query-shape line is emitted for every
    // request that got far enough to have a shape, which is what makes a load
    // event replayable from logs alone.
    let emitTelemetry = (override?: { status?: number }) => {
      if (timings && loggingCorrelationId !== null) {
        emitSearchTiming(
          `corr=${loggingCorrelationId}` +
            (prerenderJobId ? ` job=${prerenderJobId}` : '') +
            ` handler=${Date.now() - startedAt}ms ` +
            timings.toLogFragment(),
        );
      }
      emitSearchShape({
        ...shape,
        results: counts.results,
        total: counts.total,
        incomplete: counts.incomplete,
        cache: cacheOutcome,
        status: override?.status ?? ctxt.status,
        totalMs: Date.now() - startedAt,
      });
    };

    // Only a render's search is filed in the job-scoped cache: the job and
    // consuming-realm headers are ones any caller can send.
    let jobId =
      searchCache && prepared.request.duringPrerender ? prerenderJobId : null;
    try {
      await respondWithJobScopedSearchCache(ctxt, {
        searchCache,
        jobId,
        consumingRealm,
        realms: prepared.realms,
        query: prepared.itemQuery,
        opts: prepared.cacheKeyOpts,
        runSearch: prepared.compute,
        emitTelemetry,
        recordCacheOutcome: (outcome) => {
          cacheOutcome = outcome;
        },
        liveSearch: {
          cache: liveSearchCache,
          reader: prepared.reader,
          dbAdapter,
          virtualNetwork,
          typeAnchors: prepared.typeAnchors,
          // Only realms this process already holds. Resolving an anchor's
          // canonical spelling must never be the thing that forces a mount —
          // this request may well be a cache hit, which skips mounting
          // entirely.
          mountedRealm: () => {
            for (let url of prepared.realms) {
              let realm = reconciler.mounted.get(url);
              if (realm) {
                return realm;
              }
            }
            return undefined;
          },
        },
      });
    } catch (e) {
      // Shed while taking a slot again, which answered the request.
      if (e instanceof SearchShedWhileReacquiringSlot) {
        emitTelemetry();
        return;
      }
      // The per-request time budget fired inside `compute`. A time-budgeted
      // search is never cacheable (cacheable ⟹ during-prerender ⟹ no budget), so
      // this only surfaces on the fresh-compute path and leaves no cache entry.
      if (e instanceof SearchBoundError) {
        await setContextResponse(
          ctxt,
          buildSearchErrorResponse(e.message, e.status, {
            code: e.code,
            title: e.title,
            retryAfterSeconds: e.retryAfterSeconds,
          }),
        );
        emitTelemetry();
        return;
      }
      // Koa answers an escaping throw with a 500 once the handler unwinds, so
      // report that rather than the status the context is still carrying.
      emitTelemetry({ status: 500 });
      throw e;
    }
  }
}

// A search the admission gate shed when it took a slot again to compute its
// own body (see `reacquireSearchSlot`). The gate has already answered it.
class SearchShedWhileReacquiringSlot extends Error {}

// The job-scoped cache + ETag/304 protocol for the federated search
// handler. Caching is gated on:
//   (a) `x-boxel-job-id` present and well-formed — only the indexer worker
//       stamps it; live user / API callers never carry it and so always see
//       fresh data,
//   (b) `x-boxel-consuming-realm` present and well-formed — the host's render
//       route only sets it during prerender.
// The caller reads both headers and passes `jobId` (already gated on a
// configured cache) and `consumingRealm`; `cacheable` is their AND.
//
// Cross-realm reads participate: within a single jobId, results are pinned to
// the first observation even if a peer realm swaps its `boxel_index`
// mid-batch — "one consolidated view of the realm-server's state per indexing
// batch". Same-process writes (the batch's own swap) still trip
// `Realm.update`'s onInvalidation, so the cache only freezes peer-realm swaps
// within the job's lifetime. The key carries what separates one caller's
// answer from another's — the realms named, and for each one the caller does
// not read, what its policy contributed — so the cache can't surface results
// across an authorization boundary.
//
// The inner key is `(realms, query, opts)`; `opts` is whatever the caller
// folds in — every request member that changes the body — so two requests
// differing on any of them get distinct entries + ETags. The ETag is
// opaque-but-deterministic over `(jobId, innerKey)`: identical inputs yield
// the same value for an entry's lifetime, and a different jobId yields a
// different value so a stale If-None-Match from a previous batch never matches
// a fresh entry. Both the ETag and the 304 path are reached only by cacheable
// callers; non-indexer traffic falls through to a plain fresh response.
async function respondWithJobScopedSearchCache(
  ctxt: Koa.Context,
  args: {
    searchCache: JobScopedSearchCache | undefined;
    jobId: string | null;
    consumingRealm: string | null;
    realms: string[];
    query: Query;
    opts: unknown;
    runSearch: () => Promise<string>;
    emitTelemetry?: () => void;
    // Which cache, if any, answered — reported before the response is sent so
    // the telemetry emitted alongside it carries the outcome.
    recordCacheOutcome?: (outcome: SearchShapeCacheOutcome) => void;
    liveSearch?: {
      cache: LiveSearchCache;
      // Who the body is for (see `LiveSearchCache.getOrPopulate`).
      reader: { key: string; readOtherRealm: () => boolean } | undefined;
      dbAdapter: DBAdapter;
      virtualNetwork: VirtualNetwork;
      typeAnchors: CodeRef[] | undefined;
      mountedRealm: () => Realm | undefined;
    };
  },
): Promise<void> {
  let { searchCache, jobId, consumingRealm, realms, query, runSearch } = args;
  let emitTelemetry = args.emitTelemetry ?? (() => {});
  let recordCacheOutcome = args.recordCacheOutcome ?? (() => {});
  let cacheable = searchCache && jobId && consumingRealm;
  // Storing a type's icon moves no generation, so a body that shows icons is
  // keyed by the stored ones too. Only a fieldset with the html branch does.
  let iconFingerprint = async () =>
    args.liveSearch &&
    (args.opts as { fieldset?: SearchEntryFieldset }).fieldset?.html
      ? {
          definitionIcons: await fetchDefinitionIconFingerprint(
            args.liveSearch.dbAdapter,
            realms,
          ),
        }
      : {};

  if (cacheable) {
    // Fold each realm's generation fingerprint (index + prerendered-HTML) into
    // the cache key so the ETag advances when either channel does — a cached
    // `304` can't pin an HTML-less or older-rendering result after newer HTML
    // lands. The consuming realm's rides along even when the query does not
    // search it: another writer's pass can commit to that realm while this
    // job runs, and the linked resources a result carries can live there.
    // Purely a key change: it only fragments the cache, and the body a miss
    // produces reflects the current DB state.
    let [generations, definitionIcons] = await Promise.all([
      searchCache!.realmGenerations([...new Set([...realms, consumingRealm!])]),
      iconFingerprint(),
    ]);
    // The reader rides in the key too. A body carries the cards it reaches in
    // another realm as its reader may read them, and the two headers that make
    // a request cacheable are ones any caller can send, so a body filed
    // without its reader could be handed to someone else under the same job
    // id. A job's own renders all read as one reader, so this splits nothing
    // the indexer shares.
    let keyOpts = {
      ...(args.opts as Record<string, unknown>),
      generations,
      ...definitionIcons,
      ...(args.liveSearch?.reader
        ? { reader: args.liveSearch.reader.key }
        : {}),
    };
    let expectedEtag = searchCache!.computeETag({
      jobId: jobId!,
      realms,
      query,
      opts: keyOpts,
    });
    let ifNoneMatch = ctxt.get('If-None-Match');
    if (ifNoneMatch && ifNoneMatchMatches(ifNoneMatch, expectedEtag)) {
      // Only honor 304 when the cache still has the body — a TTL-evicted slot
      // whose ETag the caller happens to remember must fall through and
      // re-populate, otherwise a follow-up request would find nothing to
      // revalidate against.
      let cached = await searchCache!.getCached({
        jobId: jobId!,
        realms,
        query,
        opts: keyOpts,
      });
      if (cached !== undefined) {
        ctxt.status = 304;
        ctxt.set('ETag', expectedEtag);
        recordCacheOutcome('not-modified');
        emitTelemetry();
        return;
      }
    }
    let body = await searchCache!.getOrPopulate({
      jobId: jobId!,
      realms,
      query,
      opts: keyOpts,
      populate: runSearch,
      onOutcome: (decided) =>
        recordCacheOutcome(decided === 'hit' ? 'job-hit' : 'job-miss'),
    });
    await setContextResponse(
      ctxt,
      new Response(body, {
        headers: {
          'content-type': SupportedMimeType.CardJson,
          ETag: expectedEtag,
        },
      }),
    );
    emitTelemetry();
    return;
  }

  // The live (non-indexer) path: coalesce identical concurrent requests and
  // serve a short-TTL cache. The key folds in each realm's generation
  // fingerprints, scoped to the types this query's filter is anchored on — so
  // a swap on one of those types changes the key and the next request
  // recomputes, while a swap on a type the query cannot match leaves the entry
  // reachable. A query with no readable anchors, and one whose anchors have
  // not been resolved to their index keys yet, take the realm-wide
  // generation, which every index batch advances. See
  // `resolveSearchGenerations` for what the scoped key does and does not
  // cover; for a change outside the anchors the TTL is the staleness bound
  // rather than merely a retention bound.
  // A body computed for one caller is served to another only under the same
  // key, and the key carries every input that tells their answers apart: the
  // realms named, and for each one the caller does not read, what its policy
  // contributed (`policyScope`).
  if (args.liveSearch) {
    // Off the critical path: resolves the anchors whose keys are cold or aged
    // out so a later request is scoped, and never blocks this one.
    warmSearchTypeWatermarkKeys({
      anchors: args.liveSearch.typeAnchors,
      virtualNetwork: args.liveSearch.virtualNetwork,
      mountedRealm: args.liveSearch.mountedRealm,
    });
    let [generations, definitionIcons] = await Promise.all([
      resolveSearchGenerations(
        args.liveSearch.dbAdapter,
        realms,
        args.liveSearch.typeAnchors,
        args.liveSearch.virtualNetwork,
      ),
      iconFingerprint(),
    ]);
    // A caller who isn't signed in is served each hosted realm's markup from
    // the copies rendered as one, which stop being served the moment the
    // realm's epoch moves (ADR 062 §1.3). The generations don't move with it,
    // so the epochs key the body too, and a body cached before the move isn't
    // served after it.
    let opts = args.opts as Record<string, unknown>;
    let publiclyReadablePrerenderEpochs = opts.publiclyReadablePrerender
      ? await readPubliclyReadablePrerenderEpochs(
          args.liveSearch.dbAdapter,
          realms,
        )
      : undefined;
    let { body, outcome } = await args.liveSearch.cache.getOrPopulate({
      realms,
      query,
      opts: {
        ...opts,
        generations,
        ...definitionIcons,
        ...(publiclyReadablePrerenderEpochs
          ? { publiclyReadablePrerenderEpochs }
          : {}),
      },
      populate: runSearch,
      ...(args.liveSearch.reader ? { reader: args.liveSearch.reader } : {}),
      reacquireSlot: async () => {
        if (!(await reacquireSearchSlot(ctxt))) {
          throw new SearchShedWhileReacquiringSlot();
        }
      },
      // A joiner or a hit holds no result document of its own, so it stops
      // counting toward the search admission ceiling here rather than when
      // its response ends; the ceiling is then a bound on concurrent
      // computations, which is what holds the heap. The request itself stays
      // counted toward the link-shape policy's reading until its response
      // ends, because it goes on waiting for the computation it joined.
      onOutcome: (decided) => {
        recordCacheOutcome(decided);
        if (decided !== 'miss') {
          releaseSearchAdmission(ctxt);
        }
      },
    });
    // The body is a string the cache may be handing to many requests at once,
    // so it goes to Koa as-is. Wrapping it in a `Response` would encode it into
    // a stream that `setContextResponse` decodes back into a per-request copy;
    // this way a joiner's or a hit's cost on the way out is Koa's own write of
    // the shared string and nothing more.
    ctxt.status = 200;
    ctxt.set('content-type', SupportedMimeType.CardJson);
    ctxt.set(LIVE_SEARCH_CACHE_HEADER, outcome);
    ctxt.body = body;
    emitTelemetry();
    return;
  }

  let body = await runSearch();
  await setContextResponse(
    ctxt,
    new Response(body, {
      headers: { 'content-type': SupportedMimeType.CardJson },
    }),
  );
  emitTelemetry();
}
