// Pretui — fetch a media file through the card loader.
//
// The vendored engines (model-viewer, wavesurfer) fetch for themselves, with
// the page's own `fetch`. That request skips the virtual network, so a file in
// a private realm goes without the realm's credentials and fails on any page
// the auth service worker does not control yet. Fetching here, through the
// loader that evaluated this module, and handing the engine the bytes keeps
// those files loading.
import { isAbsoluteIdentifier, type Loader } from '@cardstack/runtime-common';

/** Whether `src` has to be fetched. The engine takes a blank `src`, which
 * loads nothing, or local bytes (a blob or data URL) as they are. */
export function needsFetch(src: string | undefined): boolean {
  let trimmed = src?.trim() ?? '';
  return trimmed !== '' && !/^(blob|data):/i.test(trimmed);
}

/** The file at `src`, fetched with the realm's credentials. Rejects with a
 * message that names the status when the realm refuses it. */
export async function fetchMediaBlob(
  src: string,
  signal?: AbortSignal,
): Promise<Blob> {
  // An absolute identifier goes to the loader as it is; anything else resolves
  // against the page, as the engine would have resolved it.
  let url = isAbsoluteIdentifier(src)
    ? src
    : new URL(src, globalThis.location?.href).href;
  // Spelled `import.meta.loader` so host's build can rewrite it for the
  // bundled copy.
  // @ts-ignore tsc checks realm modules as CommonJS and rejects import.meta
  let loader: Loader = import.meta.loader;
  let response = await loader.fetch(url, { signal });
  if (!response.ok) {
    throw new Error(`Failed to fetch ${url}: ${response.status}`);
  }
  return await response.blob();
}
