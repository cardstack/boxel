// The main loop. A task waits for a shard lease, listens for journal wakeups,
// loads the realms of the shards it holds, and consumes their events on each
// wakeup or every second, handing each to its realm's recorder. It beats the
// heartbeat on every turn, between events, after each query of a realm load,
// and whenever a recorder reports progress, so the health endpoint reports it
// alive while it waits, while it catches up and while it records one large
// event, and reports it stalled only when no step finishes.
//
// After a turn that has read every event below the horizon, the loop ticks
// every recorder, so a recorder can close a group whose deadline has passed.
// A realm's tick must be a time by which every event of the realm with an
// earlier `occurred_at` is in hand. It is the database's time from before
// that read, less a grace period, or the `occurred_at` of the realm's
// earliest event that has committed but is still unread, when that is
// earlier: a transaction still in progress elsewhere holds the horizon below
// such an event. An event whose transaction hasn't committed is in hand by
// then unless the transaction stayed open past the grace period.
//
// The recorders share one semaphore, which caps how many do I/O at once, and
// another, which caps how many sweeps walk realm directories at once. A
// recorder with nothing uncommitted and no sweep under way is dropped once it
// has been idle for a while.
//
// The holder of shard 0 also deletes the journal's expired events, once an
// hour (`journal-retention.ts`).
//
// The task writes a `start` record when it starts and, once a minute, a
// `sample` of its realms' journal backlog and the visibility horizon's age
// (`telemetry.ts`).
//
// Background work, such as reconcile passes and maintenance, is scheduled
// per realm by `background.ts` over the realms the task loaded, and runs in
// each realm's recorder at its own, lower concurrency. After every turn the
// loop starts whatever work has come due; a realm with work due and no
// recorder gets one.
//
// A realm's `delete-realm` event goes to the task rather than to a recorder.
// The task forgets the realm, stops its recorder and removes its history
// (`deletion.ts`). A group the recorder still had open is dropped with it,
// not committed: its revision would go with the repo a moment later, and its
// files may already have gone with the realm's directory. Each load of the
// realms also removes the history of a realm deleted while no task read its
// event, such as while the task was down.
//
// A realm's cursor only moves forward, except when `scripts/restore.ts`
// points a stalled realm at a repo restored from a backup and moves its cursor
// back. The script's `restore:` notification makes the task drop the realm's
// recorder and load the realms again; and whenever a load, or a recorder
// about to start, finds a realm's cursor behind the one the task last read
// for it, the consumer's position moves back to it, so the realm's events
// after it are read again before any event is handed to the realm. Background
// work doesn't start a recorder for such a realm until a load has done that.
//
// The loop exits rather than run degraded: a lost lease or a query that fails
// ends `run()` with the error, and the process exits non-zero. A lost
// listening connection doesn't: the adapter reopens it with backoff, and
// until then the loop still polls every `pollMs`, so events are read late
// rather than missed. A database that stays unreachable ends `run()` through
// the lease, whose renewals fail. A stop request finishes the event in
// progress, releases the lease and ends `run()` without error.

import { mkdir } from 'node:fs/promises';
import {
  logger,
  REALM_CHANGE_EVENTS_CHANNEL,
  type ChangeEvent,
  type DBAdapter,
} from '@cardstack/runtime-common';
import type { PgAdapter, NotificationSubscription } from '@cardstack/postgres';
import {
  LeaseLostError,
  LeaseManager,
  shardOf,
  type LeaseOptions,
} from './lease.ts';
import {
  Consumer,
  currentHorizon,
  positionOfCursors,
  comparePositions,
  type ReadPosition,
  type RealmRecorder,
} from './consumer.ts';
import { cursorsOf, loadRecordedRealms, type RecordedRealm } from './realms.ts';
import type { Heartbeat } from './health.ts';
import {
  DEFAULT_IO_CONCURRENCY,
  Recorder,
  type ManagedRecorder,
} from './recorder.ts';
import { Semaphore } from './semaphore.ts';
import { emitRealmHistory } from './telemetry.ts';
import { horizonAgeMs, unrecordedEvents } from './liveness.ts';
import type { GroupingLimits } from './grouper.ts';
import { BackgroundScheduler, type BackgroundOptions } from './background.ts';
import { findUnregisteredHistories, removeRealmHistory } from './deletion.ts';
import {
  DEFAULT_RETENTION_EVERY_MS,
  expireJournal,
  RETENTION_SHARD,
} from './journal-retention.ts';
import { testControlsOf } from './testing.ts';

