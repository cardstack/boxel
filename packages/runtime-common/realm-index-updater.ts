import {
  IndexWriter,
  Deferred,
  type Job,
  hasExecutableExtension,
  logger,
  systemInitiatedPriority,
  userInitiatedPriority,
  type Stats,
  type DBAdapter,
  type QueuePublisher,
} from './index.ts';
import {
  indexingFanOutLane,
  indexingWriterLane,
  INCREMENTAL_INDEX_JOB_TIMEOUT_SEC,
  makeIncrementalArgsWithCallerMetadata,
  mapIncrementalDoneResult,
  type IncrementalIndexEnqueueArgs,
} from './jobs/indexing.ts';
import type { RunIndexing } from './run-indexing.ts';
import { enqueueReindexRealmJob } from './jobs/reindex-realm.ts';
import type {
  DeferredPrerenderHtml,
  FromScratchResult,
  IncrementalChange,
  IncrementalDoneResult,
  SharedIndexPass,
} from './tasks/indexer.ts';
import type { Realm } from './realm.ts';
import { RealmPaths, isPartialWritePath, realmConfigHrefFor } from './paths.ts';
import { ignore, type Ignore } from './ignore.ts';
import { settledBy } from './settled-by.ts';
import { trimExecutableExtension } from './executable-extensions.ts';

// One file's place in an index job's change set: whether the file is there to
// be visited or gone. A job carries a set of these rather than one operation
// for the whole job because a single commit can write some files and remove
// others, and the invalidation fan-out for all of them has to be computed
// against one snapshot of the realm.
export interface IndexChange {
  url: URL;
  operation: 'update' | 'delete';
}

// What an index pass reports about itself alongside the URLs it invalidated.
export interface IncrementalIndexMeta {
  generation?: number;
  // The deduped adoption-chain keys the pass touched. Absent when the pass
  // couldn't report them (an older worker mid-deploy), which is the signal to
  // subscribers that nothing can be ruled out from types alone.
  invalidatedTypes?: string[];
  // Present when the pass indexed other publishes alongside this caller's.
  sharedPass?: SharedIndexPass;
}

export interface IncrementalIndexOptions {
  // Runs once the job is durably enqueued, before anything waits on the
  // worker. `enqueueChanges` returns at that boundary, so its own callers can
  // see it without a hook; a caller of the awaited form cannot, and for one
  // reporting where a write's time went the difference matters — queueing the
  // job and waiting for a worker to run it are different problems with
  // different fixes.
  onEnqueued?: () => void;
  onInvalidation?: (
    invalidatedURLs: URL[],
    meta: IncrementalIndexMeta,
  ) => Promise<void>;
  // Runs after the worker job resolves and onInvalidation finishes, but
  // before the indexing deferred is fulfilled and removed from
  // #incrementalIndexingDeferreds. This is the hook callers use for work that
  // must happen before `realm.incrementalIndexing()` resolves — for example,
  // the post-worker invalidation broadcast on the deferred-indexing path.
  // Without this, an outer `.then()` would fire after the drain returns and
  // could race with test teardown.
  onSettled?: () => Promise<void> | void;
  // Runs when the worker job rejects, inside the same deferred lifecycle
  // as onSettled (before the quiescence deferred fulfills). A failed
  // incremental job may still have persisted setup-phase error docs, so
  // callers use this to run the cache-invalidation / broadcast work the
  // success path routes through onInvalidation — otherwise those rows
  // stay hidden behind stale caches and silent subscribers until the
  // next successful swap. Best-effort: a hook failure is logged and the
  // job's own rejection still propagates through `settled`.
  onFailed?: (error: unknown) => Promise<void> | void;
  // True when the write behind this pass handed its cards to the refresher itself,
  // so the landing is not reported as one the refresher has yet to hear of. See
  // `RealmIndexUpdater.onPassLanded`.
  derivedHandled?: boolean;
  // For such a pass: resolves once the refresher has patched the write's cards into
  // their index rows, true when every row holds what the write stored. A card
  // read does not wait for a pass that says true. See `invalidation/read-gate.ts`.
  derivedRowsRight?: Promise<boolean>;
  clientRequestId?: string | null;
  // Recorded on this caller's entry in the job so whichever caller announces
  // a shared pass can say what each writer authored. See CoalescedCaller.
  clientAuthored?: string[];
  // Whether the caller announces the pass the moment it lands, rather than
  // after later passes of the same write. See CoalescedCaller.
  announcesPass?: boolean;
  // False when the write asked for no realm events, so neither the pass's
  // render job nor a follow-up pass announces anything on its behalf. See
  // `IncrementalArgs.realmEvents`.
  realmEvents?: boolean;
  // Matrix user whose HTTP write produced this job, when known. Scopes
  // the read endpoints' read-your-writes drain — see
  // #incrementalIndexingDeferreds.
  initiatedBy?: string | null;
  // The signed-in user whose request this pass indexes, recorded on its
  // caller entry for policy watchers (see `WriteOptions.requestActor`).
  // Absent, it is `initiatedBy`.
  requestActor?: string | null;
  // See IncrementalArgs. `onDeferredPrerenderHtml` receives the set the pass
  // declined to enqueue; it runs inside the deferred lifecycle, alongside
  // onInvalidation, so a caller can carry the set forward before
  // `realm.incrementalIndexing()` resolves.
  deferPrerenderHtml?: boolean;
  carriedPrerenderHtmlChanges?: IncrementalChange[];
  onDeferredPrerenderHtml?: (
    deferred: DeferredPrerenderHtml,
  ) => Promise<void> | void;
  // See IncrementalArgs. Named by the caller rather than inferred from which
  // form it used: awaiting a pass and reading the index for its urls are
  // separate things, and the callers that await without reading back — the
  // file watcher announcing a change somebody else made, a reindex answering
  // 204 — are the ones the in-flight join exists to serve.
  readsOwnWrite?: boolean;
  // See IncrementalArgs. Set by a caller that changed the files it names, and
  // left unset by one announcing a change already on disk — the file watcher,
  // a reindex.
  announcesOwnWrite?: boolean;
  // The automation run whose commit this pass indexes, with what earlier
  // passes of the commit measured. See `IncrementalArgs.runIndexing`.
  runIndexing?: RunIndexing | null;
}

