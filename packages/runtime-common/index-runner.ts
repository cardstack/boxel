import { ignore, type Ignore } from './ignore.ts';
// Isomorphic UUID — works in both Node and the browser (host tests
// instantiate IndexRunner inside a Chrome tab, so Node's built-in
// `crypto.randomUUID` is not available).
import { v4 as uuidv4 } from '@lukeed/uuid';

import {
  logger,
  passInvalidatesExecutables,
  invalidationsMayChangeHostRoutes,
  hasExecutableExtension,
  isCardResource,
  jobIdentity,
  Deferred,
  RealmPaths,
  realmConfigHrefFor,
  type IndexWriter,
  type Batch,
  type BatchDoneResult,
  type CommitValidation,
  type CommitValidationRound,
  type LeavesDependents,
  type IncrementalArgs,
  type IncrementalChange,
  type LooseCardResource,
  type InstanceEntry,
  type InstanceErrorIndexEntry,
  type FileErrorIndexEntry,
  type FromScratchResult,
  type IncrementalResult,
  type LastModifiedTimes,
  type JobInfo,
  type Prerenderer,
  type LocalPath,
  type PrerenderedHtmlChange,
  type Reader,
  type Stats,
  type Diagnostics,
  type SearchIndexEntry,
  type VisitRealmInfo,
  internalKeyFor,
  type ResolvedCodeRef,
} from './index.ts';
import {
  hostRouteTypeInfo,
  hostRouteTypeRefs,
  readRawHostRoutingRules,
  realmConfigCardURL,
  typeLookupKey,
  type HostRouteTypeInfo,
  type HostRouteTypeReads,
  type RawHostRoutingRule,
} from './host-routes.ts';
import { canonicalURL } from './index-runner/dependency-url.ts';
import { moduleFrom, type CodeRef } from './code-ref.ts';
import { baseRRI, executableExtensions } from './constants.ts';
import type { RealmResourceIdentifier } from './realm-identifiers.ts';
import type { CacheScope, DefinitionLookup } from './definition-lookup.ts';
import type { VirtualNetwork } from './virtual-network.ts';
import {
  CardError,
  coerceErrorMessage,
  isCardError,
  isTransientRenderError,
  isVisitRequestFailure,
  serializableError,
  stringifyErrorForLog,
} from './error.ts';
import type { IndexingProgressEvent } from './worker.ts';
import { progressLaneOf } from './jobs/queue-claim.ts';
import type { Lane } from './jobs/lane-family.ts';
import { throwIfJobReleased } from './queue.ts';
import {
  PassHandedOff,
  type PassHandoff,
} from './index-runner/pass-handoff.ts';
import { IndexRunnerDependencyManager } from './index-runner/dependency-resolver.ts';
import {
  fetchRealmInfo,
  resolveModuleCacheContext,
} from './index-runner/prewarm-modules.ts';
import {
  discoverInvalidations,
  type DiscoverInvalidationsResult,
} from './index-runner/discover-invalidations.ts';
import {
  produceIndexVisit,
  readFileForIndexing,
  routeIndexVisitResult,
  type IndexVisitDeferredRereads,
  type IndexVisitFileRead,
  type IndexVisitRenderResult,
} from './index-runner/visit-file.ts';
import {
  createBrowserIndexVisitProducer,
  type CreateIndexVisitProducer,
  type IndexVisitProducer,
} from './index-runner/index-visit-producer.ts';
import { performCardIndexing } from './index-runner/card-indexer.ts';
import { performFileIndexing } from './index-runner/file-indexer.ts';
import {
  WRITTEN_FILE_REREAD_DELAYS_MS,
  WrittenFileRereads,
} from './index-runner/written-file-rereads.ts';
import { moduleFileIsServed } from './index-runner/module-file-presence.ts';

// The result of a prefetched render, with any thrown error captured rather
// than rejected so an un-awaited prefetch can't surface as an unhandled
// rejection. `skipped` covers files the render short-circuited (ignored /
// different realm).
//
// `indexerVersion` on an error is the `version` of the producer whose visit
// threw, and null when the file's read failed before any producer visited it.
type VisitRenderOutcome =
  | { status: 'rendered'; result: IndexVisitRenderResult }
  | { status: 'skipped' }
  | { status: 'error'; error: unknown; indexerVersion: string | null };

// A visit's read, folded so that a read held unclaimed never rejects
// unobserved. `chars` is the content it holds, for the read-ahead window's cap.
// `deferred` is a read made ahead that found no file and left its re-reads to
// the visit.
type VisitReadOutcome =
  | { status: 'read'; read: IndexVisitFileRead; chars: number }
  | { status: 'deferred'; deferred: IndexVisitDeferredRereads; chars: 0 }
  | { status: 'skipped'; chars: 0 }
  | { status: 'error'; error: unknown; chars: 0 };
// A read once its visit has claimed it: any deferred re-reads have run.
type ClaimedVisitRead = Exclude<VisitReadOutcome, { status: 'deferred' }>;

// A render that times out while its page is idle — main thread responsive, no
// script running, nothing fetching, no module import or document load in
// flight — was waiting on nothing, and nothing about the next file changes
// that. Several in a row therefore describe the stack rather than the files:
// an origin the page needs (the host bundle, the realm-server, the icons
// server) is unreachable from the browser, and every remaining file would
// cost the full render timeout to fail the same way. A from-scratch pass gives
// up after this many consecutive idle timeouts, so the job fails within
// minutes naming the cause instead of grinding to its wall-clock limit and
// being rejected with nothing written. 0 disables the guard.
const DEFAULT_IDLE_RENDER_TIMEOUT_ABORT_AFTER = 3;
const envIdleRenderTimeoutAbortAfter = Number(
  (
    globalThis as {
      process?: { env?: Record<string, string | undefined> };
    }
  ).process?.env?.INDEX_IDLE_RENDER_TIMEOUT_ABORT_AFTER,
);
export const IDLE_RENDER_TIMEOUT_ABORT_AFTER =
  Number.isFinite(envIdleRenderTimeoutAbortAfter) &&
  envIdleRenderTimeoutAbortAfter >= 0
    ? envIdleRenderTimeoutAbortAfter
    : DEFAULT_IDLE_RENDER_TIMEOUT_ABORT_AFTER;

// Script-busy fraction below which the page counts as idle. The CPU sample
// covers a short window, so a page that is doing nothing useful can still show
// a few percent of housekeeping.
const IDLE_SCRIPT_BUSY_MAX = 0.05;

const RENDER_TIMEOUT_TITLE = 'Render timeout';
// How many reads `#removalsBackOnDisk` keeps in flight against the realm.
const REMOVAL_READ_CONCURRENCY = 8;

// The visit loop reads files ahead of the visit rendering, so a visit starts
// with its bytes in hand instead of waiting on a realm round-trip between
// renders. At most this many visits' reads are in flight or held unclaimed at
// once. The realm answers each read in milliseconds, so the window adds little
// load on it; its job is to cover a read's round-trip latency, not to fan out.
// 0 turns read-ahead off: each visit reads its file as it starts.
const DEFAULT_VISIT_READ_AHEAD = 6;
// The window also stops starting reads once the reads it holds, in flight or
// finished and unclaimed, reach this many characters of file content, so a
// realm of multi-megabyte files holds a bounded amount in memory. A read in
// flight counts the size the realm recorded for the file when it was written
// (in bytes, never fewer than the characters it reads as), and its actual
// length once it finishes. A file with no recorded size counts nothing until
// its read finishes. The window always starts at least one read, so the
// content it holds stays under this cap plus one file, and the cap is never
// what holds back the read for the visit about to render.
const DEFAULT_VISIT_READ_AHEAD_CHARS = 32 * 1024 * 1024;

