import {
  isDestroyed,
  isDestroying,
  registerDestructor,
} from '@ember/destroyable';
import type Owner from '@ember/owner';
import { setOwner } from '@ember/owner';
import { service } from '@ember/service';
import { buildWaiter } from '@ember/test-waiters';
import { tracked, cached } from '@glimmer/tracking';

import { didCancel, restartableTask, task } from 'ember-concurrency';
import { Resource } from 'ember-modify-based-class-resource';

import { difference } from 'lodash-es';
import { isEqual } from 'lodash-es';
import { TrackedArray } from 'tracked-built-ins';

import type {
  QueryResultsMeta,
  ErrorEntry,
  RealmIdentifier,
  RuntimeDependencyTrackingContext,
  SearchEntryResults,
} from '@cardstack/runtime-common';
import {
  subscribeToRealm,
  isFileDefInstance,
  isFileDefCodeRef,
  isClientEvaluable,
  canonicalizeFilterRefs,
  identifyCard,
  isResolvedCodeRef,
  matchInstanceAgainstFilter,
  makeInstanceComparator,
  logger as runtimeLogger,
  canonicalQuerySignature,
  parseSearchURL,
  ri,
  rri,
  searchEntryWireQueryFromQuery,
  wireFilterTypeAnchors,
  RealmPaths,
  runtimeDependencyContextWithSource,
  type CardAPIForMatching,
  type CodeRef,
  type MatchResult,
  type RealmResourceIdentifier,
} from '@cardstack/runtime-common';
import type { Filter, Query } from '@cardstack/runtime-common/query';

import {
  askLiveQuery,
  heldQueryState,
  liveQueryCheckEnabled,
  namesHeldQuery,
  type HeldPage,
  type HeldState,
} from '../lib/live-query-holding';
import {
  LIVE_SEARCH_HASTE_GAP_MS,
  LIVE_SEARCH_PROMPT_REFRESH_MAX_JITTER_MS,
  LIVE_SEARCH_REFRESH_WINDOW_MS,
  LiveSearchRefreshScheduler,
} from '../lib/live-search-refresh-scheduler';
import { LiveSearchTypeGate } from '../lib/live-search-type-gate';
import { canonicalRealmIdentifier } from '../lib/realm-utils';
import { searchErrorEntry } from '../lib/search-error-entry';

import type LoaderService from '../services/loader-service';
import type NetworkService from '../services/network';
import type RealmService from '../services/realm';
import type RealmServerService from '../services/realm-server';
import type StoreService from '../services/store';
import type { CardDef } from '@cardstack/base/card-api';
import type { FileDef } from '@cardstack/base/file-api';
import type { RealmEventContent } from '@cardstack/base/matrix-event';

const waiter = buildWaiter('search-resource:search-waiter');

// Retains Store references for a changing set of instance ids and reconciles
// them as that set changes, releasing all on teardown. `addReference` /
// `dropReference` can mutate tracked Store state (e.g. `autoSaveStates`), so
// reconciliation is deferred to a microtask — it must never run inside the
// tracked computation that declares the set. Used for the live-search
// candidates surfaced by the client-side merge but absent from the server
// result: `updateInstances` references only the server result, so without this
// a displayed candidate at reference count zero could be swept by the Store GC
// while still on screen.
class CandidateReferenceRetainer {
  #held = new Set<string>();
  #desired = new Set<string>();
  #flushScheduled = false;
  #torn = false;

  constructor(
    private getStore: () => StoreService,
    parent: object,
  ) {
    registerDestructor(parent, () => {
      this.#torn = true;
      this.#desired = new Set();
      this.#reconcile();
    });
  }

  // Declare the ids currently in use. Safe to call from a tracked getter — the
  // reference mutation happens later, in a microtask, outside this frame.
  retain(ids: string[]): void {
    if (this.#torn) {
      return;
    }
    this.#desired = new Set(ids);
    if (this.#flushScheduled) {
      return;
    }
    this.#flushScheduled = true;
    queueMicrotask(() => {
      this.#flushScheduled = false;
      if (!this.#torn) {
        this.#reconcile();
      }
    });
  }

  #reconcile(): void {
    if (this.#held.size === 0 && this.#desired.size === 0) {
      return;
    }
    let store = this.getStore();
    for (let id of this.#held) {
      if (!this.#desired.has(id)) {
        store.dropReference(id);
      }
    }
    for (let id of this.#desired) {
      if (!this.#held.has(id)) {
        store.addReference(id);
      }
    }
    this.#held = new Set(this.#desired);
  }
}

export interface Args<T extends CardDef | FileDef = CardDef> {
  named: {
    query: Query | undefined;
    realms: string[] | undefined;
    isLive: boolean;
    isAutoSaved?: boolean;
    storeService?: StoreService;
    // Run this resource's search under the card caps (page, realms,
    // concurrency). Set only by `StoreService.getSearchResource` (the card
    // `@context` surface); host-internal `getSearch` callers leave it unset.
    cardInitiated?: boolean;
    // Take a slot in the store's query-field search lane without the other
    // card caps. Set by query-field resolution, whose fan-out is one search per
    // query field per deserialized card.
    throttled?: boolean;
    // The realm a no-realm card search targets (the realm the `@context` was
    // provided with). Only meaningful with `cardInitiated`.
    getDefaultRealm?: () => string | undefined;
    doWhileRefreshing?: (() => void) | undefined;
    seed?:
      | {
          cards: T[];
          // What this result set is, as against any other the same query could
          // produce. A resource already holding a seed with this identity
          // ignores the seed rather than re-applying it.
          identity?: string;
          // The index generation the producer resolved this set at, and the
          // realm whose counter it belongs to. Together they order this set
          // against one the resource already holds — a generation counts
          // writes within a single realm, so it means nothing without the
          // realm that issued it.
          generation?: number;
          realm?: string;
          searchURL?: string;
          realms?: string[];
          meta?: QueryResultsMeta;
          errors?: ErrorEntry[];
          queryErrors?: Array<{
            realm: string;
            type: string;
            message: string;
            status?: number;
          }>;
          // The IDs the parent's `relationships.{field}.data` named.
          // Used when `cards` is empty because the server skipped the
          // expansion in prerender mode — the resource fetches each
          // ID by URL instead of running a live re-query.
          cardURLs?: string[];
          // The seed's match count is not knowable, so it must not be
          // inferred from the rows. Set when the producer resolved the seed but
          // deliberately reported no total — a query-backed field whose realm
          // failed, for instance, where the count is exactly what the failure
          // withheld. Without this the `meta` fallback below would take the row
          // count for the total and turn "unknown" into "complete".
          totalUnknown?: boolean;
        }
      | undefined;
    dependencyTracking?: RuntimeDependencyTrackingContext | undefined;
    owner: Owner;
  };
}
export class SearchResource<
  T extends CardDef | FileDef = CardDef,