// What names a pass this process is waiting on in a diagnostic: its job type,
// the queue job once the enqueue has landed, when this process started waiting
// on it, and for a pass handed a change set, how many files that set holds and
// the first of them.
interface PendingPass {
  jobType: 'incremental-index' | 'from-scratch-index';
  registeredAt: number;
  jobId?: number;
  fileCount?: number;
  firstFile?: string;
}

// An incremental pass, tagged with what the narrower gates filter on (see
// #incrementalIndexingDeferreds).
type IncrementalPass = PendingPass & {
  jobType: 'incremental-index';
  initiatedBy?: string;
  // See `IncrementalIndexOptions.derivedRowsRight`.
  derivedRowsRight?: Promise<boolean>;
  // The files the pass was asked to index.
  urls: string[];
  // Present while the pass holds the write-path gate, and fulfilled (then
  // removed) when it stops: once its definition phase has run, or when the
  // whole pass settles. See `incrementalIndexingAffectingStaging`.
  stagingHold?: Deferred<void>;
  // Whether the pass carries a changed executable module. Such a pass
  // re-renders the module's dependents, so their index rows describe the old
  // module until it settles. See `incrementalIndexingAffectingIndexedValues`.
  changesModules?: boolean;
  // The changed modules' URLs without their extensions, the way a card's
  // index row names the modules it was built from.
  changedModuleHrefs?: string[];
  // This process's count of incremental passes when the pass registered, so
  // a gate can tell the passes registered after some read from the ones it
  // saw. See `incrementalIndexingAffectingIndexedValues`.
  seq: number;
};

// What a pass over changed modules runs before anything else, handed the
// pass's module changes, so that a staging write resolves no definition the
// changes have made stale. Settles once that holds everywhere a staging write
// could look; rejects when it could not be established, in which case the
// pass holds the write-path gate until it settles, as the realm's settling
// hooks drop the changed modules' definitions again whether the pass
// succeeds or fails.
export type DefinitionPhase = (moduleChanges: IndexChange[]) => Promise<void>;

