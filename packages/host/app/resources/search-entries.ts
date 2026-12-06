import {
  isDestroyed,
  isDestroying,
  registerDestructor,
} from '@ember/destroyable';
import { getOwner } from '@ember/owner';
import { service } from '@ember/service';
import { buildWaiter } from '@ember/test-waiters';
import { tracked } from '@glimmer/tracking';

import { didCancel, restartableTask } from 'ember-concurrency';
import { Resource } from 'ember-modify-based-class-resource';

import { isEqual } from 'lodash-es';
import { TrackedArray } from 'tracked-built-ins';

import {
  subscribeToRealm,
  Deferred,
  htmlQueryRenderingSelection,
  HashedScopedCSSLoadError,
  importHashedScopedCSS,
  injectScopedCSSBatch,
  isCardResource,
  isCssResource,
  isFileMetaResource,
  isHtmlResource,
  isIconResource,
  isScopedCSSHashLoaded,
  logger as runtimeLogger,
  resourceIdentity,
  rri,
  SCOPED_CSS_BATCH_PATH,
  scopedCSSContentHash,
  scopedCSSRealmURL,
  stringifyErrorForLog,
  wireFilterHasMatches,
  wireFilterTypeAnchors,
  RealmPaths,
  type CardResource,
  type ErrorEntry,
  type ScopedCSSCopyFailure,
  type FileMetaResource,
  type HtmlResource,
  type IconResource,
  type ResolvedCodeRef,
  type Saved,
  type StoreReadType,
  type EntryCollectionDocument,
  type NamedQueryInvocation,
  type SearchEntryRendering,
  type SearchEntryWireQuery,
} from '@cardstack/runtime-common';

import { knownFileMetaUrls } from '../lib/known-file-meta-urls';
import { LiveSearchRefreshScheduler } from '../lib/live-search-refresh-scheduler';
import {
  LiveSearchTypeGate,
  stripJsonSuffix,
} from '../lib/live-search-type-gate';
import {
  canonicalRealmIdentifier,
  dedupeRealmsByIdentity,
} from '../lib/realm-utils';
import { searchErrorEntry } from '../lib/search-error-entry';

import type LoaderService from '../services/loader-service';
import type NetworkService from '../services/network';
import type RealmService from '../services/realm';
import type RealmServerService from '../services/realm-server';
import type StoreService from '../services/store';
import type {
  RealmEventContent,
  PrerenderHtmlEventContent,
} from '@cardstack/base/matrix-event';

const waiter = buildWaiter('search-entries-resource:search-waiter');
// `SearchEntryRendering` is the card-facing rendering view-model (it rides the
// `@context` search surface), so it lives in runtime-common; re-exported
// here because this resource builds it and call sites import it from here.
export type { SearchEntryRendering };

// One search result, joined from the wire document: the `entry`
// resource plus the `html` renderings and/or `item` serialization it
// references in `included`. An empty `html` array means the entry matched but
// no rendering satisfies the query's htmlQuery yet — the invalidation re-run
// refreshes it when the rendering lands. The `item` is the raw wire
// serialization (sparse when it carries `meta.sparseFields`), never a store
// instance: entries live outside the store and are owned by the re-run; a
// row a consumer has hydrated is owned by the store's reactive reload
// instead.
export interface SearchEntry {
  id: string;
  realmUrl: string;
  html: SearchEntryRendering[];
  item?: CardResource<Saved> | FileMetaResource;
  // The result's card-type descriptor, resolved from the deduped `icon`
  // resource (absent when the row's native type carries none). Lives on the
  // entry, not the rendering, so a no-HTML row still exposes it: the type's
  // icon HTML, display name, and code ref.
  iconHtml?: string;
  displayName?: string;
  codeRef?: ResolvedCodeRef;
  // The two generations the row was served at (from response `meta`),
  // independent channels: the index-data generation and the generation the
  // chosen rendering was produced at (absent when the row carries no
  // rendering). The selective refresh reads them to decide whether a
  // `prerender_html` event carries newer HTML for this member and to
  // reconstruct the composite validator it sends as `If-None-Match`.
  indexGeneration?: number;
  htmlGeneration?: number;
}

interface Args {
  named: {
    query: SearchEntryWireQuery | undefined;
    // Scope a no-realm search to the current realm rather than fanning out to
    // every readable realm. Set only by the card-facing `searchResultsComponent`
    // surface; host-owned callers (the search sheet, choosers, playground) leave
    // it unset and keep the all-realms default.
    cardInitiated?: boolean;
    // The realm a no-realm card search targets (the realm the `@context` was
    // provided with). Only meaningful with `cardInitiated`.
    getDefaultRealm?: () => string | undefined;
    // Narrows the realm events that can re-run this query, for a caller that
    // can tell from an event alone that it leaves the results as they are.
    // An event it accepts is handled as any other.
    refreshOn?: (event: RealmEventContent) => boolean;
    // Re-runs without the refresh window, keeping only a short jitter. For a
    // query whose triggering events are few, as `refreshOn` can make them.
    // Like the args above, `refreshOn` and `refreshPromptly` keep their last
    // value when a later pass omits them, so neither can be unset.
    refreshPromptly?: boolean;
  };
}

export class SearchEntriesResource extends Resource<Args> {
  @service declare private loaderService: LoaderService;
  @service declare private network: NetworkService;
  @service declare private realm: RealmService;
  @service declare private realmServer: RealmServerService;
  @service declare private store: StoreService;

  private realmsToSearch: string[] = [];
  // Whether the realms to search are those of the query's `cardUrls`, found
  // by the search task rather than named by the query.
  #findsRealmsOfCards = false;
  // The cards whose realm has been looked up. Each is looked up once, so a
  // card whose realm doesn't answer isn't looked up again on every refresh.
  #lookedUpCardURLs = new Set<string>();
  // The lookups of those cards' realms still in flight, by card URL.
  #pendingRealmLookups = new Map<string, Promise<void>>();
  private subscriptions: { realm: string; unsubscribe: () => void }[] = [];
  private _entries = new TrackedArray<SearchEntry>();
  @tracked private _meta: EntryCollectionDocument['meta'] = {
    page: { total: 0 },
  };
  @tracked private _errors: ErrorEntry[] | undefined;
  // The query whose full run produced the held entries; undefined while none
  // has succeeded, so a consumer can tell the rows are a previous query's.
  @tracked private _entriesQuery: SearchEntryWireQuery | undefined;

  // Realms whose index moved since the last fetch. A non-empty set scopes the
  // next run to just those realms (the per-realm partial refresh); rows from
  // other realms keep their identity. Only the subscription callback writes
  // it and only the search task reads it, so a plain Set suffices — modify()
  // never consumes it, which is what would create a tracking hazard.
  private realmsNeedingRefresh = new Set<string>();

  // The coalesced prerender_html invalidations queued for a selective
  // per-member refresh: invalidated URL → the highest generation an event
  // carried for it (generations are per-realm counters, so they are never
  // compared across URLs from different realms). Set only for structured,
  // refreshable queries (a prerender_html event can't change their
  // membership, so the visible members need only their HTML refreshed, not a
  // whole-search re-query). An index event supersedes it — the search task
  // consumes or folds it, never drops it silently. Untracked, like
  // `realmsNeedingRefresh`.
  private pendingSelectiveRefresh: Map<string, number> | undefined;

