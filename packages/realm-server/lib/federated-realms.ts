import type {
  DBAdapter,
  Realm,
  VirtualNetwork,
} from '@cardstack/runtime-common';
import type {
  FederatedRealm,
  FederatedRealms,
} from '../realm-procedures/federated-realms.ts';
import { admitAnonymousSearch } from './anonymous-search-admission.ts';
import { mayNameRealmPolicy } from './realm-policy-pointer.ts';
import type { RealmRegistryReconciler } from './realm-registry-reconciler.ts';
import {
  resolveRealmsForFederatedRequest,
  unregisteredRealms,
} from './realm-routing.ts';

// The realm server's `FederatedRealms`: the realms the reconciler mounts,
// each read through the few members the federated procedures use.
export function federatedRealms(locate: {
  // The realms this server has mounted.
  realms: Realm[];
  dbAdapter: DBAdapter;
  reconciler: RealmRegistryReconciler;
  realmsRootPath: string;
  virtualNetwork: VirtualNetwork;
}): FederatedRealms {
  let { reconciler } = locate;
  // One face per realm, so a procedure that tells realms apart by the object
  // it holds (a federated search matching each realm to its query) finds the
  // same one wherever it was asked for.
  let faces = new WeakMap<Realm, FederatedRealm>();
  let faceOf = (realm: Realm | undefined): FederatedRealm | undefined => {
    if (!realm) {
      return undefined;
    }
    let face = faces.get(realm);
    if (!face) {
      face = {
        url: realm.url,
        detailedInfo: () => realm.getDetailedRealmInfo(),
        indexCounts: () => realm.getIndexCounts(),
        cardTypeSummary: () =>
          realm.realmIndexQueryEngine.fetchCardTypeSummary(),
        searchEntries: (query, opts) => realm.searchEntries(query, opts),
        get operationCore() {
          return realm.operationCore;
        },
        countAnonymousSearch: (request, caller) =>
          realm.countAnonymousSearch(request, caller),
        anonymousVisitorGrants: (caller) =>
          realm.anonymousVisitorGrants(caller),
      };
      faces.set(realm, face);
    }
    return face;
  };
  return {
    unregistered: (urls) => unregisteredRealms(urls, locate),
    async mount(urls, opts) {
      let realms = await resolveRealmsForFederatedRequest(
        reconciler,
        urls,
        opts,
      );
      return realms.map(faceOf);
    },
    held: (url) => faceOf(reconciler.mounted.get(url)),
    mayNamePolicy: (url) => mayNameRealmPolicy(url, locate),
    admitAnonymousSearch: (urls, request) =>
      admitAnonymousSearch(urls, request, locate),
  };
}
