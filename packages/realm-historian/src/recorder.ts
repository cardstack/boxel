// One realm's recorder: it turns the realm's change events into revisions in
// the realm's repo, exactly once.
//
// Events arrive from the consumer in the realm's journal order and are
// handled strictly in that order, one at a time, by a worker that takes a
// permit from a semaphore every recorder of the task shares, so realms record
// concurrently while one realm never commits two revisions at once. `record`
// only queues the event, so a slow realm doesn't hold up the others'; a full
// queue makes the consumer wait.
//
// For each event, in order:
//
// 1. Capture. Each changed path is read from the realm directory as soon as
//    the event is handled, and its bytes are written to the repo as a blob.
//    An appended change is read only up to the event's `size`, the bytes that
//    write left. An appended change to a file above the size threshold is not
//    read: it becomes a size-only entry, from the size and fingerprint the
//    event carries. The read corrects for the NFS client's caches
//    (`readRealmPath`): a file another write renamed over while it was read
//    is read again, and a path its event added or modified that reads as
//    missing is read again once its directories are revalidated.
// 2. Check. The captured bytes' fingerprint is compared with the event's
//    `contentHash`. A mismatch means a newer write replaced the path before it
//    was captured. It is settled when the group closes, since a later event in
//    the same group replaces the path's capture anyway.
// 3. Group. `grouper.ts` decides whether the event joins the open group.
//    A group also closes on the clock: the task ticks every recorder with a
//    time by which every earlier event is in hand.
// 4. Commit, for each closed group in order:
//    * A mismatched path with a newer event in hand or in the journal is
//      superseded: the revision leaves it out and lists it in
//      `Boxel-Superseded`. The next revision to record the path names, in
//      `Boxel-Includes-Superseded`, every revision that superseded it since
//      the last write to it that wasn't superseded, newest first. A
//      mismatched path with no newer event holds the group, and every group
//      after it, until one appears or the maximum age has passed since the
//      write; then the revision lists it as superseded, and an
//      `Unattributed changes` revision by `boxel-system` records the bytes
//      found on disk.
//    * The HEAD check: when `refs/heads/main` is no longer the HEAD this
//      recorder committed or read, another writer has recorded some of the
//      realm's events. Their revisions' `Boxel-Journal-Seq` trailers say
//      which, the cursor moves past them, and the events after it are grouped
//      again. That is what keeps an event out of two revisions after a crash
//      between a commit and its cursor update, a lease handover, or two tasks
//      overlapping.
//    * The trees that changed are written from the in-memory tree of HEAD,
//      then the commit, then HEAD moves by compare-and-swap. In one Postgres
//      transaction the lease is checked and the cursor, HEAD and path state
//      move; the cursor update is conditional on the cursor the recorder
//      read, so it only ever moves forward from where this recorder left it.
//    * A group whose content equals HEAD records nothing and only moves the
//      cursor, unless a path in it was superseded: a write is never dropped
//      without a trace, so a group whose every path was superseded records an
//      empty revision by its author ending `(content not kept)`.
//
// A `scan` event says the realm's files changed with no event of their own,
// such as a deploy's copy or a new realm's first files. It is a group of its
// own, so by the time it is next to commit every earlier event is recorded.
// The recorder then sweeps the realm (`sweeper.ts`) and records the
// difference as one revision attributed by the scan, whose
// `Boxel-Journal-Seq` covers it: `Initial snapshot` when the realm has no
// HEAD, `Deploy <repo>@<commit>` for a deploy, and otherwise the subject its
// changes give. A scan that finds nothing different records nothing. The
// cursor moves past the scan either way.
//
// A sweep never claims a newer write's bytes. Its walk runs outside the
// queue, and its revision waits until the clock has passed the walk's end by
// the grouping's maximum age, by when a write that landed during the walk has
// its event in hand or in the journal. It then leaves out every path with an
// event after the scan, or, for any other sweep, after the cursor the walk
// started from: that event's revision records the path.
//
// Other sweeps leave the cursor where it is:
//
// * A realm with no HEAD whose first group isn't a scan gets an `Initial
//   snapshot` by `boxel-system` first.
// * Background work asks for a sweep (`BackgroundContext.sweep`), such as
//   the daily sweep or a backfill. Its revision is `Initial snapshot` by
//   `boxel-system` for a realm with no HEAD, and otherwise `Unattributed
//   external changes` by `boxel-system`, with a warning in the log. A
//   sweep whose walk a scan's revision, or another writer's, has made stale
//   is dropped. So is one with a scan event in the journal after its walk
//   began: the scan sweeps the realm again, and a deploy appends its scan
//   only once it has copied its files, so a walk before the scan may have
//   seen the deploy's files and would claim them as unattributed.
//
// A sweep records `last_swept_at`, the time its walk started, in the realm's
// state row. A walk that fails stalls nothing: a scan's sweep is moved past
// and an initial snapshot is skipped, and either one sets
// `sweep_requested_at`, which the daily sweep's schedule picks up.
//
// A change to a path history can't hold is left out with a warning, and the
// rest of its event is recorded: a path with a segment git reads as `.git`
// or one named like a size-only entry's marker, or a path with a line break,
// which would split the message lines it appears in. A symlink, or anything
// else that isn't a regular file, is read as absent, so capture never follows
// a link out of the realm.
//
// A failure confined to the realm's repo or files stalls the realm: its state
// row says `stalled`, with the reason, and the other realms carry on. The
// recorder stays for as long as the task runs, dropping the realm's events,
// so a stall cleared by hand takes effect when a task next starts or takes
// over the realm's shard, and reads the realm's events again from its
// cursor. A lost lease or a failed query ends the task through `onFatal`.
//
// Background work on the realm, such as a reconcile pass, runs in the same
// queue as the events (`runBackground`), so it never runs
// between a commit and its cursor update, and never while the realm has
// events in hand: a job asked for while the realm has events captured, being
// handled or queued is skipped at once, and one that reaches the front of
// the queue with events queued behind it is skipped then, so a job neither
// waits out a backlog nor holds up a realm that has woken. A job holds no
// I/O permit: the task limits background work with its own concurrency, so
// a long job doesn't take a permit recording needs. Its signal fires when the
// recorder stops, and when the realm's events fill the queue behind it,
// since a full queue holds up every realm the task records; either way the
// job counts as not having run. A job in the queue is skipped the same way
// while a sweep is under way: the sweep's objects are loose and no revision
// reaches them until it commits. An initial snapshot's walk writes its
// objects to a pack instead (`pack-writer.ts`), which goes into the repo just
// before HEAD moves to the snapshot. A job can
// run outside the queue instead (`BackgroundJob.outsideQueue`): it runs
// whether or not the realm has events in hand, and reaches the queue only
// through a sweep it asks for. A job that removes objects, such as
// maintenance (`BackgroundJob.removesObjects`), starts only when a job in
// the queue would, while the realm holds nothing uncommitted, and then runs
// outside the queue, so the realm records on through a repack.

import { performance } from 'node:perf_hooks';
import {
  CONTENT_HASH_WHOLE_LIMIT_BYTES,
  computeContentHash,
  logger,
  param,
  SYSTEM_AUTHOR,
  type ChangeEvent,
  type ChangeEventChange,
  type ChangeStatus,
  type DBAdapter,
  type PgPrimitive,
  type Querier,
} from '@cardstack/runtime-common';
import {
  beginObjectRemoval,
  BLOB_MODE,
  ObjectStore,
  type ObjectRemoval,
  TREE_MODE,
  type Identity,
} from './git-objects.ts';
import {
  EMPTY_TREE_ID,
  HeadTree,
  pathStateAt,
  type FileEntry,
  type PathState,
} from './head-tree.ts';
import { PackWriter } from './pack-writer.ts';
import {
  closedByClock,
  decide,
  DEFAULT_GROUPING_LIMITS,
  type CloseReason,
  type GroupingLimits,
  type OpenGroup,
} from './grouper.ts';
import {
  authorIdentity,
  buildMessage,
  committerIdentity,
  formatIncludesSuperseded,
  formatJournalSeq,
  initRepo,
  MAIN_REF,
  parseJournalSeq,
  readMain,
  readRevisions,
  repoPath,
  revisionMessage,
  unrecordableReason,
  updateMain,
  writeSizeOnlyEntry,
  type JournalSeqRange,
  type RevisionRecord,
  type RevisionSubject,
  type Trailers,
} from './repo-format.ts';
import {
  comparePositions,
  JOURNAL_START,
  type ReadPosition,
  type RealmRecorder,
} from './consumer.ts';
import { checkLease, LeaseLostError } from './lease.ts';
import { Semaphore } from './semaphore.ts';
import type { RecordedRealm } from './realms.ts';
import { reconcileRealm } from './reconciler.ts';
import { emitRealmHistory, msSince } from './telemetry.ts';
import {
  readRealmFile,
  STALE_READ_ATTEMPTS,
  SWEEP_RETRY_AFTER_MS,
  walkRealm,
  type RecordedPath,
  type SweptChange,
  type WalkResult,
} from './sweeper.ts';

const log = logger('realm-historian:recorder');

// How many recorders do I/O at once in one task, by default.
export const DEFAULT_IO_CONCURRENCY = 16;

// How many events a recorder queues before the consumer waits for it.
const DEFAULT_MAX_QUEUED_EVENTS = 1000;

// How many of a realm's latest revisions a recorder reads when it starts, to
// learn which paths a revision left out as superseded that no later revision
// has recorded yet. A crash between a superseded revision and the revision of
// the newer write is the case it covers, and those are close together.
const SUPERSEDED_LOOKBACK = 100;

// Where a test can stop a recorder: before it captures an event, before the
// HEAD check that starts a commit, before it moves HEAD to a new commit,
// before each Postgres transaction that moves the cursor, and before a
// sweep walks the realm directory, which runs outside the queue.
export type RecorderStep =
  | 'capture'
  | 'commit'
  | 'update-ref'
  | 'cursor'
  | 'walk';

// What the task asks of a recorder beyond `record`. The methods are optional
// so a test can stand in a recorder that only records.
export interface ManagedRecorder extends RealmRecorder {
  // The time by which every event of the realm with an earlier `occurred_at`
  // has been handed to the recorder (see `closedByClock`), in milliseconds
  // since the epoch, on the database's clock.
  tick?(at: number): void;
  // When the recorder last had work, while it has nothing uncommitted and
  // may be dropped; undefined while it may not.
  idleSince?(): number | undefined;
  // Finishes the step in progress, then stops. Events not yet committed are
  // left to the next recorder, which reads them again from the cursor.
  stop?(): Promise<void>;
  // Runs `job` in the recorder's queue, once nothing is captured. Resolves
  // with how it ended, or rejects with the error the job threw.
  runBackground?(job: BackgroundJob): Promise<BackgroundOutcome>;
}

