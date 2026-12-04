import { getService } from '@universal-ember/test-support';

import ENV from '@cardstack/host/config/environment';
import type NetworkService from '@cardstack/host/services/network';

// Points the app's catalog realm, which the test build leaves unset, at the
// URL `@cardstack/catalog/` resolves to, for every test in the module, so the
// dashboard shows its catalog shelf. Mount the fixture catalog at the returned
// `url`; it takes the place of the subset the stack serves there. Call it after
// `setupApplicationTest`, since it reads the network service.
export function setupCatalogRealm(hooks: NestedHooks): { url: string } {
  let catalog = { url: '' };
  let previous: string | undefined;
  hooks.beforeEach(function () {
    let network = getService('network') as NetworkService;
    catalog.url = network.virtualNetwork.toURL('@cardstack/catalog/').href;
    previous = ENV.resolvedCatalogRealmURL;
    ENV.resolvedCatalogRealmURL = catalog.url;
  });
  hooks.afterEach(function () {
    ENV.resolvedCatalogRealmURL = previous;
  });
  return catalog;
}
