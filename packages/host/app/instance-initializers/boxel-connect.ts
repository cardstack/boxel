import type ApplicationInstance from '@ember/application/instance';

import ENV from '@cardstack/host/config/environment';

import type BoxelConnectService from '../services/boxel-connect';

// Picks up a site visitor's connect session as the app boots, before the
// router or any card reads the address its hand-off arrives in.
export function initialize(appInstance: ApplicationInstance): void {
  // Gate before lookup so a build without host URLs instantiates nothing.
  if (!ENV.featureFlags?.hostModeV2) {
    return;
  }
  let boxelConnect = appInstance.lookup('service:boxel-connect') as
    | BoxelConnectService
    | undefined;
  boxelConnect?.start();
}

export default {
  initialize,
};
