import type { Ignore } from 'ignore';

import {
  cardSourceForVisit,
  flattenPrerenderMeta,
  hasExecutableExtension,
  isCardResource,
  isIgnored,
  jobIdentity,
  renderScopeFor,
  unixTime,
  type Batch,
  type Diagnostics,
  type FileRenderResponse,
  type IndexVisitClientTimings,
  type IndexVisitReadTimings,
  type JobInfo,
  type LocalPath,
  type LooseCardResource,
  type Prerenderer,
  type Reader,
  type ReadFileTimings,
  type RealmPaths,
  type RenderResponse,
  type RenderRouteOptions,
  type RenderVisitResponse,
  type VisitRealmInfo,
} from '../index.ts';
import { CardError, mergeErrorsByGeneration } from '../error.ts';
import { resolveFileDefCodeRef } from '../file-def-code-ref.ts';
import { recordedContentMetaFor } from '../file-meta.ts';
import {
  readServedFile,
  type VisitedFileRead,
  type WrittenFileRereads,
} from './written-file-rereads.ts';
import type { TextFileRef } from '../stream.ts';
import type { DefinitionLookup } from '../definition-lookup.ts';
import type { LinkedCardReader } from './linked-card-reader.ts';
import type {
  IndexVisitBatch,
  IndexVisitOutput,
  IndexVisitProducer,
} from './index-visit-producer.ts';

interface ReadFileForIndexingOptions {
  url: URL;
  realmURL: URL;
  ignoreMap: Map<string, Ignore>;
  realmPaths: RealmPaths;
  reader: Reader;
  // Only for what the realm recorded about the file.
  batch: Pick<
    Batch,
    'ensureFileCreatedAt' | 'getContentMeta' | 'recordedCreatedAt'
  >;
  jobInfo: JobInfo;
  // Present in an incremental pass: a read that finds no file is then retried
  // through the pass's re-read budget, for as long as the realm's record says
  // it just created the file, before the visit reports the file gone.
  writtenFileRereads?: WrittenFileRereads;
  // Stop at a first read that finds no file, instead of spending the re-read
  // budget now (see IndexVisitDeferredRereads).
  deferRereads?: boolean;
  // Keep the file's bytes beside its text, for a visit that extracts the file
  // in this process. Off for a pass that visits in the browser, which reads
  // several files ahead and has no use for the bytes.
  keepBytes?: boolean;
  logDebug(message: string): void;
  logInfo(message: string): void;
  logWarn(message: string): void;
}

interface RenderFileForIndexingOptions {
  url: URL;
  realmURL: URL;
  // The visit's pre-render inputs, from `readFileForIndexing`. The index loop
  // reads a few visits ahead, so this read may have run while earlier visits
  // rendered. `produceIndexVisit` has resolved a missing modified time.
  fileRead: IndexVisitFileRead & { lastModified: number };
  // When the loop was ready to render this file and asked for its read.
  // Everything from here to the render request is on the pass's critical
  // path; the part of the read before it ran in the shadow of earlier visits.
  claimedAt: number;
  batch: IndexVisitBatch;
  jobInfo: JobInfo;
  // Worker-job priority threaded from `IndexRunner`. Forwarded into
  // the `prerenderVisit` request so the prerender server can route by
  // priority. On the tier scale in `queue.ts`: `systemInitiatedPriority`
  // for background indexing, `userInitiatedPriority` for user-initiated;
  // defaults to the lowest tier (`0`) when not provided.
  jobPriority?: number;
  auth: string;
  // Indexing batch identifier (CS-10758 step 3). Threaded into
  // PrerenderVisitArgs so the server-side gate honors `clearCache: true`
  // for this batch's visits and strips it from concurrent non-batch
  // traffic that happens to land on the same warm tab.
  batchId: string;
  // Which of the pass's views this visit reads: 0 for the pass's own visit
  // loop, and the round's number for a commit-time validation round, which
  // re-reads after peer commits moved the realm (see `renderScopeFor`).
  renderScopeRound: number;
  // See `IndexVisitPass.realmInfo`. Never rejects.
  realmInfo: Promise<VisitRealmInfo | undefined>;
  prerenderer: Prerenderer;
  consumeClearCacheForRender(): boolean;
  consumeResetStoreForRender(): boolean;
  logDebug(message: string): void;
  logWarn(message: string): void;
}

