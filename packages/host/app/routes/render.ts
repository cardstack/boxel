import type Controller from '@ember/controller';
import { registerDestructor } from '@ember/destroyable';
import { action } from '@ember/object';
import Route from '@ember/routing/route';
import type RouterService from '@ember/routing/router-service';
import type Transition from '@ember/routing/transition';
import { join, schedule, scheduleOnce } from '@ember/runloop';
import { service } from '@ember/service';

import { isTesting } from '@embroider/macros';

import { on as onRSVP, off as offRSVP } from 'rsvp';

import { TrackedMap } from 'tracked-built-ins';

import {
  beginRuntimeDependencyTrackingSession,
  computeContentHash,
  endRuntimeDependencyTrackingSession,
  activeRuntimeDependencyTrackingSessionKey,
  formattedError,
  loadCardDef,
  snapshotRuntimeDependencies,
  capturesMetaFromRoster,
  SupportedMimeType,
  isCardError,
  isJsonContentType,
  rri,
  unixTime,
  type CardErrorsJSONAPI,
  type CardSourceVisitArgs,
  type DeclaredCaptureRoster,
  type LooseSingleCardDocument,
  type RealmIdentifier,
  type RenderError,
  type CapturesMeta,
  parseRenderRouteOptions,
  serializeRenderRouteOptions,
  startTemplateSearchResults,
  logger as runtimeLogger,
  type BuildModelDiagnostics,
  type BuildModelStagesMs,
  type ModuleEvaluation,
  type StoreSettleWait,
  type RenderSettleReport,
} from '@cardstack/runtime-common';
import { Deferred } from '@cardstack/runtime-common/deferred';
import {
  CardError,
  coerceErrorMessage,
  isGatewayFailureStatus,
  serializableError,
} from '@cardstack/runtime-common/error';

import {
  windowErrorHandler,
  errorJsonApiToErrorEntry,
  isBenignResizeObserverError,
} from '../lib/window-error-handler';
import { createAuthErrorGuard } from '../utils/auth-error-guard';
import {
  lastAttemptedRenderCardId,
  recordAttemptedRenderCardId,
} from '../utils/register-boxel-transition';
import { runDomDesyncCheck } from '../utils/render-desync-detector';
import {
  newHistoryEntries,
  newLoadEntries,
  pruneTimingEntries,
  pruneTimingPaths,
  roundMs,
} from '../utils/render-diagnostics';
import {
  RenderCardTypeTracker,
  deriveCardTypeFromDoc,
  withCardType,
  coerceRenderError,
  normalizeRenderError,
} from '../utils/render-error';
import {
  enableRenderTimerStub,
  beginTimerBlock,
  appendRenderTimerSummaryToStack,
  resetRenderTimerStats,
  scheduleNativeTimeout,
} from '../utils/render-timer-stub';

import type CardService from '../services/card-service';
import type HostRouteLinksService from '../services/host-route-links';
import type LoaderService from '../services/loader-service';
import type NetworkService from '../services/network';
import type RealmService from '../services/realm';
import type RealmServerService from '../services/realm-server';
import type RenderErrorStateService from '../services/render-error-state';
import type RenderStoreService from '../services/render-store';
import type StoreService from '../services/store';
import type { CardDef, QueryLoadMeta } from '@cardstack/base/card-api';

type RenderStatus = 'loading' | 'ready' | 'error' | 'unusable';

export type Model = {
  instance?: CardDef;
  nonce: string;
  cardId: string;
  renderOptions: ReturnType<typeof parseRenderRouteOptions>;
  capturedDeps?: string[];
  // The content hash of the stored source this build read to hydrate
  // `instance`. The render.meta route reports it onward, the indexer persists it
  // as `boxel_index.source_content_hash`, and the card+json GET serves it as
  // `meta.version` — the base a client's next write is computed against.
  //
  // Taken here because this is the read the served document comes from. The
  // worker's own read of the same file, earlier in the visit, is a separate
  // `card+source` GET that can be answered by a different realm-server replica,
  // so a hash from there can describe bytes this build never saw.
  //
  // Absent on the file-extract and file-render branches, which read no card
  // source.
  sourceContentHash?: string;
  // The model build's own timing breakdown, bounded and rounded for
  // persistence. A model is built once per visit and shared by every child
  // route step in it, so this rides the model rather than any one step: the
  // render.meta route folds it into the payload the indexer persists. Absent
  // on the trivial models the file-extract and file-render branches return —
  // neither runs the stages this measures.
  buildModelDiagnostics?: BuildModelDiagnostics;
  readonly status: RenderStatus;
  readonly ready: boolean;
  readyPromise: Promise<void>;
};

type ModelState = {
  state: TrackedMap<string, unknown>;
  readyDeferred: Deferred<void>;
  isReady: boolean;
  readyWatchdogStarted?: boolean;
};

const renderReadyLogger = runtimeLogger('render-ready');
const READY_SETTLE_MAX_PASSES = 20;
const READY_SETTLE_REQUIRED_STABLE_PASSES = 2;
const SETTLE_LOG_PRECISION = 1;

// What the card branch needs to build a model, once a stash has been validated
// and parsed: the same three values the `card+source` GET otherwise supplies.
interface StashedCardSource {
  realmURL: string;
  lastModified: Date;
  doc: LooseSingleCardDocument;
  sourceContentHash: string;
}

export default class RenderRoute extends Route<Model> {
  @service('render-store') declare store: RenderStoreService;
  // The interactive store also serves renders: `getCard` / `getCards` are
  // handed to every rendered card through `@context`, and those resources
  // inject this one rather than the render store. It therefore holds
  // instances across a scope boundary the same way, and has to be told about
  // it the same way.
  @service('store') declare private cardContextStore: StoreService;
  @service declare router: RouterService;
  @service declare private cardService: CardService;
  @service declare private hostRouteLinks: HostRouteLinksService;
  @service declare loaderService: LoaderService;
  @service declare realm: RealmService;
  @service declare realmServer: RealmServerService;
  @service declare private network: NetworkService;
  @service declare renderErrorState: RenderErrorStateService;

