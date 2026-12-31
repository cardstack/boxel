// Isomorphic UUID — matches IndexRunner's batch-id minting.
import { v4 as uuidv4 } from '@lukeed/uuid';
import { heartbeatJob, jobReleased, throwIfJobReleased } from '../queue.ts';

import {
  cardSourceForVisit,
  delay,
  flattenPrerenderHtmlVisitMeta,
  isBrowserTestEnv,
  isCardResource,
  jobIdentity,
  logger,
  MAX_STASHED_CARD_SOURCE_LENGTH,
  addExplicitParens,
  every,
  param,
  query,
  separatedByCommas,
  modulesConsumedInMeta,
  RealmPaths,
  renderScopeFor,
  unixTime,
  type Batch,
  type BatchDoneResult,
  type DeclaredCaptureError,
  type DeclaredCaptureVisitArgs,
  type DeclaredCaptureVisitResult,
  type DefinitionLookup,
  type Diagnostics,
  type Expression,
  type IndexWriter,
  type JobInfo,
  type LooseCardResource,
  type Prerenderer,
  type PrerenderedHtmlChange,
  type PriorCaptureState,
  type Reader,
  type RenderRouteOptions,
  type RenderVisitResponse,
  type Stats,
} from '../index.ts';
import { recordedContentMetaFor } from '../file-meta.ts';
import {
  ANONYMOUS_RENDER,
  putMedia,
  REALM_AUTHORITY_RENDER,
  type MediaCacheAdapter,
} from '../media-cache.ts';
import {
  captureLedgerSourceURL,
  type CaptureManifest,
  type CaptureManifestEntry,
} from '../capture-spec.ts';
import type { DBAdapter } from '../db.ts';
import type { RealmIndexCommitsTable } from '../index-structure.ts';
import type { IndexingProgressEvent } from '../worker.ts';
import { progressLaneOf } from '../jobs/queue-claim.ts';
import type { VirtualNetwork } from '../virtual-network.ts';
import {
  CardError,
  coerceErrorMessage,
  isCardError,
  isVisitRequestFailure,
  serializableError,
} from '../error.ts';
import { resolveFileDefCodeRef } from '../file-def-code-ref.ts';
import { canonicalURL } from './dependency-url.ts';
import {
  bumpPubliclyReadablePrerenderEpoch,
  PROJECTED_CARD_JSON_CACHE_CONTROL,
  type PubliclyReadablePrerender,
} from '../publicly-readable-prerender.ts';
import { SupportedMimeType } from '../supported-mime-type.ts';
import {
  CLIENT_CLASS_HEADER,
  INFRA_CLIENT_CLASS,
} from '../anonymous-access.ts';
import type { SpawningIndexPass } from '../jobs/prerender-html.ts';

// Ceiling on holding a prerender-html job's visits for spawning passes whose
// jobs no worker holds. A pass a worker is running is waited for however long
// it takes (see `awaitSpawningPasses`). Also how long the wait's reads may
// keep failing before the job fails with them.
const SPAWNING_PASS_WAIT_MS = 10 * 60_000;
import { uniqueDeps } from './dependency-collections.ts';
import {
  readServedFile,
  WRITTEN_FILE_REREAD_DELAYS_MS,
  WrittenFileRereads,
} from './written-file-rereads.ts';
import {
  preWarmModulesTable,
  realmCardModulesToWarm,
  resolveModuleCacheContext,
} from './prewarm-modules.ts';

export interface PrerenderHtmlPassArgs {
  realmURL: URL;
  // The invalidation set the spawning index pass computed, tagged per URL:
  // dependents/re-renders as 'update', genuine deletions as 'delete'. The
  // fan-out is never recomputed here.
  changes: PrerenderedHtmlChange[];
  // The index passes that computed the invalidation set. The visits wait
  // until each has committed (a `realm_index_commits` row carries its pass id)
  // or its job has stopped running without committing it. Empty for a job
  // spawned from committed state.
  spawningIndexPasses: SpawningIndexPass[];
  // Read only while `spawningIndexPasses` is empty (see
  // `PrerenderHtmlArgs.generation`): the visits wait for the realm's
  // `current_generation` to reach it.
  generation: number;
  // The queue job that spawned this one. Both halves of an index pass present
  // a prerender tab with the same render scope, so a tab serving them does
  // not discard what it loaded when they alternate. A job with no
  // `spawningIndexPasses` also bounds its `generation` wait by this job's
  // liveness. Null for a job enqueued without a spawning job — its render
  // scope keys off this job's own id.
  spawningJobId: number | null;
  // The realm's loader epoch the spawning pass renders under. Threaded on
  // every visit so each prerender tab this pass touches resets its loader
  // exactly once when the realm's module surface changed.
  loaderEpoch: string;
  // True when a from-scratch index pass spawned this job: run the realm-wide
  // module pre-warm sweep before the format renders begin. False on
  // incremental spawns — the sweep is O(realm module count).
  preWarm: boolean;
  indexWriter: IndexWriter;
  definitionLookup: DefinitionLookup;
  virtualNetwork: VirtualNetwork;
  reader: Reader;
  // Authed fetch, used only to resolve the realm's module-cache scope for
  // pre-warm (public vs private + owner user id).
  fetch: typeof globalThis.fetch;
  // The realm owner the pre-warm's sub-`prerenderModule` renders as, and the
  // user id a private realm's cache is keyed on.
  realmOwnerUserId: string;
  prerenderer: Prerenderer;
  // The render sessions to visit with, asked for at each visit (see
  // `renewedRenderSessions`).
  auth: () => string;
  jobInfo: JobInfo;
  jobPriority?: number;
  onProgress?: (event: IndexingProgressEvent) => void;
  // Declared-capture persistence. Both must be present for the pass to
  // request captures; a worker without a MediaCache configured (or a caller
  // without a direct DB handle) renders HTML exactly as before and writes
  // null manifests.
  dbAdapter?: DBAdapter;
  mediaCacheAdapter?: MediaCacheAdapter;
  // The delays a visit re-reads a file the realm just created through when it
  // reads as missing; see WRITTEN_FILE_REREAD_DELAYS_MS.
  writtenFileRereadDelaysMs?: readonly number[];
}

export interface PrerenderHtmlPassResult {
  invalidations: string[];
  // The realm's committed generation when the visits were released: every row
  // this pass wrote is stamped at or below it.
  generation: number;
  stats: Stats;
  // How long the visits waited for the spawning passes to commit, present
  // when the pass had a database to wait on.
  spawnGateMs?: number;
  // From the commit of the spawning index pass to the commit of the HTML rows
  // this pass rendered for it: the latest ledger `committed_at` among the
  // spawning passes, to this pass's own swap. Spans the queue wait, pre-warm
  // and renders that ran after that commit, so the HTML channel's lag behind
  // the index is read from the job row alone. The ledger stamps
  // `committed_at` inside the index pass's transaction, before its generation
  // update, so a wait on the realm's `realm_generations` row counts here
  // rather than on the index job. The two ends come from two workers' clocks,
  // so skew between them shifts the number; a negative difference reads as 0.
  // Absent for a job with no spawning passes, or none that committed.
  indexCommitToHtmlMs?: number;
  // The pre-warm sweep's wall-clock, present only when it ran (a from-scratch-
  // spawned pass outside the browser). Surfaces on the job result so
  // dashboards attribute the sweep to the job that pays it.
  preWarmMs?: number;
  // The swap's wall-clock, its transaction's attempt counts, and the
  // post-commit cleanup of the pending tables (see `BatchDoneResult`),
  // present once the pass reached its swap.
  swapMs?: number;
  swapAttempts?: number;
  swapRetryMs?: number;
  pendingCleanupMs?: number;
  janitorRowsCleared?: number;
  janitorStagingsCleared?: number;
}