function nonNegativeIntFromEnv(name: string, fallback: number): number {
  let value = Number(
    (
      globalThis as {
        process?: { env?: Record<string, string | undefined> };
      }
    ).process?.env?.[name],
  );
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

// How many dependents a pass in a writer's own lane re-indexes itself. A pass
// whose change reaches more leaves them to a pass in the writer's fan-out
// lane (see the constructor's `dependentsLane`), so the writer's next save
// runs beside that fan-out instead of queueing behind it. At the few hundred
// milliseconds a visit takes, this many fit in one read-your-writes wait
// (`READ_INDEX_DRAIN_BUDGET_MS`), so a writer reading a card that depends on
// what they saved usually sees it current when the pass keeps its
// dependents. A pass queued behind slow earlier ones of the writer's can
// outlast that wait, and the read then answers from the old rows.
export const WRITER_PASS_DEPENDENTS_LIMIT = 25;

export const VISIT_READ_AHEAD = nonNegativeIntFromEnv(
  'INDEX_VISIT_READ_AHEAD',
  DEFAULT_VISIT_READ_AHEAD,
);
export const VISIT_READ_AHEAD_CHARS = nonNegativeIntFromEnv(
  'INDEX_VISIT_READ_AHEAD_CHARS',
  DEFAULT_VISIT_READ_AHEAD_CHARS,
);

// A module every realm depends on and none owns. When consecutive renders
// have timed out idle, whether this renders decides between a stack that
// cannot render anything and cards that happen to hang on their own. Named
// by prefix, which the module route's loader resolves through its
// VirtualNetwork like any other base-realm import.
const CANARY_MODULE_ID = baseRRI('card-api');

// Whether a visit's render timed out with nothing in flight. The timeout error
// carries the diagnostics the prerender server captured as it fired (see
// RenderTimeoutDiagnostics), flattened onto the visit's `diagnostics`. The
// signals that decide idleness are the ones captured from outside the page —
// the responsiveness probe, the CPU sample, the CDP request list — and each
// must be present and idle: a timeout whose diagnostics are missing, or show
// work in progress, is a slow or stuck render rather than an idle one and does
// not count. The in-page counters are captured only once the page has reached
// a render stage; when present they can show work the outside view cannot, and
// then disqualify, but their absence says nothing.
export function isIdleRenderTimeout(result: IndexVisitRenderResult): boolean {
  let errors = [
    result.pageUnusableError,
    result.card?.error,
    result.fileExtract?.error,
    result.fileRender?.error,
  ];
  if (!errors.some((e) => e?.error?.title === RENDER_TIMEOUT_TITLE)) {
    return false;
  }
  let d = result.diagnostics;
  if (!d || d.mainThreadResponsive !== true) {
    return false;
  }
  if (
    typeof d.scriptBusyFraction !== 'number' ||
    d.scriptBusyFraction >= IDLE_SCRIPT_BUSY_MAX
  ) {
    return false;
  }
  if (
    !Array.isArray(d.pendingNetworkRequests) ||
    d.pendingNetworkRequests.length > 0
  ) {
    return false;
  }
  let busy = (list: unknown[] | undefined) =>
    Array.isArray(list) && list.length > 0;
  return !(
    busy(d.inFlightModuleImports) ||
    busy(d.cardDocsInFlight) ||
    busy(d.fileMetaDocsInFlight) ||
    busy(d.cardDocLoadsInFlight) ||
    busy(d.fileMetaDocLoadsInFlight)
  );
}

// How long a pass's visits wait for the realm's info before each tab reads it
// for itself.
const VISIT_REALM_INFO_TIMEOUT_MS = 5_000;

export class IndexRunner {
  #indexingInstances = new Map<string, Promise<void>>();
  #reader: Reader;
  #indexWriter: IndexWriter;
  #batch: Batch | undefined;
  #log = logger('index-runner');
  #fetch: typeof globalThis.fetch;
  #perfLog = logger('index-perf');
  #realmPaths: RealmPaths;
  #ignoreData: Record<string, string>;
  #ignoreMap: Map<string, Ignore> | undefined;
  #prerenderer: Prerenderer;
  // What visits each file: renders it, reads its card, and returns what its
  // rows hold (see `IndexVisitProducer`).
  #producer: IndexVisitProducer;
  // The render sessions to visit with, asked for at each visit (see
  // `renewedRenderSessions`).
  #auth: () => string;
  #realmURL: URL;
  #virtualNetwork: VirtualNetwork;
  #moduleCacheContext?: {
    resolvedRealmURL: string;
    cacheScope: CacheScope;
    authUserId: string;
  };
  #realmOwnerUserId: string;
  #definitionLookup: DefinitionLookup;
  #jobInfo: JobInfo;
  // Worker-job priority threaded from `pg-queue` → `tasks/indexer.ts`
  // → here. Forwarded into every prerenderer call site so the
  // prerender server can route by priority. Defaults to `0` for tests
  // / non-job callers that don't carry job context.
  #jobPriority: number;
  #dependencyResolver: IndexRunnerDependencyManager;
  #reportStatus?: (
    jobInfo: JobInfo | undefined,
    status: 'start' | 'finish',
  ) => void;
  #onProgress?: (event: IndexingProgressEvent) => void;
  // Fired the moment this pass's invalidation set is fixed — after
  // `invalidate()` (incremental) / `discoverInvalidations` (from-scratch)
  // and before the visit loop — and only when the batch runs in split mode
  // (`splitPrerenderHtml`). The task wires this to publish the
  // `prerender_html` job, so a free worker can start rendering HTML
  // concurrently with the still-running index pass.
  #onInvalidationsReady?: (args: {
    changes: PrerenderedHtmlChange[];
    loaderEpoch: string;
    // The pass's own id, which its `realm_index_commits` row will carry.
    passId: string;
    // The generation the pass anticipated at setup. Only a guess at the one it
    // commits under; see `PrerenderHtmlArgs.generation` for its one reader.
    provisionalGeneration: number;
  }) => void;
  // Builds the `incremental-index` job a commit enqueues when peer commits
  // keep leaving this pass's rows stale past the validation rounds (see
  // `CommitValidation.followUpJobArgs`).
  #followUpJobArgs?: (
    changes: IncrementalChange[],
    ignoreData: Record<string, string>,
  ) => IncrementalArgs;
  // See the constructor's `aroundPeerRevisit`.
  #aroundPeerRevisit?: <T>(revisit: () => Promise<T>) => Promise<T>;
  // See the constructor's `handoff`.
  #handoff?: PassHandoff;
  // See the constructor's `dependentsLane`.
  #dependentsLane?: Lane;
  // URLs this pass's commit validation added to its invalidation set, in the
  // order the rounds added them. Reported with the pass's invalidations, so
  // the event announcing the pass names them too.
  #validationAddedURLs: string[] = [];
  // The number of the commit-time validation round now re-visiting, or 0
  // outside one. Each round renders under a scope of its own: a peer's commit
  // moved what the pass read, and a prerender tab reuses what it read under
  // one scope without checking it again (see `renderScopeFor`).
  #renderScopeRound = 0;
  // The realm's info for the visits of the current round (see
  // `#readRealmInfoForVisits`).
  #visitRealmInfo: Promise<VisitRealmInfo | undefined> =
    Promise.resolve(undefined);
  readonly stats: Stats = {
    instancesIndexed: 0,
    filesIndexed: 0,
    instanceErrors: 0,
    fileErrors: 0,
    totalIndexEntries: 0,
  };
  // Armed only by a pass whose invalidation set contains an executable — the
  // same condition that mints a fresh loader epoch. A pass that touches no
  // module has nothing to drop: the tab's evaluated graph still describes the
  // modules on disk, and asking it to drop the graph costs a full re-fetch and
  // re-evaluation of every module the first card reaches. That cost is
  // amortized across a large pass and is the whole of a one-row pass, which is
  // what a single card save produces.
  #shouldClearCacheForNextRender = false;
  // Unconditional, unlike the loader drop above: every pass sends this on its
  // first render. Dropping the store is what stops a pass being handed an
  // instance, a cached document, or a local-id pairing another pass left on
  // the tab, and that is true whether or not any module changed. It is also
  // cheap — the instances are rebuilt from documents the pass is fetching
  // anyway — so there is nothing here to trade away.
  #shouldResetStoreForNextRender = true;
  // Identifier for this runner's indexing batch (CS-10758 step 3).
  // Threaded into PrerenderVisitArgs and released from the fromScratch /
  // incremental finally blocks. One runner = one batch: if fromScratch
  // then incremental run on the same instance, they share this id (same
  // warm loader ownership — intended). Populated in the constructor after
  // jobInfo is known so the id is easy to correlate with a job in logs.
  #batchId!: string;
  #idleRenderTimeoutAbortAfter: number;
  #writtenFileRereadDelaysMs: readonly number[];
  #visitReadAhead: number;
  #visitReadAheadChars: number;
  // The re-read budget an incremental pass's visits share (see
  // WrittenFileRereads). Any URL the pass visits can be one another instance
  // just wrote: the job's own writes, and also a dependent or a validation
  // round's URL that a peer's pass committed. So every visit that reads a file
  // as missing re-reads it while the realm's record says it just created the
  // file, and a file the realm has removed is visited as gone at once.
  #visitRereads: WrittenFileRereads | undefined;
  // The search document of the realm.json this pass staged, when it staged
  // one: the routing rules the pass's commit publishes.
  #stagedRealmConfigSearchDoc: Record<string, unknown> | undefined;

  constructor({
    realmURL,
    reader,
    indexWriter,
    definitionLookup,
    virtualNetwork,
    ignoreData = {},
    jobInfo,
    jobPriority,
    reportStatus,
    onProgress,
    onInvalidationsReady,
    followUpJobArgs,
    aroundPeerRevisit,
    handoff,
    dependentsLane,
    prerenderer,
    createIndexVisitProducer = createBrowserIndexVisitProducer,
    auth,
    fetch,
    realmOwnerUserId,
    idleRenderTimeoutAbortAfter = IDLE_RENDER_TIMEOUT_ABORT_AFTER,
    writtenFileRereadDelaysMs = WRITTEN_FILE_REREAD_DELAYS_MS,
    visitReadAhead = VISIT_READ_AHEAD,
    visitReadAheadChars = VISIT_READ_AHEAD_CHARS,
  }: {
    realmURL: URL;
    reader: Reader;
    indexWriter: IndexWriter;
    definitionLookup: DefinitionLookup;
    virtualNetwork: VirtualNetwork;
    ignoreData?: Record<string, string>;
    prerenderer: Prerenderer;
    // Makes the producer that visits each file. Defaults to the browser
    // visit; tests choose another with `indexVisitProducerNamed`.
    createIndexVisitProducer?: CreateIndexVisitProducer;
    auth: () => string;
    fetch: typeof globalThis.fetch;
    realmOwnerUserId: string;
    // Consecutive idle render timeouts after which a from-scratch pass gives
    // up; see IDLE_RENDER_TIMEOUT_ABORT_AFTER. 0 disables the guard.
    idleRenderTimeoutAbortAfter?: number;
    // The delays an incremental pass re-reads a file the realm records through
    // when it reads as missing; see WRITTEN_FILE_REREAD_DELAYS_MS.
    writtenFileRereadDelaysMs?: readonly number[];
    // How many visits the visit loop reads ahead of the one rendering, and
    // how much file content those reads may hold unclaimed; see
    // VISIT_READ_AHEAD and VISIT_READ_AHEAD_CHARS.
    visitReadAhead?: number;
    visitReadAheadChars?: number;
    jobInfo?: JobInfo;
    // Optional override of `jobInfo.priority`. When both are present,
    // `jobPriority` wins — this is the path the worker handler takes
    // so non-`JobInfo` callers (tests) can still set priority
    // explicitly.
    jobPriority?: number;
    reportStatus?(
      jobInfo: JobInfo | undefined,
      status: 'start' | 'finish',
    ): void;
    onProgress?(event: IndexingProgressEvent): void;
    onInvalidationsReady?(args: {
      changes: PrerenderedHtmlChange[];
      loaderEpoch: string;
      passId: string;
      provisionalGeneration: number;
    }): void;
    followUpJobArgs?(
      changes: IncrementalChange[],
      ignoreData: Record<string, string>,
    ): IncrementalArgs;
    // Wraps each commit-validation round that re-visits what a peer's commit
    // left stale, so the caller can tell that work apart from the pass's own.
    aroundPeerRevisit?<T>(revisit: () => Promise<T>): Promise<T>;
    // Lets an incremental pass hand its work to the queued pass behind it in
    // its lane and stop without committing (see `PassHandoff`). The pass
    // stops at the first visit boundary after the handoff, throwing
    // `PassHandedOff`.
    handoff?: PassHandoff;
    // Where an incremental pass leaves its change's dependents when they
    // number more than `WRITER_PASS_DEPENDENTS_LIMIT`: the pass indexes only
    // the files it was given, and its commit enqueues a pass over the
    // dependents in this lane (see `Batch.invalidate`'s
    // `leavesDependentsOver`). That pass starts once this one has committed,
    // so the dependents render against the rows it published. Without it the
    // pass indexes every dependent itself, as it does whenever its lane isn't
    // a writer's own.
    dependentsLane?: Lane;
  }) {
    this.#indexWriter = indexWriter;
    this.#realmPaths = new RealmPaths(realmURL, virtualNetwork);
    this.#reader = reader;
    this.#realmURL = realmURL;
    this.#virtualNetwork = virtualNetwork;
    this.#ignoreData = ignoreData;
    this.#jobInfo = jobInfo ?? {
      jobId: -1,
      reservationId: -1,
      priority: 0,
      queueWaitMs: null,
      concurrencyGroup: null,
      laneFamily: null,
    };
    this.#jobPriority = jobPriority ?? jobInfo?.priority ?? 0;
    this.#batchId = `${this.#jobInfo.jobId}-${uuidv4().slice(0, 8)}`;
    this.#reportStatus = reportStatus;
    this.#onProgress = onProgress;
    this.#onInvalidationsReady = onInvalidationsReady;
    this.#followUpJobArgs = followUpJobArgs;
    this.#aroundPeerRevisit = aroundPeerRevisit;
    this.#handoff = handoff;
    this.#dependentsLane = dependentsLane;
    this.#prerenderer = prerenderer;
    this.#auth = auth;
    this.#producer = createIndexVisitProducer({
      realmURL: this.#realmURL,
      batch: () => this.batch,
      prerenderer: this.#prerenderer,
      auth: this.#auth,
      batchId: this.#batchId,
      renderScopeRound: () => this.#renderScopeRound,
      realmInfo: () => this.#visitRealmInfo,
      consumeClearCacheForRender: () => this.#consumeClearCacheForRender(),
      consumeResetStoreForRender: () => this.#consumeResetStoreForRender(),
      logDebug: (message) => this.#log.debug(message),
      logWarn: (message) => this.#log.warn(message),
    });
    this.#fetch = fetch;
    this.#realmOwnerUserId = realmOwnerUserId;
    this.#idleRenderTimeoutAbortAfter = idleRenderTimeoutAbortAfter;
    this.#writtenFileRereadDelaysMs = writtenFileRereadDelaysMs;
    this.#visitReadAhead = visitReadAhead;
    this.#visitReadAheadChars = visitReadAheadChars;
    this.#definitionLookup = definitionLookup;
    this.#dependencyResolver = new IndexRunnerDependencyManager({
      realmURL: this.#realmURL,
      virtualNetwork: this.#virtualNetwork,
      readDefinitionCacheEntries: async (moduleIds) => {
        if (moduleIds.length === 0) {
          return {};
        }
        let { resolvedRealmURL, cacheScope, authUserId } =
          await this.getModuleCacheContext();
        return await this.#definitionLookup.getCachedDefinitionsBatch({
          moduleUrls: moduleIds,
          cacheScope,
          authUserId,
          resolvedRealmURL,
        });
      },
      getDependencyRows: async (urls) =>
        await this.batch.getDependencyRows(urls),
      getOrderingDependencyRows: async (urls) =>
        await this.batch.getOrderingDependencyRows(urls),
      getInvalidations: () => this.#batch?.invalidations ?? [],
    });
  }

  static async fromScratch(current: IndexRunner): Promise<FromScratchResult> {
    current.#dependencyResolver.reset();
    // A from-scratch pass visits what the realm lists, not files a write
    // named, so a miss in it is a file that is gone.
    current.#visitRereads = undefined;
    let start = Date.now();
    // Between-visit phase walls, assembled onto the job result's `phaseTimings`
    // at the end. `visitLoopMs`, `swapMs` and the swap's attempt counts are set
    // inside the try below.
    let visitLoopMs: number | undefined;
    let swapMs: number | undefined;
    let swapCommit: Omit<BatchDoneResult, 'totalIndexEntries'> | undefined;
    current.#log.debug(
      `${jobIdentity(current.#jobInfo)} starting from scratch indexing`,
    );
    current.#perfLog.debug(
      `${jobIdentity(current.#jobInfo)} starting from scratch indexing for realm ${current.realmURL.href}`,
    );
    let setupStart = Date.now();
    current.#batch = await current.#indexWriter.createBatch(
      current.realmURL,
      current.#virtualNetwork,
      current.#jobInfo,
    );
    let setupMs = Date.now() - setupStart;
    current.#readRealmInfoForVisits();
    // Announce the job at kickoff — before invalidation discovery and
    // pre-warm — so the dashboard shows it immediately. The total starts
    // at 0 and is filled in by the first `file-visited` once the
    // pre-warm + invalidation counts are known.
    current.#onProgress?.({
      type: 'indexing-started',
      realmURL: current.realmURL.href,
      jobId: current.#jobInfo.jobId,
      ...progressLaneOf(current.#jobInfo),
      jobType: 'from-scratch',
      totalFiles: 0,
      files: [],
    });
    let mtimesStart = Date.now();
    let mtimes = await current.batch.getModifiedTimes();
    let mtimesMs = Date.now() - mtimesStart;
    current.#perfLog.debug(
      `${jobIdentity(current.#jobInfo)} completed getting index mtimes in ${mtimesMs} ms`,
    );
    let invalidateStart = Date.now();
    let discoverResult = await current.discoverInvalidations(
      current.realmURL,
      mtimes,
    );
    let discoverMs = Date.now() - invalidateStart;
    let invalidations = discoverResult.urls.map((href) => new URL(href));
    // The from-scratch URL list lives outside the batch's invalidation set
    // until each visit writes its row; feed the loader-epoch scan up front
    // so the epoch is fixed before the enqueue and the first visit. The
    // loader reset reads the same list for the same reason: it is decided
    // before the first visit, and `batch.invalidations` is empty until that
    // visit has already been dispatched.
    current.batch.noteInvalidatedURLs(discoverResult.urls);
    if (passInvalidatesExecutables(discoverResult.urls)) {
      current.#scheduleClearCacheForNextRender();
    }
    current.#perfLog.debug(
      `${jobIdentity(current.#jobInfo)} completed invalidations in ${discoverMs} ms`,
    );
    current.#notifyInvalidationsReady(
      discoverResult.urls,
      new Set(discoverResult.deletedUrls),
    );

    let visitStart = Date.now();
    let orderStart = Date.now();
    invalidations = sortInvalidations(invalidations, current.realmURL);
    invalidations =
      await current.#dependencyResolver.orderInvalidationsByDependencies(
        invalidations,
      );
    let orderMs = Date.now() - orderStart;
    // The index visit runs no module pre-warm: the from-scratch-spawned
    // `prerender_html` job runs the sweep, since that job is where the
    // mid-render `lookupDefinition` sub-prerenders it protects fire (the index
    // visit runs no format components). Any residual `lookupDefinition` during
    // an index visit falls back to the on-demand read-through, which is safe:
    // the PagePool materializes a tab for the sub-prerender rather than
    // queueing it behind the caller.
    let filesCompleted = 0;
    let totalFiles = invalidations.length;
    // One batched read of every visit's created-at + content hash/size, so the
    // per-visit lookups below are served from memory rather than two DB
    // round-trips each across the whole pass.
    await current.batch.prefetchFileMeta(
      current.#visitLocalPaths(invalidations),
    );
    let loopStart = Date.now();
    let resumedRows = current.batch.resumedRows;
    let resumedSkipped = 0;
    try {
      await current.#runVisitLoop(invalidations, {
        abortAfterIdleRenderTimeouts: current.#idleRenderTimeoutAbortAfter,
        // Resume guard. If a previous attempt of this same job already staged
        // URL_X AND the EFS mtime hasn't changed since, skip the visit — the
        // row this attempt resumed from it is still authoritative
        // and `applyBatchUpdates` will promote it (the constructor pre-seeded
        // it into `#invalidations`). If mtime DID change, fall through to a
        // normal visit so the upsert in `updateEntry` overwrites the resumed
        // row with current content.
        skipReason: (url) => {
          let resumedMtime = resumedRows.get(url.href);
          if (resumedMtime === undefined) {
            return undefined;
          }
          let currentMtime = discoverResult.filesystemMtimes[url.href];
          return currentMtime !== undefined && currentMtime === resumedMtime
            ? 'resumed'
            : undefined;
        },
        onSkip: () => {
          resumedSkipped++;
        },
        onVisited: (url) => {
          filesCompleted++;
          current.#onProgress?.({
            type: 'file-visited',
            realmURL: current.realmURL.href,
            jobId: current.#jobInfo.jobId,
            reservationId: current.#jobInfo.reservationId,
            url: url.href,
            filesCompleted,
            totalFiles,
          });
        },
      });
      if (resumedSkipped > 0) {
        current.#perfLog.debug(
          `${jobIdentity(current.#jobInfo)} skipped ${resumedSkipped} URLs already processed by prior attempt`,
        );
      }
      visitLoopMs = Date.now() - loopStart;
      current.#perfLog.debug(
        `${jobIdentity(current.#jobInfo)} completed index visit in ${Date.now() - visitStart} ms`,
      );
      let finalizeStart = Date.now();
      let { totalIndexEntries, ...commit } = await current.batch.done({
        fullRealm: true,
        readHostRouteTypes: () => current.#readHostRouteTypes(true),
        validation: current.#commitValidation(
          new Set(discoverResult.deletedUrls),
          {
            grow: (count) => {
              totalFiles += count;
            },
            onVisited: (url) => {
              filesCompleted++;
              current.#onProgress?.({
                type: 'file-visited',
                realmURL: current.realmURL.href,
                jobId: current.#jobInfo.jobId,
                reservationId: current.#jobInfo.reservationId,
                url: url.href,
                filesCompleted,
                totalFiles,
              });
            },
          },
        ),
      });
      swapMs = Date.now() - finalizeStart - (commit.validationMs ?? 0);
      swapCommit = commit;
      current.#notifyRenderAgainAtCommit();
      current.#perfLog.debug(
        `${jobIdentity(current.#jobInfo)} completed index finalization in ${swapMs} ms`,
      );
      current.stats.totalIndexEntries = totalIndexEntries;
    } finally {
      current.#onProgress?.({
        type: 'indexing-finished',
        realmURL: current.realmURL.href,
        jobId: current.#jobInfo.jobId,
        ...progressLaneOf(current.#jobInfo),
        stats: current.stats,
      });
      // Release the batch's ownership of this realm's affinity on the
      // prerender server. Best-effort: if the prerenderer doesn't
      // implement releaseBatch (older/remote stub), skip silently.
      try {
        await current.#prerenderer.releaseBatch?.({
          batchId: current.#batchId,
          affinityType: 'realm',
          affinityValue: current.realmURL.href,
        });
      } catch (e) {
        current.#log.warn(
          `${jobIdentity(current.#jobInfo)} failed to release prerender batch ${current.#batchId} for ${current.realmURL.href}: ${(e as Error)?.message}`,
        );
      }
    }
    current.#log.debug(
      `${jobIdentity(current.#jobInfo)} completed from scratch indexing in ${Date.now() - start}ms`,
    );
    current.#perfLog.debug(
      `${jobIdentity(current.#jobInfo)} completed from scratch indexing for realm ${
        current.realmURL.href
      } in ${Date.now() - start} ms`,
    );
    return {
      invalidations: [
        ...invalidations.map((url) => url.href),
        ...current.#validationAddedURLs,
      ],
      ignoreData: current.#ignoreData,
      stats: current.stats,
      generation: current.batch.committedGeneration,
      baseGeneration: current.batch.baseGeneration,
      phaseTimings: {
        totalMs: Date.now() - start,
        setupMs,
        mtimesMs,
        discoverMs,
        orderMs,
        ...(visitLoopMs !== undefined ? { visitLoopMs } : {}),
        writeMs: current.batch.writeMs,
        ...(swapMs !== undefined ? { swapMs } : {}),
        ...(swapCommit ?? {}),
      },
    };
  }

  static async incremental(
    current: IndexRunner,
    {
      changes,
      dependents = [],
    }: {
      changes: { url: URL; operation: 'update' | 'delete' }[];
      // Cards to re-index because something they depend on changed (see
      // `IncrementalArgs.dependents`). The pass visits them, but they are not
      // its changes: a setup-phase failure records errors only for the
      // changes, since a dependent's own file is unchanged and its row still
      // describes it.
      dependents?: URL[];
    },
  ): Promise<IncrementalResult> {
    current.#dependencyResolver.reset();
    let start = Date.now();
    // Between-visit phase walls, assembled onto the job result's `phaseTimings`
    // at the end. `visitLoopMs`, `swapMs` and the swap's attempt counts are set
    // inside the try below.
    let visitLoopMs: number | undefined;
    let swapMs: number | undefined;
    let swapCommit: Omit<BatchDoneResult, 'totalIndexEntries'> | undefined;
    let operations = new Map<string, 'update' | 'delete'>();
    for (let { url, operation } of changes) {
      if (operation === 'delete') {
        operations.set(url.href, 'delete');
      } else if (!operations.has(url.href)) {
        operations.set(url.href, 'update');
      }
    }
    // A removal is decided by what the realm holds when the pass runs, not by
    // the change that asked for it. Every removal is published after its file
    // is gone, so a file that is on disk now was written again since, and
    // indexing it as removed would drop the row of a card that exists. The
    // writer that put it back may be the same one, whose publish the queue
    // merged into this job, or another one, whose own pass in its own lane may
    // already have run. Either way this pass indexes the file. So a writer
    // recreating a path never has to wait for the removal's pass, and a removal
    // releases its locks once its bytes are gone.
    let removals = [...operations]
      .filter(([, operation]) => operation === 'delete')
      .map(([href]) => href);
    for (let href of await current.#removalsBackOnDisk(removals)) {
      operations.set(href, 'update');
    }
    current.#visitRereads = new WrittenFileRereads({
      delaysMs: current.#writtenFileRereadDelaysMs,
    });
    let urls = [...operations.keys()].map((href) => new URL(href));
    current.#log.debug(
      `${jobIdentity(current.#jobInfo)} starting from incremental indexing for ${urls.map((u) => u.href).join()}`,
    );

    let setupStart = Date.now();
    current.#batch = await current.#indexWriter.createBatch(
      current.realmURL,
      current.#virtualNetwork,
      current.#jobInfo,
    );
    let setupMs = Date.now() - setupStart;
    current.#readRealmInfoForVisits();
    // Announce the job at kickoff — before invalidation — so the
    // dashboard shows it immediately. The total starts at 0 and the
    // first `file-visited` fills it in once the counts are known.
    current.#onProgress?.({
      type: 'indexing-started',
      realmURL: current.realmURL.href,
      jobId: current.#jobInfo.jobId,
      ...progressLaneOf(current.#jobInfo),
      jobType: 'incremental',
      totalFiles: 0,
      files: [],
    });
    let discoverStart = Date.now();
    urls.forEach((url) =>
      current.#dependencyResolver.invalidateRelationshipDependencyRowCache(url),
    );
    // Incremental indexing does no module pre-warming. Query-backed field
    // expansion during a prerender `_search` reads the `queryFieldDefs`
    // pre-extracted onto each result instance's stored meta
    // (`populateQueryFieldsFromMeta`), so it needs no `modules`-table row
    // for the queried type. The prerender-search definition path is
    // cache-only by design — a read-through there would re-enter the same
    // affinity tab mid-render and deadlock the pool — while definition
    // needs outside it resolve through the on-demand `lookupDefinition`
    // read-through. There is nothing left for a pre-warm pass to
    // front-load here.
    //
    // Invalidation, dependency ordering, and the file-meta prefetch all run
    // before #runVisitLoop, so its per-URL error isolation cannot cover a
    // throw in this phase. Left uncaught, a setup-phase failure would drop the
    // whole batch with nothing recorded — the silent drop. #recordSetupPhaseError
    // writes error docs for the job's URLs; the rethrow still rejects the job
    // so the failure stays visible to job accounting.
    let discoverMs: number;
    let orderMs: number;
    let invalidations: URL[];
    let totalFiles = 0;
    let filesCompleted = 0;
    let hrefs: string[] = [];
    // The outer try's finally covers the setup phase too, so a setup-phase
    // throw still emits the terminal progress event and releases the
    // prerender-server affinity rather than leaking them.
    try {
      try {
        await current.batch.invalidate([...urls, ...dependents], {
          leavesDependents: current.#leavesDependents(),
        });
        discoverMs = Date.now() - discoverStart;
        current.#notifyInvalidationsReady(
          current.batch.invalidations,
          new Set(
            [...operations]
              .filter(([, operation]) => operation === 'delete')
              .map(([href]) => href),
          ),
        );
        let orderStart = Date.now();
        invalidations = sortInvalidations(
          current.batch.invalidations.map((href) => new URL(href)),
          current.realmURL,
        );
        invalidations = prioritizeWrittenURLs(
          invalidations,
          urls,
          current.realmURL,
        );
        invalidations =
          await current.#dependencyResolver.orderInvalidationsByDependencies(
            invalidations,
          );
        orderMs = Date.now() - orderStart;
        if (passInvalidatesExecutables(invalidations.map((url) => url.href))) {
          if (!current.#shouldClearCacheForNextRender) {
            current.#log.debug(
              `${jobIdentity(current.#jobInfo)} detected executable invalidation, scheduling loader reset`,
            );
          }
          current.#scheduleClearCacheForNextRender();
        }
        totalFiles = invalidations.length;
        hrefs = urls.map((u) => u.href);
        // One batched read of the invalidation set's created-at + content
        // hash/size so the per-visit lookups are served from memory. Deletes
        // and resumed URLs that get skipped below just leave unused cache
        // entries — harmless.
        await current.batch.prefetchFileMeta(
          current.#visitLocalPaths(invalidations),
        );
      } catch (setupErr) {
        await current.#recordSetupPhaseError(urls, operations, setupErr);
        throw setupErr;
      }
      let resumedRows = current.batch.resumedRows;
      let resumedSkipped = 0;
      current.#handoff?.watch({
        visits: () => current.batch.invalidations,
        remaining: () => totalFiles - filesCompleted,
        reach: async (urls) =>
          await current.batch.reach(urls.map((url) => new URL(url))),
      });
      let loopStart = Date.now();
      await current.#runVisitLoop(invalidations, {
        skipReason: (url) => {
          if (
            operations.get(url.href) === 'delete' &&
            hrefs.includes(url.href)
          ) {
            // file is deleted, there is nothing to visit
            return 'delete';
          }
          // Previous attempt of this job already staged a row for
          // this URL. `args.changes` is the deterministic seed for
          // incremental jobs; if the file changed again, that's a different
          // changeset enqueued as a separate job. Skip.
          if (resumedRows.has(url.href)) {
            return 'resumed';
          }
          return undefined;
        },
        onSkip: (_url, reason) => {
          if (reason === 'resumed') {
            resumedSkipped++;
          }
        },
        onVisited: (url) => {
          filesCompleted++;
          current.#onProgress?.({
            type: 'file-visited',
            realmURL: current.realmURL.href,
            jobId: current.#jobInfo.jobId,
            reservationId: current.#jobInfo.reservationId,
            url: url.href,
            filesCompleted,
            totalFiles,
          });
          current.#throwIfHandedOff();
        },
      });
      if (resumedSkipped > 0) {
        current.#perfLog.debug(
          `${jobIdentity(current.#jobInfo)} skipped ${resumedSkipped} URLs already processed by prior attempt`,
        );
      }
      visitLoopMs = Date.now() - loopStart;

      // No handoff starts once the commit does, so the pass either commits
      // or hands off, never both.
      await current.#handoff?.stop();
      current.#throwIfHandedOff();

      let finalizeStart = Date.now();
      let { totalIndexEntries, ...commit } = await current.batch.done({
        readHostRouteTypes: () => current.#readHostRouteTypes(false),
        validation: current.#commitValidation(
          new Set(
            [...operations]
              .filter(([, operation]) => operation === 'delete')
              .map(([href]) => href),
          ),
          {
            grow: (count) => {
              totalFiles += count;
            },
            onVisited: (url) => {
              filesCompleted++;
              current.#onProgress?.({
                type: 'file-visited',
                realmURL: current.realmURL.href,
                jobId: current.#jobInfo.jobId,
                reservationId: current.#jobInfo.reservationId,
                url: url.href,
                filesCompleted,
                totalFiles,
              });
            },
          },
        ),
      });
      swapMs = Date.now() - finalizeStart - (commit.validationMs ?? 0);
      swapCommit = commit;
      current.#notifyRenderAgainAtCommit();
      current.stats.totalIndexEntries = totalIndexEntries;
    } finally {
      await current.#handoff?.stop();
      current.#onProgress?.({
        type: 'indexing-finished',
        realmURL: current.realmURL.href,
        jobId: current.#jobInfo.jobId,
        ...progressLaneOf(current.#jobInfo),
        stats: current.stats,
      });
      // Release the batch's ownership of this realm's affinity on the
      // prerender server. Best-effort: if the prerenderer doesn't
      // implement releaseBatch (older/remote stub), skip silently.
      try {
        await current.#prerenderer.releaseBatch?.({
          batchId: current.#batchId,
          affinityType: 'realm',
          affinityValue: current.realmURL.href,
        });
      } catch (e) {
        current.#log.warn(
          `${jobIdentity(current.#jobInfo)} failed to release prerender batch ${current.#batchId} for ${current.realmURL.href}: ${(e as Error)?.message}`,
        );
      }
    }

    current.#log.debug(
      `${jobIdentity(current.#jobInfo)} completed incremental indexing for ${urls.map((u) => u.href).join()} in ${
        Date.now() - start
      }ms`,
    );
    return {
      invalidations: [
        ...invalidations.map((url) => url.href),
        ...current.#validationAddedURLs,
      ],
      invalidatedTypes: current.batch.touchedTypes,
      ignoreData: current.#ignoreData,
      stats: current.stats,
      generation: current.batch.committedGeneration,
      baseGeneration: current.batch.baseGeneration,
      phaseTimings: {
        totalMs: Date.now() - start,
        setupMs,
        discoverMs,
        orderMs,
        ...(visitLoopMs !== undefined ? { visitLoopMs } : {}),
        writeMs: current.batch.writeMs,
        ...(swapMs !== undefined ? { swapMs } : {}),
        ...(swapCommit ?? {}),
      },
    };
  }

  // How this pass leaves a wide fan-out to the pass its commit enqueues (see
  // the constructor's `dependentsLane`): one with no callers, which
  // announces itself when it lands, as a commit's follow-up does.
  #leavesDependents(): LeavesDependents | undefined {
    let lane = this.#dependentsLane;
    let followUpJobArgs = this.#followUpJobArgs;
    if (!lane || !followUpJobArgs) {
      return undefined;
    }
    return {
      over: WRITER_PASS_DEPENDENTS_LIMIT,
      lane,
      jobArgs: (urls) => ({
        ...followUpJobArgs([], this.#ignoreData),
        dependents: urls,
      }),
    };
  }

  // Ends the pass at a visit boundary once its work was handed to a queued
  // pass. Thrown past the visit loop's per-file error handling, like a
  // released job, so nothing is recorded for the files it did not reach.
  #throwIfHandedOff() {
    let toJobId = this.#handoff?.handedOffTo;
    if (toJobId !== undefined) {
      throw new PassHandedOff(toJobId);
    }
  }

  // Which of `removals` have a file on disk again, read through the realm a
  // few at a time: a folder removal can carry thousands of urls, and a burst
  // of reads that size against the realm is what makes a read stall. A read
  // that fails leaves its url a removal, which is what the caller asked for;
  // only a recreate that coincides with the failure goes unindexed, until
  // the recreating writer's own pass or a later one visits the url.
  async #removalsBackOnDisk(removals: string[]): Promise<string[]> {
    let backOnDisk: string[] = [];
    let next = 0;
    let readNext = async () => {
      while (next < removals.length) {
        let href = removals[next++];
        try {
          if (await this.#reader.readFile(new URL(href))) {
            backOnDisk.push(href);
          }
        } catch (err: unknown) {
          this.#log.warn(
            `${jobIdentity(this.#jobInfo)} could not read ${href} to tell whether it was written again after its removal; indexing it as removed: ${stringifyErrorForLog(err)}`,
          );
        }
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(REMOVAL_READ_CONCURRENCY, removals.length) },
        readNext,
      ),
    );
    return backOnDisk;
  }

  // Announce this pass's now-fixed invalidation set, tagged per URL:
  // genuine deletions (the URLs in `deletes`) as 'delete', everything else —
  // fan-out dependents are always re-renders — as 'update'. The HTML job
  // renders the URLs this pass visits plus the fan-out's render-only
  // dependents, which this pass does not visit (see
  // `Batch.renderOnlyInvalidations`). Only fires in split mode; the fused
  // path renders HTML inline and enqueues nothing.
  #notifyInvalidationsReady(visited: string[], deletes: Set<string>) {
    this.#announceToPrerenderHtml(
      [...new Set([...visited, ...this.batch.renderOnlyInvalidations])],
      deletes,
    );
  }

  // Announce what the commit added to the pass's HTML work after the pass
  // had announced its invalidation set: the rows whose stored HTML read the
  // realm's host routes, when the commit changed them (see
  // `Batch.renderAgainAtCommit`). The pass has committed, so the HTML job
  // renders them against the routes it stored.
  #notifyRenderAgainAtCommit() {
    this.#announceToPrerenderHtml(this.batch.renderAgainAtCommit, new Set());
  }

  #announceToPrerenderHtml(urls: string[], deletes: Set<string>) {
    if (
      !this.#onInvalidationsReady ||
      !this.batch.splitPrerenderHtml ||
      urls.length === 0
    ) {
      return;
    }
    this.#onInvalidationsReady({
      changes: urls.map((url) => ({
        url,
        operation: deletes.has(url) ? 'delete' : 'update',
      })),
      loaderEpoch: this.batch.loaderEpoch,
      passId: this.batch.passId,
      provisionalGeneration: this.batch.provisionalGeneration,
    });
  }

  // How this pass's commit handles peer passes of the realm that committed
  // while it ran (see `CommitValidation`). `deletes` are the job's own
  // deletions, for tagging a re-announcement. `progress` keeps the dashboard's
  // count honest as rounds add visits.
  #commitValidation(
    deletes: Set<string>,
    progress: { grow(count: number): void; onVisited(url: URL): void },
  ): CommitValidation {
    let followUpJobArgs = this.#followUpJobArgs;
    return {
      revisit: async (round) => {
        let revisit = () => this.#revisitForPeers(round, deletes, progress);
        return await (this.#aroundPeerRevisit
          ? this.#aroundPeerRevisit(revisit)
          : revisit());
      },
      ...(followUpJobArgs
        ? {
            followUpJobArgs: (urls: string[]) =>
              followUpJobArgs(
                urls.map((url) => ({ url, operation: 'update' as const })),
                this.#ignoreData,
              ),
          }
        : {}),
    };
  }

  // One validation round: re-visits the URLs a peer's commit left stale, the
  // way the pass's own visit loop did, then tells the HTML job what it does
  // not know yet. Everything a visit caches for the pass is dropped first,
  // since a peer has since changed what it read: the per-instance visit
  // guard, the dependency-row caches, the store on the prerender tab, and —
  // when the round touches a module or the loader epoch moved — the tab's
  // loader.
  async #revisitForPeers(
    round: CommitValidationRound,
    deletes: Set<string>,
    progress: { grow(count: number): void; onVisited(url: URL): void },
  ): Promise<void> {
    this.#indexingInstances.clear();
    this.#dependencyResolver.reset();
    this.#renderScopeRound = round.round;
    this.#readRealmInfoForVisits();
    this.#shouldResetStoreForNextRender = true;
    if (round.loaderEpochChanged || passInvalidatesExecutables(round.urls)) {
      this.#scheduleClearCacheForNextRender();
    }
    let urls = sortInvalidations(
      round.urls.map((href) => new URL(href)),
      this.realmURL,
    );
    urls =
      await this.#dependencyResolver.orderInvalidationsByDependencies(urls);
    // The prefetch reads the files' current content hashes, which a peer's
    // write has moved for any file it rewrote.
    await this.batch.prefetchFileMeta(this.#visitLocalPaths(urls));
    this.#validationAddedURLs.push(...round.addedURLs);
    progress.grow(urls.length);
    await this.#runVisitLoop(urls, {
      // Nothing is skipped: a resumed row is exactly what a round replaces,
      // and a URL the job deleted is read again in case a peer has written
      // it back since.
      skipReason: () => undefined,
      onSkip: () => {},
      onVisited: progress.onVisited,
    });
    this.#announceToPrerenderHtml(
      ...validationRoundAnnouncement({
        round,
        invalidations: this.batch.invalidations,
        renderOnlyInvalidations: this.batch.renderOnlyInvalidations,
        deletes,
      }),
    );
    // A later round, or a later full re-announcement, tags these the same way.
    for (let url of round.urls) {
      deletes.delete(url);
    }
  }

  // Local paths for the URLs this pass will visit, keyed the same way the
  // visit's own file-meta lookups are (`realmPaths.local(url)`). URLs outside
  // this realm are skipped — the visit skips them too. Handed to
  // `batch.prefetchFileMeta` so the per-visit created-at / content-meta lookups
  // are served from one batched read instead of a round-trip each.
  #visitLocalPaths(urls: URL[]): string[] {
    let paths: string[] = [];
    for (let url of urls) {
      try {
        paths.push(this.#realmPaths.local(url));
      } catch (_e) {
        // different realm — not visited, so nothing to prefetch
      }
    }
    return paths;
  }

  // The read half of a visit: the file's bytes and the index lookups its
  // render options carry. Touches only the realm and its file-meta rows, so
  // the loop runs it ahead of the visit. A read made ahead stops at a first
  // read that finds no file rather than spend the pass's re-read budget (see
  // `#claimRead`).
  async #readVisit(
    url: URL,
    { ahead }: { ahead: boolean },
  ): Promise<VisitReadOutcome> {
    try {
      let read = await readFileForIndexing({
        url,
        realmURL: this.#realmURL,
        ignoreMap: this.ignoreMap,
        realmPaths: this.#realmPaths,
        reader: this.#reader,
        batch: this.batch,
        jobInfo: this.#jobInfo,
        ...(this.#visitRereads
          ? { writtenFileRereads: this.#visitRereads }
          : {}),
        deferRereads: ahead,
        logDebug: (message) => this.#log.debug(message),
        logInfo: (message) => this.#log.info(message),
        logWarn: (message) => this.#log.warn(message),
      });
      if (!read) {
        return { status: 'skipped', chars: 0 };
      }
      if ('resumeRereads' in read) {
        return { status: 'deferred', deferred: read, chars: 0 };
      }
      return { status: 'read', read, chars: read.content.length };
    } catch (error) {
      return { status: 'error', error, chars: 0 };
    }
  }

  // The read a visit renders from, once the loop is ready to render it. A
  // read made ahead that found no file reads it again here and resumes its
  // re-reads through the pass's budget: a file a peer just wrote can read as
  // missing through a stale view, and the budget's waits are the pass's
  // window of patience for that view to catch up, spent one visit at a time.
  // Misses read ahead concurrently would otherwise spend it in parallel and
  // give up in a fraction of the wall time.
  async #claimRead(
    url: URL,
    readAhead: Promise<VisitReadOutcome> | undefined,
  ): Promise<ClaimedVisitRead> {
    let outcome = await (readAhead ?? this.#readVisit(url, { ahead: false }));
    if (outcome.status !== 'deferred') {
      return outcome;
    }
    try {
      let read = await outcome.deferred.resumeRereads();
      return { status: 'read', read, chars: read.content.length };
    } catch (error) {
      return { status: 'error', error, chars: 0 };
    }
  }

  // The render (tab-bound) half of a visit. Waits on the visit's read and
  // runs the prerender round-trip(s) but never touches the index tables, so a
  // prefetched render can run while the previous visit's rows are still being
  // written. Rejections are folded into the returned outcome — a prefetched
  // render sits un-awaited for a tick, and an escaping rejection there would
  // be an unhandled-rejection rather than something the loop can route to a
  // file-error row.
  async #renderVisit(
    url: URL,
    readAhead: Promise<VisitReadOutcome> | undefined,
  ): Promise<VisitRenderOutcome> {
    let claimedAt = Date.now();
    let indexerVersion: string | null = null;
    try {
      let read = await this.#claimRead(url, readAhead);
      if (read.status === 'error') {
        throw read.error;
      }
      if (read.status === 'skipped') {
        return { status: 'skipped' };
      }
      indexerVersion = this.#producer.version;
      let result = await produceIndexVisit({
        producer: this.#producer,
        url,
        realmURL: this.#realmURL,
        fileRead: read.read,
        claimedAt,
        definitions: this.#definitionLookup,
        jobInfo: this.#jobInfo,
        priority: this.#jobPriority,
        logWarn: (message) => this.#log.warn(message),
      });
      return { status: 'rendered', result };
    } catch (error) {
      return { status: 'error', error, indexerVersion };
    }
  }

  // The bookkeeping + row-write (worker/DB-bound) half of a visit. Runs in
  // the shadow of the next visit's render.
  async #finishVisit(result: IndexVisitRenderResult): Promise<void> {
    await routeIndexVisitResult(result, {
      indexCardWithResult: async (args) => await this.indexCard(args),
      indexFileWithResults: async (args) => await this.indexFile(args),
    });
  }

  // Render-ahead visit loop. Visits are FINISHED strictly in order — the
  // post-render bookkeeping reads prior visits' index rows (dependency-error
  // propagation), and the visit order sequences dependencies before their
  // dependents — but the NEXT visit's render is started before the current
  // visit's bookkeeping + row write, so the tab renders file N+1 while the
  // worker writes file N. Since a render reads only production `boxel_index`
  // (never this pass's uncommitted `boxel_index_pending` rows), rendering
  // ahead cannot observe a write that hasn't landed yet.
  //
  // Ahead of the render cursor, the loop keeps a window of file reads in
  // flight (`#visitReadAhead` visits, capped by the content they hold), in
  // the same visit order, so each render starts with its file already read
  // rather than waiting a realm round-trip between renders. A file can change
  // between its read and its render, as it can between a read and a render
  // with no window at all; the window only widens that gap by a few renders.
  // A write in that gap publishes its own incremental pass, and when that
  // pass commits while this one runs, this pass's commit-time validation
  // re-visits the file and reads it again.
  //
  // `skipReason` suppresses the read and render for URLs a prior attempt
  // already resolved (`'resumed'`) or that were deleted (`'delete'`); it must
  // be pure because the read-ahead, the render prefetch and the finish cursor
  // each call it. Every URL still reports progress in order via `onVisited`.
  async #runVisitLoop(
    invalidations: URL[],
    {
      skipReason,
      onSkip,
      onVisited,
      abortAfterIdleRenderTimeouts = 0,
    }: {
      skipReason: (url: URL) => 'resumed' | 'delete' | undefined;
      onSkip: (url: URL, reason: 'resumed' | 'delete') => void;
      onVisited: (url: URL) => void;
      // When set, the pass throws — abandoning the batch — once this many
      // consecutive visits time out idle (see isIdleRenderTimeout). A
      // from-scratch pass sets it; an incremental pass, whose rows are the
      // only record of a write, does not.
      abortAfterIdleRenderTimeouts?: number;
    },
  ): Promise<void> {
    let n = invalidations.length;
    let renders = new Map<number, Promise<VisitRenderOutcome>>();
    let idleTimeouts: string[] = [];
    // Reads started ahead and not yet claimed by a render, and the content
    // each holds: its recorded size while in flight, its length once read.
    let reads = new Map<number, Promise<VisitReadOutcome>>();
    let readChars = new Map<number, number>();
    let heldChars = 0;
    let readCursor = 0;
    let recordedSize = (url: URL) =>
      this.#realmPaths.inRealm(url)
        ? (this.batch.prefetchedContentSize(this.#realmPaths.local(url)) ?? 0)
        : 0;
    let readAhead = () => {
      while (
        readCursor < n &&
        reads.size < this.#visitReadAhead &&
        heldChars < this.#visitReadAheadChars
      ) {
        let j = readCursor++;
        if (renders.has(j) || skipReason(invalidations[j])) {
          continue;
        }
        let reserved = recordedSize(invalidations[j]);
        let read = this.#readVisit(invalidations[j], { ahead: true });
        reads.set(j, read);
        readChars.set(j, reserved);
        heldChars += reserved;
        void read.then((outcome) => {
          if (reads.get(j) === read) {
            readChars.set(j, outcome.chars);
            heldChars += outcome.chars - reserved;
          }
        });
      }
    };
    let claimRead = (j: number) => {
      let read = reads.get(j);
      reads.delete(j);
      heldChars -= readChars.get(j) ?? 0;
      readChars.delete(j);
      // The render prefetch can pass the read cursor when the window is
      // capped; the visit then reads for itself.
      readCursor = Math.max(readCursor, j + 1);
      readAhead();
      return read;
    };
    // Start the render for the next non-skipped URL at or after `from`,
    // keeping exactly one render in flight ahead of the finish cursor.
    let prefetch = (from: number) => {
      for (let j = from; j < n; j++) {
        if (renders.has(j)) {
          return;
        }
        if (skipReason(invalidations[j])) {
          continue;
        }
        renders.set(j, this.#renderVisit(invalidations[j], claimRead(j)));
        return;
      }
    };
    readAhead();
    prefetch(0);
    for (let i = 0; i < n; i++) {
      let url = invalidations[i];
      let reason = skipReason(url);
      if (reason) {
        onSkip(url, reason);
        onVisited(url);
        prefetch(i + 1);
        continue;
      }
      let outcome = await renders.get(i)!;
      renders.delete(i);
      // A pass the queue has stopped waiting for renders nothing more.
      throwIfJobReleased(this.#jobInfo?.reservationId);
      // Kick off the next render now so its round-trip overlaps the finish
      // work below.
      prefetch(i + 1);
      try {
        if (outcome.status === 'error') {
          throw outcome.error;
        }
        if (outcome.status === 'rendered') {
          await this.#finishVisit(outcome.result);
        }
      } catch (err) {
        await this.#handleVisitError(
          url,
          err,
          outcome.status === 'rendered'
            ? outcome.result.indexerVersion
            : outcome.status === 'error'
              ? outcome.indexerVersion
              : null,
        );
      }
      onVisited(url);
      if (abortAfterIdleRenderTimeouts > 0) {
        if (
          outcome.status === 'rendered' &&
          isIdleRenderTimeout(outcome.result)
        ) {
          idleTimeouts.push(url.href);
        } else {
          idleTimeouts = [];
        }
        if (idleTimeouts.length >= abortAfterIdleRenderTimeouts) {
          // Consecutive idle timeouts are not proof of a broken stack on their
          // own: the visit order groups a definition's instances together, so
          // one card type that hangs on an untracked promise produces the same
          // run. A module the realm does not own settles it — if that cannot
          // render either, nothing in this pass can.
          let canary = await this.#canaryRenderFailure();
          if (!canary) {
            this.#log.warn(
              `${jobIdentity(this.#jobInfo)}: ${idleTimeouts.length} consecutive renders timed out idle (${idleTimeouts.join(', ')}) ` +
                `but ${CANARY_MODULE_ID} renders, so the stack is healthy and these are recorded as the files' own errors`,
            );
            idleTimeouts = [];
            continue;
          }
          // Thrown past #handleVisitError on purpose: this is not one file's
          // failure to isolate but the pass's inability to render anything,
          // and the job's rejection is what carries that to whoever awaits
          // it (readiness, a publish, an operator).
          let message =
            `${jobIdentity(this.#jobInfo)} giving up: the last ${idleTimeouts.length} renders each timed out with the page idle ` +
            `(main thread responsive, no script running, nothing fetching, no module import in flight), and a base module ` +
            `could not render either (${canary}), so the page is waiting on nothing and no file in this pass can render. ` +
            `Check that the prerender's browser can reach the host, realm-server and icons origins. Files: ${idleTimeouts.join(', ')}`;
          this.#log.error(message);
          throw new Error(message);
        }
      }
    }
  }

  // Renders CANARY_MODULE_ID on this pass's affinity and reports why it did
  // not render, or undefined when it did. A module render rather than a card
  // render: it needs nothing from this realm but the loader epoch, and it goes
  // through the same page, host bundle, realm-server and icons origins every
  // visit in the pass depends on.
  async #canaryRenderFailure(): Promise<string | undefined> {
    try {
      let response = await this.#prerenderer.prerenderModule({
        affinityType: 'realm',
        affinityValue: this.#realmURL.href,
        realm: this.#realmURL.href,
        url: CANARY_MODULE_ID,
        auth: this.#auth(),
        priority: this.#jobPriority,
        renderOptions: { loaderEpoch: this.batch.loaderEpoch },
      });
      if (response.status === 'ready') {
        return undefined;
      }
      return (
        response.error?.error?.message ??
        `module render reported status ${response.status}`
      );
    } catch (err) {
      return coerceErrorMessage(
        err,
        'module render threw with no error message',
      );
    }
  }

  async #handleVisitError(
    url: URL,
    err: any,
    indexerVersion: string | null,
  ): Promise<void> {
    if (isCardError(err) && err.status === 404) {
      this.#log.info(
        `${jobIdentity(this.#jobInfo)} tried to visit file ${url.href}, but it no longer exists`,
      );
      return;
    }
    // A transport-level failure of the visit — its prerender-server request
    // timing out/aborting, or a reader/network error — never reaches
    // performCardIndexing/performFileIndexing's own error-entry construction:
    // the visit's producer rejects before `#finishVisit` routes it. (HTML
    // prerendering is a separate job; the request here is the index pass's own
    // visit.) Left uncaught, one file's failure propagates out of the
    // fromScratch/incremental visit loop, skips batch.done(), and discards
    // every other successfully-visited file's rows for the whole job. Persist
    // a file-error row instead so the failure is isolated to this URL,
    // matching the error_doc pattern used for in-band render errors.
    let message = coerceErrorMessage(
      err,
      `Indexing failed for ${url.href} with no error message (${jobIdentity(this.#jobInfo)})`,
    );
    this.#log.warn(
      `${jobIdentity(this.#jobInfo)} failed to index ${url.href}, recording file-error: ${message}`,
    );
    await this.#bufferErrorEntriesFor(
      this.batch,
      url,
      err,
      message,
      indexerVersion,
    );
  }

  // Buffer a file-error row (and, when the URL is or was a card instance, an
  // instance-error row) for `url` into `batch`, preserving last-known-good
  // content. Shared by the per-visit failure isolation (#handleVisitError)
  // and the setup-phase failure path (#recordSetupPhaseError) so both record
  // the same shape of error doc. `indexerVersion` is that of the producer whose
  // visit failed; a setup-phase failure has none, since no file was visited.
  async #bufferErrorEntriesFor(
    batch: Batch,
    url: URL,
    err: any,
    message: string,
    indexerVersion: string | null,
  ): Promise<void> {
    let error = isCardError(err)
      ? serializableError(err)
      : serializableError(
          Object.assign(new CardError(message, { status: 500 }), {
            stack: (err as Error)?.stack,
          }),
        );
    error.message = message;
    // The visit's prerender request failed transiently: it aborted, met a 5xx
    // on the prerender path or lost its connection, as the prerender client
    // marks it (`markVisitRequestFailure`). The failure describes the request,
    // not the file (`isTransientRenderError`), so the writer keeps the file's
    // last good row instead of an error row, and a card linking the file does
    // not inherit it. A request refused for its own reasons carries no marker
    // and is the file's error.
    if (isVisitRequestFailure(err)) {
      error.visitRequestFailure = true;
    }
    let fileEntry: FileErrorIndexEntry = {
      type: 'file-error',
      error,
      indexerVersion,
    };
    await batch.bufferEntry(url, fileEntry);
    this.#dependencyResolver.invalidateRelationshipDependencyRowCache(url);
    this.stats.fileErrors++;
    // `Batch.invalidate()` already tombstoned every type this URL previously
    // had in the index — for an existing card that's both `instance` and
    // `file`. Overwriting only the `file` tombstone above would let
    // batch.done() promote the untouched `instance` tombstone, silently
    // removing a previously-good card from search over a transient error. The
    // index is the oracle for "was this a card?": the batch records which live
    // row types it tombstoned, so an existing card is protected even when the
    // file can't be read — which may be exactly how the visit failed.
    // Re-parsing the source is only the fallback for a brand-new file, which
    // has no prior row to protect but should still surface its failure as an
    // instance error when it's a card. (The setup-phase recovery seeds this
    // batch's live types from the production index first — see
    // seedLiveTypesFromProduction — so an existing card is classified from the
    // index there too, and the reparse runs only for genuinely new files.)
    let isCardInstance =
      batch.tombstonedLiveTypes(url.href)?.includes('instance') ?? false;
    if (!isCardInstance && url.href.endsWith('.json')) {
      try {
        let fileRef = await this.#reader.readFile(url);
        let resource = fileRef?.content
          ? (JSON.parse(fileRef.content)?.data as unknown)
          : undefined;
        isCardInstance = Boolean(resource && isCardResource(resource));
      } catch (parseErr) {
        this.#log.warn(
          `${jobIdentity(this.#jobInfo)} could not determine whether ${url.href} is a card instance after its visit failed: ${(parseErr as Error)?.message}`,
        );
      }
    }
    if (isCardInstance) {
      let instanceEntry: InstanceErrorIndexEntry = {
        type: 'instance-error',
        error,
        indexerVersion,
      };
      await batch.bufferEntry(url, instanceEntry);
      this.stats.instanceErrors++;
    }
  }

  // A throw during the invalidation / dependency-ordering / file-meta-prefetch
  // phase happens before #runVisitLoop starts, so no per-file visit ever runs
  // to attach an error to — and the in-flight batch's staged rows are only
  // fan-out tombstones that were never re-visited, so promoting it via
  // `done()` would delete those dependents. Record the failure on a FRESH
  // batch scoped to just the URLs the job was handed: buffer their error rows
  // and promote only those, leaving the rest of the index untouched. The
  // caller rethrows afterward, rejecting the job — a thrown error gets no
  // in-queue retry (only an expired reservation does), so these error docs
  // are the durable signal that the batch never indexed. They never wedge the
  // URLs, either: error rows are excluded from resume (`loadResumedRows`) and
  // are invalidated like any row, so an expired-reservation re-attempt or any
  // later write touching the URLs re-visits them and replaces the error with
  // fresh content.
  async #recordSetupPhaseError(
    urls: URL[],
    operations: Map<string, 'update' | 'delete'>,
    err: any,
  ): Promise<void> {
    // Deletes are excluded: a delete whose job failed at setup must not be
    // half-applied. Recording an error would resurrect the removed card, and
    // letting the in-flight tombstone promote would apply a delete from a
    // failed job. Leave production untouched — the stale live row clears when
    // a later pass visits the URL (the visit 404s on the missing file and its
    // tombstone promotes) or on the next full reindex.
    let recordUrls = urls.filter((u) => operations.get(u.href) !== 'delete');
    if (recordUrls.length === 0) {
      return;
    }
    let message = coerceErrorMessage(
      err,
      `Indexing failed during the setup phase with no error message (${jobIdentity(this.#jobInfo)})`,
    );
    // Sample the URL list: a bulk push is exactly when this fires, and
    // logging hundreds of URLs in one line defeats log-line limits and
    // searchability. The error docs carry the full per-URL detail.
    let sample = recordUrls
      .slice(0, 5)
      .map((u) => u.href)
      .join(', ');
    this.#log.warn(
      `${jobIdentity(this.#jobInfo)} setup phase failed for ${recordUrls.length} URLs (${sample}${
        recordUrls.length > 5 ? ', …' : ''
      }), recording error docs: ${message}`,
    );
    try {
      let errorBatch = await this.#indexWriter.createBatch(
        this.realmURL,
        this.#virtualNetwork,
        this.#jobInfo,
      );
      // Seed the live-card oracle from the production index so an existing
      // card is written as an instance-error — overwriting the `instance`
      // tombstone the in-flight batch staged under this job's staging id,
      // which this batch shares — rather than having that tombstone
      // promoted and the card deleted.
      await errorBatch.seedLiveTypesFromProduction(recordUrls);
      for (let url of recordUrls) {
        if (errorBatch.resumedRows.has(url.href)) {
          // A prior attempt of this same job already indexed this URL and
          // `done()` will promote that good row — don't clobber it with an
          // error just because this attempt's invalidation phase threw.
          continue;
        }
        try {
          await this.#bufferErrorEntriesFor(
            errorBatch,
            url,
            err,
            message,
            null,
          );
        } catch (bufferErr) {
          this.#log.warn(
            `${jobIdentity(this.#jobInfo)} failed to buffer setup-phase error row for ${url.href}: ${(bufferErr as Error)?.message}`,
          );
        }
      }
      await errorBatch.done();
    } catch (recordErr) {
      // Recording is best-effort: if the failure was a DB outage the recovery
      // write fails too. The caller still rethrows the original error, so the
      // job rejects and the failure stays visible even without error docs.
      this.#log.error(
        `${jobIdentity(this.#jobInfo)} failed to record setup-phase error docs for ${this.realmURL.href}: ${(recordErr as Error)?.message} (original: ${message})`,
      );
    }
  }

  private get batch() {
    if (!this.#batch) {
      throw new Error('Batch is missing');
    }
    return this.#batch;
  }

  get realmURL() {
    return this.#realmURL;
  }

  // When the pass's commit published its rows (see `Batch.committedAt`), or
  // undefined before it commits.
  get committedAt(): number | undefined {
    return this.#batch?.committedAt;
  }

  // The id of the pass's batch, which its `realm_index_commits` row carries,
  // or undefined before the pass has a batch.
  get passId(): string | undefined {
    return this.#batch?.passId;
  }

  // Reads the realm's info once for all the visits of a round, so that no tab
  // waits for a read of its own. It is not awaited here: it runs beside the
  // work that leads up to the first visit. It starts after the pass's batch is
  // made, or the round's number is set, so a peer that commits after the read
  // is one the commit validation sees. A read that fails is left to the tabs.
  #readRealmInfoForVisits() {
    if (this.#producer.kind !== 'browser') {
      return;
    }
    this.#visitRealmInfo = fetchRealmInfo(
      this.#fetch,
      this.realmURL,
      AbortSignal.timeout(VISIT_REALM_INFO_TIMEOUT_MS),
    ).catch((err: unknown) => {
      this.#log.warn(
        `${jobIdentity(this.#jobInfo)} could not read the realm info for this pass's visits; each tab reads it instead: ${stringifyErrorForLog(err)}`,
      );
      return undefined;
    });
  }

  private async getModuleCacheContext() {
    if (this.#moduleCacheContext) {
      return this.#moduleCacheContext;
    }
    this.#moduleCacheContext = await resolveModuleCacheContext({
      fetch: this.#fetch,
      realmURL: this.realmURL,
      realmOwnerUserId: this.#realmOwnerUserId,
    });
    return this.#moduleCacheContext;
  }

  #scheduleClearCacheForNextRender() {
    this.#shouldClearCacheForNextRender = true;
  }

  #consumeClearCacheForRender(): boolean {
    if (!this.#shouldClearCacheForNextRender) {
      return false;
    }
    this.#shouldClearCacheForNextRender = false;
    return true;
  }

  #consumeResetStoreForRender(): boolean {
    if (!this.#shouldResetStoreForNextRender) {
      return false;
    }
    this.#shouldResetStoreForNextRender = false;
    return true;
  }

  private get ignoreMap() {
    if (this.#ignoreMap) {
      return this.#ignoreMap;
    }
    let ignoreMap = new Map<string, Ignore>();
    for (let [url, contents] of Object.entries(this.#ignoreData)) {
      ignoreMap.set(url, ignore().add(contents));
    }
    this.#ignoreMap = ignoreMap;
    return ignoreMap;
  }

  private async discoverInvalidations(
    url: URL,
    indexMtimes: LastModifiedTimes,
  ): Promise<DiscoverInvalidationsResult> {
    return await discoverInvalidations({
      url,
      indexMtimes,
      reader: this.#reader,
      batch: this.batch,
      ignoreMap: this.ignoreMap,
      ignoreData: this.#ignoreData,
      jobInfo: this.#jobInfo,
      logDebug: (message) => this.#log.debug(message),
      perfDebug: (message) => this.#perfLog.debug(message),
    });
  }

  private reportStatus(
    status: 'start' | 'finish',
    url: string,
    resource: LooseCardResource,
    indexerVersion: string | null,
  ) {
    // Resolving the card's adoptsFrom module to an RRI is best-effort
    // telemetry for the jobs dashboard. A malformed reference (e.g. a
    // legacy "/"-prefixed module path that resolveRRI rejects) must not be
    // able to abort the whole indexing job — the card's own error doc,
    // written by performCardIndexing, is the durable signal for a broken
    // reference. So degrade to empty deps and keep going.
    let deps: RealmResourceIdentifier[] = [];
    try {
      deps = [
        this.#virtualNetwork.resolveRRI(
          moduleFrom(resource.meta.adoptsFrom),
          url as RealmResourceIdentifier,
        ),
      ];
    } catch (e) {
      this.#log.warn(
        `${jobIdentity(this.#jobInfo)} could not resolve adoptsFrom module "${moduleFrom(
          resource.meta.adoptsFrom,
        )}" for ${url} while reporting status: ${(e as Error)?.message}`,
      );
    }
    this.#reportStatus?.(
      {
        ...this.#jobInfo,
        url,
        realm: this.#realmURL.href,
        deps,
        indexerVersion,
      },
      status,
    );
  }

  private async indexCard({
    path,
    lastModified,
    resourceCreatedAt,
    resource,
    renderResult,
    diagnostics,
    indexerVersion,
  }: {
    path: LocalPath;
    lastModified: number;
    resourceCreatedAt: number;
    resource: LooseCardResource;
    // Merged card result from the file's index + prerender-html visits.
    renderResult: NonNullable<
      Parameters<typeof performCardIndexing>[0]['precomputedRenderResult']
    >;
    diagnostics?: Diagnostics;
    indexerVersion: string | null;
  }): Promise<void> {
    let fileURL = this.#realmPaths.fileURL(path).href;
    let instanceURL = new URL(
      this.#realmPaths.fileURL(path).href.replace(/\.json$/, ''),
    );
    this.reportStatus('start', fileURL, resource, indexerVersion);
    let deferred: Deferred<void> | undefined;
    try {
      let indexingInstance = this.#indexingInstances.get(fileURL);
      if (indexingInstance) {
        return await indexingInstance;
      }
      deferred = new Deferred<void>();
      this.#indexingInstances.set(fileURL, deferred.promise);
      await performCardIndexing({
        path,
        lastModified,
        resourceCreatedAt,
        resource,
        fileURL,
        instanceURL,
        realmURL: this.#realmURL,
        jobInfo: this.#jobInfo,
        precomputedRenderResult: renderResult,
        diagnostics,
        dependencyResolver: this.#dependencyResolver,
        virtualNetwork: this.#virtualNetwork,
        updateEntry: async (entryURL, entry) =>
          await this.updateEntry(entryURL, { ...entry, indexerVersion }),
        logWarn: (message) => this.#log.warn(message),
      });
    } finally {
      deferred?.fulfill();
      this.reportStatus('finish', fileURL, resource, indexerVersion);
    }
  }

  private async indexFile({
    path,
    lastModified,
    resourceCreatedAt,
    hasModulePrerender,
    isCardInstance,
    extractResult,
    renderResult,
    diagnostics,
    indexerVersion,
  }: {
    path: LocalPath;
    lastModified: number;
    resourceCreatedAt: number;
    hasModulePrerender?: boolean;
    isCardInstance?: boolean;
    // Extract result from the index visit and merged render result from the
    // index + prerender-html visits. Either may be undefined if the visits
    // short-circuited before producing it.
    extractResult?: Parameters<
      typeof performFileIndexing
    >[0]['precomputedExtractResult'];
    renderResult?: Parameters<
      typeof performFileIndexing
    >[0]['precomputedRenderResult'];
    diagnostics?: Diagnostics;
    indexerVersion: string | null;
  }): Promise<void> {
    let fileURL = this.#realmPaths.fileURL(path).href;
    let result = await performFileIndexing({
      path,
      fileURL,
      lastModified,
      resourceCreatedAt,
      hasModulePrerender,
      isCardInstance,
      realmURL: this.#realmURL,
      jobInfo: this.#jobInfo,
      precomputedExtractResult: extractResult,
      precomputedRenderResult: renderResult,
      diagnostics,
      dependencyResolver: this.#dependencyResolver,
      updateEntry: async (entryURL, entry) => {
        await this.#writeEntry(entryURL, { ...entry, indexerVersion });
        this.#dependencyResolver.invalidateRelationshipDependencyRowCache(
          entryURL,
        );
      },
      logWarn: (message) => this.#log.warn(message),
    });

    if (result === 'indexed') {
      this.stats.filesIndexed++;
    } else {
      this.stats.fileErrors++;
    }
  }

  private async updateEntry(
    instanceURL: URL,
    entry: InstanceEntry | InstanceErrorIndexEntry,
  ) {
    let normalizedURL = assertURLEndsWithJSON(instanceURL);
    await this.#writeEntry(normalizedURL, entry);
    this.#dependencyResolver.invalidateRelationshipDependencyRowCache(
      normalizedURL,
    );
    if (entry.type === 'instance') {
      this.stats.instancesIndexed++;
    } else {
      this.stats.instanceErrors++;
    }
  }

  // The single chokepoint every `boxel_index_pending` row write goes through.
  // Hands the row to the batch's write-behind buffer rather than upserting it
  // inline, so the visit loop can start the next file's render while this row
  // (and its neighbors, coalesced into a multi-row upsert) drains. The batch
  // times the physical writes; the job result reads `batch.writeMs`.
  async #writeEntry(url: URL, entry: SearchIndexEntry): Promise<void> {
    // The RealmConfig card is written under its file's URL (realm.json) or
    // its card URL, depending on the visit.
    if (
      entry.type === 'instance' &&
      (url.href === realmConfigHrefFor(this.#realmURL) ||
        url.href === realmConfigCardURL(this.#realmURL).href)
    ) {
      this.#stagedRealmConfigSearchDoc = entry.searchData;
    }
    await this.batch.bufferEntry(url, entry);
  }

  // The definitions of the types the realm's field-match routes name, which
  // the commit validates the routes with and stores the validated tree with
  // (`Batch.done`), so no reader of the routes reads a type when a request
  // comes. Read through the definitions cache, which renders a module it
  // doesn't hold; the index renders the realm's modules anyway. The rules
  // are those this pass leaves: the realm.json it staged, else the one the
  // index holds. A type that can't be read is `'unavailable'`, and its route
  // is dropped with a warning; a read that failed for a reason that may
  // pass is `'transient'`, and a type whose module is there and has an error
  // is `'errored'` (see `Batch.done`).
  //
  // An incremental pass that changed neither realm.json nor any module
  // reads nothing, and resolves to undefined: the commit keeps the stored
  // tree. Every card save is such a pass. A module change may change a
  // route type's fields, so it reads them all.
  async #readHostRouteTypes(
    fullRealm: boolean,
  ): Promise<HostRouteTypeReads | undefined> {
    if (
      !fullRealm &&
      !invalidationsMayChangeHostRoutes(
        this.#realmURL,
        this.batch.invalidations,
      )
    ) {
      return undefined;
    }
    let rules: RawHostRoutingRule[];
    try {
      rules = readRawHostRoutingRules(
        this.#stagedRealmConfigSearchDoc ??
          (await this.batch.realmConfigSearchDoc()),
      );
    } catch (e) {
      this.#log.warn(
        `${jobIdentity(this.#jobInfo)} could not read the host routing rules of ${this.#realmURL.href}: ${e}`,
      );
      return undefined;
    }
    // Shared by the reads below, so each other realm is asked once.
    let contexts = new Map<string, Promise<ModuleCacheContext>>();
    return new Map(
      await Promise.all(
        hostRouteTypeRefs(rules, {
          realmURL: this.#realmURL,
          virtualNetwork: this.#virtualNetwork,
        }).map(
          async (ref) =>
            [
              typeLookupKey(ref),
              await this.#readHostRouteType(ref, contexts),
            ] as const,
        ),
      ),
    );
  }

  async #readHostRouteType(
    ref: ResolvedCodeRef,
    contexts: Map<string, Promise<ModuleCacheContext>>,
  ): Promise<
    HostRouteTypeInfo | 'unavailable' | 'transient' | 'errored' | undefined
  > {
    let keyFor = (codeRef: CodeRef) =>
      internalKeyFor(codeRef, undefined, this.#virtualNetwork);
    let fail = <Read extends 'unavailable' | 'transient' | 'errored'>(
      reason: unknown,
      read: Read,
    ) => {
      this.#log.warn(
        `${jobIdentity(this.#jobInfo)} could not read the definition of ${ref.name} from ${ref.module} for a host route of ${this.#realmURL.href}${read === 'transient' ? ', for a reason that may pass' : ''}: ${reason}`,
      );
      return read;
    };
    let moduleURL: string;
    let entry: Awaited<
      ReturnType<DefinitionLookup['populateDefinitionCacheEntry']>
    >;
    try {
      moduleURL = canonicalURL(ref.module, undefined, this.#virtualNetwork);
      let context = await this.#moduleCacheContextFor(moduleURL, contexts);
      if (context === 'not-found') {
        return fail(`${moduleURL} was not found`, 'unavailable');
      }
      // The definition cache holds a module this pass removed until the pass
      // commits, so a read through it would still find the definition. The
      // module's file says that it is gone.
      if (!(await this.#moduleFileIsThere(moduleURL))) {
        return fail(`${moduleURL} was not found`, 'unavailable');
      }
      entry = await this.#definitionLookup.populateDefinitionCacheEntry({
        moduleURL,
        ...context,
        priority: this.#jobPriority,
      });
    } catch (e) {
      // A request that failed or got no answer: a prerender server, another
      // realm's server, or this realm's read of the module's file, that
      // couldn't be reached or answered with a 5xx.
      return fail(e, 'transient');
    }
    // The module's file is there. A read with no definitions, or with an
    // error that won't pass on its own, is then a module that can't be
    // evaluated, as while its author is editing it.
    if (!entry) {
      return fail('the module has no definitions', 'errored');
    }
    if (entry.error) {
      let error = entry.error.error;
      return fail(
        error.message,
        isTransientRenderError(error) ? 'transient' : 'errored',
      );
    }
    let found =
      entry.definitions[keyFor(ref)] ??
      entry.definitions[
        keyFor({ ...ref, module: moduleURL as RealmResourceIdentifier })
      ];
    if (!found) {
      // The module has no such export: not a card type.
      return undefined;
    }
    if (found.type !== 'definition') {
      return fail(
        found.error.message ?? 'the definition has an error',
        'errored',
      );
    }
    return hostRouteTypeInfo(found, keyFor);
  }

  // Whether the file of a route type's module is there. Another realm has
  // answered for its module by the time this is asked (see
  // `#moduleCacheContextFor`). Only the realm's answer that the file is not
  // there drops the route as an unreadable type; a read that fails, or a 5xx,
  // throws, and the caller keeps the definition the index read before (see
  // `moduleFileIsServed`).
  async #moduleFileIsThere(moduleURL: string): Promise<boolean> {
    let url = this.#virtualNetwork.toURL(moduleURL);
    if (!this.#realmPaths.inRealm(url)) {
      return true;
    }
    let hrefs = hasExecutableExtension(url.href)
      ? [url.href]
      : executableExtensions.map((extension) => `${url.href}${extension}`);
    return await moduleFileIsServed(
      this.#reader,
      hrefs.map((href) => new URL(href)),
    );
  }

  // The cache context a module's definition is read under: this realm's, or,
  // for a module of another realm, that realm's, which the module's own
  // response names. `'not-found'` when the other realm answers that the
  // module isn't there. `contexts` holds the contexts this read has asked
  // for, by realm, and the realm each module named.
  async #moduleCacheContextFor(
    moduleURL: string,
    contexts: Map<string, Promise<ModuleCacheContext>>,
  ): Promise<ModuleCacheContext | 'not-found'> {
    let realmURL = this.#realmURL;
    // `moduleURL` is canonical, so a module of a realm served under a prefix
    // (`@cardstack/base/…`) is in its prefix form, which isn't a URL.
    let url = this.#virtualNetwork.toURL(moduleURL);
    if (!this.#realmPaths.inRealm(url)) {
      let response = await this.#fetch(url.href, { method: 'HEAD' });
      let header = response.headers.get('x-boxel-realm-url');
      if (response.status >= 500) {
        throw new Error(`${moduleURL} answered ${response.status}`);
      }
      if (!response.ok || !header) {
        return 'not-found';
      }
      realmURL = new URL(header);
    }
    let context = contexts.get(realmURL.href);
    if (!context) {
      context = this.#readModuleCacheContext(realmURL);
      contexts.set(realmURL.href, context);
    }
    return await context;
  }

  async #readModuleCacheContext(realmURL: URL): Promise<ModuleCacheContext> {
    let { resolvedRealmURL, cacheScope, authUserId } =
      realmURL.href === this.#realmURL.href
        ? await this.getModuleCacheContext()
        : await resolveModuleCacheContext({
            fetch: this.#fetch,
            realmURL,
            realmOwnerUserId: this.#realmOwnerUserId,
          });
    return {
      realmURL: realmURL.href,
      resolvedRealmURL,
      cacheScope,
      cacheUserId: authUserId,
      prerenderUserId: this.#realmOwnerUserId,
    };
  }
}

