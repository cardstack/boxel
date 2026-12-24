import type { Realm } from '@cardstack/runtime-common';
import {
  logger,
  REALM_FILE_CHANGES_CHANNEL,
  REALM_FILE_CHANGES_WILDCARD,
} from '@cardstack/runtime-common';
import type { PgAdapter, NotificationSubscription } from '@cardstack/postgres';

const log = logger('realm-server:file-changes-listener');

// Cross-instance cache invalidation. When any realm-server emits
// `NOTIFY realm_file_changes, '<url>:<path>'` (see Realm.#notifyFileChange in
// runtime-common/realm.ts), every listener subscribed on this channel looks
// up the URL in its lookup function. If the realm is mounted locally,
// `realm.invalidateCache(path)` clears the matching #sourceCache /
// #transpiledModuleCache entries, and `realm.refreshDirectoryView(path)`
// re-lists the path's parent directory so the kernel's cached view of the
// shared filesystem (which can still say the file is absent) is refreshed
// too. If it's not mounted, the notification is dropped — this instance has
// no stale state to clear.
//
// Bulk variant: when the path is the wildcard sentinel `*` (CS-11156),
// `realm.clearLocalSourceCaches()` drops every cached path for that realm. Emitted
// by the publish-realm / unpublish-realm / delete-realm handlers after the
// FS swap or removal so peers (whose file-watcher events do NOT cross
// replicas) bypass their pre-swap cached bytes on the next read. Note the
// wildcard branch clears only the in-memory byte caches: the kernel's view of
// the swapped directory tree is NOT refreshed here (that would take a
// recursive walk of the realm), so a peer can still serve stale
// file-not-found for files a republish added, until the kernel cache expires.
//
// The LISTEN is backed by `PgAdapter.subscribe` (shared multiplexed
// notification client). There is no periodic work to run between
// notifications — the whole dispatch is in the payload — so we don't keep a
// WorkLoop here.
export interface RealmFileChangesListenerDeps {
  dbAdapter: PgAdapter;
  lookupMountedRealm: (url: string) => Realm | undefined;
  // Every realm mounted here, for catching up after the notification
  // connection reconnects (see `#handleReconnect`).
  listMountedRealms: () => readonly Realm[];
}

export class RealmFileChangesListener {
  #deps: RealmFileChangesListenerDeps;
  #subscription?: NotificationSubscription;
  #starting?: Promise<void>;
  // The automation run behind a change that is about to be notified, by the
  // change's own payload.
  #runs = new Map<string, string>();

  constructor(deps: RealmFileChangesListenerDeps) {
    this.#deps = deps;
  }

  async start(): Promise<void> {
    if (this.#subscription || this.#starting) {
      await this.#starting;
      return;
    }
    this.#starting = (async () => {
      this.#subscription = await this.#deps.dbAdapter.subscribe(
        REALM_FILE_CHANGES_CHANNEL,
        (notification) => {
          this.#handleNotification(notification.payload);
        },
        { onReconnect: () => this.#handleReconnect() },
      );
    })();
    try {
      await this.#starting;
    } finally {
      this.#starting = undefined;
    }
  }

  async shutDown(): Promise<void> {
    // Wait for any in-flight start() to finish wiring up #subscription before
    // tearing down. Otherwise shutDown can run while subscribe() is still
    // awaiting the LISTEN, return early with #subscription still undefined,
    // and the racing start() then installs a live subscription after we
    // thought we were shut down. Swallow start() errors here — if startup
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
  // reconnects.
  handleReconnect(): void {
    this.#handleReconnect();
  }

  // Any file in any realm may have changed while the connection was down, and
  // its notification is lost. Do what a wildcard notification does for every
  // mounted realm: drop its cached bytes and its cached realm info.
  //
  // Like the wildcard, this does not refresh the kernel's directory views:
  // the paths that changed are unknown, and listing every directory of every
  // mounted realm on the shared filesystem, on every instance at once just
  // after the database comes back, costs more than it saves. Only a path a
  // peer created or deleted during the gap can be hidden, and only until the
  // kernel's attribute cache expires (see DirectoryViewRefresher).
  #handleReconnect(): void {
    this.#runs.clear();
    for (const realm of this.#deps.listMountedRealms()) {
      this.#clearAllCachedFiles(realm);
    }
  }

  // What a wildcard notification does, and the reconnect catch-up with it:
  // drop every cached path of the realm, and its cached realm info, since
  // `realm.json` may be among the paths.
  #clearAllCachedFiles(realm: Realm): void {
    try {
      realm.clearLocalSourceCaches();
      realm.invalidateCachedRealmInfo();
    } catch (err: unknown) {
      log.warn(
        `clearLocalSourceCaches failed for ${realm.url}: ${String(err)}`,
      );
    }
  }

  #handleNotification(payload: string | undefined): void {
    if (!payload) {
      return;
    }
    const named = RUN_BEHIND_CHANGE.exec(payload);
    if (named) {
      this.#runs.set(named[2], named[1]);
      return;
    }
    const runId = this.#runs.get(payload);
    this.#runs.delete(payload);
    const parsed = parsePayload(payload);
    if (!parsed) {
      log.warn(`ignoring malformed realm_file_changes payload: ${payload}`);
      return;
    }
    const realm = this.#deps.lookupMountedRealm(parsed.url);
    if (!realm) {
      // Not mounted on this instance — nothing to invalidate.
      return;
    }
    if (parsed.path === REALM_FILE_CHANGES_WILDCARD) {
      this.#clearAllCachedFiles(realm);
      return;
    }
    try {
      realm.invalidateCache(parsed.path);
      // Fire-and-forget: the NOTIFY handler stays synchronous, and a failed
      // directory listing only means the kernel cache expires on its own.
      realm.refreshDirectoryView(parsed.path, runId).catch((err: unknown) => {
        log.warn(
          `refreshDirectoryView failed for ${parsed.url} ${parsed.path}: ${String(err)}`,
        );
      });
      // The realm reads its info, its settings and its policy pointer from
      // `realm.json` on disk, and memoizes the parse. A peer's write to the
      // file has to drop that here too, or this process keeps answering the
      // old values until the file's index pass lands.
      if (parsed.path === 'realm.json') {
        realm.invalidateCachedRealmInfo();
      }
    } catch (err: unknown) {
      log.warn(
        `invalidateCache failed for ${parsed.url} ${parsed.path}: ${String(err)}`,
      );
    }
  }
}

// Payload shape: `<realmURL>:<localPath>` or `<realmURL>:*` (bulk
// invalidation — CS-11156). Realm URLs always carry a trailing slash
// (enforced by `ensureTrailingSlash` throughout the code), so the
// separator between URL and path is the first `:` that immediately
// follows a `/`. That avoids false matches on the scheme colon
// (`http://...`) and any host:port colon (`localhost:4201`). The same
// regex handles both shapes; the wildcard payload parses as
// `path = '*'`.
const PAYLOAD_SEPARATOR = /\/:/;

// `<run id> <payload>`, sent just before the payload of a change an automation
// run's commit made. A realm URL never starts this way.
const RUN_BEHIND_CHANGE =
  /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}) (.+)$/s;

export function parsePayload(
  payload: string,
): { url: string; path: string } | undefined {
  const match = PAYLOAD_SEPARATOR.exec(payload);
  if (!match) {
    return undefined;
  }
  const url = payload.slice(0, match.index + 1);
  const path = payload.slice(match.index + 2);
  if (!url || !path) {
    return undefined;
  }
  return { url, path };
}