// The `prerender_html` job's visit loop — the HTML channel's analog of the
// incremental index loop in `IndexRunner`. Waits for the spawning index
// passes to commit, stamps each row with its URL's live index generation (see
// `Batch.adoptIndexGenerations`), tombstones the whole invalidation set, then
// visits each 'update' URL with a standalone
// 'prerender-html' visit that renders from card+source (it never reads
// `boxel_index`), writing HTML or render-error rows into
// `prerendered_html_pending`; 'delete' URLs are never visited so their
// tombstones survive. A visit that fails without producing a response
// document at all (its prerender request aborting/timing out, a reader
// error) lands error rows too, via the same per-URL isolation the index
// loop applies (`handleVisitFailure`) — one URL's failure never discards
// the rest of the batch. `batch.done()` swaps the set into production under
// the monotonic generation guard.
export async function runPrerenderHtmlPass({
  realmURL,
  changes,
  spawningIndexPasses,
  generation,
  spawningJobId,
  loaderEpoch,
  preWarm,
  indexWriter,
  definitionLookup,
  virtualNetwork,
  reader,
  fetch,
  realmOwnerUserId,
  prerenderer,
  auth,
  jobInfo,
  jobPriority,
  onProgress,
  dbAdapter,
  mediaCacheAdapter,
  writtenFileRereadDelaysMs = WRITTEN_FILE_REREAD_DELAYS_MS,
}: PrerenderHtmlPassArgs): Promise<PrerenderHtmlPassResult> {
  let log = logger('prerender-html-runner');
  let perfLog = logger('index-perf');
  let start = Date.now();
  let writtenFileRereads = new WrittenFileRereads({
    delaysMs: writtenFileRereadDelaysMs,
  });
  // realm + spawning index jobs ride on every log line so the render channel
  // can be correlated back to the index passes that spawned it.
  let jobTag = `${jobIdentity(jobInfo)} [realm: ${realmURL.href}] [spawning index jobs: ${[...new Set(spawningIndexPasses.map((pass) => pass.jobId))].join(', ') || 'none'}]`;
  let batchId = `${jobInfo.jobId}-${uuidv4().slice(0, 8)}`;
  let realmPaths = new RealmPaths(realmURL, virtualNetwork);
  let stats: Stats = {
    instancesIndexed: 0,
    filesIndexed: 0,
    instanceErrors: 0,
    fileErrors: 0,
    totalIndexEntries: 0,
  };

  log.debug(
    `${jobTag} starting prerender-html pass for ${changes.length} changes`,
  );

  // Delete-sticky dedupe, mirroring the incremental index loop: coalesced
  // publishes are already merged this way, but a single publish may still
  // carry duplicates.
  let operations = new Map<string, 'update' | 'delete'>();
  for (let { url, operation } of changes) {
    if (operation === 'delete') {
      operations.set(url, 'delete');
    } else if (!operations.has(url)) {
      operations.set(url, 'update');
    }
  }
  let totalFiles = operations.size;

  let batch = await indexWriter.createBatch(realmURL, virtualNetwork, jobInfo, {
    prerenderHtmlOnly: true,
  });

  // The job's URL set arrives fully computed in its args, so the progress row
  // opens with the render denominator rather than the index runner's zero. A
  // from-scratch-spawned job then grows this total during pre-warm below (the
  // sweep's module count isn't known until its dep analysis runs), so the
  // `file-visited` events carry the combined total — the event sink adopts the
  // latest `totalFiles` it sees. The jobType matches the queue's
  // `jobs.job_type` value so both spell the job the same way.
  onProgress?.({
    type: 'indexing-started',
    realmURL: realmURL.href,
    jobId: jobInfo.jobId,
    ...progressLaneOf(jobInfo),
    reservationId: jobInfo.reservationId,
    jobType: 'prerender_html',
    totalFiles,
    files: [],
  });

  let filesCompleted = 0;

  // Pre-warm the module definition cache before the format renders fire. The
  // realm-wide `.gts` / `.gjs` sweep is the layer that matters here: it primes
  // the sibling card modules referenced by *string* in query-backed field
  // renders (`<Search @query={{filter: {type: {module: '.../author.gts', name: 'Author'}}}}>`),
  // so a mid-render `lookupDefinition` hits a populated row instead of spawning
  // a same-affinity sub-`prerenderModule` that would stall the tab pool.
  //
  // Runs only when a from-scratch pass spawned this job (`preWarm`) — the sweep
  // is O(realm module count). Skipped in the browser: host tests run a Realm
  // inside a Chrome tab with no separate prerender server and no tab pool, and
  // populating the definition cache there bakes in keys the host's
  // card-reference-prefix reader can't match. The realm-wide list is re-derived
  // from `reader.mtimes()` rather than threaded through args — it mirrors the
  // index job's own source of truth and keeps the job payload from carrying an
  // O(realm) module list through every coalesce merge. Pre-warmed modules and
  // the files rendered below share one `totalFiles`, so the dashboard bar spans
  // both phases. Best-effort: a failure is warned and the format renders
  // populate the cache on demand. A retried job re-sweeps the whole realm (the
  // visit loop's resume-skip has no pre-warm analog), which is cheap — the
  // second attempt's populate calls hit the cache as O(1) reads, no re-renders.
  let preWarmMs: number | undefined;
  let swapMs: number | undefined;
  let swapCommit: Omit<BatchDoneResult, 'totalIndexEntries'> | undefined;
  if (preWarm && !isBrowserTestEnv()) {
    let preWarmStart = Date.now();
    try {
      let allRealmCardModules = await realmCardModulesToWarm(realmURL, reader);
      // Info, not debug: the sweep can hold this worker for minutes on a
      // module-heavy realm, and with few workers everything queued behind it
      // waits that long. CI logs need the sweep's span attributable without a
      // log-level override.
      log.info(
        `${jobTag} module pre-warm sweep starting (${allRealmCardModules.length} realm card modules)`,
      );
      let updateURLs = [...operations]
        .filter(([, operation]) => operation === 'update')
        .map(([url]) => new URL(url));
      let preWarmedCount = await preWarmModulesTable({
        realmURL,
        invalidations: updateURLs,
        allRealmCardModules,
        definitionLookup,
        virtualNetwork,
        reader,
        getDependencyRows: (urls) => batch.getDependencyRows(urls),
        getModuleCacheContext: () =>
          resolveModuleCacheContext({ fetch, realmURL, realmOwnerUserId }),
        prerenderUserId: realmOwnerUserId,
        jobPriority: jobPriority ?? 0,
        jobInfo,
        log,
        perfLog,
        onModuleWarmed: ({ moduleUrl, warmedCount, totalToWarm }) => {
          filesCompleted = warmedCount;
          totalFiles = totalToWarm + operations.size;
          onProgress?.({
            type: 'file-visited',
            realmURL: realmURL.href,
            jobId: jobInfo.jobId,
            reservationId: jobInfo.reservationId,
            url: moduleUrl,
            filesCompleted,
            totalFiles,
          });
        },
      });
      totalFiles = preWarmedCount + operations.size;
      log.info(
        `${jobTag} module pre-warm sweep completed (${preWarmedCount} modules warmed) in ${Date.now() - preWarmStart} ms`,
      );
    } catch (e) {
      log.warn(
        `${jobTag} module pre-warm failed; the format renders will populate the definition cache on demand: ${(e as Error)?.message}`,
      );
    }
    preWarmMs = Date.now() - preWarmStart;
  }

  // Hold the visits until the spawning passes have committed. A visit's own
  // card + source come from the reader, but anything its renders load lazily
  // — a linked card only a capture-only capture component reads is the
  // canonical case — is served from `boxel_index`, which a spawning pass swaps
  // only at its commit. This job is enqueued as soon as the invalidation set
  // is known (deliberately, so queue latency and the module pre-warm above
  // overlap the tail of the index pass), so ungated visits can read pre-edit
  // documents and persist superseded linked data.
  let spawnGateMs: number | undefined;
  let spawningCommittedAt: number | undefined;
  if (dbAdapter) {
    let gate = await awaitSpawningPasses({
      dbAdapter,
      realmURL,
      spawningIndexPasses,
      generation,
      spawningJobId,
      jobInfo,
    });
    spawnGateMs = gate.waitMs;
    spawningCommittedAt = gate.lastCommittedAt;
    if (gate.uncommitted.length === 0) {
      if (gate.waitMs > 1000) {
        perfLog.debug(
          `${jobTag} spawning-pass gate held the visits ${gate.waitMs} ms`,
        );
      }
    } else {
      log.warn(
        `${jobTag} ${gate.superseded ? 'rendering nothing' : 'rendering against the committed index'}: ${gate.uncommitted.join('; ')}`,
      );
    }
    if (gate.superseded) {
      // The retry computes the replaced pass's invalidation set again and
      // queues a render of it that waits for the retry's own commit. URLs that
      // a reconcile repair merged into this job may not be in that set. They
      // stay stale until the next reconcile sweep queues them again.
      operations.clear();
      totalFiles = filesCompleted;
    }
  }

  // With the spawning passes committed, every row this pass writes takes its
  // URL's live index generation, so a peer pass that committed in between
  // cannot leave the stamps and the index rows they describe disagreeing.
  // The tombstones seeded next are rows too, so they follow the adoption.
  let renderGeneration = await batch.adoptIndexGenerations([
    ...operations.keys(),
  ]);
  jobTag = `${jobTag} [generation: ${renderGeneration}]`;
  // Read before any publicly readable prerender starts, so a change to what a
  // visitor who isn't signed in may read that lands while this pass renders
  // leaves its copies stale, and the reconcile sweep renders them again.
  let publiclyReadablePrerenderEpoch = batch.rendersPubliclyReadablePrerender
    ? await batch.readPubliclyReadablePrerenderEpoch()
    : undefined;
  // When a card such a visitor could read under this epoch no longer is, the
  // epoch moves at once, so every copy this realm serves goes stale and the
  // reconcile sweep renders it again: a card another card shows through a
  // search is not that card's dependency. It moves before the card's row is
  // written, so a pass that stops before its swap commits, or a retry that
  // skips the rows a previous attempt wrote, can't leave the epoch where it
  // was. Once a pass is enough: the copies it stamps after are stale too.
  let epochBumped = false;
  let bumpEpochOnce = async (url: string) => {
    if (epochBumped || !dbAdapter) {
      return;
    }
    epochBumped = true;
    log.info(
      `${jobTag} ${url}, which a visitor who isn't signed in could read, no longer is, so the realm's publicly readable prerenders are rendered again`,
    );
    await bumpPubliclyReadablePrerenderEpoch(dbAdapter, realmURL.href);
  };
  let renderScope = await renderScopeForJob({
    dbAdapter,
    realmURL,
    spawningJobId,
    spawningIndexPasses,
    renderGeneration,
    jobInfo,
    onOwnScope: (reason) =>
      perfLog.debug(`${jobTag} renders under its own scope: ${reason}`),
  });
  await batch.seedPrerenderedHtmlInvalidations(
    [...operations].map(([url, operation]) => ({ url, operation })),
  );

  // One batched read of every rendered URL's content hash/size so the
  // per-visit getContentMeta lookups are served from memory rather than a DB
  // round-trip each. Deletes aren't visited, so they're excluded; URLs outside
  // this realm are skipped the same way the visit skips them.
  let prefetchPaths: string[] = [];
  for (let [href, operation] of operations) {
    if (operation === 'delete') {
      continue;
    }
    try {
      prefetchPaths.push(realmPaths.local(new URL(href)));
    } catch (_e) {
      // different realm — not visited
    }
  }
  await batch.prefetchFileMeta(prefetchPaths);

  let resumedRows = batch.resumedRows;
  let resumedSkipped = 0;
  let tombstoned = 0;
  try {
    for (let [href, operation] of operations) {
      // A pass the queue has stopped waiting for renders nothing more.
      throwIfJobReleased(jobInfo.reservationId);
      if (operation === 'delete') {
        // Deletion is the explicit threaded operation: never visited, the
        // up-front tombstone survives to the swap.
        tombstoned++;
      } else if (resumedRows.has(href)) {
        // A previous attempt of this job already rendered this URL.
        // `args.changes` is the deterministic seed, so the resumed row is
        // authoritative for this job.
        resumedSkipped++;
      } else {
        try {
          await visitForPrerenderedHtml({
            url: new URL(href),
            realmURL,
            renderScope,
            realmPaths,
            reader,
            batch,
            prerenderer,
            virtualNetwork,
            auth: auth(),
            batchId,
            jobInfo,
            jobPriority,
            loaderEpoch,
            stats,
            log,
            dbAdapter,
            mediaCacheAdapter,
            writtenFileRereads,
            publiclyReadablePrerenderEpoch,
            onBecameUnreadableToAnonymous: bumpEpochOnce,
          });
        } catch (err) {
          await handleVisitFailure({
            url: new URL(href),
            err,
            batch,
            reader,
            virtualNetwork,
            publiclyReadablePrerenderEpoch,
            onBecameUnreadableToAnonymous: bumpEpochOnce,
            jobInfo,
            stats,
            log,
          });
        }
      }
      filesCompleted++;
      onProgress?.({
        type: 'file-visited',
        realmURL: realmURL.href,
        jobId: jobInfo.jobId,
        reservationId: jobInfo.reservationId,
        url: href,
        filesCompleted,
        totalFiles,
      });
    }
    if (resumedSkipped > 0) {
      perfLog.debug(
        `${jobTag} skipped ${resumedSkipped} URLs already rendered by prior attempt`,
      );
    }
    let swapStart = Date.now();
    let { totalIndexEntries, ...commit } = await batch.done();
    swapMs = Date.now() - swapStart;
    swapCommit = commit;
    stats.totalIndexEntries = totalIndexEntries;
    perfLog.debug(`${jobTag} completed prerendered-html swap in ${swapMs} ms`);
  } finally {
    onProgress?.({
      type: 'indexing-finished',
      realmURL: realmURL.href,
      jobId: jobInfo.jobId,
      ...progressLaneOf(jobInfo),
      stats,
    });
    // Release the batch's ownership of this realm's affinity on the
    // prerender server. Best-effort, mirroring IndexRunner.
    try {
      await prerenderer.releaseBatch?.({
        batchId,
        affinityType: 'realm',
        affinityValue: realmURL.href,
      });
    } catch (e) {
      log.warn(
        `${jobTag} failed to release prerender batch ${batchId}: ${(e as Error)?.message}`,
      );
    }
  }

  log.debug(
    `${jobTag} completed prerender-html pass (rendered ${stats.instancesIndexed} instances / ${stats.filesIndexed} files, ${
      stats.instanceErrors + stats.fileErrors
    } errors, ${tombstoned} tombstoned) in ${Date.now() - start} ms`,
  );
  return {
    invalidations: batch.invalidations,
    generation: renderGeneration,
    stats,
    ...(spawnGateMs !== undefined ? { spawnGateMs } : {}),
    ...(spawningCommittedAt !== undefined && batch.committedAt !== undefined
      ? {
          indexCommitToHtmlMs: Math.max(
            0,
            batch.committedAt - spawningCommittedAt,
          ),
        }
      : {}),
    ...(preWarmMs !== undefined ? { preWarmMs } : {}),
    ...(swapMs !== undefined ? { swapMs } : {}),
    ...(swapCommit ?? {}),
  };
}

