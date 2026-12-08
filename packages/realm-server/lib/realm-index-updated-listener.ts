import type { Realm } from '@cardstack/runtime-common';
import {
  logger,
  noteRealmIndexMoved,
  REALM_INDEX_UPDATED_CHANNEL,
  uuidv4,
} from '@cardstack/runtime-common';
import type { PgAdapter, NotificationSubscription } from '@cardstack/postgres';

const log = logger('realm-server:index-updated-listener');

// How long to wait before trying again to queue the rebuilds of indexes a
// database crash emptied, when queueing one of them failed.
const LOST_INDEX_RETRY_MS = 30_000;

// CS-11119: cross-instance invalidation for
// RealmIndexQueryEngine.#inFlightSearch. When any realm-server commits a
// boxel_index update (worker's batch.done() lands on the shared table),
// it emits `NOTIFY realm_index_updated, '<realmURL>'` (see
// Realm.clearRealmIndexCachesAndBroadcast in runtime-common/realm.ts).
// Every listener on this channel looks up the realm URL in its lookup
// function; if mounted locally, calls `realm.clearRealmIndexCaches()` so a
// new caller arriving after the peer's update doesn't coalesce into a
// pre-update pending promise. If the realm isn't mounted on this
// instance there's no #inFlightSearch state here to clear, and the only
// thing the notification does is tell the process's compiled policies
// that realm moved (see `noteRealmIndexMoved`).
//
// Separate from REALM_FILE_CHANGES_CHANNEL because the two channels
// signal different lifecycle events:
//   - realm_file_changes fires at file-WRITE time (before indexing)
//     and drives byte-cache invalidation (#sourceCache / #moduleCache).
//   - realm_index_updated fires at INDEX-UPDATE time (after the worker's
//     batch.done() commits boxel_index) and drives in-flight-search
//     coalesce-map clearing.
// Mixing them would either fire too early (write-time clears against
// unchanged boxel_index do nothing useful) or conflate two layers with
// different correctness contracts.
//
// The LISTEN is backed by `PgAdapter.subscribe` (shared multiplexed
// notification client). No periodic work between notifications — the
// whole dispatch is in the payload — so we don't keep a WorkLoop here.
export interface RealmIndexUpdatedListenerDeps {
  dbAdapter: PgAdapter;
  lookupMountedRealm: (url: string) => Realm | undefined;
  // Every realm mounted here, for catching up after the notification
  // connection reconnects (see `#handleReconnect`).
  listMountedRealms: () => readonly Realm[];
  // Whether a realm is still registered. A realm deleted while the
  // notification connection was down stays mounted here until the reconciler
  // hears of the delete, and must not be indexed again in the meantime.
  isRealmRegistered: (url: string) => Promise<boolean>;
}

export class RealmIndexUpdatedListener {
  #deps: RealmIndexUpdatedListenerDeps;
  #subscription?: NotificationSubscription;
  #starting?: Promise<void>;
  // This process's row in `crash_recovery_sentinels` (see
  // `#recoverLostIndexes`).
  #processId = uuidv4();
  #armed = false;
  // Realms whose lost index still needs its rebuild queued, after a crash
  // this listener detected (see `#recover`).
  #awaitingRebuild = new Set<Realm>();
  #recovering?: Promise<void>;
  #retryTimer?: ReturnType<typeof setTimeout>;
  #stopped = false;

  constructor(deps: RealmIndexUpdatedListenerDeps) {
    this.#deps = deps;
  }