// The cache context a module's definition is read under
// (`populateDefinitionCacheEntry`).
interface ModuleCacheContext {
  realmURL: string;
  resolvedRealmURL: string;
  cacheScope: CacheScope;
  cacheUserId: string;
  prerenderUserId: string;
}

// What a commit-validation round re-announces to the pass's HTML job: the
// URLs, and which of them the job deletes. The job renders only after the pass
// commits, so it needs the URLs the round added, and every URL the round
// re-visited needs re-announcing as an update. The HTML job may still hold one
// of those as a deletion: the pass deleted it, a peer wrote it back, and the
// round's visit published it live. Left as a deletion, the job would tombstone
// the card's HTML at the generation the card commits under, which the
// reconcile sweep never revisits. An update for a file that is gone does no
// harm, because the job keeps the tombstone of a file it cannot read. When two
// announcements merge, the update wins, so the correction also reaches a job
// that is still pending. When the loader epoch moved, everything the pass
// holds is re-announced, so no render runs under the superseded epoch and a
// warm tab cannot keep modules older than the ones on disk.
export function validationRoundAnnouncement({
  round,
  invalidations,
  renderOnlyInvalidations,
  deletes,
}: {
  round: Pick<
    CommitValidationRound,
    'urls' | 'addedRenderOnlyURLs' | 'loaderEpochChanged'
  >;
  invalidations: string[];
  renderOnlyInvalidations: string[];
  // The pass's deletions before the round.
  deletes: ReadonlySet<string>;
}): [urls: string[], deletes: Set<string>] {
  let revisited = new Set(round.urls);
  let urls = round.loaderEpochChanged
    ? [...invalidations, ...renderOnlyInvalidations]
    : [...round.urls, ...round.addedRenderOnlyURLs];
  return [
    [...new Set(urls)],
    new Set([...deletes].filter((url) => !revisited.has(url))),
  ];
}