// What a background job is given: the realm's repo, the HEAD the recorder
// holds, and a signal that fires when the recorder stops, so a job that runs
// a long child process can end it.
export interface BackgroundContext {
  gitDir: string;
  head: string | undefined;
  signal: AbortSignal;
  // For a job that removes objects (`BackgroundJob.removesObjects`), the
  // only way it may remove a loose object.
  removal?: ObjectRemoval;
  // Walks the realm directory, and leaves the differences it finds to be
  // recorded once the clock has passed the walk. Resolves once the walk has
  // ended, or at once when the realm has a sweep under way already. Only a
  // job that runs outside the queue can sweep.
  sweep(): Promise<void>;
  // Records `changes`, which the job found on disk with no event behind
  // them, as one `Unattributed changes` revision by `boxel-system`. With
  // `gap`, the revision carries `Boxel-Gap: true` and clears the realm's
  // `gap_pending` in the same transaction, or clears it on its own when
  // nothing differs from HEAD. `stale` when another writer moved HEAD
  // first: the job compared the disk with an earlier HEAD's path state, so
  // nothing is recorded and the flag stays. Only a job in the queue can
  // record, since it runs while the realm has nothing else in hand.
  recordUnattributed(
    changes: SweptChange[],
    options?: { gap?: boolean },
  ): Promise<UnattributedOutcome>;
}

export type UnattributedOutcome =
  | { outcome: 'recorded'; revision: string }
  | { outcome: 'unchanged' | 'stale' };

export interface BackgroundJob {
  // Names the job in logs.
  kind: string;
  // Whether a failure stalls the realm, as a failed commit does. Otherwise
  // only the job fails, and the realm records on. A lost lease or a failed
  // query (`LeaseLostError`, `RecorderFatalError`) ends the task either way.
  stallOnFailure?: boolean;
  // Whether the job runs outside the realm's queue: at once, whether or not
  // the realm has events in hand, and alongside them. Such a job only
  // reads, or asks for a sweep. Its signal fires only when the recorder
  // stops.
  outsideQueue?: boolean;
  // Whether the job may remove loose objects that HEAD doesn't reach, as
  // maintenance does. It starts only while the realm holds nothing
  // uncommitted, and is skipped otherwise, as a job in the queue is. It then
  // runs outside the queue, so the realm records on while it runs, and
  // removes objects only through its context's `removal`, which keeps every
  // object a revision written meanwhile uses. Its signal fires only when the
  // recorder stops.
  removesObjects?: boolean;
  run(context: BackgroundContext): Promise<void>;
}

// How a background job ended, when it didn't throw: it ran; it was skipped,
// because the realm had events or a sweep in hand, or cut short because its
// queue filled, and is for a later turn; or the recorder couldn't run it, or
// stopped it, because it had stalled or stopped.
export type BackgroundOutcome = 'ran' | 'skipped' | 'unavailable';

export interface RecorderOptions {
  db: DBAdapter;
  realm: Pick<RecordedRealm, 'id' | 'url' | 'directory' | 'shard'>;
  historyRoot: string;
  // The task's name in the lease rows, which the commit transaction checks.
  holder: string;
  io: Semaphore;
  // Called once when the task can't go on: the lease is lost or Postgres
  // failed.
  onFatal: (error: Error) => void;
  limits?: GroupingLimits;
  // Appended changes to files larger than this become size-only entries.
  sizeOnlyThresholdBytes?: number;
  // A file a sweep finds different that is larger than this becomes a
  // size-only entry rather than being read whole.
  sizeOnlyAboveBytes?: number;
  // Caps how many sweeps walk realm directories at once, shared by every
  // recorder of the task. One walk at a time when not given.
  walks?: Semaphore;
  maxQueuedEvents?: number;
  // Called as capture makes progress, for the task's health check.
  beat?: () => void;
  // Called whenever HEAD moves: with 1 for each revision this recorder
  // commits, and with the number of revisions another writer committed when
  // the HEAD check finds HEAD has moved.
  onCommits?: (count: number) => void;
  testHooks?: { before?(step: RecorderStep): Promise<void> };
}

// The task can't go on: a query failed, or a test hook stopped the recorder.
export class RecorderFatalError extends Error {
  constructor(message: string, options?: { cause: unknown }) {
    super(message, options);
    this.name = 'RecorderFatalError';
  }
}

// Why a background job's signal fired when its realm's queue filled: the
// realm's events need the queue back.
class BackgroundPreemptedError extends Error {
  constructor(realmURL: string) {
    super(`the events of ${realmURL} need the recorder back`);
    this.name = 'BackgroundPreemptedError';
  }
}

// The cursor in Postgres is not the one this recorder read.
class CursorMovedError extends Error {
  constructor(realmURL: string) {
    super(`the cursor of ${realmURL} moved under its recorder`);
    this.name = 'CursorMovedError';
  }
}

interface CapturedChange {
  path: string;
  // The status the event gave the path.
  status: ChangeStatus;
  // What the path held when it was captured: a blob or a size-only entry,
  // or null when it was absent.
  entry: FileEntry | null;
  // The `content-hash.ts` fingerprint and size of `entry`.
  fingerprint?: string;
  size?: number;
  // Whether that is what the event says its write left.
  matched: boolean;
  // Whether another write replaced the file during every attempt to read it
  // (`readRealmPath`), so `entry` says nothing about what the path holds.
  replaced?: boolean;
  // Wall-clock milliseconds.
  capturedAt: number;
}

interface CapturedEvent {
  event: ChangeEvent;
  position: ReadPosition;
  // One change per path: the event's last change to it.
  changes: Map<string, CapturedChange>;
}

interface Group {
  state: OpenGroup;
  events: CapturedEvent[];
  closedBy?: CloseReason;
}

// A path's last change in a group, and the event that made it.
interface Final {
  change: CapturedChange;
  captured: CapturedEvent;
}

// A revision that left a path out as superseded, and the `seq` of the first
// and last events it covers, which a revision with no `Boxel-Journal-Seq`
// lacks.
interface Supersession {
  revision: string;
  range: JournalSeqRange | undefined;
}

interface BackgroundWork {
  kind: 'background';
  job: BackgroundJob;
  resolve: (outcome: BackgroundOutcome) => void;
  reject: (error: unknown) => void;
}

type Work =
  | { kind: 'event'; event: ChangeEvent }
  | { kind: 'tick'; at: number }
  | BackgroundWork;

type CommitOutcome = 'committed' | 'waiting' | 'regrouped';

// A sweep's walk once it has ended: what differs from the path state, the
// position whose later events it leaves out, and when, on the database's
// clock, the walk started and ended.
interface Walk extends WalkResult {
  since: ReadPosition;
  startedAt: number;
  endedAt: number;
  // The pack an initial snapshot's walk wrote its objects to, which its
  // revision's trees and commit go to as well.
  pack?: PackWriter;
}

// A sweep under way: walking, or waiting to commit.
interface PendingSweep {
  // The scan event that asked for it, for a scan's sweep.
  scan?: ReadPosition;
  // Whether a background job asked for it, which hears of a failed walk.
  forJob: boolean;
  // `#sweepEpoch` when the walk started.
  epoch: number;
  // Set when the walk ends.
  walk?: Walk;
  error?: unknown;
  ended: Promise<void>;
}

export class Recorder implements ManagedRecorder {
  #options: RecorderOptions;
  #limits: GroupingLimits;
  #sizeOnlyThreshold: number;
  #maxQueued: number;
  #gitDir: string;
  #store: ObjectStore;

  #state: 'running' | 'stalled' | 'stopped' = 'running';
  #queue: Work[] = [];
  #spaceWaiters: (() => void)[] = [];
  #draining: Promise<void> | undefined;
  // When the recorder last handled an event: background work doesn't count,
  // so a recorder started only for a job is dropped once the job is done.
  #lastActiveAt = -Infinity;
  // Aborts the background job in progress.
  #backgroundAbort: AbortController | undefined;
  // Set while an event is handled, before its capture is in `#captured`.
  #handlingEvent = false;

  #loaded = false;
  // The last event recorded, as Postgres holds it.
  #cursor: ReadPosition = JOURNAL_START;
  // The last event handled: an event at or below it is a repeat.
  #handled: ReadPosition = JOURNAL_START;
  // The HEAD this recorder last committed or read, and its tree.
  #head: string | undefined;
  #tree = HeadTree.empty();
  // Events captured and not yet committed, in order: those of the closed
  // groups waiting to commit, then the open group's.
  #captured: CapturedEvent[] = [];
  #closed: Group[] = [];
  #open: Group | undefined;
  // The latest tick: the time by which every earlier event is in hand.
  #clock = -Infinity;
  // Paths revisions left out as superseded, with those revisions oldest
  // first, until the cursor moves past a later event for the path that
  // didn't supersede it. A revision that records the path then names every
  // one of them.
  #superseded = new Map<string, Supersession[]>();
  // The sweep the scan event next to commit asked for.
  #scanSweep: PendingSweep | undefined;
  // A sweep background work asked for, or an initial snapshot's.
  #sweep: PendingSweep | undefined;
  // Whether the initial snapshot of a realm with no HEAD has been tried,
  // which happens once per recorder.
  #snapshotTried = false;
  // Counts the HEAD moves that can make a sweep's walk stale: a scan's
  // revision, and revisions another writer committed.
  #sweepEpoch = 0;
  #walks: Semaphore;
  #sizeOnlyAbove: number | undefined;
  // Fires when the recorder stops or stalls, ending the walks and the jobs
  // that run outside the queue, which `#outside` holds while they run.
  #outsideAbort = new AbortController();
  #outside = new Set<Promise<void>>();

  constructor(options: RecorderOptions) {
    this.#options = options;
    this.#limits = options.limits ?? DEFAULT_GROUPING_LIMITS;
    this.#sizeOnlyThreshold =
      options.sizeOnlyThresholdBytes ?? CONTENT_HASH_WHOLE_LIMIT_BYTES;
    this.#maxQueued = options.maxQueuedEvents ?? DEFAULT_MAX_QUEUED_EVENTS;
    this.#gitDir = repoPath(options.historyRoot, options.realm.id);
    this.#store = new ObjectStore(this.#gitDir);
    this.#walks = options.walks ?? new Semaphore(1);
    this.#sizeOnlyAbove = options.sizeOnlyAboveBytes;
  }

  get state(): 'running' | 'stalled' | 'stopped' {
    return this.#state;
  }