export class RealmIndexUpdater {
  #realm: Realm;
  #realmURL: URL | undefined;
  #log = logger('realm-index-updater');
  #ignoreData: Record<string, string> = {};
  // Bumped every time a from-scratch result writes #ignoreData. Concurrent
  // incrementals capture this version when they snapshot #ignoreData; if a
  // from-scratch lands between snapshot and incremental completion, the
  // incremental's stale result is dropped on the floor instead of clobbering
  // the fresher data. This is reachable now that incrementals can be queued
  // alongside an in-flight from-scratch (no gate a write waits on covers
  // from-scratch jobs).
  #ignoreDataVersion = 0;
  #ignoreRulesLoad: Promise<void> | undefined;
  #stats: Stats = {
    instancesIndexed: 0,
    filesIndexed: 0,
    instanceErrors: 0,
    fileErrors: 0,
    totalIndexEntries: 0,
  };
  #indexWriter: IndexWriter;
  #dbAdapter: DBAdapter;
  #queue: QueuePublisher;
  #definitionPhase: DefinitionPhase | undefined;
  // Tracked separately so a gate can be built over the incremental (and copy)
  // jobs alone — the ones whose race against concurrent file writes a waiting
  // caller cares about. From-scratch jobs are tracked too, but only so that
  // callers wanting "all indexing has settled" semantics (e.g. publish)
  // continue to see them via `indexing()`.
  //
  // These deferreds are quiescence signals, not success signals: they are
  // always fulfilled, never rejected, even when the underlying job fails.
  // Failures travel to interested callers via the per-job promise (`settled`
  // for incremental, `completed` for from-scratch, the method's own throw
  // for copy) and via error_doc inside the worker. Rejecting the gate would
  // (a) turn a background indexing failure into a 500 for whatever
  // unrelated request happens to be awaiting the write-path gate, and
  // (b) become an unhandled promise rejection whenever a deferred-indexing
  // job fails while nothing is draining the gate.
  // Each incremental/copy deferred is tagged with what a narrower gate needs
  // to decide whether it is one of the passes that caller must wait for.
  //
  // `initiatedBy` is the matrix user whose HTTP write produced the job, when
  // known. Read endpoints use it to scope their read-your-writes drain to the
  // requesting user's own writes (`incrementalIndexingInitiatedBy`) instead of
  // parking every reader behind whatever indexing happens to be in flight.
  // System-originated jobs (the file watcher) carry no tag.
  //
  // `stagingHold` is present while the pass can still move one of the two
  // things a staging write resolves out of shared state: the definitions of
  // the realm's executable modules, or the realm's own config document. The
  // write path uses it (`incrementalIndexingAffectingStaging`) to wait for
  // those passes alone, and for a module pass only until its definition phase
  // has run — an instance-only fan-out, and a module's dependents being
  // re-indexed, move neither and so gate no writer.
  //
  // Every deferred, from-scratch included, also carries a `PendingPass` so
  // `describeIndexing()` can name what a stalled wait is stuck behind.
  #incrementalIndexingDeferreds = new Map<Deferred<void>, IncrementalPass>();
  #incrementalPassSeq = 0;
  #fullIndexingDeferreds = new Map<Deferred<void>, PendingPass>();
  // Called in this process each time an index pass it was waiting for has
  // committed, before the pass stops counting as in flight. A from-scratch
  // pass names nothing. An incremental one names the rows it invalidated
  // and their types, when the worker reported them.
  onPassLanded: ((pass: LandedPass) => void) | undefined;
  // Called with the follow-up job a pass's commit enqueued when its
  // validation rounds ran out with rows still stale. Nothing in this process
  // waits for that job otherwise, so without this its landing goes untold.
  onFollowUp: ((jobId: number) => void) | undefined;

  constructor({
    realm,
    dbAdapter,
    queue,
    definitionPhase,
  }: {
    realm: Realm;
    dbAdapter: DBAdapter;
    queue: QueuePublisher;
    // Absent, a pass over changed modules holds the write-path gate until it
    // settles.
    definitionPhase?: DefinitionPhase;
  }) {
    if (!dbAdapter) {
      throw new Error(
        `DB Adapter was not provided to SearchIndex constructor--this is required when using a db based index`,
      );
    }
    this.#dbAdapter = dbAdapter;
    this.#indexWriter = new IndexWriter(dbAdapter);
    this.#queue = queue;
    this.#realm = realm;
    this.#definitionPhase = definitionPhase;
  }

  get stats() {
    return this.#stats;
  }

  private get realmURL() {
    return (this.#realmURL ??= new URL(this.#realm.url));
  }

  private get ignoreMap() {
    let ignoreMap = new Map<string, Ignore>();
    for (let [url, contents] of Object.entries(this.#ignoreData)) {
      ignoreMap.set(url, ignore().add(contents));
    }
    return ignoreMap;
  }

  // Applies the realm-root ignore rules read from disk. The rules otherwise
  // arrive only with a from-scratch result, so a realm that boots on an
  // existing index would ignore nothing, and a replica that didn't run the pass
  // after an ignore file changed would keep applying the old rules. `read`
  // returns undefined when the files are unchanged since the last load. The
  // load is registered before `read` starts, so a pass enqueued meanwhile
  // waits for it before it snapshots the rules.
  loadIgnoreRules(read: () => Promise<string[] | undefined>): Promise<void> {
    let load = (async () => {
      let rules = await read();
      if (rules === undefined) {
        return;
      }
      this.#ignoreData =
        rules.length > 0 ? { [this.realmURL.href]: rules.join('\n') } : {};
    })();
    this.#ignoreRulesLoad = load.catch(() => {});
    return load;
  }

  // Settles once any in-flight `loadIgnoreRules` has applied its rules.
  async ignoreRulesLoaded(): Promise<void> {
    await this.#ignoreRulesLoad;
  }

  async isNewIndex(): Promise<boolean> {
    return await this.#indexWriter.isNewIndex(this.realmURL);
  }

  // Awaits every queued/in-flight indexing job — incremental, copy, and
  // from-scratch. Use this when you genuinely need all indexing to settle
  // (e.g. before publishing a realm). No gate a request waits on is this
  // wide: blocking one on from-scratch is unsafe under reindex storms, where
  // a queued from-scratch can sit behind hundreds of jobs and stall every
  // PATCH for hours.
  // A pass can start another while it settles (a changed ignore file starts a
  // from-scratch pass), so the wait repeats until nothing is pending.
  indexing() {
    let pendingPasses = () => [
      ...this.#incrementalIndexingDeferreds.keys(),
      ...this.#fullIndexingDeferreds.keys(),
    ];
    if (pendingPasses().length === 0) {
      return undefined;
    }
    return (async () => {
      let pending = pendingPasses();
      while (pending.length > 0) {
        await Promise.all(pending.map((deferred) => deferred.promise));
        pending = pendingPasses();
      }
    })();
  }

  // Names each pass `indexing()` is waiting on: its queue job, job type, the
  // files it indexes when it was handed a change set, and how long this
  // process has been waiting on it. A wait on indexing can outlast its caller
  // because the pass is queued behind unrelated work — another realm's
  // backlog, or this realm's own prerender pass — and the job id is what
  // finds that work in the queue. Read from this process's own bookkeeping,
  // so it costs nothing and cannot fail.
  describeIndexing(): string[] {
    let now = Date.now();
    return [
      ...this.#incrementalIndexingDeferreds.values(),
      ...this.#fullIndexingDeferreds.values(),
    ].map(({ jobType, jobId, registeredAt, fileCount, firstFile }) => {
      let details: string[] = [jobType];
      if (fileCount !== undefined && firstFile !== undefined) {
        details.push(
          fileCount === 1
            ? `1 file: ${firstFile}`
            : `${fileCount} files, first ${firstFile}`,
        );
      }
      details.push(`pending ${Math.round((now - registeredAt) / 1000)}s`);
      let job = jobId === undefined ? 'job not yet enqueued' : `job ${jobId}`;
      return `${job} (${details.join(', ')})`;
    });
  }

  // How far the index is behind its source by this process's own
  // bookkeeping: how many passes it is waiting on, and how long it has waited
  // on the oldest. What `indexLag` reads from the queue, for a realm with no
  // queue to read, where every pass is this process's.
  indexLag(): { pending: number; oldestPendingMs?: number } {
    let passes = [
      ...this.#incrementalIndexingDeferreds.values(),
      ...this.#fullIndexingDeferreds.values(),
    ];
    if (passes.length === 0) {
      return { pending: 0 };
    }
    let oldest = Math.min(...passes.map(({ registeredAt }) => registeredAt));
    return {
      pending: passes.length,
      oldestPendingMs: Math.max(0, Date.now() - oldest),
    };
  }

  // Awaits every in-flight incremental and copy job, whatever it touched.
  // From-scratch jobs are excluded because workers read files independently
  // of realm-server writes and each row write is atomic; a from-scratch
  // sitting queued behind a system-wide reindex must not block user PATCHes.
  //
  // This is the widest gate a request waits on. Its consumers are the readers
  // of the index as a whole — the publishability report, the indexing-error
  // report, and the cheap "is anything pending at all" check the
  // read-your-writes drain starts from.
  //
  // A write about to stage wants `incrementalIndexingAffectingStaging()`
  // instead; waiting here would make one card's fan-out gate every other
  // card's write.
  incrementalIndexing() {
    if (this.#incrementalIndexingDeferreds.size === 0) {
      return undefined;
    }
    return Promise.all(
      [...this.#incrementalIndexingDeferreds.keys()].map(
        (deferred) => deferred.promise,
      ),
    ).then(() => undefined);
  }

  // Awaits the incremental and copy jobs of one writer's lane: those
  // `initiatedBy` wrote, or with it absent, the work nobody initiated (the
  // owner's lane). A bulk commit times its render-hold release off this. The
  // hold names the writer's render lane, and every pass the commit spawns
  // carries the commit's writer, so this outlives each of them whatever it
  // touched — which is what keeps the merge window a bulk import depends on —
  // without waiting on another writer's passes, whose renders the hold never
  // delayed.
  incrementalIndexingOfWriter(
    initiatedBy: string | null | undefined,
  ): Promise<void> | undefined {
    let writer = initiatedBy ?? undefined;
    let pending = [...this.#incrementalIndexingDeferreds.entries()]
      .filter(([, entry]) => entry.initiatedBy === writer)
      .map(([deferred]) => deferred.promise);
    if (pending.length === 0) {
      return undefined;
    }
    return Promise.all(pending).then(() => undefined);
  }

  // Awaits only the incremental jobs whose write was initiated by `user` —
  // the read-your-writes slice of `incrementalIndexing()`. Returns undefined
  // when this user has nothing in flight, even while other users' or
  // system-originated jobs are pending: those jobs can only make the caller's
  // read fresher-than-requested, never wrong, because the production index
  // rows stay live (and consistent) until the pass's swap lands.
  //
  // `holdsForMs` bounds how long each pass counts, measured from when the
  // pass was registered rather than from this call. A pass can run for many
  // minutes — a module's fan-out re-indexes every card built on the module,
  // a card's re-indexes every card that links to it — and it can sit queued
  // in the writer's lane behind their earlier passes for as long again. A
  // reader sees none of it until the pass commits. Counted for its whole
  // length, every read the writer makes would wait out its own budget and
  // then serve the old row anyway; bounded from the pass's registration, the
  // reads in a short pass still see its rows, and once a pass has outlived
  // the bound no read waits on it again.
  //
  // A pass cannot land before the writer's older passes in its lane, since a
  // lane runs one pass at a time: a save made while an earlier pass of the
  // writer's runs is queued behind it. So the bound runs from when the
  // oldest pass still pending in that lane registered, not from the pass's
  // own registration. A writer who keeps saving while one long pass runs
  // would otherwise have every read in the budget after each save wait out
  // the rest of it, for a pass that could not land in time.
  //
  // Resolves true when every pass it waited on landed, and false when the
  // hold of any of them ended first. It waits only on the passes pending
  // when it is called: a pass the writer registers afterwards neither delays
  // it nor changes its result.
  incrementalIndexingInitiatedBy(
    user: string,
    opts?: { holdsForMs?: number },
  ): Promise<boolean> | undefined {
    let holdsFor = opts?.holdsForMs;
    let now = Date.now();
    let passes = [...this.#incrementalIndexingDeferreds.entries()].filter(
      ([, { initiatedBy }]) => initiatedBy === user,
    );
    // The earliest registration still pending in each of the writer's lanes:
    // their own lane, and their fan-out lane for passes over modules.
    let laneStartedAt = new Map<boolean, number>();
    for (let [, { changesModules, registeredAt }] of passes) {
      let lane = changesModules === true;
      laneStartedAt.set(
        lane,
        Math.min(laneStartedAt.get(lane) ?? registeredAt, registeredAt),
      );
    }
    let pending = passes.flatMap(([deferred, { changesModules }]) => {
      if (holdsFor === undefined) {
        return [deferred.promise.then(() => true)];
      }
      let until = laneStartedAt.get(changesModules === true)! + holdsFor;
      return until > now ? [settledBy(deferred.promise, until)] : [];
    });
    if (pending.length === 0) {
      return undefined;
    }
    return Promise.all(pending).then((landed) => landed.every(Boolean));
  }

  // The incremental passes `incrementalIndexingInitiatedBy(user)` awaits, or
  // with no user every one in flight, each with what the refresher says of the
  // write behind it. For the read gate of a realm with derived fields on.
  pendingIncrementalPasses(
    user?: string,
  ): { landed: Promise<void>; rowsRight?: Promise<boolean>; urls: string[] }[] {
    return [...this.#incrementalIndexingDeferreds.entries()]
      .filter(
        ([, { initiatedBy }]) => user === undefined || initiatedBy === user,
      )
      .map(([deferred, { derivedRowsRight, urls }]) => ({
        landed: deferred.promise,
        urls,
        ...(derivedRowsRight ? { rowsRight: derivedRowsRight } : {}),
      }));
  }

  // Awaits only the incremental passes that can move what a staging
  // write resolves — the slice of `incrementalIndexing()` a write about to
  // stage is actually exposed to. Returns undefined when nothing qualifying
  // is in flight, even while instance-only passes are still draining: those
  // rewrite index rows a staging write does not read, so waiting for one buys
  // it nothing and costs it however long the other card's fan-out takes.
  //
  // Two kinds of change qualify, because a staging write resolves two things
  // out of shared state rather than one:
  //
  //   - an executable module, which is what a card's type is built from. A
  //     staging write resolves a type through the definition lookup, whose
  //     cached definitions live in the `modules` table beside the loader
  //     epoch that tells a prerender tab its evaluated modules are stale. It
  //     reads no index row for it. So what has to have happened before
  //     another write may stage is that the changed modules' definitions,
  //     and those of every module built on them, are dropped from the cache
  //     and a fresh epoch minted, so the next lookup re-derives them from
  //     the new source — and not the re-indexing of the cards that depend on
  //     the module, which writes only rows a staging write never reads. A
  //     module's new bytes have that done as they land, by the realm's
  //     write path or its file watcher, before the pass is enqueued; what
  //     they could not do, and a module removed through the realm, the
  //     pass's definition phase does (see `Realm.#runDefinitionPhase`). The
  //     pass holds this gate until that phase has run,
  //     and no longer, however many dependents it goes on to re-index. The
  //     definitions are dropped in shared tables, so afterwards a lookup on
  //     any replica re-derives, from that replica's view of the module's
  //     bytes (see `Realm.#dropDefinitions` for the peer that has not
  //     yet seen the change). The gate itself tracks only this process's
  //     passes: a write on a peer replica does not wait on it;
  //   - the realm's config document, whose indexed row overlays — and wins
  //     over — the settings read off disk, so a program reading a setting
  //     would otherwise see one the realm has already replaced. That row is
  //     index state, visible only once the pass commits, so a pass carrying
  //     the config document holds the gate until it settles.
  //
  // Everything else a batch resolves is either the stored bytes, which the
  // write lock already makes exclusive, or the realm's ignore rules. The
  // ignore rules are not stored bytes and not under the lock, but no pass this
  // gate could wait for moves them: they are written only by a from-scratch
  // pass's discovery step, and an incremental echoes back the set it was
  // handed. A gate over incremental passes is therefore the wrong
  // place to guard them, not a place that forgot to.
  //
  // From-scratch passes are outside this gate for the same reason they are
  // outside `incrementalIndexing()`, but the reason has to be re-derived from
  // the question being asked here rather than inherited: the same job-type
  // membership answers "should I wait for this" and "can I trust what this
  // produced" differently. For the wait, a from-scratch re-derives index rows
  // from bytes already on disk and its production rows stay live and
  // consistent until the pass's swap, so it moves nothing a staging
  // write reads — while waiting for one would park every writer in the realm
  // for as long as a full reindex takes. Excluded, and not because the other
  // gate excludes it.
  incrementalIndexingAffectingStaging(): Promise<void> | undefined {
    let pending = [...this.#incrementalIndexingDeferreds.values()]
      .map(({ stagingHold }) => stagingHold?.promise)
      .filter((promise): promise is Promise<void> => promise !== undefined);
    if (pending.length === 0) {
      return undefined;
    }
    return Promise.all(pending).then(() => undefined);
  }

  // The write-path gate widened for a write that reads index rows as well as
  // resolving definitions — a program transform, which layers a card's
  // computed values and linked values from its `pristine_doc` and
  // `search_doc`. Everything `incrementalIndexingAffectingStaging` waits for,
  // plus every pass over changed modules until it settles, not just until its
  // definition phase has run.
  //
  // A module change can change what a dependent's computed fields compute to
  // without a byte of the dependent moving, so its row describes the old
  // module until the pass re-renders it. Nothing in the row says so: a computed
  // that resolved to nothing is left out of `pristine_doc` the same way one the
  // old module did not declare is, so a reader cannot tell a stale row from a
  // current one by looking. Waiting for the pass is the only way to read the
  // values the new module computes. Instance-only passes stay out of it, as
  // they do of the narrower gate: what a program reads of other cards' edits
  // is eventually consistent by contract (see the card-operations core's
  // `indexedCardValues`), and a module change is the one case where the row
  // would otherwise be stale with nothing written to the card at all.
  //
  // `dependsOnModules` narrows that to the module passes the cards being read
  // were built from: the modules their index rows name, extension-less, as
  // read when this process had registered `asOf` passes (see
  // `modulePassesPending`). A pass over a module none of them depends on
  // re-renders other cards, so their rows are as current before it lands as
  // after, and the batch waits for it only until its definition phase has
  // run, as any write does. A module pass registered after the read is
  // waited for to its end whatever it touches: a pass the batch waited for
  // can have added an import the read could not see, and a pass over that
  // import is one of these. Absent, every module pass is waited for to its
  // end.
  incrementalIndexingAffectingIndexedValues(opts?: {
    dependsOnModules?: { modules: Set<string>; asOf: number };
  }): Promise<void> | undefined {
    let dependsOn = opts?.dependsOnModules;
    let pending = [...this.#incrementalIndexingDeferreds.entries()]
      .map(
        ([
          deferred,
          { changesModules, changedModuleHrefs, seq, stagingHold },
        ]) =>
          changesModules &&
          (!dependsOn ||
            seq > dependsOn.asOf ||
            (changedModuleHrefs ?? []).some((href) =>
              dependsOn.modules.has(href),
            ))
            ? deferred.promise
            : stagingHold?.promise,
      )
      .filter((promise): promise is Promise<void> => promise !== undefined);
    if (pending.length === 0) {
      return undefined;
    }
    return Promise.all(pending).then(() => undefined);
  }

  // How many incremental passes this process has registered, and whether any
  // pass over changed modules is pending now. A reader that narrows its wait
  // by what it read names the count it read against.
  modulePassesPending(): { pending: boolean; asOf: number } {
    return {
      pending: [...this.#incrementalIndexingDeferreds.values()].some(
        ({ changesModules }) => changesModules,
      ),
      asOf: this.#incrementalPassSeq,
    };
  }

  // Ends `pass`'s hold on the write-path gate, if it still has one.
  #releaseStagingHold(pass: IncrementalPass) {
    let hold = pass.stagingHold;
    if (hold) {
      pass.stagingHold = undefined;
      hold.fulfill();
    }
  }

  // Runs a module pass's definition phase and ends the pass's hold on the
  // write-path gate once it has, unless the pass also carries the realm's
  // config document, whose row only the whole pass commits. A phase that
  // fails leaves the hold to the pass's settling: the realm's `onInvalidation`
  // or `onFailed` hook runs before the hold is released, and each drops the
  // changed modules' definitions again.
  // Without a definition phase to run at all, every module pass holds until
  // it settles.
  async #runDefinitionPhase(
    pass: IncrementalPass,
    moduleChanges: IndexChange[],
    { holdsUntilSettled }: { holdsUntilSettled: boolean },
  ): Promise<void> {
    if (!this.#definitionPhase) {
      return;
    }
    try {
      await this.#definitionPhase(moduleChanges);
    } catch (err: any) {
      this.#log.warn(
        `the definition phase for ${moduleChanges.map(({ url }) => url.href).join(', ')} in ${this.realmURL.href} failed, so its pass holds other writers until it settles: ${err?.message ?? String(err)}`,
      );
      return;
    }
    if (!holdsUntilSettled) {
      this.#releaseStagingHold(pass);
    }
  }

  // The realm's own config document, whose index row the realm's settings are
  // overlaid from. Compared by URL rather than by name, so a card that merely
  // ends in `realm.json` somewhere below the root is not mistaken for it, and
  // resolved through the same helper the indexer ranks its visit order with —
  // the gate and the indexer have to agree on which document this is, and two
  // copies of the rule would be free to drift.
  #isRealmConfigDocument(url: URL): boolean {
    return url.href === realmConfigHrefFor(this.realmURL);
  }

  #isRealmIgnoreFile(url: URL): boolean {
    return REALM_IGNORE_FILES.some(
      (name) => url.href === `${this.realmURL.href}${name}`,
    );
  }

  // Set by the realm, which runs the pass through its own reindex so the
  // pass's invalidations reach its subscribers and its peer replicas. The
  // pass announces only if the write that changed the rules did (see
  // `IncrementalIndexOptions.realmEvents`).
  onIgnoreRulesChanged: ((opts: { realmEvents?: boolean }) => void) | undefined;

  // Not awaited by the write that changed the rules: the gates a request
  // waits on never cover a from-scratch pass (see `indexing`).
  #rereadIgnoreRules(opts: { realmEvents?: boolean }) {
    if (this.onIgnoreRulesChanged) {
      this.onIgnoreRulesChanged(opts);
      return;
    }
    this.publishFullIndex(undefined, opts).completed.catch((e: any) => {
      this.#log.warn(
        `Rereading the ignore rules of ${this.realmURL.href} failed: ${e?.message}`,
      );
    });
  }

  publishFullIndex(
    priority = systemInitiatedPriority,
    opts?: {
      clearLastModified?: boolean;
      awaitedByPublish?: boolean;
      // See `fromScratchAnnounces`.
      realmEvents?: boolean;
      // A pass that starts after this call, never one already running.
      freshPass?: boolean;
    },
  ): {
    published: Promise<Job<FromScratchResult>>;
    completed: Promise<FromScratchResult>;
  } {
    let indexingDeferred = new Deferred<void>();
    let pendingPass: PendingPass = {
      jobType: 'from-scratch-index',
      registeredAt: Date.now(),
    };
    this.#fullIndexingDeferreds.set(indexingDeferred, pendingPass);
    let startedAt = performance.now();

    this.#log.info(`Realm ${this.realmURL.href} is starting indexing`);
    let published = (async () => {
      let job = await enqueueReindexRealmJob(
        this.#realm.url,
        await this.#realm.getRealmOwnerUsername(),
        this.#queue,
        this.#dbAdapter,
        priority,
        {
          clearLastModified: opts?.clearLastModified,
          awaitedByPublish: opts?.awaitedByPublish,
          realmEvents: opts?.realmEvents,
          freshPass: opts?.freshPass,
        },
      );
      pendingPass.jobId = job.id;
      return job;
    })();

    let completed = published
      .then(async (job) => {
        let result = await job.done;
        let { ignoreData, stats } = result;
        this.#stats = stats;
        this.#ignoreData = ignoreData;
        this.#ignoreDataVersion++;
        this.onPassLanded?.({ kind: 'from-scratch' });
        let followUpJobId = result.phaseTimings?.followUpJobId;
        if (followUpJobId !== undefined) {
          this.onFollowUp?.(followUpJobId);
        }
        let indexingDurationSeconds = (
          (performance.now() - startedAt) /
          1000
        ).toFixed(2);
        this.#log.info(
          `Realm ${this.realmURL.href} has completed indexing in ${indexingDurationSeconds}s: ${JSON.stringify(
            stats,
            null,
            2,
          )}`,
        );
        return result;
      })
      .finally(() => {
        indexingDeferred.fulfill();
        this.#fullIndexingDeferreds.delete(indexingDeferred);
      });

    return {
      published,
      completed,
    };
  }

  async fullIndex(
    priority = systemInitiatedPriority,
    opts?: { realmEvents?: boolean },
  ) {
    let { completed } = this.publishFullIndex(priority, opts);
    try {
      await completed;
    } catch (e: any) {
      this.#log.error(
        `Realm ${this.realmURL.href} failed indexing: error running from-scratch-index: ${e.message}`,
      );
      // Preserve the historical fullIndex() behavior for fire-and-forget
      // callers such as startup.
    }
  }

  // A change set whose every URL carries the same operation: `delete: true`
  // for a set of removals, otherwise a set of updates.
  async enqueueUpdate(
    urls: URL[],
    opts?: IncrementalIndexOptions & { delete?: true },
  ): Promise<{ settled: Promise<void> }> {
    return await this.enqueueChanges(
      urls.map((url) => ({
        url,
        operation: opts?.delete ? 'delete' : ('update' as const),
      })),
      opts,
    );
  }

  // Two-phase incremental update over a change set that may mix removals with
  // updates, so a batch that writes some files and removes others is indexed
  // and invalidated as one unit rather than as two jobs whose fan-outs are
  // computed against different snapshots of the realm.
  //
  // Returns once the job is durably enqueued (the queue insert into Postgres
  // has landed), with `settled` exposing the promise that resolves when the
  // worker finishes and the optional onInvalidation/onSettled hooks run.
  // Pre-enqueue failures (getRealmOwnerUsername, queue.publish) reject from
  // this method so the caller knows the work was never queued and the realm
  // is still consistent. Worker-time and post-worker failures reject from
  // `settled` and surface via error_doc inside the worker.
  async enqueueChanges(
    changes: IndexChange[],
    opts?: IncrementalIndexOptions,
  ): Promise<{ settled: Promise<void> }> {
    let indexingDeferred = new Deferred<void>();
    // A removal counts the same as a write: a module that is gone changes
    // what resolves just as surely as one whose bytes moved.
    let changedModules = changes.filter(({ url }) =>
      hasExecutableExtension(url.href),
    );
    let changesRealmConfig = changes.some(({ url }) =>
      this.#isRealmConfigDocument(url),
    );
    let pendingPass: IncrementalPass = {
      jobType: 'incremental-index',
      registeredAt: Date.now(),
      fileCount: changes.length,
      firstFile: changes[0]?.url.href,
      urls: changes.map(({ url }) => url.href),
      initiatedBy: opts?.initiatedBy ?? undefined,
      ...(opts?.derivedHandled && opts.derivedRowsRight
        ? { derivedRowsRight: opts.derivedRowsRight }
        : {}),
      seq: ++this.#incrementalPassSeq,
      ...(changedModules.length > 0 || changesRealmConfig
        ? { stagingHold: new Deferred<void>() }
        : {}),
      ...(changedModules.length > 0
        ? {
            changesModules: true,
            changedModuleHrefs: changedModules.map(({ url }) =>
              trimExecutableExtension(url.href),
            ),
          }
        : {}),
    };
    // Registered before the definition phase starts, so a write that comes to
    // stage while it runs waits for it.
    this.#incrementalIndexingDeferreds.set(indexingDeferred, pendingPass);
    if (changedModules.length > 0) {
      await this.#runDefinitionPhase(pendingPass, changedModules, {
        holdsUntilSettled: changesRealmConfig,
      });
    }
    await this.#ignoreRulesLoad;
    let snapshotVersion = this.#ignoreDataVersion;
    let job: Job<IncrementalDoneResult>;
    try {
      let args: IncrementalIndexEnqueueArgs = {
        changes: changes.map(({ url, operation }) => ({
          url: url.href,
          operation,
        })),
        realmURL: this.#realm.url,
        realmUsername: await this.#realm.getRealmOwnerUsername(),
        ignoreData: { ...this.#ignoreData },
        ...(opts?.deferPrerenderHtml ? { deferPrerenderHtml: true } : {}),
        ...(opts?.carriedPrerenderHtmlChanges?.length
          ? { carriedPrerenderHtmlChanges: opts.carriedPrerenderHtmlChanges }
          : {}),
        ...(opts?.readsOwnWrite ? { readsOwnWrite: true } : {}),
        ...(opts?.announcesOwnWrite ? { announcesOwnWrite: true } : {}),
        ...(opts?.runIndexing ? { runIndexing: opts.runIndexing } : {}),
      };
      let clientRequestId = opts?.clientRequestId ?? null;
      let jobArgs = makeIncrementalArgsWithCallerMetadata(
        args,
        clientRequestId,
        {
          clientAuthored: opts?.clientAuthored ?? null,
          announcesPass: opts?.announcesPass === true,
          realmEvents: opts?.realmEvents !== false,
          initiatedBy:
            opts?.requestActor !== undefined
              ? opts.requestActor
              : (opts?.initiatedBy ?? null),
        },
      );
      job = await this.#queue.publish<IncrementalDoneResult>({
        jobType: 'incremental-index',
        // A lane of the writer's own, so this pass neither waits behind
        // another writer's pass nor coalesces with one. A pass over changed
        // modules re-indexes their dependents, so it runs in the writer's
        // fan-out lane, where the writer's next save does not queue behind it.
        ...(changedModules.length > 0
          ? indexingFanOutLane(this.#realm.url, opts?.initiatedBy)
          : indexingWriterLane(this.#realm.url, opts?.initiatedBy)),
        timeout: INCREMENTAL_INDEX_JOB_TIMEOUT_SEC,
        priority: userInitiatedPriority,
        args: jobArgs,
        // Onto the row, so a gate in another replica can see whose pass this
        // is. The in-memory deferred below records the same thing for this
        // replica's own gates, and the two have to agree.
        ...(opts?.initiatedBy ? { initiatedBy: [opts.initiatedBy] } : {}),
        mapResult: mapIncrementalDoneResult(
          clientRequestId,
          jobArgs.coalescedCallers[0]?.waiterId,
        ),
      });
      pendingPass.jobId = job.id;
    } catch (e: any) {
      this.#releaseStagingHold(pendingPass);
      indexingDeferred.fulfill();
      this.#incrementalIndexingDeferreds.delete(indexingDeferred);
      throw e;
    }
    opts?.onEnqueued?.();
    // Past the durable-enqueue boundary. Build the settle promise that the
    // caller can either await (synchronous-indexing path) or fire-and-forget
    // (deferred-indexing path). Failures reject `settled` only — the
    // quiescence gate always fulfills (see #incrementalIndexingDeferreds).
    let settled = (async () => {
      try {
        let {
          invalidations,
          invalidatedTypes,
          ignoreData,
          stats,
          generation,
          deferredPrerenderHtml,
          sharedPass,
          phaseTimings,
        } = await job.done;
        // A pass whose validation rounds ran out committed rows that a later
        // write's patch may already have replaced with newer ones, so it is
        // told of even when its own write handed its cards to the refresher.
        let followUpJobId = phaseTimings?.followUpJobId;
        if (!opts?.derivedHandled || followUpJobId !== undefined) {
          this.onPassLanded?.({
            kind: 'incremental',
            urls: invalidations,
            ...(invalidatedTypes !== undefined
              ? { types: invalidatedTypes }
              : {}),
          });
        }
        if (followUpJobId !== undefined) {
          this.onFollowUp?.(followUpJobId);
        }
        this.#stats = stats;
        // Drop the result if a from-scratch index landed since we snapshotted.
        // Its ignoreData was computed from a stale snapshot and would clobber
        // the fresher full-index data.
        if (snapshotVersion === this.#ignoreDataVersion) {
          this.#ignoreData = ignoreData;
        }
        // A pass carries the ignore rules forward unchanged, so an edit to the
        // root ignore files takes a from-scratch pass: it rereads the rules,
        // tombstones what they now hide and indexes what they now reveal.
        if (changes.some(({ url }) => this.#isRealmIgnoreFile(url))) {
          this.#rereadIgnoreRules({ realmEvents: opts?.realmEvents });
        }
        if (opts?.onInvalidation) {
          await opts.onInvalidation(
            invalidations.map((href) => new URL(href.replace(/\.json$/, ''))),
            {
              generation,
              ...(invalidatedTypes !== undefined ? { invalidatedTypes } : {}),
              ...(sharedPass ? { sharedPass } : {}),
            },
          );
        }
        if (deferredPrerenderHtml && opts?.onDeferredPrerenderHtml) {
          await opts.onDeferredPrerenderHtml(deferredPrerenderHtml);
        }
        if (opts?.onSettled) {
          await opts.onSettled();
        }
      } catch (e) {
        if (opts?.onFailed) {
          try {
            await opts.onFailed(e);
          } catch (hookError: any) {
            this.#log.warn(
              `onFailed hook for ${this.realmURL.href} threw: ${hookError?.message}`,
            );
          }
        }
        throw e;
      } finally {
        this.#releaseStagingHold(pendingPass);
        indexingDeferred.fulfill();
        this.#incrementalIndexingDeferreds.delete(indexingDeferred);
      }
    })();
    return { settled };
  }

  async update(
    urls: URL[],
    opts?: Pick<
      IncrementalIndexOptions,
      | 'onInvalidation'
      | 'clientRequestId'
      | 'initiatedBy'
      | 'deferPrerenderHtml'
      | 'carriedPrerenderHtmlChanges'
      | 'onDeferredPrerenderHtml'
    > & { delete?: true },
  ): Promise<void> {
    let { settled } = await this.enqueueUpdate(urls, opts);
    await settled;
  }

  // The awaited form of `enqueueChanges`, for a caller that reads indexed
  // state once the job has landed.
  async updateChanges(
    changes: IndexChange[],
    opts?: Pick<
      IncrementalIndexOptions,
      | 'onEnqueued'
      | 'onInvalidation'
      | 'clientRequestId'
      | 'clientAuthored'
      | 'announcesPass'
      | 'realmEvents'
      | 'initiatedBy'
      | 'requestActor'
      | 'deferPrerenderHtml'
      | 'carriedPrerenderHtmlChanges'
      | 'onDeferredPrerenderHtml'
      | 'readsOwnWrite'
      | 'announcesOwnWrite'
      | 'runIndexing'
      | 'derivedHandled'
      | 'derivedRowsRight'
    >,
  ): Promise<void> {
    let { settled } = await this.enqueueChanges(changes, opts);
    await settled;
  }

  public isIgnored(url: URL): boolean {
    // TODO this may be called before search index is ready in which case we
    // should provide a default ignore list. But really we should decouple the
    // realm's consumption of this from the search index so that the realm can
    // figure out what files are ignored before indexing has happened.
    // A `node_modules` directory and everything beneath it. A directory walk
    // asks about the directory and skips it, but a read names a file inside.
    let local = url.href.startsWith(this.realmURL.href)
      ? url.href.slice(this.realmURL.href.length)
      : url.pathname;
    if (local.split('/').includes('node_modules')) {
      return true;
    }
    return isIgnored(this.realmURL, this.ignoreMap, url);
  }
}

