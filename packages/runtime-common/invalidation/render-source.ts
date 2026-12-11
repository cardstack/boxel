// What a render of an owner card is handed, and what follows a value that
// changes after one.
//
// A card is rendered from its stored file, and the stored file does not hold
// the fields a rule fills: they are kept beside the index. So a render of an
// owner gets the file's document with the kept values put into its
// attributes, and the template shows them as it shows any other field. The
// file itself is not touched.
//
// A value that changes later changes the owner's index row and nothing else.
// Its rendered HTML is then older than its row, which only the hourly sweep
// for stale HTML would notice. So each commit of filled values asks for the
// owners it changed to be rendered again. That render reads and writes HTML
// alone and changes no index row, so it is not itself a change and nothing
// follows it.

import type { DBAdapter } from '../db.ts';
import { param, query } from '../expression.ts';
import {
  enqueuePrerenderHtmlJob,
  prerenderHtmlWriterLane,
} from '../jobs/prerender-html.ts';
import {
  INCREMENTAL_INDEX_JOB_TIMEOUT_SEC,
  prerenderSpawnedPriority,
} from '../jobs/indexing.ts';
import { userInitiatedPriority, type QueuePublisher } from '../queue.ts';
import { valuesFor, type Run } from './watches.ts';

// The card document `source` with the owner's kept values in its attributes.
// A source that is not a card document, or an owner with nothing kept, comes
// back as it was given.
export async function sourceWithFilledValues(
  run: Run,
  realmURL: string,
  ownerUrl: string,
  source: string,
): Promise<string> {
  let filled = (await valuesFor(run, realmURL, [ownerUrl])).get(ownerUrl);
  if (!filled || Object.keys(filled).length === 0) {
    return source;
  }
  let doc: any;
  try {
    doc = JSON.parse(source);
  } catch {
    return source;
  }
  if (!doc?.data || typeof doc.data !== 'object' || Array.isArray(doc.data)) {
    return source;
  }
  doc.data.attributes = { ...(doc.data.attributes ?? {}), ...filled };
  return JSON.stringify(doc);
}

// Asks for the HTML of the given owners to be rendered again, after the
// commit at `generation` gave their rows new values. Requests for one realm
// that are still waiting are joined into one job by the queue.
export async function renderOwnersAgain({
  queue,
  dbAdapter,
  realmURL,
  realmUsername,
  ownerUrls,
  generation,
}: {
  queue: QueuePublisher;
  dbAdapter: DBAdapter;
  realmURL: string;
  realmUsername: string;
  ownerUrls: string[];
  generation: number;
}): Promise<void> {
  if (ownerUrls.length === 0) {
    return;
  }
  let [epoch] = (await query(dbAdapter, [
    `SELECT loader_epoch FROM realm_generations WHERE realm_url =`,
    param(realmURL),
  ])) as { loader_epoch: string | null }[];
  await enqueuePrerenderHtmlJob(queue, {
    realmURL,
    realmUsername,
    changes: ownerUrls.map((url) => ({ url, operation: 'update' as const })),
    // The values are committed, so there is no index pass to wait for.
    spawningIndexPasses: [],
    generation,
    loaderEpoch: epoch?.loader_epoch ?? '0',
    spawningJobId: null,
    // A value moves because someone wrote a card, so its render is given
    // what the render after a write is given.
    spawningPriority: prerenderSpawnedPriority({
      realmURL,
      indexPriority: userInitiatedPriority,
    }),
    timeoutSec: INCREMENTAL_INDEX_JOB_TIMEOUT_SEC,
    preWarm: false,
    lane: prerenderHtmlWriterLane(realmURL, null),
  });
}
