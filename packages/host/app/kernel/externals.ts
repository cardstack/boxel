import Service from '@ember/service';

import type { VirtualNetwork } from '@cardstack/runtime-common';

import { shimCardExternals } from '../lib/card-externals';

import { shimStandInTools } from './stand-in-tools';

// The kernel's externals list, registered as `service:externals` in place of
// the app's (`services/externals.ts`): what card code imports, with a stand-in
// for every Boxel app tool and without Matrix. Neither the app's tool modules
// nor `matrix-js-sdk` is imported from here, so neither reaches the kernel's
// bundle.
export default class KernelExternalsService extends Service {
  shim(virtualNetwork: VirtualNetwork): void {
    shimCardExternals(virtualNetwork);
    shimStandInTools(virtualNetwork);
  }
}
