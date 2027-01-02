import type * as JSONTypes from 'json-typescript';
import { parse } from 'date-fns';
import {
  authorizationMiddleware,
  maybeHandleScopedCSSRequest,
  RealmAuthDataSource,
  fetcher,
  RealmPaths,
  SupportedMimeType,
  fileContentToBytes,
  unixTime,
  logger,
  userIdFromUsername,
  type QueueRunner,
  type TextFileRef,
  type VirtualNetwork,
  type ResponseWithNodeStream,
  type Prerenderer,
  type IndexWriter,
  type QueuePublisher,
  type DBAdapter,
  type CreatePrerenderAuth,
  CachingDefinitionLookup,
} from './index.ts';
import { MatrixClient } from './matrix-client.ts';
import type { MediaCacheAdapter } from './media-cache.ts';
import type { MeteredCharges } from './metered-charges.ts';
import type { OAuthProviderCleanup } from './tasks/oauth-provider-cleanup.ts';
import type { AIBatchSettlement } from './ai-batches.ts';
import type { CreateIndexVisitProducer } from './index-runner/index-visit-producer.ts';
import type { NodeDefinitions } from './node-definitions/node-definitions.ts';
import {
  CODEMOD_APPLY_JOB_TYPE,
  CODEMOD_BATCH_ADVANCE_JOB_TYPE,
} from './jobs/codemod-batch.ts';
import type { NodeVisitSettings } from './shadow-index/check-rows.ts';
import { CODEMOD_DRY_RUN_JOB_TYPE } from './jobs/codemod-dry-run.ts';
import * as Tasks from './tasks/index.ts';
import type {
  WorkerArgs,
  TaskArgs,
  MintRunToken,
  RewriteRealmFiles,
} from './tasks/index.ts';
import type { CreateOAuthTabAuth } from './oauth-tab-token.ts';
import type { AutomationAdmissionChecks } from './automation-admission.ts';
import type { RealmEventContent } from '@cardstack/base/matrix-event';
import { heartbeatJob } from './queue.ts';
import { describeErrorChain } from './describe-error.ts';

export interface Stats extends JSONTypes.Object {
  instancesIndexed: number;
  filesIndexed: number;
  instanceErrors: number;
  fileErrors: number;
  totalIndexEntries: number;
}

// Wall-clock of each phase of an index job outside the per-row server render.
// Populated by the IndexRunner and returned alongside `stats` on the job
// result (persisted to `jobs.result.phaseTimings`), so the ~one-in-four of the
// job wall that falls between server renders decomposes into measured buckets.
// The per-row server render and per-visit client overhead
// (`boxel_index.diagnostics`) account for the rest. Kept off `Stats` — which is
// a `JSONTypes.Object` embedded in other job results and deep-compared in
// tests — so it carries no non-deterministic timing there. All fields
// optional: incremental jobs skip the from-scratch-only phases (mtimes read,
// module pre-warm), and any phase that didn't run stays absent.
export interface IndexPhaseTimings {
  // Whole-job wall, kickoff to return.
  totalMs?: number;
  // From the job's enqueue to the commit that made the pass's rows queryable:
  // the queue wait (`queueClaim.queueWaitMs`) plus the job's run up to its
  // commit, so unlike `totalMs` it counts the wait and stops at the commit.
  // On an `incremental-index` job a write published, it is that write's
  // write-to-queryable latency. A pending job absorbs the writes that arrive
  // while it waits, and it measures from its own enqueue, so it reports the
  // earliest of them. On a `from-scratch-index` job it is the realm's
  // full-reindex time: the realm is searchable on the new index from the
  // commit, and its HTML follows on the spawned `prerender_html` job (see
  // its `indexCommitToHtmlMs`). Absent when no queue claimed the job, and on
  // a pass that handed its work on without committing.
  enqueueToCommitMs?: number;
  // Batch setup before any phase below: `IndexWriter.createBatch` (generation
  // read + resumable pending-row scan). Non-trivial on a retry job or under DB
  // slowness, so it's bucketed rather than left as residue in `totalMs`.
  setupMs?: number;
  // Reading the index's per-file modified times up front (from-scratch only).
  mtimesMs?: number;
  // Invalidation discovery: the from-scratch filesystem walk, or the
  // incremental invalidation fan-out.
  discoverMs?: number;
  // Ordering the invalidation set by dependency so files precede the cards
  // that consume them.
  orderMs?: number;
  // The whole serial visit loop wall. Equals Σ server render
  // (`boxel_index.diagnostics.totalElapsedMs`) + Σ per-visit
  // `indexVisitClientMs` `read`, `renderRpc` and `bookkeeping` + `writeMs`.
  visitLoopMs?: number;
  // Aggregate row-write time across the loop — the Σ of every
  // `batch.updateEntry` INSERT. Tracked here rather than per row because a row
  // cannot time its own write. This is the I/O the visit's tab does not need,
  // so it is the primary candidate to overlap with the next visit.
  writeMs?: number;
  // The final atomic swap: `batch.done()` (realm-meta update, pending → main
  // promotion, obsolete-row prune) in one transaction, then the cleanup of
  // the pending rows it promoted. Excludes `validationMs`.
  swapMs?: number;
  // How many times the swap's transaction ran. More than 1 means a deadlock
  // or serialization failure against a concurrent commit to the same rows
  // rolled it back and it ran again.
  swapAttempts?: number;
  // The part of `swapMs` spent on attempts that rolled back.
  swapRetryMs?: number;
  // The part of `swapMs` the committing attempt spent waiting for the realm's
  // commit lock — for another pass of the same realm to finish committing.
  commitLockWaitMs?: number;
  // The part of `swapMs` after the commit spent deleting the pending rows it
  // promoted and running the janitor. Absent when the swap never committed.
  pendingCleanupMs?: number;
  // What the janitor removed: this realm's pending rows no pass can commit any
  // more — those of jobs that have finished, and ad-hoc stagings idle past
  // the abandonment window — and how many stagings they belonged to. Nonzero
  // means some pass left rows behind: it died before its commit, or its own
  // cleanup failed. Absent when the cleanup failed before the janitor ran.
  janitorRowsCleared?: number;
  janitorStagingsCleared?: number;
  // Present only when a peer pass of the realm committed while this one ran,
  // so its commit checked what the peer's commit made stale. `validationMs`
  // is the wall of those checks plus every round that rolled the commit back
  // to re-visit. `validationRounds` counts the rounds: 0 means the peers
  // touched nothing this pass read. `revisitCount` is the URLs the rounds
  // re-visited, and `extendCount` the peer-committed URLs the pass extended
  // to because they depend on it, both summed across rounds. Each re-visited
  // row carries its round as `boxel_index.diagnostics.validationRound`.
  validationMs?: number;
  validationRounds?: number;
  revisitCount?: number;
  extendCount?: number;
  // The `incremental-index` job the commit enqueued in its own transaction,
  // when the rounds ran out and peers still left rows stale. It re-indexes
  // what was left, in the pass's lane.
  followUpJobId?: number;
  // The `incremental-index` job the commit enqueued in its own transaction
  // to re-index the dependents this pass left to it, and how many it left.
  // Present only when a pass in a writer's own lane reached more dependents
  // than it indexes itself (`WRITER_PASS_DEPENDENTS_LIMIT`); that job runs in
  // the writer's fan-out lane.
  dependentsJobId?: number;
  leftDependents?: number;
}