// Waits until the index passes that spawned a prerender-html job have
// committed, and returns how long that took plus, for each spawner it stopped
// waiting on without seeing it commit, why.
//
// A spawning pass allocates its generation only when it commits, so the wait
// is keyed on its pass id and answered by the `realm_index_commits` ledger: a
// row carrying that pass id means the pass's commit is durable. Another pass's
// commit advances `current_generation` just the same, which is why the
// watermark cannot stand in for the ledger here — and so does another attempt
// of the same job, which is why the job id cannot either.
//
// The wait's true bound is each spawning job's liveness, not wall clock: a
// pass whose job reached a terminal status without the pass committing (its
// commit failed, or the realm was wiped out from under it — deletion and
// unpublish do this legitimately) never will, and production then still serves exactly
// what these renders would read, so proceeding renders a consistent state.
// Holding a worker on wall clock instead starves every job queued behind this
// one for the full ceiling in exactly those flows.
//
// A pass a worker is running has no ceiling: a large realm's from-scratch pass
// can take hours, and rendering before it commits stamps every row with a
// generation the commit then supersedes, so the reconcile sweep renders the
// whole realm again. `SPAWNING_PASS_WAIT_MS` bounds only how long the wait
// goes on with no worker holding any of the jobs it waits for. Such a job is
// back in the queue (its worker died) and needs a worker to claim it, which
// may be the one this wait is holding. A dead worker whose reservation nobody
// closed counts as holding its job until the lease expires, so the wait can
// last the rest of that lease as well.
//
// A pass whose job has a later reservation than the one that ran it never
// commits: the job runs again as a new pass. The wait ends for it at once. When
// that is so of every pass, `superseded` is true and the job has nothing to
// render, since each retry queues a render of its own.
//
// A job the queue has released stops waiting at once. The pass then reaches
// its visit loop, whose release check ends it inside the loop's `finally`, so
// the pass still reports `indexing-finished` and releases its render batch.
//
// A job with no spawning index passes was spawned from committed state
// (reconcile), or by a worker predating the ledger wait; either way it
// carries a generation, and it waits for `current_generation` to reach that,
// bounded by `spawningJobId`'s liveness. A reconcile's generation is already
// committed, so its first probe passes.
//
// The `shadow_index` job waits on its spawning passes through this too.
export async function awaitSpawningPasses({
  dbAdapter,
  realmURL,
  spawningIndexPasses,
  generation,
  spawningJobId,
  jobInfo,
}: {
  dbAdapter: DBAdapter;
  realmURL: URL;
  spawningIndexPasses: SpawningIndexPass[];
  generation: number;
  spawningJobId: number | null;
  jobInfo: JobInfo;
}): Promise<{
  waitMs: number;
  uncommitted: string[];
  superseded: boolean;
  // The latest ledger `committed_at` among the spawning passes the wait saw
  // commit. Absent when it saw none, and for a job with no spawning passes.
  lastCommittedAt?: number;
}> {
  let start = Date.now();
  if (spawningIndexPasses.length > 0) {
    let pending = new Map(
      spawningIndexPasses.map((pass) => [pass.passId, pass]),
    );
    let uncommitted: string[] = [];
    let lastCommittedAt: number | undefined;
    let noteCommitted = (committedAt: number) => {
      lastCommittedAt = Math.max(lastCommittedAt ?? committedAt, committedAt);
    };
    let supersededCount = 0;
    let lastClaimedAt = start;
    let read = <T>(query: () => Promise<T>) =>
      readWhileWaiting(query, jobInfo, start);
    while (pending.size > 0) {
      if (jobReleased(jobInfo.reservationId)) {
        break;
      }
      for (let [passId, committedAt] of await read(() =>
        committedPasses(dbAdapter, realmURL, pending.keys()),
      )) {
        pending.delete(passId);
        noteCommitted(committedAt);
      }
      if (pending.size === 0) {
        break;
      }
      let running = await read(() =>
        runningJobs(
          dbAdapter,
          new Set([...pending.values()].map((pass) => pass.jobId)),
        ),
      );
      let isSuperseded = ({ jobId, reservationId }: SpawningIndexPass) =>
        reservationId !== null &&
        (running.get(jobId)?.latestReservationId ?? 0) > reservationId;
      let stopped = [...pending.values()].filter(
        (pass) => !running.has(pass.jobId) || isSuperseded(pass),
      );
      if (stopped.length > 0) {
        // A spawner commits its batch and only then resolves, so a terminal
        // status read here may postdate a commit the ledger probe above
        // predates — give the ledger one last read for those.
        let committedLate = await read(() =>
          committedPasses(
            dbAdapter,
            realmURL,
            stopped.map((pass) => pass.passId),
          ),
        );
        for (let pass of stopped) {
          pending.delete(pass.passId);
          let committedAt = committedLate.get(pass.passId);
          if (committedAt !== undefined) {
            noteCommitted(committedAt);
          } else if (isSuperseded(pass)) {
            supersededCount++;
            uncommitted.push(
              `spawning index job ${pass.jobId} runs again without having committed pass ${pass.passId}`,
            );
          } else {
            uncommitted.push(
              `spawning index job ${pass.jobId} stopped running without committing pass ${pass.passId}`,
            );
          }
        }
        continue;
      }
      if ([...running.values()].some(({ claimed }) => claimed)) {
        lastClaimedAt = Date.now();
      } else if (Date.now() - lastClaimedAt >= SPAWNING_PASS_WAIT_MS) {
        uncommitted.push(
          ...[...pending.values()].map(
            (pass) =>
              `spawning index job ${pass.jobId} had not committed pass ${pass.passId} and no worker held it for ${SPAWNING_PASS_WAIT_MS} ms`,
          ),
        );
        break;
      }
      await waitAndHeartbeat(jobInfo, start);
    }
    return {
      waitMs: Date.now() - start,
      uncommitted,
      superseded: supersededCount === spawningIndexPasses.length,
      ...(lastCommittedAt !== undefined ? { lastCommittedAt } : {}),
    };
  }
  let committed = false;
  let stopped = false;
  while (Date.now() - start < SPAWNING_PASS_WAIT_MS) {
    if (jobReleased(jobInfo.reservationId)) {
      break;
    }
    if ((await committedGeneration(dbAdapter, realmURL)) >= generation) {
      committed = true;
      break;
    }
    if (spawningJobId == null) {
      stopped = true;
      break;
    }
    if (!(await runningJobs(dbAdapter, new Set([spawningJobId]))).size) {
      // The same last read as above, against the watermark.
      committed =
        (await committedGeneration(dbAdapter, realmURL)) >= generation;
      stopped = true;
      break;
    }
    await waitAndHeartbeat(jobInfo, start);
  }
  return {
    waitMs: Date.now() - start,
    superseded: false,
    uncommitted: committed
      ? []
      : [
          `generation ${generation} is not committed and ${
            spawningJobId == null
              ? 'no spawning job is recorded'
              : stopped
                ? `spawning job ${spawningJobId} is not running`
                : `spawning job ${spawningJobId} had not committed it after ${SPAWNING_PASS_WAIT_MS} ms`
          }`,
        ],
  };
}

// Waiting on the spawning passes is progress, and on a realm whose index pass
// runs long this wait can outlast the job's own deadline. A job that never
// rendered a file would otherwise be cut off here, in the exact case a
// progress-bounded deadline exists to protect. The wait is bounded by the
// spawning job instead: the queue stops a job that goes a whole deadline
// without progress, and `SPAWNING_PASS_WAIT_MS` applies once no worker holds
// it. Neither bounds a pass that keeps reporting progress, so this wait lasts
// as long as such a pass does.
//
// Most passes commit within seconds, so the polls slow down after a minute.
async function waitAndHeartbeat(
  jobInfo: JobInfo,
  waitingSince: number,
): Promise<void> {
  heartbeatJob(jobInfo.reservationId);
  await delay(Date.now() - waitingSince > 60_000 ? 1000 : 250);
}