function assertURLEndsWithJSON(url: URL): URL {
  if (!url.href.endsWith('.json')) {
    return new URL(`${url}.json`);
  }
  return url;
}

// Order the pass's visit list so the URLs the triggering write named — the
// pass's targets — come first, in the order they were written, ahead of the
// dependents the invalidation fan-out discovered.
//
// Visit class outranks being a target (see `visitClassRank`), for targets and
// dependents alike: a module is visited before any instance whether or not
// the write named it, because an instance rendering before the module it
// adopts from has no file entry to render against — a failure, not a stale
// read. Ranking class first is also what carries the target-first guarantee
// through `orderInvalidationsByDependencies`, which treats this order as a
// tie-break priority rather than a fixed sequence: inside a dependency cycle
// it has no satisfiable order to offer and ranks the members by priority
// alone, so a module that arrived behind an instance would stay behind it.
//
// Within one class the targets lead, in the order they were written, then the
// dependents in the order they arrived in. Every URL in a class is either a
// target with its own write position or a dependent with its own arrival
// position, so the comparison is total and the result does not depend on the
// sort being stable.
//
// A recorded dependency edge still overrules all of this downstream. What the
// priority decides is the cases the dependency graph leaves open — a
// dependent no persisted `deps` row connects to its target, and a target
// stranded in a dependency cycle — where the ordering falls back to the
// incoming order and would otherwise be free to leave the target last.
//
// This is a guarantee about the order in which a pass writes its rows, not
// about what a concurrent reader can observe: the pass promotes its whole
// staged rows in one transaction (`batch.done()`), so no reader ever sees
// one row of a pass ahead of another.
export function prioritizeWrittenURLs(
  invalidations: URL[],
  written: URL[],
  realmURL: URL,
): URL[] {
  if (invalidations.length < 2) {
    return invalidations;
  }
  let inFanOut = new Set(invalidations.map((url) => url.href));
  // A written URL missing from the fan-out is one the invalidation walk
  // recorded under its node-resolved alias instead. Nothing to rank: the
  // dependency graph and the incoming order decide, as they always have.
  let writePositions = new Map<string, number>();
  for (let url of written) {
    if (inFanOut.has(url.href) && !writePositions.has(url.href)) {
      writePositions.set(url.href, writePositions.size);
    }
  }
  let realmConfigHref = realmConfigHrefFor(realmURL);
  let ranked = invalidations.map((url, arrival) => {
    let writePosition = writePositions.get(url.href);
    return {
      url,
      visitClass: visitClassRank(url, realmConfigHref),
      isDependent: writePosition === undefined ? 1 : 0,
      position: writePosition ?? arrival,
    };
  });
  ranked.sort(
    (a, b) =>
      a.visitClass - b.visitClass ||
      a.isDependent - b.isDependent ||
      a.position - b.position,
  );
  return ranked.map(({ url }) => url);
}