export interface ReadFileOptions {
  // Called when the realm's response serves no file at the URL, with that
  // response's status: 404 when the realm finds no file there, and another
  // status when it answers otherwise, such as an archived realm's 403 or a
  // redirect to another path.
  onNoFile?: (status: number) => void;
  // Accumulates the read's HTTP timings: one count per request (each URL
  // and each retried attempt), and, summed over those requests, the time
  // spent waiting for response headers, then for the body, then dating the
  // file from the response's metadata.
  timings?: ReadFileTimings;
}

export interface ReadFileTimings {
  requests: number;
  headersMs: number;
  bodyMs: number;
  // Dating a served file from its response. A response with no
  // last-modified header waits here on the realm's modification-time list,
  // which the reader fetches at most once.
  metadataMs: number;
  // Set when the file was read from the volume the realm's files sit on, in
  // place of any request (see `ReadFromDisk`): opening the file, its stats and
  // its bytes.
  diskMs?: number;
}

// Gives the reader of a realm's files for a process that has the volume they
// sit on: one that reads them there, and asks `overHTTP` for what it doesn't
// find. For a realm whose files aren't on the volume it gives `overHTTP`. Both
// reject with a `DiskTimeoutError` when the volume doesn't answer.
export type ReadFromDisk = (
  realmURL: string,
  overHTTP: Reader,
) => Promise<Reader>;

// The volume the realms' files sit on has stalled. The realm server reads the
// same volume, so asking it instead would only move the wait there.
export class DiskTimeoutError extends Error {
  name = 'DiskTimeoutError';
}

export interface Reader {
  readFile: (
    url: URL,
    opts?: ReadFileOptions,
  ) => Promise<TextFileRef | undefined>;
  // A listing the realm server fails to answer reads as no files, unless the
  // caller asks for it to throw.
  mtimes: (opts?: {
    throwOnFailure?: boolean;
  }) => Promise<{ [url: string]: number }>;
}

export interface JobInfo extends JSONTypes.Object {
  jobId: number;
  reservationId: number;
  // Priority of the job this handler is running for, threaded from
  // the queue row (the tier constants live in `queue.ts`). Forwarded
  // into the prerenderer call chain so the prerender server can route
  // by priority. Required because
  // `JSONTypes.Object`'s index signature doesn't accept `undefined`;
  // the queue layer always supplies the value from the row, and tests
  // / non-job callers that mint a synthetic JobInfo can pass
  // `priority: 0`.
  priority: number;
  // Enqueue → reservation claim, measured against the database clock at
  // claim time (the same value the queue's starting-job log line reports).
  // Lets a handler attribute queue wait in its own telemetry without
  // re-querying the jobs table. `| null` rather than `?:` for the same
  // index-signature reason as `priority`; null means the queue couldn't
  // compute it (or the JobInfo is synthetic).
  queueWaitMs: number | null;
  // The lane the job was claimed in, and the lane family it belongs to, as the
  // queue row records them. Together with `queueWaitMs` they say what a job
  // waited behind: another job of its own lane, or the family's exclusive work
  // (see `QueuePublishRequest.laneFamily`). Null on a synthetic JobInfo, and
  // `laneFamily` is null on any job published without a family.
  concurrencyGroup: string | null;
  laneFamily: string | null;
}

export interface StatusArgs {
  jobId?: string;
  status: 'start' | 'finish';
  realm?: string;
  url?: string;
  deps?: string[];
  // The version of the producer that visited `url`, for the error the worker
  // manager records when the worker dies on it. Null for the browser.
  indexerVersion?: string | null;
}