// One read of the wait on the spawning passes. The wait can make thousands, so
// a failed one is tried again rather than failing the job, until reads have
// failed for `SPAWNING_PASS_WAIT_MS` or the queue releases the job.
async function readWhileWaiting<T>(
  read: () => Promise<T>,
  jobInfo: JobInfo,
  waitingSince: number,
): Promise<T> {
  let failingSince: number | undefined;
  for (;;) {
    try {
      return await read();
    } catch (e) {
      failingSince ??= Date.now();
      if (
        jobReleased(jobInfo.reservationId) ||
        Date.now() - failingSince >= SPAWNING_PASS_WAIT_MS
      ) {
        throw e;
      }
      logger('prerender-html-runner').warn(
        `${jobIdentity(jobInfo)} could not read the state of its spawning passes, trying again: ${(e as Error)?.message}`,
      );
      await waitAndHeartbeat(jobInfo, waitingSince);
    }
  }
}

// Which of these index passes have a commit of this realm on the ledger, with
// the `committed_at` of each.
async function committedPasses(
  dbAdapter: DBAdapter,
  realmURL: URL,
  passIds: Iterable<string>,
): Promise<Map<string, number>> {
  let rows = (await query(dbAdapter, [
    'SELECT pass_id, committed_at FROM realm_index_commits WHERE',
    ...every([
      ['realm_url =', param(realmURL.href)],
      [
        'pass_id IN',
        ...addExplicitParens(
          separatedByCommas([...passIds].map((id) => [param(id)])),
        ),
      ],
    ]),
  ] as Expression)) as { pass_id: string; committed_at: number | string }[];
  return new Map(rows.map((row) => [row.pass_id, Number(row.committed_at)]));
}

// The render scope this job's visits carry. Sharing the spawning pass's scope
// lets them reuse what that pass's visits left on a tab — link documents,
// resident instances, in-render search results — which a tab hands back
// without reading again. That holds only while it is still the realm's view:
// the ledger shows the spawning pass committed straight on top of the state it
// read (its generation is one past its base, so nothing else committed during
// it), and nothing has committed since (the generation this job adopted is
// that pass's own). Index passes run one per writer lane, so another writer's
// commit can land in either window, and then the job keys on its own job and
// reads everything afresh.
//
// A job enqueued without a spawning pass keys on its own job — except when it
// has no real job either, where the caller's `-1` placeholder would make one
// bucket shared by every such pass; it carries no scope then and the page
// falls back to the job id, which is narrower and so never unsound. Same rule
// as `visit-file.ts`. Without a database there is no ledger to check, and the
// job shares the spawning pass's scope.
async function renderScopeForJob({
  dbAdapter,
  realmURL,
  spawningJobId,
  spawningIndexPasses,
  renderGeneration,
  jobInfo,
  onOwnScope,
}: {
  dbAdapter?: DBAdapter;
  realmURL: URL;
  spawningJobId: number | null;
  spawningIndexPasses: SpawningIndexPass[];
  renderGeneration: number;
  jobInfo: JobInfo;
  onOwnScope: (reason: string) => void;
}): Promise<string | undefined> {
  let ownScope =
    jobInfo.jobId >= 0
      ? renderScopeFor(realmURL.href, jobInfo.jobId)
      : undefined;
  if (spawningJobId == null || spawningJobId < 0) {
    return ownScope;
  }
  let spawnerScope = renderScopeFor(realmURL.href, spawningJobId);
  if (!dbAdapter) {
    return spawnerScope;
  }
  let passIds = spawningIndexPasses
    .filter((pass) => pass.jobId === spawningJobId)
    .map((pass) => pass.passId);
  if (passIds.length === 0) {
    onOwnScope(`no spawning pass of job ${spawningJobId} is recorded`);
    return ownScope;
  }
  let rows = (await query(dbAdapter, [
    'SELECT generation, base_generation FROM realm_index_commits WHERE',
    ...every([
      ['realm_url =', param(realmURL.href)],
      [
        'pass_id IN',
        ...addExplicitParens(
          separatedByCommas(passIds.map((id) => [param(id)])),
        ),
      ],
    ]),
    'ORDER BY generation DESC LIMIT 1',
  ] as Expression)) as Pick<
    RealmIndexCommitsTable,
    'generation' | 'base_generation'
  >[];
  let [commit] = rows;
  if (!commit) {
    onOwnScope(`spawning job ${spawningJobId} has no committed pass`);
    return ownScope;
  }
  let generation = Number(commit.generation);
  let baseGeneration = Number(commit.base_generation);
  if (generation !== baseGeneration + 1 || renderGeneration !== generation) {
    onOwnScope(
      `the realm moved around spawning job ${spawningJobId} (read ${baseGeneration}, committed ${generation}, adopted ${renderGeneration})`,
    );
    return ownScope;
  }
  return spawnerScope;
}

// Which of these jobs are still queued or running, each with whether a worker
// holds it and its latest reservation, held or not.
async function runningJobs(
  dbAdapter: DBAdapter,
  jobIds: Set<number>,
): Promise<
  Map<number, { claimed: boolean; latestReservationId: number | null }>
> {
  let rows = (await query(dbAdapter, [
    `SELECT id, EXISTS (
       SELECT 1 FROM job_reservations r
       WHERE r.job_id = jobs.id
         AND r.locked_until > NOW()
         AND r.completed_at IS NULL
     ) AS claimed, (
       SELECT MAX(r.id) FROM job_reservations r WHERE r.job_id = jobs.id
     ) AS latest_reservation_id FROM jobs WHERE`,
    ...every([
      [
        'id IN',
        ...addExplicitParens(
          separatedByCommas([...jobIds].map((id) => [param(id)])),
        ),
      ],
      [`status = 'unfulfilled'`],
    ]),
  ] as Expression)) as {
    id: number | string;
    claimed: boolean;
    latest_reservation_id: number | string | null;
  }[];
  return new Map(
    rows.map((row) => [
      Number(row.id),
      {
        claimed: row.claimed,
        latestReservationId:
          row.latest_reservation_id === null
            ? null
            : Number(row.latest_reservation_id),
      },
    ]),
  );
}

async function committedGeneration(
  dbAdapter: DBAdapter,
  realmURL: URL,
): Promise<number> {
  let [row] = (await query(dbAdapter, [
    'SELECT current_generation FROM realm_generations WHERE realm_url =',
    param(realmURL.href),
  ])) as { current_generation: number | string }[];
  return row == null ? -1 : Number(row.current_generation);
}

// The diagnostics fields for the links that didn't resolve in a card's
// format renders, or `undefined` when there are none.
function unresolvedLinkDiagnostics(
  card: RenderVisitResponse['card'],
):
  | Pick<
      Diagnostics,
      'unresolvedHostRouteLinks' | 'unresolvedHostRouteLinksDropped'
    >
  | undefined {
  let links = card?.unresolvedHostRouteLinks;
  let dropped = card?.unresolvedHostRouteLinksDropped;
  if (!links?.length && !dropped) {
    return undefined;
  }
  return {
    ...(links?.length ? { unresolvedHostRouteLinks: links } : {}),
    ...(dropped ? { unresolvedHostRouteLinksDropped: dropped } : {}),
  };
}

// Per-slot wall-clock of the visit's capture attempts, keyed by slot name —
// assembled from the engine result's entries and errors (a failed attempt's
// time was spent all the same). Carry-forwards and never-attempted slots
// (roster failure, capture-cap overflow) record nothing. Undefined when no
// slot recorded a time, so callers can spread it conditionally.
export function declaredCaptureTimingsMs(
  result: DeclaredCaptureVisitResult | undefined,
): Record<string, number> | undefined {
  if (!result) {
    return undefined;
  }
  let timings: Record<string, number> = {};
  for (let entry of result.entries) {
    if (entry.captureMs !== undefined) {
      timings[entry.name] = entry.captureMs;
    }
  }
  for (let error of result.errors ?? []) {
    if (error.captureMs !== undefined) {
      timings[error.name] = error.captureMs;
    }
  }
  return Object.keys(timings).length > 0 ? timings : undefined;
}