const log = logger('realm-historian');

// The journal channel's payload for a realm whose recording was turned back
// on with a gap to record, before its id: the trigger that sets
// `gap_pending` sends it.
const GAP_NOTIFICATION_PREFIX = 'gap:';

// The journal channel's payload for a realm `scripts/restore.ts` pointed at a
// restored repo, before its id.
const RESTORE_NOTIFICATION_PREFIX = 'restore:';

export interface HistorianOptions {
  db: PgAdapter;
  historyRoot: string;
  realmsRoot: string;
  lease: LeaseOptions;
  heartbeat: Heartbeat;
  // How long the loop waits for a wakeup before polling anyway.
  pollMs?: number;
  recording?: RecordingOptions;
  // The kinds of background work and how many jobs run at once.
  background?: BackgroundOptions;
  // Journal retention, which the holder of shard 0 runs every `everyMs`
  // (`journal-retention.ts`); `false` runs none.
  retention?: false | JournalRetentionSettings;
  // How often the task writes its `sample`, `backlog` and `due` records
  // (`telemetry.ts`); `false` writes none.
  sampleEveryMs?: false | number;
  // The recorder for a realm this task records, in place of the default
  // `Recorder`. `beat` beats the heartbeat: a recorder whose work can outlast
  // the health endpoint's stale threshold calls it as it makes progress,
  // such as after each object it writes, so the endpoint tells a large event
  // from a stall without a threshold long enough to hide a real one.
  // `onCommits` counts the revisions committed to the realm, for background
  // work that comes due by commits (`RecorderOptions.onCommits`).
  recorderFor?: (
    realm: RecordedRealm,
    beat: () => void,
    onCommits: (count: number) => void,
  ) => ManagedRecorder;
}

export interface RecordingOptions {
  // The grouping limits every recorder uses.
  limits?: GroupingLimits;
  // How many recorders do I/O at once.
  ioConcurrency?: number;
  // How far behind the database's clock a tick runs: the longest a write's
  // transaction is expected to stay open between taking its `occurred_at`
  // and committing its event.
  clockGraceMs?: number;
  // How long a recorder with nothing uncommitted is kept.
  idleAfterMs?: number;
  // Appended changes to files larger than this become size-only entries.
  sizeOnlyThresholdBytes?: number;
  // A file a sweep finds different that is larger than this becomes a
  // size-only entry.
  sizeOnlyAboveBytes?: number;
  // How many sweeps walk realm directories at once.
  walkConcurrency?: number;
}

export interface JournalRetentionSettings {
  retentionMs?: number;
  everyMs?: number;
  batchSize?: number;
}

const DEFAULT_POLL_MS = 1000;
const DEFAULT_WALK_CONCURRENCY = 2;
const DEFAULT_CLOCK_GRACE_MS = 1000;
const DEFAULT_IDLE_AFTER_MS = 5 * 60_000;
const DEFAULT_SAMPLE_EVERY_MS = 60_000;
// How long a background kind is due on a realm before the sample writes a
// `due` record for it.
const DUE_SAMPLE_AFTER_MS = 5 * 60_000;