// A visit's result as the pass routes it: the producer's output (see
// `IndexVisitProducer`), plus the facts from the file's read that every
// producer shares. `produceIndexVisit` builds it; `routeIndexVisitResult` does
// the DB-bound half (bookkeeping + row writes). Splitting the two lets the
// index loop keep the next visit in flight while this visit's writes drain:
// the writes and bookkeeping use only the worker and the DB, so they ride in
// the shadow of a visit that happens anyway.
export interface IndexVisitRenderResult extends IndexVisitOutput {
  localPath: LocalPath;
  lastModified: number;
  resourceCreatedAt: number;
  // Recorded as the file-index row's `hasModulePrerender` hint.
  isModule: boolean;
  // Present when the file parsed as a card resource — drives the extra
  // `instance` row.
  parsedCardResource: LooseCardResource | undefined;
  // The `version` of the producer that made this result, which both of the
  // visit's rows carry. One value, because one producer makes both halves. A
  // result that takes its card half and its file half from different producers
  // needs a version for each, and each half's own `diagnostics`, which hold the
  // browser's `warmedHostShellGeneration`.
  indexerVersion: string | null;
}

interface RouteIndexVisitCallbacks {
  indexCardWithResult(args: {
    path: LocalPath;
    lastModified: number;
    resourceCreatedAt: number;
    resource: LooseCardResource;
    renderResult: NonNullable<RenderVisitResponse['card']>;
    diagnostics?: Diagnostics;
    indexerVersion: string | null;
  }): Promise<void>;
  indexFileWithResults(args: {
    path: LocalPath;
    lastModified: number;
    resourceCreatedAt: number;
    hasModulePrerender?: boolean;
    // True when this file is a card-instance .json (the same fact that
    // triggers the additional `instance` row in this fused visit).
    isCardInstance?: boolean;
    extractResult?: RenderVisitResponse['fileExtract'];
    renderResult?: RenderVisitResponse['fileRender'];
    diagnostics?: Diagnostics;
    indexerVersion: string | null;
  }): Promise<void>;
}

// A visit's pre-render inputs: the file's bytes and the index lookups its
// render options carry. Reading them touches only the realm (over HTTP) and
// the realm's file-meta rows, never a prerender tab or this pass's staged
// rows, so the index loop reads several visits ahead of the one rendering.
export interface IndexVisitFileRead {
  localPath: LocalPath;
  content: string;
  // The bytes `content` was decoded from, with `keepBytes`.
  bytes?: Uint8Array;
  lastModified: number | undefined;
  resourceCreatedAt: number;
  isModule: boolean;
  parsedCardResource: LooseCardResource | undefined;
  // The content hash and size the realm recorded at write time. Both or
  // neither: `extractAttributes` re-reads the stream unless it has both.
  fileContentHash: string | undefined;
  fileContentSize: number | undefined;
  // The read's own spans. The render stage adds `prep` and the fields that
  // say how the read lined up with the visit.
  readSteps: IndexVisitReadTimings;
  startedAt: number;
  endedAt: number;
}

// A read made ahead of its visit that found no file, in a pass with a re-read
// budget. The budget's waits run on the visit that needs them, one visit at a
// time, so the read stops at the miss and the visit resumes it. The visit
// reads the file afresh before any wait, so what it decides rests on a read
// made at the visit, as it would without read-ahead: a file that appeared
// since is read at once, and once the budget is spent a file is taken as
// removed only on a miss at the visit.
export interface IndexVisitDeferredRereads {
  resumeRereads(): Promise<IndexVisitFileRead>;
}

// Reads a file's pre-render inputs for its index visit: the bytes (through
// the pass's re-read budget in an incremental pass), the created-at time, the
// card-resource parse and the recorded content hash and size. Returns
// `undefined` when the file is ignored or belongs to a different realm, and
// throws a 404 `CardError` when the file is gone, which the visit records as
// a removal. With `deferRereads`, a first read that finds no file returns an
// `IndexVisitDeferredRereads` instead of re-reading.
export async function readFileForIndexing({
  url,
  realmURL,
  ignoreMap,
  realmPaths,
  reader,
  batch,
  jobInfo,
  writtenFileRereads,
  deferRereads,
  keepBytes,
  logDebug,
  logInfo,
  logWarn,
}: ReadFileForIndexingOptions): Promise<
  IndexVisitFileRead | IndexVisitDeferredRereads | undefined
