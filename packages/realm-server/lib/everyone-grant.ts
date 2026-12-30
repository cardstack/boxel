import {
  notifyRealmIndexUpdated,
  type DBAdapter,
  type RealmPermissions,
} from '@cardstack/runtime-common';
import { resetCatalogRealms } from '../realm-procedures/procedures/realm-lists.ts';
import type { RealmRegistryReconciler } from './realm-registry-reconciler.ts';

// For after an operator endpoint wrote or deleted a realm's `*` row. The
// realm's cached `_info` carries its visibility, and the catalog lists public
// realms only, so both are dropped. Peer instances drop their `_info` too;
// their catalog lists expire on their own.
export async function dropCachesOfEveryoneGrant(
  {
    dbAdapter,
    reconciler,
  }: { dbAdapter: DBAdapter; reconciler: RealmRegistryReconciler },
  realmURL: string,
): Promise<void> {
  reconciler.mounted.get(realmURL)?.clearRealmIndexCaches();
  await notifyRealmIndexUpdated(dbAdapter, realmURL);
  resetCatalogRealms();
}

// Who is told that their realms changed when `user`'s row on a realm does. A
// change to the `*` row moves the realm's events between its event room and
// session rooms, so every user the realm names asks again which room to listen
// in.
export function usersAffectedByGrant(
  user: string,
  currentPermissions: RealmPermissions,
): string[] {
  return user === '*'
    ? Object.keys(currentPermissions).filter((name) => name.startsWith('@'))
    : [user];
}
