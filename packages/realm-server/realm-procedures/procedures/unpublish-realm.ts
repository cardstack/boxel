// `unpublishRealm`: removing a published realm, as a procedure. The work of
// `POST /_unpublish-realm`, whose codec (`handlers/handle-unpublish-realm.ts`)
// reads the published realm from the body and clears the call against its
// source realm.
//
// The administrators of the source realm publish it, so they alone may
// unpublish it: Clear refuses anyone else. An OAuth caller reaches the route
// only with a write scope, which the descriptor's level holds it to. The work
// throws whatever fails unworded; the adapter logs it and answers it.

import {
  dbAdapterQuerier,
  notifyAllFileChanges,
  param,
  PUBLISHED_DIRECTORY_NAME,
  query,
  removeRealmPermissions,
  logger,
  type Realm,
} from '@cardstack/runtime-common';
import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import { join } from 'path';
import {
  collectAllFilePaths,
  deleteRowHistory,
  removeRealmFiles,
} from '../../handlers/realm-destruction-utils.ts';
import { deleteRegistryRowByUrl } from '../../lib/realm-registry-writes.ts';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';
import { unprocessable } from '../work-refusals.ts';

const log = logger('handle-unpublish');

export interface UnpublishRealmInput {
  // The published realm, with one trailing slash.
  publishedRealmURL: string;
}

export type PublishedRealmRow = {
  disk_id: string;
  owner_username: string;
  source_url: string;
  url: string;
  last_published_at: string | number | null;
};

// What an unpublish answers: the published realm's registry row as it was,
// and the realm the answer names, mounted or not.
export interface UnpublishedRealm {
  published: PublishedRealmRow;
  realm: Pick<Realm, 'url'>;
}

// How the route words a published realm the registry doesn't list.
export function publishedRealmNotFound(publishedRealmURL: string): string {
  return `Published realm ${publishedRealmURL} not found`;
}

export async function publishedRealmRow(
  dbAdapter: RealmServerDeps['dbAdapter'],
  publishedRealmURL: string,
): Promise<PublishedRealmRow | undefined> {
  let [row] = (await query(dbAdapter, [
    `SELECT disk_id, owner_username, source_url, url, last_published_at FROM realm_registry WHERE kind = 'published' AND url =`,
    param(publishedRealmURL),
  ])) as PublishedRealmRow[];
  return row;
}

// The call names the published realm's source, whose administrators alone
// may unpublish it.
export const unpublishRealmDescriptor = {
  name: 'unpublishRealm',
  level: 'write',
  target: 'realm',
  posture: {
    callers: 'user',
    asAdministrator: true,
    messages: {
      forbidden: (caller) =>
        `${caller} does not have enough permission to unpublish this realm`,
    },
  },
} as const satisfies ServerDescriptor<'user'>;

type Reads = Pick<
  RealmServerDeps,
  'dbAdapter' | 'realmsRootPath' | 'reconciler'
>;

export const unpublishRealm: ServerProcedure<
  UnpublishRealmInput,
  UnpublishedRealm,
  'user',
  Reads
> = defineProcedure(
  unpublishRealmDescriptor,
  async (
    { publishedRealmURL },
    clearance,
    { dbAdapter, realmsRootPath, reconciler },
  ) => {
    // Read again once cleared: a concurrent unpublish may have removed it.
    let published = await publishedRealmRow(dbAdapter, publishedRealmURL);
    if (!published) {
      return unprocessable(
        clearance.requester,
        publishedRealmNotFound(publishedRealmURL),
      );
    }
    // Clear judged the source realm the caller named; the published realm
    // must be a copy of that one.
    if (
      clearance.subject.kind !== 'realm' ||
      new URL(published.source_url).href !== clearance.subject.realm
    ) {
      throw new Error(
        `${publishedRealmURL} is not published from the realm unpublishRealm was cleared for`,
      );
    }

    let publishedRealm = await removePublishedRealm(published, {
      dbAdapter,
      realmsRootPath,
      reconciler,
    });

    return {
      published,
      realm: publishedRealm,
    };
  },
);

