import * as matrixJsSDK from 'matrix-js-sdk';

import type { VirtualNetwork } from '@cardstack/runtime-common';

import { shimHostTools } from '../tools';

import { shimExternals } from './externals';

// The Boxel app's list: what card code imports (`shimExternals`), plus Matrix
// and the app's own tools. Kept apart from `externals.ts` so an application
// without the app around it, such as the kernel, can shim the card list
// without importing Matrix or any tool module.
export function shimAppExternals(virtualNetwork: VirtualNetwork) {
  shimExternals(virtualNetwork);
  virtualNetwork.shimModule('matrix-js-sdk', matrixJsSDK);
  shimHostTools(virtualNetwork);
}