export interface IndexingProgressEvent {
  type: 'indexing-started' | 'file-visited' | 'indexing-finished';
  realmURL: string;
  jobId: number;
  // The reservation the reporting job holds. Carried so a progress report can
  // double as the job's heartbeat: the queue keys heartbeats by reservation,
  // because a job id can have more than one over its life. Optional for
  // callers that mint a synthetic event without a reservation behind it.
  reservationId?: number;
  jobType?: string;
  totalFiles?: number;
  filesCompleted?: number;
  files?: string[];
  url?: string;
  stats?: Stats;
  // The lane the job was claimed in (its `concurrency_group`), on
  // `indexing-started` and `indexing-finished`, so a job's progress log lines
  // say whose pass it is: a writer's lane, the owner's, or the family's
  // exclusive lane. Absent when no queue claimed the job.
  lane?: string;
}

// The job types an `indexJobsOnly` worker registers. The queue's claim
// query only dequeues job types a worker has registered handlers for, so
// restricting registration is what makes such a worker an indexing-only
// lane: it can never be held by a prerender-html sweep (or any other job
// type), no matter how the priority tiers are configured.
export const INDEX_JOB_TYPES = [
  'from-scratch-index',
  'incremental-index',
] as const;

// The job type only a `shadowIndexOnly` worker registers, and the only one it
// registers. Every other worker leaves it out, so the shadow indexer runs on
// its own lane and never takes a worker from indexing (see
// jobs/shadow-index.ts).
export const SHADOW_INDEX_JOB_TYPE = 'shadow_index';

export class Worker {
  #log = logger('worker');
  #indexWriter: IndexWriter;
  #queue: QueueRunner;
  #dbAdapter: DBAdapter;
  #prerenderer: Prerenderer;
  #createIndexVisitProducer: CreateIndexVisitProducer | undefined;
  // See `TaskArgs.nodeDefinitions`.
  readonly nodeDefinitions: NodeDefinitions | undefined;
  #nodeVisitSettings: NodeVisitSettings | undefined;
  #readFromDisk: ReadFromDisk | undefined;
  // See `TaskArgs.definitionLookup`. It has no realm registered, so a process
  // that builds with it outside an index pass tells it of invalidations
  // through a `ModuleCacheInvalidationListener`.
  readonly definitionLookup: CachingDefinitionLookup;
  #queuePublisher: QueuePublisher;
  #virtualNetwork: VirtualNetwork;
  #matrixURL: URL;
  #matrixServerName: string;
  #matrixClientCache: Map<string, MatrixClient> = new Map();
  #realmAuthCache: Map<string, RealmAuthDataSource> = new Map();
  #secretSeed: string;
  #reportStatus: ((args: StatusArgs) => void) | undefined;
  #reportProgress: ((event: IndexingProgressEvent) => void) | undefined;
  #reportRealmEvent: ((event: RealmEventContent) => void) | undefined;
  #rewriteRealmFiles: RewriteRealmFiles | undefined;
  #realmServerMatrixUsername;
  #indexJobsOnly: boolean;
  #shadowIndexOnly: boolean;
  #skipPrerenderHtmlRealms: string[];
  #mediaCacheAdapter: MediaCacheAdapter | undefined;
  #createPrerenderAuth: CreatePrerenderAuth;
  #createOAuthTabAuth: CreateOAuthTabAuth | undefined;
  #mintRunToken: MintRunToken | undefined;
  #automationAdmissionChecks: AutomationAdmissionChecks | undefined;
  #meteredCharges: MeteredCharges | undefined;
  #oauthProviderCleanup: OAuthProviderCleanup | undefined;
  #aiBatchSettlement: AIBatchSettlement | undefined;

