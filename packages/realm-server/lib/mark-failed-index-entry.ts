import {
  IndexWriter,
  logger,
  VirtualNetwork,
  type DBAdapter,
} from '@cardstack/runtime-common';

const log = logger('worker-manager');

// Record an error on the card whose rows a worker was writing when it died or
// stopped responding, and on the files that depend on it. `indexerVersion` is
// that of the producer that visited the card, as the worker reported it.
export async function markFailedIndexEntry(
  adapter: DBAdapter,
  {
    url,
    realm,
    message,
    deps,
    indexerVersion,
  }: {
    url: string;
    realm: string;
    message: string;
    deps?: string[];
    indexerVersion?: string | null;
  },
): Promise<void> {
  log.info(`marking index entry ${url} with an error doc`);
  let indexWriter = new IndexWriter(adapter);
  // The worker-manager doesn't run inside any particular realm context, so
  // it can't see the per-realm prefix mappings. An empty VirtualNetwork is
  // sufficient here because `invalidate` consumes already-URL-form inputs
  // and unresolveURL falls through to the original URL when no realm
  // mapping matches.
  let batch = await indexWriter.createBatch(
    new URL(realm),
    new VirtualNetwork(),
  );
  await batch.invalidate([new URL(url)]);
  let invalidations = batch.invalidations;
  for (let file of [url, ...invalidations]) {
    let entryType: 'instance-error' | 'file-error' = file.endsWith('.json')
      ? 'instance-error'
      : 'file-error';
    await batch.updateEntry(new URL(file), {
      type: entryType,
      error: {
        message,
        status: 500,
        additionalErrors: null,
        deps: file === url ? deps : [url],
      },
      // The files that depend on `url` got no visit of their own.
      indexerVersion: file === url ? indexerVersion : null,
    });
  }
  await batch.done();
}