  async record(event: ChangeEvent): Promise<void> {
    while (this.#state === 'running' && this.#queue.length >= this.#maxQueued) {
      // A background job in progress holds the queue until it ends, and a
      // full queue holds up the consumer and every other realm with it, so
      // the job is asked to give way.
      this.#backgroundAbort?.abort(
        new BackgroundPreemptedError(this.#options.realm.url),
      );
      await new Promise<void>((resolve) => this.#spaceWaiters.push(resolve));
    }
    if (this.#state !== 'running') {
      return;
    }
    this.#queue.push({ kind: 'event', event });
    this.#kick();
  }

  tick(at: number): void {
    if (this.#state !== 'running') {
      return;
    }
    if (
      this.#queue.length === 0 &&
      !this.#draining &&
      this.#captured.length === 0 &&
      !this.#sweepDueBy(at)
    ) {
      // Nothing is open, so there is nothing for the clock to close.
      this.#clock = Math.max(this.#clock, at);
      return;
    }
    let last = this.#queue[this.#queue.length - 1];
    if (last?.kind === 'tick') {
      last.at = Math.max(last.at, at);
    } else {
      this.#queue.push({ kind: 'tick', at });
    }
    this.#kick();
  }

  idleSince(): number | undefined {
    if (this.#state === 'stalled') {
      // A recorder in its place would start from the realm's next event,
      // skipping those this one has dropped, so it stays.
      return undefined;
    }
    let busy =
      this.#state === 'running' &&
      (this.#queue.length > 0 ||
        this.#draining !== undefined ||
        this.#captured.length > 0 ||
        this.#sweep !== undefined ||
        this.#outside.size > 0);
    return busy ? undefined : this.#lastActiveAt;
  }

  // Resolves once every queued step has run, and every sweep's walk has
  // ended and been handed to the queue.
  async settled(): Promise<void> {
    for (;;) {
      if (this.#draining) {
        await this.#draining;
        continue;
      }
      let walking = [this.#scanSweep, this.#sweep].filter(
        (pending): pending is PendingSweep =>
          pending !== undefined &&
          pending.walk === undefined &&
          pending.error === undefined,
      );
      if (walking.length === 0) {
        return;
      }
      await Promise.all(walking.map((pending) => pending.ended));
    }
  }

  async stop(): Promise<void> {
    if (this.#state === 'running') {
      this.#state = 'stopped';
    }
    this.#discard();
    this.#backgroundAbort?.abort();
    await this.settled();
    while (this.#outside.size > 0) {
      await Promise.all(this.#outside);
    }
  }

  runBackground(job: BackgroundJob): Promise<BackgroundOutcome> {
    if (this.#state !== 'running') {
      return Promise.resolve('unavailable');
    }
    if (job.outsideQueue) {
      return this.#runOutsideQueue(job);
    }
    // A job queued behind the realm's events would be skipped once they are
    // handled, so it is skipped now, rather than hold its place in the
    // task's background work while it waits for them.
    if (this.#hasWorkInHand()) {
      return Promise.resolve('skipped');
    }
    if (job.removesObjects) {
      // A queued job still running may have written objects it hasn't
      // committed yet, so the removal waits for it, as the queue would.
      if (this.#backgroundAbort !== undefined) {
        return Promise.resolve('skipped');
      }
      // Begun while the realm holds nothing uncommitted, so every object a
      // later revision uses is reachable from HEAD now or written from now
      // on, which the removal leaves alone.
      let removal: ObjectRemoval;
      try {
        removal = beginObjectRemoval(this.#gitDir);
      } catch (error) {
        return Promise.reject(error);
      }
      let outcome = this.#runOutsideQueue(job, removal);
      outcome.then(
        () => removal.end(),
        () => removal.end(),
      );
      return outcome;
    }
    return new Promise((resolve, reject) => {
      this.#queue.push({ kind: 'background', job, resolve, reject });
      this.#kick();
    });
  }

  #kick(): void {
    if (this.#draining || this.#queue.length === 0) {
      return;
    }
    this.#draining = this.#drain().finally(() => {
      this.#draining = undefined;
      if (this.#state === 'running') {
        this.#kick();
      }
    });
  }

  async #drain(): Promise<void> {
    while (this.#queue.length > 0 && this.#state === 'running') {
      if (this.#queue[0].kind === 'background') {
        await this.#runBackgroundWork();
        continue;
      }
      let release = await this.#options.io.acquire();
      try {
        // Loaded before the work leaves the queue, so a load that fails and
        // recovers leaves the work for the next turn.
        await this.#ensureLoaded();
        if (this.#state !== 'running') {
          continue;
        }
        let work = this.#queue.shift();
        this.#wakeSpaceWaiters();
        if (!work) {
          continue;
        }
        if (work.kind === 'event') {
          this.#lastActiveAt = Date.now();
          this.#handlingEvent = true;
          try {
            await this.#handleEvent(work.event);
          } finally {
            this.#handlingEvent = false;
          }
        } else if (work.kind === 'tick') {
          await this.#handleTick(work.at);
        }
      } catch (error) {
        await this.#recover(error);
      } finally {
        release();
      }
    }
  }