  constructor({
    indexWriter,
    queue,
    dbAdapter,
    queuePublisher,
    virtualNetwork,
    matrixURL,
    matrixServerName,
    realmServerMatrixUsername,
    secretSeed,
    reportStatus,
    reportProgress,
    reportRealmEvent,
    rewriteRealmFiles,
    prerenderer,
    createIndexVisitProducer,
    createNodeDefinitions,
    nodeVisitSettings,
    readFromDisk,
    createPrerenderAuth,
    createOAuthTabAuth,
    mintRunToken,
    automationAdmissionChecks,
    indexJobsOnly,
    shadowIndexOnly,
    skipPrerenderHtmlRealms,
    mediaCacheAdapter,
    meteredCharges,
    oauthProviderCleanup,
    aiBatchSettlement,
  }: {
    indexWriter: IndexWriter;
    queue: QueueRunner;
    dbAdapter: DBAdapter;
    queuePublisher: QueuePublisher;
    virtualNetwork: VirtualNetwork;
    matrixURL: URL;
    // The name of the Matrix server the homeserver at `matrixURL` serves
    // (ADR 004 §1.2).
    matrixServerName: string;
    realmServerMatrixUsername: string;
    secretSeed: string;
    prerenderer: Prerenderer;
    // See `TaskArgs.createIndexVisitProducer`.
    createIndexVisitProducer?: CreateIndexVisitProducer;
    // Makes the worker's `TaskArgs.nodeDefinitions`, which reads realms with
    // the worker's own sessions.
    createNodeDefinitions?: (
      args: Pick<TaskArgs, 'getAuthedFetch'>,
    ) => NodeDefinitions;
    // See `TaskArgs.nodeVisitSettings`.
    nodeVisitSettings?: NodeVisitSettings;
    // See `TaskArgs.readFromDisk`.
    readFromDisk?: ReadFromDisk;
    reportStatus?: (args: StatusArgs) => void;
    reportProgress?: (event: IndexingProgressEvent) => void;
    reportRealmEvent?: (event: RealmEventContent) => void;
    // See `TaskArgs.rewriteRealmFiles`.
    rewriteRealmFiles?: RewriteRealmFiles;
    // When true, register handlers only for INDEX_JOB_TYPES so this worker
    // is a dedicated indexing lane — see INDEX_JOB_TYPES above.
    indexJobsOnly?: boolean;
    // When true, register only SHADOW_INDEX_JOB_TYPE, so this worker is the
    // shadow indexer's lane. Otherwise the worker leaves that type out.
    shadowIndexOnly?: boolean;
    skipPrerenderHtmlRealms?: string[];
    // The MediaCache object store, absent when the process has none
    // configured (media-cache tasks then no-op).
    mediaCacheAdapter?: MediaCacheAdapter;
    createPrerenderAuth: CreatePrerenderAuth;
    // See `TaskArgs.createOAuthTabAuth`.
    createOAuthTabAuth?: CreateOAuthTabAuth;
    // See `TaskArgs.mintRunToken`.
    mintRunToken?: MintRunToken;
    // See `TaskArgs.automationAdmissionChecks`.
    automationAdmissionChecks?: AutomationAdmissionChecks;
    // See `TaskArgs.meteredCharges`.
    meteredCharges?: MeteredCharges;
    // See `TaskArgs.oauthProviderCleanup`.
    oauthProviderCleanup?: OAuthProviderCleanup;
    // See `TaskArgs.aiBatchSettlement`.
    aiBatchSettlement?: AIBatchSettlement;
  }) {
    this.#queue = queue;
    this.#indexWriter = indexWriter;
    this.#virtualNetwork = virtualNetwork;
    this.#matrixURL = matrixURL;
    this.#matrixServerName = matrixServerName;
    this.#secretSeed = secretSeed;
    this.#reportStatus = reportStatus;
    this.#reportProgress = reportProgress;
    this.#reportRealmEvent = reportRealmEvent;
    this.#rewriteRealmFiles = rewriteRealmFiles;
    this.#realmServerMatrixUsername = realmServerMatrixUsername;
    this.#dbAdapter = dbAdapter;
    this.#queuePublisher = queuePublisher;
    this.#prerenderer = prerenderer;
    this.#createIndexVisitProducer = createIndexVisitProducer;
    this.#createPrerenderAuth = createPrerenderAuth;
    this.#createOAuthTabAuth = createOAuthTabAuth;
    this.#mintRunToken = mintRunToken;
    this.#automationAdmissionChecks = automationAdmissionChecks;
    this.#indexJobsOnly = indexJobsOnly ?? false;
    this.#shadowIndexOnly = shadowIndexOnly ?? false;
    this.#skipPrerenderHtmlRealms = skipPrerenderHtmlRealms ?? [];
    this.#mediaCacheAdapter = mediaCacheAdapter;
    this.#meteredCharges = meteredCharges;
    this.#oauthProviderCleanup = oauthProviderCleanup;
    this.#aiBatchSettlement = aiBatchSettlement;
    this.#nodeVisitSettings = nodeVisitSettings;
    this.#readFromDisk = readFromDisk;
    this.nodeDefinitions = createNodeDefinitions?.({
      getAuthedFetch: this.makeAuthedFetch.bind(this),
    });
    this.definitionLookup = new CachingDefinitionLookup(
      dbAdapter,
      prerenderer,
      virtualNetwork,
      createPrerenderAuth,
    );
  }