export class Historian {
  #options: HistorianOptions;
  #lease: LeaseManager;
  #realms = new Map<string, RecordedRealm>();
  #recorders = new Map<string, ManagedRecorder>();
  // The stops of recorders dropped while the task runs, with their realms'
  // ids, which shutdown waits for too, and so does a realm's removal.
  #stopping = new Map<Promise<void>, string>();
  #io: Semaphore;
  #walks: Semaphore;
  #background: BackgroundScheduler;
  // The shards whose realms the consumer's position accounts for.
  #loadedShards = new Set<number>();
  // The horizon taken before the realms were last loaded: every event below
  // it had committed when they were read.
  #loadedBelow = 0n;
  // The ids of the realms the last load found keeping history with no
  // explanation, joined, so a load that finds the same ones doesn't log them
  // again.
  #unexplained = '';
  #realmsStale = true;
  // The furthest cursor the task has read for each realm it records, from a
  // load of the realms or before a recorder starts, to tell a cursor moved
  // back by a restore.
  #knownCursors = new Map<string, ReadPosition>();
  // The realms a `restore:` notification named since the last load.
  #restored = new Set<string>();
  #consumer: Consumer | undefined;
  #stopped = false;
  #failure: Error | undefined;
  #wake: (() => void) | undefined;
  // A wakeup that came while the loop was busy, so the next sleep is skipped.
  #wakePending = false;
  #done: Promise<void> | undefined;
  // The retention run in progress, and when the next is due.
  #retention: Promise<void> | undefined;
  #retentionAbort = new AbortController();
  #retentionDueAt = -Infinity;
  #sampleDueAt = -Infinity;
  #sample: Promise<void> | undefined;