> extends Resource<Args<T>> {
  @service declare private network: NetworkService;
  @service declare private realmServer: RealmServerService;
  @service declare private store: StoreService;
  @service declare private loaderService: LoaderService;
  @service declare private realm: RealmService;
  #storeServiceOverride: StoreService | undefined;
  @tracked private realmsToSearch: RealmIdentifier[] = [];
  // Resist the urge to expose this property publicly as that may entice
  // consumers of this resource to use it in a non-reactive manner (pluck off
  // the instances and throw away the resource).
  // Kept private for tests/internal load bookkeeping.
  private loaded: Promise<void> | undefined;
  private subscriptions: { url: string; unsubscribe: () => void }[] = [];
  // The result set as returned by the server. The publicly-exposed
  // `instances` getter derives from this: for an eligible live search it is
  // reconciled against in-memory Store state (the client-side filtering step);
  // otherwise it is passed through unchanged.
  private _instances = new TrackedArray<T>();
  @tracked private _meta: SearchEntryResults['meta'] = { page: { total: 0 } };
  // The realms the result set held was answered for by a completed search, so
  // the realms whose policy-scoped mark in `_meta` is the server's word for
  // this caller. Empty until a search completes, and again after one fails or a
  // seed replaces its result: a seed is resolved under its owner realm's
  // authority rather than the viewer's, so it carries no mark to go by.
  @tracked private answeredRealms: RealmPaths[] = [];
  @tracked private _errors: ErrorEntry[] | undefined;
  // The card-api slice the client-side matcher/comparator need. Loaded
  // asynchronously for live searches; until it resolves the search behaves as
  // a server-only passthrough. Tracked so the derived result set recomputes
  // once it lands.
  @tracked private matchAPI: CardAPIForMatching | undefined;
  #matchAPILoading = false;
  // The active filter with its `type`/`on` refs rewritten to canonical
  // (defining-module) form, mirroring the rewrite the query engine applies
  // before compiling `types` membership predicates. The matcher compares refs
  // against `identifyCard` of an instance's class — the canonical ref — so a
  // filter carrying a re-export spelling (e.g. file-api's FileDef) must be
  // canonicalized here too or the reconciler would strip the server's correct
  // results. `source` ties the rewrite to the exact filter object it was
  // computed from; `incomplete` means some ref didn't resolve, in which case
  // the search stays a server-only passthrough rather than risking a client
  // evaluation the server disagrees with.
  @tracked private canonicalizedFilter:
    | { source: Filter; filter: Filter; incomplete: boolean }
    | undefined;
  // The query currently driving results, tracked so the client filtering step
  // re-derives when the filter/sort changes (the server result set also
  // changes, but reading this keeps the derivation self-contained).
  @tracked private activeQuery: Query | undefined;
  #isLive = false;
  #cardInitiated = false;
  #throttled = false;
  // Bumped by each run of the search task, so a run can tell whether it is
  // still the current one. What a queued throttled search is asked when its
  // turn comes: a restart moved this past it, and the result it would fetch has
  // no consumer left.
  #searchEpoch = 0;
  #getDefaultRealm: (() => string | undefined) | undefined;
  #seedApplied = false;
  // Identity of the seeded result set this resource holds, cleared once a search
  // completes and re-derives that set for itself. Deliberately untracked: the
  // query-field getter reads it and then hands over a seed that writes it in the
  // same render, and a tracked write there would trip the backtracking
  // assertion. Reading it untracked is safe because that getter also consumes
  // `instances`, so a search that cleared this has already dirtied what brought
  // the reader here.
  #appliedSeedIdentity: string | undefined;
  // Per realm, the index generation this resource's result set is known to
  // reflect, as a floor. It is what orders a document against a search: both
  // name a generation, so the newer of the two wins rather than whichever
  // arrived last. Each entry is raised and never lowered, so a set whose
  // generation cannot be established keeps the floor already established
  // rather than reverting to none — that refuses a fresh document at worst,
  // where the other direction would let a stale one overwrite a newer answer.
  //
  // Keyed by realm because a generation counts writes within one realm and
  // nothing else: `realm_generations` is per `realm_url`, so a document's
  // generation and a search's are the same scale only when they came from the
  // same realm. A query whose realms differ from its owner's would otherwise
  // compare two unrelated sequences, and whichever ran ahead would decide every
  // handover for that field — either declining all of them or none.
  //
  // Both sides are floors rather than exact resolution generations. A search
  // is stamped with the generation of the event that woke it, and the index it
  // then reads is at or after that. A document is stamped with the generation
  // its owner's row was written at, which a query field's own membership never
  // advances: dependencies reached only through a query context are left out of
  // the row's deps, so a matching card changing never rewrites the owner. Both
  // err toward declining a document that is in fact fresh. Making the document
  // side exact means stamping the resolution's own generation on the umbrella
  // relationship where the indexer resolves it.
  #resultGenerations = new Map<string, number>();
  // Per realm, the highest generation carried by the realm events waiting on
  // the scheduler's window — the coalesced form of what each event used to
  // pass to its own `search.perform`. Consumed by the flush, which hands the
  // batch to the search task to raise the floors above once the run
  // succeeds. Untracked, like `#resultGenerations`: the subscription callback
  // writes it, and it is drained by the flush and by `modify()` (which folds
  // any pending batch into the run its query/realm change performs). A plain
  // Map is safe for that `modify()` read because it is untracked — unlike the
  // tracked-state hazard the sibling comment on `realmsNeedingRefresh` warns
  // about.
  #pendingRefreshFloors = new Map<RealmIdentifier, number>();
  // Defers the event-triggered re-run so a burst of realm events costs one
  // search, not one per event. The subscription callback accumulates the
  // generation floors above and arms this; the flush performs the search.
  // Only event-triggered re-runs are deferred — a query/realm change in
  // modify() and a reseed's shortfall query still search immediately.
  #refreshScheduler = new LiveSearchRefreshScheduler(() =>
    this.#flushLiveRefresh(),
  );
  // When this search last ran early for an event the realm sent at a row
  // commit. See the subscription callback.
  #lastPromptRefreshAt: number | undefined;
  // While the search is live, the store asks it whether a card an index
  // event names will come back with this search's next run. See
  // `StoreService.registerLiveSearch`.
  #unregisterCoverage: (() => void) | undefined;
  // Decides which realm events are worth a re-run. Anchors are read out of the
  // wire translation of the active query so the anchor rules are the entry
  // grammar's, which is what the server compiles this query against. The
  // prerender_html correlation is on because that channel is a second,
  // independent re-run trigger here: this search excludes file rows with an
  // effective error, and a full-text `matches` reads the render channel, so
  // membership can move on a render result alone.
  #typeGate = new LiveSearchTypeGate({
    anchors: () =>
      this.#previousQuery === undefined
        ? undefined
        : wireFilterTypeAnchors(
            searchEntryWireQueryFromQuery(this.#previousQuery).filter,
          ),
    loader: () => this.loaderService.loader,
    virtualNetwork: () => this.network.virtualNetwork,
    isDestroyed: () => isDestroyed(this),
    correlatePrerenderHtml: true,
  });
  // No match count is known yet and one must not be inferred. Tracked, because
  // `totalMatchCount` is read during render and has to re-derive when a seed or
  // a live search supplies a real count.
  //
  // Starts `true` so the getter fails safe in the window before `modify()` runs
  // — `_meta`'s initializer carries a placeholder zero for the rendering path,
  // and reading that as a match count would report "this query matches nothing"
  // to anything that asked early.
  @tracked private seedTotalUnknown = true;
  #doWhileRefreshing: (() => void) | undefined;
  // The live query the searched realm holds as a rule for this search, when
  // it holds one: the hash it is held under, and the generation and text of
  // the last page read. While it is held, an incremental index event moves
  // the result set only by naming the query, and the set is then the page
  // the realm keeps, read without a search. A query the realm refuses, a
  // search over several realms, and every render event keep the type gate
  // and the search below.
  #held:
    | { realm: string; hash: string; generation: number; page: string }
    | undefined;
  // Bumped whenever what is held stops describing the query.
  #holdEpoch = 0;
  // The held page's state: due or not, its lag, its last error. Undefined
  // for a search the realm does not hold.
  @tracked private heldState: HeldState | undefined;
  #holdRenewal: ReturnType<typeof setInterval> | undefined;
  // Names this search as a holder of its query, so the realm can tell its
  // lease from another tab's.
  #holder = `search-${Math.random().toString(36).slice(2)}`;
  #previousQuery: Query | undefined;
  #previousQueryString: string | undefined;
  #previousRealms: string[] | undefined;
  #dependencyTracking: RuntimeDependencyTrackingContext | undefined;
  #log = runtimeLogger('search-resource');
  #trackedLoadCount = 0;
  // Holds Store references for merged candidates that aren't in `_instances`
  // (those server results are referenced by `updateInstances`). Reconciliation
  // is deferred out of the render frame; released on teardown.
  #candidateRefs = new CandidateReferenceRetainer(
    () => this.runtimeStore,
    this,
  );

  private get runtimeStore(): StoreService {
    return this.#storeServiceOverride ?? this.store;
  }

  private loadMatchAPI(): void {
    if (this.matchAPI || this.#matchAPILoading) {
      return;
    }
    this.#matchAPILoading = true;
    // Held by the test waiter so `settled()` blocks until the matcher
    // dependencies are loaded and the search is eligible to reconcile.
    let token = waiter.beginAsync();
    this.runtimeStore
      .getMatchAPI()
      .then((api) => {
        if (isDestroyed(this) || isDestroying(this)) {
          return;
        }
        this.matchAPI = api;
      })
      .catch((error) => {
        this.#log.error(
          'failed to load card-api for client-side filtering',
          error,
        );
      })
      .finally(() => {
        this.#matchAPILoading = false;
        waiter.endAsync(token);
      });
  }

  // Canonicalizes the live filter's `type`/`on` refs via the loader (import
  // the named module, identify the export's defining-module ref) — the same
  // rewrite the query engine performs through its definition lookup. Until
  // this settles for the current filter, `isClientFilterEligible` keeps the
  // search a server-only passthrough.
  private loadCanonicalizedFilter(filter: Filter | undefined): void {
    if (!filter) {
      this.canonicalizedFilter = undefined;
      return;
    }
    if (this.canonicalizedFilter?.source === filter) {
      return;
    }
    let token = waiter.beginAsync();
    canonicalizeFilterRefs(filter, async (ref) => {
      try {
        let module = await this.loaderService.loader.import<
          Record<string, unknown>
        >(ref.module);
        let canonical = identifyCard(
          module[ref.name] as Parameters<typeof identifyCard>[0],
        );
        return canonical && isResolvedCodeRef(canonical)
          ? canonical
          : undefined;
      } catch (error) {
        this.#log.warn(
          `could not canonicalize filter ref ${ref.module}/${ref.name}: ${error}`,
        );
        return undefined;
      }
    })
      .then(({ filter: canonical, incomplete }) => {
        if (isDestroyed(this) || isDestroying(this)) {
          return;
        }
        // A newer filter may have become the active one while this resolved
        // (sibling canonicalizations race, and a cache-warm import resolves
        // ahead of a cold one). Drop the stale result so a late resolution
        // can't clobber the current filter's result and leave `source` pointing
        // at a filter that's no longer active — which would keep the search a
        // server-only passthrough until the next query change.
        if (this.activeQuery?.filter !== filter) {
          return;
        }
        this.canonicalizedFilter = {
          source: filter,
          filter: canonical,
          incomplete,
        };
      })
      .finally(() => {
        waiter.endAsync(token);
      });
  }

  private trackStoreLoad(
    load: Promise<void> | undefined,
    source: 'seed' | 'search' | 'live-refresh',
  ): void {
    if (!load) {
      return;
    }
    this.loaded = load;
    let loadNumber = ++this.#trackedLoadCount;
    this.#log.info(
      `trackStoreLoad start #${loadNumber} source=${source} query=${this.#previousQueryString ?? '(unknown)'}`,
    );
    this.runtimeStore.trackLoad(load);
    // CS-10872: tag this load so the prerender's timeout error can
    // distinguish a query-field search from an arbitrary `trackLoad`.
    // `dependencyTracking` carries queryField + consumer when the
    // SearchResource is driving a query-field resolution.
    let queryFieldName: string | undefined;
    let consumerId: string | undefined;
    let trackingSource: string | undefined;
    let tracking = this.#dependencyTracking;
    if (tracking && typeof tracking === 'object') {
      queryFieldName =
        typeof (tracking as any).queryField === 'string'
          ? ((tracking as any).queryField as string)
          : undefined;
      consumerId =
        typeof (tracking as any).consumer === 'string'
          ? ((tracking as any).consumer as string)
          : undefined;
      trackingSource =
        typeof (tracking as any).source === 'string'
          ? ((tracking as any).source as string)
          : undefined;
    }
    this.runtimeStore.trackQueryLoad?.(load, {
      source: `search-resource:${source}${trackingSource ? `:${trackingSource}` : ''}`,
      query: this.#previousQuery,
      realms: this.#previousRealms ?? this.realmsToSearch,
      ...(consumerId ? { cardId: consumerId } : {}),
      ...(queryFieldName ? { fieldName: queryFieldName } : {}),
    });
    void load
      .finally(() => {
        // Ignore stale completions from superseded loads; keep test-facing
        // `loaded` aligned with the most recent request.
        if (this.loaded !== load) {
          return;
        }
        this.#log.info(
          `trackStoreLoad settled #${loadNumber} source=${source}`,
        );
      })
      .catch((error) => {
        if (didCancel(error)) {
          this.#log.debug(
            `trackStoreLoad canceled #${loadNumber} source=${source}`,
          );
          return;
        }
        this.#log.error(
          `trackStoreLoad rejected #${loadNumber} source=${source}`,
          error,
        );
      });
  }

  constructor(owner: object) {
    super(owner);
    registerDestructor(this, () => {
      this.#unregisterCoverage?.();
      this.#unregisterCoverage = undefined;
      this.#refreshScheduler.cancel();
      this.#typeGate.forget();
      this.#letGoOfHold();
      for (let instance of this._instances) {
        this.runtimeStore.dropReference(instance.id);
      }
      for (let subscription of this.subscriptions) {
        subscription.unsubscribe();
      }
    });
  }

  modify(_positional: never[], named: Args<T>['named']) {
    let {
      query,
      realms,
      isLive,
      doWhileRefreshing,
      seed,
      owner,
      storeService,
      cardInitiated,
      throttled,
      getDefaultRealm,
    } = named;

    setOwner(this, owner); // works around problem where lifetime parent is used as owner when they should be allowed to differ
    // Keep the previously provided override when optional args are omitted on
    // subsequent modify() calls.
    if (storeService !== undefined) {
      this.#storeServiceOverride = storeService;
    }
    if (cardInitiated !== undefined) {
      this.#cardInitiated = cardInitiated;
    }
    if (throttled !== undefined) {
      this.#throttled = throttled;
    }
    if (getDefaultRealm !== undefined) {
      this.#getDefaultRealm = getDefaultRealm;
    }

    if (query === undefined) {
      return;
    }

    this.#log.info(
      `modify: query present; isLive=${isLive}; realms=${realms?.join(',') ?? '(default)'}`,
    );
    this.#isLive = isLive;
    if (isLive && !this.#unregisterCoverage) {
      this.#unregisterCoverage = this.runtimeStore.registerLiveSearch?.({
        holds: (id) => this._instances.some((instance) => instance.id === id),
        // A run armed to start within the spread a prompt run takes reads the
        // index after the event that is asking. One still waiting out the
        // window would answer later than a read of the card does.
        refreshesSoon: () =>
          this.#refreshScheduler.dueWithin(
            LIVE_SEARCH_HASTE_GAP_MS +
              LIVE_SEARCH_PROMPT_REFRESH_MAX_JITTER_MS +
              50,
          ),
        // The store has many cards this search holds that an event named,
        // and would otherwise read each on its own: the search runs soon
        // instead, at most one such run per gap, whether or not the event
        // armed one.
        hasten: () => {
          if (this.#previousQuery === undefined) {
            return false;
          }
          let notBefore =
            this.#lastPromptRefreshAt === undefined
              ? 0
              : this.#lastPromptRefreshAt + LIVE_SEARCH_HASTE_GAP_MS;
          this.#lastPromptRefreshAt = Math.max(Date.now(), notBefore);
          this.#refreshScheduler.schedule({ prompt: true, notBefore });
          return true;
        },
      });
    } else if (!isLive && this.#unregisterCoverage) {
      this.#unregisterCoverage();
      this.#unregisterCoverage = undefined;
    }
    if (isLive) {
      // The client-side filtering step only runs for live searches; load its
      // matcher dependencies eagerly so the first eligible result set can be
      // reconciled without waiting on a Store mutation to trigger it.
      this.loadMatchAPI();
      this.loadCanonicalizedFilter(query.filter);
    }
    this.activeQuery = query;
    this.#doWhileRefreshing = doWhileRefreshing;
    this.#dependencyTracking = named.dependencyTracking;
    // A no-realm card search targets the current realm (the realm the
    // `@context` was provided with), never every visible realm. A host-internal
    // search (not card-initiated) keeps the all-realms default.
    this.realmsToSearch =
      realms !== undefined && realms.length > 0
        ? realms.map(ri)
        : this.#cardInitiated
          ? this.#currentRealmList()
          : this.realmServer.availableRealmIdentifiers;
    this.#log.info(
      `modify: prepared realms for subscription=${this.realmsToSearch.join(',')}`,
    );
    if (seed && !this.#seedApplied) {
      // Recorded before the application starts, because the application itself
      // reads it to confirm it is still the seed the resource reports holding.
      this.#appliedSeedIdentity = seed.identity;
      this.#raiseResultGeneration(seed.realm, seed.generation);
      this.trackStoreLoad(this.applySeed.perform(seed), 'seed');
      this.#seedApplied = true;
      let hasQueryErrors = seed.queryErrors && seed.queryErrors.length > 0;
      if (seed.searchURL && !hasQueryErrors) {
        let { query: seedQuery } = parseSearchURL(seed.searchURL);
        this.#previousQueryString = this.querySignature(seedQuery);
      }
      this.#adoptQuery(query);
      if (seed.realms) {
        this.#previousRealms = seed.realms;
      }
      this.#log.info(
        `apply seed for search resource (one-time); count=${seed.cards.length}; searchURL=${seed.searchURL}`,
      );
      // Non-live (prerender) callers treat the parent doc's
      // serialized `relationships.{field}.data` as authoritative —
      // the indexer just wrote it. Any of:
      //   - seed.cards.length > 0: the parent serialized resolved
      //     instances in this document.
      //   - seed.cardURLs is defined: captureQueryFieldSeedData saw
      //     the parent's relationship data array (even if empty) and
      //     captured the IDs. An empty array means "no items" — the
      //     parent doc says this field has no entries — and is just
      //     as authoritative as a populated one in prerender.
      //   - seed.searchURL is set: legacy authoritative signal (the
      //     parent's `links.search` only ships when the relationship
      //     is fully resolved).
      // Live-SPA callers (`isLive: true`) ignore this branch entirely
      // and always perform() to pick up concurrent writes.
      let seedIsAuthoritative =
        seed.cards.length > 0 ||
        seed.cardURLs !== undefined ||
        Boolean(seed.searchURL);
      if (!isLive && seedIsAuthoritative) {
        // The parent document already serialized the relationship set
        // we are resolving, so a re-query would only re-derive the
        // same data and (in prerender) burn a `_federated-search`
        // round-trip per field per loaded card. Skip the search and
        // also bypass the query/realm equality check below so a
        // signature drift between the parent doc's `links.search` and
        // the recomputed query doesn't sneak a fetch back in.
        this.#previousRealms = realms;
        this.#adoptQuery(query);
        this.#previousQueryString = this.querySignature(query);
        return;
      }
    }

    if (
      isLive &&
      (this.subscriptions.length === 0 ||
        !isEqual(realms, this.#previousRealms))
    ) {
      this.#log.info(
        `subscribing to realms for search resource; realms=${this.realmsToSearch.join(',')}`,
      );
      // need to unsubscribe the old query before subscribing the new query
      for (let subscription of this.subscriptions) {
        subscription.unsubscribe();
      }
      this.subscriptions = this.realmsToSearch.map((realm) => {
        this.#log.info(`search-resource calling subscribeToRealm for ${realm}`);
        return {
          url: `${realm}_message`,
          unsubscribe: subscribeToRealm(realm, (event: RealmEventContent) => {
            this.#log.info(
              `search-resource received realm event on ${realm}: ${JSON.stringify(event)}`,
            );
            if (this.#previousQuery === undefined) {
              return;
            }
            // A query the realm holds is told by name when its page moves:
            // the event names its stand-in record. Every other incremental
            // event leaves its result set alone, so it runs no search for
            // one, and the type gate below is not consulted. A pass too large
            // to list what it touched says nothing, and takes the search.
            if (
              this.#held &&
              event.eventName === 'index' &&
              (!('indexType' in event) || event.indexType === 'incremental') &&
              !('realmWide' in event)
            ) {
              // An event that carries the page's state says only that it
              // became due or settled unchanged: nothing to read.
              let state = heldQueryState(event, this.#held.hash);
              if (state) {
                this.heldState = state;
              } else if (namesHeldQuery(event, this.#held.hash)) {
                void this.#readHeldPage();
              }
              return;
            }
            // Re-run on incremental index events (the search doc changed)
            // and on prerender_html events. The latter matter even to
            // structured queries: this search excludes file rows with an
            // effective error, and a render error lands on the
            // prerendered_html channel at-or-above the row's index
            // generation — so membership can flip on a prerender_html event
            // with no index event announcing it. (Full-text `matches`
            // membership rides that channel too: it reads `markdown` and
            // skips a card with a current render error.)
            let isIncrementalIndex =
              event.eventName === 'index' &&
              (!('indexType' in event) || event.indexType === 'incremental');
            if (!isIncrementalIndex && event.eventName !== 'prerender_html') {
              return;
            }
            // The generation the indexing pass committed, and the realm whose
            // counter it belongs to. A search answering this event reads the
            // index at or after it, so together they stand as the floor for
            // what the result set reflects of that realm. Accumulated rather
            // than performed: the scheduler coalesces this event's re-run
            // with the rest of its burst, and the flush passes the batch of
            // floors to the one search that answers them all.
            let generation =
              'generation' in event && typeof event.generation === 'number'
                ? event.generation
                : undefined;
            if (generation !== undefined) {
              let current = this.#pendingRefreshFloors.get(realm);
              if (current === undefined || generation > current) {
                this.#pendingRefreshFloors.set(realm, generation);
              }
            }

            // Both channels carry the floor above whether or not they earn a
            // re-run: the generation states where the realm's index is, which
            // is true of an event this query sits out just as much as of one
            // it answers, and a query whose membership the event provably left
            // alone already reflects that index. What the gate decides is only
            // whether a search has to run to find that out.
            //
            // Without it a write to any type in the realm re-queries every
            // realm this query spans, on every client holding it, for every
            // such query each of them holds — and the two channels double it,
            // since one write announces itself on both.
            if (isIncrementalIndex) {
              if (this.#typeGate.indexEventCannotMatch(event)) {
                this.#log.info(
                  `incremental index event on ${realm} touched no type this query is anchored on; skipping refresh`,
                );
                return;
              }
            } else if (this.#typeGate.prerenderEventCannotMatch(event)) {
              this.#log.info(
                `prerender_html event on ${realm} re-rendered no row of a type this query is anchored on; skipping refresh`,
              );
              return;
            }

            // An event the realm sent as it committed rows itself is the
            // first word of that change, with the pass's event and its render
            // events still to come, so the search answers it now and the
            // window folds the rest. One such early search per window: a
            // stream of these events then costs what a stream of ordinary
            // ones does, plus the one early search.
            let now = Date.now();
            let prompt =
              isIncrementalIndex &&
              'atRowCommit' in event &&
              event.atRowCommit === true &&
              (this.#lastPromptRefreshAt === undefined ||
                now - this.#lastPromptRefreshAt >=
                  LIVE_SEARCH_REFRESH_WINDOW_MS);
            if (prompt) {
              this.#lastPromptRefreshAt = now;
            }
            this.#refreshScheduler.schedule({ prompt });
          }),
        };
      });
    }

    let queryString = this.querySignature(query);
    if (
      isEqual(queryString, this.#previousQueryString) &&
      isEqual(realms, this.#previousRealms)
    ) {
      // we want to only run the search when there is a deep equality
      // difference, not a strict equality difference
      this.#log.info(
        `skip search perform as query and realms have not changed; query=${queryString}; realms=${this.realmsToSearch.join(
          ',',
        )}`,
      );
      return;
    }

    this.#previousRealms = realms;
    this.#adoptQuery(query);
    this.#previousQueryString = queryString;
    // This run reads the index at least as fresh as any event still waiting
    // on the scheduler's window, so fold the pending flush into it rather
    // than letting a second search fire after it. Scope the fold to the
    // realms this run actually searches: a realm-set change drops the
    // realms it removed, and a floor for one of those would otherwise be
    // stamped on success though this run never read that realm's index.
    this.#refreshScheduler.cancel();
    let floors = new Map(
      [...this.#pendingRefreshFloors].filter(([realm]) =>
        this.realmsToSearch.includes(realm),
      ),
    );
    this.#pendingRefreshFloors = new Map();
    this.trackStoreLoad(this.search.perform(query, floors), 'search');
    if (isLive) {
      void this.#hold(query);
    }
  }

  // Take `query` as the one this resource is running.
  //
  // Snapshot, don't alias: everything derived from this query — the signature
  // it is compared by, the floors stamped on its results, and the type gate's
  // resolved anchor keys — describes the query as it stood here. A caller that
  // mutates a long-lived query object in place would otherwise move the filter
  // out from under all three, leaving the gate skipping events for an anchor
  // the searches are no longer running.
  //
  // The gate's keys describe the anchors they came from, so they are dropped
  // here rather than at each call site — a key set that outlived its query
  // would gate the new one against the old one's anchors.
  #adoptQuery(query: Query): void {
    this.#previousQuery = structuredClone(query);
    this.#typeGate.forget();
    this.#letGoOfHold();
  }

  // Stops reading the page a realm holds for a query this search no longer
  // runs. The realm's lease lapses on its own.
  #letGoOfHold(): void {
    this.#held = undefined;
    this.heldState = undefined;
    this.#holdEpoch++;
    clearInterval(this.#holdRenewal);
    this.#holdRenewal = undefined;
  }

  // Asks the searched realm to hold the query as a rule. Only a search of
  // one realm is held: a query over several is matched once a realm and
  // merged here, which is not built.
  async #hold(query: Query): Promise<void> {
    let realms = this.realmsToSearch;
    if (realms.length !== 1 || !/^https?:\/\//.test(realms[0])) {
      return;
    }
    let realm = realms[0];
    let epoch = ++this.#holdEpoch;
    let token = waiter.beginAsync();
    try {
      let answer = await askLiveQuery(this.network.authedFetch, realm, {
        query,
        holder: this.#holder,
      });
      if (
        epoch !== this.#holdEpoch ||
        isDestroyed(this) ||
        isDestroying(this) ||
        !answer ||
        'refused' in answer
      ) {
        return;
      }
      this.#held = {
        realm,
        hash: answer.hash,
        generation: answer.generation ?? -1,
        page: answer.page ? JSON.stringify(answer.page) : '',
      };
      this.heldState = answer.derived;
      // Each renewal brings the page back too, so one that missed an event
      // catches up within a renewal.
      this.#holdRenewal = setInterval(
        () => void this.#readHeldPage(),
        Math.max(1000, answer.leaseMs / 3),
      );
    } finally {
      waiter.endAsync(token);
    }
  }

  // Whether the result set is known to be behind: the realm holds the query
  // and its page is due a refresh. A list can show "updating" from this.
  get isUpdating(): boolean {
    return this.heldState?.pending === true;
  }

  // The held page's state, as a derived field states its own: whether it is
  // due, how it lags, and why its last refresh failed. Undefined for a
  // search the realm does not hold.
  get liveState(): HeldState | undefined {
    return this.heldState;
  }

  // Brings the result set to a settled answer: for a held query, the realm
  // refreshes the page now if it is due and the page is shown; for any other
  // live search, the search runs again.
  async settle(): Promise<void> {
    if (this.#held) {
      await this.#readHeldPage({ settled: true });
    } else if (this.#previousQuery) {
      this.trackStoreLoad(
        this.search.perform(this.#previousQuery),
        'live-refresh',
      );
    }
    await this.loaded;
  }

  // Reads the page the realm keeps for the held query, renewing the lease,
  // and shows it when it is newer than the one last read.
  async #readHeldPage(opts: { settled?: true } = {}): Promise<void> {
    let held = this.#held;
    if (!held) {
      return;
    }
    let epoch = this.#holdEpoch;
    let token = waiter.beginAsync();
    try {
      let answer = await askLiveQuery(this.network.authedFetch, held.realm, {
        hash: held.hash,
        holder: this.#holder,
        ...opts,
      });
      if (
        epoch !== this.#holdEpoch ||
        isDestroyed(this) ||
        isDestroying(this)
      ) {
        return;
      }
      if (!answer || 'refused' in answer) {
        // No longer held, or not answered: the search runs as it would
        // without the realm's help, and the query is registered again.
        this.#letGoOfHold();
        this.#refreshScheduler.schedule({ prompt: true });
        if (this.#previousQuery) {
          void this.#hold(this.#previousQuery);
        }
        return;
      }
      this.heldState = answer.derived;
      let text = answer.page ? JSON.stringify(answer.page) : '';
      if (
        !answer.page ||
        (answer.generation ?? -1) < held.generation ||
        text === held.page
      ) {
        return;
      }
      held.generation = answer.generation ?? held.generation;
      held.page = text;
      this.trackStoreLoad(
        this.applyHeldPage.perform(answer.page, held.hash),
        'live-refresh',
      );
    } finally {
      waiter.endAsync(token);
    }
  }

  // Spelling-tolerant query identity, so a server-produced seed query
  // (URL-form refs) and the client's RRI-space rebuild of the same query
  // compare equal and the seed can satisfy the initial search.
  private querySignature(query: Query): string {
    return canonicalQuerySignature(query, this.network.virtualNetwork);
  }

  // Apply a result set to a resource that is already running. A document
  // fetched for the owner carries this field resolved as of that read, which
  // supersedes what the resource holds: the live subscription refreshes only on
  // events for the realms the query targets, so a session that never received
  // one — a dropped subscription, a tab resumed after a gap, or a write to a
  // realm outside the query's own set — is behind until something hands it a
  // fresher answer. A result set the producer resolved in full costs nothing to
  // take: the query is suppressed the same way the initial seed suppresses it,
  // because the document already paid for the resolution. Only a set a realm
  // failure cut short sends the field back to a live query (below).
  //
  // A seed asserting what this resource already holds is dropped here rather
  // than at the call site, so the comparison is against the resource's own
  // state and not a caller's memory of it. Supersession needs an identity to
  // compare: a seed carrying none cannot be told apart from any other and is
  // always applied.
  //
  // Both `perform`s below write ember-concurrency's tracked task state, and
  // this runs from the query-field getter during a render. A consumer that
  // reads `getRelationshipMembershipState(...).isLoading` for a query field
  // *before* reading the field itself in the same render would see that write
  // land after its own read.
  reseed(seed: NonNullable<Args<T>['named']['seed']>): void {
    if (seed.identity && seed.identity === this.#appliedSeedIdentity) {
      return;
    }
    // Older than what this resource holds for the realm the document came from,
    // so it is not news — it is a read that was already in flight when a later
    // one landed. Without this the handover has no ordering at all and the last
    // arrival wins, which loses a completed search to a document resolved
    // before it. The comparison needs a realm and a generation on both sides;
    // absent any of them the identity check above decides alone.
    let seedFloor =
      seed.realm != null
        ? this.#resultGenerations.get(this.#generationKey(seed.realm))
        : undefined;
    if (
      seed.generation != null &&
      seedFloor != null &&
      seed.generation < seedFloor
    ) {
      this.#log.info(
        `decline seed from generation ${seed.generation}; holding generation ${seedFloor} for realm ${seed.realm}`,
      );
      return;
    }
    // Before the application starts, for the reason the initial seed records it
    // first: the application confirms against this that it has not been
    // superseded.
    this.#appliedSeedIdentity = seed.identity;
    this.#raiseResultGeneration(seed.realm, seed.generation);
    this.trackStoreLoad(this.applySeed.perform(seed), 'seed');
    let hasQueryErrors = seed.queryErrors && seed.queryErrors.length > 0;
    if (seed.searchURL && !hasQueryErrors) {
      let { query: seedQuery } = parseSearchURL(seed.searchURL);
      this.#previousQueryString = this.querySignature(seedQuery);
    }
    if (seed.realms) {
      this.#previousRealms = seed.realms;
    }
    // A producer that could not reach every realm resolved a set that is short
    // by what the failure withheld, so its rows are a floor and not an answer.
    // The initial seed reaches a live query for exactly this case by leaving
    // the query signature unset and falling through to `modify`'s search; run
    // that query directly here, because nothing brings a running resource back
    // through that fall-through — its query and realms are unchanged, so the
    // next `modify` skips, and the field would stay short until an unrelated
    // event.
    //
    // Live only, matching the initial seed: a prerender treats the document's
    // relationships as the authoritative cardinality and runs no query at all,
    // and a query per field per loaded card is the cascade that rules out.
    if (this.#isLive && hasQueryErrors && this.#previousQuery) {
      this.trackStoreLoad(this.search.perform(this.#previousQuery), 'search');
    }
  }

  get appliedSeedIdentity() {
    return this.#appliedSeedIdentity;
  }

  // Move one realm's floor up, never down. An unknown realm or generation
  // leaves every floor alone: neither says anything about what the set
  // reflects, and lowering a floor to `none` would reopen the ordering the
  // floor exists to close.
  #raiseResultGeneration(
    realm: string | undefined,
    generation: number | undefined,
  ): void {
    if (realm == null || generation == null) {
      return;
    }
    let key = this.#generationKey(realm);
    let current = this.#resultGenerations.get(key);
    if (current == null || generation > current) {
      this.#resultGenerations.set(key, generation);
    }
  }

  // A seed names its realm as the realm server does, and a refresh floor as
  // the caller spelled it; a realm named by a registered prefix is spelled
  // differently by the two. Generations are kept under the form card ids
  // carry so the two compare.
  #generationKey(realm: string): string {
    return canonicalRealmIdentifier(this.network.virtualNetwork, realm);
  }

  // Both routes to a result set count as loading. A seeded resource commonly
  // never performs a search at all — the seed's query signature suppresses it —
  // so reporting only the search task would leave a window where the resource
  // is settled-looking with an empty result set it is about to replace.
  get isLoading() {
    return this.search.isRunning || this.applySeed.isRunning;
  }
  get isLive() {
    return this.#isLive;
  }
  get instances() {
    return this.displayedInstances;
  }

  // The displayed result set. For an eligible live search this is the server
  // result reconciled against in-memory Store state (CS-11416); otherwise the
  // server result is returned untouched.
  //
  // Reactive recompute: this getter reads the tracked Store identity map
  // (`allCardInstances`, which changes on create/delete) and the Store's
  // `instanceMutationVersion` (which bumps on edit/save), so it re-derives
  // when a relevant Store card mutates — not only when the server search
  // re-runs. As a memoized getter it is recomputed lazily, on the next read
  // after an invalidation, which naturally coalesces bursts of mutations
  // between renders. A dirty-set / incremental optimization is deferred to
  // CS-11419.
  @cached
  private get displayedInstances(): T[] {
    let serverInstances = this._instances;
    if (!this.isClientFilterEligible) {
      // Passthrough: nothing is merged, so release any candidate references
      // a prior eligible recompute retained.
      this.#candidateRefs.retain([]);
      return serverInstances;
    }
    let api = this.matchAPI!;
    // Eligibility (below) guarantees the canonicalized form is present and
    // complete whenever the active query carries a filter.
    let filter = this.canonicalizedFilter?.filter ?? this.activeQuery?.filter;

    // Reading the mutation-version signal here establishes the dependency that
    // re-derives on in-place field edits/saves (adds and deletes already flow
    // through the tracked identity map read below).
    void this.runtimeStore.instanceMutationVersion;

    // The matcher and comparator operate on the card-api instance surface,
    // which both CardDef and FileDef expose; file-meta searches are handled
    // exactly like card searches.
    let localMatch = (instance: CardDef | FileDef): MatchResult =>
      filter
        ? matchInstanceAgainstFilter(instance as CardDef, filter, api)
        : 'match';

    // Keep every server-returned instance unless it now demonstrably fails the
    // filter locally. An `unresolvable` predicate (e.g. a linked target absent
    // from the Store) never removes a server result.
    let serverResults = serverInstances as (CardDef | FileDef)[];
    let kept = serverResults.filter(
      (instance) => localMatch(instance) !== 'no-match',
    );

    let serverIds = new Set(
      serverResults.map((instance) => instance.id).filter(Boolean) as string[],
    );

    // The candidate pool is drawn from the same kind (card vs file-meta) as the
    // search. Dispatch by the query's target type rather than sniffing the
    // first returned row: a complete file-meta search can return zero rows yet
    // still need the file-meta pool to surface a locally hydrated FileDef. Fall
    // back to the row when the query carries no top-level type ref.
    let filterRef = filter as { on?: CodeRef; type?: CodeRef } | undefined;
    let isFileSearch = isFileDefCodeRef(
      filterRef?.on ?? filterRef?.type,
      api.virtualNetwork,
    )
      ? true
      : serverResults.length > 0 && isFileDefInstance(serverResults[0]);
    let candidatePool: (CardDef | FileDef)[] = isFileSearch
      ? this.runtimeStore.allFileMetaInstances()
      : this.runtimeStore.allCardInstances();

    // Add candidates the server didn't return but that match locally, scoped to
    // the query's target realm(s). `unresolvable` candidates are not added.
    //
    // Nor is any candidate of a realm the arm may not widen into (see
    // `mayWidenInto`).
    let { virtualNetwork } = this.network;
    let added = candidatePool.filter((instance) => {
      if (instance.id == null || serverIds.has(instance.id)) {
        return false;
      }
      // Card ids are canonical already, but a FileDef id stays in the form it
      // was loaded by, which for a file read on its own is its URL. Folding
      // it once here makes every candidate comparable to the canonical target
      // realms.
      let id = rri(virtualNetwork.unresolveURL(instance.id));
      return (
        this.isInTargetRealm(id) &&
        this.mayWidenInto(id) &&
        localMatch(instance) === 'match'
      );
    });

    // These candidates are displayed but absent from `_instances`, so the
    // server-result reference bookkeeping in `updateInstances` doesn't cover
    // them. Retain Store references while they're shown so the GC can't sweep a
    // card that's still on screen; reconciliation is deferred out of this
    // render frame (see CandidateReferenceRetainer).
    this.#candidateRefs.retain(
      added.map((instance) => instance.id).filter(Boolean) as string[],
    );

    // Dedupe by id before sorting: the candidate pool collapses local/remote
    // id aliases already, but a defensive pass here guarantees the displayed
    // set never renders the same card twice regardless of how the pool or
    // server result was assembled.
    let seenIds = new Set<string>();
    let merged: (CardDef | FileDef)[] = [];
    for (let instance of [...kept, ...added]) {
      let id = instance.id;
      if (id != null) {
        if (seenIds.has(id)) {
          continue;
        }
        seenIds.add(id);
      }
      merged.push(instance);
    }
    let comparator = makeInstanceComparator(this.activeQuery?.sort, api);
    merged.sort((a, b) => comparator(a as CardDef, b as CardDef));
    return merged as unknown as T[];
  }

  // Per CS-11417: the client filtering step runs only for a live search whose
  // server response is a complete, fully-client-evaluable result set (card or
  // file-meta alike). Any other search is a server-only passthrough.
  private get isClientFilterEligible(): boolean {
    if (!this.#isLive) {
      return false;
    }
    let api = this.matchAPI;
    if (!api) {
      // Matcher dependencies not loaded yet — pass through until they are.
      return false;
    }
    // Complete result set: the server returns the full match count across all
    // pages in `meta.page.total`; an incompletely-loaded set (load-more /
    // infinite scroll) is not safe to reconcile locally.
    let total = this._meta?.page?.total;
    if (total == null || this._instances.length !== total) {
      return false;
    }
    // A `matches` (full-text) or otherwise unsupported operator forces
    // server-only evaluation. A query with no filter matches everything and is
    // eligible.
    let filter = this.activeQuery?.filter as Filter | undefined;
    if (filter && !isClientEvaluable(filter)) {
      return false;
    }
    // The matcher needs the filter's refs in canonical form (the engine
    // rewrites them server-side; see loadCanonicalizedFilter). Until the
    // rewrite lands for this exact filter — or if some ref didn't resolve —
    // client evaluation could disagree with the server, so pass through.
    if (filter) {
      let canonicalized = this.canonicalizedFilter;
      if (
        !canonicalized ||
        canonicalized.source !== filter ||
        canonicalized.incomplete
      ) {
        return false;
      }
    }
    return true;
  }

  // Whether a card the server did not return may be added to the displayed
  // result. Never into a realm the result marks policy-scoped: what the result
  // holds of such a realm was decided by more than the query this matcher knows
  // (the caller's policy, or the server's own resolution of a declared query),
  // so a matching card of it that the server did not return may be one it
  // withheld. Those realms' returned rows still narrow; they never widen.
  //
  // The mark speaks only for the realms a completed search answered. For any
  // other realm the result holds no answer about this caller: before the first
  // search lands, after one fails, when a seed stands in for one, or for a realm
  // the resource has just started searching. The arm then widens only into a
  // realm this session already knows it reads outright, which the server never
  // marks for an ad-hoc search. A realm the caller reaches only through a policy
  // is never widened into, whichever state the result is in.
  private mayWidenInto(id: RealmResourceIdentifier): boolean {
    if (this.answeredRealms.some((realm) => realm.inRealm(id))) {
      return !this.policyScopedRealms.some((realm) => realm.inRealm(id));
    }
    let target = this.targetRealms.find(({ paths }) => paths.inRealm(id));
    return target !== undefined && this.realm.canRead(target.realm);
  }

  // `realmsToSearch` in the form card ids carry (see
  // `canonicalRealmIdentifier`), each paired with the caller's spelling so a
  // hit can be reported, or passed to `realm.canRead`, as the caller named it.
  // The fold happens here, once per realm list, so membership below is a
  // same-form prefix test with no VirtualNetwork. Recomputed when the realm
  // list changes, not when the network's mappings do: those are registered at
  // boot.
  @cached
  private get targetRealms(): { realm: RealmIdentifier; paths: RealmPaths }[] {
    let { virtualNetwork } = this.network;
    return this.realmsToSearch.map((realm) => ({
      realm,
      paths: new RealmPaths(canonicalRealmIdentifier(virtualNetwork, realm)),
    }));
  }

  // The realms the current result set marks policy-scoped. The server marks a
  // realm by the URL it registered it under; each mark is folded to the form
  // card ids carry so the comparison is same-form.
  @cached
  private get policyScopedRealms(): RealmPaths[] {
    let { virtualNetwork } = this.network;
    return (this._meta?.policyScopedRealms ?? []).map(
      (realm) =>
        new RealmPaths(canonicalRealmIdentifier(virtualNetwork, realm)),
    );
  }

  private isInTargetRealm(id: RealmResourceIdentifier): boolean {
    return this.targetRealms.some(({ paths }) => paths.inRealm(id));
  }

  @cached
  get instancesByRealm() {
    // A FileDef id may be in URL form (see the local merge in
    // `displayedInstances`), so each id is folded before grouping.
    let { virtualNetwork } = this.network;
    let ids = this.instances.map((card) =>
      card.id == null ? undefined : rri(virtualNetwork.unresolveURL(card.id)),
    );
    return this.targetRealms
      .map(({ realm, paths }) => ({
        realm,
        cards: this.instances.filter((_card, i) => {
          let id = ids[i];
          return id !== undefined && paths.inRealm(id);
        }),
      }))
      .filter((r) => r.cards.length > 0);
  }
  @cached
  get meta() {
    return this._meta;
  }
  @cached
  get errors() {
    return this._errors;
  }

  // How many rows the query matches, as against how many this resource holds.
  // `undefined` means unknown — not zero: the seed reported no count and one
  // could not be inferred from its rows, and no search has since supplied one.
  @cached
  get totalMatchCount(): number | undefined {
    if (this.seedTotalUnknown) {
      return undefined;
    }
    let total = this._meta?.page?.total;
    return typeof total === 'number' ? total : undefined;
  }

  // The result set this resource holds is a bounded prefix of what the query
  // matches, so reducing over it undercounts.
  //
  // Deliberately compares the match count against `_instances` — the server's
  // own result set — and not against `instances`, which is that set reconciled
  // against local Store state. The two counts have to come from the same world:
  // reconciliation can drop a row the user just edited out of the filter, or
  // add one they just created, and neither says anything about whether the
  // server's page was short. Comparing across the two reports a shortfall on an
  // ordinary local edit, which is the one thing this flag must never do.
  @cached
  get isPartial(): boolean {
    let total = this.totalMatchCount;
    return total != null && total > this._instances.length;
  }

  private async updateInstances(
    newInstances: T[],
    dependencyTrackingContext?: RuntimeDependencyTrackingContext,
  ) {
    let oldReferences = this._instances.map((i) => i.id);
    // Please note 3 things there:
    // 1. we are mutating this._instances, not replacing it
    // 2. the items in this array come from an identity map, so we are never
    //    recreating an instance that already exists.
    // 3. The ordering of the results is important, we need to retain that.
    //
    //  As such, removing all the items in-place in our tracked
    //  this._instances array, and then re-adding the new results back into
    //  the array in the correct order synchronously is a stable operation.
    //  glimmer understands the delta and will only rerender the components
    //  tied to the instances that are added (or removed) from the array
    this._instances.splice(0, this._instances.length, ...newInstances);
    if (this.#doWhileRefreshing) {
      this.#doWhileRefreshing();
    }
    let newReferences = this._instances.map((i) => i.id);
    for (let card of this._instances) {
      let isFileMeta = isFileDefInstance(card);
      let maybeInstance = card?.id
        ? isFileMeta
          ? this.runtimeStore.peek(card.id, { type: 'file-meta' })
          : this.runtimeStore.peek(card.id)
        : undefined;
      if (
        !maybeInstance &&
        (card as unknown as { type?: string })?.type !== 'not-loaded' // TODO: under what circumstances could this happen?
      ) {
        if (isFileMeta) {
          await this.runtimeStore.get(card.id, {
            type: 'file-meta',
            dependencyTrackingContext,
          });
        } else {
          await this.runtimeStore.addWithoutPersisting(
            card as CardDef,
            { dependencyTrackingContext }, // search results always have id's
          );
        }
      }
    }
    let referencesToDrop = difference(oldReferences, newReferences);
    for (let id of referencesToDrop) {
      this.runtimeStore.dropReference(id);
    }
    let referencesToAdd = difference(newReferences, oldReferences);
    for (let id of referencesToAdd) {
      this.runtimeStore.addReference(id);
    }
    return this.runtimeStore.flush();
  }

  private dependencyTrackingContext(
    source: string,
  ): RuntimeDependencyTrackingContext | undefined {
    return runtimeDependencyContextWithSource(this.#dependencyTracking, source);
  }

  // The realm a no-realm card search targets: the current realm from the
  // `@context` provider, or an empty list if none is known (which yields no
  // results rather than fanning out to every realm).
  #currentRealmList(): RealmIdentifier[] {
    let current = this.#getDefaultRealm?.();
    return current ? [ri(current)] : [];
  }

  private applySeed = task(
    async (seed: NonNullable<Args<T>['named']['seed']>) => {
      let dependencyTrackingContext = this.dependencyTrackingContext(
        'search-resource:applySeed',
      );
      await Promise.resolve();
      // When the parent doc named relationship IDs in
      // `relationships.{field}.data` but didn't include the resolved
      // cards in `included` (the prerender-mode server skip), load
      // each named ID by URL instead of running a live re-query.
      // Per-URL GETs are stable (deterministic by URL) — the realm
      // server's instance-GET in prerender mode also skips
      // query-backed expansion, so each GET is cheap.
      let cards = seed.cards;
      if (cards.length === 0 && seed.cardURLs && seed.cardURLs.length > 0) {
        let results = await Promise.all(
          seed.cardURLs.map(async (url) => {
            try {
              return await this.runtimeStore.get(url, {
                dependencyTrackingContext,
              });
            } catch (err) {
              console.warn(
                `SearchResource: failed to load seed cardURL ${url}`,
                err,
              );
              return undefined;
            }
          }),
        );
        cards = results.filter((r) => {
          if (r == null) return false;
          let type = (r as unknown as { type?: string })?.type;
          return type !== 'card-error';
        }) as unknown as T[];
      }
      // Another seed has been handed over since this one, and it is the set the
      // resource reports holding. This task runs unbounded — two documents
      // arriving close together resolve their rows concurrently — so applying
      // this one now would leave the resource holding the older answer under
      // the newer identity, whichever of the two happens to finish last. The
      // check is inert for a producer that supplies no identity, whose seeds
      // are indistinguishable by design.
      if (seed.identity !== this.#appliedSeedIdentity) {
        this.#log.info(
          `abandon seed superseded while resolving; searchURL=${seed.searchURL}`,
        );
        return;
      }
      // The row count stands in for the total only when the seed didn't report
      // one AND didn't say the count is unknowable. A producer that withheld
      // the count deliberately sets `totalUnknown`, and inferring it from the
      // rows there would turn "unknown" into "you have all of them".
      this.seedTotalUnknown = Boolean(seed.totalUnknown);
      this._meta = seed.meta ?? { page: { total: cards.length } };
      this.answeredRealms = [];
      this._errors = seed.errors;
      await this.updateInstances(cards, dependencyTrackingContext);
    },
  );

  // The deferred arm of the subscription callback: performs one search over
  // the burst the scheduler's window accumulated, consuming the pending
  // generation floors so the run carries them as its own. An event arriving
  // after this consumes them lands in a fresh map and arms a fresh flush, so
  // nothing is lost to the handoff. The floor itself is load-bearing — it is
  // the ordering `reseed` uses to decline a stale document — but dropping a
  // batch on a run that fails (or is restarted by a query change) is still
  // correct: such a run applied no result set, so there is no coverage for a
  // floor raise to claim. Only a run that applied a set may raise floors.
  #flushLiveRefresh(): void {
    if (
      isDestroyed(this) ||
      isDestroying(this) ||
      this.#previousQuery === undefined
    ) {
      return;
    }
    let floors = this.#pendingRefreshFloors;
    this.#pendingRefreshFloors = new Map();
    this.trackStoreLoad(
      this.search.perform(this.#previousQuery, floors),
      'live-refresh',
    );
  }

  // Shows the page the realm keeps for the held query: its cards, read by
  // id, in its order, with its total. A card of it that cannot be read puts
  // the search back in charge. In the check mode the search also runs, and
  // a page that differs from it is logged and the search's answer shown.
  private applyHeldPage = restartableTask(
    async (page: HeldPage, hash: string) => {
      let token = waiter.beginAsync();
      try {
        let dependencyTrackingContext = this.dependencyTrackingContext(
          'search-resource:held-page',
        );
        let cards = await Promise.all(
          page.ids.map(async (id) => {
            try {
              return await this.runtimeStore.get(id, {
                dependencyTrackingContext,
              });
            } catch {
              return undefined;
            }
          }),
        );
        if (
          cards.some(
            (card) =>
              card == null ||
              (card as unknown as { type?: string }).type === 'card-error',
          )
        ) {
          this.#refreshScheduler.schedule({ prompt: true });
          return;
        }
        let total = page.total;
        if (liveQueryCheckEnabled() && this.#previousQuery) {
          let { instances, meta } = await this.runtimeStore.searchWithMeta(
            this.#previousQuery,
            this.realmsToSearch,
            { live: true },
          );
          let searched = {
            ids: instances.map((instance) => instance.id),
            total: meta.page.total,
          };
          if (!isEqual(searched, { ids: page.ids, total: page.total })) {
            this.#log.warn(
              `live query ${hash}: the page the realm keeps differs from the search; kept ${JSON.stringify(page)}, searched ${JSON.stringify(searched)}`,
            );
            cards = instances as typeof cards;
            total = meta.page.total;
          }
        }
        this.seedTotalUnknown = false;
        this.#appliedSeedIdentity = undefined;
        this._meta = { page: { total } };
        this._errors = undefined;
        await this.updateInstances(
          cards as unknown as T[],
          dependencyTrackingContext,
        );
      } finally {
        waiter.endAsync(token);
      }
    },
  );

  private search = restartableTask(
    async (query: Query, refreshFloors?: Map<RealmIdentifier, number>) => {
      let epoch = ++this.#searchEpoch;
      this.#log.info(
        `search task start; realms=${this.realmsToSearch.join(',')}; query=${JSON.stringify(query)}`,
      );
      // we cannot use the `waitForPromise` test waiter helper as that will cast
      // the Task instance to a promise which makes it uncancellable. When this is
      // uncancellable it results in a flaky test.
      let token = waiter.beginAsync();
      try {
        let dependencyTrackingContext = this.dependencyTrackingContext(
          'search-resource:search',
        );
        try {
          // A card-`@context` search runs card-initiated — under the page,
          // realms, and concurrency caps inside `store.search`. `realmsToSearch`
          // has already resolved a no-realm card search to the current realm
          // (see modify). A query-field search takes only a concurrency slot, in
          // a lane of its own, since clamping its page or its realms would
          // change which cards the field reports as members. Host-internal
          // searches pass neither flag and are unbounded.
          let realms = this.realmsToSearch;
          let { instances, meta } = await this.runtimeStore.searchWithMeta(
            query,
            realms,
            {
              dependencyTrackingContext,
              cardInitiated: this.#cardInitiated,
              throttled: this.#throttled,
              // A live resource re-runs on the realm events that could change
              // its result, which is what lets its search share an answer
              // with every identical live search in the tab: a newly built
              // resource asking what another just asked sends nothing.
              live: this.#isLive,
              // A search that queued behind the concurrency ceiling can outlive
              // its reason to run: a newer query restarts this task, or the
              // resource is torn down with the request still waiting. Either
              // way this run's result is discarded, so it gives the slot back
              // instead of fetching.
              isObsolete: () =>
                this.#searchEpoch !== epoch ||
                isDestroyed(this) ||
                isDestroying(this),
            },
          );
          this.#log.info(
            `search task complete; total instances=${instances.length}; refs=${instances
              .map((r) => r.id)
              .join(',')}`,
          );
          // A completed search reports its own count, which supersedes a seed
          // that had none.
          this.seedTotalUnknown = false;
          // This set is the search's own, so no seed describes it any more.
          // Keeping the last-applied identity here would go on claiming a set
          // that has been replaced, and would then turn away a document
          // restoring the very set the search moved off. What orders this set
          // against a later document is the generation instead.
          this.#appliedSeedIdentity = undefined;
          for (let [realm, generation] of refreshFloors ?? []) {
            this.#raiseResultGeneration(realm, generation);
          }
          this._meta = meta;
          let { virtualNetwork } = this.network;
          this.answeredRealms = realms.map(
            (realm) =>
              new RealmPaths(canonicalRealmIdentifier(virtualNetwork, realm)),
          );
          this._errors = undefined;
          await this.updateInstances(
            instances as T[],
            dependencyTrackingContext,
          );
          if (this.#isLive) {
            this.runtimeStore.liveSearchAnswered?.();
          }
        } catch (err) {
          if (didCancel(err)) {
            throw err;
          }
          this.#log.error(`search task failed`, err);
          this._errors = [searchErrorEntry(err)];
          // Zero rows, and zero is not a count of anything: the search failed as
          // a unit, so what the query matches was never computed. The zero is
          // kept because the loading and rendering paths need the shape, and both
          // markers beside it say it is not a count — a rollup reading it would
          // otherwise settle on the one number no failure can justify, and it is
          // the most believable wrong answer there is, an empty result set and an
          // empty match set rendering identically.
          //
          // Both are needed, because they are read separately and answer
          // different halves. `seedTotalUnknown` is what `totalMatchCount`
          // consults, so it withholds the count. `incomplete` is what the field's
          // probe consults for the shortfall, and without it the count comes back
          // unknown while nothing reports rows missing — "how many is unknown,
          // and you hold all of them", which is the contradiction the shortfall
          // signal exists to prevent.
          this.seedTotalUnknown = true;
          this._meta = { page: { total: 0 }, incomplete: true };
          this.answeredRealms = [];
          // The applied seed identity deliberately survives a failure, unlike a
          // completed search above. A failed search computed nothing, so what a
          // document last asserted about this field is still the last thing
          // anyone asserted; clearing it here would let the next read reinstate
          // those rows and, with them, clear the error this failure is reporting.
          if (this._instances.length > 0) {
            try {
              await this.updateInstances([], dependencyTrackingContext);
            } catch (cleanupErr) {
              if (didCancel(cleanupErr)) {
                throw cleanupErr;
              }
              this.#log.error(`search cleanup failed`, cleanupErr);
            }
          }
        }
      } finally {
        waiter.endAsync(token);
      }
    },
  );
}