> {
  if (isIgnored(realmURL, ignoreMap, url)) {
    return undefined;
  }
  let localPath: string;
  try {
    localPath = realmPaths.local(url);
  } catch (_e) {
    logDebug(
      `${jobIdentity(jobInfo)} Visit of ${url.href} skipped (different realm than ${realmURL.href})`,
    );
    return undefined;
  }
  let start = Date.now();
  // The spans of the pre-render read, each measured around its own work (see
  // IndexVisitReadTimings).
  let readSteps: IndexVisitReadTimings = {};
  // A zero-delay timer set as the read begins fires once the event loop is
  // free; how late it fires is the lag the read started under.
  let loopLagTimer = setTimeout(() => {
    readSteps.loopLag = Date.now() - start;
  }, 0);

  let fetchTimings: ReadFileTimings = {
    requests: 0,
    headersMs: 0,
    bodyMs: 0,
    metadataMs: 0,
  };
  let readFile = readServedFile(
    reader,
    [url, new URL(encodeURI(localPath), url)],
    fetchTimings,
  );
  let first: VisitedFileRead<TextFileRef>;
  try {
    let readStart = Date.now();
    first = await readFile();
    readSteps.fileRead = Date.now() - readStart;
    readSteps.fetchHeaders = fetchTimings.headersMs;
    readSteps.fetchBody = fetchTimings.bodyMs;
    readSteps.fetchMetadata = fetchTimings.metadataMs;
    readSteps.fetches = fetchTimings.requests;
    if (fetchTimings.diskMs !== undefined) {
      readSteps.disk = fetchTimings.diskMs;
    }
  } catch (err) {
    clearTimeout(loopLagTimer);
    throw err;
  }

  // Everything after the first read: the re-reads of a file that read as
  // missing, then the index lookups. `resumed` is a visit resuming a read
  // made ahead, whose first read is stale by the time the visit runs.
  let finish = async (resumed: boolean): Promise<IndexVisitFileRead> => {
    try {
      let fileRef = first.file;
      if (!fileRef && writtenFileRereads) {
        // Any read after the first is a re-read through a stale view of a
        // just-written file. A resumed visit's own first read is fresh; a
        // visit that read for itself starts from the read just made.
        let reads = 0;
        let rereadStart = Date.now();
        fileRef = await writtenFileRereads.readVisitedFile(
          async () => (reads++ === 0 && !resumed ? first : await readFile()),
          {
            recordedCreatedAt: () => batch.recordedCreatedAt(localPath),
            label: `${jobIdentity(jobInfo)} ${url.href}`,
            ifMissing: 'indexing it as removed',
            log: { info: logInfo, warn: logWarn },
          },
        );
        readSteps.reread = Date.now() - rereadStart;
      }
      if (!fileRef) {
        let error = new CardError(`missing file ${url.href}`, { status: 404 });
        error.deps = [url.href];
        throw error;
      }

      let { content, lastModified } = fileRef;
      let createdAtStart = Date.now();
      let resourceCreatedAt = await batch.ensureFileCreatedAt(localPath);
      readSteps.createdAt = Date.now() - createdAtStart;

      let resource: unknown;
      let parsedCardResource: LooseCardResource | undefined;
      let parseStart = Date.now();
      if (url.href.endsWith('.json')) {
        try {
          let { data } = JSON.parse(content);
          resource = data;
        } catch (_e) {
          logWarn(
            `${jobIdentity(jobInfo)} unable to parse ${url.href} as card JSON`,
          );
        }
        if (resource && isCardResource(resource)) {
          parsedCardResource = resource as LooseCardResource;
        }
      }
      readSteps.parse = Date.now() - parseStart;

      // The file-extract pass runs `FileDef.extractAttributes` in the
      // prerenderer, which otherwise buffers the entire file just to MD5 it
      // and measure its size. The realm already persisted both values at
      // write time (computed over the exact bytes it wrote, which is what the
      // prerenderer would re-fetch), so hand them through and let
      // `extractAttributes` skip the buffer entirely. Only forwarded when BOTH
      // are present — `extractAttributes` re-reads the stream unless it has
      // the hash and the size — so a partial lookup buys nothing. Absent
      // values (pre-hashing files, no-op rewrites) fall back to the
      // prerenderer's own buffered read, and so does a record whose size
      // isn't the size of the bytes just read: the file was replaced without
      // the realm writing it, and forwarding the record would index the hash
      // of the bytes it replaced. Every file gets a file extract, so every
      // read looks them up.
      let contentMetaStart = Date.now();
      let recorded = recordedContentMetaFor(
        await batch.getContentMeta(localPath),
        fileRef.size,
      );
      let fileContentHash = recorded?.contentHash;
      let fileContentSize = recorded?.contentSize;
      let endedAt = Date.now();
      readSteps.contentMeta = endedAt - contentMetaStart;

      return {
        localPath,
        content,
        ...(keepBytes ? { bytes: fileRef.bytes } : {}),
        lastModified,
        resourceCreatedAt,
        isModule: hasExecutableExtension(url.href),
        parsedCardResource,
        fileContentHash,
        fileContentSize,
        readSteps,
        startedAt: start,
        endedAt,
      };
    } finally {
      clearTimeout(loopLagTimer);
    }
  };

  if (
    deferRereads &&
    writtenFileRereads &&
    !first.file &&
    first.missingStatus === 404
  ) {
    clearTimeout(loopLagTimer);
    return { resumeRereads: () => finish(true) };
  }
  return await finish(false);
}

