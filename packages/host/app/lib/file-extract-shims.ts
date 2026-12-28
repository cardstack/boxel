import { waitForPromise } from '@ember/test-waiters';

import type { VirtualNetwork } from '@cardstack/runtime-common';

const ROOT = '../../../runtime-common/file-extract/';

// The platform's file extractors, which the base realm's FileDef modules
// import. Base modules the host bundles import them directly. A loader that
// fetches base modules from the realm asks the virtual network for them, and
// gets the same instances.
//
// Vite compiles this module as ES, where `import.meta.glob` is defined; the
// package type-checks under `nodenext` as CommonJS, which rejects the syntax.
const MODULES: Record<string, () => Promise<Record<string, unknown>>> =
  // @ts-expect-error TS1470
  import.meta.glob<Record<string, unknown>>(
    '../../../runtime-common/file-extract/*.ts',
  );

export function shimFileExtractors(virtualNetwork: VirtualNetwork) {
  for (let [path, resolve] of Object.entries(MODULES)) {
    let name = path.slice(ROOT.length).replace(/\.ts$/, '');
    virtualNetwork.shimAsyncModule({
      id: `@cardstack/runtime-common/file-extract/${name}`,
      resolve: () => waitForPromise(resolve(), `file extractor: ${name}`),
    });
  }
}