  #wakeSpaceWaiters(): void {
    for (let wake of this.#spaceWaiters.splice(0)) {
      wake();
    }
  }

  // Runs the background job at the front of the queue. The realm's state is
  // loaded first, under an I/O permit like any other step, so the job is
  // given the HEAD the recorder holds; the job itself holds no permit.
  async #runBackgroundWork(): Promise<void> {
    if (!this.#loaded) {
      let release = await this.#options.io.acquire();
      try {
        await this.#ensureLoaded();
      } catch (error) {
        await this.#recover(error);
      } finally {
        release();
      }
      if (this.#state !== 'running') {
        // The load stalled or stopped the recorder, which settled the job.
        return;
      }
    }
    let work = this.#queue.shift() as BackgroundWork;
    this.#wakeSpaceWaiters();
    if (this.#hasWorkInHand()) {
      work.resolve('skipped');
      return;
    }
    let abort = new AbortController();
    this.#backgroundAbort = abort;
    try {
      await work.job.run({
        gitDir: this.#gitDir,
        head: this.#head,
        signal: abort.signal,
        sweep: () =>
          Promise.reject(
            new Error(
              'a job in the queue cannot sweep: it would wait on itself',
            ),
          ),
        recordUnattributed: (changes, options) =>
          this.#recordForJob(changes, options),
      });
      work.resolve(abortedOutcome(abort.signal) ?? 'ran');
    } catch (error) {
      // A failure that ends the task, or that stalls the realm, takes effect
      // before the job's caller hears of it. A job that ends however it
      // likes once its signal fires has only been cut short.
      let fatal =
        error instanceof LeaseLostError || error instanceof RecorderFatalError;
      let aborted = fatal ? undefined : abortedOutcome(abort.signal);
      if (aborted) {
        work.resolve(aborted);
        return;
      }
      if (fatal || work.job.stallOnFailure) {
        await this.#failed(error);
      }
      work.reject(error);
    } finally {
      this.#backgroundAbort = undefined;
    }
  }

  // Runs a job outside the queue. The recorder waits for it when it stops,
  // and for the stall its failure can make.
  #runOutsideQueue(
    job: BackgroundJob,
    removal?: ObjectRemoval,
  ): Promise<BackgroundOutcome> {
    let outcome = this.#outsideJob(job, removal);
    this.#track(outcome);
    return outcome;
  }

  async #outsideJob(
    job: BackgroundJob,
    removal?: ObjectRemoval,
  ): Promise<BackgroundOutcome> {
    let signal = this.#outsideAbort.signal;
    try {
      await job.run({
        gitDir: this.#gitDir,
        head: this.#head,
        signal,
        removal,
        sweep: () => this.#sweepForJob(),
        recordUnattributed: () =>
          Promise.reject(
            new Error(
              'a job outside the queue cannot record: the realm may have events in hand',
            ),
          ),
      });
      return signal.aborted ? 'unavailable' : 'ran';
    } catch (error) {
      let fatal =
        error instanceof LeaseLostError || error instanceof RecorderFatalError;
      if (!fatal && signal.aborted) {
        return 'unavailable';
      }
      if (fatal || job.stallOnFailure) {
        await this.#failed(error);
      }
      throw error;
    }
  }

  // Holds `work` in `#outside` until it settles, so `stop()` waits for it.
  #track(work: Promise<unknown>): void {
    let settled: Promise<void> = work.then(
      () => undefined,
      () => undefined,
    );
    this.#outside.add(settled);
    settled.then(() => this.#outside.delete(settled));
  }

  // Whether the realm has events captured and not yet committed, being
  // handled, or queued, or a sweep walking or waiting to commit.
  #hasWorkInHand(): boolean {
    return (
      this.#handlingEvent ||
      this.#captured.length > 0 ||
      this.#queue.some((work) => work.kind === 'event') ||
      this.#sweep !== undefined
    );
  }

  // Drops everything not yet committed. A later recorder reads it again from
  // the cursor. Background jobs still queued end as `unavailable`.
  #discard(): void {
    for (let work of this.#queue) {
      if (work.kind === 'background') {
        work.resolve('unavailable');
      }
    }
    this.#queue = [];
    this.#captured = [];
    this.#closed = [];
    this.#open = undefined;
    this.#abandon(this.#scanSweep);
    this.#abandon(this.#sweep);
    this.#scanSweep = undefined;
    this.#sweep = undefined;
    this.#outsideAbort.abort();
    this.#wakeSpaceWaiters();
  }

  async #recover(error: unknown): Promise<void> {
    if (error instanceof CursorMovedError && this.#state === 'running') {
      log.warn(`${error.message}; reloading it and grouping again`);
      try {
        this.#loaded = false;
        await this.#ensureLoaded();
        this.#regroup();
        await this.#commitReady();
        return;
      } catch (again) {
        error = again;
      }
    }
    await this.#failed(error);
  }

  async #failed(error: unknown): Promise<void> {
    if (this.#state !== 'running') {
      return;
    }
    let { realm, db, onFatal } = this.#options;
    if (
      error instanceof LeaseLostError ||
      error instanceof RecorderFatalError
    ) {
      this.#state = 'stopped';
      this.#discard();
      onFatal(error);
      return;
    }
    let reason = error instanceof Error ? error.message : String(error);
    log.error(`recording ${realm.url} stalled: ${reason}`, error);
    emitRealmHistory({ kind: 'stalled', realm: realm.url, reason });
    this.#state = 'stalled';
    this.#discard();
    try {
      // Only the lease holder marks the realm, so a task that has lost the
      // lease can't stall a realm another task records.
      await db.withTransaction(async (query) => {
        await this.#checkLease(query);
        await query([
          `UPDATE realm_history_state SET status = 'stalled', stalled_reason =`,
          param(reason.slice(0, 2000)),
          'WHERE realm_id =',
          param(realm.id),
        ]);
      });
    } catch (stallError) {
      this.#state = 'stopped';
      onFatal(
        stallError instanceof LeaseLostError
          ? stallError
          : new RecorderFatalError(
              `could not mark ${realm.url} stalled: ${String(stallError)}`,
              { cause: stallError },
            ),
      );
    }
  }

  // Locks the lease row of the realm's shard for the rest of the
  // transaction, and throws `LeaseLostError` unless this task holds it.
  async #checkLease(query: Querier): Promise<void> {
    let { realm, holder } = this.#options;
    await checkLease(query, realm.shard, holder);
  }

  async #query(
    sql: string,
    bind: PgPrimitive[],
  ): Promise<Record<string, PgPrimitive>[]> {
    try {
      return await this.#options.db.execute(sql, { bind });
    } catch (error) {
      throw new RecorderFatalError(
        `a query recording ${this.#options.realm.url} failed: ${String(error)}`,
        { cause: error },
      );
    }
  }

  async #hook(step: RecorderStep): Promise<void> {
    let before = this.#options.testHooks?.before;
    if (!before) {
      return;
    }
    try {
      await before(step);
    } catch (error) {
      throw new RecorderFatalError(`stopped before ${step}: ${String(error)}`, {
        cause: error,
      });
    }
  }

  // Reads the realm's cursor and HEAD from Postgres, the tree of that HEAD
  // and the superseded paths of its recent revisions from the repo, then runs
  // the HEAD check, which catches up with revisions committed after the
  // cursor last moved.
  async #ensureLoaded(): Promise<void> {
    if (this.#loaded) {
      return;
    }
    let { realm } = this.#options;
    let rows = await this.#query(
      `SELECT cursor_xid::text AS cursor_xid, cursor_seq::text AS cursor_seq,
              head, status
       FROM realm_history_state WHERE realm_id = $1`,
      [realm.id],
    );
    if (rows.length === 0) {
      log.info(`${realm.url} no longer records history`);
      this.#state = 'stopped';
      this.#discard();
      return;
    }
    let [row] = rows;
    if (row.status === 'stalled') {
      log.warn(`${realm.url} is stalled, so it isn't recorded`);
      this.#state = 'stalled';
      this.#discard();
      return;
    }
    await initRepo(this.#gitDir);
    this.#cursor = {
      xid: row.cursor_xid as string,
      seq: Number(row.cursor_seq),
    };
    this.#advanceHandled(this.#cursor);
    this.#head = (row.head as string | null) ?? undefined;
    this.#tree = this.#head
      ? await HeadTree.load(this.#gitDir, this.#head)
      : HeadTree.empty();
    this.#superseded = new Map();
    if (this.#head) {
      await this.#learnSuperseded(
        await readRevisions(this.#gitDir, [
          '-n',
          String(SUPERSEDED_LOOKBACK),
          this.#head,
        ]),
      );
    }
    this.#loaded = true;
    await this.#syncWithRepo();
  }

  // Walks revisions, newest first as `readRevisions` lists them, from the
  // oldest: a revision that changes a path has recorded it, and one that
  // lists it as superseded joins the path's superseding revisions. Then asks
  // the journal which of those a group that changed nothing at the path has
  // settled with no revision to show for it: a revision is settled by an
  // event for the path after its own last event, and before the next
  // superseding revision's first event, or up to the cursor after the
  // newest. That forgets the revision and every older one for the path.
  async #learnSuperseded(revisions: RevisionRecord[]): Promise<void> {
    for (let revision of [...revisions].reverse()) {
      for (let path of revision.changedPaths) {
        this.#superseded.delete(path);
      }
      let range = parseJournalSeq(revision.trailers.journalSeq?.[0] ?? '');
      for (let path of revision.trailers.superseded ?? []) {
        this.#supersede(path, { revision: revision.id, range });
      }
    }
    // A revision with no range, or whose next one has none, can't be
    // bounded, and is kept.
    let wanted = [...this.#superseded].flatMap(([path, supersessions]) =>
      supersessions.flatMap(({ range }, ordinal) => {
        let next = supersessions[ordinal + 1];
        return range && (!next || next.range)
          ? [
              {
                path,
                ordinal,
                since_seq: range.last,
                until_seq: next?.range?.first ?? null,
              },
            ]
          : [];
      }),
    );
    if (wanted.length === 0) {
      return;
    }
    // A revision whose last event the journal's retention has deleted is
    // older than the retention period, and the cursor has passed it, so it
    // counts as settled: the revision of the newer write it waited for comes
    // seconds after it, not days.
    let rows = await this.#query(
      `SELECT DISTINCT wanted.path, wanted.ordinal
       FROM jsonb_to_recordset($2::jsonb)
         AS wanted(path text, ordinal int, since_seq bigint, until_seq bigint)
       LEFT JOIN realm_change_events since
         ON since.realm_id = $1 AND since.seq = wanted.since_seq
       LEFT JOIN realm_change_events bound
         ON bound.realm_id = $1 AND bound.seq = wanted.until_seq
       WHERE since.seq IS NULL OR EXISTS (
         SELECT 1 FROM realm_change_event_paths paths
         JOIN realm_change_events events ON events.seq = paths.seq
         WHERE paths.realm_id = $1 AND paths.path = wanted.path
           AND (events.xid, events.seq) > (since.xid, since.seq)
           AND (events.xid, events.seq) <= ($3::xid8, $4::bigint)
           AND (wanted.until_seq IS NULL
                OR (events.xid, events.seq) < (bound.xid, bound.seq)))`,
      [
        this.#options.realm.id,
        JSON.stringify(wanted),
        this.#cursor.xid,
        this.#cursor.seq,
      ],
    );
    let settledThrough = new Map<string, number>();
    for (let row of rows) {
      let path = row.path as string;
      settledThrough.set(
        path,
        Math.max(settledThrough.get(path) ?? -1, Number(row.ordinal)),
      );
    }
    for (let [path, ordinal] of settledThrough) {
      let remaining = this.#superseded.get(path)!.slice(ordinal + 1);
      if (remaining.length > 0) {
        this.#superseded.set(path, remaining);
      } else {
        this.#superseded.delete(path);
      }
    }
  }

  #advanceHandled(position: ReadPosition): void {
    if (comparePositions(position, this.#handled) > 0) {
      this.#handled = position;
    }
  }

  async #handleEvent(event: ChangeEvent): Promise<void> {
    let position = positionOf(event);
    if (comparePositions(position, this.#handled) <= 0) {
      return;
    }
    this.#handled = position;
    await this.#hook('capture');
    let captured = await this.#capture(event);
    this.#captured.push(captured);
    this.#group(captured);
    await this.#commitReady();
  }

  async #handleTick(at: number): Promise<void> {
    this.#clock = Math.max(this.#clock, at);
    this.#closeByClock();
    await this.#commitReady();
  }

  async #capture(event: ChangeEvent): Promise<CapturedEvent> {
    // A write can name one path twice, such as a batch that writes a path and
    // then deletes it. Its last change is what the write left.
    let last = new Map<string, ChangeEventChange>();
    for (let change of event.changes) {
      assertRealmPath(change.path);
      let unrecordable = unrecordableReason(change.path);
      if (unrecordable) {
        log.warn(
          `event ${event.seq} of ${this.#options.realm.url} changes ${JSON.stringify(change.path)}, which history can't hold: ${unrecordable}; leaving it out`,
        );
        continue;
      }
      last.set(change.path, change);
    }
    let changes = new Map<string, CapturedChange>();
    for (let change of last.values()) {
      changes.set(change.path, await this.#captureChange(change));
      this.#options.beat?.();
    }
    return { event, position: positionOf(event), changes };
  }

  async #captureChange(change: ChangeEventChange): Promise<CapturedChange> {
    let { path, status, contentHash, size, appended } = change;
    let capturedAt = Date.now();
    let appendedBytes = appended && status !== 'D' ? size : undefined;
    if (
      appendedBytes !== undefined &&
      appendedBytes > this.#sizeOnlyThreshold &&
      contentHash
    ) {
      let id = await writeSizeOnlyEntry(this.#store, {
        size: appendedBytes,
        fingerprint: contentHash,
      });
      return {
        path,
        status,
        entry: { mode: TREE_MODE, id },
        fingerprint: contentHash,
        size: appendedBytes,
        matched: true,
        capturedAt,
      };
    }
    // A path its event added or modified should be there: one that reads as
    // missing is read again once its directories are revalidated.
    let read = await readRealmFile(this.#options.realm.directory, path, {
      limit: appendedBytes,
      revalidateMissing: status !== 'D',
    });
    if (read.status === 'replaced') {
      // Another write renamed a newer file over the path during every
      // attempt, so this write is superseded. The newer write is captured
      // from its own event, or read again if no event comes
      // (`#recordUnattributed`).
      log.warn(
        `${path} of ${this.#options.realm.url} was replaced during each of ${STALE_READ_ATTEMPTS} reads; recording its write as superseded`,
      );
      return {
        path,
        status,
        entry: null,
        matched: false,
        replaced: true,
        capturedAt,
      };
    }
    if (read.status === 'missing') {
      return { path, status, entry: null, matched: status === 'D', capturedAt };
    }
    let bytes = read.value;
    let fingerprint = computeContentHash(bytes);
    let { id } = await this.#store.writeBlob(bytes);
    return {
      path,
      status,
      entry: { mode: BLOB_MODE, id },
      fingerprint,
      size: bytes.byteLength,
      matched:
        status !== 'D' &&
        (contentHash === undefined || contentHash === fingerprint),
      capturedAt,
    };
  }

  #group(captured: CapturedEvent): void {
    let decision = decide(this.#open?.state, captured.event, this.#limits);
    if (decision.closeBefore) {
      this.#closeOpen(decision.closeBefore);
    }
    let group = this.#open ?? { state: decision.group, events: [] };
    group.state = decision.group;
    group.events.push(captured);
    this.#open = group;
    if (decision.closeAfter) {
      this.#closeOpen(decision.closeAfter);
    }
  }

  #closeOpen(reason: CloseReason): void {
    if (this.#open) {
      this.#open.closedBy = reason;
      this.#closed.push(this.#open);
      this.#open = undefined;
    }
  }

  #closeByClock(): void {
    if (this.#open) {
      let reason = closedByClock(this.#open.state, this.#clock, this.#limits);
      if (reason) {
        this.#closeOpen(reason);
      }
    }
  }

  // Groups the captured events after the cursor again, from scratch: after
  // the HEAD check has moved the cursor past events another writer recorded.
  // The captures stay as they were.
  #regroup(): void {
    this.#captured = this.#captured.filter(
      (captured) => comparePositions(captured.position, this.#cursor) > 0,
    );
    if (
      this.#scanSweep?.scan &&
      comparePositions(this.#scanSweep.scan, this.#cursor) <= 0
    ) {
      // Another writer recorded the scan.
      this.#abandon(this.#scanSweep);
      this.#scanSweep = undefined;
    }
    this.#open = undefined;
    this.#closed = [];
    for (let captured of this.#captured) {
      this.#group(captured);
    }
    this.#closeByClock();
  }

  async #commitReady(): Promise<void> {
    await this.#commitSweep();
    while (this.#closed.length > 0 && this.#state === 'running') {
      if ((await this.#commitGroup(this.#closed[0])) === 'waiting') {
        return;
      }
    }
  }

  async #commitGroup(group: Group): Promise<CommitOutcome> {
    let finals = finalChanges(group);
    let events = group.events.map((captured) => captured.event);
    let first = events[0];
    let lastPosition = group.events[group.events.length - 1].position;

    if (first.intent?.kind === 'scan') {
      return await this.#commitScan(group);
    }
    if (!this.#head && !this.#snapshotTried && !first.intent) {
      // The realm's first revision is a snapshot of all of it, which leaves
      // out the paths this group and later ones change. A sweep background
      // work already started serves. A realm deletion takes none.
      this.#sweep ??= this.#startWalk({ forJob: false });
      return 'waiting';
    }

    // Settle every path whose capture didn't match its write.
    let superseded = new Set<string>();
    let unattributed: Final[] = [];
    let mismatched = [...finals.values()].filter(
      (final) => !final.change.matched,
    );
    if (mismatched.length > 0) {
      let newer = await this.#withNewerEvents(mismatched);
      let waiting = mismatched.filter((final) => !newer.has(final.change.path));
      if (waiting.length > 0) {
        let until = Math.max(
          ...waiting.map(
            (final) => timeOf(final.captured.event) + this.#limits.maxAgeMs,
          ),
        );
        if (this.#clock < until) {
          return 'waiting';
        }
        unattributed = waiting;
      }
      for (let final of mismatched) {
        superseded.add(final.change.path);
      }
    }

    if ((await this.#recordGapIfPending()) === 'stale') {
      this.#regroup();
      return 'regrouped';
    }
    await this.#hook('commit');
    if (await this.#syncWithRepo()) {
      this.#regroup();
      return 'regrouped';
    }

    if (first.intent && first.intent.kind !== 'revert') {
      // A realm deletion asks for the repo's removal, which the task does
      // (`historian.ts`) before any recorder sees the event. A recorder
      // handed one anyway, as in a test, moves the cursor past it and
      // records nothing.
      log.warn(
        `event ${first.seq} for ${this.#options.realm.url} asks for a ${first.intent.kind}, which the recorder doesn't perform; moving past it`,
      );
      await this.#hook('cursor');
      await this.#persist({ cursor: lastPosition, head: this.#head });
      this.#settleSuperseded(finals.keys());
      this.#finish(group);
      return 'committed';
    }

    let changes = new Map<string, FileEntry | null>();
    let upserts: PathState[] = [];
    let deletes: string[] = [];
    for (let [path, { change }] of finals) {
      if (superseded.has(path)) {
        continue;
      }
      changes.set(path, change.entry);
      if (change.entry) {
        upserts.push({
          path,
          contentHash: change.fingerprint!,
          size: change.size!,
          objectId: change.entry.id,
        });
      } else {
        deletes.push(path);
      }
    }
    let started = performance.now();
    let tree = await this.#tree.apply(this.#store, changes);
    let net = netChanges(this.#tree, tree, changes.keys());

    if (net.length === 0 && superseded.size === 0) {
      await this.#hook('cursor');
      await this.#persist({
        cursor: lastPosition,
        head: this.#head,
        upserts,
        deletes,
      });
      this.#settleSuperseded(finals.keys());
      this.#finish(group);
      log.debug(
        `events ${rangeOf(events)} of ${this.#options.realm.url} change nothing at HEAD; recorded no revision`,
      );
      return 'committed';
    }

    let includes = this.#includesSuperseded(net.map(({ path }) => path));
    let supersededPaths = [...superseded].sort();
    let subject: RevisionSubject =
      first.intent?.kind === 'revert'
        ? {
            kind: 'revert',
            path: first.intent.path,
            revision: first.intent.revision,
          }
        : {
            kind: 'changes',
            changes: [
              ...net,
              ...supersededPaths.map((path) => ({
                path,
                status: finals.get(path)!.change.status,
              })),
            ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
          };
    let trailers = revisionTrailers(group, supersededPaths, includes);
    let message = buildMessage(
      revisionMessage({
        subject,
        writeCount: events.length,
        contentNotKept: net.length === 0,
      }),
      trailers,
    );
    let commit = await this.#writeRevision(
      tree,
      authorIdentity(first.author, new Date(group.state.latestAt)),
      message,
    );
    if (!(await this.#moveHead(commit))) {
      this.#regroup();
      return 'regrouped';
    }
    await this.#hook('cursor');
    try {
      await this.#persist({
        cursor: lastPosition,
        head: commit,
        upserts,
        deletes,
      });
    } finally {
      // HEAD names the commit whether or not the cursor moved with it.
      this.#head = commit;
      this.#tree = tree;
      this.#options.onCommits?.(1);
    }
    this.#reportRevision(
      commit,
      subject.kind,
      trailers,
      tree,
      net,
      started,
      group,
    );
    this.#settleSuperseded(
      [...finals.keys()].filter((path) => !superseded.has(path)),
    );
    for (let path of supersededPaths) {
      this.#supersede(path, {
        revision: commit,
        range: { first: first.seq, last: lastPosition.seq },
      });
    }
    this.#finish(group);
    log.info(
      `recorded ${commit} for ${this.#options.realm.url}: events ${rangeOf(events)}, ${events.length} write(s) by ${first.author} on ${first.channel}, ${net.length} path(s) changed${supersededPaths.length > 0 ? `, ${supersededPaths.length} superseded` : ''}, closed by ${group.closedBy ?? 'unknown'}`,
    );
    if (unattributed.length > 0) {
      // The cursor has moved past the group already, so a crash or a lost
      // lease before this revision commits loses it: neither the journal
      // nor the repo says it was due. The paths stay superseded by the
      // revision above, and the bytes on disk go unrecorded.
      await this.#recordUnattributed(unattributed);
    }
    return 'committed';
  }

  // The cursor has moved past events for `paths`, so whatever superseded an
  // earlier write to them has been recorded, or changed nothing.
  #settleSuperseded(paths: Iterable<string>): void {
    for (let path of paths) {
      this.#superseded.delete(path);
    }
  }

  // `supersession` left `path` out, after any earlier revision that did and
  // that nothing has settled since.
  #supersede(path: string, supersession: Supersession): void {
    let supersessions = this.#superseded.get(path);
    if (supersessions) {
      supersessions.push(supersession);
    } else {
      this.#superseded.set(path, [supersession]);
    }
  }

  // Every revision that superseded `path` since the last write to it that
  // wasn't superseded, newest first.
  #supersedingRevisions(path: string): string[] {
    return (this.#superseded.get(path) ?? [])
      .map(({ revision }) => revision)
      .reverse();
  }

  // The `Boxel-Includes-Superseded` values of a revision that records
  // `paths`: for each path in turn, its superseding revisions newest first.
  #includesSuperseded(paths: string[]): string[] {
    return paths.flatMap((path) =>
      this.#supersedingRevisions(path).map((revision) =>
        formatIncludesSuperseded({ revision, path }),
      ),
    );
  }

  // A sweep background work asks for. A sweep already under way serves.
  async #sweepForJob(): Promise<void> {
    this.#outsideAbort.signal.throwIfAborted();
    if (this.#sweep) {
      return;
    }
    let pending = this.#startWalk({ forJob: true });
    this.#sweep = pending;
    await pending.ended;
    if (pending.error !== undefined) {
      if (this.#sweep === pending) {
        this.#sweep = undefined;
      }
      throw pending.error;
    }
  }

  // Starts a walk outside the queue: for the scan at `scan`, or for a sweep
  // that leaves out the paths changed after the cursor.
  #startWalk({
    scan,
    forJob,
  }: {
    scan?: ReadPosition;
    forJob: boolean;
  }): PendingSweep {
    let pending: PendingSweep = {
      scan,
      forJob,
      epoch: this.#sweepEpoch,
      ended: Promise.resolve(),
    };
    pending.ended = this.#walk(scan)
      .then(
        (walk) => {
          pending.walk = walk;
        },
        (error) => {
          pending.error = error;
        },
      )
      .then(() => this.#wakeForSweep());
    this.#track(pending.ended);
    return pending;
  }

  async #walk(scan: ReadPosition | undefined): Promise<Walk> {
    let { realm } = this.#options;
    let signal = this.#outsideAbort.signal;
    let release = await this.#walks.acquire(signal);
    // The pack an initial snapshot's walk writes to, removed if the walk
    // fails.
    let pack: PackWriter | undefined;
    try {
      let [state] = await this.#query(
        `SELECT cursor_xid::text AS cursor_xid, cursor_seq::text AS cursor_seq,
                (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now
         FROM realm_history_state WHERE realm_id = $1`,
        [realm.id],
      );
      if (!state) {
        throw new Error(`${realm.url} no longer records history`);
      }
      let recorded = new Map<string, RecordedPath>();
      for (let row of await this.#query(
        `SELECT path, content_hash, size::text AS size, object_id
         FROM realm_history_path_state WHERE realm_id = $1`,
        [realm.id],
      )) {
        recorded.set(row.path as string, {
          contentHash: row.content_hash as string,
          size: Number(row.size),
          objectId: row.object_id as string,
        });
      }
      await initRepo(this.#gitDir);
      await this.#hook('walk');
      let started = performance.now();
      // A realm with no HEAD has every file to write, so its snapshot is
      // written as one pack rather than a loose object per file. The repo
      // decides, not `#head`: a sweep runs outside the queue, before the
      // recorder has loaded the realm's HEAD.
      pack = (await readMain(this.#gitDir))
        ? undefined
        : await PackWriter.create(this.#gitDir);
      let result = await walkRealm({
        directory: realm.directory,
        store: pack ?? this.#store,
        recorded,
        sizeOnlyAboveBytes: this.#sizeOnlyAbove,
        sizeOnlyThresholdBytes: this.#sizeOnlyThreshold,
        signal,
      });
      await pack?.pause();
      let [{ now }] = await this.#query(
        `SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now`,
        [],
      );
      let since = scan ?? {
        xid: state.cursor_xid as string,
        seq: Number(state.cursor_seq),
      };
      let differ = result.changes.size;
      // The paths later events change already, which the commit leaves out
      // too.
      for (let path of await this.#pathsChangedSince(since)) {
        result.changes.delete(path);
      }
      emitRealmHistory({
        kind: 'sweep',
        realm: realm.url,
        durationMs: msSince(started),
        files: result.files,
        bytesRead: result.bytesRead,
        differ,
      });
      log.info(
        `walked ${realm.url} in ${Math.round(performance.now() - started)}ms: ${result.files} file(s), ${result.bytesRead} byte(s) read, ${differ} path(s) differ from the path state, ${differ - result.changes.size} of them changed by later events`,
      );
      return {
        ...result,
        since,
        startedAt: Number(state.now),
        endedAt: Number(now),
        ...(pack ? { pack } : {}),
      };
    } catch (error) {
      await pack?.discard();
      throw error;
    } finally {
      release();
    }
  }

  // A walk has ended: the queue looks again at what waits on it.
  #wakeForSweep(): void {
    if (this.#state !== 'running') {
      return;
    }
    let last = this.#queue[this.#queue.length - 1];
    if (last?.kind !== 'tick') {
      this.#queue.push({ kind: 'tick', at: this.#clock });
    }
    this.#kick();
  }

  // Whether the sweep background work asked for can commit at `at`.
  #sweepDueBy(at: number): boolean {
    let walk = this.#sweep?.walk;
    return (
      walk !== undefined &&
      (walk.changes.size === 0 || at >= walk.endedAt + this.#limits.maxAgeMs)
    );
  }

  // Whether a sweep's walk has ended and, if it found anything to record,
  // the clock has passed it by the maximum age. A later event can only take
  // more paths out of a walk, so one that found nothing is ready at once.
  #sweepReady(pending: PendingSweep): boolean {
    if (pending.error !== undefined) {
      return true;
    }
    return (
      pending.walk !== undefined &&
      (pending.walk.changes.size === 0 ||
        this.#clock >= pending.walk.endedAt + this.#limits.maxAgeMs)
    );
  }

  // Records the sweep background work asked for, or an initial snapshot's,
  // once it is ready.
  async #commitSweep(): Promise<void> {
    let pending = this.#sweep;
    if (!pending || !this.#sweepReady(pending)) {
      return;
    }
    let { realm } = this.#options;
    if (pending.error !== undefined) {
      if (pending.forJob) {
        // The job that asked for it hears of the failure, and is tried again.
        return;
      }
      this.#sweep = undefined;
      this.#snapshotTried = true;
      this.#walkFailed(pending.error, 'skipping the initial snapshot');
      await this.#persist({
        cursor: this.#cursor,
        head: this.#head,
        requestSweep: true,
      });
      return;
    }
    if (pending.walk!.changes.size === 0) {
      // Nothing to record, and nothing for the HEAD check to change. A
      // background sweep records when it ran; an initial snapshot leaves the
      // realm's first revision to go first, and the daily sweep to follow.
      this.#abandon(pending);
      this.#sweep = undefined;
      this.#snapshotTried = true;
      if (pending.forJob) {
        await this.#persist({
          cursor: this.#cursor,
          head: this.#head,
          lastSweptAt: pending.walk!.startedAt,
        });
      }
      log.info(`swept ${realm.url}: nothing differs from HEAD`);
      return;
    }
    await this.#hook('commit');
    if (await this.#syncWithRepo()) {
      this.#regroup();
    }
    let stale =
      pending.epoch !== this.#sweepEpoch
        ? 'HEAD has moved by a revision its walk may not have seen'
        : (await this.#scanSince(pending.walk!.since))
          ? 'a scan event after its walk began sweeps the realm itself'
          : undefined;
    if (stale) {
      log.info(`dropped a sweep of ${realm.url}: ${stale}`);
    } else if (
      (await this.#recordSweep(pending.walk!, { cursor: this.#cursor })) ===
      'regrouped'
    ) {
      // Another writer moved HEAD, which makes the walk stale.
      log.info(`dropped a sweep of ${realm.url}: another writer moved HEAD`);
    }
    this.#abandon(pending);
    if (this.#sweep === pending) {
      this.#sweep = undefined;
    }
    this.#snapshotTried = true;
  }

  // Commits the scan group: sweeps the realm once every earlier event is
  // recorded, and records what differs as the scan's revision.
  async #commitScan(group: Group): Promise<CommitOutcome> {
    let { realm } = this.#options;
    // An intent event is a group of its own.
    let [scan] = group.events;
    let pending = this.#scanSweep;
    if (!pending?.scan || comparePositions(pending.scan, scan.position) !== 0) {
      this.#abandon(pending);
      this.#scanSweep = this.#startWalk({
        scan: scan.position,
        forJob: false,
      });
      return 'waiting';
    }
    if (!this.#sweepReady(pending)) {
      return 'waiting';
    }
    if (pending.error !== undefined) {
      this.#scanSweep = undefined;
      this.#walkFailed(
        pending.error,
        `moving past the scan event ${scan.event.seq}`,
      );
      await this.#hook('cursor');
      await this.#persist({
        cursor: scan.position,
        head: this.#head,
        requestSweep: true,
      });
      this.#finish(group);
      return 'committed';
    }
    await this.#hook('commit');
    if (await this.#syncWithRepo()) {
      this.#dropPackedWalk(pending);
      this.#regroup();
      return 'regrouped';
    }
    if (
      (await this.#recordSweep(pending.walk!, {
        scan: group,
        cursor: scan.position,
      })) === 'regrouped'
    ) {
      this.#dropPackedWalk(pending);
      return 'regrouped';
    }
    if (this.#scanSweep === pending) {
      this.#scanSweep = undefined;
    }
    this.#finish(group);
    log.debug(`recorded the scan event ${scan.event.seq} of ${realm.url}`);
    return 'committed';
  }

  // Removes the unfinished pack of a sweep that won't be recorded, once its
  // walk ends, since a walk still under way writes to it.
  #abandon(pending: PendingSweep | undefined): void {
    if (pending) {
      this.#track(pending.ended.then(() => pending.walk?.pack?.discard()));
    }
  }

  // Writing or finishing a snapshot's pack failed. HEAD hasn't moved, so the
  // walk is dropped and a sweep asked for, as after a walk that failed, and
  // the cursor moves to `cursor`, as `#recordSweep` would have moved it.
  async #packFailed(
    pack: PackWriter,
    error: unknown,
    cursor: ReadPosition,
  ): Promise<'committed'> {
    await pack.discard();
    this.#walkFailed(error, 'dropping the initial snapshot');
    await this.#hook('cursor');
    // The sweep waits as long as a sweep job that failed would: the job that
    // asked for this one has already returned, and a cause that persists
    // would otherwise have the realm walked and its pack written again at
    // every poll.
    await this.#persist({
      cursor,
      head: this.#head,
      requestSweep: true,
      requestSweepAfterMs: SWEEP_RETRY_AFTER_MS,
    });
    return 'committed';
  }

  // HEAD moved before a scan's walk was recorded. Its pack may already be
  // finished, and a finished pack takes no more objects, so the scan walks
  // the realm again rather than record the walk on top of the new HEAD.
  #dropPackedWalk(pending: PendingSweep): void {
    if (pending.walk?.pack && this.#scanSweep === pending) {
      this.#abandon(pending);
      this.#scanSweep = undefined;
    }
  }

  // A walk failed. A failure that ends the task does; otherwise the caller
  // asks for a sweep in the realm's state row, as it moves on, which the
  // daily sweep's schedule picks up.
  #walkFailed(error: unknown, consequence: string): void {
    if (
      error instanceof LeaseLostError ||
      error instanceof RecorderFatalError
    ) {
      throw error;
    }
    log.warn(
      `sweeping ${this.#options.realm.url} failed; ${consequence}, and asking for a sweep: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // Records what a sweep's walk found, leaving out every path with an event
  // after the walk's `since`, as one revision: the scan's, when `scan` is
  // its group, and otherwise by `boxel-system`. Moves the cursor to `cursor`
  // and records `last_swept_at`, whether or not anything differed.
  // `regrouped` when another writer moved HEAD first.
  //
  // With a gap pending, what differs holds what the realm wrote while
  // recording was off, so the revision carries `Boxel-Gap: true`. The flag
  // stays set: the walk may have begun before recording was turned off and
  // turned on again, and missed a change made meanwhile, so the gap pass
  // still runs, and records what is left or clears the flag.
  async #recordSweep(
    walk: Walk,
    { scan, cursor }: { scan?: Group; cursor: ReadPosition },
  ): Promise<'committed' | 'regrouped'> {
    let { realm } = this.#options;
    let newer = await this.#pathsChangedSince(walk.since);
    let changes = new Map<string, FileEntry | null>();
    let upserts: PathState[] = [];
    let deletes: string[] = [];
    let leftOut = 0;
    for (let swept of walk.changes.values()) {
      if (newer.has(swept.path)) {
        leftOut++;
        continue;
      }
      changes.set(swept.path, swept.entry);
      if (swept.entry) {
        upserts.push({
          path: swept.path,
          contentHash: swept.fingerprint!,
          size: swept.size!,
          objectId: swept.entry.id,
        });
      } else {
        deletes.push(swept.path);
      }
    }
    let started = performance.now();
    let store = walk.pack ?? this.#store;
    let tree: HeadTree;
    try {
      tree = await this.#tree.apply(store, changes);
    } catch (error) {
      if (!walk.pack) {
        throw error;
      }
      return await this.#packFailed(walk.pack, error, cursor);
    }
    let net = netChanges(this.#tree, tree, changes.keys()).sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
    );
    let kept = leftOut > 0 ? `, ${leftOut} left to later events` : '';
    let lastSweptAt = walk.startedAt;
    if (net.length === 0) {
      await walk.pack?.discard();
      await this.#hook('cursor');
      await this.#persist({
        cursor,
        head: this.#head,
        upserts,
        deletes,
        lastSweptAt,
      });
      log.info(
        `swept ${realm.url}: nothing differs from HEAD${kept}; recorded no revision`,
      );
      return 'committed';
    }

    let gap = await this.#gapPending();
    let includes = this.#includesSuperseded(net.map(({ path }) => path));
    let event = scan?.events[0].event;
    let intent = event?.intent?.kind === 'scan' ? event.intent : undefined;
    let subject: RevisionSubject = !this.#head
      ? { kind: 'initial-snapshot' }
      : !event
        ? { kind: 'unattributed-external' }
        : intent?.source && intent.commit
          ? {
              kind: 'deploy',
              source: intent.source,
              commit: intent.commit.slice(0, 7),
            }
          : { kind: 'changes', changes: net };
    let trailers: Trailers = {
      ...(scan
        ? revisionTrailers(scan, [], includes)
        : {
            channel: ['system'],
            writeCount: ['0'],
            ...(includes.length > 0 ? { includesSuperseded: includes } : {}),
          }),
      ...(gap ? { gap: ['true'] } : {}),
    };
    let author = scan
      ? authorIdentity(event!.author, new Date(scan.state.latestAt))
      : authorIdentity(SYSTEM_AUTHOR, new Date(walk.endedAt));
    let commit: string;
    try {
      commit = await this.#writeRevision(
        tree,
        author,
        buildMessage(revisionMessage({ subject }), trailers),
        store,
      );
      if (walk.pack) {
        // Git sees none of the pack's objects until it is in place, so it
        // goes in before HEAD can reach them.
        let name = await walk.pack.finish();
        log.info(`wrote the snapshot of ${realm.url} as ${name}`);
      }
    } catch (error) {
      if (!walk.pack) {
        throw error;
      }
      return await this.#packFailed(walk.pack, error, cursor);
    }
    if (!(await this.#moveHead(commit))) {
      this.#regroup();
      return 'regrouped';
    }
    await this.#hook('cursor');
    try {
      await this.#persist({
        cursor,
        head: commit,
        upserts,
        deletes,
        lastSweptAt,
      });
    } finally {
      this.#head = commit;
      this.#tree = tree;
      this.#options.onCommits?.(1);
    }
    this.#reportRevision(
      commit,
      subject.kind,
      trailers,
      tree,
      net,
      started,
      scan,
    );
    if (scan) {
      this.#sweepEpoch++;
    }
    this.#settleSuperseded(net.map(({ path }) => path));
    let summary = `recorded ${commit} for ${realm.url}: ${revisionMessage({ subject })}, ${net.length} path(s) changed${kept}${gap ? ', a gap revision' : ''}`;
    if (subject.kind === 'unattributed-external' && !gap) {
      // Alerts match this line's start.
      log.warn(
        `unattributed external changes in ${realm.url}: ${net.length} path(s) changed on disk with no event; ${summary}`,
      );
    } else {
      log.info(summary);
    }
    return 'committed';
  }

  // Whether the journal holds a scan event for the realm after `since`.
  async #scanSince(since: ReadPosition): Promise<boolean> {
    let rows = await this.#query(
      `SELECT 1 FROM realm_change_events
       WHERE realm_id = $1 AND intent->>'kind' = 'scan'
         AND (xid, seq) > ($2::xid8, $3::bigint)
       LIMIT 1`,
      [this.#options.realm.id, since.xid, since.seq],
    );
    return rows.length > 0;
  }

  // Every path with an event after `since`: in hand, or in the journal,
  // which holds the events in hand too.
  async #pathsChangedSince(since: ReadPosition): Promise<Set<string>> {
    let rows = await this.#query(
      `SELECT DISTINCT paths.path
       FROM realm_change_events events
       JOIN realm_change_event_paths paths
         ON paths.realm_id = events.realm_id AND paths.seq = events.seq
       WHERE events.realm_id = $1
         AND (events.xid, events.seq) > ($2::xid8, $3::bigint)`,
      [this.#options.realm.id, since.xid, since.seq],
    );
    return new Set(rows.map((row) => row.path as string));
  }

  // The paths among `finals` that an event after the one that made the
  // change has changed since: an event in hand, or one in the journal, which
  // holds events the consumer hasn't reached, such as those above the
  // visibility horizon.
  async #withNewerEvents(finals: Final[]): Promise<Set<string>> {
    let newer = new Set<string>();
    let unknown: Final[] = [];
    for (let final of finals) {
      let { path } = final.change;
      let inHand = this.#captured.some(
        (captured) =>
          comparePositions(captured.position, final.captured.position) > 0 &&
          captured.changes.has(path),
      );
      if (inHand) {
        newer.add(path);
      } else {
        unknown.push(final);
      }
    }
    if (unknown.length > 0) {
      let rows = await this.#query(
        `SELECT DISTINCT wanted.path
         FROM jsonb_to_recordset($2::jsonb)
           AS wanted(path text, xid text, seq bigint)
         JOIN realm_change_event_paths paths
           ON paths.realm_id = $1 AND paths.path = wanted.path
         JOIN realm_change_events events ON events.seq = paths.seq
         WHERE (events.xid, events.seq) > (wanted.xid::xid8, wanted.seq)`,
        [
          this.#options.realm.id,
          JSON.stringify(
            unknown.map(({ change, captured }) => ({
              path: change.path,
              xid: captured.position.xid,
              seq: captured.position.seq,
            })),
          ),
        ],
      );
      for (let row of rows) {
        newer.add(row.path as string);
      }
    }
    return newer;
  }

  // Records the bytes found on disk for paths whose write was replaced by
  // something no event explains, as `Unattributed changes` by
  // `boxel-system`, naming every revision that left each one out since the
  // last write to it that wasn't superseded: the one just committed, then
  // any earlier ones. The names are read before the HEAD check, which can
  // change what the recorder remembers.
  async #recordUnattributed(finals: Final[]): Promise<void> {
    let { realm } = this.#options;
    let named = new Map(
      finals.map(({ change }) => [
        change.path,
        this.#supersedingRevisions(change.path),
      ]),
    );
    if (await this.#syncWithRepo()) {
      this.#regroup();
    }
    let changes = new Map<string, FileEntry | null>();
    let upserts: PathState[] = [];
    let deletes: string[] = [];
    for (let final of finals) {
      let change = final.change.replaced
        ? await this.#readReplaced(final.change)
        : final.change;
      if (!change) {
        // Still replaced on every read: left as recorded, for the path's
        // next event or the next sweep.
        continue;
      }
      changes.set(change.path, change.entry);
      if (change.entry) {
        upserts.push({
          path: change.path,
          contentHash: change.fingerprint!,
          size: change.size!,
          objectId: change.entry.id,
        });
      } else {
        deletes.push(change.path);
      }
    }
    let started = performance.now();
    let tree = await this.#tree.apply(this.#store, changes);
    let net = netChanges(this.#tree, tree, changes.keys());
    if (net.length === 0) {
      log.info(
        `the disk content of ${finals.length} path(s) in ${realm.url} that no event explains equals HEAD; recorded no unattributed revision`,
      );
      return;
    }
    let trailers: Trailers = {
      channel: ['system'],
      writeCount: ['0'],
      includesSuperseded: net.flatMap(({ path }) =>
        (named.get(path) ?? []).map((revision) =>
          formatIncludesSuperseded({ revision, path }),
        ),
      ),
    };
    let message = buildMessage(
      revisionMessage({ subject: { kind: 'unattributed' }, writeCount: 0 }),
      trailers,
    );
    let at = Math.max(...finals.map(({ change }) => change.capturedAt));
    let commit = await this.#writeRevision(
      tree,
      authorIdentity(SYSTEM_AUTHOR, new Date(at)),
      message,
    );
    if (!(await this.#moveHead(commit))) {
      log.warn(
        `HEAD of ${realm.url} moved before its unattributed revision committed; the disk content of ${net.length} path(s) goes unrecorded`,
      );
      this.#regroup();
      return;
    }
    await this.#hook('cursor');
    try {
      await this.#persist({
        cursor: this.#cursor,
        head: commit,
        upserts,
        deletes,
      });
    } finally {
      this.#head = commit;
      this.#tree = tree;
      this.#options.onCommits?.(1);
    }
    this.#reportRevision(commit, 'unattributed', trailers, tree, net, started);
    this.#settleSuperseded(net.map(({ path }) => path));
    log.info(
      `recorded ${commit} for ${realm.url}: unattributed changes to ${net.length} path(s), superseding writes in ${[...new Set([...named.values()].flat())].join(', ')}`,
    );
  }

  // What the disk holds at a path whose capture another write replaced
  // during every read, read again now; undefined when it is replaced again.
  async #readReplaced(
    change: CapturedChange,
  ): Promise<CapturedChange | undefined> {
    let read = await readRealmFile(this.#options.realm.directory, change.path, {
      revalidateMissing: change.status !== 'D',
    });
    if (read.status === 'replaced') {
      log.warn(
        `${change.path} of ${this.#options.realm.url} was replaced during each of ${STALE_READ_ATTEMPTS} reads again; leaving it as recorded`,
      );
      return undefined;
    }
    if (read.status === 'missing') {
      return { ...change, entry: null, replaced: false };
    }
    let bytes = read.value;
    let { id } = await this.#store.writeBlob(bytes);
    return {
      ...change,
      entry: { mode: BLOB_MODE, id },
      fingerprint: computeContentHash(bytes),
      size: bytes.byteLength,
      replaced: false,
    };
  }

  // When the realm's recording has been turned back on and its gap not yet
  // recorded, records the gap first (`reconciler.ts`), so the group about
  // to commit isn't built on the HEAD from before recording was turned off.
  // Its paths have events after the cursor, so the gap leaves them to it. A
  // sweep under way records what differs itself, so the gap waits for it.
  // A gap pass that fails for any reason but the task's end leaves the flag
  // set, for the reconcile pass to try again, and the group commits anyway.
  async #recordGapIfPending(): Promise<
    UnattributedOutcome['outcome'] | undefined
  > {
    let { db, realm } = this.#options;
    if (this.#sweep) {
      return undefined;
    }
    if (!(await this.#gapPending())) {
      return undefined;
    }
    try {
      let { outcome } = await reconcileRealm({
        db,
        realm,
        gap: true,
        context: {
          gitDir: this.#gitDir,
          signal: this.#outsideAbort.signal,
          recordUnattributed: (changes, options) =>
            this.#recordForJob(changes, options),
        },
        sizeOnlyAboveBytes: this.#sizeOnlyAbove,
        sizeOnlyThresholdBytes: this.#sizeOnlyThreshold,
      });
      return outcome.outcome;
    } catch (error) {
      if (
        error instanceof LeaseLostError ||
        error instanceof RecorderFatalError
      ) {
        throw error;
      }
      log.warn(
        `recording the gap of ${realm.url} before its next revision failed, so the reconcile pass records it: ${String(error)}`,
      );
      return undefined;
    }
  }

  // Whether the realm has a gap in its history to record (`gap_pending`).
  async #gapPending(): Promise<boolean> {
    let [state] = await this.#query(
      `SELECT gap_pending FROM realm_history_state WHERE realm_id = $1`,
      [this.#options.realm.id],
    );
    return Boolean(state?.gap_pending);
  }

  // Records what a job in the queue found on disk with no event behind it
  // (`BackgroundContext.recordUnattributed`).
  async #recordForJob(
    swept: SweptChange[],
    { gap = false }: { gap?: boolean } = {},
  ): Promise<UnattributedOutcome> {
    let { realm } = this.#options;
    await this.#hook('commit');
    if (await this.#syncWithRepo()) {
      return { outcome: 'stale' };
    }
    let changes = new Map<string, FileEntry | null>();
    let upserts: PathState[] = [];
    let deletes: string[] = [];
    for (let change of swept) {
      changes.set(change.path, change.entry);
      if (change.entry) {
        upserts.push({
          path: change.path,
          contentHash: change.fingerprint!,
          size: change.size!,
          objectId: change.entry.id,
        });
      } else {
        deletes.push(change.path);
      }
    }
    let started = performance.now();
    let tree = await this.#tree.apply(this.#store, changes);
    let net = netChanges(this.#tree, tree, changes.keys()).sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
    );
    if (net.length === 0) {
      if (gap || upserts.length > 0 || deletes.length > 0) {
        await this.#hook('cursor');
        await this.#persist({
          cursor: this.#cursor,
          head: this.#head,
          upserts,
          deletes,
          clearGap: gap,
        });
      }
      return { outcome: 'unchanged' };
    }
    let includes = this.#includesSuperseded(net.map(({ path }) => path));
    let trailers: Trailers = {
      channel: ['system'],
      writeCount: ['0'],
      ...(includes.length > 0 ? { includesSuperseded: includes } : {}),
      ...(gap ? { gap: ['true'] } : {}),
    };
    let message = buildMessage(
      revisionMessage({ subject: { kind: 'unattributed' }, writeCount: 0 }),
      trailers,
    );
    let commit = await this.#writeRevision(
      tree,
      authorIdentity(SYSTEM_AUTHOR, new Date()),
      message,
    );
    if (!(await this.#moveHead(commit))) {
      return { outcome: 'stale' };
    }
    await this.#hook('cursor');
    try {
      await this.#persist({
        cursor: this.#cursor,
        head: commit,
        upserts,
        deletes,
        clearGap: gap,
      });
    } finally {
      this.#head = commit;
      this.#tree = tree;
      this.#options.onCommits?.(1);
    }
    this.#reportRevision(commit, 'unattributed', trailers, tree, net, started);
    this.#settleSuperseded(net.map(({ path }) => path));
    let summary = `recorded ${commit} for ${realm.url}: unattributed changes to ${net.length} path(s)`;
    if (gap) {
      log.info(`${summary}, a gap revision`);
    } else {
      // A lost journal row. Alerts match this line's start.
      log.warn(
        `unattributed changes in ${realm.url}: ${net.length} path(s) changed with no event; ${summary}`,
      );
    }
    return { outcome: 'recorded', revision: commit };
  }

  // The revision's `revision` record (`telemetry.ts`).
  #reportRevision(
    revision: string,
    subject: string,
    trailers: Trailers,
    tree: HeadTree,
    net: { path: string }[],
    started: number,
    group?: Group,
  ): void {
    let range = parseJournalSeq(trailers.journalSeq?.[0] ?? '');
    // A loop, not `Math.max(...)`, which throws past ~100k arguments, and
    // HEAD has already moved.
    let captureMsMax: number | undefined;
    for (let { event, changes } of group?.events ?? []) {
      for (let { capturedAt } of changes.values()) {
        let ms = capturedAt - timeOf(event);
        captureMsMax =
          captureMsMax === undefined ? ms : Math.max(captureMsMax, ms);
      }
    }
    emitRealmHistory({
      kind: 'revision',
      realm: this.#options.realm.url,
      revision,
      subject: trailers.gap ? 'gap' : subject,
      ...(range ? { seqFirst: range.first, seqLast: range.last } : {}),
      operationIds: trailers.operationIds ?? [],
      events: Number(trailers.writeCount?.[0] ?? 0),
      paths: net.length,
      sizeOnly: net.filter(({ path }) => tree.entry(path)?.mode === TREE_MODE)
        .length,
      superseded: trailers.superseded?.length ?? 0,
      includesSuperseded: trailers.includesSuperseded?.length ?? 0,
      partial: trailers.partial?.[0] === 'true',
      commitMs: msSince(started),
      ...(group
        ? {
            lagMs: Date.now() - group.state.earliestAt,
            closedBy: group.closedBy,
          }
        : {}),
      ...(captureMsMax !== undefined ? { captureMsMax } : {}),
    });
  }

  async #writeRevision(
    tree: HeadTree,
    author: Identity,
    message: string,
    store: ObjectStore = this.#store,
  ): Promise<string> {
    if (tree.root === EMPTY_TREE_ID) {
      await store.writeTree([]);
    }
    let { id } = await store.writeCommit({
      tree: tree.root,
      parents: this.#head ? [this.#head] : [],
      author,
      committer: committerIdentity(new Date()),
      message,
    });
    return id;
  }

  // Moves HEAD to `commit` from the HEAD this recorder knows. False when
  // another writer moved HEAD first: the HEAD check has then caught up with
  // it, and the events after the new cursor need grouping again.
  async #moveHead(commit: string): Promise<boolean> {
    await this.#hook('update-ref');
    try {
      await updateMain(this.#gitDir, commit, this.#head);
      return true;
    } catch (error) {
      if (await this.#syncWithRepo()) {
        return false;
      }
      throw error;
    }
  }

  // The HEAD check. When `refs/heads/main` is no longer the HEAD this
  // recorder committed or read, reads the revisions after it, moves the
  // cursor past the furthest event their `Boxel-Journal-Seq` trailers
  // cover, and brings the tree and path state up to the new HEAD. Returns
  // whether HEAD had moved.
  async #syncWithRepo(): Promise<boolean> {
    let { realm } = this.#options;
    let actual = await readMain(this.#gitDir);
    if (actual === this.#head) {
      return false;
    }
    if (!actual) {
      throw new Error(
        `the repo of ${realm.url} has no ${MAIN_REF}, though ${this.#head} was recorded`,
      );
    }
    let revisions = await readRevisions(
      this.#gitDir,
      this.#head ? [`${this.#head}..${actual}`] : [actual],
    );
    let lastSeqs = new Set<number>();
    for (let revision of revisions) {
      for (let value of revision.trailers.journalSeq ?? []) {
        let range = parseJournalSeq(value);
        if (range) {
          lastSeqs.add(range.last);
        }
      }
    }
    let cursor = this.#cursor;
    // The furthest event is found by the table's `xid` and `seq`, not the
    // text aliases the row carries them as, which would sort 1000 before 999.
    if (lastSeqs.size > 0) {
      let rows = await this.#query(
        `SELECT xid::text AS xid, seq::text AS seq FROM realm_change_events
         WHERE realm_id = $1 AND seq = ANY($2::bigint[])
         ORDER BY realm_change_events.xid DESC, realm_change_events.seq DESC LIMIT 1`,
        [realm.id, [...lastSeqs].map(String)],
      );
      if (rows.length === 0) {
        // Retention deleted them: the realm stopped recording after a crash
        // left its cursor behind these revisions, and its events expired.
        // The cursor moves past the furthest event they cover that is left,
        // if any. Turning its recording back on marked a gap, which records
        // whatever that leaves out.
        let maxSeq = Math.max(...lastSeqs);
        rows = await this.#query(
          `SELECT xid::text AS xid, seq::text AS seq FROM realm_change_events
           WHERE realm_id = $1 AND seq <= $2
           ORDER BY realm_change_events.xid DESC, realm_change_events.seq DESC LIMIT 1`,
          [realm.id, String(maxSeq)],
        );
        log.warn(
          `the journal no longer holds the events that revisions ${revisions.map((revision) => revision.id).join(', ')} of ${realm.url} cover; moving the cursor past ${rows.length > 0 ? `seq ${rows[0].seq}` : 'none of them'}`,
        );
      }
      if (rows.length > 0) {
        let furthest = {
          xid: rows[0].xid as string,
          seq: Number(rows[0].seq),
        };
        if (comparePositions(furthest, cursor) > 0) {
          cursor = furthest;
        }
      }
    }
    let tree = await HeadTree.load(this.#gitDir, actual);
    let { upserts, deletes } = await this.#pathStateBetween(this.#tree, tree);
    await this.#hook('cursor');
    await this.#persist({ cursor, head: actual, upserts, deletes });
    log.info(
      `HEAD of ${realm.url} moved from ${this.#head ?? 'no revision'} to ${actual} under its recorder; ${revisions.length} revision(s) read, cursor at seq ${cursor.seq}`,
    );
    this.#head = actual;
    this.#tree = tree;
    this.#sweepEpoch++;
    this.#options.onCommits?.(revisions.length);
    await this.#learnSuperseded(revisions);
    return true;
  }

  async #pathStateBetween(
    before: HeadTree,
    after: HeadTree,
  ): Promise<{ upserts: PathState[]; deletes: string[] }> {
    let upserts: PathState[] = [];
    let deletes: string[] = [];
    for (let [path, entry] of after.files) {
      let previous = before.entry(path);
      if (previous?.id === entry.id && previous.mode === entry.mode) {
        continue;
      }
      upserts.push(await pathStateAt(this.#gitDir, after, path, entry));
    }
    for (let path of before.files.keys()) {
      if (!after.entry(path)) {
        deletes.push(path);
      }
    }
    return { upserts, deletes };
  }

  // Moves the cursor, HEAD and path state in one transaction, after checking
  // that this task still holds the realm's shard. The cursor moves only from
  // the one this recorder holds, so a cursor someone else moved is caught
  // rather than overwritten.
  // `lastSweptAt` records a sweep whose walk started then, `requestSweep`
  // asks for a sweep, and `clearGap` says a gap has been recorded.
  async #persist({
    cursor,
    head,
    upserts = [],
    deletes = [],
    lastSweptAt,
    requestSweep = false,
    requestSweepAfterMs = 0,
    clearGap = false,
  }: {
    cursor: ReadPosition;
    head: string | undefined;
    upserts?: PathState[];
    deletes?: string[];
    lastSweptAt?: number;
    requestSweep?: boolean;
    // How long after now the sweep asked for comes due.
    requestSweepAfterMs?: number;
    clearGap?: boolean;
  }): Promise<void> {
    let { db, realm } = this.#options;
    let previous = this.#cursor;
    try {
      await db.withTransaction(async (query) => {
        await this.#checkLease(query);
        let updated = await query([
          'UPDATE realm_history_state SET cursor_xid =',
          param(cursor.xid),
          '::xid8, cursor_seq =',
          param(cursor.seq),
          ', head =',
          param(head ?? null),
          ', recorded_at = now()',
          ...(lastSweptAt !== undefined
            ? [
                ', last_swept_at = to_timestamp(',
                param(lastSweptAt / 1000),
                '::float8)',
              ]
            : []),
          ...(requestSweep
            ? [
                ', sweep_requested_at = now() +',
                param(requestSweepAfterMs),
                "::float8 * interval '1 millisecond'",
              ]
            : []),
          ...(clearGap ? [', gap_pending = false'] : []),
          'WHERE realm_id =',
          param(realm.id),
          'AND cursor_xid =',
          param(previous.xid),
          '::xid8 AND cursor_seq =',
          param(previous.seq),
          'RETURNING realm_id',
        ]);
        if (updated.length === 0) {
          throw new CursorMovedError(realm.url);
        }
        if (deletes.length > 0) {
          await query([
            'DELETE FROM realm_history_path_state WHERE realm_id =',
            param(realm.id),
            'AND path IN (SELECT jsonb_array_elements_text(',
            param(JSON.stringify(deletes)),
            '::jsonb))',
          ]);
        }
        if (upserts.length > 0) {
          await query([
            'INSERT INTO realm_history_path_state',
            '(realm_id, path, content_hash, size, object_id) SELECT',
            param(realm.id),
            '::uuid, state.path, state.content_hash, state.size, state.object_id',
            'FROM jsonb_to_recordset(',
            param(
              JSON.stringify(
                upserts.map((state) => ({
                  path: state.path,
                  content_hash: state.contentHash,
                  size: state.size,
                  object_id: state.objectId,
                })),
              ),
            ),
            '::jsonb) AS state(path text, content_hash text, size bigint, object_id text)',
            'ON CONFLICT (realm_id, path) DO UPDATE SET',
            'content_hash = EXCLUDED.content_hash, size = EXCLUDED.size,',
            'object_id = EXCLUDED.object_id',
          ]);
        }
      });
    } catch (error) {
      if (
        error instanceof LeaseLostError ||
        error instanceof CursorMovedError
      ) {
        throw error;
      }
      throw new RecorderFatalError(
        `recording the cursor of ${realm.url} failed: ${String(error)}`,
        { cause: error },
      );
    }
    this.#cursor = cursor;
    this.#advanceHandled(cursor);
  }

  // A group's revision has committed, or its events changed nothing.
  #finish(group: Group): void {
    if (this.#closed[0] === group) {
      this.#closed.shift();
    }
    let covered = new Set(group.events);
    this.#captured = this.#captured.filter(
      (captured) => !covered.has(captured),
    );
  }
}