// Renders a file for indexing as two consolidated prerender visits along the
// search-doc/HTML seam, returning the merged sub-results for
// `routeIndexVisitResult` to write:
//
//   1. the index visit — file extract, card meta (search doc / serialized /
//      types / display names / deps) and the card + file icons. Never runs
//      the html route.
//   2. the prerender-html visit — the html route per format plus markdown
//      for the card and the file rendering, chained off the index visit's
//      outputs (extract resource → fileData, extract types → FileDef
//      ancestor chain, meta types → card ancestor chain).
//
// The merged writes are identical to what a single fused visit produces;
// the seam separates HTML production from search-doc production so each can
// run on its own channel. This function touches only the prerender tab
// (never the index tables), so the caller can start the next file's render
// before this one's row writes land. Its inputs come from
// `readFileForIndexing`, which the caller runs ahead of the render.
export async function renderFileForIndexing({
  url,
  realmURL,
  fileRead,
  claimedAt,
  batch,
  jobInfo,
  jobPriority,
  auth,
  batchId,
  renderScopeRound,
  realmInfo,
  prerenderer,
  consumeClearCacheForRender,
  consumeResetStoreForRender,
  logDebug,
  logWarn,
}: RenderFileForIndexingOptions): Promise<IndexVisitOutput> {
  let start = Date.now();
  logDebug(`${jobIdentity(jobInfo)} begin visit of file ${url.href}`);
  let {
    content,
    lastModified,
    resourceCreatedAt,
    parsedCardResource,
    fileContentHash,
    fileContentSize,
  } = fileRead;
  // The read's own spans, plus how the read lined up with the visit: its wall,
  // how far ahead of the visit it started, and how long the visit then waited
  // on it.
  let readSteps: IndexVisitReadTimings = {
    ...fileRead.readSteps,
    readStage: fileRead.endedAt - fileRead.startedAt,
    readAhead: Math.max(0, claimedAt - fileRead.startedAt),
    readWait: Math.max(0, fileRead.endedAt - claimedAt),
  };
  let prepStart = Date.now();

  let needCardRender = Boolean(parsedCardResource);
  let needFileExtract = true; // every file gets a file entry
  // fileRender is requested for every file, including executable modules
  // (.gts/.ts). Module files are also FileDef subclasses (GtsFileDef /
  // TsFileDef) with their own fitted/embedded/atom/isolated templates, and
  // CardsGrid's "All Files" group renders those formats — so they need the
  // FileDef-format HTML just like .json/.md/image files do (CS-11171).
  // `isModule` does NOT gate this: it's only recorded as the
  // `hasModulePrerender` flag on the file-index row below (a metadata hint
  // for downstream consumers; the file indexer no longer acts on it).
  // Missing-resource cases are handled downstream by the file indexer.
  let needFileRender = true;

  let fileURL = url.href;
  let fileDefCodeRef = resolveFileDefCodeRef(new URL(fileURL));

  let clearCache = consumeClearCacheForRender();
  let resetStore = consumeResetStoreForRender();

  // The bytes read above, carried into the visit so the render's card branch
  // builds its model from them instead of fetching the instance's source for
  // itself. Both visits below get it: each one enters the render route on its
  // own transition and would otherwise read the file again.
  let cardSource = cardSourceForVisit({
    source: content,
    realmURL: realmURL.href,
    lastModified,
    isCardInstance: Boolean(parsedCardResource),
  });
  // The realm's info travels with the source, so a visit that carries none
  // doesn't wait for it.
  if (cardSource) {
    let waitStart = Date.now();
    let info = await realmInfo;
    readSteps.realmInfoWait = Date.now() - waitStart;
    if (info) {
      cardSource.realmInfo = info;
    }
  }

  let visitArgs = {
    affinityType: 'realm' as const,
    affinityValue: realmURL.href,
    realm: realmURL.href,
    url: fileURL,
    auth,
    batchId,
    ...(cardSource ? { cardSource } : {}),
    ...(jobInfo
      ? {
          renderScope: renderScopeFor(
            realmURL.href,
            jobInfo.jobId,
            renderScopeRound,
          ),
        }
      : {}),
    ...(jobPriority !== undefined ? { priority: jobPriority } : {}),
    ...(jobInfo ? { jobId: `${jobInfo.jobId}.${jobInfo.reservationId}` } : {}),
  };

  // The index visit runs first and carries both one-shots: the store reset
  // every pass sends, and the loader drop only a pass that changed a module
  // sends. Every visit also threads the pass's loader epoch, so each prerender tab this
  // pass touches resets its loader exactly once when the realm's module
  // surface changed — the one-shot boolean can only sanitize the single tab
  // its visit lands on.
  let indexRenderOptions: RenderRouteOptions = {
    fileDefCodeRef,
    loaderEpoch: batch.loaderEpoch,
    ...(needCardRender ? { cardRender: true } : {}),
    ...(needFileExtract ? { fileExtract: true } : {}),
    ...(needFileRender ? { fileRender: true } : {}),
    ...(clearCache ? { clearCache } : {}),
    ...(resetStore ? { resetStore } : {}),
    ...(fileContentHash !== undefined ? { fileContentHash } : {}),
    ...(fileContentSize !== undefined ? { fileContentSize } : {}),
    // The timestamps this visit writes to the file's index row. The extract
    // stamps them onto its resource's `meta`, so the FileDef the fileRender
    // pass hydrates reports the same `lastModified` / `resourceCreatedAt` a
    // live file-meta read of the row does — and the prerendered HTML renders
    // the same modified time a live render would.
    fileLastModified: lastModified,
    fileCreatedAt: resourceCreatedAt,
  };

  // Everything from the claim to here — waiting on the read, when it had not
  // finished ahead of the visit, building the render options and waiting for
  // the realm's info — is the visit's pre-render client overhead on the
  // pass's critical path. The render round-trip and the post-render
  // bookkeeping are measured separately and persisted on the row's diagnostics
  // so the index job's between-render wall is attributable per row (see
  // IndexVisitClientTimings).
  let readEnd = Date.now();
  readSteps.prep = readEnd - prepStart - (readSteps.realmInfoWait ?? 0);
  let readMs = readEnd - claimedAt;
  let renderStart = Date.now();
  let indexResponse: RenderVisitResponse;
  try {
    indexResponse = await prerenderer.prerenderVisit({
      ...visitArgs,
      visitType: 'index',
      renderOptions: indexRenderOptions,
    });
  } catch (err) {
    logWarn(
      `${jobIdentity(jobInfo)} index visit prerender of ${url.href} threw: ${(err as Error)?.message}`,
    );
    // A rejection the prerender client found transient carries its
    // `markVisitRequestFailure` marker, which the error path records.
    throw err;
  }
  let indexVisitMs = Date.now() - renderStart;

  // The prerender-html visit chains off the index visit: the extract's
  // resource becomes the FileDef rendering's fileData, the extract's types
  // drive the FileDef fitted/embedded renders, and the card meta's types
  // drive the card's ancestor renders. Skipped when the index visit left
  // the page unusable (mirroring the short-circuit inside a single visit)
  // or when there is nothing for it to render. In split mode
  // (`batch.splitPrerenderHtml`) it is skipped entirely: HTML runs on its
  // own channel in the `prerender_html` job, and this index pass writes
  // only the search-doc half.
  let htmlResponse: RenderVisitResponse | undefined;
  let htmlFileData = indexResponse.fileExtract?.resource
    ? { resource: indexResponse.fileExtract.resource, fileDefCodeRef }
    : undefined;
  let needFileHtml = needFileRender && htmlFileData !== undefined;
  if (
    !batch.splitPrerenderHtml &&
    !indexResponse.pageUnusableError &&
    (needCardRender || needFileHtml)
  ) {
    let htmlRenderOptions: RenderRouteOptions = {
      fileDefCodeRef,
      loaderEpoch: batch.loaderEpoch,
      ...(needCardRender ? { cardRender: true } : {}),
      ...(needCardRender && batch.prerenderDefaultIndex
        ? { prerenderDefaultIndex: true }
        : {}),
      ...(needFileHtml ? { fileRender: true } : {}),
    };
    try {
      htmlResponse = await prerenderer.prerenderVisit({
        ...visitArgs,
        visitType: 'prerender-html',
        renderOptions: htmlRenderOptions,
        ...(htmlFileData ? { fileData: htmlFileData } : {}),
        ...(indexResponse.fileExtract?.types?.length
          ? { types: indexResponse.fileExtract.types }
          : {}),
        ...(indexResponse.card?.types?.length
          ? { cardTypes: indexResponse.card.types }
          : {}),
      });
    } catch (err) {
      logWarn(
        `${jobIdentity(jobInfo)} prerender-html visit of ${url.href} threw: ${(err as Error)?.message}`,
      );
      throw err;
    }
  }

  // Client-observed wall of the render round-trip(s), minus the server's own
  // `totalElapsedMs`, is the transport overhead (serialization + wire hop +
  // waits the server doesn't count). Both visits contribute when the fused
  // path runs both; in split mode only the index visit ran.
  let renderClientMs = Date.now() - renderStart;
  let serverRenderMs =
    (indexResponse.meta?.diagnostics?.totalElapsedMs ?? 0) +
    (htmlResponse?.meta?.diagnostics?.totalElapsedMs ?? 0);

  let card = mergeCardVisitResults(indexResponse.card, htmlResponse?.card);
  let fileRenderResult = mergeFileRenderVisitResults(
    indexResponse.fileRender,
    htmlResponse?.fileRender,
  );
  let pageUnusableError =
    indexResponse.pageUnusableError ?? htmlResponse?.pageUnusableError;
  let diagnostics = attachIndexVisitClientTimings(
    mergeVisitDiagnostics(
      flattenPrerenderMeta(indexResponse.meta),
      flattenPrerenderMeta(htmlResponse?.meta),
    ),
    {
      read: readMs,
      indexVisit: indexVisitMs,
      renderRpc: Math.max(0, renderClientMs - serverRenderMs),
    },
    readSteps,
  );

  logDebug(
    `${jobIdentity(jobInfo)} completed render of file ${url.href} in ${Date.now() - start}ms`,
  );

  return {
    card,
    fileExtract: indexResponse.fileExtract,
    fileRender: fileRenderResult,
    pageUnusableError,
    diagnostics: { ...diagnostics, visitStartedAt: fileRead.startedAt },
  };
}