  // Decides which incremental index events are worth a re-run, by comparing
  // the types an event names against the ones this query's filter anchors on.
  // The prerender_html channel is not routed through it: that channel is
  // handled below by refreshing the members the event carries newer HTML for,
  // which already costs nothing when it names none of them.
  #typeGate = new LiveSearchTypeGate({
    anchors: () =>
      namesItsOperation(this.#previousQuery)
        ? undefined
        : wireFilterTypeAnchors(this.#previousQuery?.filter),
    loader: () => this.loaderService.loader,
    virtualNetwork: () => this.network.virtualNetwork,
    isDestroyed: () => isDestroyed(this),
  });

  // Bumped by every search-task run (and on teardown) so an in-flight
  // `#computeSelectiveRefresh` from a superseded run stops issuing GETs: the
  // task body's awaits are cancellable, but a plain async method keeps
  // executing after its caller was cancelled, and without this check it
  // would keep fetching members the replacement run already owns.
  #refreshEpoch = 0;

  // Defers the event-triggered re-run so a burst of realm events — one
  // write's index event plus its prerender_html follow-ups, or a stream of
  // concurrent writes — costs one search, not one per event. The subscription
  // callback accumulates what to refresh (`realmsNeedingRefresh`,
  // `pendingSelectiveRefresh`) and arms this; the flush performs the search
  // over everything accumulated. Only event-triggered re-runs are deferred —
  // a query/realm change in modify() still searches immediately.
  #refreshScheduler = new LiveSearchRefreshScheduler(() =>
    this.#flushEventRefresh(),
  );

  // A partial refresh splices fetched-realm rows into the standing result
  // set, so it is only sound once a full run has populated that set. Until
  // then every run fetches all realms (an event arriving during the initial
  // fetch must not narrow it).
  private hasCompletedFullRun = false;

  // True once any run has finished (success OR failure, full OR partial). Drives
  // `isLoading` across the microtask gap between a query being set in modify()
  // and the deferred task starting — distinct from `hasCompletedFullRun`, which
  // means specifically a *successful full* run and gates the partial-refresh
  // path. A failed run must still report settled (or every consumer shows
  // "Searching…" forever), but must NOT unlock the partial-refresh path over an
  // empty/undefined result set — hence the two flags. Plain untracked field:
  // read in `isLoading` and written here, never mutated mid-render; the tracked
  // `search.isRunning` dependency drives recomputation.
  #hasSettled = false;

  #previousQuery: SearchEntryWireQuery | undefined;
  #previousRealms: string[] | undefined;
  #cardInitiated = false;
  #getDefaultRealm: (() => string | undefined) | undefined;
  #refreshOn: ((event: RealmEventContent) => boolean) | undefined;
  #refreshPromptly = false;
  #idleClearScheduled = false;
  #log = runtimeLogger('search-entries-resource');
  // Kept private for tests/internal load bookkeeping.
  // @ts-ignore read only via the test cast.
  private loaded: Promise<void> | undefined;

  constructor(owner: object) {
    super(owner);
    registerDestructor(this, () => {
      this.search.cancelAll();
      this.#refreshScheduler.cancel();
      for (let subscription of this.subscriptions) {
        subscription.unsubscribe();
      }
      this.subscriptions = [];
      this.realmsNeedingRefresh.clear();
      this.pendingSelectiveRefresh = undefined;
      this.#refreshEpoch++;
      this.#typeGate.forget();
    });
  }

  // The store whose readiness signal the active render context awaits. During a
  // prerender the render route settles on the *render* store's `loaded()` /
  // `loadGeneration` (`routes/render.ts` `#waitForRenderLoadStability`), while a
  // component's injected `store` service is the live SPA store — so the search
  // fetch and its load-tracking must run against the render store for the
  // prerender to wait for results before HTML capture. Outside a prerender
  // (the live SPA) this is the injected store. Mirrors how
  // `prerendered-card-search` and the v1 `SearchResource` route render-context
  // work through the render store.
  private get runtimeStore(): StoreService {
    // Strict `=== true` to match the prerender header / job-priority helpers
    // (`prerender-fetch-headers.ts`, `resolveOutboundJobPriority`): store
    // selection and header emission must agree, so a search routed to the
    // render store is also sent with prerender headers.
    if ((globalThis as any).__boxelRenderContext === true) {
      let renderStore = getOwner(this)?.lookup('service:render-store') as
        | StoreService
        | undefined;
      if (renderStore) {
        return renderStore;
      }
    }
    return this.store;
  }

  // Register an in-flight search with the render store's readiness signal. The
  // prerender settle loop awaits `store.loaded()` and watches `loadGeneration`;
  // `trackLoad` bumps the generation the moment a search starts and keeps the
  // load pending until it resolves, so a prerender of a card rendering this
  // surface waits for results before HTML capture. The html-only branch
  // deposits nothing into the store, so without this nothing else would move
  // the generation. Mirrors the v1 `SearchResource`. The `@ember/test-waiter`
  // inside the task stays — it backs `settled()`, an orthogonal signal. Also
  // kept on `this.loaded` for the test/internal bookkeeping.
  #trackSearchLoad(load: Promise<void>): void {
    this.loaded = load;
    this.runtimeStore.trackLoad(load);
  }

  modify(_positional: never[], named: Args['named']) {
    let { query, cardInitiated, getDefaultRealm, refreshOn, refreshPromptly } =
      named;

    // Keep the previously provided values when optional args are omitted on
    // subsequent modify() calls (mirrors how the query is re-read each pass).
    if (cardInitiated !== undefined) {
      this.#cardInitiated = cardInitiated;
    }
    if (getDefaultRealm !== undefined) {
      this.#getDefaultRealm = getDefaultRealm;
    }
    if (refreshOn !== undefined) {
      this.#refreshOn = refreshOn;
    }
    if (refreshPromptly !== undefined) {
      this.#refreshPromptly = refreshPromptly;
    }

    if (query === undefined) {
      // Clear stale state so live subscriptions don't re-fire the old query.
      // The untracked bookkeeping clears synchronously; the tracked result
      // state must not — modify() runs inside a tracked computation (a
      // property access on the resource proxy, typically mid-render), so a
      // synchronous read-then-write of `_entries` would trip Glimmer's
      // mutation-after-consumption assertion and self-invalidate this
      // resource's cache on every access.
      this.#previousQuery = undefined;
      this.#previousRealms = undefined;
      this.realmsNeedingRefresh.clear();
      this.pendingSelectiveRefresh = undefined;
      this.#typeGate.forget();
      this.#refreshScheduler.cancel();
      // An in-flight selective refresh must stop issuing GETs for the
      // cleared query, same as on teardown.
      this.#refreshEpoch++;
      this.hasCompletedFullRun = false;
      this.#hasSettled = false;
      this.search.cancelAll();
      for (let subscription of this.subscriptions) {
        subscription.unsubscribe();
      }
      this.subscriptions = [];
      if (!this.#idleClearScheduled) {
        this.#idleClearScheduled = true;
        void Promise.resolve().then(() => {
          this.#idleClearScheduled = false;
          // Apply only if still idle and alive — a query may have arrived
          // (or the resource been torn down) between schedule and flush.
          if (this.#previousQuery !== undefined || isDestroyed(this)) {
            return;
          }
          if (this._entries.length > 0) {
            this._entries.splice(0, this._entries.length);
          }
          if (this._meta.page.total !== 0 || this._meta.htmlQuery) {
            this._meta = { page: { total: 0 } };
          }
          if (this._errors !== undefined) {
            this._errors = undefined;
          }
          if (this._entriesQuery !== undefined) {
            this._entriesQuery = undefined;
          }
        });
      }
      return;
    }

    // A no-realm card search targets the current realm (the realm the
    // `@context` was provided with), never every visible realm — an empty
    // realms array turns a render into a federated scan across the whole
    // server. A host-owned search (not card-initiated) keeps the all-realms
    // default.
    //
    // The list keeps the caller's spelling of each realm (a registered prefix
    // such as `@cardstack/catalog/`, or a URL), so rows carry `realmUrl` as
    // the caller named the realm. What the server sends back names a realm by
    // its URL; `realmUrlResolver` folds both sides to the form card ids carry
    // before matching, and realm events reach a subscription under any
    // spelling (MessageService keys them the same way).
    //
    // A host search that names cards by `cardUrls` and no realms searches the
    // cards' own realms instead, which the search task finds before each run,
    // looking up any the app hasn't loaded. Until then the realms it found
    // last stay subscribed.
    let findsRealmsOfCards =
      !this.#cardInitiated &&
      !(query.realms && query.realms.length > 0) &&
      (query.cardUrls?.length ?? 0) > 0;
    let realms: string[] | undefined;
    let realmsChanged: boolean;
    if (findsRealmsOfCards) {
      realmsChanged = !this.#findsRealmsOfCards;
    } else {
      realms = dedupeRealmsByIdentity(
        this.network.virtualNetwork,
        query.realms && query.realms.length > 0
          ? query.realms
          : this.#cardInitiated
            ? this.#currentRealmList()
            : this.realmServer.availableRealmIdentifiers,
      );
      this.realmsToSearch = realms;
      realmsChanged = !isEqual(realms, this.#previousRealms);
      if (this.subscriptions.length === 0 || realmsChanged) {
        this.#subscribeTo(realms);
      }
    }
    this.#findsRealmsOfCards = findsRealmsOfCards;

    let queryChanged = !isEqual(query, this.#previousQuery);
    if (!queryChanged && !realmsChanged) {
      return;
    }

    // Snapshot, don't alias: a caller that mutates a long-lived query object
    // in place would otherwise be compared against itself and never re-run.
    this.#previousQuery = structuredClone(query);
    this.#previousRealms = realms;
    if (queryChanged) {
      this.#typeGate.forget();
    }
    // A query/realm change owns the whole result set again — including any
    // event-triggered refresh still waiting in the scheduler's window, whose
    // accumulated state was just cleared.
    this.#refreshScheduler.cancel();
    this.realmsNeedingRefresh.clear();
    this.pendingSelectiveRefresh = undefined;
    this.hasCompletedFullRun = false;
    this.#hasSettled = false;

    // Start the search out of the render that triggered this modify. A consumer
    // reads the task's `isRunning` (through `isLoading`) during render, so a
    // synchronous `perform()` here — which flips `isRunning` — would mutate a
    // value already consumed in the same computation, tripping Glimmer's
    // backtracking assertion (a `<SearchResults>` mounting with a query already
    // set — a chooser or the playground — hits this). Register the load
    // synchronously (via a Deferred) so a prerender still waits for the search,
    // but defer the task start a microtask so its `isRunning` write lands after
    // the render. `isLoading` below still reports loading across that gap.
    let loaded = new Deferred<void>();
    this.#trackSearchLoad(loaded.promise);
    void Promise.resolve().then(() => {
      if (isDestroyed(this) || isDestroying(this)) {
        loaded.fulfill();
        return;
      }
      this.search.perform().then(
        () => loaded.fulfill(),
        () => loaded.fulfill(),
      );
    });
  }

  // The known realms holding these cards, in the order the cards first name
  // them. A card whose realm isn't known yet is looked up, and the search
  // runs again once that finds it, so the cards in known realms needn't wait.
  #realmsOfCards(cardUrls: string[]): string[] {
    let realms: string[] = [];
    for (let url of cardUrls.map((cardUrl) => stripJsonSuffix(cardUrl))) {
      let realmURL = this.realm.realmURLOf(url);
      if (realmURL) {
        realms.push(realmURL);
      } else {
        this.#lookUpRealmOf(url);
      }
    }
    return dedupeRealmsByIdentity(this.network.virtualNetwork, realms);
  }

  #lookUpRealmOf(url: string): void {
    if (this.#lookedUpCardURLs.has(url)) {
      return;
    }
    this.#lookedUpCardURLs.add(url);
    let token = waiter.beginAsync();
    let lookup = this.realm
      .findRealmURLOf(url)
      .then((realmURL) => {
        if (
          realmURL &&
          this.#findsRealmsOfCards &&
          !this.realmsToSearch.includes(realmURL)
        ) {
          this.#flushEventRefresh();
        }
      })
      .finally(() => {
        this.#pendingRealmLookups.delete(url);
        waiter.endAsync(token);
      });
    this.#pendingRealmLookups.set(url, lookup);
  }

  // The lookups still pending for these cards' realms.
  #pendingRealmLookupsOf(cardUrls: string[]): Promise<void>[] {
    return cardUrls.flatMap((cardUrl) => {
      let lookup = this.#pendingRealmLookups.get(stripJsonSuffix(cardUrl));
      return lookup ? [lookup] : [];
    });
  }

  // Listens to each realm for the events that can move this query's results.
  #subscribeTo(realms: string[]): void {
    for (let subscription of this.subscriptions) {
      subscription.unsubscribe();
    }
    this.subscriptions = realms.map((realm) => ({
      realm,
      unsubscribe: subscribeToRealm(realm, (event: RealmEventContent) => {
        if (this.#previousQuery === undefined) {
          return;
        }
        if (this.#refreshOn && !this.#refreshOn(event)) {
          return;
        }
        // Two triggers re-run a subscribed search: an incremental index
        // event (the search doc — and so membership — changed) and a
        // prerender_html event (fresh HTML / corrected full-text membership
        // landed on its own channel after the index pass).
        let isIncrementalIndex =
          event.eventName === 'index' &&
          (!('indexType' in event) || event.indexType === 'incremental');
        if (!isIncrementalIndex && event.eventName !== 'prerender_html') {
          return;
        }

        // An incremental index event that provably can't have moved this
        // query's membership costs nothing: without the test, a write to a
        // type this query isn't anchored on re-runs it in full — on every
        // client holding it, for every such query each of them holds.
        if (isIncrementalIndex && this.#typeGate.indexEventCannotMatch(event)) {
          this.#log.info(
            `incremental index event on ${realm} touched no type this query is anchored on; skipping refresh`,
          );
          return;
        }

        // A prerender_html event can't change a structured query's
        // membership — only its members' renderings. So for a structured,
        // refreshable query, refresh just the members the event carries
        // newer HTML for, through a conditional card+html GET, instead of
        // re-querying the whole realm. Full-text (matches) queries,
        // paginated queries, composite/sparse selections, and a malformed
        // event (no usable generation to judge staleness by) can't refresh
        // in isolation and fall through to the coarse re-run. So does an
        // event from a realm the session may not read: the realm answers
        // the card+html GET on its own permissions alone, so a member a
        // policy grant let the search return is refused there.
        if (
          event.eventName === 'prerender_html' &&
          typeof event.generation === 'number' &&
          this.#canSelectivelyRefresh() &&
          !this.#sessionCannotRead(realm)
        ) {
          this.#log.info(
            `prerender_html event on ${realm}; scheduling selective per-member refresh`,
          );
          this.#recordSelectiveRefresh(event);
          this.#refreshScheduler.schedule({ prompt: this.#refreshPromptly });
          return;
        }

        this.#log.info(
          `${event.eventName === 'prerender_html' ? 'prerender_html' : 'incremental index'} event on ${realm}; scheduling partial refresh`,
        );
        this.realmsNeedingRefresh.add(realm);
        this.#refreshScheduler.schedule({ prompt: this.#refreshPromptly });
      }),
    }));
  }

  // The realm a no-realm card search targets: the current realm from the
  // `@context` provider, or an empty list if none is known (which yields no
  // results rather than fanning out to every realm).
  #currentRealmList(): string[] {
    let current = this.#getDefaultRealm?.();
    return current ? [current] : [];
  }

  get isLoading() {
    // In flight when the task is running, and also across the microtask gap
    // between a query being set in modify() and the deferred task actually
    // starting — otherwise a just-set query briefly reads as
    // settled-with-no-results (which e.g. makes the playground autogenerate a
    // blank instance). Settles on `#hasSettled`, not `hasCompletedFullRun`, so
    // a *failed* run also reports settled — a 500/network failure leaves the
    // error entry rendered, not a permanent "Searching…". `#previousQuery` /
    // `#hasSettled` are plain fields — reading them here, and writing them in
    // modify()/the task, never mutates tracked state mid-render (that would
    // backtrack); the tracked `isRunning` dependency drives recomputation.
    return (
      this.search.isRunning ||
      (this.#previousQuery !== undefined && !this.#hasSettled)
    );
  }

  get entries(): SearchEntry[] {
    return this._entries;
  }

  get meta() {
    return this._meta;
  }

  get errors() {
    return this._errors;
  }

  get entriesQuery(): SearchEntryWireQuery | undefined {
    return this._entriesQuery;
  }

  // Re-runs the current query, e.g. after a failed fetch: an unchanged query
  // otherwise never re-issues.
  retry(): void {
    if (
      isDestroyed(this) ||
      isDestroying(this) ||
      this.#previousQuery === undefined
    ) {
      return;
    }
    this.#hasSettled = false;
    this.#trackSearchLoad(this.search.perform());
  }

  // The deferred arm of the subscription callback: performs one search over
  // everything the window accumulated. Guarded the same way the callback is —
  // the query may have been cleared (or the resource destroyed) between arm
  // and flush, and cancel() on those paths makes this mostly belt and
  // suspenders.
  #flushEventRefresh(): void {
    if (
      isDestroyed(this) ||
      isDestroying(this) ||
      this.#previousQuery === undefined
    ) {
      return;
    }
    this.#trackSearchLoad(this.search.perform());
  }

  private search = restartableTask(async () => {
    let query = this.#previousQuery;
    if (query === undefined) {
      return;
    }
    let token = waiter.beginAsync();
    this.#refreshEpoch++;
    try {
      if (this.#findsRealmsOfCards) {
        let cardUrls = query.cardUrls ?? [];
        let realms = this.#realmsOfCards(cardUrls);
        // With no card's realm known, an answer now would read as "none of
        // these cards exist", so the run waits for the lookups, then searches
        // the realms they found, or answers that nothing matched.
        let lookups = this.#pendingRealmLookupsOf(cardUrls);
        if (realms.length === 0 && lookups.length > 0) {
          await Promise.all(lookups);
          // A query set meanwhile owns the realms and subscriptions; its own
          // run starts next.
          if (this.#previousQuery !== query || !this.#findsRealmsOfCards) {
            return;
          }
          realms = this.#realmsOfCards(cardUrls);
        }
        if (
          this.subscriptions.length === 0 ||
          !isEqual(realms, this.realmsToSearch)
        ) {
          this.realmsToSearch = realms;
          this.#subscribeTo(realms);
          // A refresh of only some realms would miss the cards in one just
          // found, so the realms are searched in full.
          this.hasCompletedFullRun = false;
        }
      }

      // A prerender_html event queued a selective per-member refresh. Perform
      // the targeted card+html GETs when no index event is also pending (an
      // index event changes membership and supersedes it) and the query still
      // supports it; otherwise fold the queued invalidations into the coarse
      // re-run. The queue is consumed only at the point its content is
      // applied or folded — never at task start — so a restart that cancels
      // this run mid-GET (any later realm event re-performs this restartable
      // task) leaves it queued for the replacement run instead of dropping
      // it. The compute is pure and the mutations happen here in the task
      // body, whose awaits are cancellation points — a cancelled run can
      // never splice its (now superseded) result into the entries.
      let selective = this.pendingSelectiveRefresh;
      if (selective) {
        if (
          this.realmsNeedingRefresh.size === 0 &&
          this.#canSelectivelyRefresh()
        ) {
          let refresh = await this.#computeSelectiveRefresh(selective, query);
          if (refresh !== 'fallback') {
            if (refresh.size > 0) {
              // Splice in place, preserving object identity for every member
              // whose visible content didn't change (a 200 can advance only
              // the stamps), so unchanged rows never re-render or lose
              // hydration.
              let next = this._entries.map((member) => {
                let replacement = refresh.get(member.id);
                return replacement === undefined
                  ? member
                  : adoptFresh(member, replacement);
              });
              this._entries.splice(0, this._entries.length, ...next);
              this._errors = undefined;
            }
            // Membership is stable across a prerender_html event, so the
            // standing set, order, and `meta` all remain correct. The queued
            // invalidations are exactly what was just applied — an event
            // arriving mid-run would have restarted this task before this
            // line.
            this.pendingSelectiveRefresh = undefined;
            return;
          }
          // A member couldn't be refreshed in isolation (a GET failed or the
          // response was malformed) — fall through to a coarse re-run over
          // the realms the queued invalidations spanned.
        }
        this.pendingSelectiveRefresh = undefined;
        this.#foldSelectiveRealmsIntoRefresh(selective);
      }

      // A paginated query never takes the realm-scoped path: with the held
      // rows page-limited, no whole-set total can be reconstituted from a
      // realm-subset fetch — the full re-run keeps `meta` server-accurate.
      // Nor does a query naming no page whose held rows fall short of the
      // total: the server pages every search, so those rows are a first page
      // too.
      let isPartialRefresh =
        this.hasCompletedFullRun &&
        this.realmsNeedingRefresh.size > 0 &&
        query.page === undefined &&
        !namesItsOperation(query) &&
        !isShortPage(this._meta, this._entries.length);
      let realmsToFetch = isPartialRefresh
        ? [...this.realmsNeedingRefresh]
        : this.realmsToSearch;

      try {
        // A card-initiated search must not fan out to every realm when its
        // realm list is empty (the current realm is unknown). `realmsToFetch`
        // has already resolved a no-realm card search to the current realm (see
        // modify); the flag keeps `searchEntries` from re-expanding an empty
        // list back to all realms.
        // Cards in no realm that could be found match nothing, rather than
        // widening the search to every realm.
        let fetchEntries = async (
          realms: string[],
        ): Promise<EntryCollectionDocument> =>
          realms.length === 0 && this.#findsRealmsOfCards
            ? { data: [], meta: { page: { total: 0 } } }
            : await this.runtimeStore.searchEntries(query, realms, {
                cardInitiated: this.#cardInitiated,
              });
        let doc = await fetchEntries(realmsToFetch);
        // A realm-subset answer that came back short of its own total is a
        // first page, not every row those realms hold, so merging it would
        // drop the rest. Re-run over every realm instead.
        if (isPartialRefresh && isShortPage(doc.meta, doc.data.length)) {
          isPartialRefresh = false;
          doc = await fetchEntries(this.realmsToSearch);
        }
        await this.loadStylesheets(doc);
        let fresh = this.buildEntries(doc);

        if (isPartialRefresh) {
          // Merge in place: rows from unfetched realms keep their position
          // and identity; a refreshed row that survives keeps its position
          // (and its identity when nothing about it changed); vanished rows
          // drop out; new rows append. Live updates must not reshuffle the
          // visible list, and unchanged rows must stay render-stable.
          let refreshedRealms = new Set(realmsToFetch);
          let freshById = new Map(fresh.map((entry) => [entry.id, entry]));
          let merged: SearchEntry[] = [];
          for (let entry of this._entries) {
            if (!refreshedRealms.has(entry.realmUrl)) {
              merged.push(entry);
              continue;
            }
            let replacement = freshById.get(entry.id);
            if (replacement !== undefined) {
              merged.push(adoptFresh(entry, replacement));
              freshById.delete(entry.id);
            }
          }
          merged.push(...freshById.values());
          this._entries.splice(0, this._entries.length, ...merged);
          // A refreshed realm the answer leaves out, having failed to mount
          // or search, keeps no total. An `incomplete` mark, from this answer
          // or an earlier one, holds until the next full run, so a realm
          // left out reads as missing rather than empty.
          let refreshedTotals = this.realmTotalsFor(doc);
          let realmTotals =
            this._meta.realmTotals || refreshedTotals
              ? {
                  ...Object.fromEntries(
                    Object.entries(this._meta.realmTotals ?? {}).filter(
                      ([realm]) => !refreshedRealms.has(realm),
                    ),
                  ),
                  ...refreshedTotals,
                }
              : undefined;
          this._meta = {
            ...this._meta,
            // Unpaginated (a partial refresh precondition), so the standing
            // entry count is the exact whole-set total; the response's total
            // only speaks for the fetched realm subset.
            page: { total: this._entries.length },
            ...(realmTotals ? { realmTotals } : {}),
            ...(doc.meta?.incomplete ? { incomplete: true } : {}),
          };
        } else {
          // Server order is authoritative on a full run, but an unchanged
          // row keeps its object identity so live re-runs don't force every
          // row to re-render.
          let previousById = new Map(
            this._entries.map((entry) => [entry.id, entry]),
          );
          let next = fresh.map((entry) =>
            adoptFresh(previousById.get(entry.id), entry),
          );
          this._entries.splice(0, this._entries.length, ...next);
          let realmTotals = this.realmTotalsFor(doc);
          this._meta = realmTotals ? { ...doc.meta, realmTotals } : doc.meta;
          this._entriesQuery = query;
          this.hasCompletedFullRun = true;
        }

        this.realmsNeedingRefresh.clear();
        this._errors = undefined;
      } catch (err) {
        if (didCancel(err)) {
          throw err;
        }
        this.#log.error(`search-entries fetch failed`, err);
        this._errors = [searchErrorEntry(err)];
        if (!isPartialRefresh) {
          this._entries.splice(0, this._entries.length);
          this._meta = { page: { total: 0 } };
          this._entriesQuery = undefined;
        }
        // On a failed partial refresh the stale rows stay (with the error
        // surfaced) and the realms stay marked, so the next event retries
        // them.
      }
    } finally {
      // Every run that reaches here has settled — success or failure — so
      // `isLoading` can go false. A cancelled run (superseded by a restart)
      // also lands here; the replacement run keeps `search.isRunning` true, so
      // `isLoading` stays true across the handoff regardless.
      this.#hasSettled = true;
      waiter.endAsync(token);
    }
  });

  // Whether the current query supports a selective per-member refresh on a
  // prerender_html event, rather than a whole-search re-query. Requires a
  // standing result set to splice into, and a query whose members can be
  // refreshed one URL at a time through the card+html GET: not paginated (the
  // held rows are page-limited, so no splice), not full-text (matches
  // membership can change), and with a rendering selection / fieldset the GET
  // can spell as query params. When false the prerender_html event falls
  // through to the coarse re-run, which handles every case.
  #canSelectivelyRefresh(): boolean {
    let query = this.#previousQuery;
    if (query === undefined || !this.hasCompletedFullRun) {
      return false;
    }
    if (query.page !== undefined || namesItsOperation(query)) {
      return false;
    }
    if (wireFilterHasMatches(query.filter)) {
      return false;
    }
    // A composite htmlQuery has no ?format=/?renderType= spelling.
    if (
      this._meta.htmlQuery !== undefined &&
      htmlQueryRenderingSelection(this._meta.htmlQuery) === undefined
    ) {
      return false;
    }
    // The GET's ?fields= serves only html / item / html,item; a sparse
    // item.<field> selection has no query-string spelling.
    return this.#fieldsetIsRefreshable(query.fields?.entry);
  }

  // Whether the session is known not to read `realm`: the host holds a
  // session for it whose permissions leave out `read`. A realm the host holds
  // no session for, such as a public one it never signed in to, or one whose
  // info it loaded without signing in, is not known either way, and its
  // card+html GET is answered as it always is.
  #sessionCannotRead(realm: string): boolean {
    return this.realm.token(realm) !== undefined && !this.realm.canRead(realm);
  }

  // Refreshable = the html branch is in play (the default resolution or an
  // explicit `html`) and any other selection is `item`. An item-only fieldset
  // is NOT refreshable even though the GET could spell it: without the html
  // branch the search runs the data-only projection. That projection excludes
  // file rows with an effective error, and its full-text `matches` skips a
  // card with a current render error. A render error lands on the
  // prerendered_html channel, so such a query's membership can flip on the
  // very event being routed. It takes the coarse re-run instead.
  #fieldsetIsRefreshable(fields: string[] | undefined): boolean {
    return (
      fields === undefined ||
      (fields.includes('html') &&
        fields.every((field) => field === 'html' || field === 'item'))
    );
  }

  // Merge a prerender_html event into the queued selective refresh, taking
  // the max generation per URL (a member is a candidate when an event carried
  // HTML newer than the one it holds; the GET returns the newest rendering
  // regardless).
  #recordSelectiveRefresh(event: PrerenderHtmlEventContent): void {
    let pending = (this.pendingSelectiveRefresh ??= new Map());
    for (let url of event.invalidations ?? []) {
      pending.set(url, Math.max(pending.get(url) ?? 0, event.generation));
    }
  }

  // When a selective refresh can't run (superseded by an index event, or a
  // member GET failed), fold the realms the queued invalidations spanned into
  // the coarse re-run so their prerender_html update still lands. A different
  // realm's index event must not swallow this realm's HTML update.
  #foldSelectiveRealmsIntoRefresh(invalidations: Map<string, number>): void {
    for (let member of this._entries) {
      if (invalidationGenerationFor(member, invalidations) !== undefined) {
        this.realmsNeedingRefresh.add(member.realmUrl);
      }
    }
  }

  // Compute the replacements for the members a prerender_html event carries
  // newer HTML for, each through a conditional card+html GET keyed on the
  // composite validator the member holds: a `304` keeps the current rendering
  // (the member is skipped, so its identity — and any hydration — survives),
  // a `200` yields the fresh entry. Pure with respect to the resource's
  // result state: the task body applies the returned map, so a run cancelled
  // mid-GET can never splice a superseded result (this method keeps executing
  // after its caller is cancelled — a plain async method has no cancellation
  // points — which is also why it re-checks `#refreshEpoch` between GETs).
  // Nothing is written to the store — a member a consumer has hydrated is
  // owned by the store's reactive reload. Returns 'fallback' to request a
  // coarse re-run when a member can't be refreshed in isolation.
  async #computeSelectiveRefresh(
    invalidations: Map<string, number>,
    query: SearchEntryWireQuery,
  ): Promise<Map<string, SearchEntry> | 'fallback'> {
    let epoch = this.#refreshEpoch;
    let selection = htmlQueryRenderingSelection(this._meta.htmlQuery);
    let fieldsParam = this.#fieldsParam(query.fields?.entry);

    // A member with a rendering is a candidate only when an event names it at
    // a newer generation than it holds; one with no rendering yet is always a
    // candidate (the upgrade opportunity this event may be announcing).
    // Content that changes WITHOUT a generation advance (a generation reused
    // after a failed commit) is invisible to this gate — and equally to the
    // composite validator, which would `304` such a member anyway — so those
    // heal on the next generation advance rather than here.
    let candidates = this._entries.filter((member) => {
      let eventGeneration = invalidationGenerationFor(member, invalidations);
      if (eventGeneration === undefined) {
        return false;
      }
      return (
        member.htmlGeneration === undefined ||
        member.htmlGeneration < eventGeneration
      );
    });

    let replacements = new Map<string, SearchEntry>();
    for (let member of candidates) {
      if (epoch !== this.#refreshEpoch || isDestroyed(this)) {
        // A newer run (or teardown) superseded this one: stop fetching. The
        // returned value is discarded — the cancelled caller never resumes.
        return replacements;
      }
      // The whole per-member pipeline falls back on any failure — the GET,
      // the stylesheet imports, and the rebuild alike — so a member that
      // can't be refreshed in isolation always reaches the coarse re-run.
      try {
        let result = await this.runtimeStore.fetchCardEntry(member.id, {
          kind: memberKind(member),
          format: selection?.format,
          renderType: selection?.renderType,
          fields: fieldsParam,
          ifNoneMatch: memberValidator(member),
        });
        if (result.notModified) {
          continue;
        }
        // Reuse the collection builders: wrap the single doc so the refreshed
        // member is shaped exactly as the search would have returned it.
        let collectionDoc: EntryCollectionDocument = {
          data: [result.doc.data],
          included: result.doc.included,
          meta: { page: { total: 1 } },
        };
        await this.loadStylesheets(collectionDoc);
        let [refreshed] = this.buildEntries(collectionDoc);
        if (refreshed === undefined) {
          return 'fallback';
        }
        // The card+html GET serves the formats the card's type withholds
        // data-only, while this search is governed by its own declaration,
        // and an ad-hoc one declares nothing. A member the search served with
        // markup that comes back without any may be one of those formats, and
        // splicing it in would show it data-only until the next full run
        // shows it with markup again — so the whole search re-runs instead.
        if (member.html.length > 0 && refreshed.html.length === 0) {
          return 'fallback';
        }
        replacements.set(member.id, refreshed);
      } catch (err) {
        this.#log.warn(
          `selective refresh failed for ${member.id}; falling back to a full re-run`,
          err,
        );
        return 'fallback';
      }
    }
    return replacements;
  }

  // The ?fields= value mirroring the query's entry fieldset (validated
  // refreshable by `#fieldsetIsRefreshable`); undefined for the default
  // resolution.
  #fieldsParam(fields: string[] | undefined): string | undefined {
    return fields === undefined ? undefined : fields.join(',');
  }

  // The loader import is what registers each scoped stylesheet with the
  // document, so entries are paint-ready when exposed. An inline-form href
  // resolves locally, but a hashed-form href is a network fetch that can fail
  // (a post-sweep orphan, an unreachable realm) — a missing stylesheet
  // degrades that entry's styling, never the result list. A hashed stylesheet
  // that several searched realms share arrives once per realm, each copy under
  // its realm's path with the same content hash, and loads once.
  private async loadStylesheets(doc: EntryCollectionDocument) {
    let { loader } = this.loaderService;
    let importModule = (href: string) => loader.import(href);
    let hrefsByHash = new Map<string, Set<string>>();
    let loads: { label: string; load: Promise<ScopedCSSCopyFailure[]> }[] = [];
    let isPrerender = (globalThis as any).__boxelRenderContext === true;
    let canBatchFetch = !isPrerender && typeof document !== 'undefined';

    for (let resource of (doc.included ?? []).filter(isCssResource)) {
      let { href } = resource.attributes;
      let cssHash = scopedCSSContentHash(href);
      if (cssHash === undefined) {
        loads.push({
          label: href,
          load: importModule(href).then(() => []),
        });
      } else if (canBatchFetch && isScopedCSSHashLoaded(cssHash)) {
        // Already bundled into the host CSS or injected into document.head
        // under this content hash — skip network fetch and duplicate injection.
        continue;
      } else {
        let hrefs = hrefsByHash.get(cssHash) ?? new Set<string>();
        hrefs.add(href);
        hrefsByHash.set(cssHash, hrefs);
      }
    }

    if (canBatchFetch && hrefsByHash.size > 0) {
      let remainingByHash =
        await this.loadHashedStylesheetsBatched(hrefsByHash);
      for (let [cssHash, hrefs] of remainingByHash) {
        loads.push({
          label: [...hrefs].join(', '),
          load: importHashedScopedCSS(cssHash, [...hrefs], importModule),
        });
      }
    } else {
      for (let [cssHash, hrefs] of hrefsByHash) {
        loads.push({
          label: [...hrefs].join(', '),
          load: importHashedScopedCSS(cssHash, [...hrefs], importModule),
        });
      }
    }
    let results = await Promise.allSettled(loads.map(({ load }) => load));
    for (let [i, result] of results.entries()) {
      if (result.status === 'fulfilled') {
        for (let { href, error } of result.value) {
          this.#log.warn(
            `could not load scoped stylesheet ${href}; loaded another ` +
              `realm's copy instead: ${stringifyErrorForLog(error)}`,
          );
        }
      } else {
        let reason = result.reason;
        let errors =
          reason instanceof HashedScopedCSSLoadError
            ? reason.failures
                .map(
                  ({ href, error }) =>
                    `${href}: ${stringifyErrorForLog(error)}`,
                )
                .join('; ')
            : stringifyErrorForLog(reason);
        this.#log.warn(
          `could not load scoped stylesheet ${loads[i].label}; results ` +
            `render unstyled: ${errors}`,
        );
      }
    }
  }

  // Fetches uncached hashed stylesheets in one POST per realm and injects all
  // returned CSS in a single DocumentFragment append. Returns any hashes that
  // could not be fetched via the batch endpoint (e.g. an older realm server
  // without POST /_scoped-css, or a hash missing on the first realm) so the
  // caller falls back to `importHashedScopedCSS`.
  private async loadHashedStylesheetsBatched(
    hrefsByHash: Map<string, Set<string>>,
  ): Promise<Map<string, Set<string>>> {
    let byRealm = new Map<string, { hash: string; href: string }[]>();
    let fallback = new Map<string, Set<string>>();

    for (let [hash, hrefs] of hrefsByHash) {
      let firstHref = hrefs.values().next().value;
      let realmUrl = firstHref ? scopedCSSRealmURL(firstHref) : undefined;
      if (!realmUrl || !firstHref) {
        fallback.set(hash, hrefs);
        continue;
      }
      let list = byRealm.get(realmUrl) ?? [];
      list.push({ hash, href: firstHref });
      byRealm.set(realmUrl, list);
    }

    let toInject: { key: string; cssHash: string; css: string }[] = [];
    await Promise.all(
      [...byRealm.entries()].map(async ([realmUrl, items]) => {
        try {
          let response = await this.network.authedFetch(
            `${realmUrl}${SCOPED_CSS_BATCH_PATH}`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
              },
              body: JSON.stringify({ hashes: items.map((item) => item.hash) }),
            },
          );
          if (!response.ok) {
            for (let { hash } of items) {
              let hrefs = hrefsByHash.get(hash);
              if (hrefs) {
                fallback.set(hash, hrefs);
              }
            }
            return;
          }
          let payload = (await response.json()) as {
            stylesheets?: Record<string, string>;
          };
          let stylesheets = payload?.stylesheets ?? {};
          for (let { hash, href } of items) {
            let css = stylesheets[hash];
            if (typeof css === 'string') {
              let key: string;
              try {
                key = new URL(href).pathname;
              } catch {
                key = href;
              }
              toInject.push({ key, cssHash: hash, css });
            } else {
              let hrefs = hrefsByHash.get(hash);
              if (hrefs) {
                fallback.set(hash, hrefs);
              }
            }
          }
        } catch {
          for (let { hash } of items) {
            let hrefs = hrefsByHash.get(hash);
            if (hrefs) {
              fallback.set(hash, hrefs);
            }
          }
        }
      }),
    );

    if (toInject.length > 0) {
      injectScopedCSSBatch(toInject);
    }
    return fallback;
  }

  // Resolves a URL to the searched realm holding it, in the form entry rows
  // carry as `realmUrl`. One RealmPaths per searched realm per call.
  private realmUrlResolver(): (id: string) => string {
    let { virtualNetwork } = this.network;
    let targets = this.realmsToSearch.map((realm) => ({
      realm,
      paths: new RealmPaths(canonicalRealmIdentifier(virtualNetwork, realm)),
    }));
    return (id: string): string => {
      // The server names an entry, and a realm in `realmTotals`, by its URL;
      // folded, it compares with the searched realms in one form.
      let idRRI = rri(virtualNetwork.unresolveURL(id));
      for (let { realm, paths } of targets) {
        if (paths.inRealm(idRRI)) {
          return realm;
        }
      }
      return new RealmPaths(virtualNetwork.toURL(id)).url;
    };
  }

  // Re-keys the per-realm totals by the `realmUrl` form entry rows carry, so a
  // section can look up its own realm's count.
  private realmTotalsFor(
    doc: EntryCollectionDocument,
  ): Record<string, number> | undefined {
    let totals = doc.meta?.realmTotals;
    if (!totals) {
      return undefined;
    }
    let realmUrlFor = this.realmUrlResolver();
    return Object.fromEntries(
      Object.entries(totals).map(([realm, total]) => [
        realmUrlFor(realm),
        total,
      ]),
    );
  }

  private buildEntries(doc: EntryCollectionDocument): SearchEntry[] {
    let htmlById = new Map<string, HtmlResource>();
    let cssHrefById = new Map<string, string>();
    let iconById = new Map<string, IconResource['attributes']>();
    let itemsByIdentity = new Map<
      string,
      CardResource<Saved> | FileMetaResource
    >();
    for (let resource of doc.included ?? []) {
      if (isHtmlResource(resource)) {
        htmlById.set(resource.id, resource);
      } else if (isCssResource(resource)) {
        cssHrefById.set(resource.id, resource.attributes.href);
      } else if (isIconResource(resource)) {
        iconById.set(resource.id, resource.attributes);
      } else if (isCardResource(resource) || isFileMetaResource(resource)) {
        itemsByIdentity.set(
          resourceIdentity(resource.type, resource.id),
          resource,
        );
      }
    }

    let realmUrlFor = this.realmUrlResolver();

    return doc.data.map((entry) => {
      let htmlResources = (entry.relationships.html?.data ?? [])
        .map((ref) => htmlById.get(ref.id))
        .filter(Boolean) as HtmlResource[];
      let renderings = htmlResources.map((html) =>
        buildRendering(html, cssHrefById),
      );
      // The chosen rendering's generation (all of a row's renderings share the
      // per-row `prerendered_html.generation`, so the first is authoritative).
      let htmlGeneration = htmlResources[0]?.meta?.generation;
      let itemRef = entry.relationships.item?.data;
      let item = itemRef
        ? itemsByIdentity.get(resourceIdentity(itemRef.type, itemRef.id))
        : undefined;
      let iconRef = entry.relationships.icon?.data;
      let icon = iconRef ? iconById.get(iconRef.id) : undefined;
      // Remember which result URLs are files. A file row's `file-meta`
      // serialization is HTML-only / never stored, so the operator-mode
      // click + overlay path (`lib/stack-item.ts`,
      // `operator-mode-overlays.gts`) can't classify it as a file from the
      // Store — it consults this registry instead. A file is an `item` of
      // type `file-meta`, or an html-backed row whose rendering carries no
      // render type (files render natively; card renderings always name one).
      // Mirrors what the v1 `PrerenderedCard` wrapper registered.
      let isFile =
        itemRef?.type === 'file-meta' ||
        (renderings.length > 0 && !renderings[0].renderType);
      if (isFile) {
        knownFileMetaUrls.add(entry.id);
      }
      return {
        id: entry.id,
        realmUrl: realmUrlFor(entry.id),
        html: renderings,
        ...(item ? { item } : {}),
        ...(icon
          ? {
              iconHtml: icon.iconHtml,
              displayName: icon.displayName,
              codeRef: icon.codeRef,
            }
          : {}),
        ...(entry.meta?.generation !== undefined
          ? { indexGeneration: entry.meta.generation }
          : {}),
        ...(htmlGeneration !== undefined ? { htmlGeneration } : {}),
      };
    });
  }
}

