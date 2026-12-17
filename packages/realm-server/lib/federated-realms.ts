import type {
  FederatedRealm,
  FederatedRealms,
} from '../realm-procedures/federated-realms.ts';
import type { RealmRegistryReconciler } from './realm-registry-reconciler.ts';
import { resolveRealmsForFederatedRequest } from './realm-routing.ts';

// The realm server's `FederatedRealms`: the realms the reconciler mounts,
// each read through the few methods the federated reads use.
export function federatedRealms(
  reconciler: RealmRegistryReconciler,
): FederatedRealms {
  return {
    async mount(urls, { consumingRealm }) {
      let realms = await resolveRealmsForFederatedRequest(reconciler, urls, {
        consumingRealm,
      });
      return realms.map((realm): FederatedRealm | undefined =>
        realm
          ? {
              url: realm.url,
              detailedInfo: () => realm.getDetailedRealmInfo(),
              indexCounts: () => realm.getIndexCounts(),
              cardTypeSummary: () =>
                realm.realmIndexQueryEngine.fetchCardTypeSummary(),
            }
          : undefined,
      );
    },
  };
}