// The producer-bound half of a visit: hands the file's read to the pass's
// producer and attaches the read's facts every producer shares. A file with no
// recorded modified time is stamped with the visit's own time here, before the
// producer runs, so whichever producer visits it stamps the same time.
export async function produceIndexVisit({
  producer,
  url,
  realmURL,
  fileRead,
  claimedAt,
  definitions,
  links,
  jobInfo,
  priority,
  logWarn,
}: {
  producer: IndexVisitProducer;
  url: URL;
  realmURL: URL;
  fileRead: IndexVisitFileRead;
  claimedAt: number;
  definitions: DefinitionLookup;
  links?: LinkedCardReader;
  jobInfo: JobInfo;
  priority: number;
  logWarn(message: string): void;
}): Promise<IndexVisitRenderResult> {
  let lastModified = fileRead.lastModified;
  if (lastModified == null) {
    logWarn(
      `${jobIdentity(jobInfo)} No lastModified date available for ${url.href}, using current time`,
    );
    lastModified = unixTime(Date.now());
  }
  let output = await producer.produce({
    url,
    realmURL,
    fileRead: { ...fileRead, lastModified },
    claimedAt,
    definitions,
    ...(links ? { links } : {}),
    jobInfo,
    priority,
  });
  return {
    ...output,
    localPath: fileRead.localPath,
    lastModified,
    resourceCreatedAt: fileRead.resourceCreatedAt,
    isModule: fileRead.isModule,
    parsedCardResource: fileRead.parsedCardResource,
    indexerVersion: producer.version,
  };
}