// How a background job whose signal fired ended: cut short for the realm's
// events, so it is tried again soon, or by the recorder stopping. Either way
// it may not have done its work. Undefined when the signal didn't fire.
function abortedOutcome(signal: AbortSignal): BackgroundOutcome | undefined {
  if (!signal.aborted) {
    return undefined;
  }
  return signal.reason instanceof BackgroundPreemptedError
    ? 'skipped'
    : 'unavailable';
}

function positionOf(event: ChangeEvent): ReadPosition {
  return { xid: event.xid, seq: event.seq };
}

function timeOf(event: ChangeEvent): number {
  return Date.parse(event.occurredAt);
}

function rangeOf(events: ChangeEvent[]): string {
  return formatJournalSeq({
    first: events[0].seq,
    last: events[events.length - 1].seq,
  });
}

function finalChanges(group: Group): Map<string, Final> {
  let finals = new Map<string, Final>();
  for (let captured of group.events) {
    for (let change of captured.changes.values()) {
      finals.set(change.path, { change, captured });
    }
  }
  return finals;
}

// How each of `paths` differs between two trees: added, modified or
// deleted, leaving out the paths that are the same in both.
function netChanges(
  before: HeadTree,
  after: HeadTree,
  paths: Iterable<string>,
): { path: string; status: ChangeStatus }[] {
  let changes: { path: string; status: ChangeStatus }[] = [];
  for (let path of paths) {
    let previous = before.entry(path);
    let next = after.entry(path);
    if (!previous && next) {
      changes.push({ path, status: 'A' });
    } else if (previous && !next) {
      changes.push({ path, status: 'D' });
    } else if (
      previous &&
      next &&
      (previous.id !== next.id || previous.mode !== next.mode)
    ) {
      changes.push({ path, status: 'M' });
    }
  }
  return changes;
}