  async run() {
    let taskArgs: TaskArgs = {
      getReader,
      log: this.#log,
      matrixURL: this.#matrixURL.href,
      matrixServerName: this.#matrixServerName,
      dbAdapter: this.#dbAdapter,
      indexWriter: this.#indexWriter,
      prerenderer: this.#prerenderer,
      createIndexVisitProducer: this.#createIndexVisitProducer,
      definitionLookup: this.definitionLookup,
      nodeDefinitions: this.nodeDefinitions,
      nodeVisitSettings: this.#nodeVisitSettings,
      readFromDisk: this.#readFromDisk,
      virtualNetwork: this.#virtualNetwork,
      queuePublisher: this.#queuePublisher,
      getAuthedFetch: this.makeAuthedFetch.bind(this),
      reportStatus: this.reportStatus.bind(this),
      reportProgress: this.reportProgress.bind(this),
      reportRealmEvent: this.reportRealmEvent.bind(this),
      rewriteRealmFiles: this.#rewriteRealmFiles,
      createPrerenderAuth: this.#createPrerenderAuth,
      createOAuthTabAuth: this.#createOAuthTabAuth,
      mintRunToken: this.#mintRunToken,
      automationAdmissionChecks: this.#automationAdmissionChecks,
      mediaCacheAdapter: this.#mediaCacheAdapter,
      skipPrerenderHtmlRealms: this.#skipPrerenderHtmlRealms,
      meteredCharges: this.#meteredCharges,
      oauthProviderCleanup: this.#oauthProviderCleanup,
      aiBatchSettlement: this.#aiBatchSettlement,
    };

    let registrations: Record<string, () => Promise<unknown> | unknown> = {
      'from-scratch-index': () =>
        this.#queue.register(
          `from-scratch-index`,
          Tasks['fromScratchIndex'](taskArgs),
        ),
      'incremental-index': () =>
        this.#queue.register(
          `incremental-index`,
          Tasks['incrementalIndex'](taskArgs),
        ),
      prerender_html: () =>
        this.#queue.register(
          `prerender_html`,
          Tasks['prerenderHtml'](taskArgs),
        ),
      'prerender-html-reconcile': () =>
        this.#queue.register(
          `prerender-html-reconcile`,
          Tasks['prerenderHtmlReconcile'](taskArgs),
        ),
      [SHADOW_INDEX_JOB_TYPE]: () =>
        this.#queue.register(
          SHADOW_INDEX_JOB_TYPE,
          Tasks['shadowIndex'](taskArgs),
        ),
      [CODEMOD_DRY_RUN_JOB_TYPE]: () =>
        this.#queue.register(
          CODEMOD_DRY_RUN_JOB_TYPE,
          Tasks['codemodDryRun'](taskArgs),
        ),
      [CODEMOD_APPLY_JOB_TYPE]: () =>
        this.#queue.register(
          CODEMOD_APPLY_JOB_TYPE,
          Tasks['codemodApply'](taskArgs),
        ),
      [CODEMOD_BATCH_ADVANCE_JOB_TYPE]: () =>
        this.#queue.register(
          CODEMOD_BATCH_ADVANCE_JOB_TYPE,
          Tasks['codemodBatchAdvance'](taskArgs),
        ),
      'media-cache-gc': () =>
        this.#queue.register(`media-cache-gc`, Tasks['mediaCacheGc'](taskArgs)),
      'scoped-css-gc': () =>
        this.#queue.register(`scoped-css-gc`, Tasks['scopedCssGc'](taskArgs)),
      'job-queue-cleanup': () =>
        this.#queue.register(
          `job-queue-cleanup`,
          Tasks['jobQueueCleanup'](taskArgs),
        ),
      'oauth-provider-cleanup': () =>
        this.#queue.register(
          `oauth-provider-cleanup`,
          Tasks['oauthProviderCleanup'](taskArgs),
        ),
      'lint-source': () =>
        this.#queue.register(`lint-source`, Tasks['lintSource'](taskArgs)),
      'full-reindex': () =>
        this.#queue.register(`full-reindex`, Tasks['fullReindex'](taskArgs)),
      'full-reindex-advance': () =>
        this.#queue.register(
          `full-reindex-advance`,
          Tasks['fullReindexAdvance'](taskArgs),
        ),
      'daily-credit-grant': () =>
        this.#queue.register(
          `daily-credit-grant`,
          Tasks['dailyCreditGrant'](taskArgs),
        ),
      'automation-storage-charge': () =>
        this.#queue.register(
          `automation-storage-charge`,
          Tasks['automationStorageCharge'](taskArgs),
        ),
      'automation-tick': () =>
        this.#queue.register(
          `automation-tick`,
          Tasks['automationTick'](taskArgs),
        ),
      'automation-reconcile': () =>
        this.#queue.register(
          `automation-reconcile`,
          Tasks['automationReconcile'](taskArgs),
        ),
      'ai-batch-settle': () =>
        this.#queue.register(
          `ai-batch-settle`,
          Tasks['aiBatchSettle'](taskArgs),
        ),
      'run-command': () =>
        this.#queue.register(`run-command`, Tasks['runCommand'](taskArgs)),
      capture: () =>
        this.#queue.register(`capture`, Tasks['capture'](taskArgs)),
      // An OAuth app's capture, which the same task renders with tab tokens.
      'capture-oauth': () =>
        this.#queue.register(`capture-oauth`, Tasks['capture'](taskArgs)),
      // The job type's former names. Workers roll before realm servers, and a
      // realm server still on a previous revision publishes captures under
      // them; the args are wire-identical, so the same task claims them.
      'capture-card': () =>
        this.#queue.register(`capture-card`, Tasks['capture'](taskArgs)),
      'screenshot-card': () =>
        this.#queue.register(`screenshot-card`, Tasks['capture'](taskArgs)),
    };
    let jobTypes = this.#shadowIndexOnly
      ? [SHADOW_INDEX_JOB_TYPE]
      : this.#indexJobsOnly
        ? (INDEX_JOB_TYPES as readonly string[])
        : Object.keys(registrations).filter(
            (jobType) => jobType !== SHADOW_INDEX_JOB_TYPE,
          );
    await Promise.all(jobTypes.map((jobType) => registrations[jobType]()));
    await this.#queue.start();
  }

  private async makeAuthedFetch(args: WorkerArgs) {
    let matrixClient: MatrixClient;
    if (this.#matrixClientCache.has(this.#realmServerMatrixUsername)) {
      matrixClient = this.#matrixClientCache.get(
        this.#realmServerMatrixUsername,
      )!;

      try {
        if (!(await matrixClient.isTokenValid())) {
          await matrixClient.login();
        }
      } catch (e) {
        this.#log.warn(
          `Failed to validate/refresh matrix token, proceeding without pre-authenticated token`,
          e,
        );
      }
    } else {
      matrixClient = new MatrixClient({
        matrixURL: new URL(this.#matrixURL),
        serverName: this.#matrixServerName,
        username: this.#realmServerMatrixUsername,
        seed: this.#secretSeed,
      });

      this.#matrixClientCache.set(
        this.#realmServerMatrixUsername,
        matrixClient,
      );
    }

    let _fetch: typeof globalThis.fetch | undefined;
    function getFetch() {
      return _fetch!;
    }
    let realmAuthDataSource = this.#realmAuthCache.get(args.realmURL);
    if (!realmAuthDataSource) {
      realmAuthDataSource = new RealmAuthDataSource(matrixClient, getFetch);
      this.#realmAuthCache.set(args.realmURL, realmAuthDataSource);
    }
    let realmUserId = userIdFromUsername(
      args.realmUsername,
      this.#matrixServerName,
    );
    _fetch = fetcher(
      this.#virtualNetwork.fetch,
      [
        async (req, next) => {
          req.headers.set('X-Boxel-Assume-User', realmUserId);
          return next(req);
        },
        async (req, next) => {
          return (await maybeHandleScopedCSSRequest(req)) || next(req);
        },
        // A request to a realm is unsigned until the realm answers one with a
        // 401. A realm whose policy admits callers who aren't signed in never
        // answers `_info` that way: it answers with what such a caller may see
        // of its info. The worker needs the info in full, so it signs in and
        // asks again. A realm anyone may read answers in full either way.
        async (req, next) => {
          let response = await next(req);
          let answeringRealmURL = response.headers.get('x-boxel-realm-url');
          if (
            response.ok &&
            answeringRealmURL &&
            req.url === `${answeringRealmURL}_info` &&
            !req.headers.has('Authorization') &&
            !response.headers.has('x-boxel-realm-public-readable')
          ) {
            await response.body?.cancel().catch(() => {});
            await realmAuthDataSource.reauthenticate(answeringRealmURL);
            return next(req);
          }
          return response;
        },
        authorizationMiddleware(realmAuthDataSource),
      ],
      this.#virtualNetwork,
    );
    return _fetch;
  }

  private reportStatus(args: JobInfo | undefined, status: 'start' | 'finish') {
    if (args?.jobId) {
      this.#reportStatus?.({ ...args, jobId: String(args.jobId), status });
    }
  }

  private reportProgress(event: IndexingProgressEvent) {
    // Progress is also the job's proof of life. Telling the queue here — at
    // the one place every progress report already passes through — is what
    // lets a long pass keep its worker: its deadline measures silence, and
    // this is the job breaking it.
    heartbeatJob(event.reservationId);
    this.#reportProgress?.(event);
  }

  private reportRealmEvent(event: RealmEventContent) {
    this.#reportRealmEvent?.(event);
  }
}