// The DB-bound half of a visit: route the merged render sub-results into the
// card/file indexers, which do the post-render bookkeeping (dependency-error
// propagation) and write the rows. Kept separate from `produceIndexVisit`
// so the index loop can overlap this visit's writes with the next visit's
// render.
export async function routeIndexVisitResult(
  result: IndexVisitRenderResult,
  { indexCardWithResult, indexFileWithResults }: RouteIndexVisitCallbacks,
): Promise<void> {
  let {
    localPath,
    lastModified,
    resourceCreatedAt,
    isModule,
    parsedCardResource,
    card,
    fileExtract,
    fileRender,
    pageUnusableError,
    diagnostics,
    indexerVersion,
  } = result;

  // Route card result when we parsed a card resource. If the visits
  // short-circuited (page-unusable/auth), the card sub-result may be
  // missing. In that case, synthesize an error RenderResponse from
  // pageUnusableError so the card entry still gets a proper error row
  // rather than being left stale — card indexing always runs for a parsed
  // card resource, independent of file-level outcomes.
  if (parsedCardResource) {
    let cardResult: NonNullable<RenderVisitResponse['card']> = card ?? {
      serialized: null,
      searchDoc: null,
      displayNames: null,
      deps: null,
      types: null,
      isolatedHTML: null,
      headHTML: null,
      atomHTML: null,
      embeddedHTML: null,
      fittedHTML: null,
      iconHTML: null,
      markdown: null,
      error: pageUnusableError ?? {
        type: 'instance-error',
        error: {
          message: 'prerenderVisit returned no card result for a card resource',
          status: 500,
          additionalErrors: null,
        },
      },
    };
    await indexCardWithResult({
      path: localPath,
      lastModified,
      resourceCreatedAt,
      resource: parsedCardResource,
      renderResult: cardResult,
      diagnostics,
      indexerVersion,
    });
  }

  // Route file extract + file render to the file indexer. When the page died
  // before the extract ran (a card render that timed out or crashed evicts the
  // tab, and the fused visit has no page left to extract on), the reason is the
  // page's error, so the file half records that error, markers included: a
  // render timeout is transient for the file as it is for the card, and a
  // genuine crash still errors with its own message. That crash is the card's,
  // not the file's: the file's bytes were never extracted, yet its row is in
  // error and `_indexing-errors` lists it until the card stops crashing. The
  // page's error names the card instance in its `id`; the file row's copy
  // drops it, so the error isn't read as the instance's. With no extract and
  // no page error the file indexer's own error-path handling runs on
  // undefined.
  let extractResult: RenderVisitResponse['fileExtract'] =
    fileExtract ??
    (pageUnusableError
      ? {
          id: pageUnusableError.error.id ?? localPath,
          nonce: '',
          status: 'error',
          searchDoc: null,
          deps: pageUnusableError.error.deps ?? [],
          error: {
            type: 'file-error',
            error: { ...pageUnusableError.error, id: undefined },
          },
        }
      : undefined);
  await indexFileWithResults({
    path: localPath,
    lastModified,
    resourceCreatedAt,
    hasModulePrerender: isModule,
    isCardInstance: Boolean(parsedCardResource),
    extractResult,
    renderResult: fileRender,
    diagnostics,
    indexerVersion,
  });
}

