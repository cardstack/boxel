import type { DefinitionLookup } from '../definition-lookup.ts';
import type {
  Batch,
  Diagnostics,
  FileRenderResponse,
  JobInfo,
  Prerenderer,
  RenderResponse,
  RenderVisitResponse,
  VisitRealmInfo,
} from '../index.ts';
import type { LinkedCardReader } from './linked-card-reader.ts';
import {
  renderFileForIndexing,
  type IndexVisitFileRead,
} from './visit-file.ts';

// The index visit's seam: what one file's visit produces, independent of how.
// The pass reads the file before the seam and writes rows after it, for every
// producer alike, so a producer returns only what differs between producers.
// The browser producer visits a file by asking the prerender server to render
// it in a tab. The Node producer (`node-indexer/index-visit.ts`) computes the
// result in this process.
//
// A producer never writes to the database, never enqueues jobs, and never
// reads the visited file other than through its input.
export interface IndexVisitProducer {
  readonly kind: IndexVisitProducerKind;
  // Identifies the version of the code that shapes what the producer
  // returns, which its rows carry as `indexer_version`. Null for 'browser',
  // whose rows are versioned by `host_shell_generation`.
  readonly version: string | null;
  produce(input: IndexVisitInput): Promise<IndexVisitOutput>;
}

export type IndexVisitProducerKind = 'browser' | 'node';

export interface IndexVisitInput {
  url: URL;
  realmURL: URL;
  // The file's bytes and index lookups, from `readFileForIndexing`. The pass
  // resolves a file with no recorded modified time to the visit's own time
  // before the visit, so every producer stamps the same one. The Node producer
  // needs a read made with `keepBytes`.
  fileRead: IndexVisitFileRead & { lastModified: number };
  // When the pass was ready to visit this file and claimed its read, which
  // may have run ahead of the visit. A producer measures the visit's
  // critical-path overhead from here.
  claimedAt: number;
  // The pass's definition lookup. The browser producer's tab looks
  // definitions up for itself, and the Node producer reads the definitions
  // built in Node, which it is made with.
  definitions: DefinitionLookup;
  // Where linked cards are read. Only the Node producer reads through it, so a
  // pass that visits files in the browser gives none.
  links?: LinkedCardReader;
  jobInfo: JobInfo;
  // The job's priority on the tier scale in `queue.ts`.
  priority: number;
}

export interface IndexVisitOutput {
  // Present when the file parsed as a card resource and the visit produced a
  // card result: the serialized document, search doc, types, display names
  // and deps, or the error that stopped them.
  //
  // What the index relies on, for every producer: `deps` (and an error's
  // `error.deps`) name every module the result was derived from,
  // transitively, with no executable extension on module deps. The writer
  // fixes their prefix-vs-URL spelling but not the extension; invalidation
  // matches by exact string and never reaches a module left out. `types`
  // lists the card's own type first, then each ancestor; type filters match
  // any of them, and the card's own type is read from the first.
  card: RenderResponse | undefined;
  // The file's extracted attributes, which every file gets.
  fileExtract: RenderVisitResponse['fileExtract'];
  // The file's icon, and in a pass that renders HTML with the index visit,
  // the file's HTML.
  fileRender: FileRenderResponse | undefined;
  // A failure that left the producer unable to produce anything for the file,
  // such as a tab that crashed or refused its session. The pass turns it into
  // the card's error when no card result came back.
  pageUnusableError: RenderVisitResponse['pageUnusableError'];
  // Persisted on the rows' `diagnostics`.
  diagnostics: Diagnostics | undefined;
}

// What a pass hands the factory that makes its producer: the pass's own state
// a producer may need. A pass makes one producer and visits every file with it.
export interface IndexVisitPass {
  realmURL: URL;
  // The settings of the batch the pass is writing; a producer can't write
  // through it. A runner makes a new batch for each pass it runs, so a
  // producer reads it at each visit.
  batch(): IndexVisitBatch;
  prerenderer: Prerenderer;
  // The render sessions to visit with. Read at each visit, since a long pass
  // renews them (see `renewedRenderSessions`).
  auth(): string;
  // The pass's prerender batch id (see `IndexRunner`'s `#batchId`).
  batchId: string;
  // The commit-validation round now re-visiting, or 0 outside one. Read at
  // each visit, since a round starts after the producer is made.
  renderScopeRound(): number;
  // The realm's info as read for that round, or undefined when it couldn't be
  // read, which leaves the tab to read it.
  realmInfo(): Promise<VisitRealmInfo | undefined>;
  // One-shot flags the pass arms for its next visit: drop the tab's loaded
  // modules, and drop its card store.
  consumeClearCacheForRender(): boolean;
  consumeResetStoreForRender(): boolean;
  logDebug(message: string): void;
  logWarn(message: string): void;
}

export type IndexVisitBatch = Pick<
  Batch,
  'loaderEpoch' | 'splitPrerenderHtml' | 'prerenderDefaultIndex'
>;

export type CreateIndexVisitProducer = (
  pass: IndexVisitPass,
) => IndexVisitProducer;

// Visits a file by asking the prerender server to render it in a tab.
export class BrowserIndexVisitProducer implements IndexVisitProducer {
  readonly kind = 'browser';
  readonly version = null;
  #pass: IndexVisitPass;

  constructor(pass: IndexVisitPass) {
    this.#pass = pass;
  }

  async produce({
    url,
    realmURL,
    fileRead,
    claimedAt,
    jobInfo,
    priority,
  }: IndexVisitInput): Promise<IndexVisitOutput> {
    let pass = this.#pass;
    return await renderFileForIndexing({
      url,
      realmURL,
      fileRead,
      claimedAt,
      batch: pass.batch(),
      jobInfo,
      jobPriority: priority,
      auth: pass.auth(),
      batchId: pass.batchId,
      renderScopeRound: pass.renderScopeRound(),
      realmInfo: pass.realmInfo(),
      prerenderer: pass.prerenderer,
      consumeClearCacheForRender: pass.consumeClearCacheForRender,
      consumeResetStoreForRender: pass.consumeResetStoreForRender,
      logDebug: pass.logDebug,
      logWarn: pass.logWarn,
    });
  }
}

export const createBrowserIndexVisitProducer: CreateIndexVisitProducer = (
  pass,
) => new BrowserIndexVisitProducer(pass);

// Every producer a pass can be configured with, by kind. Test helpers choose
// one by name, so an indexing test can run against each.
export const indexVisitProducers: Partial<
  Record<IndexVisitProducerKind, CreateIndexVisitProducer>
> = {
  browser: createBrowserIndexVisitProducer,
};

// The factory for a producer named by a test run's flag. Throws for a name
// that isn't a producer, so a misspelled flag fails the run rather than
// quietly testing the browser producer.
export function indexVisitProducerNamed(
  name: string | undefined,
): CreateIndexVisitProducer {
  let kind = (name || 'browser') as IndexVisitProducerKind;
  let create = indexVisitProducers[kind];
  if (!create) {
    throw new Error(
      `No index visit producer named "${name}". Producers: ${Object.keys(indexVisitProducers).join(', ')}`,
    );
  }
  return create;
}
