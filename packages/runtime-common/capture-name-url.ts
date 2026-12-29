import { CAPTURE_SERVING_PREFIX } from './paths.ts';

// The durable served URL for one *declared* capture of one instance — the
// name-addressed twin of `captureURLFor` in `capture-spec.ts`. Names are
// pre-validated by `CAPTURE_NAME_PATTERN` (URL-safe characters only), so no
// encoding is needed. `indexer_version` hashes this file, since a Node-built
// row holds the URL.
export function captureNameURLFor({
  realmURL,
  instanceLocalPath,
  name,
}: {
  realmURL: string;
  instanceLocalPath: string;
  name: string;
}): string {
  return `${realmURL}${CAPTURE_SERVING_PREFIX}${instanceLocalPath}?name=${name}`;
}