// Whether a query names the declared operation it runs. The realm answers such
// a query with its own resolution of that operation, so the filter, sort and
// page it carries are only this side's resolution of it, and they differ from
// the realm's whenever this side's definition is stale. None of the shortcuts
// that judge from a query's shape which realm events can move its results, or
// whether a partial fetch can stand in for a full one, can trust them, so a
// named query takes the full re-run on every event that reaches it.
function namesItsOperation(query: SearchEntryWireQuery | undefined): boolean {
  return (
    (query as Partial<NamedQueryInvocation> | undefined)?.operation !==
    undefined
  );
}

// Whether a result holds fewer rows than its total counts. The server pages
// every search, including one that names no page, so such a result is a first
// page rather than every matching row.
function isShortPage(
  meta: EntryCollectionDocument['meta'],
  rowCount: number,
): boolean {
  return (meta.page?.total ?? 0) > rowCount;
}

function buildRendering(
  html: HtmlResource,
  cssHrefById: Map<string, string>,
): SearchEntryRendering {
  let { attributes, relationships } = html;
  return {
    id: html.id,
    ...(attributes.html !== undefined ? { html: attributes.html } : {}),
    cardType: attributes.cardType,
    isError: Boolean(attributes.isError),
    format: attributes.format,
    ...(attributes.renderType ? { renderType: attributes.renderType } : {}),
    cssUrls: relationships.styles.data
      .map(({ id }) => cssHrefById.get(id))
      .filter((href): href is string => Boolean(href)),
  };
}