  private currentTransition: Transition | undefined;
  private lastStoreResetKey: string | undefined;
  private renderBaseParams: [string, string, string] | undefined;
  // The card id of the most recent transition into this route, recorded at
  // beforeModel entry — the error-path fallback of last resort for deps
  // derivation (see beforeModel).
  #lastAttemptedCardId: string | undefined;
  // The nonce of the most recent transition into this route, recorded with
  // #lastAttemptedCardId. Undefined when the transition does not carry one.
  #lastAttemptedNonce: string | undefined;
  // The runtime dependency tracking session this route's model hook began,
  // and the visit (card id + nonce) it records. The tracker is module-global
  // and keeps a session's dependencies until another session begins, so an
  // error takes the tracker's contents as its own only while that session is
  // still the live one and belongs to the visit that failed (see
  // #appendRuntimeDeps).
  #runtimeDepsSession:
    | { key: string; cardId: string; nonce: string }
    | undefined;
  private lastRenderErrorSignature: string | undefined;
  #windowListenersAttached = false;
  // The loader service's replacement count as this route's previous visit
  // left it. Kept on the route rather than the window, so it lives exactly
  // as long as the loader service whose count it is.
  #replacementsAtPreviousVisit: number | undefined;
  #cardTypeTracker = new RenderCardTypeTracker();
  #modelStates = new Map<Model, ModelState>();
  #pendingReadyModels = new Set<Model>();
  #modelPromises = new Map<string, Promise<Model>>();
  // Stage buckets of the model build currently in progress. Held on the
  // route rather than only on the model so the timeout capture can read the
  // stages that completed before the stall — a model that never resolves
  // never reaches a child route to report through.
  #buildModelMs: BuildModelStagesMs | undefined;
  // The same build's live per-field hydration collector. A stall inside the
  // `hydrate` stage is exactly the case where the stage bucket never closes,
  // so the fields collected up to the stall are what names the field the
  // deserialization is stuck on.
  #hydrateFieldsMs: Record<string, number> | undefined;
  #authGuard = createAuthErrorGuard();
  #restoreRenderTimers: (() => void) | undefined;
  #releaseTimerBlock: (() => void) | undefined;
  #handleUnhandledError = (error: any) => {
    if (
      error?.name === 'TransitionAborted' ||
      error?.code === 'TRANSITION_ABORTED'
    ) {
      return;
    }
    error = this.#authGuard.sessionExpiredError ?? error;
    this.#markPrerenderUnusable(error);
    this.#setAllModelStatuses('unusable');
    this.handleRenderError(error);
  };

  errorHandler = (event: Event) => {
    if (this.isDestroying || this.isDestroyed) {
      return;
    }
    if (isBenignResizeObserverError(event)) {
      return;
    }
    let sessionExpiredError = this.#authGuard.sessionExpiredError;
    if (sessionExpiredError) {
      event.preventDefault();
      event = new CustomEvent(event.type, {
        detail: { reason: sessionExpiredError },
      });
    }
    let elements = this.#ensurePrerenderElements();
    windowErrorHandler({
      event,
      setStatusToUnusable: () => {
        if (elements.container) {
          elements.container.dataset.prerenderStatus = 'unusable';
        }
      },
      setError: (error) =>
        this.#writePrerenderError(elements.errorElement, error),
      currentURL: this.router.currentURL,
      fallbackDeps: this.#windowErrorFallbackDeps(),
    });
    this.#setAllModelStatuses('unusable');
    if (isTesting()) {
      (globalThis as any).__boxelRenderContext = undefined;
    }
  };

  deactivate() {
    if (isTesting()) {
      (globalThis as any).__boxelRenderContext = undefined;
    }
    // Drop any pending `_federated-search` in-flight entries the
    // render-context coalescer accumulated during this visit. Entries
    // self-clear on settle, but a deactivate while one is still
    // in-flight could otherwise let a same-key caller arriving in the
    // next render coalesce onto a promise belonging to the previous
    // visit. The window is small (typically <1s per search) but the
    // cost of an explicit clear is also small.
    this.store.clearInFlightSearch();
    // The resolved-doc search cache is INTENTIONALLY NOT cleared
    // here. A single render scope covers many cards in the same
    // prerender tab — each card navigation activates and deactivates
    // this route, but all those visits share one scope, which names a
    // view of the consuming realm no commit has moved. Cached entries
    // from earlier renders in the scope are the entire point; dropping
    // them per-render would defeat the cache. Cross-scope invalidation
    // is handled by `fetchSearchDoc`'s entry-time scope-change clear
    // (and by `resetState` on harder resets).
    (globalThis as any).__renderModel = undefined;
    (globalThis as any).__boxelRenderCapturedDeps = undefined;
    (globalThis as any).__docsInFlight = undefined;
    (globalThis as any).__boxelRenderStage = undefined;
    // CS-10872: also tear down the stage setter + timestamp. Without
    // this, an in-flight task that fires after deactivate (e.g. a
    // straggler promise) could resume stage writes against the next
    // render's timeline and confuse a subsequent timeout capture.
    (globalThis as any).__boxelSetRenderStage = undefined;
    (globalThis as any).__boxelRenderStageSetAt = undefined;
    (globalThis as any).__boxelRenderDiagnostics = undefined;
    (globalThis as any).__waitForRenderLoadStability = undefined;
    this.#detachWindowErrorListeners();
    this.#removeCreatedPrerenderElements();
    this.lastStoreResetKey = undefined;
    this.renderBaseParams = undefined;
    this.#buildModelMs = undefined;
    this.#hydrateFieldsMs = undefined;
    this.#lastAttemptedCardId = undefined;
    this.lastRenderErrorSignature = undefined;
    this.renderErrorState.clear();
    this.#modelStates.clear();
    this.#pendingReadyModels.clear();
    this.#modelPromises.clear();
    // The cards a visit loaded stay for the next one, and so do the results of
    // their query fields. A visit that lost its session leaves results that
    // are missing rows, which the next visit would read without searching.
    if (this.#authGuard.sessionExpiredError) {
      this.store.resetCache();
      this.cardContextStore.resetCache();
    }
    this.#authGuard.unregister();
    this.#cardTypeTracker.clear();
    this.#restoreRenderTimers?.();
    this.#restoreRenderTimers = undefined;
    this.#releaseTimerBlock?.();
    this.#releaseTimerBlock = undefined;
    this.#lastAttemptedNonce = undefined;
    this.#runtimeDepsSession = undefined;
    endRuntimeDependencyTrackingSession();
  }

  async beforeModel(transition: Transition) {
    // Stash the card id this transition is trying to render before anything
    // can throw. A pre-model failure has no model state and may surface
    // through the window unhandledrejection listener with no transition at
    // all; on a page whose URL is not a render path (a standby page mid
    // in-app transition) this stash is then the only surviving record of
    // which card the error doc's deps must name.
    let attemptedCardId =
      this.#transitionCardId(transition) ??
      this.#renderParamsId() ??
      lastAttemptedRenderCardId();
    if (attemptedCardId) {
      this.#lastAttemptedCardId = attemptedCardId;
    }
    this.#lastAttemptedNonce = this.#transitionNonce(transition);
    await super.beforeModel?.(transition);
    resetRenderTimerStats();
    if (!isTesting()) {
      // tests have their own way of dealing with window level errors in card-prerender.gts
      this.#attachWindowErrorListeners();
      this.realm.restoreSessionsFromStorage({ startingVisit: true });
    }

    // activate() doesn't run early enough for this to be set before the model()
    // hook is run
    (globalThis as any).__boxelRenderContext = true;
    // A render is never a headless command. The command route raises
    // `__boxelHeadlessCommand` and drops it in its own teardown, but a
    // transition runs the entering route's model hooks before the departing
    // route's exit hooks — so a tab arriving here from the command route
    // still carries the flag through this render's model hook. Clearing it
    // keeps a render's writes from being marked for deferred indexing, and
    // keeps a card that writes while rendering on the store's drop path
    // rather than its report-a-stuck-command path.
    (globalThis as any).__boxelHeadlessCommand = undefined;
    this.#registerGlobalsDestructor();
    this.#authGuard.register();
    if (!isTesting()) {
      await this.store.ensureSetupComplete();
      this.#restoreRenderTimers = enableRenderTimerStub();
      this.#releaseTimerBlock = beginTimerBlock();
      // Mark this app as the dedicated prerender app for its whole lifetime.
      // Persistence must be blocked for EVERY store here (see
      // renderContextBlocksPersistence): a write from the prerender deadlocks
      // the from-scratch index — the render holds the sole worker while the
      // write takes the realm write lock and awaits a reindex that needs that
      // worker. Never set under isTesting(): host tests run in-browser index
      // renders alongside an interactive app whose saves must keep working.
      (globalThis as any).__boxelPrerenderApp = true;
    }
  }

  async model(
    { id, nonce, options }: { id: string; nonce: string; options?: string },
    transition: Transition,
  ) {
    this.lastRenderErrorSignature = undefined;
    this.renderErrorState.clear();
    this.currentTransition = transition;
    let parsedOptions = parseRenderRouteOptions(options);
    this.#authGuard.failOnRefusedData(!parsedOptions.asAnonymousVisitor);
    let canonicalOptions = serializeRenderRouteOptions(parsedOptions);
    this.#setupTransitionHelper(id, nonce, canonicalOptions);
    // Stamp the "consuming realm" — the realm that owns the card being
    // rendered — onto a global the store-service's federated-search
    // wrapper reads. The realm-server's job-scoped search cache pairs
    // this with `x-boxel-job-id` to gate same-realm-only caching:
    // cross-realm reads bypass the cache because peer realms can swap
    // independently.
    try {
      let consumingRealm = this.realm.realmOf(new URL(id));
      (
        globalThis as unknown as { __boxelConsumingRealm?: string }
      ).__boxelConsumingRealm = consumingRealm
        ? String(consumingRealm)
        : undefined;
    } catch {
      (
        globalThis as unknown as { __boxelConsumingRealm?: string }
      ).__boxelConsumingRealm = undefined;
    }
    // CS-10872: render-stage breadcrumb. `model()` running means we
    // made it past route setup and are about to build the render
    // model. Each long-running stage below updates this slot so the
    // prerender's render-timeout error document can answer "where
    // was the render when it stalled?".
    (globalThis as any).__boxelRenderStage = 'model:start';
    (globalThis as any).__boxelRenderStageSetAt = Date.now();
    // CS-10872: every `__boxelRenderStage = X` write should also bump
    // `__boxelRenderStageSetAt` so the timeout capture can report
    // `stageAgeMs`. The setter wrapper below is the single place
    // that enforces it; callers write via `__boxelSetRenderStage`.
    (globalThis as any).__boxelSetRenderStage = (stage: string) => {
      (globalThis as any).__boxelRenderStage = stage;
      (globalThis as any).__boxelRenderStageSetAt = Date.now();
    };
    // this is a tool for our prerenderer to understand if a timed out render is salvageable
    (globalThis as any).__docsInFlight = () =>
      this.store.cardDocsInFlight.length +
      this.store.fileMetaDocsInFlight.length;
    // CS-10872: structured diagnostics hook preferred by the
    // prerender's render-timeout capture path. Returns URL lists,
    // in-flight module imports, in-flight query-field loads and the
    // current stage so operators can tell loader-stall from query-
    // stall from render-stall without reverse-engineering the DOM.
    (globalThis as any).__boxelRenderDiagnostics = () => {
      let loader = this.loaderService.loader;
      let storeService = this.store as unknown as {
        cardDocsInFlight: string[];
        fileMetaDocsInFlight: string[];
        queryLoadsInFlight?: () => Array<Record<string, unknown>>;
        cardDocLoadsInFlight?: () => Array<{ url: string; ageMs: number }>;
        fileMetaDocLoadsInFlight?: () => Array<{ url: string; ageMs: number }>;
        recentCardDocLoads?: () => Array<{ url: string; ms: number }>;
        recentFileMetaLoads?: () => Array<{ url: string; ms: number }>;
        recentQueryLoads?: () => Array<Record<string, unknown>>;
      };
      let stage = (globalThis as any).__boxelRenderStage ?? null;
      let stageSetAt = (globalThis as any).__boxelRenderStageSetAt ?? null;
      let stageAgeMs =
        typeof stageSetAt === 'number' ? Date.now() - stageSetAt : null;
      let loaderAny = loader as unknown as {
        inFlightModuleImports?: string[];
        currentlyEvaluatingModule?: string | null;
        recentModuleEvaluations?: Array<{ url: string; ms: number }>;
      };
      return {
        renderStage: stage,
        stageAgeMs,
        // The stages the model build finished. A stall leaves the stage it
        // is in absent, and `renderStage` / `stageAgeMs` name that one — so
        // the two together account for the whole build.
        buildModelMs: this.#buildModelMs ?? {},
        // Pruned on read: the collector is unbounded while the build runs,
        // and a wedged page's diagnostic payload has to stay small.
        hydrateFieldsMs: pruneTimingPaths(this.#hydrateFieldsMs ?? {}) ?? {},
        currentId: id,
        currentNonce: nonce,
        cardDocsInFlight: storeService.cardDocsInFlight ?? [],
        fileMetaDocsInFlight: storeService.fileMetaDocsInFlight ?? [],
        cardDocLoadsInFlight: storeService.cardDocLoadsInFlight?.() ?? [],
        fileMetaDocLoadsInFlight:
          storeService.fileMetaDocLoadsInFlight?.() ?? [],
        recentCardDocLoads: storeService.recentCardDocLoads?.() ?? [],
        recentFileMetaLoads: storeService.recentFileMetaLoads?.() ?? [],
        inFlightModuleImports: loaderAny?.inFlightModuleImports ?? [],
        currentlyEvaluatingModule: loaderAny?.currentlyEvaluatingModule ?? null,
        recentModuleEvaluations: loaderAny?.recentModuleEvaluations ?? [],
        queryLoadsInFlight: storeService.queryLoadsInFlight?.() ?? [],
        recentQueryLoads: storeService.recentQueryLoads?.() ?? [],
      };
    };
    // Resolves with the loop's settle report, which the prerender server
    // records on the step it settled; undefined when an auth error ended the
    // wait.
    (globalThis as any).__waitForRenderLoadStability = async (): Promise<
      RenderSettleReport | undefined
    > => {
      try {
        return await this.#authGuard.race(() =>
          this.#waitForRenderLoadStability(this.#normalizeCardId(id)),
        );
      } catch (error) {
        if (this.#authGuard.isAuthError(error)) {
          this.#processRenderError(error);
          return undefined;
        }
        throw error;
      }
    };
    let key = `${id}|${nonce}|${canonicalOptions}`;
    let existing = this.#modelPromises.get(key);
    if (existing) {
      return await existing;
    }
    this.#runtimeDepsSession = {
      key,
      cardId: this.#normalizeCardId(id),
      nonce,
    };
    beginRuntimeDependencyTrackingSession({
      sessionKey: key,
      // Canonicalized to the same form the tracked consumers carry. The route's
      // `id` arrives URL-shaped, while the instance ids card-api records as
      // consumers are canonical — and root exclusion is a string comparison, so
      // a root in the other spelling fails to exclude itself and the rendered
      // row is emitted as its own dependency.
      rootURL: this.network.virtualNetwork.unresolveURL(id),
      // A fused index render (cardRender + fileExtract in one pass) hydrates
      // the card, so its session root is the instance; the file extract it
      // performs runs in its own session (see the render.meta route).
      rootKind:
        !parsedOptions.cardRender &&
        (parsedOptions.fileExtract || parsedOptions.fileRender)
          ? 'file'
          : 'instance',
    });

    // the window.boxelTransitionTo() function helper first normalizes the base
    // params by transitioning the router back to 'render' before it goes on to
    // 'render.html', 'render.meta', etc. That’s why you see the /render model
    // hook fire twice per prerender step: every format capture goes through a
    // parent transition (render), then to the actual child route, so the parent
    // model executes twice per prerender, hence the need to share the work.
    let promise = this.#buildModel({ id, nonce }, parsedOptions);
    this.#modelPromises.set(key, promise);
    return await promise;
  }

  async #buildModel(
    { id, nonce }: { id: string; nonce: string },
    parsedOptions: ReturnType<typeof parseRenderRouteOptions>,
  ): Promise<Model> {
    // Reset before any await so a reader can never see a previous card's
    // settle-time snapshot; #settleModelAfterRender repopulates it.
    (globalThis as any).__boxelRenderCapturedDeps = undefined;
    (globalThis as any).__boxelRenderRefreshCapturedDeps = undefined;
    // Same reason for the links that don't resolve: the record the visit
    // reads after the format renders holds this card's links alone.
    this.hostRouteLinks.startUnresolvedLinkRecord();
    // And for the cards a search in its template returns.
    startTemplateSearchResults();
    // Same reason: a stale bucket set from the previous card must not be
    // readable as this build's. The trivial file branches below return
    // before any stage runs, so they leave this empty.
    this.#buildModelMs = {};
    this.#hydrateFieldsMs = undefined;
    // Bind the stores to this visit's render scope before anything is fetched
    // or hydrated. A tab serves visits from many scopes and holds the
    // instances they loaded, and a resident link target is handed to
    // deserialization without a freshness check — so a render whose targets
    // are all resident performs no load at all, and a load is the only other
    // place a store learns the scope moved on. Observing here is what keeps an
    // owner in this scope from reducing over a copy the last one left behind,
    // and doing it first means no straggler from an abandoned render can drop
    // residency midway through the render that follows it.
    this.store.observeIndexingJob();
    this.cardContextStore.observeIndexingJob();
    // Which synchronization dropped this tab's loader, for the row's
    // diagnostics. A dropped loader is the difference between a build that
    // evaluates the whole module graph and one that evaluates nothing, so a
    // reader looking at `moduleEvaluationCount` needs to know whether this
    // visit caused it.
    let loaderResetReason: BuildModelDiagnostics['loaderResetReason'];
    let loaderReplacedBy: string | undefined;

    // The render route is not the only thing that replaces this tab's loader:
    // the module route keeps its own epoch series, and anything else holding
    // the loader service can reset it too. Compared against the replacement
    // count this route left behind on its previous visit, so a graph emptied
    // between two visits is named on the visit that pays to rebuild it.
    let replacedBetweenVisits =
      this.#replacementsAtPreviousVisit !== undefined &&
      this.#replacementsAtPreviousVisit !== this.loaderService.replacementCount;
    if (replacedBetweenVisits) {
      loaderReplacedBy = this.loaderService.lastReplacementReason;
    }

    // Loader-epoch synchronization: indexing renders thread the realm's
    // loader epoch (re-minted whenever an index pass invalidates executable
    // modules — see RealmGenerationsTable.loader_epoch). When it differs
    // from the epoch this tab last cleared for — in either direction; a
    // mismatch means this loader belongs to a different module timeline —
    // reset the loader and the store, then record it. This clears each tab
    // exactly once per module change no matter how many tabs serve the
    // pass, and instance-only passes (whose epoch is unchanged) keep the
    // loader warm. Held per tab, unkeyed: the visits that thread an epoch
    // are realm-affine, so one tab only ever sees one realm's epochs.
    if (parsedOptions.loaderEpoch !== undefined) {
      let held = (globalThis as any).__boxelLoaderEpoch as string | undefined;
      if (held !== parsedOptions.loaderEpoch) {
        this.loaderService.resetLoader({
          clearFetchCache: true,
          reason: 'render-route loader epoch changed',
        });
        this.store.resetCache();
        (globalThis as any).__boxelLoaderEpoch = parsedOptions.loaderEpoch;
        // Which of the two the row should name is a question about blame,
        // not about whether the graph was warm — it always is. A pooled tab
        // boots the host app before it serves anything, so the loader has
        // evaluated modules by the time any visit arrives, and a reset always
        // discards something.
        //
        // An absent held epoch means this tab had never synchronized to this
        // realm's epoch series: the discard is the price of where the pool ran
        // the pass, and the pass did nothing to earn it. A held epoch that
        // moved means the series advanced, so an executable changed and the
        // discard follows from that change.
        loaderResetReason = held === undefined ? 'firstEpoch' : 'loaderEpoch';
      }
    }
    if (parsedOptions.clearCache) {
      // Never overwrites: the two fire together on the first visit of a pass
      // that invalidated an executable, because the condition that mints a
      // fresh epoch is the condition that arms the flag. The epoch block
      // above already named the reset that reached every other tab serving
      // that pass, or named the cold tab that had no graph for any of this
      // to be about, and either is the more specific reading.
      loaderResetReason ??= 'clearCache';
      this.loaderService.resetLoader({
        clearFetchCache: true,
        reason: 'render-route clearCache',
      });
      this.#resetStoreOnce(id, nonce);
    }
    // A reset this visit made above would have emptied the graph anyway, so
    // its own reason is the more specific one. Recorded after those resets, so
    // the next visit compares against the loader this one builds on.
    if (replacedBetweenVisits) {
      loaderResetReason ??= 'betweenVisits';
    }
    this.#replacementsAtPreviousVisit = this.loaderService.replacementCount;
    // The store half on its own. An index pass sends this on its first render
    // whether or not it changed a module, because a pass must never be handed
    // an instance, a cached document, or a local-id pairing another pass left
    // resident on this tab — and the render scope that would otherwise move
    // that boundary (`store.observeIndexingJob` above) is only tagged onto
    // visits by the out-of-process prerender server, so an in-browser index
    // pass has nothing else that moves it.
    if (parsedOptions.resetStore) {
      this.#resetStoreOnce(id, nonce);
    }
    // A fused index render carries both `fileExtract` and `cardRender`; the
    // card branch below serves it (hydration + settle) and the render.meta
    // route performs the extract against the hydrated model's file. Only a
    // fileExtract-only render gets this trivial model.
    if (parsedOptions.fileExtract && !parsedOptions.cardRender) {
      let state = new TrackedMap<string, unknown>();
      state.set('status', 'ready');
      let readyDeferred = new Deferred<void>();
      readyDeferred.fulfill();
      let model: Model = {
        instance: undefined,
        nonce,
        cardId: id,
        renderOptions: parsedOptions,
        get status(): RenderStatus {
          return (state.get('status') as RenderStatus) ?? 'loading';
        },
        get ready(): boolean {
          return (state.get('status') as RenderStatus) === 'ready';
        },
        readyPromise: readyDeferred.promise,
      };
      this.#modelStates.set(model, {
        state,
        readyDeferred,
        isReady: true,
      });
      (globalThis as any).__renderModel = model;
      this.currentTransition = undefined;
      return model;
    }
    if (parsedOptions.fileRender) {
      let fileRenderData = (globalThis as any).__boxelFileRenderData as
        | {
            resource: any;
            fileDefCodeRef: { module: string; name: string };
            // The visit's realm, stashed by the prerender server alongside
            // the file data — a file render has no response header to learn
            // its realm from the way the card branch does.
            realmURL?: string;
          }
        | undefined;
      if (!fileRenderData) {
        throw new Error('fileRender mode requires __boxelFileRenderData');
      }
      let { resource } = fileRenderData;
      // The file-half twin of the card branch's declaration-derived
      // `meta.captures` injection below (`declarationCapturesMeta`):
      // the FileDef family's declared roster asserts each slot's durable URL
      // so the file's own prerendered formats can embed it on the very first
      // pass, before that pass's captures persist.
      let fileCapturesMeta = await this.fileDeclarationCapturesMeta(
        fileRenderData.fileDefCodeRef,
        resource,
        fileRenderData.realmURL,
      );
      if (fileCapturesMeta) {
        resource = {
          ...resource,
          meta: { ...resource.meta, captures: fileCapturesMeta },
        };
      }
      let doc = { data: resource };
      let instance = (await this.store.addFileMeta(
        resource,
        doc,
        resource.id
          ? this.network.virtualNetwork.toURL(resource.id)
          : undefined,
      )) as unknown as CardDef;

      let state = new TrackedMap<string, unknown>();
      state.set('status', 'ready');
      let readyDeferred = new Deferred<void>();
      readyDeferred.fulfill();
      let model: Model = {
        instance,
        nonce,
        cardId: id,
        renderOptions: parsedOptions,
        get status(): RenderStatus {
          return (state.get('status') as RenderStatus) ?? 'loading';
        },
        get ready(): boolean {
          return (state.get('status') as RenderStatus) === 'ready';
        },
        readyPromise: readyDeferred.promise,
      };
      this.#modelStates.set(model, {
        state,
        readyDeferred,
        isReady: true,
      });
      (globalThis as any).__renderModel = model;
      this.currentTransition = undefined;
      return model;
    }
    // This is for host tests
    (globalThis as any).__renderModel = undefined;

    // Stage stamping for `buildModelMs`. Each `enterStage` closes the
    // previous stage's bucket and opens the next at the same boundary the
    // `renderStage` breadcrumb already marks — so a successful visit
    // accounts for the model build that its route-step bucket
    // (`indexRoutesMs.card.meta`, or `renderFormatsMs.card.isolated` on a
    // fused visit) otherwise absorbs whole. A stage that throws or stalls
    // never closes, which is what leaves it absent for the timeout path to
    // name via `renderStage`.
    // The local owns the object and the field aliases it, rather than the
    // other way round: a build stamps the buckets it created, so a second
    // build starting on this tab takes over what the timeout path reads
    // without either build writing into the other's numbers.
    let buildModelMs: BuildModelStagesMs = {};
    this.#buildModelMs = buildModelMs;
    let openStage: keyof BuildModelStagesMs | undefined;
    let openedAt = 0;
    let closeStage = () => {
      if (openStage) {
        buildModelMs[openStage] = roundMs(performance.now() - openedAt);
        openStage = undefined;
      }
    };
    let enterStage = (breadcrumb: string, stage: keyof BuildModelStagesMs) => {
      closeStage();
      openStage = stage;
      openedAt = performance.now();
      (globalThis as any).__boxelSetRenderStage?.(breadcrumb);
    };
    // Module evaluations are attributed to the build by diffing the Loader's
    // rolling history across it. Snapshotted here rather than at the top of
    // the method so a loader reset above (epoch change, clearCache) isn't
    // read as this build having evaluated the whole graph twice.
    // The slowest-N history saturates over a loader's life, so a later card
    // in a job can evaluate modules that never enter it. The monotonic
    // totals are snapshotted alongside it so the row can say an evaluation
    // happened even when the itemized list comes back empty.
    let loader = this.loaderService.loader;
    let moduleEvaluationsBefore = loader.recentModuleEvaluations;
    let moduleTotalsBefore = loader.moduleEvaluationTotals;
    // Filled in place by `store.add` below; keyed by dotted field path.
    let hydrateFieldsMs: Record<string, number> = {};
    this.#hydrateFieldsMs = hydrateFieldsMs;

    enterStage('buildModel:fetching-source', 'fetchSource');
    let realmURL: string;
    let lastModified: Date;
    let doc: LooseSingleCardDocument | CardErrorsJSONAPI;
    // The fingerprint of the stored source this build reads, whichever arm
    // supplies it. Persisted as `boxel_index.source_content_hash` and served as
    // `meta.version`, so both arms have to produce the same value for the same
    // file — the one `computeContentHash` gives for the bytes on disk.
    let sourceContentHash: string;
    let cardSourceFrom: BuildModelDiagnostics['cardSourceFrom'];
    let stashedSource = this.#stashedCardSource(id);
    if (stashedSource) {
      // An indexing visit whose caller already read these bytes. Building from
      // them rather than fetching them again is what keeps one indexing pass
      // from reading a card's stored source twice — and the second read is the
      // one that crosses the public balancer, so it is also the one that can
      // answer with something other than the card.
      ({ realmURL, lastModified, doc, sourceContentHash } = stashedSource);
      cardSourceFrom = 'stash';
    } else {
      cardSourceFrom = 'fetch';
      let response: Response;
      try {
        response = await this.#authGuard.race(() =>
          this.#fetchCardSourceWithGatewayRetry(id),
        );
      } catch (err: any) {
        if (this.#authGuard.isAuthError(err)) {
          this.#processRenderError(err);
          throw err;
        }
        throw err;
      }

      // Guard the parse. This is the document-loading path the CS-12966
      // incident ran through: the render fetches the card's own document
      // through the public balancer, and when that comes back a gateway error
      // the body is the balancer's HTML error page, not a card document.
      // Parsing it as one failed, and that parse failure was latched as the
      // card's render verdict — one 502 that lasted milliseconds served 500 to
      // every reader for days. A balancer 5xx, or any body that is not the JSON
      // the request asked for, is a statement about the network rather than the
      // card: surface it as a gateway failure the prerender server classifies
      // and the write site withholds, instead of letting `response.json()`
      // throw on the HTML.
      let contentType = response.headers.get('content-type');
      if (
        isGatewayFailureStatus(response.status) ||
        !isJsonContentType(contentType)
      ) {
        throw this.#gatewayFailureError(id, { response, contentType });
      }

      realmURL = response.headers.get('x-boxel-realm-url')!;
      lastModified = new Date(response.headers.get('last-modified')!);
      // Fingerprinted as bytes, before anything decodes them. A decode is not
      // the identity: `response.text()` performs a WHATWG UTF-8 decode, which
      // strips a leading BOM and replaces malformed sequences, while the hash a
      // `baseVersion` is compared against is taken over what the file holds.
      // Hashing the decoded string would give such a card a version that can
      // never match its own base, so every operation on it would report no
      // match and reload — the optimization silently off, for the cards least
      // likely to be noticed. The decode still happens, downstream and only for
      // the parse, where dropping a BOM is what `JSON.parse` requires.
      let sourceBytes = new Uint8Array(await response.arrayBuffer());
      sourceContentHash = computeContentHash(sourceBytes);
      doc = JSON.parse(new TextDecoder().decode(sourceBytes));
    }
    let canonicalId = id.replace(/\.json$/, '');

    let state = new TrackedMap<string, unknown>();
    state.set('status', 'loading');

    // the rendering of the templates is what pulls on the linked fields to load
    // them. before the card templates are rendered there are no in-flight
    // requests for linked fields. so in order to properly wait for the linked
    // fields to load we must first render the /render/html route (preferably
    // the isolated format), and then the store will start tracking the
    // in-flight link requests. after the store settles the prerendered output
    // will be ready to capture. this readyDeferred will let us know when the
    // prerendered output is ready for capture.
    let readyDeferred = new Deferred<void>();
    let modelState: ModelState = {
      state,
      readyDeferred,
      isReady: false,
    };
    let model: Model = {
      instance: undefined as unknown as CardDef,
      nonce,
      cardId: canonicalId,
      renderOptions: parsedOptions,
      sourceContentHash,
      get status(): RenderStatus {
        return (state.get('status') as RenderStatus) ?? 'loading';
      },
      get ready(): boolean {
        return (state.get('status') as RenderStatus) === 'ready';
      },
      readyPromise: readyDeferred.promise,
    };
    this.#modelStates.set(model, modelState);

    let instance: CardDef | undefined;
    let settleWaits: StoreSettleWait[] | undefined;
    try {
      if ('errors' in doc) {
        this.#dispositionModel(model, 'error');
        this.#cardTypeTracker.set({ cardId: canonicalId, nonce }, undefined);
        throw new Error(JSON.stringify(doc.errors[0], null, 2));
      }
      enterStage('buildModel:deriving-type', 'deriveType');
      let { derivedCardType, hydratedInstance } = await this.#authGuard.race(
        async () => {
          let derivedCardType = await deriveCardTypeFromDoc(
            doc,
            id,
            this.loaderService.loader,
          );

          await this.#ensureVisitRealmMeta(realmURL);
          let capturesMeta = await this.declarationCapturesMeta(
            doc,
            canonicalId,
            realmURL,
          );

          let enhancedDoc: LooseSingleCardDocument = {
            ...doc,
            data: {
              ...doc.data,
              id: canonicalId,
              type: 'card',
              meta: {
                ...doc.data.meta,
                // Epoch seconds, as card-api documents `meta.lastModified` and
                // as every card document the realm serves carries it, so a
                // computed field that reads it indexes the value a live read
                // of the card computes.
                lastModified: unixTime(lastModified.getTime()),
                realmURL: realmURL as RealmIdentifier,
                realmInfo: { ...this.realm.info(id) },
                ...(capturesMeta ? { captures: capturesMeta } : {}),
              },
            },
          };

          enterStage('buildModel:hydrating', 'hydrate');
          let hydratedInstance = await this.store.addWithoutPersisting(
            enhancedDoc,
            {
              relativeTo: rri(id),
              realm: realmURL,
              hydrateFieldsMs,
            },
          );
          // What the settle drains is attributed the same way module
          // evaluations are: the store's completed-load histories are
          // rolling and tab-scoped, so snapshot them at the stage boundary
          // and diff after. Hydration's own inline loads are already inside
          // the `hydrate` bucket and its per-field breakdown; what this
          // names is the loads it fired and left for `store.loaded()`.
          let settleLoadsBefore = {
            card: this.store.recentCardDocLoads(),
            file: this.store.recentFileMetaLoads(),
            query: this.store.recentQueryLoads(),
          };
          enterStage('buildModel:store-settle', 'storeSettle');
          await this.store.loaded();
          closeStage();
          settleWaits = this.#settleWaits(settleLoadsBefore);
          return { derivedCardType, hydratedInstance };
        },
      );
      this.#cardTypeTracker.set(
        { cardId: canonicalId, nonce },
        derivedCardType,
      );
      instance = hydratedInstance;
      model.instance = instance;
    } catch (e: any) {
      console.warn(
        `Encountered error when deserializing doc for ${id}: ${e.message}: ${e.responseText}`,
        e?.stack,
      );
      this.#dispositionModel(model, 'error');
      throw e;
    }
    if (instance) {
      model.instance = instance;
    }
    let moduleEvaluationsMs = pruneTimingEntries<ModuleEvaluation>(
      newLoadEntries(moduleEvaluationsBefore, loader.recentModuleEvaluations),
    );
    let prunedHydrateFieldsMs = pruneTimingPaths(hydrateFieldsMs);
    let moduleTotalsAfter = loader.moduleEvaluationTotals;
    let moduleEvaluationCount =
      moduleTotalsAfter.count - moduleTotalsBefore.count;
    // Named in full when there are only a few: a handful of cheap evaluations
    // on a warm tab is the case the floor-pruned list above cannot explain.
    let evaluatedModules =
      moduleEvaluationCount > 0
        ? loader.lastModuleEvaluations(moduleEvaluationCount)
        : undefined;
    model.buildModelDiagnostics = {
      buildModelMs,
      moduleEvaluationCount,
      moduleReEvaluationCount:
        moduleTotalsAfter.reEvaluationCount -
        moduleTotalsBefore.reEvaluationCount,
      ...(evaluatedModules ? { evaluatedModules } : {}),
      moduleEvaluationTotalMs: roundMs(
        moduleTotalsAfter.totalMs - moduleTotalsBefore.totalMs,
      ),
      ...(loaderResetReason ? { loaderResetReason } : {}),
      ...(loaderResetReason === 'betweenVisits' && loaderReplacedBy
        ? { loaderReplacedBy }
        : {}),
      ...(cardSourceFrom ? { cardSourceFrom } : {}),
      ...(moduleEvaluationsMs ? { moduleEvaluationsMs } : {}),
      ...(prunedHydrateFieldsMs
        ? { hydrateFieldsMs: prunedHydrateFieldsMs }
        : {}),
      ...(settleWaits ? { storeSettleWaits: settleWaits } : {}),
    };
    this.#scheduleReady(model);

    // this is to support in-browser rendering, where we actually don't have the
    // ability to lookup the parent route using RouterService.recognizeAndLoad()
    (globalThis as any).__renderModel = model;
    this.currentTransition = undefined;
    return model;
  }

  // The parent `render` route's model hook runs twice per format capture (the
  // transition normalizes through `render` before entering the child route),
  // so a reset keyed on nothing would run twice and throw away what the first
  // one loaded. Keyed on the card + nonce, it runs once per visit.
  #resetStoreOnce(id: string, nonce: string) {
    let resetKey = `${id}:${nonce}`;
    if (this.lastStoreResetKey === resetKey) {
      return;
    }
    this.store.resetCache();
    this.lastStoreResetKey = resetKey;
  }

  // The realm info is fetched from whichever known realm `realmURL` resolves
  // to, which is not always `realmURL`'s own: a known realm whose URL prefixes
  // it answers first. Its fetch then fails naming a realm this render never
  // asked about, so the failure is extended to say which realm the render asked
  // for, which one answered, and which realm the answering one's session was
  // issued for. A session issued for `realmURL` is this realm's own, handed to
  // the ancestor by a registration that went through `knownRealm`; one issued
  // for the answering realm is that realm's own, carried by this visit or left
  // by an earlier one; no session means the tab identified the answering realm
  // without one. The error doc then reads as a resolution fault on its own.
  async #ensureVisitRealmMeta(realmURL: string): Promise<void> {
    try {
      await this.realm.ensureRealmMeta(realmURL);
    } catch (err) {
      let resolved = this.realm.url(realmURL);
      let vn = this.network.virtualNetwork;
      if (
        err instanceof Error &&
        resolved &&
        vn.unresolveURL(resolved) !== vn.unresolveURL(realmURL)
      ) {
        let sessionRealm = this.realm.realms.get(resolved)?.claims?.realm;
        err.message =
          `${err.message} (this render's realm ${realmURL} resolved to the ` +
          `known realm ${resolved}, which ` +
          (sessionRealm
            ? `holds a session issued for ${sessionRealm})`
            : 'holds no session)');
      }
      throw err;
    }
  }

  // What the card branch would otherwise read off its own `card+source` GET,
  // when this render's caller already read those bytes and stashed them on the
  // page (`__boxelCardRenderData`, the card-branch twin of
  // `__boxelFileRenderData`). An indexing visit stashes; an on-demand `/render`
  // of a live card has no read behind it and stashes nothing, so it fetches.
  //
  // Every way the stash can fail to describe this render returns `undefined`
  // and costs only the fetch that would have happened anyway — which is why
  // this validates rather than trusts. The one that matters is the URL: a
  // prerender tab serves many cards, and an unkeyed stash outliving its visit
  // would otherwise build this render's model from another card's document.
  //
  // Nothing upstream can be relied on to have narrowed the input. The runner
  // clears both stashes before each of the renders it drives, but the request
  // boundary admits any string as `source` from any caller, so the checks
  // below — including the shape of what it parses to — are what actually hold
  // the contract.
  #stashedCardSource(id: string): StashedCardSource | undefined {
    let stashed = (globalThis as any).__boxelCardRenderData as
      | (CardSourceVisitArgs & { url: string })
      | undefined;
    if (
      !stashed ||
      typeof stashed.source !== 'string' ||
      typeof stashed.realmURL !== 'string' ||
      typeof stashed.lastModified !== 'number' ||
      typeof stashed.url !== 'string'
    ) {
      return undefined;
    }
    // Both spellings reach this route: an indexing visit names the card
    // instance's file (`…/card-1.json`) while the model is keyed on the
    // instance (`…/card-1`), so both sides are compared stripped — the same
    // normalization `#buildModel` applies to produce `canonicalId`.
    if (stashed.url.replace(/\.json$/, '') !== id.replace(/\.json$/, '')) {
      return undefined;
    }
    let doc: unknown;
    try {
      doc = JSON.parse(stashed.source);
    } catch (err: any) {
      // A stash that cannot be parsed is a statement about the stash, not about
      // the card, and the card is still readable from the realm. Fetching is
      // both the honest answer and the one that cannot make this path worse
      // than the one it replaces.
      console.warn(
        `ignoring unparseable stashed card source for ${id}; fetching instead: ${err?.message}`,
      );
      return undefined;
    }
    // Parsing is not enough: `null`, `42` and `[]` all parse, and the caller
    // goes on to test `'errors' in doc`, which throws on the first two — which
    // would latch a render error on the card, the one outcome this fallback
    // exists to prevent. Admit only something shaped like the document a
    // `card+source` GET returns.
    if (
      typeof doc !== 'object' ||
      doc === null ||
      Array.isArray(doc) ||
      typeof (doc as LooseSingleCardDocument).data !== 'object' ||
      (doc as LooseSingleCardDocument).data === null
    ) {
      console.warn(
        `ignoring stashed card source for ${id} that is not a card document; fetching instead`,
      );
      return undefined;
    }
    return {
      realmURL: stashed.realmURL,
      lastModified: new Date(stashed.lastModified),
      doc: doc as LooseSingleCardDocument,
      // Taken over the stashed source rather than over `doc`, and before the
      // parse above is trusted for anything else. Re-serializing the parsed
      // document would not reproduce the file: key order is whatever the parse
      // produced, and the stored bytes are pretty-printed with a trailing
      // newline, so the hash would be stable, deterministic and permanently
      // unequal to the base it is compared against.
      //
      // The string is the file's text as the visit's reader decoded it, so for
      // any source the realm itself wrote this is the hash of the bytes on
      // disk. A file whose bytes are not the UTF-8 encoding of their own
      // decoding — a BOM, or malformed sequences — can hash differently here
      // than the write path computes, and the effect is that the card reports a
      // version its base never matches: it reloads rather than confirming,
      // which is the safe direction.
      sourceContentHash: computeContentHash(stashed.source),
    };
  }

  // Fetch the card's source document, retrying once when the first attempt
  // fails at or above the gateway layer — a balancer 5xx, or a network-level
  // failure that never produced a response at all. The dominant trigger for
  // CS-12966 was a keep-alive race producing 502s that lasted milliseconds; a
  // single retry would have turned that incident into a non-event, and it is
  // cheaper than any classification of the failure after the fact. An auth
  // failure is never a gateway failure, so it is rethrown untouched and never
  // spends the one retry — the caller's auth handling deals with it.
  async #fetchCardSourceWithGatewayRetry(id: string): Promise<Response> {
    // A card+source read resolves a name with no extension as a file, trying
    // module extensions before `.json`, so a card's bare id answers with a
    // module that shares its path (`Folder/app.gts` beside `Folder/app.json`).
    // The instance is always its `.json` file, so read that.
    let sourceURL = id.endsWith('.json') ? id : `${id}.json`;
    let attempt = () =>
      this.network.authedFetch(sourceURL, {
        method: 'GET',
        headers: {
          Accept: SupportedMimeType.CardSource,
        },
      });
    let response: Response | undefined;
    let networkError: unknown;
    try {
      response = await attempt();
    } catch (err: any) {
      if (this.#authGuard.isAuthError(err)) {
        throw err;
      }
      networkError = err;
    }
    if (!response || response.status >= 500) {
      try {
        return await attempt();
      } catch (err: any) {
        if (this.#authGuard.isAuthError(err)) {
          throw err;
        }
        // Both attempts failed at the network level, so no response document
        // exists to parse: this is unambiguously the network and not the card.
        throw this.#gatewayFailureError(id, {
          networkError: err ?? networkError,
        });
      }
    }
    return response;
  }

  // A render failure attributable to the network between the render and the
  // realm rather than to the card. Carries a gateway status (502/503/504, or a
  // synthesized 502 when a body could not be read as a card document or the
  // fetch never returned) so the prerender server classifies it as
  // unattributable and the write site withholds it — keeping the card's prior
  // good render rather than latching a transient failure as its verdict. Its
  // message names the URL and what actually came back, so an operator reading
  // the row on the paths where withholding does not apply (a first render, no
  // prior content to protect) still sees a diagnosable error.
  #gatewayFailureError(
    id: string,
    opts: {
      response?: Response;
      contentType?: string | null;
      networkError?: unknown;
    },
  ): CardError {
    let status =
      opts.response && isGatewayFailureStatus(opts.response.status)
        ? opts.response.status
        : 502;
    let detail = opts.response
      ? `the balancer answered HTTP ${opts.response.status}${
          opts.contentType ? ` with content type ${opts.contentType}` : ''
        }`
      : `the fetch failed at the network level (${
          (opts.networkError as Error)?.message ?? 'no error message'
        })`;
    let error = new CardError(
      `Gateway or network failure while fetching the card document for ${id}: ${detail}. ` +
        `The render's fetch of the card document went through the public balancer and did not ` +
        `return a card document, so this describes the network rather than the card.`,
      { status },
    );
    // The positive marker the prerender classifier withholds on. Stamped here,
    // where the fetch boundary knows the failure is the network's, so the
    // classifier never has to infer that from the status — a card render can
    // carry a gateway status too (a render timeout is a 504), and only this
    // marker distinguishes the two.
    error.gatewayFailure = true;
    return error;
  }

  // The loads that landed while the model build's settle stage was draining
  // the store, folded into one bounded, slowest-first list. Each of the
  // store's three histories is diffed against the snapshot taken at the
  // stage boundary, so what comes back is this settle's own work and not the
  // tab's. A query load names its owning field where it has one, and its
  // `source` label otherwise — the full query shape is not persisted here
  // (a timed-out row carries it on `recentQueryLoads`).
  #settleWaits(before: {
    card: Array<{ url: string; ms: number }>;
    file: Array<{ url: string; ms: number }>;
    query: Array<{ meta: QueryLoadMeta; ms: number }>;
  }): StoreSettleWait[] | undefined {
    let queryKey = ({ meta, ms }: { meta: QueryLoadMeta; ms: number }) =>
      `${meta.cardId ?? ''}|${meta.fieldName ?? ''}|${meta.source}|${ms}`;
    let waits: StoreSettleWait[] = [
      ...newLoadEntries(before.card, this.store.recentCardDocLoads()).map(
        ({ url, ms }) => ({ kind: 'card' as const, target: url, ms }),
      ),
      ...newLoadEntries(before.file, this.store.recentFileMetaLoads()).map(
        ({ url, ms }) => ({ kind: 'file' as const, target: url, ms }),
      ),
      ...newHistoryEntries(
        before.query,
        this.store.recentQueryLoads(),
        queryKey,
      ).map(({ meta, ms }) => ({
        kind: 'query' as const,
        target:
          meta.cardId && meta.fieldName
            ? `${meta.cardId}#${meta.fieldName}`
            : meta.source,
        ms,
      })),
    ];
    return pruneTimingEntries(waits);
  }

  setupController(controller: Controller, model: Model) {
    super.setupController(controller, model);
    this.#scheduleReady(model);
  }

  // The file rendering's variant of `declarationCapturesMeta` below (see
  // that comment for the shared rationale — declaration-derived rosters,
  // 404-then-self-heal, no `hash`): the roster comes from the file's FileDef
  // family class (resolved by extension), and the addressed path keeps its
  // extension — a file row's captures are keyed by the file's own URL, only
  // instance ids shed `.json`.
  //
  // Absent `realmURL` is a deliberate no-op, not a defensive default: the
  // in-browser prerender twin stashes no realm on purpose — it never
  // captures, so injection must stay off there, or the baked durable URLs
  // would 404 with no capture ever landing to self-heal them.
  private async fileDeclarationCapturesMeta(
    fileDefCodeRef: { module: string; name: string },
    resource: {
      id?: string;
      meta?: { realmURL?: string };
    },
    visitRealmURL: string | undefined,
  ): Promise<CapturesMeta | undefined> {
    try {
      let id = resource.id;
      // The stashed visit realm is the authority; an extract-built resource
      // carries no meta.realmURL of its own.
      let realmURL = visitRealmURL ?? resource.meta?.realmURL;
      if (!id || !realmURL) {
        return undefined;
      }
      let api = await this.cardService.getAPI();
      if (typeof api.serializeDeclaredCaptures !== 'function') {
        return undefined;
      }
      let resolvedId = this.network.virtualNetwork.toURL(id);
      if (!resolvedId.href.startsWith(realmURL)) {
        return undefined;
      }
      let Klass = await loadCardDef(
        // The wire shape carries plain strings; loadCardDef wants the branded
        // resource-identifier spelling of the same ref.
        fileDefCodeRef as Parameters<typeof loadCardDef>[0],
        {
          loader: this.loaderService.loader,
          relativeTo: resolvedId,
        },
      );
      let roster = api.serializeDeclaredCaptures(
        Klass as typeof CardDef,
      ) as DeclaredCaptureRoster;
      if (Object.keys(roster).length === 0) {
        return undefined;
      }
      return capturesMetaFromRoster(roster, {
        realmURL,
        instanceLocalPath: resolvedId.href.slice(realmURL.length),
      });
    } catch {
      // Same posture as `declarationCapturesMeta`: a class that fails to
      // load fails the render itself moments later; this auxiliary read must
      // never be what surfaces it.
      return undefined;
    }
  }

  // The render context's `meta.captures`: derived from the class's
  // declared roster rather than a persisted manifest, so a card's own
  // rendered output can embed its declared captures' durable URLs
  // (`captureURLs`) even on the instance's very first prerender pass —
  // captures run later in that same pass, after the display-format renders,
  // so a manifest join could never see them. A URL embedded ahead of its
  // capture 404s with a short max-age until the capture lands, then
  // self-heals; live loads instead join the real manifest server-side
  // (`getCard`), preserving `undefined` as the not-captured absence signal.
  // Roster entries carry no `hash` for the same reason — no capture is being
  // asserted.
  private async declarationCapturesMeta(
    doc: LooseSingleCardDocument,
    canonicalId: string,
    realmURL: string,
  ): Promise<CapturesMeta | undefined> {
    try {
      let adoptsFrom = doc.data?.meta?.adoptsFrom;
      if (!adoptsFrom) {
        return undefined;
      }
      let api = await this.cardService.getAPI();
      // A stale base/card-api build loaded during a deploy overlap may
      // predate this export; no roster then means no declared captures, not
      // an error (mirrors the render.captures route).
      if (typeof api.serializeDeclaredCaptures !== 'function') {
        return undefined;
      }
      let resolvedId = this.network.virtualNetwork.toURL(canonicalId);
      let Klass = await loadCardDef(adoptsFrom, {
        loader: this.loaderService.loader,
        relativeTo: resolvedId,
      });
      let roster = api.serializeDeclaredCaptures(
        Klass as typeof CardDef,
      ) as DeclaredCaptureRoster;
      if (Object.keys(roster).length === 0) {
        return undefined;
      }
      if (!resolvedId.href.startsWith(realmURL)) {
        return undefined;
      }
      return capturesMetaFromRoster(roster, {
        realmURL,
        instanceLocalPath: resolvedId.href.slice(realmURL.length),
      });
    } catch {
      // A class that fails to load fails the render itself moments later;
      // this auxiliary read must never be what surfaces it.
      return undefined;
    }
  }

  #scheduleReady(model: Model) {
    let modelState = this.#modelStates.get(model);
    if (!modelState || modelState.isReady) {
      return;
    }
    renderReadyLogger.debug(
      `scheduling ready settlement for cardId=${model.cardId}`,
    );
    this.#pendingReadyModels.add(model);
    scheduleOnce('afterRender', this, this.#processPendingReadyModels);
    this.#startReadyWatchdog(model);
  }

  #processPendingReadyModels() {
    if (this.isDestroying || this.isDestroyed) {
      this.#pendingReadyModels.clear();
      return;
    }
    for (let model of this.#pendingReadyModels) {
      void this.#settleModelAfterRenderSafely(model);
    }
    this.#pendingReadyModels.clear();
  }

  // In rare cases the afterRender queue does not fire, leaving prerender
  // status stuck at "loading" forever. This watchdog forces the ready path
  // after a few animation frames so we can unblock prerenders.
  #startReadyWatchdog(model: Model) {
    let modelState = this.#modelStates.get(model);
    if (
      !modelState ||
      modelState.isReady ||
      modelState.readyWatchdogStarted ||
      typeof requestAnimationFrame !== 'function'
    ) {
      return;
    }
    modelState.readyWatchdogStarted = true;
    let attempts = 0;
    let tick = () => {
      let current = this.#modelStates.get(model);
      if (
        !current ||
        current.isReady ||
        this.isDestroying ||
        this.isDestroyed
      ) {
        return;
      }
      if (attempts++ >= 2) {
        void this.#settleModelAfterRenderSafely(model);
        return;
      }
      requestAnimationFrame(tick); // eslint-disable-line @cardstack/boxel/no-raf-for-state -- prerender render-loop timing
    };
    requestAnimationFrame(tick); // eslint-disable-line @cardstack/boxel/no-raf-for-state -- prerender render-loop timing
  }

  async #settleModelAfterRender(model: Model): Promise<void> {
    let modelState = this.#modelStates.get(model);
    if (!modelState || modelState.isReady) {
      return;
    }
    renderReadyLogger.debug(
      `settleModelAfterRender start cardId=${model.cardId} status=${model.status}`,
    );
    await this.#authGuard.race(() =>
      this.#waitForRenderLoadStability(model.cardId),
    );
    renderReadyLogger.debug(
      `settleModelAfterRender store.loaded resolved cardId=${model.cardId}`,
    );
    modelState.state.set('status', 'ready');
    modelState.isReady = true;
    modelState.readyDeferred.fulfill();
    await modelState.readyDeferred.promise;
    model.capturedDeps = snapshotRuntimeDependencies({
      excludeQueryOnly: true,
    }).deps;
    // Publish the settle-time dependency snapshot (unresolved/prefix form,
    // matching what render.meta reports as `deps`) for visits that never run
    // the meta route: a prerender-html visit reads this global after its
    // isolated render so the HTML rendering still reports the dependencies
    // it pulled in. Cleared at the top of #buildModel so a later card in the
    // same tab can never read a predecessor's snapshot.
    (globalThis as any).__boxelRenderCapturedDeps =
      this.network.virtualNetwork.unresolveURLs(model.capturedDeps);
    // The dependency tracker keeps accumulating for this card's session after
    // settle — child-route renders (a declared capture's capture-only
    // component, ancestor format renders) load through the same tracker but
    // land after the snapshot above was taken. This hook lets the capture
    // engine re-snapshot once those renders are done, so a capture-only
    // component's loads still fan into the row's deps. Cleared alongside the
    // snapshot at the top of #buildModel.
    (globalThis as any).__boxelRenderRefreshCapturedDeps = () => {
      let deps = this.network.virtualNetwork.unresolveURLs(
        snapshotRuntimeDependencies({ excludeQueryOnly: true }).deps,
      );
      (globalThis as any).__boxelRenderCapturedDeps = deps;
      return deps;
    };
    renderReadyLogger.debug(
      `settleModelAfterRender done cardId=${model.cardId} deps=${model.capturedDeps?.length ?? 0}`,
    );
    // Kick off a one-shot DOM desync check that guards against the
    // runloop-swallowed-exception class of render failures. See
    // `render-desync-detector.ts` for the full mechanism + the
    // false-positive chart. Fire-and-forget; the check runs async and
    // surfaces any detected desync directly to the DOM.
    void runDomDesyncCheck({
      cardId: model.cardId,
      nonce: model.nonce,
      isDestroyed: () => this.isDestroying || this.isDestroyed,
      isReady: () => this.#modelStates.get(model)?.isReady ?? false,
      modelStatus: () => model.status,
      scheduleNativeTimeout,
      ensurePrerenderElements: () => this.#ensurePrerenderElements(),
      appendStackSummary: (stack) => appendRenderTimerSummaryToStack(stack),
      microtaskYields: (globalThis as any).__boxelDomDesyncMicrotaskYields,
      settleHopsMs: (globalThis as any).__boxelDomDesyncSettleHopsMs,
    });
  }

  async #waitForRenderLoadStability(
    cardId: string,
  ): Promise<RenderSettleReport> {
    (globalThis as any).__boxelSetRenderStage?.('waiting-stability');
    let settleStartMs = nowMs();
    let stablePasses = 0;
    let passesCompleted = 0;
    let generationChanges = 0;
    let storeLoadWaitMs = 0;
    let frameWaitMs = 0;
    let observedGeneration = this.store.loadGeneration;
    for (let pass = 0; pass < READY_SETTLE_MAX_PASSES; pass++) {
      let storeLoadStartMs = nowMs();
      await this.store.loaded();
      storeLoadWaitMs += nowMs() - storeLoadStartMs;
      let frameWaitStartMs = nowMs();
      await this.#waitForNextRenderFrame();
      frameWaitMs += nowMs() - frameWaitStartMs;
      passesCompleted = pass + 1;
      let nextGeneration = this.store.loadGeneration;
      let generationChanged = nextGeneration !== observedGeneration;
      if (generationChanged) {
        observedGeneration = nextGeneration;
        stablePasses = 0;
        generationChanges++;
      } else {
        stablePasses++;
      }
      renderReadyLogger.debug(
        `waitForRenderLoadStability pass=${pass + 1}/${READY_SETTLE_MAX_PASSES} cardId=${cardId} generation=${nextGeneration} stablePasses=${stablePasses}`,
      );
      if (stablePasses >= READY_SETTLE_REQUIRED_STABLE_PASSES) {
        break;
      }
    }
    let finalStoreLoadStartMs = nowMs();
    await this.store.loaded();
    storeLoadWaitMs += nowMs() - finalStoreLoadStartMs;
    let totalSettleMs = nowMs() - settleStartMs;
    let reachedMaxPasses = passesCompleted >= READY_SETTLE_MAX_PASSES;

    renderReadyLogger.debug(
      `waitForRenderLoadStability settled cardId=${cardId} passes=${passesCompleted}/${READY_SETTLE_MAX_PASSES} stablePasses=${stablePasses} generationChanges=${generationChanges} totalMs=${formatMs(totalSettleMs)} storeLoadMs=${formatMs(storeLoadWaitMs)} frameWaitMs=${formatMs(frameWaitMs)} reachedMaxPasses=${reachedMaxPasses}`,
    );
    if (
      reachedMaxPasses &&
      stablePasses < READY_SETTLE_REQUIRED_STABLE_PASSES
    ) {
      renderReadyLogger.warn(
        `waitForRenderLoadStability hit max passes cardId=${cardId} stablePasses=${stablePasses} requiredStablePasses=${READY_SETTLE_REQUIRED_STABLE_PASSES} totalMs=${formatMs(totalSettleMs)}`,
      );
    }
    return {
      passes: passesCompleted,
      storeLoadMs: roundMs(storeLoadWaitMs),
      frameWaitMs: roundMs(frameWaitMs),
      totalMs: roundMs(totalSettleMs),
    };
  }

  async #waitForNextRenderFrame(): Promise<void> {
    if (typeof requestAnimationFrame !== 'function') {
      await Promise.resolve();
      return;
    }
    // In the prerender context, requestAnimationFrame is throttled in
    // background tabs (~1 frame/10s) and may be slow in headless browsers.
    // Use a native setTimeout(0) instead — this yields to the event loop so
    // Ember's runloop can flush, without being subject to RAF throttling.
    // The timer bypasses the prerender timer stub via scheduleNativeTimeout.
    if ((globalThis as any).__boxelRenderContext) {
      await new Promise<void>((resolve) => scheduleNativeTimeout(resolve, 0));
      return;
    }
    await new Promise<void>((resolve) =>
      // eslint-disable-next-line @cardstack/boxel/no-raf-for-state -- needs actual paint callback for render timing
      requestAnimationFrame(() => resolve()),
    );
  }

  #settleModelAfterRenderSafely(model: Model) {
    return this.#settleModelAfterRender(model).catch((error) => {
      this.#dispositionModel(model, 'error');
      this.handleRenderError(error);
    });
  }

  #dispositionModel(model: Model, status: RenderStatus = 'error') {
    let modelState = this.#modelStates.get(model);
    if (!modelState) {
      return;
    }
    this.#pendingReadyModels.delete(model);
    modelState.state.set('status', status);
    if (!modelState.isReady) {
      modelState.isReady = true;
      modelState.readyDeferred.fulfill();
    }
  }

  #rejectAllModelStates(status: RenderStatus = 'error') {
    for (let model of this.#modelStates.keys()) {
      this.#dispositionModel(model, status);
    }
  }

  #setAllModelStatuses(status: RenderStatus) {
    for (let model of this.#modelStates.keys()) {
      this.#dispositionModel(model, status);
    }
  }

  #writePrerenderError(errorElement: HTMLElement | null, error: any) {
    if (!errorElement) {
      return;
    }
    try {
      errorElement.textContent =
        typeof error === 'string' ? error : JSON.stringify(error, null, 2);
    } catch {
      // best-effort; avoid throwing while handling an error
    }
  }

  // Headless prerendering drives Ember via this hook, and it may repeatedly
  // transition between render subroutes while the parent render route is
  // already active. Ember already provides the contexts (id, nonce,
  // options) for nested routes, so blindly calling
  // transitionTo(...args) can end up with duplicate or stale arguments,
  // triggering "More context objects were passed" errors. This wrapper
  // normalizes the parameter list: if we get a full render transition we
  // pass the canonical base params; for render.* routes we strip any existing
  // base params (or establish them first if they changed) before handing off
  // to the router. Everything runs inside Ember's run loop via join().
  #transitionHelperDestructorRegistered = false;
  #lastTransitionFn: Function | undefined;
  #globalsDestructorRegistered = false;

  #registerGlobalsDestructor() {
    if (this.#globalsDestructorRegistered) {
      return;
    }
    this.#globalsDestructorRegistered = true;
    registerDestructor(this, () => {
      // Clear globals on owner destroy. deactivate() also clears these on
      // normal route teardown, but in tests the owner can be destroyed
      // without deactivate firing, leaving these closures pinning `this`
      // (and the entire ApplicationInstance) on globalThis.
      (globalThis as any).__boxelRenderContext = undefined;
      (globalThis as any).__renderModel = undefined;
      (globalThis as any).__boxelRenderCapturedDeps = undefined;
      (globalThis as any).__docsInFlight = undefined;
      (globalThis as any).__waitForRenderLoadStability = undefined;
      (globalThis as any).__boxelLastAttemptedRenderCardId = undefined;
    });
  }

  #setupTransitionHelper(id: string, nonce: string, options: string) {
    let baseParams: [string, string, string] = [id, nonce, options];
    this.renderBaseParams = baseParams;
    let transitionFn = (
      routeName: Parameters<RouterService['transitionTo']>[0],
      ...params: any[]
    ) => {
      recordAttemptedRenderCardId(routeName, params[0]);
      if (routeName === 'render') {
        if (params.length >= 3) {
          baseParams = params.slice(0, 3) as [string, string, string];
        }
        this.renderBaseParams = baseParams;
        join(() =>
          this.router.transitionTo(
            routeName as never,
            ...(baseParams as unknown as never[]),
          ),
        );
        return;
      }
      if (typeof routeName === 'string' && routeName.startsWith('render.')) {
        let normalized = [...params];
        // A trailing query-params object (e.g. the fitted-capture
        // envelope) is not a positional route param — peel it off before the
        // base-param length heuristic below, then re-append it to the final
        // transition so router.transitionTo receives it as its query-params arg.
        let last = normalized[normalized.length - 1];
        let queryParamsArg =
          last &&
          typeof last === 'object' &&
          !Array.isArray(last) &&
          'queryParams' in last
            ? (normalized.pop() as { queryParams?: Record<string, string> })
            : undefined;
        if (
          normalized.length >= 3 &&
          normalized[0] === baseParams[0] &&
          normalized[1] === baseParams[1] &&
          normalized[2] === baseParams[2]
        ) {
          normalized = normalized.slice(3);
        } else if (normalized.length >= 3) {
          let targetBase = normalized.slice(0, 3) as [string, string, string];
          join(() => this.router.transitionTo('render', ...targetBase));
          baseParams = targetBase;
          this.renderBaseParams = baseParams;
          normalized = normalized.slice(3);
        }
        let finalParams = queryParamsArg
          ? [...normalized, queryParamsArg]
          : normalized;
        join(() => this.router.transitionTo(routeName, ...finalParams));
        return;
      }
      join(() =>
        this.router.transitionTo(routeName as never, ...(params as never[])),
      );
    };
    (globalThis as any).boxelTransitionTo = transitionFn;
    this.#lastTransitionFn = transitionFn;
    if (!this.#transitionHelperDestructorRegistered) {
      this.#transitionHelperDestructorRegistered = true;
      registerDestructor(this, () => {
        // Only clear if the global still points at the last function we
        // installed. This avoids both pinning this route (and its owner)
        // via globalThis and clobbering another live route's helper.
        if ((globalThis as any).boxelTransitionTo === this.#lastTransitionFn) {
          delete (globalThis as any).boxelTransitionTo;
        }
      });
    }
  }

  @action
  error(error: any, transition: Transition) {
    if (isTesting() && !(globalThis as any).__doNotSuppressRenderRouteError) {
      // don't hijack routing in the host tests
      return false;
    }

    transition.abort();
    this.handleRenderError(error, transition);
    return false;
  }

  private handleRenderError = (errorOrEvent: any, transition?: Transition) => {
    if (this.isDestroying || this.isDestroyed) {
      return;
    }
    let event =
      'reason' in errorOrEvent || 'detail' in errorOrEvent
        ? errorOrEvent
        : undefined;
    let error: any;
    if (event) {
      error =
        'reason' in event
          ? (event as any).reason
          : (event as CustomEvent).detail?.reason;
    } else {
      error = errorOrEvent;
    }
    this.#processRenderError(error, transition);
  };

  #processRenderError(error: any, transition?: Transition) {
    if (this.isDestroying || this.isDestroyed) {
      return;
    }
    // A card that needs a row its refused search would have found throws an
    // error of its own, which says no more about the card than the expired
    // session does (ADR 051 §1.1).
    error = this.#authGuard.sessionExpiredError ?? error;
    this.currentTransition?.abort();
    this.#rejectAllModelStates('error');
    let context = this.#deriveErrorContext(transition);
    let cardType = this.#cardTypeTracker.get({
      cardId: context.cardId,
      nonce: context.nonce,
    });
    let serializedError = this.#serializeRenderError(
      error,
      transition,
      cardType,
      context,
    );
    let signature = this.#makeErrorSignature(serializedError, context);
    if (signature === this.lastRenderErrorSignature) {
      return;
    }
    this.lastRenderErrorSignature = signature;
    this.renderErrorState.setError({
      reason: serializedError,
      cardId: context.cardId,
      nonce: context.nonce,
    });
    this.#applyErrorMetadataAttrs(context);
    let canTransitionToErrorRoute = this.renderBaseParams !== undefined;
    this.#transitionToErrorRoute(transition);

    // The prerender server's wait condition treats data-prerender-status='error'
    // as "DOM is settled, snapshot now". Writing it synchronously alongside the
    // transition means the server can poll between the status flip and Glimmer
    // flushing the render.error template, capturing an empty <pre data-prerender-error>
    // (CS-11024). Defer the status flip to afterRender so the readiness signal
    // is only raised once the error template's textContent has been written.
    //
    // Skip the schedule when #transitionToErrorRoute took its early-failure
    // fallback (no renderBaseParams — error fired before model() ran). That
    // path writes data-prerender-status='unusable' synchronously to force page
    // eviction, and the error textContent is also written synchronously on
    // the same path, so deferring isn't needed — and overwriting 'unusable'
    // with 'error' here would defeat the eviction signal.
    if (canTransitionToErrorRoute) {
      schedule('afterRender', this, this.#applyErrorStatus, context);
    }
  }

  #serializeRenderError(
    error: any,
    transition?: Transition,
    cardType?: string,
    context?: { cardId?: string; nonce?: string },
  ): string {
    let transitionId = this.#transitionCardId(transition);
    // `renderBaseParams` and the beforeModel stash cover the error paths that
    // arrive with no transition (window unhandledrejection) and no model
    // state (pre-model failures) — without them a pre-model error on a page
    // whose URL is not a render path serializes with empty deps, and
    // downstream invalidation never reaches the card's index rows.
    let fallbackDeps = this.#fallbackDepsFromIds([
      context?.cardId,
      transitionId,
      this.renderBaseParams?.[0],
      this.#lastAttemptedCardId,
      this.#renderParamsId(),
      lastAttemptedRenderCardId(),
    ]);
    let normalizationContext = {
      cardId: context?.cardId,
      normalizeCardId: (id: string) => this.#normalizeCardId(id),
    };
    let coerceFromMessage =
      typeof error?.message === 'string'
        ? coerceRenderError(error.message)
        : undefined;
    let coerceFromValue = coerceFromMessage ?? coerceRenderError(error);
    if (coerceFromValue) {
      let normalized = normalizeRenderError(
        coerceFromValue,
        normalizationContext,
      );
      return this.#serializeNormalizedRenderError(
        normalized,
        cardType,
        fallbackDeps,
      );
    }
    if (isCardError(error)) {
      let normalized = normalizeRenderError(
        {
          type: 'instance-error',
          error: serializableError(error),
        },
        normalizationContext,
      );
      return this.#serializeNormalizedRenderError(
        normalized,
        cardType,
        fallbackDeps,
      );
    }
    let id = transitionId;
    let errorJSONAPI = formattedError(id, error).errors[0];
    let errorPayload = normalizeRenderError(
      errorJsonApiToErrorEntry(errorJSONAPI) as RenderError,
      normalizationContext,
    );
    return this.#serializeNormalizedRenderError(
      errorPayload as RenderError,
      cardType,
      fallbackDeps,
    );
  }

  #serializeNormalizedRenderError(
    renderError: RenderError,
    cardType?: string,
    fallbackDeps: string[] = [],
  ): string {
    let withType = withCardType(renderError, cardType);
    let withTimerSummary = this.#appendTimerSummary(withType);
    let withRuntimeDeps = this.#appendRuntimeDeps(
      withTimerSummary,
      fallbackDeps,
    );
    // The persisted error doc is useless if `message` is empty or
    // undefined — the indexer's index-writer guard refuses such rows
    // and fails the whole indexing job. Guarantee a non-empty message
    // here as the last stop before serialization to the DOM. The
    // synthesized fallback names the affected URL (from error.id,
    // the first dep, or the most recent render base param) so the
    // persisted row is at least diagnosable by URL.
    let urlContext =
      (typeof withRuntimeDeps.error.id === 'string' &&
        withRuntimeDeps.error.id) ||
      withRuntimeDeps.error.deps?.[0] ||
      this.renderBaseParams?.[0] ||
      'unknown URL';
    let withGuaranteedMessage: RenderError = {
      ...withRuntimeDeps,
      error: {
        ...withRuntimeDeps.error,
        message: coerceErrorMessage(
          withRuntimeDeps.error,
          `Render failed for ${urlContext} (host produced no error message)`,
        ),
      },
    };
    return JSON.stringify(
      this.#stripLastKnownGoodHtml(withGuaranteedMessage),
      null,
      2,
    );
  }

  #appendRuntimeDeps(
    renderError: RenderError,
    fallbackDeps: string[],
  ): RenderError {
    // The tracker's contents belong to this error only while the session this
    // route's model hook began is still the tracker's live one, and that
    // session records the visit that failed. A failure before the visit's
    // model hook finds the session of an earlier visit (another card, or this
    // card at an earlier nonce); a separate session begun since (the file
    // extract render.meta runs) has replaced the visit's nodes. Either way the
    // nodes are not this visit's, and the error keeps its own card's deps.
    // The host acceptance tests reach only the first check: there, a
    // pre-model rejection enters Ember's error substate, which exits this
    // route (clearing #runtimeDepsSession in deactivate) before the error is
    // written. The live-key, card and nonce checks have no test; they cover
    // an error written while the earlier visit's session is still recorded.
    let session = this.#runtimeDepsSession;
    let attemptedCardId = this.#lastAttemptedCardId
      ? this.#normalizeCardId(this.#lastAttemptedCardId)
      : undefined;
    let sessionIsThisCards =
      session !== undefined &&
      activeRuntimeDependencyTrackingSessionKey() === session.key &&
      (attemptedCardId === undefined || attemptedCardId === session.cardId) &&
      (this.#lastAttemptedNonce === undefined ||
        this.#lastAttemptedNonce === session.nonce);
    let runtimeDeps = sessionIsThisCards
      ? snapshotRuntimeDependencies({
          excludeQueryOnly: true,
        }).deps
      : [];
    let mergedDeps = [
      ...new Set([...(renderError.error.deps ?? []), ...runtimeDeps]),
    ];
    if (mergedDeps.length === 0 && fallbackDeps.length > 0) {
      mergedDeps = [...new Set(fallbackDeps)];
    }
    return {
      ...renderError,
      error: {
        ...renderError.error,
        deps: mergedDeps,
      },
    };
  }

  #appendTimerSummary(renderError: RenderError): RenderError {
    let updatedStack = appendRenderTimerSummaryToStack(
      renderError?.error?.stack ?? undefined,
    );
    if (
      updatedStack === undefined ||
      updatedStack === renderError.error.stack
    ) {
      return renderError;
    }
    return {
      ...renderError,
      error: {
        ...renderError.error,
        stack: updatedStack,
      },
    };
  }

  #stripLastKnownGoodHtml<T>(value: T): T {
    if (Array.isArray(value)) {
      return value.map((item) =>
        this.#stripLastKnownGoodHtml(item),
      ) as unknown as T;
    }
    if (value && typeof value === 'object') {
      let entries = Object.entries(value).reduce<Record<string, unknown>>(
        (acc, [key, val]) => {
          if (key === 'lastKnownGoodHtml') {
            return acc;
          }
          acc[key] = this.#stripLastKnownGoodHtml(val);
          return acc;
        },
        {},
      );
      return entries as T;
    }

    // also strip out query params in URL like ?noCache
    if (
      value &&
      typeof value === 'string' &&
      !value.includes(' ') &&
      (value.startsWith('http://') || value.startsWith('https://'))
    ) {
      let parsed: URL | undefined;
      try {
        parsed = new URL(value);
      } catch (e) {
        return value;
      }
      parsed.search = '';
      parsed.hash = '';
      return parsed.href as T;
    }
    return value;
  }

  #deriveErrorContext(transition?: Transition): {
    cardId?: string;
    nonce?: string;
  } {
    let cardId: string | undefined;
    let nonce: string | undefined;
    let base = this.renderBaseParams;
    if (base) {
      cardId = this.#normalizeCardId(base[0]);
      nonce = base[1];
    }
    if ((!cardId || !nonce) && transition) {
      let current: Transition['to'] | null = transition.to;
      while (current) {
        let params = current.params as Record<string, unknown> | undefined;
        if (params) {
          if (!cardId && typeof params.id === 'string') {
            cardId = this.#normalizeCardId(params.id);
          }
          if (!nonce && typeof params.nonce === 'string') {
            nonce = params.nonce;
          }
        }
        current = current.parent;
      }
    }
    return { cardId, nonce };
  }

  #makeErrorSignature(
    serializedError: string,
    context: { cardId?: string; nonce?: string },
  ): string {
    return JSON.stringify({
      reason: serializedError,
      cardId: context.cardId ?? null,
      nonce: context.nonce ?? null,
    });
  }

  // Every id given here was already decoded once by the router, so it is the
  // id the prerenderer asked for. Decoding again turns `with%20space` into
  // `with space`, and the prerenderer never matches that error to its render.
  #normalizeCardId(id: string): string {
    return id.replace(/\.json$/, '');
  }

  #applyErrorMetadataAttrs(context: { cardId?: string; nonce?: string }) {
    if (typeof document === 'undefined') {
      return;
    }
    let container = document.querySelector(
      '[data-prerender]',
    ) as HTMLElement | null;
    if (container) {
      if (context.cardId) {
        container.dataset.prerenderId = context.cardId;
      }
      if (context.nonce) {
        container.dataset.prerenderNonce = context.nonce;
      }
    }
    let errorElement = document.querySelector(
      '[data-prerender-error]',
    ) as HTMLElement | null;
    if (errorElement) {
      if (context.cardId) {
        errorElement.dataset.prerenderId = context.cardId;
      }
      if (context.nonce) {
        errorElement.dataset.prerenderNonce = context.nonce;
      }
    }
  }

  #applyErrorStatus(context: { cardId?: string; nonce?: string }) {
    if (this.isDestroying || this.isDestroyed) {
      return;
    }
    if (typeof document === 'undefined') {
      return;
    }
    let container = document.querySelector(
      '[data-prerender]',
    ) as HTMLElement | null;
    if (!container) {
      return;
    }
    container.dataset.prerenderStatus = 'error';
    if (context.cardId && !container.dataset.prerenderId) {
      container.dataset.prerenderId = context.cardId;
    }
    if (context.nonce && !container.dataset.prerenderNonce) {
      container.dataset.prerenderNonce = context.nonce;
    }
  }

  #markPrerenderUnusable(error?: any) {
    if (typeof document === 'undefined') {
      return;
    }
    let { container, errorElement } = this.#ensurePrerenderElements();
    if (container) {
      container.dataset.prerenderStatus = 'unusable';
    }
    if (error) {
      this.#writePrerenderError(errorElement, error);
    }
  }

  #attachWindowErrorListeners() {
    if (this.#windowListenersAttached || typeof window === 'undefined') {
      return;
    }
    window.addEventListener('error', this.errorHandler);
    window.addEventListener('unhandledrejection', this.errorHandler);
    onRSVP('error', this.#handleUnhandledError);
    this.#windowListenersAttached = true;
  }

  #detachWindowErrorListeners() {
    if (!this.#windowListenersAttached || typeof window === 'undefined') {
      return;
    }
    window.removeEventListener('error', this.errorHandler);
    window.removeEventListener('unhandledrejection', this.errorHandler);
    offRSVP('error', this.#handleUnhandledError);
    this.#windowListenersAttached = false;
  }

  // The markers `#ensurePrerenderElements` mints when no render template put
  // them on the page. A container it creates hangs off `document.body`,
  // outside the application's root element, so neither leaving this route nor
  // tearing the app down removes it. A leftover one holds an earlier render's
  // error, which the prerenderer would report for the next card this tab
  // renders, so they're removed when the route deactivates. They're also
  // removed when it's destroyed: in a host test run one page hosts every
  // test's app, and a leftover `[data-prerender-error]` would answer the next
  // test's query for one.
  #createdPrerenderElements: HTMLElement[] = [];
  #createdPrerenderElementsDestructorRegistered = false;

  #trackCreatedPrerenderElement(element: HTMLElement) {
    this.#createdPrerenderElements.push(element);
    if (
      this.#createdPrerenderElementsDestructorRegistered ||
      this.isDestroying ||
      this.isDestroyed
    ) {
      return;
    }
    this.#createdPrerenderElementsDestructorRegistered = true;
    registerDestructor(this, () => this.#removeCreatedPrerenderElements());
  }

  #removeCreatedPrerenderElements() {
    for (let element of this.#createdPrerenderElements) {
      element.remove();
    }
    this.#createdPrerenderElements = [];
  }

  #ensurePrerenderElements(): {
    container: HTMLElement | null;
    errorElement: HTMLElement | null;
  } {
    if (typeof document === 'undefined') {
      return { container: null, errorElement: null };
    }
    let container = document.querySelector(
      '[data-prerender]',
    ) as HTMLElement | null;
    if (!container) {
      container = document.createElement('div');
      container.setAttribute('data-prerender', '');
      document.body.appendChild(container);
      this.#trackCreatedPrerenderElement(container);
    }
    let errorElement = document.querySelector(
      '[data-prerender-error]',
    ) as HTMLElement | null;
    if (!errorElement) {
      errorElement = document.createElement('pre');
      errorElement.setAttribute('data-prerender-error', '');
      container.appendChild(errorElement);
      this.#trackCreatedPrerenderElement(errorElement);
    }
    return { container, errorElement };
  }

  #transitionToErrorRoute(transition?: Transition) {
    let baseParams = this.renderBaseParams;
    if (baseParams) {
      if (transition) {
        // During the initial render transition Ember expects to finalize the
        // parent route, so stick with intermediateTransitionTo to avoid
        // queueing a second render transition with missing params.
        this.intermediateTransitionTo('render.error', ...baseParams);
      } else {
        // Once the render route is already active we can safely let the router
        // handle the subroute transition, but schedule it within the run loop to
        // avoid the hangs we saw when using intermediateTransitionTo.
        join(() => this.router.transitionTo('render.error', ...baseParams));
      }
      return;
    }

    // If we hit an error before the model hook runs, base params are not yet set.
    // Create the prerender markers manually so the prerenderer can capture the error
    // without trying to transition and triggering a router param error. We've given up
    // on Ember's routing here, so mark the result as unusable to force eviction.
    let params = transition?.to?.params as
      | { id?: string; nonce?: string; options?: string }
      | undefined;
    let { container, errorElement } = this.#ensurePrerenderElements();
    let reason = this.renderErrorState.reason ?? '';
    let parsedReason: any;
    // The transition's own params here are the leaf RouteInfo's, which never
    // carry `id` (that lives on this route's RouteInfo) — walk the parent
    // chain, and fall back to the id beforeModel stashed, before letting
    // `#fallbackDepsFromTransitionParams` try the page URL.
    let fallbackDeps = this.#fallbackDepsFromTransitionParams({
      id:
        params?.id ??
        this.#transitionCardId(transition) ??
        this.#lastAttemptedCardId ??
        this.#renderParamsId() ??
        lastAttemptedRenderCardId(),
    });
    try {
      parsedReason = JSON.parse(reason);
    } catch {
      parsedReason = undefined;
    }
    if (parsedReason && typeof parsedReason === 'object') {
      if (parsedReason.error && typeof parsedReason.error === 'object') {
        parsedReason.error.deps = [
          ...new Set([...(parsedReason.error.deps ?? []), ...fallbackDeps]),
        ];
      }
      parsedReason.evict = true;
      reason = JSON.stringify(parsedReason, null, 2);
    } else {
      reason = JSON.stringify(
        {
          type: 'instance-error',
          error: {
            status: 500,
            title: 'Render failed',
            message: reason || 'Render failed before model hook',
            additionalErrors: null,
            deps: fallbackDeps,
          },
          evict: true,
        },
        null,
        2,
      );
    }
    if (container) {
      container.dataset.prerenderStatus = 'unusable';
      if (params?.id) {
        container.dataset.prerenderId = this.#normalizeCardId(params.id);
      }
      if (params?.nonce) {
        container.dataset.prerenderNonce = params.nonce;
      }
    }
    if (errorElement) {
      if (params?.id) {
        errorElement.dataset.prerenderId = this.#normalizeCardId(params.id);
      }
      if (params?.nonce) {
        errorElement.dataset.prerenderNonce = params.nonce;
      }
      this.#writePrerenderError(errorElement, reason);
    }
  }

  #fallbackDepsFromTransitionParams(
    params?:
      | {
          id?: string;
        }
      | undefined,
  ): string[] {
    // When render fails before model() initializes, runtime dependency capture
    // has not started yet. Recover the requested card id from transition params
    // (or URL path as a last resort) so the error doc still carries enough deps
    // for downstream invalidation/error propagation.
    let id = params?.id;
    if (!id && typeof window !== 'undefined') {
      try {
        let path = window.location.pathname;
        let match = /\/render\/([^/]+)\//.exec(path);
        if (match?.[1]) {
          id = decodeURIComponent(match[1]);
        }
      } catch (_err) {
        // best effort only
      }
    }
    return this.#fallbackDepsFromIds([id]);
  }

  // Every card-id fallback source this route holds, in shape-expanded dep
  // form, for the error writers that run with no model state: the window
  // error listeners (which can be the LAST writer of the prerender error
  // element) and the pre-model early-failure path.
  #windowErrorFallbackDeps(): string[] {
    return this.#fallbackDepsFromIds([
      this.renderBaseParams?.[0],
      this.#lastAttemptedCardId,
      this.#renderParamsId(),
      lastAttemptedRenderCardId(),
    ]);
  }

  // The transition's serialized state params for this route, readable even
  // when the public RouteInfo chain has not materialized `params` yet.
  // `paramsFor` reads the router's active transition state directly, which is
  // populated at intent-application time for named transitions — earlier than
  // the RouteInfo params the walk in #transitionCardId depends on.
  #renderParamsId(): string | undefined {
    try {
      let params = this.paramsFor('render') as { id?: string } | undefined;
      return typeof params?.id === 'string' && params.id.length > 0
        ? params.id
        : undefined;
    } catch {
      return undefined;
    }
  }

  #transitionCardId(transition?: Transition): string | undefined {
    let current: Transition['to'] | null = transition?.to;
    let id: string | undefined;
    do {
      id = current?.params?.id as string | undefined;
      if (!id) {
        current = current?.parent;
      }
    } while (current && !id);
    if (id) {
      return id;
    }
    // The RouteInfo params aren't always resolved when this runs — most
    // importantly at `beforeModel` entry (where the stash is taken) and on a
    // pre-model rejection, whose `transition.to` is the leaf RouteInfo that
    // never carries `:id`. `window.location` is no help there either: it is
    // still the standby page mid in-app transition. The URL the transition is
    // *heading to* is the one reliable record — `/render/:id/:nonce/:options`
    // — so recover the id from it directly.
    let intentUrl = (transition as { intent?: { url?: string } } | undefined)
      ?.intent?.url;
    if (intentUrl) {
      let match = /\/render\/([^/]+)\//.exec(intentUrl);
      if (match?.[1]) {
        return decodeURIComponent(match[1]);
      }
    }
    return undefined;
  }

  // The nonce the transition is rendering, from the same sources
  // #transitionCardId reads: a RouteInfo's params, else the `/render/:id/:nonce/`
  // URL the transition is heading to.
  #transitionNonce(transition?: Transition): string | undefined {
    let current: Transition['to'] | null | undefined = transition?.to;
    while (current) {
      let nonce = current.params?.nonce;
      if (typeof nonce === 'string') {
        return nonce;
      }
      current = current.parent;
    }
    let intentUrl = (transition as { intent?: { url?: string } } | undefined)
      ?.intent?.url;
    if (intentUrl) {
      let match = /\/render\/[^/]+\/([^/]+)\//.exec(intentUrl);
      if (match?.[1]) {
        return decodeURIComponent(match[1]);
      }
    }
    return undefined;
  }

  #fallbackDepsFromIds(ids: (string | undefined)[]): string[] {
    // Seed dependency ids in every shape we might see in index/module rows:
    // original id, normalized card id, and `.json` variants. This keeps error
    // propagation resilient when callers provide extensionless ids while index
    // entries are stored with concrete instance urls.
    let deps = new Set<string>();
    for (let id of ids) {
      if (!id) {
        continue;
      }
      deps.add(id);
      let normalized = this.#normalizeCardId(id);
      deps.add(normalized);
      if (!id.endsWith('.json')) {
        deps.add(`${id}.json`);
      }
      if (!normalized.endsWith('.json')) {
        deps.add(`${normalized}.json`);
      }
    }
    return [...deps];
  }
}

function nowMs(): number {
  if (
    typeof performance !== 'undefined' &&
    typeof performance.now === 'function'
  ) {
    return performance.now();
  }
  return Date.now();
}

function formatMs(value: number): string {
  return value.toFixed(SETTLE_LOG_PRECISION);
}
