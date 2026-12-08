import type { Realm } from '@cardstack/runtime-common';
import {
  logger,
  noteRealmIndexMoved,
  REALM_INDEX_UPDATED_CHANNEL,
} from '@cardstack/runtime-common';
import type { PgAdapter, NotificationSubscription } from '@cardstack/postgres';

const log = logger('realm-server:index-updated-listener');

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
}

export class RealmIndexUpdatedListener {
  #deps: RealmIndexUpdatedListenerDeps;
  #subscription?: NotificationSubscription;
  #starting?: Promise<void>;

  constructor(deps: RealmIndexUpdatedListenerDeps) {
    this.#deps = deps;
  }

  async start(): Promise<void> {
    if (this.#subscription || this.#starting) {
      await this.#starting;
      return;
    }
    this.#starting = (async () => {
      this.#subscription = await this.#deps.dbAdapter.subscribe(
        REALM_INDEX_UPDATED_CHANNEL,
        (notification) => {
          this.#handleNotification(notification.payload);
        },
        { onReconnect: () => void this.#handleReconnect() },
      );
    })();
    try {
      await this.#starting;
    } finally {
      this.#starting = undefined;
    }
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
    const sub = this.#subscription;
    this.#subscription = undefined;
    await sub?.unsubscribe();
  }

  // Exposed for tests; invoked internally by the LISTEN handler.
  handleNotification(payload: string | undefined): void {
    this.#handleNotification(payload);
  }

  // Exposed for tests; invoked internally after the notification connection
  // reconnects. Resolves once every mounted realm has checked for a lost
  // index.
  handleReconnect(): Promise<void> {
    return this.#handleReconnect();
  }

  // Any realm's index may have moved while the connection was down, and its
  // notification is lost. Clear every mounted realm's index caches, as its
  // own notification would have. A compiled policy that reads from a realm
  // not mounted here revalidates on its own within its staleness bound.
  //
  // The connection also drops when Postgres restarts, and a restart after a
  // crash or a failover empties the unlogged index tables. Each mounted realm
  // then checks whether its index is gone and, if so, builds it again. The
  // checks run one realm at a time so a reconnect doesn't flood the pool.
  #handleReconnect(): Promise<void> {
    let realms = this.#deps.listMountedRealms();
    for (const realm of realms) {
      try {
        realm.clearRealmIndexCaches();
      } catch (err: unknown) {
        log.warn(
          `clearRealmIndexCaches after reconnect failed for ${realm.url}: ${String(err)}`,
        );
      }
    }
    return (async () => {
      for (const realm of realms) {
        try {
          await realm.rebuildIndexIfLost();
        } catch (err: unknown) {
          log.warn(
            `checking for a lost index after reconnect failed for ${realm.url}: ${String(err)}`,
          );
        }
      }
    })();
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