// How long a reader request may go without progress — no response yet, or no
// further bytes of its body — before it is abandoned. Progress resets the
// clock, so a large file that keeps arriving is never cut off; what this ends
// is a request that has stopped moving. The HTTP client's own limits are five
// minutes per phase, which is the time one stuck request would otherwise hold
// an index job's whole visit loop.
export const READER_STALL_TIMEOUT_MS = 60_000;

// A stalled or dropped request is retried once, on a request of its own. A
// failure that a fresh request does not fix is reported to the caller.
const READER_ATTEMPTS = 2;

interface AttemptProgress {
  phase: 'headers' | 'body';
  declaredLength: string | null;
  received: number;
  // The attempt failed in the request or its body read, rather than in what
  // was done with the bytes once they arrived.
  failedInTransfer: boolean;
}

export class ReaderStallError extends Error {
  readonly phase: 'headers' | 'body';
  readonly stallTimeoutMs: number;

  constructor(phase: 'headers' | 'body', stallTimeoutMs: number) {
    super(`no progress for ${stallTimeoutMs}ms while awaiting the ${phase}`);
    this.name = 'ReaderStallError';
    this.phase = phase;
    this.stallTimeoutMs = stallTimeoutMs;
  }
}

interface StallWatchdog {
  signal: AbortSignal;
  // Rejects with a `ReaderStallError` once the watchdog fires; raced against
  // each await so a fetch that does not honor `signal` still lets go.
  stalled: Promise<never>;
  // Starts or restarts the clock for the given phase.
  progress(phase: 'headers' | 'body'): void;
  stop(): void;
}

function stallWatchdog(stallTimeoutMs: number): StallWatchdog {
  let controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let fire!: (error: ReaderStallError) => void;
  let stalled = new Promise<never>((_resolve, reject) => {
    fire = reject;
  });
  // Nothing awaits `stalled` once its request has finished.
  stalled.catch(() => undefined);
  return {
    signal: controller.signal,
    stalled,
    progress(phase) {
      clearTimeout(timer);
      timer = setTimeout(() => {
        let error = new ReaderStallError(phase, stallTimeoutMs);
        controller.abort(error);
        fire(error);
      }, stallTimeoutMs);
    },
    stop() {
      clearTimeout(timer);
    },
  };
}

