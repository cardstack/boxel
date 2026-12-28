// Pretui — the `fetch` the vendored engines (model-viewer, wavesurfer) call in
// host's bundle.
//
// The engines call the page's `fetch`, which skips the virtual network, so a
// file in a private realm would go without the realm's credentials. Host's
// build points their unbound `fetch(…)` calls here (see
// packages/host/lib/engine-fetch-plugin.cjs), as the realm's compiler points
// them at `import.meta.loader.fetch` for the copy it serves. A component hands
// the engine its `src` as given, so a `.gltf` resolves the files it names
// against its own URL.
import type { Loader } from '@cardstack/runtime-common';

/** Fetches through the card loader. Both engines throw on a failed response
 * without reading its body, and an unread body keeps its connection busy until
 * it is collected, so the next request can queue behind it. A failed
 * response's body is cancelled before the engine gets the response. */
export async function engineFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  // Spelled `import.meta.loader` so host's build can rewrite it for the
  // bundled copy.
  // @ts-ignore tsc checks realm modules as CommonJS and rejects import.meta
  let loader: Loader = import.meta.loader;
  let response = await loader.fetch(input, init);
  if (!response.ok && response.body && !response.bodyUsed) {
    await response.body.cancel();
  }
  return response;
}