// Render-stability identity. The generation stamps are freshness metadata the
// refresh machinery reads — no template consumes them — so a row whose
// visible content is unchanged keeps its object identity even when a
// re-index bumped its stamps: the fresh stamps are copied onto the retained
// object instead (plain untracked fields, so the mutation re-renders
// nothing). Without this, the invalidation fan-out — which re-indexes
// dependents whose content is often byte-identical — would remount every
// dependent row (and drop its hydration) on every edit.
function adoptFresh(
  previous: SearchEntry | undefined,
  fresh: SearchEntry,
): SearchEntry {
  if (previous === undefined || !contentEquals(previous, fresh)) {
    return fresh;
  }
  if (fresh.indexGeneration !== undefined) {
    previous.indexGeneration = fresh.indexGeneration;
  } else {
    delete previous.indexGeneration;
  }
  if (fresh.htmlGeneration !== undefined) {
    previous.htmlGeneration = fresh.htmlGeneration;
  } else {
    delete previous.htmlGeneration;
  }
  return previous;
}

function contentEquals(a: SearchEntry, b: SearchEntry): boolean {
  let {
    indexGeneration: _aIndexGeneration,
    htmlGeneration: _aHtmlGeneration,
    ...aContent
  } = a;
  let {
    indexGeneration: _bIndexGeneration,
    htmlGeneration: _bHtmlGeneration,
    ...bContent
  } = b;
  return isEqual(aContent, bContent);
}

