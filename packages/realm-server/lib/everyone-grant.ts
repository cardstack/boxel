import {
  notifyRealmIndexUpdated,
  type DBAdapter,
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
