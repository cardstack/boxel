import { waitForPromise } from '@ember/test-waiters';

import type { VirtualNetwork } from '@cardstack/runtime-common';

import { declaredDeps } from './bundled-scoped-css';

const ROOT = '../../../pretui/';

// Pret UI's library modules, compiled into the host bundle the way base is
// (bundled-base.ts) and served to card code in place of a fetch from the
// `@cardstack/pretui/` realm. Host, base, card code, and Pret UI's own
// relative imports all reach the same instance of a module.
//
// Lazy: registering the table evaluates nothing, and a module runs only when
// someone imports it. How the production build splits the modules into chunks
// is its own business, particularly for those host already imports statically.
//
// The realm-only modules stay out: the showcase, usage pages, examples, demos,
// and their fixtures. `lint:bundled-pretui` walks packages/pretui and fails
// when a module is neither matched here nor on its documented realm-only list,
// so a new folder or top-level file these patterns miss is caught.
//
// Vite compiles this module as ES, where `import.meta.glob` is defined; the
// package type-checks under `nodenext` as CommonJS, which rejects the syntax.
//
// The negative patterns carry the `../../../pretui/` prefix: `vite build`, in
// any mode, tests them against each match as spelled here, where `**` never
// matches a `..` segment, so `!**/*.usage.gts` would exclude nothing. The dev
// server accepts either form.
const GLOBBED: Record<string, () => Promise<Record<string, unknown>>> =
  // @ts-expect-error TS1470
  import.meta.glob<Record<string, unknown>>([
    '../../../pretui/{components,internal}/**/*.{gts,ts}',
    '../../../pretui/{color,cropper,emoji-data,gridstack,media-chrome,model-viewer,photoswipe,plot,qrcode,sigpad,surfaces,wavesurfer,zxcvbn}/**/*.{gts,ts,js}',
    '../../../pretui/{color-engine,data-component,examples-kit,focus,helpers,icon-registry,json-model,password-managers,pretui-css,pretui-primitives,structure-dashboard-css,surfaces-canvas-css,surfaces-canvas-layout,theme-scoped-css}.{gts,ts}',
    '!../../../pretui/**/*.{test,usage,examples}.gts',
    '!../../../pretui/**/*-fixtures.gts',
    '!../../../pretui/**/*.d.ts',
  ]);

// Keyed by path under `@cardstack/pretui/`, without the extension, which is
// how the loader keys a module: `components/select`, `model-viewer/index`.
export const BUNDLED_PRETUI_MODULES: Record<
  string,
  () => Promise<Record<string, unknown>>
> = Object.fromEntries(
  Object.entries(GLOBBED).map(([path, load]) => [
    path.slice(ROOT.length).replace(/\.(gts|ts|js)$/, ''),
    load,
  ]),
);

// Registers on the virtual network, so every loader that shares it serves the
// bundled modules. Must run after the `@cardstack/pretui/` realm mapping is
// registered, for the reason `shimBundledBase` gives.
export function shimBundledPretui(virtualNetwork: VirtualNetwork) {
  for (let [name, resolve] of Object.entries(BUNDLED_PRETUI_MODULES)) {
    virtualNetwork.shimAsyncModule({
      id: `@cardstack/pretui/${name}`,
      // Named to the test waiters, as `shimBundledBase` does.
      resolve: () => waitForPromise(resolve(), `bundled pretui: ${name}`),
      deps: () => declaredDeps(virtualNetwork, 'pretui', name),
    });
  }
}