async function readBodyBytes(
  body: ReadableStream<Uint8Array>,
  watchdog: StallWatchdog,
  onBytes: (count: number) => void,
): Promise<Uint8Array> {
  let reader = body.getReader();
  let chunks: Uint8Array[] = [];
  let total = 0;
  watchdog.progress('body');
  try {
    for (;;) {
      let result = await Promise.race([reader.read(), watchdog.stalled]);
      if (result.done) {
        break;
      }
      let value = result.value;
      chunks.push(value);
      total += value.byteLength;
      onBytes(value.byteLength);
      watchdog.progress('body');
    }
  } catch (error) {
    reader.cancel(error).catch(() => undefined);
    throw error;
  }
  let bytes = new Uint8Array(total);
  let offset = 0;
  for (let chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export function getReader(
  _fetch: typeof globalThis.fetch,
  realmURL: string,
  {
    stallTimeoutMs = READER_STALL_TIMEOUT_MS,
  }: { stallTimeoutMs?: number } = {},
): Reader {
  let readerLog = logger('worker');
  // The realm's own record of every file's modification time, fetched at most
  // once per reader and only when a response does not date its content.
  let realmMtimes: Promise<{ [url: string]: number }> | undefined;
  let parseResponseMetadata = async (
    response: Response,
    url: URL,
  ): Promise<{ lastModified: number; created: number; path: string }> => {
    let lastModifiedRfc7321 = response.headers.get('last-modified');
    let lastModified: number;
    if (lastModifiedRfc7321) {
      // This is RFC-7321 format which is the last modified date format used in HTTP headers
      lastModified = unixTime(
        parse(
          lastModifiedRfc7321.replace(/ GMT$/, 'Z'),
          'EEE, dd MMM yyyy HH:mm:ssX',
          new Date(),
        ).getTime(),
      );
    } else {
      // The body is the file's content whether or not the response dates it,
      // so a missing date costs only precision, never the read. The date is
      // taken from the realm's own modification times instead: that is the
      // value a from-scratch index compares the indexed row against, so a
      // file read this way is not invalidated again while it is unchanged. A
      // file the realm does not list is dated by when it was read, which is
      // no earlier than its content.
      realmMtimes ??= reader.mtimes().catch(() => ({}));
      let mtime = (await realmMtimes)[url.href];
      readerLog.warn(
        `Response for ${url.href} has no 'last-modified' header; using ${
          mtime != null
            ? "the realm's modification time"
            : 'the time it was read'
        }`,
      );
      lastModified = mtime ?? unixTime(Date.now());
    }

    let createdRfc7321 = response.headers.get('x-created');
    let created: number;
    if (createdRfc7321) {
      created = unixTime(
        parse(
          createdRfc7321.replace(/ GMT$/, 'Z'),
          'EEE, dd MMM yyyy HH:mm:ssX',
          new Date(),
        ).getTime(),
      );
    } else {
      created = lastModified; // Default created to lastModified if no created header is present
    }
    let path = new RealmPaths(new URL(realmURL)).local(url);
    return { lastModified, created, path };
  };

  // Runs one read up to `READER_ATTEMPTS` times. Each attempt gets its own
  // request and its own stall clock; `attempt` reports where it got to, so a
  // failure is logged with what the next occurrence needs to explain itself:
  // the phase it stopped in, how long it ran, and how much of the declared
  // body had arrived — a body that stops short of its `Content-Length` points
  // at the server, a response that never starts points at the path to it.
  let withRetries = async <T>(
    operation: string,
    url: URL,
    attempt: (watchdog: StallWatchdog, progress: AttemptProgress) => Promise<T>,
  ): Promise<T> => {
    for (let attemptNumber = 1; ; attemptNumber++) {
      let progress: AttemptProgress = {
        phase: 'headers',
        declaredLength: null,
        received: 0,
        failedInTransfer: false,
      };
      let started = Date.now();
      let watchdog = stallWatchdog(stallTimeoutMs);
      watchdog.progress('headers');
      try {
        return await attempt(watchdog, progress);
      } catch (error: unknown) {
        // A fresh request can get past a stalled or dropped one; it cannot
        // get past a failure in handling bytes that arrived intact.
        let retrying =
          attemptNumber < READER_ATTEMPTS &&
          (error instanceof ReaderStallError || progress.failedInTransfer);
        readerLog.warn(
          `${operation} of ${url.href} failed in ${progress.phase} after ${Date.now() - started}ms ` +
            `(attempt ${attemptNumber}/${READER_ATTEMPTS}, declared Content-Length ${progress.declaredLength ?? 'none'}, ` +
            `received ${progress.received} bytes): ${describeErrorChain(error)}` +
            (retrying ? '; retrying' : ''),
        );
        if (!retrying) {
          throw error;
        }
      } finally {
        watchdog.stop();
      }
    }
  };

  let fetchSource = async (
    url: URL,
    watchdog: StallWatchdog,
    progress: AttemptProgress,
  ): Promise<ResponseWithNodeStream> => {
    let response: ResponseWithNodeStream;
    try {
      response = await Promise.race([
        _fetch(url, {
          headers: {
            Accept: SupportedMimeType.CardSource,
          },
          signal: watchdog.signal,
        }),
        watchdog.stalled,
      ]);
    } catch (error) {
      progress.failedInTransfer = true;
      throw error;
    }
    progress.declaredLength = response.headers.get('content-length');
    return response;
  };

  // Whether the response serves the file at the requested path. The realm
  // answers a source request for a path with no file of its own by redirecting
  // to the file it stands for, such as a card's id to the card's `.json`.
  // Following that redirect would read another file's bytes under this path,
  // so the indexer would record a file at a URL where none exists, one that
  // shares its id with the card. A response redirected to a different path
  // therefore reads as no file, like a 404. A redirect that keeps the path,
  // such as a scheme upgrade in front of the realm, still serves this file.
  let servesFileAt = (url: URL, response: Response): boolean => {
    if (!response.ok) {
      return false;
    }
    if (!response.redirected || !response.url) {
      return true;
    }
    return new URL(response.url).pathname === url.pathname;
  };

  // Release the body of a response the reader won't read, so a native fetch
  // gives its connection back instead of holding it until the body is
  // consumed.
  let releaseBody = async (response: ResponseWithNodeStream): Promise<void> => {
    if (response.nodeStream) {
      response.nodeStream.destroy();
      return;
    }
    await response.body?.cancel().catch(() => undefined);
  };

  // The body half of a read: a response that serves the file at `url` is
  // read to text, with the bytes it was decoded from; any other response
  // reads as no file.
  let readServedContent = async (
    url: URL,
    response: ResponseWithNodeStream,
    watchdog: StallWatchdog,
    progress: AttemptProgress,
    opts: ReadFileOptions | undefined,
  ): Promise<{ content: string; bytes: Uint8Array } | undefined> => {
    if (!servesFileAt(url, response)) {
      opts?.onNoFile?.(response.status);
      await releaseBody(response);
      return undefined;
    }
    let content: string;
    let bytes: Uint8Array;
    try {
      if ('nodeStream' in response && response.nodeStream) {
        // An in-process realm's body is a local file stream with no
        // network beneath it to stall. A byte order mark stays in the
        // text, as Node's own UTF-8 decoding of a buffer keeps it.
        watchdog.stop();
        bytes = await fileContentToBytes({
          content: response.nodeStream,
        });
        content = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
      } else if (response.body) {
        progress.phase = 'body';
        try {
          bytes = await readBodyBytes(
            response.body,
            watchdog,
            (count) => (progress.received += count),
          );
        } catch (error) {
          progress.failedInTransfer = true;
          throw error;
        }
        content = new TextDecoder().decode(bytes);
      } else {
        bytes = new Uint8Array();
        content = '';
      }
    } catch (err: any) {
      // An in-process realm serves file bodies as lazy node streams: the
      // realm checks existence when it builds the response, but the
      // underlying open() happens only when we consume the body here. A
      // file deleted in that window surfaces as an ENOENT on the body
      // read even though the response itself was ok. That is a
      // not-found, same as the !response.ok branch above — callers
      // already treat undefined as "file no longer exists".
      if (err?.code === 'ENOENT') {
        readerLog.info(
          `file ${url.href} disappeared while reading its body (ENOENT); treating as not found`,
        );
        return undefined;
      }
      throw err;
    }
    return { content, bytes };
  };

  let reader: Reader = {
    readFile: (url: URL, opts?: ReadFileOptions) =>
      withRetries('readFile', url, async (watchdog, progress) => {
        let timings = opts?.timings;
        let requestStart = Date.now();
        if (timings) {
          timings.requests++;
        }
        let response: ResponseWithNodeStream;
        try {
          response = await fetchSource(url, watchdog, progress);
        } finally {
          if (timings) {
            timings.headersMs += Date.now() - requestStart;
          }
        }
        let bodyStart = Date.now();
        let served: { content: string; bytes: Uint8Array } | undefined;
        try {
          served = await readServedContent(
            url,
            response,
            watchdog,
            progress,
            opts,
          );
        } finally {
          if (timings) {
            timings.bodyMs += Date.now() - bodyStart;
          }
        }
        if (served === undefined) {
          return undefined;
        }
        let metadataStart = Date.now();
        let metadata: Awaited<ReturnType<typeof parseResponseMetadata>>;
        try {
          metadata = await parseResponseMetadata(response, url);
        } finally {
          if (timings) {
            timings.metadataMs += Date.now() - metadataStart;
          }
        }
        let { lastModified, created, path } = metadata;
        return {
          content: served.content,
          size: served.bytes.byteLength,
          bytes: served.bytes,
          lastModified,
          created,
          path,
          ...(Symbol.for('shimmed-module') in response ||
          response.headers.get('X-Boxel-Shimmed-Module')
            ? { isShimmed: true as const }
            : {}),
        };
      }),

    mtimes: async (opts) => {
      // Env-mode boot race: the realm-server writes its Traefik dynamic
      // route file in `registerService`, but Traefik picks the file up
      // via inotify a short moment later. A worker that begins indexing
      // immediately after the realm-server's `listening` callback fires
      // can hit Traefik's default "404 page not found" before its own
      // route is live. With the current handler logging and returning
      // {} on that response, the from-scratch index finishes with zero
      // files and the realm stays mounted but unindexed for the rest
      // of the process's life. Distinguish the intermediary 404 from a
      // genuine realm-server 404 by checking for the `X-Boxel-Realm-Url`
      // header (every realm-server response carries it; Traefik's
      // default response doesn't). Retry with backoff while the header
      // is absent, so the eventual route-live state resolves naturally
      // and the index actually walks the realm.
      const MAX_ATTEMPTS = 10;
      const BACKOFF_MS = 200;
      let response: Response | undefined;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        response = await _fetch(`${realmURL}_mtimes`, {
          headers: {
            Accept: SupportedMimeType.Mtimes,
          },
        });
        if (response.ok) break;
        let fromRealmServer = response.headers.has('X-Boxel-Realm-Url');
        if (fromRealmServer || attempt === MAX_ATTEMPTS) break;
        console.warn(
          `mtimes for ${realmURL}_mtimes got ${response.status} from intermediary (no X-Boxel-Realm-Url header), retrying (attempt ${attempt}/${MAX_ATTEMPTS}) after ${attempt * BACKOFF_MS}ms`,
        );
        // Cancel the body before backing off — undici holds the
        // underlying connection in a reserved state until the body is
        // consumed or cancelled, and a 10-attempt loop on each indexed
        // realm at boot would otherwise pin sockets across the backoff
        // window for no benefit (the body is Traefik's "404 page not
        // found" which we never use).
        await response.body?.cancel().catch(() => {});
        await new Promise((resolve) =>
          setTimeout(resolve, attempt * BACKOFF_MS),
        );
      }
      if (!response!.ok) {
        let responseText: string;
        try {
          responseText = await response!.text();
        } catch {
          responseText = '';
        }
        let details = responseText ? `: ${responseText}` : '';
        let message = `mtimes request failed for ${realmURL}_mtimes (${response!.status} ${response!.statusText})${details}`;
        if (opts?.throwOnFailure) {
          throw new Error(message);
        }
        console.warn(message);
        return {};
      }
      let {
        data: {
          attributes: { mtimes },
        },
      } = (await response!.json()) as {
        data: { attributes: { mtimes: { [url: string]: number } } };
      };
      return mtimes;
    },
  };
  return reader;
}