// The highest generation among the queued invalidation URLs that name this
// member, or undefined when none do. Both sides are normalized because one
// prerender_html invalidation can back two result rows — the card instance
// and the file-meta row — and which kind a member is doesn't have to be
// known to reach it.
function invalidationGenerationFor(
  member: SearchEntry,
  invalidations: Map<string, number>,
): number | undefined {
  let normalized = stripJsonSuffix(member.id);
  let result: number | undefined;
  for (let [url, generation] of invalidations) {
    if (stripJsonSuffix(url) === normalized) {
      result = result === undefined ? generation : Math.max(result, generation);
    }
  }
  return result;
}

// `card` vs `file-meta` for the card+html GET's Accept header — the same
// classification `RenderableSearchEntry.type` makes: a file is an `item` of
// type `file-meta`, or an html-backed row whose rendering carries no render
// type (files render natively; card renderings always name one).
function memberKind(member: SearchEntry): StoreReadType {
  if (member.item) {
    return member.item.type === 'file-meta' ? 'file-meta' : 'card';
  }
  if (member.html.length > 0 && !member.html[0].renderType) {
    return 'file-meta';
  }
  return 'card';
}

// The composite validator the member holds, in the `card+html` GET's ETag
// spelling — `"<indexGeneration>:<htmlGeneration|none>"` (see
// `buildEntryHtmlEtag`). For a member that holds a rendering this matches the
// server's pure-html ETag exactly, so an unchanged rendering returns `304`.
// The server folds a realm-info hash — which the client can't reconstruct —
// into an ITEM-bearing response's validator, so those never match: a member
// with no rendering (the item fallback) always refetches, which is exactly
// the upgrade a prerender_html event should pick up, and an `html,item`
// fieldset's members refetch on every qualifying event (`adoptFresh` keeps
// their row identity when the content comes back unchanged).
function memberValidator(member: SearchEntry): string {
  let indexSegment = member.indexGeneration ?? 0;
  let htmlSegment =
    member.htmlGeneration !== undefined
      ? String(member.htmlGeneration)
      : 'none';
  return `"${indexSegment}:${htmlSegment}"`;
}