  constructor(options: HistorianOptions) {
    this.#options = options;
    this.#lease = new LeaseManager(options.db, options.lease);
    this.#io = new Semaphore(
      options.recording?.ioConcurrency ?? DEFAULT_IO_CONCURRENCY,
    );
    this.#walks = new Semaphore(
      options.recording?.walkConcurrency ?? DEFAULT_WALK_CONCURRENCY,
    );
    this.#background = new BackgroundScheduler({
      ...options.background,
      // A realm the last load dropped, such as one whose recording was turned
      // off while a job's `isDue` ran, gets no recorder. Nor does a realm
      // whose cursor a restore moved back, until a load has moved the
      // consumer back too: the job is tried again later.
      recorderFor: async (realm) => {
        if (!this.#realms.has(realm.id)) {
          return undefined;
        }
        if (!this.#recorders.has(realm.id)) {
          let cursor = await this.#cursorOf(realm);
          if (cursor && this.#movedBack(realm.id, cursor)) {
            this.#restored.add(realm.id);
            this.#realmsStale = true;
            this.#wakeUp();
            return undefined;
          }
        }
        return this.#recorderOf(realm);
      },
    });
  }

  // The shards the task holds.
  get held(): number[] {
    return this.#lease.held;
  }

  // The realms the task records, by registry id.
  get realms(): ReadonlyMap<string, RecordedRealm> {
    return this.#realms;
  }

  // Runs until `stop()` or a failure. Resolves after a stop has released the
  // lease; rejects with the failure otherwise.
  run(): Promise<void> {
    if (!this.#done) {
      this.#done = this.#run();
    }
    return this.#done;
  }

  // Asks the loop to finish the event in progress, release the lease and
  // exit. Resolves when `run()` has settled.
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#wakeUp();
    try {
      await this.#done;
    } catch {
      // The failure is reported through run().
    }
  }

  async #run(): Promise<void> {
    let { db, historyRoot, lease, pollMs = DEFAULT_POLL_MS } = this.#options;
    await mkdir(historyRoot, { recursive: true });
    let subscription: NotificationSubscription | undefined;
    try {
      await this.#lease.start(
        (error) => this.#fail(error),
        () => this.#wakeUp(),
      );
      subscription = await db.subscribe(
        REALM_CHANGE_EVENTS_CHANNEL,
        (notification) => this.#onNotification(notification.payload ?? ''),
        // Wakeups sent while the connection was down are lost, among them
        // the first wakeup of a realm enabled meanwhile: load the realms
        // again and poll.
        {
          onReconnect: () => {
            this.#realmsStale = true;
            this.#wakeUp();
          },
        },
      );
      log.info(
        `${lease.holder} running, ${lease.shardCount} shard(s) across ${lease.taskCount} task(s)`,
      );
      emitRealmHistory({
        kind: 'start',
        holder: lease.holder,
        pid: process.pid,
        shardCount: lease.shardCount,
        taskCount: lease.taskCount,
      });
      while (this.#running()) {
        this.#options.heartbeat.beat();
        this.#wakePending = false;
        if (this.#lease.held.length > 0) {
          if (this.#realmsStale || this.#shardsChanged()) {
            await this.#loadRealms();
          }
          let readFrom =
            (await databaseTime(db)) +
            (testControlsOf(this)?.clockOffsetMs ?? 0);
          await this.#consumer!.poll(() => {
            this.#options.heartbeat.beat();
            return this.#running();
          });
          if (this.#running() && this.#recorders.size > 0) {
            this.#tickRecorders(
              readFrom,
              await this.#consumer!.earliestUnread(),
            );
          }
          if (this.#running()) {
            this.#background.dispatch();
            this.#expireJournalIfDue();
            this.#sampleIfDue();
          }
        }
        if (this.#running()) {
          await this.#sleep(pollMs);
        }
      }
      if (this.#failure) {
        throw this.#failure;
      }
    } finally {
      // Each recorder finishes the commit in progress while the task still
      // holds the lease its cursor update checks. Stopping a recorder aborts
      // its background job, which the scheduler waits for.
      this.#retentionAbort.abort();
      let background = this.#background.stop();
      for (let [id, recorder] of this.#recorders) {
        this.#drop(id, recorder);
      }
      await Promise.all([
        background,
        this.#retention,
        this.#sample,
        ...this.#stopping.keys(),
      ]);
      // An unsubscribe that fails, as it can when the database is gone, is
      // logged rather than thrown: the lease is released either way, and the
      // failure that ended the loop stays the one `run()` reports.
      try {
        await subscription?.unsubscribe();
      } catch (error) {
        log.warn(
          `unsubscribing from ${REALM_CHANGE_EVENTS_CHANNEL} failed: ${String(error)}`,
        );
      }
      await this.#lease.stop();
    }
  }

  // Starts a retention run, without waiting for it, when this task holds
  // shard 0 and the last run was long enough ago. A run that fails is tried
  // again at the next interval; a lost lease ends the task.
  #expireJournalIfDue(): void {
    let { retention } = this.#options;
    if (
      retention === false ||
      this.#retention ||
      Date.now() < this.#retentionDueAt ||
      !this.#lease.holds(RETENTION_SHARD)
    ) {
      return;
    }
    this.#retentionDueAt =
      Date.now() + (retention?.everyMs ?? DEFAULT_RETENTION_EVERY_MS);
    let { db, lease, heartbeat } = this.#options;
    this.#retention = expireJournal({
      db,
      holder: lease.holder,
      retentionMs: retention?.retentionMs,
      batchSize: retention?.batchSize,
      signal: this.#retentionAbort.signal,
      beat: () => heartbeat.beat(),
    })
      .then(
        () => undefined,
        (error) => {
          if (error instanceof LeaseLostError) {
            this.#fail(error);
          } else if (!this.#retentionAbort.signal.aborted) {
            log.warn(`expiring the journal failed: ${String(error)}`);
          }
        },
      )
      .finally(() => {
        this.#retention = undefined;
      });
  }

  // Writes the task's `sample` record, and a `backlog` record per realm it
  // records with unrecorded events and a `due` record per background kind
  // long due, when the last sample was long enough ago. A sample that fails
  // is logged and taken at the next interval. The loop doesn't wait for it,
  // and a sample still running when the next comes due is the one taken.
  #sampleIfDue(): void {
    let { sampleEveryMs = DEFAULT_SAMPLE_EVERY_MS } = this.#options;
    if (
      sampleEveryMs === false ||
      this.#sample ||
      Date.now() < this.#sampleDueAt
    ) {
      return;
    }
    this.#sampleDueAt = Date.now() + sampleEveryMs;
    this.#sample = this.#takeSample().finally(() => {
      this.#sample = undefined;
    });
  }

  async #takeSample(): Promise<void> {
    let { db, lease } = this.#options;
    try {
      let backlog = (
        await unrecordedEvents(db, [...this.#realms.keys()])
      ).filter((row) => this.#realms.has(row.realmId));
      let horizonAge = await horizonAgeMs(db);
      emitRealmHistory({
        kind: 'sample',
        holder: lease.holder,
        realms: this.#realms.size,
        realmsWithBacklog: backlog.length,
        backlogEvents: backlog.reduce((sum, row) => sum + row.events, 0),
        oldestUnrecordedMs: Math.max(
          0,
          ...backlog.map((row) => row.oldestUnrecordedMs),
        ),
        horizonAgeMs: horizonAge,
      });
      for (let row of backlog) {
        emitRealmHistory({
          kind: 'backlog',
          realm: row.url,
          events: row.events,
          oldestUnrecordedMs: row.oldestUnrecordedMs,
        });
      }
      for (let { realm, job, dueMs } of this.#background.overdue(
        DUE_SAMPLE_AFTER_MS,
      )) {
        emitRealmHistory({ kind: 'due', realm: realm.url, job, dueMs });
      }
    } catch (error) {
      log.warn(`sampling the task's telemetry failed: ${String(error)}`);
    }
  }

  #running(): boolean {
    return !this.#stopped && !this.#failure;
  }

  #shardsChanged(): boolean {
    let held = this.#lease.held;
    return (
      held.length !== this.#loadedShards.size ||
      held.some((shard) => !this.#loadedShards.has(shard))
    );
  }

  // Loads the realms of the held shards. The consumer's position only
  // advances, with two exceptions: a shard gained while the task runs brings
  // realms whose cursors may lie behind the position, and a restore moves a
  // realm's cursor back, so the position moves back to the lowest of those
  // cursors, and the recorders ignore what they already recorded. A realm
  // enabled in a shard the task already held starts from the events after
  // the position; its earlier history is the backfill's.
  async #loadRealms(): Promise<void> {
    let { db, realmsRoot, lease, heartbeat } = this.#options;
    let held = new Set(this.#lease.held);
    // Taken before the first query, so a restore or a wakeup that arrives
    // while the realms are read makes the next turn load them again.
    let restored = this.#restored;
    this.#restored = new Set();
    this.#realmsStale = false;
    let horizon = await currentHorizon(db);
    heartbeat.beat();
    this.#realms = await loadRecordedRealms({
      db,
      realmsRoot,
      shardCount: lease.shardCount,
      holds: (shard) => held.has(shard),
    });
    heartbeat.beat();
    this.#loadedBelow = BigInt(horizon);
    for (let [id, recorder] of this.#recorders) {
      if (!this.#realms.has(id)) {
        this.#drop(id, recorder);
      }
    }
    // A restored realm's recorder, stalled or holding the lost repo's HEAD, is
    // replaced by one that loads the restored state.
    let movedBack: ReadPosition[] = [];
    for (let realm of this.#realms.values()) {
      if (restored.has(realm.id) || this.#movedBack(realm.id, realm.cursor)) {
        let recorder = this.#recorders.get(realm.id);
        if (recorder) {
          this.#drop(realm.id, recorder);
        }
        movedBack.push(realm.cursor);
      }
    }
    this.#knownCursors = new Map(
      [...this.#realms.values()].map((realm) => [realm.id, realm.cursor]),
    );
    this.#background.setRealms(this.#realms);
    await this.#removeDeletedHistories(held);
    if (!this.#consumer) {
      let cursors = cursorsOf(this.#realms.values());
      let position =
        cursors.length > 0
          ? positionOfCursors(cursors)
          : { xid: horizon, seq: 0 };
      this.#consumer = new Consumer(
        {
          db,
          recorderFor: (event) =>
            event.intent?.kind === 'delete-realm'
              ? this.#removerFor(event)
              : this.#recorderFor(event),
        },
        position,
      );
      log.info(
        `recording ${this.#realms.size} realm(s) from xid ${position.xid}, seq ${position.seq}`,
      );
    } else {
      let gained = [...this.#realms.values()].filter(
        (realm) => !this.#loadedShards.has(realm.shard),
      );
      let rewinds = [...cursorsOf(gained), ...movedBack];
      if (rewinds.length > 0) {
        this.#consumer.rewindTo(positionOfCursors(rewinds));
      }
      log.info(`recording ${this.#realms.size} realm(s)`);
    }
    this.#loadedShards = held;
  }

  // An event for a realm the task has not loaded, in a shard it holds, may
  // belong to a realm enabled since the last load, or to a shard gained since
  // then, whose load moves the consumer's position back. The realms are
  // loaded again before the event is given up on, unless the last load
  // covered its shard and came after the event committed: that load already
  // found the realm not recorded, as it does a realm disabled with events
  // still unread, so its backlog costs one load rather than one per event.
  async #recorderFor(event: ChangeEvent): Promise<ManagedRecorder | undefined> {
    let { realmId } = event;
    let realm = this.#realms.get(realmId);
    if (!realm && this.#mayBeUnloaded(event)) {
      await this.#loadRealms();
      realm = this.#realms.get(realmId);
    }
    if (!realm) {
      return undefined;
    }
    if (!this.#recorders.has(realmId)) {
      await this.#rewindIfMovedBack(realm);
    }
    return this.#recorderOf(realm);
  }

  // Whether the realm's cursor is behind the furthest the task has read for
  // it, as only a restore leaves it.
  #movedBack(realmId: string, cursor: ReadPosition): boolean {
    let known = this.#knownCursors.get(realmId);
    return known !== undefined && comparePositions(cursor, known) < 0;
  }

  // Reads the realm's cursor before a recorder starts for it, which reads the
  // same cursor, and moves the consumer's position back to it when a restore
  // moved it back, so the poll reads the realm's events after it again before
  // it hands over the event in hand. This covers a restore whose
  // notification the task missed, for a realm it has no recorder for.
  async #rewindIfMovedBack(realm: RecordedRealm): Promise<void> {
    let cursor = await this.#cursorOf(realm);
    if (!cursor) {
      return;
    }
    if (this.#movedBack(realm.id, cursor)) {
      log.info(
        `the cursor of ${realm.url} moved back to xid ${cursor.xid}, seq ${cursor.seq}; reading its events again`,
      );
      this.#consumer?.rewindTo(cursor);
    }
    this.#knownCursors.set(realm.id, cursor);
  }

  // The realm's cursor in Postgres, or undefined once it records no history.
  async #cursorOf(realm: RecordedRealm): Promise<ReadPosition | undefined> {
    let [row] = await this.#options.db.execute(
      `SELECT cursor_xid::text AS cursor_xid, cursor_seq::text AS cursor_seq
       FROM realm_history_state WHERE realm_id = $1`,
      { bind: [realm.id] },
    );
    return row
      ? { xid: row.cursor_xid as string, seq: Number(row.cursor_seq) }
      : undefined;
  }

  // The realm's recorder, started if it has none. Undefined once the task
  // is stopping, so nothing starts a recorder that shutdown would miss.
  #recorderOf(realm: RecordedRealm): ManagedRecorder | undefined {
    if (!this.#running()) {
      return undefined;
    }
    let recorder = this.#recorders.get(realm.id);
    if (!recorder) {
      let beat = () => this.#options.heartbeat.beat();
      let onCommits = (count: number) =>
        this.#background.commitsRecorded(realm.id, count);
      recorder = this.#options.recorderFor
        ? this.#options.recorderFor(realm, beat, onCommits)
        : this.#newRecorder(realm, beat, onCommits);
      this.#recorders.set(realm.id, recorder);
    }
    return recorder;
  }

  #newRecorder(
    realm: RecordedRealm,
    beat: () => void,
    onCommits: (count: number) => void,
  ): Recorder {
    let { db, historyRoot, lease, recording } = this.#options;
    return new Recorder({
      db,
      realm,
      historyRoot,
      holder: lease.holder,
      io: this.#io,
      walks: this.#walks,
      onFatal: (error) => this.#fail(error),
      beat,
      onCommits,
      limits: recording?.limits,
      sizeOnlyThresholdBytes: recording?.sizeOnlyThresholdBytes,
      sizeOnlyAboveBytes: recording?.sizeOnlyAboveBytes,
      testHooks: {
        before: async (step) =>
          await testControlsOf(this)?.before.get(step)?.(step, realm),
      },
    });
  }

  // Ticks every recorder with `readFrom` less the grace period, or with the
  // `occurred_at` of its realm's earliest unread event when that is earlier,
  // and drops the recorders that have been idle long enough. A dropped
  // recorder's realm gets a new one, loaded from Postgres and the repo, with
  // its next event.
  #tickRecorders(readFrom: number, earliestUnread: Map<string, number>): void {
    let { recording } = this.#options;
    let at = readFrom - (recording?.clockGraceMs ?? DEFAULT_CLOCK_GRACE_MS);
    let idleAfterMs = recording?.idleAfterMs ?? DEFAULT_IDLE_AFTER_MS;
    let now = Date.now();
    for (let [id, recorder] of this.#recorders) {
      recorder.tick?.(Math.min(at, earliestUnread.get(id) ?? Infinity));
      let idleSince = recorder.idleSince?.();
      if (idleSince !== undefined && now - idleSince >= idleAfterMs) {
        this.#drop(id, recorder);
      }
    }
  }

  // Stops the recorder and forgets it. A stop that fails is logged, so
  // shutdown still unsubscribes and releases the lease.
  #drop(id: string, recorder: ManagedRecorder): void {
    this.#recorders.delete(id);
    let stopping: Promise<void> = Promise.resolve()
      .then(() => recorder.stop?.())
      .catch((error) => {
        log.warn(
          `stopping the recorder of realm ${id} failed: ${String(error)}`,
        );
      })
      .finally(() => this.#stopping.delete(stopping));
    this.#stopping.set(stopping, id);
  }

  // The removal of a deleted realm's history, for its `delete-realm` event,
  // when the task holds the realm's shard. The task that holds it otherwise
  // removes it.
  #removerFor(event: ChangeEvent): RealmRecorder | undefined {
    let shard = shardOf(event.realmId, this.#options.lease.shardCount);
    if (!this.#lease.holds(shard)) {
      return undefined;
    }
    return { record: () => this.#removeHistory(event.realmId, shard) };
  }

  // Removes a deleted realm's history once its registry row is gone. The
  // realm is forgotten first, so nothing starts a recorder or background
  // work for it, and then its recorder is stopped, so nothing writes to the
  // repo or the rows after they go.
  async #removeHistory(realmId: string, shard: number): Promise<void> {
    let { db, historyRoot, lease } = this.#options;
    await removeRealmHistory({
      db,
      historyRoot,
      holder: lease.holder,
      realmId,
      shard,
      beforeRemoval: async () => {
        if (this.#realms.delete(realmId)) {
          this.#background.setRealms(this.#realms);
        }
        let recorder = this.#recorders.get(realmId);
        if (recorder) {
          this.#drop(realmId, recorder);
        }
        await Promise.all(
          [...this.#stopping]
            .filter(([, id]) => id === realmId)
            .map(([stopping]) => stopping),
        );
      },
    });
  }

  // Removes the history of each realm in the held shards that was deleted
  // while no task read its `delete-realm` event: while this task was down,
  // or before the realm's shard moved here from a task that had read past
  // the event. A realm whose registry row is gone with no such event keeps
  // its history, since nothing says it was deleted, and is logged for an
  // operator to look into. A realm's first event loads the realms again, so
  // the list is logged only when it differs from the one last logged.
  async #removeDeletedHistories(held: Set<number>): Promise<void> {
    let { db, lease, heartbeat } = this.#options;
    let unexplained: string[] = [];
    for (let { realmId, deleted } of await findUnregisteredHistories(db)) {
      let shard = shardOf(realmId, lease.shardCount);
      if (!held.has(shard)) {
        continue;
      }
      if (deleted) {
        await this.#removeHistory(realmId, shard);
      } else {
        unexplained.push(realmId);
      }
      heartbeat.beat();
    }
    heartbeat.beat();
    let ids = unexplained.join(', ');
    if (unexplained.length > 0 && ids !== this.#unexplained) {
      log.error(
        `${unexplained.length} realm(s) have history but neither a realm_registry row nor a delete-realm event, so their history is kept: ${ids}`,
      );
    }
    this.#unexplained = ids;
  }

  #mayBeUnloaded(event: ChangeEvent): boolean {
    let shard = shardOf(event.realmId, this.#options.lease.shardCount);
    if (!this.#lease.holds(shard)) {
      return false;
    }
    return (
      !this.#loadedShards.has(shard) || BigInt(event.xid) >= this.#loadedBelow
    );
  }

  // An empty payload wakes the task. A payload naming a realm wakes it only
  // when the realm's shard is held. A gap's names a realm whose recording was
  // turned back on, which may write nothing to bring it in: a realm not
  // loaded makes the next turn load the realms again, and a loaded one gets
  // a reconcile pass now, either of which records the gap. A restore's names
  // a realm whose cursor moved back: the next turn loads the realms again,
  // which replaces its recorder and reads its events again.
  #onNotification(payload: string): void {
    let gapOf = payload.startsWith(GAP_NOTIFICATION_PREFIX)
      ? payload.slice(GAP_NOTIFICATION_PREFIX.length)
      : undefined;
    let restoredOf = payload.startsWith(RESTORE_NOTIFICATION_PREFIX)
      ? payload.slice(RESTORE_NOTIFICATION_PREFIX.length)
      : undefined;
    let realmId = gapOf ?? restoredOf ?? payload;
    if (
      realmId !== '' &&
      !this.#lease.holds(shardOf(realmId, this.#options.lease.shardCount))
    ) {
      return;
    }
    if (restoredOf !== undefined) {
      this.#restored.add(restoredOf);
      this.#realmsStale = true;
    }
    if (gapOf !== undefined) {
      if (this.#realms.has(gapOf)) {
        this.#background.request(gapOf, 'reconcile');
      } else {
        this.#realmsStale = true;
      }
    }
    this.#wakeUp();
  }

  #fail(error: Error): void {
    this.#failure ??= error;
    this.#wakeUp();
  }

  #wakeUp(): void {
    if (this.#wake) {
      this.#wake();
    } else {
      this.#wakePending = true;
    }
  }

  #sleep(ms: number): Promise<void> {
    if (this.#wakePending) {
      this.#wakePending = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let finish = () => {
        clearTimeout(timer);
        this.#wake = undefined;
        resolve();
      };
      let timer = setTimeout(finish, ms);
      this.#wake = finish;
    });
  }
}

// The database's clock, which `occurred_at` is read from, in milliseconds
// since the epoch. `clock_timestamp()` is the time the statement runs, not
// the time its transaction started.
async function databaseTime(db: DBAdapter): Promise<number> {
  let [{ now }] = await db.execute(
    `SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now`,
  );
  return Number(now);
}