// Visit-class priority, in the order a pass must write the classes:
//
//   0. The realm's RealmConfig card at <realmURL>realm.json — stage its
//      index row first so any /_info query that lands AFTER the
//      pass commits (`batch.done()` swaps boxel_index_pending into
//      boxel_index) sees the RealmConfig overlay and resolves the realm's
//      background and icon. parseRealmInfo's overlay path queries the live
//      `boxel_index` table, which holds no staged rows, so it cannot
//      see realm.json mid-pass; this ordering only guarantees a correct
//      answer at and after the pass-end commit (and on subsequent
//      passes). The realm's name doesn't wait for the commit:
//      parseRealmInfo takes it from the file, and a prerender tab reads
//      realm info again when its render scope moves.
//   1. Non-.json files (modules, source) — file entries must exist before
//      the cards that depend on them are rendered.
//   2. Other .json files.
//
// Class 1 before class 2 is a correctness requirement, not a preference,
// and it holds for a class-2 URL whose dependency on a class-1 URL the index
// has not recorded yet — a brand-new instance and the module it adopts from,
// written by one job. Both orderers below therefore rank by class before
// applying their own tie-break.
function visitClassRank(url: URL, realmConfigHref: string): number {
  if (url.href === realmConfigHref) {
    return 0;
  }
  return url.href.endsWith('.json') ? 2 : 1;
}

function sortInvalidations(urls: URL[], realmURL: URL): URL[] {
  // Class order (see visitClassRank), then lexical by href for determinism.
  let realmConfigHref = realmConfigHrefFor(realmURL);
  return urls.sort((a, b) => {
    let rank =
      visitClassRank(a, realmConfigHref) - visitClassRank(b, realmConfigHref);
    return rank !== 0 ? rank : a.href.localeCompare(b.href);
  });
}