// Fold the pre-render + transport client overhead into the row's diagnostics
// blob, creating one if the render produced none. `bookkeeping` is filled in
// later by the card / file indexers, just before each row write, since it
// spans work that happens downstream of this merge.
function attachIndexVisitClientTimings(
  diagnostics: Diagnostics | undefined,
  timings: IndexVisitClientTimings,
  readSteps: IndexVisitReadTimings,
): Diagnostics | undefined {
  let measured = Object.entries(timings).filter(([, v]) => v !== undefined);
  let measuredReadSteps = Object.entries(readSteps).filter(
    ([, v]) => v !== undefined,
  );
  if (measured.length === 0 && measuredReadSteps.length === 0) {
    return diagnostics;
  }
  return {
    ...(diagnostics ?? {}),
    ...(measured.length > 0
      ? {
          indexVisitClientMs: {
            ...(diagnostics?.indexVisitClientMs ?? {}),
            ...Object.fromEntries(measured),
          },
        }
      : {}),
    ...(measuredReadSteps.length > 0
      ? { indexVisitReadMs: Object.fromEntries(measuredReadSteps) }
      : {}),
  };
}

// Reassemble the two visits' card sub-results into the single RenderResponse
// shape the card indexer consumes: the index visit supplies the search-doc
// side (meta fields + icon), the prerender-html visit supplies the html
// formats + markdown, and the runtime deps are the union of both visits'
// captures — the meta deps cover the search-doc walk, the html visit's
// cover what the format renders pulled in, and both edge sets must land on
// the row for invalidation to reach every dependent. When both visits error,
// they belong to one indexing job — the same index generation — so neither
// supersedes the other: keep the html visit's isolated-render-wrapped,
// card-facing message ("Encountered error rendering HTML for card: …") as the
// primary error and fold the index visit's dependency-error detail into its
// additionalErrors. A card whose computed throws fails serialization (index)
// and template render (html) alike; a card whose adopted module is missing
// carries its dependency chain on the index visit's error, which the html
// render path does not reconstruct. Whichever visit is the sole one to error
// is used as-is.
function mergeCardVisitResults(
  index: RenderResponse | undefined,
  html: RenderResponse | undefined,
): RenderResponse | undefined {
  if (!index && !html) {
    return undefined;
  }
  let error: RenderResponse['error'];
  if (index?.error && html?.error) {
    error = {
      ...html.error,
      // Both visits are the same indexing job → the same index generation.
      error: mergeErrorsByGeneration(html.error.error, 0, index.error.error, 0),
    };
  } else {
    error = index?.error ?? html?.error;
  }
  return {
    serialized: index?.serialized ?? null,
    searchDoc: index?.searchDoc ?? null,
    displayNames: index?.displayNames ?? null,
    types: index?.types ?? null,
    // From the index visit, the visit that produced `serialized` — the two have
    // to describe one read of the source or the pairing means nothing. The
    // prerender-html visit builds its own model from its own source read, and
    // that read is behind no document this row stores.
    sourceContentHash: index?.sourceContentHash ?? null,
    deps: mergeDeps(index?.deps ?? null, html?.deps ?? null),
    ...(index?.diagnostics ? { diagnostics: index.diagnostics } : {}),
    iconHTML: index?.iconHTML ?? null,
    isolatedHTML: html?.isolatedHTML ?? null,
    headHTML: html?.headHTML ?? null,
    atomHTML: html?.atomHTML ?? null,
    embeddedHTML: html?.embeddedHTML ?? null,
    fittedHTML: html?.fittedHTML ?? null,
    markdown: html?.markdown ?? null,
    ...(error ? { error } : {}),
  };
}

