import Service from '@ember/service';

import type { VirtualNetwork } from '@cardstack/runtime-common';

import { shimAppExternals } from '../lib/app-externals';

// Which modules the network service puts on its virtual network for card code
// to import. It is a service rather than a direct import of the network
// service's so each application picks its own list: the Boxel app shims its
// whole list here, and the kernel registers a service of its own under this
// name that leaves out Matrix and the app's tools. Were the network service to
// import the list itself, every application using it would carry both.
export default class ExternalsService extends Service {
  shim(virtualNetwork: VirtualNetwork): void {
    shimAppExternals(virtualNetwork);
  }
}

declare module '@ember/service' {
  interface Registry {
    externals: ExternalsService;
  }
}
