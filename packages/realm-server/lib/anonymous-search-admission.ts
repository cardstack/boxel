// Anonymous admission for a federated search: whether a search could be
// opened to a caller who isn't signed in at all, and asking the realms it
// names whether their policy admits one. Asking a realm's policy is the
// work's, not Clear's (ADR 056 §1.5), so the search procedure asks it, as
// do the federated routes still admitted by `multiRealmAuthorization`.

import {
  logger,
  MAX_REALMS_PER_SEARCH_REQUEST,
  type AnonymousCaller,
  type VirtualNetwork,
} from '@cardstack/runtime-common';
import {
  isNamedQueryPayload,
  searchInvocation,
} from '@cardstack/runtime-common/card-operations';
import type { RealmRegistryReconciler } from './realm-registry-reconciler.ts';
import { mayNameRealmPolicy } from './realm-policy-pointer.ts';
import { resolveRealmsForFederatedRequest } from './realm-routing.ts';

const log = logger('realm-server:multi-realm-authorization');

// Whether a search could be opened to a request that authenticated nobody at
// all, judged before any realm is asked: an ad-hoc search, since a named query
// is granted by its own name, which no grant opens to such callers, that names
// a type some grant could be on.
export function opensToAnonymousSearch(payload: unknown): boolean {
  return (
    !isNamedQueryPayload(payload) &&
    (searchInvocation(payload as Parameters<typeof searchInvocation>[0])?.types
      .length ?? 0) > 0
  );
}

// The realms among `urls` that admit a request that authenticated nobody to a
// search, each with the caller it admitted. A request naming more realms than
// a search may fan out to admits none, so the realms a caller who isn't signed
// in can have the server mount and ask are bounded as a client's search is. A
// realm whose `realm.json` names no policy is not mounted to ask: with no
// policy there is nothing that could admit the caller. A realm that won't
// mount, or can't answer, admits nobody, and the others still answer.
export async function admitAnonymousSearch(
  urls: string[],
  request: Request,
  locate: {
    reconciler: RealmRegistryReconciler;
    realmsRootPath: string;
    virtualNetwork: VirtualNetwork;
  },
): Promise<Map<string, AnonymousCaller>> {
  let admitted = new Map<string, AnonymousCaller>();
  urls = [...new Set(urls)];
  if (urls.length > MAX_REALMS_PER_SEARCH_REQUEST) {
    return admitted;
  }
  let named = await Promise.all(
    urls.map((url) => mayNameRealmPolicy(url, locate)),
  );
  let asked = urls.filter((_url, index) => named[index]);
  let mounted = await resolveRealmsForFederatedRequest(
    locate.reconciler,
    asked,
  );
  await Promise.all(
    mounted.map(async (realm, index) => {
      let caller: AnonymousCaller | undefined;
      try {
        caller = await realm?.admitAnonymousSearch(request);
      } catch (e) {
        log.warn(
          `${asked[index]} could not say whether it admits a search from a caller who isn't signed in, so it admits none`,
          e,
        );
        return;
      }
      if (caller) {
        admitted.set(asked[index], caller);
      }
    }),
  );
  return admitted;
}