// Deletes a published realm: its index entries, its registry row and
// permissions, and then its files. Returns the realm the answer names,
// mounted or not. Taking over a legacy address calls it too, once
// every process serves the address from the host URL
// (`procedures/host-urls.ts`).
export async function removePublishedRealm(
  published: PublishedRealmRow,
  { dbAdapter, realmsRootPath, reconciler }: Reads,
): Promise<Pick<Realm, 'url'>> {
  let publishedRealmPath = join(
    realmsRootPath,
    PUBLISHED_DIRECTORY_NAME,
    published.disk_id,
  );

  // Mount the published realm on this instance (no-op if already mounted)
  // so there is a Realm instance to drive the tombstone path before files
  // are deleted. Sibling instances see deleteRegistryRowByUrl's NOTIFY
  // realm_registry and unmount through the reconciler.
  let publishedRealm = await reconciler.lookupOrMount(published.url);

  // Tombstone before the lock: realm.deleteAll enqueues an indexer job whose
  // execution runs on a worker connection of its own, so it is not
  // transactional with the lock-holder's DB cleanup either way. Doing it
  // before the transaction keeps the tombstones (which mark every
  // boxel_index entry as deleted and bump generation) in place if the
  // registry/permissions DELETEs fail, so a retry of the same unpublish
  // succeeds without re-tombstoning the same content.
  if (publishedRealm) {
    let allFilePaths = collectAllFilePaths(publishedRealmPath);
    if (allFilePaths.length > 0) {
      await publishedRealm.deleteAll(allFilePaths);
    }
  }

  // Concurrent writers for this realm URL are serialized by the per-URL
  // advisory lock, and all DB cleanup is one transaction: the registry-row,
  // permissions and row-history deletes go through the lock-holder's pinned
  // querier, so a failure mid-cleanup rolls back all three. realms[] and
  // virtualNetwork stay in the reconciler's hands: it reacts to the
  // registry DELETE and its NOTIFY.
  await dbAdapter.withWriteLock(published.url, async (txQuerier) => {
    await deleteRegistryRowByUrl(dbAdapter, published.url, txQuerier);
    await removeRealmPermissions(dbAdapter, new URL(published.url), txQuerier);
    await deleteRowHistory(
      txQuerier ?? dbAdapterQuerier(dbAdapter),
      published.url,
    );
  });

  // Files are removed after the transaction commits. If the removal fails,
  // the realm's row and permissions are already gone and the realm is
  // unpublished; orphan files are recoverable by an out-of-band sweep.
  // Removing them inside the transaction would risk the worse failure, files
  // gone while the registry row stays.
  removeRealmFiles(publishedRealmPath);

  // A bulk cache invalidation for peer replicas, so any that still have the
  // realm mounted drop their source and transpiled-module caches before the
  // reconciler's unmount lands. The per-file deleteAll above already emitted
  // per-path NOTIFYs for what was on disk; this closes the window between
  // the registry-row delete's commit and the peers' reaction. Best-effort.
  await notifyAllFileChanges(dbAdapter, published.url);

  // Removing this derivative changed the source realm's
  // `RealmInfo.lastPublishedAt` map (rows where `source_url` is the source).
  // Without invalidating the source's cached realm info, its card+json ETag
  // (which folds in a hash of the realm info) would keep matching
  // pre-unpublish If-None-Match headers and serve a 304 with stale
  // `meta.realmInfo`.
  let sourceRealmURL = published.source_url;
  if (sourceRealmURL) {
    try {
      let sourceRealm = await reconciler.lookupOrMount(sourceRealmURL);
      sourceRealm?.invalidateCachedRealmInfo();
    } catch (err) {
      log.warn(
        `Could not invalidate source realm cached realm-info for ${sourceRealmURL} after unpublish: ${err}`,
      );
    }
  }

  return publishedRealm ?? { url: published.url };
}