  async start(): Promise<void> {
    if (this.#subscription || this.#starting) {
      await this.#starting;
      return;
    }
    this.#starting = (async () => {
      if (!this.#armed) {
        await this.armCrashDetection();
      }
      this.#subscription = await this.#deps.dbAdapter.subscribe(
        REALM_INDEX_UPDATED_CHANNEL,
        (notification) => {
          this.#handleNotification(notification.payload);
        },
        { onReconnect: () => void this.#handleReconnect() },
      );
      // A crash between arming and subscribing brings no reconnect, since
      // the subscription's first connection is opened after it.
      await this.#recoverLostIndexes();
    })();
    try {
      await this.#starting;
    } finally {
      this.#starting = undefined;
    }
  }

  // Writes this process's crash-recovery sentinel. Called before any realm
  // mounts, so that a crash at any point after a realm reads its index is
  // seen by `start`'s first check or by a reconnect. `start` arms detection
  // itself when nothing did.
  async armCrashDetection(): Promise<void> {
    await this.#writeSentinel();
    this.#armed = true;
  }

  async shutDown(): Promise<void> {
    // Mirrors RealmFileChangesListener.shutDown: wait for any in-flight
    // start() to finish wiring up #subscription before tearing down,
    // otherwise a racing start() can install a live subscription after
    // we thought we were shut down. Swallow start() errors — if startup
    // failed, there's nothing for us to unsubscribe.
    try {
      await this.#starting;
    } catch {
      // ignore
    }
    // The recovery loop stops at its next realm once it sees this. It isn't
    // awaited: a queueing call waiting on an unreachable database would hold
    // the shutdown for as long as the database stays away.
    this.#stopped = true;
    clearTimeout(this.#retryTimer);
    const sub = this.#subscription;
    this.#subscription = undefined;
    await sub?.unsubscribe();
    try {
      await this.#deps.dbAdapter.execute(
        'DELETE FROM crash_recovery_sentinels WHERE process_id = $1',
        { bind: [this.#processId] },
      );
    } catch (err: unknown) {
      log.warn(
        `removing this process's crash-recovery sentinel failed: ${String(err)}`,
      );
    }
  }

  // Exposed for tests; invoked internally by the LISTEN handler.
  handleNotification(payload: string | undefined): void {
    this.#handleNotification(payload);
  }

  // Exposed for tests; invoked internally after the notification connection
  // reconnects. Resolves once the rebuilds of any lost indexes are queued.
  handleReconnect(): Promise<void> {
    return this.#handleReconnect();
  }

  // Any realm's index may have moved while the connection was down, and its
  // notification is lost. Clear every mounted realm's index caches, as its
  // own notification would have. A compiled policy that reads from a realm
  // not mounted here revalidates on its own within its staleness bound.
  #handleReconnect(): Promise<void> {
    for (const realm of [...this.#deps.listMountedRealms()]) {
      try {
        realm.clearRealmIndexCaches();
      } catch (err: unknown) {
        log.warn(
          `clearRealmIndexCaches after reconnect failed for ${realm.url}: ${String(err)}`,
        );
      }
    }
    return this.#recoverLostIndexes();
  }

  // The connection also drops when Postgres restarts, and a restart after a
  // crash or a failover empties every unlogged table, the index tables among
  // them. This process's row in the unlogged `crash_recovery_sentinels` goes
  // with them, and nothing but this listener writes it, so its absence says
  // every mounted realm's index is gone even when a write has since given a
  // realm a `realm_generations` row again.
  //
  // The row is written again first, so that another crash while the rebuilds
  // are being queued is seen too. A realm whose rebuild failed to queue stays
  // in `#awaitingRebuild`, and only those realms are tried again later.
  #recoverLostIndexes(): Promise<void> {
    if (!this.#recovering) {
      this.#recovering = this.#recover().finally(() => {
        this.#recovering = undefined;
      });
    }
    return this.#recovering;
  }

  async #recover(): Promise<void> {
    try {
      let rows = await this.#deps.dbAdapter.execute(
        'SELECT 1 FROM crash_recovery_sentinels WHERE process_id = $1',
        { bind: [this.#processId] },
      );
      if (rows.length === 0) {
        log.warn(
          `the database lost its unlogged tables in a crash or failover; indexing every realm mounted here from scratch`,
        );
        await this.#writeSentinel();
        this.#awaitingRebuild = new Set(this.#deps.listMountedRealms());
      }
    } catch (err: unknown) {
      log.warn(`checking for lost indexes failed: ${String(err)}`);
      this.#retryLater();
      return;
    }
    for (const realm of [...this.#awaitingRebuild]) {
      if (this.#stopped) {
        return;
      }
      try {
        if (
          this.#deps.lookupMountedRealm(realm.url) === realm &&
          (await this.#deps.isRealmRegistered(realm.url))
        ) {
          await realm.rebuildLostIndex();
        }
        this.#awaitingRebuild.delete(realm);
      } catch (err: unknown) {
        log.warn(
          `queueing the rebuild of ${realm.url}'s lost index failed: ${String(err)}`,
        );
      }
    }
    if (this.#awaitingRebuild.size > 0) {
      this.#retryLater();
    }
  }

  #retryLater(): void {
    if (this.#stopped) {
      return;
    }
    clearTimeout(this.#retryTimer);
    this.#retryTimer = setTimeout(
      () => void this.#recoverLostIndexes(),
      LOST_INDEX_RETRY_MS,
    );
    this.#retryTimer.unref?.();
  }

  async #writeSentinel(): Promise<void> {
    await this.#deps.dbAdapter.execute(
      `INSERT INTO crash_recovery_sentinels (process_id) VALUES ($1)
       ON CONFLICT (process_id) DO NOTHING`,
      { bind: [this.#processId] },
    );
  }

  #handleNotification(payload: string | undefined): void {
    if (!payload) {
      return;
    }
    const realmURL = payload.trim();
    if (!realmURL) {
      log.warn(`ignoring empty realm_index_updated payload`);
      return;
    }
    const realm = this.#deps.lookupMountedRealm(realmURL);
    if (!realm) {
      // Not mounted on this instance, so there are no caches of its own to
      // clear. A compiled policy held by a mounted realm can still read from
      // it: the policy card may live there, or a type the policy's rules name.
      // A mounted realm announces its own moves from `clearRealmIndexCaches`.
      noteRealmIndexMoved(realmURL);
      return;
    }
    try {
      realm.clearRealmIndexCaches();
    } catch (err: unknown) {
      log.warn(`clearRealmIndexCaches failed for ${realmURL}: ${String(err)}`);
    }
  }
}
