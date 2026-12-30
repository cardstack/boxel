import * as matrixJsSDK from 'matrix-js-sdk';

import type { VirtualNetwork } from '@cardstack/runtime-common';

import { shimHostTools } from '../tools';

import { shimCardExternals } from './card-externals';

// The Boxel app's list: everything card code imports, plus Matrix and the
// app's own tools. An application without the app around it, such as the
// kernel, shims `shimCardExternals` and its own stand-ins for the tools
// instead, so neither Matrix nor any tool module reaches its bundle.
export function shimExternals(virtualNetwork: VirtualNetwork) {
  shimCardExternals(virtualNetwork);
  virtualNetwork.shimModule('matrix-js-sdk', matrixJsSDK);
  shimHostTools(virtualNetwork);
}