// Persist the visit's declared captures into the MediaCache and
// assemble the row's manifest. Fresh captures putMedia under the 'declared'
// lane; carry-forwards copy the prior manifest entry (their ledger row from
// the earlier generation stays live — a 'declared' entry ages out only when
// superseded, and no supersession happens without a re-capture). A persist
// failure is a per-slot error, never a visit failure — the manifest omits
// the name and diagnostics.captureErrors records why, mirroring
// brokenLinks.
//
// Every returned error carries `consecutiveFailures`: the prior row's
// recorded run for the same slot name, extended by one — or a run of one
// where the prior row had no failure under that name (a roster-level
// failure records under '*', so it starts its own run rather than
// extending per-name ones). Because a name absent from this render's
// errors has its run dropped, per-name runs alone cannot bound retries
// when the failing name shifts between renders — so any failure also
// extends the row-level `captureFailureRenders` counter (the prior row's
// count plus one, regardless of which names failed), and the reconcile
// sweep's bounded retry lane caps on that.
export async function persistDeclaredCaptures({
  result,
  priorManifest,
  priorCaptureErrors,
  priorCaptureFailureRenders,
  dbAdapter,
  mediaCacheAdapter,
  realmURL,
  sourceURL,
  sourceGeneration,
  renderedAs,
  contentHash,
  jobInfo,
  log,
}: {
  result: DeclaredCaptureVisitResult | undefined;
  priorManifest: CaptureManifest | null;
  priorCaptureErrors?: DeclaredCaptureError[] | null;
  priorCaptureFailureRenders?: number | null;
  dbAdapter: DBAdapter;
  mediaCacheAdapter: MediaCacheAdapter;
  realmURL: URL;
  sourceURL: string;
  sourceGeneration: number;
  // Whose view the render drew: the realm's own (`REALM_AUTHORITY_RENDER`),
  // or a visitor's who isn't signed in (`ANONYMOUS_RENDER`).
  renderedAs: string;
  contentHash: string | undefined;
  jobInfo: JobInfo;
  log: ReturnType<typeof logger>;
}): Promise<{
  manifest: CaptureManifest | null;
  errors: DeclaredCaptureError[];
  // Present exactly when `errors` is non-empty: the row's consecutive
  // capture-failure render count, for `captureFailureRenders`.
  captureFailureRenders?: number;
}> {
  // The prerenderer didn't run the capture step (an implementation without
  // it, e.g. the in-browser twin): no manifest, not an error.
  if (!result) {
    return { manifest: null, errors: [] };
  }
  let manifest: CaptureManifest = {};
  let errors: DeclaredCaptureError[] = [...(result.errors ?? [])];
  for (let entry of result.entries) {
    if (entry.carriedForward) {
      let prior = priorManifest?.[entry.name];
      if (prior) {
        // The bytes carry forward; the filename follows this render's
        // instance, so a metadata-only edit still renames the download.
        let { filename: _priorFilename, ...carried } = prior;
        manifest[entry.name] = {
          ...carried,
          ...(entry.filename !== undefined ? { filename: entry.filename } : {}),
        };
      } else {
        errors.push({
          name: entry.name,
          message: `capture engine carried "${entry.name}" forward but the prior manifest has no such entry`,
        });
      }
      continue;
    }
    if (!entry.base64) {
      errors.push({
        name: entry.name,
        message: `capture engine returned no bytes for "${entry.name}"`,
      });
      continue;
    }
    try {
      let binaryString = atob(entry.base64);
      let bytes = new Uint8Array(binaryString.length);
      for (let i = 0; i < binaryString.length; i++) {
        bytes[i] = binaryString.charCodeAt(i);
      }
      // A pdf capture is a paged document, not a raster tile: it persists with
      // null pixel dimensions (the ledger and both adapters are
      // format-agnostic) and carries the paginated document's page count and
      // byte size on the manifest instead of width/height/deviceScaleFactor.
      let isPdf = entry.contentType === 'application/pdf';
      let { objectKey } = await putMedia(dbAdapter, mediaCacheAdapter, {
        bytes,
        contentType: entry.contentType,
        realmURL: realmURL.href,
        sourceURL,
        captureSpecHash: entry.specHash,
        sourceGeneration,
        renderedAs,
        sourceContentHash:
          entry.keyBy === 'file-content' ? (contentHash ?? null) : null,
        lane: 'declared',
        width: isPdf ? null : entry.width,
        height: isPdf ? null : entry.height,
      });
      let manifestEntry: CaptureManifestEntry = {
        specHash: entry.specHash,
        objectKey,
        contentType: entry.contentType,
        ...(isPdf
          ? {
              ...(entry.pageCount !== undefined
                ? { pageCount: entry.pageCount }
                : {}),
              byteSize: bytes.byteLength,
            }
          : {
              width: entry.width,
              height: entry.height,
              deviceScaleFactor: entry.deviceScaleFactor,
            }),
        ...(entry.useAsThumbnail ? { useAsThumbnail: true as const } : {}),
        ...(isPdf && entry.filename !== undefined
          ? { filename: entry.filename }
          : {}),
        ...(entry.keyBy === 'file-content' && contentHash
          ? { sourceContentHash: contentHash }
          : {}),
      };
      manifest[entry.name] = manifestEntry;
    } catch (e: any) {
      log.warn(
        `${jobIdentity(jobInfo)} failed to persist declared capture "${entry.name}" of ${sourceURL}: ${e?.message ?? e}`,
      );
      errors.push({
        name: entry.name,
        message: `failed to persist capture: ${e?.message ?? String(e)}`,
      });
    }
  }
  let captureFailureRenders: number | undefined;
  if (errors.length > 0) {
    let priorRunByName = new Map(
      (priorCaptureErrors ?? []).map((error) => [
        error.name,
        // A legacy row recorded before the bookkeeping counts as a run of
        // one — same default the reconcile sweep's scan applies.
        error.consecutiveFailures ?? 1,
      ]),
    );
    errors = errors.map((error) => ({
      ...error,
      consecutiveFailures: (priorRunByName.get(error.name) ?? 0) + 1,
    }));
    captureFailureRenders =
      (priorCaptureFailureRenders ??
        // A prior row with recorded failures but no counter is a legacy
        // row — one failing render, same default the sweep's scan applies.
        (priorCaptureErrors?.length ? 1 : 0)) + 1;
  }
  return {
    manifest: Object.keys(manifest).length > 0 ? manifest : null,
    errors,
    ...(captureFailureRenders !== undefined ? { captureFailureRenders } : {}),
  };
}