function revisionTrailers(
  group: Group,
  superseded: string[],
  includes: string[],
): Trailers {
  let events = group.events.map((captured) => captured.event);
  let [first] = events;
  let distinct = (values: (string | undefined)[]): string[] => [
    ...new Set(values.filter((value): value is string => Boolean(value))),
  ];
  let trailers: Trailers = { channel: [first.channel] };
  let operationIds = distinct(events.map((event) => event.operationId));
  if (operationIds.length > 0) {
    trailers.operationIds = operationIds;
  }
  let correlationIds = distinct(events.map((event) => event.correlationId));
  if (correlationIds.length > 0) {
    trailers.correlationIds = correlationIds;
  }
  if (first.agent) {
    trailers.agent = [first.agent];
  }
  if (first.room) {
    trailers.room = [first.room];
  }
  trailers.writeCount = [String(events.length)];
  if (events.length > 1) {
    trailers.firstWriteAt = [new Date(group.state.earliestAt).toISOString()];
  }
  if (first.pushId) {
    trailers.pushId = [first.pushId];
  }
  if (first.intent?.kind === 'revert') {
    trailers.revertOf = [first.intent.revision];
    trailers.revertForced = [String(first.intent.forced)];
  }
  if (events.some((event) => event.partial)) {
    trailers.partial = ['true'];
  }
  if (superseded.length > 0) {
    trailers.superseded = superseded;
  }
  if (includes.length > 0) {
    trailers.includesSuperseded = includes;
  }
  trailers.journalSeq = [rangeOf(events)];
  return trailers;
}

// A change event's path is relative to the realm, so it never climbs out of
// the realm directory: no empty, `.` or `..` segment, and no NUL.
function assertRealmPath(path: string): void {
  let segments = path.split('/');
  if (
    path === '' ||
    path.includes('\0') ||
    segments.some(
      (segment) => segment === '' || segment === '.' || segment === '..',
    )
  ) {
    throw new Error(
      `a change event names the invalid path ${JSON.stringify(path)}`,
    );
  }
}
