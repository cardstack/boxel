import type ApplicationInstance from '@ember/application/instance';

import ENV from '@cardstack/host/config/environment';

import type BoxelConnectService from '../services/boxel-connect';

// Starts Boxel Connect as the app boots, before the router reads the address
// a hand-off's code arrives in.
export function initialize(appInstance: ApplicationInstance): void {
  // Without the flag the service never starts: it asks no status and reads no
  // storage. Other services inject it, so it may still be created.
  if (!ENV.featureFlags?.boxelConnect) {
    return;
  }
  let boxelConnect = appInstance.lookup('service:boxel-connect') as
    | BoxelConnectService
    | undefined;
  boxelConnect?.start().catch((e) => {
    console.error('Boxel Connect: could not start', e);
  });
}

export default {
  initialize,
};