async function visitForPrerenderedHtml({
  url,
  realmURL,
  renderScope,
  realmPaths,
  reader,
  batch,
  prerenderer,
  virtualNetwork,
  auth,
  batchId,
  jobInfo,
  jobPriority,
  loaderEpoch,
  stats,
  log,
  dbAdapter,
  mediaCacheAdapter,
  writtenFileRereads,
  publiclyReadablePrerenderEpoch,
  onBecameUnreadableToAnonymous,
}: {
  url: URL;
  realmURL: URL;
  // Set when the batch makes publicly readable prerenders: the realm's
  // anonymous-access epoch the copies are stamped with.
  publiclyReadablePrerenderEpoch?: number;
  onBecameUnreadableToAnonymous?: (url: string) => Promise<void>;
  // See `renderScopeForJob`. Absent when neither this job nor a spawning pass
  // has a real queue job to key on.
  renderScope: string | undefined;
  realmPaths: RealmPaths;
  reader: Reader;
  batch: Batch;
  prerenderer: Prerenderer;
  virtualNetwork: VirtualNetwork;
  auth: string;
  batchId: string;
  jobInfo: JobInfo;
  jobPriority?: number;
  loaderEpoch: string;
  stats: Stats;
  log: ReturnType<typeof logger>;
  dbAdapter?: DBAdapter;
  mediaCacheAdapter?: MediaCacheAdapter;
  writtenFileRereads: WrittenFileRereads;
}): Promise<void> {
  let localPath: string;
  try {
    localPath = realmPaths.local(url);
  } catch (_e) {
    log.debug(
      `${jobIdentity(jobInfo)} prerender-html visit of ${url.href} skipped (different realm than ${realmURL.href})`,
    );
    return;
  }

  let readFile = readServedFile(reader, [
    url,
    new URL(encodeURI(localPath), url),
  ]);
  // While the realm records a file as just created, a miss here is this read
  // landing on a stale view of the realm (see WrittenFileRereads), not a
  // removal. That holds whether the committed index holds the file live or
  // has no row for it yet, as when the spawning pass had not committed by the
  // time the visits began. A URL the index holds as a tombstone is one the
  // index pass took as removed, and this pass takes it as removed too, so the
  // two channels agree.
  let fileRef = batch.indexHoldsTombstone(url.href)
    ? (await readFile()).file
    : await writtenFileRereads.readVisitedFile(readFile, {
        recordedCreatedAt: () => batch.recordedCreatedAt(localPath),
        label: `${jobIdentity(jobInfo)} file ${url.href}`,
        ifMissing: 'rendering nothing for it',
        log: { info: (m) => log.info(m), warn: (m) => log.warn(m) },
      });
  if (!fileRef) {
    // Unreadable file — the same outcome as the index visit's
    // missing-file handling: write nothing, so the up-front tombstone
    // survives to the swap and the two channels agree. This is how a
    // deletion that arrives under an alias form (e.g. a card delete names
    // the extensionless URL while the fan-out carries the `.json` form as
    // an update) lands consistently on both channels.
    log.info(
      `${jobIdentity(jobInfo)} tried to prerender file ${url.href}, but it no longer exists`,
    );
    return;
  }

  let parsedCardResource: LooseCardResource | undefined;
  if (url.href.endsWith('.json')) {
    try {
      let { data } = JSON.parse(fileRef.content);
      if (data && isCardResource(data)) {
        parsedCardResource = data as LooseCardResource;
      }
    } catch (_e) {
      // not card JSON — the file rendering still runs
    }
  }

  let fileURL = url.href;
  let fileDefCodeRef = resolveFileDefCodeRef(new URL(fileURL));

  // Floored once and used by both consumers below, so the modified time the
  // render stamps onto the card's document and the one the file's HTML bakes
  // are the same number even for a file whose adapter reports no mtime.
  let fileLastModified = fileRef.lastModified ?? unixTime(Date.now());

  let cardSource = cardSourceForVisit({
    source: fileRef.content,
    realmURL: realmURL.href,
    lastModified: fileLastModified,
    isCardInstance: Boolean(parsedCardResource),
  });

  // Hand through the write-time content hash + size so the extract pass can
  // skip buffering the file (same optimization as the index visit; only
  // forwarded when both are present and the recorded size is the size of the
  // bytes just read). The captures below key file-content slots by the same
  // hash, so a record that no longer describes the file carries no capture
  // of the bytes it replaced forward either.
  let recorded = recordedContentMetaFor(
    await batch.getContentMeta(localPath),
    fileRef.size,
  );
  let contentHash = recorded?.contentHash;
  // And the file's timestamps, the same values the index visit writes to its
  // row (visit-file.ts): the extract stamps them onto the resource this
  // visit's fileRender pass hydrates its FileDef from, so the HTML it bakes
  // shows the same modified time a live render of the row does. Served from
  // the prefetch above; the row already exists once the index visit has run.
  let fileCreatedAt = await batch.ensureFileCreatedAt(localPath);

  let renderOptions: RenderRouteOptions = {
    fileDefCodeRef,
    ...(parsedCardResource ? { cardRender: true } : {}),
    // A realm with a host URL stores its default index card in full.
    ...(parsedCardResource && batch.prerenderDefaultIndex
      ? { prerenderDefaultIndex: true }
      : {}),
    fileRender: true,
    // The standalone visit resolves the file's resource + types from source
    // via the extract pass — no chaining off a prior index visit, no
    // boxel_index read.
    fileExtract: true,
    loaderEpoch,
    ...(recorded
      ? {
          fileContentHash: recorded.contentHash,
          fileContentSize: recorded.contentSize,
        }
      : {}),
    // Floored the way the index visit floors it (visit-file.ts), because the
    // row this visit runs after already holds that floor: leaving the option
    // off when the adapter reports no mtime would bake HTML with no modified
    // time against a row that has one, which is the disagreement between the
    // two channels this whole path exists to remove. The extract's
    // `last-modified` header fallback cannot cover it here — forwarding the
    // content hash and size above is what lets the extract skip its own fetch,
    // so no response header is ever read.
    //
    // The two floors are separate `Date.now()` reads and so not bit-identical,
    // but both shells render this at day granularity, and an indexing pass
    // does not straddle midnight often enough for the difference to reach a
    // reader. Sourcing it from the row would need a per-path accessor that
    // does not exist — `realm_file_meta` carries createdAt, contentHash and
    // contentSize, not lastModified.
    fileLastModified,
    fileCreatedAt,
  };

  // Declared-capture rides the visit only when this pass can
  // persist the bytes (both adapters present). One opt-in covers both of the
  // URL's renderings — the card pass captures only when the URL has a card
  // rendering at all, so no per-half gating is needed here. Each row's prior
  // state goes along keyed by row type: the manifest so file-content-keyed
  // slots can carry forward in-engine, the recorded failures to seed this
  // pass's consecutive-failure bookkeeping.
  let runCaptures = Boolean(dbAdapter && mediaCacheAdapter);
  let priorStates:
    | Partial<Record<'instance' | 'file', PriorCaptureState>>
    | undefined;
  let captureVisitArgs: DeclaredCaptureVisitArgs | undefined;
  if (runCaptures) {
    priorStates = await batch.priorCaptureStates(url);
    let priorManifests: Partial<Record<'instance' | 'file', CaptureManifest>> =
      {};
    for (let kind of ['instance', 'file'] as const) {
      let manifest = priorStates[kind]?.manifest;
      if (manifest && Object.keys(manifest).length > 0) {
        priorManifests[kind] = manifest;
      }
    }
    captureVisitArgs = {
      ...(Object.keys(priorManifests).length > 0 ? { priorManifests } : {}),
      ...(contentHash !== undefined ? { contentHash } : {}),
    };
  }

  let response: RenderVisitResponse = await prerenderer.prerenderVisit({
    affinityType: 'realm',
    affinityValue: realmURL.href,
    realm: realmURL.href,
    url: fileURL,
    auth,
    batchId,
    ...(renderScope !== undefined ? { renderScope } : {}),
    visitType: 'prerender-html',
    renderOptions,
    // The bytes this visit already read, so the card's format renders build
    // their model from them rather than fetching the instance's source again.
    // This job runs separately from the index pass and so cannot share that
    // pass's read — but its own read, the one that answered "is this card JSON"
    // above, now feeds the render too, which is the pair that can collapse.
    ...(cardSource ? { cardSource } : {}),
    ...(jobPriority !== undefined ? { priority: jobPriority } : {}),
    ...(jobInfo ? { jobId: `${jobInfo.jobId}.${jobInfo.reservationId}` } : {}),
    ...(captureVisitArgs ? { captures: captureVisitArgs } : {}),
  });

  // The visit's render diagnostics (launch/wait timings, render elapsed,
  // per-format render timings, `prerenderHtmlRequestId`). One visit produces
  // both the instance and the file rendering of a URL, so the same blob
  // lands on both rows — mirroring how the fused pass stamps one merged
  // blob on both of a URL's `boxel_index` rows.
  let diagnostics = flattenPrerenderHtmlVisitMeta(response.meta);

  if (parsedCardResource) {
    let card = response.card;
    // The card's links that didn't resolve belong to its instance row, an
    // error row included (ADR 036 §1.8).
    let linkDiagnostics = unresolvedLinkDiagnostics(card);
    let cardError = card?.error ?? response.pageUnusableError;
    if (cardError || !card) {
      let error = cardError?.error ?? {
        message: `prerenderVisit returned no card result for a card resource`,
        status: 500,
        additionalErrors: null,
      };
      // Same dep enrichment the index channel's error path applies: the
      // error doc's deps must cover the modules the card consumes so fixing
      // one invalidates this row and clears the error.
      let metaModuleDeps = parsedCardResource.meta
        ? modulesConsumedInMeta(parsedCardResource.meta).map((m) =>
            canonicalURL(m, fileURL, virtualNetwork),
          )
        : undefined;
      await batch.updatePrerenderedHtmlEntry(url, {
        type: 'instance-error',
        error: {
          ...error,
          deps: uniqueDeps(error.deps, card?.deps ?? undefined, metaModuleDeps),
        },
        ...(diagnostics || linkDiagnostics
          ? { diagnostics: { ...(diagnostics ?? {}), ...linkDiagnostics } }
          : {}),
        ...(await publiclyReadablePrerenderOnError({
          url,
          batch,
          virtualNetwork,
          publiclyReadablePrerenderEpoch,
          onBecameUnreadableToAnonymous,
        })),
      });
      stats.instanceErrors++;
    } else {
      let captureOutcome =
        runCaptures && dbAdapter && mediaCacheAdapter
          ? await persistDeclaredCaptures({
              result: card.captures,
              priorManifest: priorStates?.instance?.manifest ?? null,
              priorCaptureErrors: priorStates?.instance?.captureErrors,
              priorCaptureFailureRenders:
                priorStates?.instance?.captureFailureRenders,
              dbAdapter,
              mediaCacheAdapter,
              realmURL,
              sourceURL: captureLedgerSourceURL(fileURL, 'instance'),
              // The generation the instance row is stamped with, which is its
              // live index row's — the one the `_capture/` serving gate
              // resolves a capture under.
              sourceGeneration: batch.htmlRowGeneration(fileURL, 'instance'),
              // Drawn with the realm's own access, so served to every reader
              // of the card but a caller who isn't signed in to a realm with a
              // host URL, who is served the captures the publicly readable
              // prerender below draws.
              renderedAs: REALM_AUTHORITY_RENDER,
              contentHash,
              jobInfo,
              log,
            })
          : undefined;
      let publiclyReadablePrerender: PubliclyReadablePrerender | undefined;
      let visitorCaptureOutcome:
        | Awaited<ReturnType<typeof persistDeclaredCaptures>>
        | undefined;
      if (
        batch.rendersPubliclyReadablePrerender &&
        publiclyReadablePrerenderEpoch !== undefined
      ) {
        publiclyReadablePrerender = await renderPubliclyReadablePrerender({
          url,
          realmURL,
          renderScope,
          prerenderer,
          virtualNetwork,
          batchId,
          jobInfo,
          jobPriority,
          cardSource,
          reader,
          persistCaptures:
            runCaptures && dbAdapter && mediaCacheAdapter
              ? async (result) =>
                  (visitorCaptureOutcome = await persistDeclaredCaptures({
                    result,
                    priorManifest: null,
                    priorCaptureErrors: visitorCaptureErrors(
                      priorStates?.instance?.captureErrors,
                    ),
                    priorCaptureFailureRenders:
                      priorStates?.instance?.captureFailureRenders,
                    dbAdapter,
                    mediaCacheAdapter,
                    realmURL,
                    sourceURL: captureLedgerSourceURL(fileURL, 'instance'),
                    sourceGeneration: batch.htmlRowGeneration(
                      fileURL,
                      'instance',
                    ),
                    renderedAs: ANONYMOUS_RENDER,
                    contentHash: undefined,
                    jobInfo,
                    log,
                  }))
              : undefined,
          renderOptions: {
            cardRender: true,
            // The visitor's tab keeps the modules it loaded from one render to
            // the next, and the policy can stop such a visitor loading one of
            // them with no change to its bytes. Every such change moves the
            // publicly readable epoch, so naming it here makes the tab drop
            // those modules and ask the realm for each one again.
            loaderEpoch: `${loaderEpoch}.${publiclyReadablePrerenderEpoch}`,
            ...(batch.prerenderDefaultIndex
              ? { prerenderDefaultIndex: true as const }
              : {}),
            fileLastModified,
            fileCreatedAt,
          },
          log,
        });
        await noteIfBecameUnreadableToAnonymous({
          url,
          batch,
          publiclyReadablePrerender,
          publiclyReadablePrerenderEpoch,
          onBecameUnreadableToAnonymous,
        });
      }
      // The visitor's failed captures are recorded beside the realm's own, by
      // the name they fail under prefixed, so the reconcile sweep's capture
      // retry lane renders the card again for either, under one row counter.
      let captureErrors = [
        ...(captureOutcome?.errors ?? []),
        ...(visitorCaptureOutcome?.errors ?? []).map((error) => ({
          ...error,
          name: `${VISITOR_CAPTURE_ERROR_PREFIX}${error.name}`,
        })),
      ];
      let captureFailureRenders = Math.max(
        captureOutcome?.captureFailureRenders ?? 0,
        visitorCaptureOutcome?.captureFailureRenders ?? 0,
      );
      let captureTimingsMs = declaredCaptureTimingsMs(card.captures);
      let instanceDiagnostics: Diagnostics | undefined =
        captureErrors.length > 0 || captureTimingsMs || linkDiagnostics
          ? {
              ...(diagnostics ?? {}),
              ...linkDiagnostics,
              ...(captureErrors.length > 0
                ? { captureErrors, captureFailureRenders }
                : {}),
              ...(captureTimingsMs ? { captureTimingsMs } : {}),
            }
          : diagnostics;
      await batch.updatePrerenderedHtmlEntry(url, {
        type: 'instance',
        ...(publiclyReadablePrerender ? { publiclyReadablePrerender } : {}),
        isolatedHtml: card.isolatedHTML,
        headHtml: card.headHTML,
        atomHtml: card.atomHTML,
        embeddedHtml: card.embeddedHTML,
        fittedHtml: card.fittedHTML,
        markdown: card.markdown,
        // The render route's settle-time dependency snapshot — what the
        // format renders actually pulled in (scoped-CSS URLs included).
        deps: card.deps ?? [],
        ...(instanceDiagnostics ? { diagnostics: instanceDiagnostics } : {}),
        captures: captureOutcome?.manifest ?? null,
      });
      stats.instancesIndexed++;
    }
  }

  // Every URL has a file rendering (FileDef formats), mirroring the fused
  // visit.
  let fileRender = response.fileRender;
  let fileError = fileRender?.error ?? response.pageUnusableError;
  if (fileError || !fileRender) {
    let error = fileError?.error ?? {
      message: `prerenderVisit returned no file rendering`,
      status: 500,
      additionalErrors: null,
    };
    await batch.updatePrerenderedHtmlEntry(url, {
      type: 'file-error',
      error: {
        ...error,
        deps: uniqueDeps(error.deps, response.fileExtract?.deps),
      },
      ...(diagnostics ? { diagnostics } : {}),
    });
    stats.fileErrors++;
  } else {
    let fileCaptureOutcome =
      runCaptures && dbAdapter && mediaCacheAdapter
        ? await persistDeclaredCaptures({
            result: fileRender.captures,
            priorManifest: priorStates?.file?.manifest ?? null,
            priorCaptureErrors: priorStates?.file?.captureErrors,
            priorCaptureFailureRenders:
              priorStates?.file?.captureFailureRenders,
            dbAdapter,
            mediaCacheAdapter,
            realmURL,
            sourceURL: captureLedgerSourceURL(fileURL, 'file'),
            sourceGeneration: batch.htmlRowGeneration(fileURL, 'file'),
            // A file's captures draw the file's own bytes, so they are served
            // to every reader of the file.
            renderedAs: REALM_AUTHORITY_RENDER,
            contentHash,
            jobInfo,
            log,
          })
        : undefined;
    let fileCaptureTimingsMs = declaredCaptureTimingsMs(fileRender.captures);
    let fileDiagnostics: Diagnostics | undefined =
      (fileCaptureOutcome && fileCaptureOutcome.errors.length > 0) ||
      fileCaptureTimingsMs
        ? {
            ...(diagnostics ?? {}),
            ...(fileCaptureOutcome && fileCaptureOutcome.errors.length > 0
              ? {
                  captureErrors: fileCaptureOutcome.errors,
                  captureFailureRenders:
                    fileCaptureOutcome.captureFailureRenders,
                }
              : {}),
            ...(fileCaptureTimingsMs
              ? { captureTimingsMs: fileCaptureTimingsMs }
              : {}),
          }
        : diagnostics;
    await batch.updatePrerenderedHtmlEntry(url, {
      type: 'file',
      isolatedHtml: fileRender.isolatedHTML,
      headHtml: fileRender.headHTML,
      atomHtml: fileRender.atomHTML,
      embeddedHtml: fileRender.embeddedHTML,
      fittedHtml: fileRender.fittedHTML,
      markdown: fileRender.markdown,
      deps: response.fileExtract?.deps ?? [],
      ...(fileDiagnostics ? { diagnostics: fileDiagnostics } : {}),
      captures: fileCaptureOutcome?.manifest ?? null,
    });
    stats.filesIndexed++;
  }
}