// WARNING! please don't import this directly into your component's module.
// Rather please instead use:
// ```
//   import { consume } from 'ember-provide-consume-context';
//   import { type getCards, GetCardsContextName } from '@cardstack/runtime-common';
//    ...
//   @consume(GetCardsContextName) private declare getCards: getCards;
// ```
// If you need to use `getSearch()`/`getCards()` in something that is not a Component, then
// let's talk.
export function getSearch<T extends CardDef | FileDef = CardDef>(
  parent: object,
  owner: Owner,
  getQuery: () => Query | undefined,
  getRealms?: () => string[] | undefined,
  opts?: {
    isLive?: boolean;
    storeService?: StoreService;
    cardInitiated?: boolean;
    throttled?: boolean;
    getDefaultRealm?: () => string | undefined;
    doWhileRefreshing?: (() => void) | undefined;
    seed?:
      | {
          cards: T[];
          identity?: string;
          generation?: number;
          realm?: string;
          searchURL?: string;
          meta?: QueryResultsMeta;
          errors?: ErrorEntry[];
          queryErrors?: Array<{
            realm: string;
            type: string;
            message: string;
            status?: number;
          }>;
          cardURLs?: string[];
        }
      | undefined;
    dependencyTracking?: RuntimeDependencyTrackingContext | undefined;
  },
) {
  let resource = SearchResource.from(parent, () => ({
    named: {
      query: getQuery(),
      realms: getRealms ? getRealms() : undefined,
      isLive: opts?.isLive != null ? opts.isLive : false,
      storeService: opts?.storeService,
      cardInitiated: opts?.cardInitiated,
      throttled: opts?.throttled,
      getDefaultRealm: opts?.getDefaultRealm,
      // TODO refactor this out
      doWhileRefreshing: opts?.doWhileRefreshing,
      seed: opts?.seed,
      dependencyTracking: opts?.dependencyTracking,
      owner,
    },
  }));
  return resource;
}