function mergeFileRenderVisitResults(
  index: FileRenderResponse | undefined,
  html: FileRenderResponse | undefined,
): FileRenderResponse | undefined {
  if (!index && !html) {
    return undefined;
  }
  let error = index?.error ?? html?.error;
  return {
    iconHTML: index?.iconHTML ?? null,
    isolatedHTML: html?.isolatedHTML ?? null,
    headHTML: html?.headHTML ?? null,
    atomHTML: html?.atomHTML ?? null,
    embeddedHTML: html?.embeddedHTML ?? null,
    fittedHTML: html?.fittedHTML ?? null,
    markdown: html?.markdown ?? null,
    ...(error ? { error } : {}),
  };
}

function mergeDeps(a: string[] | null, b: string[] | null): string[] | null {
  if (!a) {
    return b;
  }
  if (!b) {
    return a;
  }
  return [...new Set([...a, ...b])];
}

// A row is produced by two sequential visits, each reporting its own
// server-observed timings. Sum the timing fields so the persisted
// diagnostics still answer "how long did this row take to produce"; every
// other field prefers the index visit's value, with the html visit's
// surviving where the index visit has none (e.g. `renderStage` from a
// timed-out format render). The html visit's HTTP correlation id is kept
// under `prerenderHtmlRequestId` so operators can join logs for both.
function mergeVisitDiagnostics(
  index: Diagnostics | undefined,
  html: Diagnostics | undefined,
): Diagnostics | undefined {
  if (!index || !html) {
    return index ?? html;
  }
  let sum = (a?: number, b?: number) =>
    a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
  let merged: Diagnostics = { ...html, ...index };
  for (let key of [
    'launchMs',
    'renderElapsedMs',
    'totalElapsedMs',
    // Each visit's own unclaimed render time. Summed alongside
    // `renderElapsedMs` so the row's buckets still reconcile against it;
    // taking one visit's value would leave the other visit's plumbing
    // looking like measured step time.
    'unattributedMs',
    'postRenderResetMs',
  ] as const) {
    let total = sum(index[key], html[key]);
    if (total !== undefined) {
      merged[key] = total;
    }
  }
  if (index.waits || html.waits) {
    let waits: NonNullable<Diagnostics['waits']> = {};
    for (let key of [
      'semaphoreMs',
      'admissionMs',
      'tabQueueMs',
      'tabStartupMs',
      'tabProbeMs',
    ] as const) {
      let total = sum(index.waits?.[key], html.waits?.[key]);
      if (total !== undefined) {
        waits[key] = total;
      }
    }
    merged.waits = waits;
  }
  if (html.requestId && html.requestId !== merged.requestId) {
    merged.prerenderHtmlRequestId = html.requestId;
  }
  return merged;
}