// Per-URL failure isolation, mirroring the index visit loop's
// (`IndexRunner`'s) handling of the same class of failure. A
// transport-level failure of the visit — its prerender request timing out /
// aborting before a response document exists, or a reader/network error —
// never reaches the in-band error-entry construction in
// `visitForPrerenderedHtml`; the visit rejects instead. Left uncaught, one
// URL's failure propagates out of the visit loop, skips `batch.done()`, and
// discards every other rendered URL's rows for the whole job — and because
// nothing is persisted for the failed URL either, the reconcile sweep reads
// it as "never attempted" and re-enqueues the identical batch every tick.
// Persisting error rows contains the failure to this URL: they carry the
// batch's generation and the last-known-good HTML is preserved beneath the
// error like any other render failure's row.
//
// A rejection the prerender client marked transient (`markVisitRequestFailure`:
// the request aborted, met a 5xx on the prerender path or lost its connection)
// is recorded as `visitRequestFailure`, because it describes the request, not
// the content: the render never returned a verdict, so a retry can
// legitimately succeed (e.g. an abort under temporary prerender congestion).
// The marker makes the failure transient (`isTransientRenderError`): the
// writer keeps a prior good render in place of the error, and the reconcile
// sweep's transient lane retries the row with backoff up to
// `TRANSIENT_RENDER_FAILURE_RETRY_CAP` times, with no render to keep as well.
// The visit-failure lane (`PRERENDER_HTML_VISIT_FAILURE_RETRY_CAP`) retries
// only a row recorded without the transient verdict. The bounds are
// what protect the fleet — each retry of a genuinely pathological visit burns
// its realm's prerender affinity lane for the full request timeout, so retries
// must converge to "recorded outcome, move on" rather than repeat
// indefinitely. A rejection without the marker (a request the prerender path
// refused, a response it could not read) is a deterministic failure, recorded
// like any render error.
async function handleVisitFailure({
  url,
  err,
  batch,
  reader,
  virtualNetwork,
  publiclyReadablePrerenderEpoch,
  onBecameUnreadableToAnonymous,
  jobInfo,
  stats,
  log,
}: {
  url: URL;
  err: unknown;
  batch: Batch;
  reader: Reader;
  virtualNetwork: VirtualNetwork;
  publiclyReadablePrerenderEpoch: number | undefined;
  onBecameUnreadableToAnonymous: (url: string) => Promise<void>;
  jobInfo: JobInfo;
  stats: Stats;
  log: ReturnType<typeof logger>;
}): Promise<void> {
  if (isCardError(err) && err.status === 404) {
    log.info(
      `${jobIdentity(jobInfo)} tried to prerender file ${url.href}, but it no longer exists`,
    );
    return;
  }
  let message = coerceErrorMessage(
    err,
    `Prerendering failed for ${url.href} with no error message (${jobIdentity(jobInfo)})`,
  );
  log.warn(
    `${jobIdentity(jobInfo)} failed to prerender ${url.href}, recording error rows: ${message}`,
  );
  let error = isCardError(err)
    ? serializableError(err)
    : serializableError(
        Object.assign(new CardError(message, { status: 500 }), {
          stack: (err as Error)?.stack,
        }),
      );
  error.message = message;
  if (isVisitRequestFailure(err)) {
    error.visitRequestFailure = true;
  }
  await batch.updatePrerenderedHtmlEntry(url, { type: 'file-error', error });
  stats.fileErrors++;
  // The up-front seeding tombstoned every type this URL previously had in
  // `prerendered_html` — for an existing card that's both `instance` and
  // `file`. Overwriting only the `file` tombstone above would let the swap
  // promote the untouched `instance` tombstone, silently removing a
  // previously-good card's HTML over a transient failure. The batch records
  // which live row types it tombstoned, so an existing card is protected
  // even when the file can't be read — which may be exactly how the visit
  // failed. Re-parsing the source is only the fallback for a URL with no
  // prior rendering, which has no row to protect but should still surface
  // its failure as an instance error when it's a card.
  let isCardInstance =
    batch.prerenderedHtmlTombstonedLiveTypes(url.href)?.includes('instance') ??
    false;
  if (!isCardInstance && url.href.endsWith('.json')) {
    try {
      let fileRef = await reader.readFile(url);
      let resource = fileRef?.content
        ? (JSON.parse(fileRef.content)?.data as unknown)
        : undefined;
      isCardInstance = Boolean(resource && isCardResource(resource));
    } catch (parseErr) {
      log.warn(
        `${jobIdentity(jobInfo)} could not determine whether ${url.href} is a card instance after its visit failed: ${(parseErr as Error)?.message}`,
      );
    }
  }
  if (isCardInstance) {
    await batch.updatePrerenderedHtmlEntry(url, {
      type: 'instance-error',
      error,
      ...(await publiclyReadablePrerenderOnError({
        url,
        batch,
        virtualNetwork,
        publiclyReadablePrerenderEpoch,
        onBecameUnreadableToAnonymous,
      })),
    });
    stats.instanceErrors++;
  }
}

// The card+json read a visitor who isn't signed in sends for the card, which
// says whether such a visitor may read it, and what they are served: the card
// with the links they may not read or load left out. A refusal makes the card
// unreadable to them; any other answer that isn't 200 leaves it unknown. A
// body its type's `read` projected is not the card's stored source with links
// left out, so the card gets no copy (ADR 062 §1.4).
async function readAsAnonymousVisitor(
  url: URL,
  virtualNetwork: VirtualNetwork,
): Promise<
  { status: 'readable'; served: unknown } | PubliclyReadablePrerender
> {
  let readStatus: number;
  let served: unknown;
  try {
    // Marked as the platform's own, as the render's requests are: a request
    // the realm gets from inside the server carries no visitor's address, and
    // one from our infrastructure is never counted against a visitor's limit
    // or refused by a blocklist.
    let response = await virtualNetwork.fetch(url.href.replace(/\.json$/, ''), {
      headers: {
        Accept: SupportedMimeType.CardJson,
        [CLIENT_CLASS_HEADER]: INFRA_CLIENT_CLASS,
      },
    });
    readStatus = response.status;
    if (
      readStatus === 200 &&
      response.headers.get('cache-control') ===
        PROJECTED_CARD_JSON_CACHE_CONTROL
    ) {
      await response.body?.cancel();
      return { status: 'projected' };
    }
    if (readStatus === 200) {
      served = await response.json();
    } else {
      await response.body?.cancel();
    }
  } catch (e) {
    return {
      status: 'error',
      diagnostics: {
        message: `could not ask whether a visitor who isn't signed in may read the card: ${coerceErrorMessage(e, 'the read failed')}`,
      },
    };
  }
  if ([401, 403, 404].includes(readStatus)) {
    return { status: 'unreadable', diagnostics: { readStatus } };
  }
  if (readStatus !== 200) {
    return {
      status: 'error',
      diagnostics: {
        readStatus,
        message: `the read a visitor who isn't signed in sends answered ${readStatus}`,
      },
    };
  }
  return { status: 'readable', served };
}

// Moves the realm's publicly readable prerender epoch when a card such a
// visitor could read under it no longer is (see `bumpEpochOnce`).
async function noteIfBecameUnreadableToAnonymous({
  url,
  batch,
  publiclyReadablePrerender,
  publiclyReadablePrerenderEpoch,
  onBecameUnreadableToAnonymous,
}: {
  url: URL;
  batch: Batch;
  publiclyReadablePrerender: PubliclyReadablePrerender;
  publiclyReadablePrerenderEpoch: number;
  onBecameUnreadableToAnonymous?: (url: string) => Promise<void>;
}): Promise<void> {
  if (publiclyReadablePrerender.status !== 'unreadable') {
    return;
  }
  let prior = await batch.priorPubliclyReadablePrerender(url);
  if (
    prior?.status === 'rendered' &&
    prior.epoch === publiclyReadablePrerenderEpoch
  ) {
    await onBecameUnreadableToAnonymous?.(url.href);
  }
}