// The one host live-search resource: issues the `entry` wire query
// through `StoreService.searchEntries`, subscribes to each searched realm,
// and re-runs on incremental index events with a per-realm partial refresh.
// Realms ride in the query's `realms` member; omitted, every available realm
// is searched.
//
// Create exactly once per owner — a class field or a one-time assignment,
// never inside a getter or during render. Every call builds an independent
// resource with its own realm subscriptions and fetches; per-render calls
// pile up live instances on the parent until the parent is destroyed. Vary
// the search through the `getQuery` thunk (it is re-read reactively), not by
// constructing new resources.
export function getSearchEntriesResource(
  parent: object,
  getQuery: () => SearchEntryWireQuery | undefined,
  opts?: {
    // Set by the card-facing `searchResultsComponent` surface: scope a no-realm
    // search to `getDefaultRealm` instead of every readable realm. Host-owned
    // callers leave these unset and keep the all-realms default.
    cardInitiated?: boolean;
    getDefaultRealm?: () => string | undefined;
    refreshOn?: (event: RealmEventContent) => boolean;
    refreshPromptly?: boolean;
  },
) {
  return SearchEntriesResource.from(parent, () => ({
    named: {
      query: getQuery(),
      cardInitiated: opts?.cardInitiated,
      getDefaultRealm: opts?.getDefaultRealm,
      refreshOn: opts?.refreshOn,
      refreshPromptly: opts?.refreshPromptly,
    },
  })) as SearchEntriesResource;
}