// An index pass that has committed, as `onPassLanded` is told of it.
export type LandedPass =
  | { kind: 'from-scratch' }
  | {
      kind: 'incremental';
      // The file URLs of the rows the pass invalidated.
      urls: string[];
      // The types of those rows, before and after. Absent when the worker
      // did not say, which reads as any type.
      types?: string[];
    };

// The realm-root files the indexer reads its ignore rules from. A rule can't
// ignore them: a realm that hid them would read no rules on its next
// from-scratch pass, index everything, and then read them again on the pass
// after.
export const REALM_IGNORE_FILES = ['.gitignore', '.boxelignore'];

export function isIgnored(
  realmURL: URL,
  ignoreMap: Map<string, Ignore>,
  url: URL,
): boolean {
  if (url.href === realmURL.href) {
    return false; // you can't ignore the entire realm
  }
  let local = url.href.startsWith(realmURL.href)
    ? url.href.slice(realmURL.href.length)
    : url.pathname;
  if (
    REALM_IGNORE_FILES.some((name) => url.href === `${realmURL.href}${name}`)
  ) {
    return false;
  }
  if (
    [`${realmURL.href}.template-lintrc.js`].includes(url.href) ||
    // A git repository's metadata, at the realm's root or in a repository
    // nested anywhere below it.
    local.split('/').includes('.git') ||
    // A file the realm is part-way through writing, or one left behind by a
    // write that died. It is no part of the realm either way.
    isPartialWritePath(url.href)
  ) {
    return true;
  }
  if (ignoreMap.size === 0) {
    return false;
  }
  // Test URL against closest ignore. (Should the ignores cascade? so that the
  // child ignore extends the parent ignore?)
  let ignoreURLs = [...ignoreMap.keys()];
  let matchingIgnores = ignoreURLs.filter((u) => url.href.includes(u));
  let ignoreURL = matchingIgnores.sort((a, b) => b.length - a.length)[0] as
    | string
    | undefined;
  if (!ignoreURL) {
    return false;
  }
  let ignore = ignoreMap.get(ignoreURL)!;
  let realmPath = new RealmPaths(realmURL);
  let pathname = realmPath.local(url);
  return ignore.test(pathname).ignored;
}