// The copy an instance error writes in place of the one production holds,
// where the card's render failed. The visitor's read is made as on a render
// that succeeds: only while it answers 200 is the copy production holds kept,
// so an edit that both takes the card out of such a visitor's reach and
// breaks its render doesn't leave the old copy served.
async function publiclyReadablePrerenderOnError({
  url,
  batch,
  virtualNetwork,
  publiclyReadablePrerenderEpoch,
  onBecameUnreadableToAnonymous,
}: {
  url: URL;
  batch: Batch;
  virtualNetwork: VirtualNetwork;
  publiclyReadablePrerenderEpoch: number | undefined;
  onBecameUnreadableToAnonymous?: (url: string) => Promise<void>;
}): Promise<{ publiclyReadablePrerender?: PubliclyReadablePrerender }> {
  if (
    !batch.rendersPubliclyReadablePrerender ||
    publiclyReadablePrerenderEpoch === undefined
  ) {
    return {};
  }
  let read = await readAsAnonymousVisitor(url, virtualNetwork);
  if (read.status === 'readable') {
    return {};
  }
  await noteIfBecameUnreadableToAnonymous({
    url,
    batch,
    publiclyReadablePrerender: read,
    publiclyReadablePrerenderEpoch,
    onBecameUnreadableToAnonymous,
  });
  return { publiclyReadablePrerender: read };
}

// Renders a card a second time as a visitor who isn't signed in, for a realm
// with a host URL (see `publicly-readable-prerender.ts`). The render holds no
// session at all, so every read it makes, its realm's `_info`, the cards it
// links to, its searches and its modules, is answered as such a visitor's read
// is, and the tab it runs in serves only renders that hold none
// (`toAffinityKey`).
//
// The card's own source is handed to the render, as the realm's own render is
// handed it, since such a visitor may be granted the card's `read` without its
// stored bytes. So whether they may read the card is asked first, with the read
// their browser sends.
//
// The copy is what the host app draws once it takes over the page as that
// visitor: a link to a card they may not read, or whose code they may not load,
// is an empty spot in both. A card whose own code they may not load gets no
// copy.
//
// The card's declared captures are drawn in the same render, so a picture of
// the card, such as the page's `og:image`, leaves out what its markup leaves
// out. A caller who isn't signed in is served only these (ADR 062 §1.2).
async function renderPubliclyReadablePrerender({
  url,
  realmURL,
  renderScope,
  prerenderer,
  virtualNetwork,
  batchId,
  jobInfo,
  jobPriority,
  cardSource,
  reader,
  persistCaptures,
  renderOptions,
  log,
}: {
  url: URL;
  realmURL: URL;
  renderScope: string | undefined;
  prerenderer: Prerenderer;
  virtualNetwork: VirtualNetwork;
  batchId: string;
  jobInfo: JobInfo;
  jobPriority?: number;
  cardSource: ReturnType<typeof cardSourceForVisit>;
  reader: Reader;
  // Set when the pass can persist captures: stores the card's declared
  // captures the render drew, as a visitor's view of the card.
  persistCaptures?: (
    result: DeclaredCaptureVisitResult | undefined,
  ) => ReturnType<typeof persistDeclaredCaptures>;
  renderOptions: RenderRouteOptions;
  log: ReturnType<typeof logger>;
}): Promise<PubliclyReadablePrerender> {
  let read = await readAsAnonymousVisitor(url, virtualNetwork);
  if (read.status !== 'readable') {
    return read;
  }
  let served = read.served;
  if (!cardSource) {
    // Without its source the render would read the card's stored bytes with
    // no session, which such a visitor may be refused while they may read
    // the card, and the refusal would read as code they may not load.
    return {
      status: 'error',
      diagnostics: {
        message: 'the card is too large to hand its source to the render',
      },
    };
  }
  let response: RenderVisitResponse;
  try {
    response = await prerenderer.prerenderVisit({
      affinityType: 'realm',
      affinityValue: realmURL.href,
      realm: realmURL.href,
      url: url.href,
      // No sessions: the render reads only what such a visitor may.
      auth: '{}',
      batchId,
      ...(renderScope !== undefined ? { renderScope } : {}),
      visitType: 'prerender-html',
      renderOptions: { ...renderOptions, asAnonymousVisitor: true },
      cardSource: {
        ...withLinksAsServed(cardSource, served),
        linked: await linkedCardSources(
          served,
          new RealmPaths(realmURL, virtualNetwork),
          virtualNetwork,
          reader,
        ),
      },
      ...(jobPriority !== undefined ? { priority: jobPriority } : {}),
      jobId: `${jobInfo.jobId}.${jobInfo.reservationId}`,
      // The card's declared captures, drawn on the same tab as such a
      // visitor sees the card. No prior capture is carried forward: one
      // drawn by an earlier render may show what such a visitor could read
      // then and can't now.
      ...(persistCaptures ? { captures: {} } : {}),
    });
  } catch (e) {
    log.warn(
      `${jobIdentity(jobInfo)} the publicly readable prerender of ${url.href} failed: ${coerceErrorMessage(e, 'no message')}`,
    );
    return {
      status: 'error',
      diagnostics: { message: coerceErrorMessage(e, 'the render failed') },
    };
  }
  let card = response.card;
  let cardError = card?.error ?? response.pageUnusableError;
  if (cardError || !card) {
    let status = cardError?.error?.status;
    // The card's own read was admitted above and its source handed to the
    // render, and a link such a visitor may not follow, in its realm or
    // withheld by another, was left out of that source, so a refusal here is
    // of code: the card's own, or that of a linked card in another realm
    // which such a visitor may read but whose code they may not load
    // (remediation 062).
    let unloadable = status === 401 || status === 403;
    return {
      status: unloadable ? 'unloadable-code' : 'error',
      diagnostics: {
        message: cardError?.error?.message ?? 'the render returned no card',
        ...(status !== undefined ? { renderStatus: status } : {}),
        ...(cardError?.error?.deps?.length
          ? { deps: cardError.error.deps }
          : {}),
      },
    };
  }
  let captures = await persistCaptures?.(card.captures);
  return {
    status: 'rendered',
    isolatedHtml: card.isolatedHTML,
    headHtml: card.headHTML,
    atomHtml: card.atomHTML,
    embeddedHtml: card.embeddedHTML,
    fittedHtml: card.fittedHTML,
    deps: card.deps ?? [],
    captures: captures?.manifest ?? null,
  };
}

// The prefix a failed capture of the publicly readable prerender is recorded
// under in the row's `diagnostics.captureErrors`, beside the realm's own.
const VISITOR_CAPTURE_ERROR_PREFIX = 'publicly-readable:';

// The visitor's failed captures among a row's recorded ones, by the names
// they failed under, which seed the next visitor render's bookkeeping.
function visitorCaptureErrors(
  errors: DeclaredCaptureError[] | null | undefined,
): DeclaredCaptureError[] {
  return (errors ?? [])
    .filter((error) => error.name.startsWith(VISITOR_CAPTURE_ERROR_PREFIX))
    .map((error) => ({
      ...error,
      name: error.name.slice(VISITOR_CAPTURE_ERROR_PREFIX.length),
    }));
}

// The stored source of each card in this realm the visitor's card+json read
// side-loaded, which is each linked card they may read and load, so the
// render builds them as the realm's own render does rather than reading their
// stored bytes with no session. Each source leaves out the links its resource
// in the read leaves out (`sourceWithLinksAsServed`), so a linked card shows
// an empty field where the read withheld what it links to, as the card does.
// A linked card in another realm is read from
// that realm, which decides whether such a visitor may have its bytes.
// Served ids are in RRI form, so each is resolved through the virtual network
// (ADR 002 §1.2), and the sources are keyed by the URL it resolves to, which
// is how `stashedLinkedCardDocument` in the host looks them up.
async function linkedCardSources(
  served: unknown,
  realmPaths: RealmPaths,
  virtualNetwork: VirtualNetwork,
  reader: Reader,
): Promise<Record<string, string>> {
  let included = (served as { included?: { type?: unknown; id?: unknown }[] })
    ?.included;
  let servedByHref = new Map<string, unknown>();
  for (let resource of Array.isArray(included) ? included : []) {
    if (resource?.type !== 'card' || typeof resource.id !== 'string') {
      continue;
    }
    let cardURL: URL;
    try {
      cardURL = virtualNetwork.toURL(resource.id);
    } catch {
      continue;
    }
    if (realmPaths.inRealm(cardURL)) {
      servedByHref.set(cardURL.href, resource);
    }
  }
  let linked: Record<string, string> = {};
  await Promise.all(
    [...servedByHref].map(async ([href, resource]) => {
      let file = await reader.readFile(new URL(`${href}.json`));
      if (file && file.content.length <= MAX_STASHED_CARD_SOURCE_LENGTH) {
        linked[href] = sourceWithLinksAsServed(file.content, resource);
      }
    }),
  );
  return linked;
}

// The card's stored source with each relationship left out that the card+json
// read such a visitor sends left out, so the render links only the cards the
// host app links once it loads the card as them (ADR 062 §1.5). Without it the
// render would ask for a card the visitor may not read, and the refusal would
// fail the whole render rather than leave its field empty.
function withLinksAsServed(
  cardSource: NonNullable<ReturnType<typeof cardSourceForVisit>>,
  served: unknown,
): NonNullable<ReturnType<typeof cardSourceForVisit>> {
  return {
    ...cardSource,
    source: sourceWithLinksAsServed(
      cardSource.source,
      (served as { data?: unknown } | undefined)?.data,
    ),
  };
}

// A card's stored source with each relationship left out that `resource`, the
// card as such a visitor's read serves it, leaves out. A linked card's source
// is trimmed by its resource in the read's `included` the same way the card's
// own is, so the render doesn't follow a link of a linked card the read left
// out.
function sourceWithLinksAsServed(source: string, resource: unknown): string {
  let servedRelationships = (
    resource as { relationships?: Record<string, unknown> } | undefined
  )?.relationships;
  let doc: { data?: { relationships?: Record<string, unknown> } };
  try {
    doc = JSON.parse(source);
  } catch {
    return source;
  }
  let relationships = doc?.data?.relationships;
  if (!relationships || typeof relationships !== 'object') {
    return source;
  }
  let dropped = Object.keys(relationships).filter(
    (field) => !servedRelationships || !(field in servedRelationships),
  );
  if (dropped.length === 0) {
    return source;
  }
  for (let field of dropped) {
    delete relationships[field];
  }
  return JSON.stringify(doc, null, 2);
}
