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
} from '../index.ts';
import { CardError, mergeErrorsByGeneration } from '../error.ts';
import { resolveFileDefCodeRef } from '../file-def-code-ref.ts';
import {
  readServedFile,
  type WrittenFileRereads,
} from './written-file-rereads.ts';

interface RenderFileForIndexingOptions {
  url: URL;
  realmURL: URL;
  ignoreMap: Map<string, Ignore>;
  realmPaths: RealmPaths;
  reader: Reader;
  batch: Batch;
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
  prerenderer: Prerenderer;
  // Present in an incremental pass: a read that finds no file is then retried
  // through the pass's re-read budget, for as long as the realm's record says
  // it just created the file, before the visit reports the file gone.
  writtenFileRereads?: WrittenFileRereads;
  consumeClearCacheForRender(): boolean;
  consumeResetStoreForRender(): boolean;
  logDebug(message: string): void;
  logInfo(message: string): void;
  logWarn(message: string): void;
}

// The tab-bound half of a visit: everything `renderFileForIndexing` produces
// from the file read + prerender round-trip(s), handed to
// `routeIndexVisitResult` for the DB-bound half (bookkeeping + row writes).
// Splitting the two lets the index loop keep the next visit's render in flight
// while this visit's writes drain — the tab is the scarce resource, and the
// writes/bookkeeping use only the worker + DB, so they ride in the shadow of a
// render that happens anyway.
export interface IndexVisitRenderResult {
  localPath: LocalPath;
  lastModified: number;
  resourceCreatedAt: number;
  // Recorded as the file-index row's `hasModulePrerender` hint.
  isModule: boolean;
  // Present when the file parsed as a card resource — drives the extra
  // `instance` row.
  parsedCardResource: LooseCardResource | undefined;
  // Merged card sub-result (search-doc side from the index visit, HTML side
  // from the prerender-html visit). Undefined when no visit produced one.
  card: RenderResponse | undefined;
  fileExtract: RenderVisitResponse['fileExtract'];
  fileRender: FileRenderResponse | undefined;
  // A page-unusable/auth short-circuit reported by either visit. Used to
  // synthesize a card error entry when a card resource produced no card
  // result.
  pageUnusableError: RenderVisitResponse['pageUnusableError'];
  // Timing / diagnostic payload flattened from the visits' `response.meta`
  // (server timings + host-side breadcrumbs + HTTP requestId). Persisted onto
  // `boxel_index.diagnostics` so operators can investigate slow renders after
  // the fact.
  diagnostics: Diagnostics | undefined;
}

interface RouteIndexVisitCallbacks {
  indexCardWithResult(args: {
    path: LocalPath;
    lastModified: number;
    resourceCreatedAt: number;
    resource: LooseCardResource;
    renderResult: NonNullable<RenderVisitResponse['card']>;
    diagnostics?: Diagnostics;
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
  }): Promise<void>;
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
// run on its own channel. This function touches only the reader + prerender
// tab (never the index tables), so the caller can start the next file's
// render before this one's row writes land. Returns `undefined` when the
// file is ignored or belongs to a different realm.
export async function renderFileForIndexing({
  url,
  realmURL,
  ignoreMap,
  realmPaths,
  reader,
  batch,
  jobInfo,
  jobPriority,
  auth,
  batchId,
  renderScopeRound,
  prerenderer,
  writtenFileRereads,
  consumeClearCacheForRender,
  consumeResetStoreForRender,
  logDebug,
  logInfo,
  logWarn,
}: RenderFileForIndexingOptions): Promise<IndexVisitRenderResult | undefined> {
  if (isIgnored(realmURL, ignoreMap, url)) {
    return undefined;
  }
  let start = Date.now();
  logDebug(`${jobIdentity(jobInfo)} begin visit of file ${url.href}`);
  // The spans of the pre-render read, each measured around its own work so
  // their sum against `readMs` tests the split (see IndexVisitReadTimings).
  let readSteps: IndexVisitReadTimings = {};
  // A zero-delay timer set as the read begins fires once the event loop is
  // free; how late it fires is the lag the read started under.
  let loopLagTimer = setTimeout(() => {
    readSteps.loopLag = Date.now() - start;
  }, 0);

  let localPath: string;
  try {
    localPath = realmPaths.local(url);
  } catch (_e) {
    logDebug(
      `${jobIdentity(jobInfo)} Visit of ${url.href} skipped (different realm than ${realmURL.href})`,
    );
    return undefined;
  }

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
  // The first read is timed on its own; anything after it is the re-reads
  // through a stale view of a just-written file.
  let firstReadEnd: number | undefined;
  let firstReadFound = false;
  let timedRead = async () => {
    if (firstReadEnd !== undefined) {
      return await readFile();
    }
    let readStart = Date.now();
    let read = await readFile();
    firstReadEnd = Date.now();
    firstReadFound = read.file !== undefined;
    readSteps.fileRead = firstReadEnd - readStart;
    readSteps.fetchHeaders = fetchTimings.headersMs;
    readSteps.fetchBody = fetchTimings.bodyMs;
    readSteps.fetchMetadata = fetchTimings.metadataMs;
    readSteps.fetches = fetchTimings.requests;
    return read;
  };
  let fileRef = writtenFileRereads
    ? await writtenFileRereads.readVisitedFile(timedRead, {
        recordedCreatedAt: () => batch.recordedCreatedAt(localPath),
        label: `${jobIdentity(jobInfo)} ${url.href}`,
        ifMissing: 'indexing it as removed',
        log: { info: logInfo, warn: logWarn },
      })
    : (await timedRead()).file;
  if (firstReadEnd !== undefined && !firstReadFound) {
    readSteps.reread = Date.now() - firstReadEnd;
  }
  if (!fileRef) {
    clearTimeout(loopLagTimer);
    let error = new CardError(`missing file ${url.href}`, { status: 404 });
    error.deps = [url.href];
    throw error;
  }

  let { content, lastModified } = fileRef;
  let createdAtStart = Date.now();
  let resourceCreatedAt = await batch.ensureFileCreatedAt(localPath);
  readSteps.createdAt = Date.now() - createdAtStart;
  let isModule = hasExecutableExtension(url.href);

  // Determine which passes are needed based on the file kind.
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

  if (lastModified == null) {
    logWarn(
      `${jobIdentity(jobInfo)} No lastModified date available for ${url.href}, using current time`,
    );
    lastModified = unixTime(Date.now());
  }

  let fileURL = url.href;
  let fileDefCodeRef = resolveFileDefCodeRef(new URL(fileURL));

  let clearCache = consumeClearCacheForRender();
  let resetStore = consumeResetStoreForRender();

  // The file-extract pass runs `FileDef.extractAttributes` in the prerenderer,
  // which otherwise buffers the entire file just to MD5 it and measure its
  // size. The realm already persisted both values at write time (computed over
  // the exact bytes it wrote, which is what the prerenderer would re-fetch), so
  // hand them through and let `extractAttributes` skip the buffer entirely.
  // Only forwarded when BOTH are present — `extractAttributes` re-reads the
  // stream unless it has the hash and the size — so a partial lookup buys
  // nothing. Absent values (pre-hashing files, no-op rewrites) fall back to the
  // prerenderer's own buffered read.
  let fileContentHash: string | undefined;
  let fileContentSize: number | undefined;
  let contentMetaStart = Date.now();
  if (needFileExtract) {
    let { contentHash, contentSize } = await batch.getContentMeta(localPath);
    if (contentHash !== undefined && contentSize !== undefined) {
      fileContentHash = contentHash;
      fileContentSize = contentSize;
    }
  }

  let prepStart = Date.now();
  readSteps.contentMeta = prepStart - contentMetaStart;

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

  // Everything up to here — the file read, parse, and file-metadata lookups —
  // is the visit's pre-render client overhead. The render round-trip and the
  // post-render bookkeeping are measured separately and persisted on the row's
  // diagnostics so the index job's between-render wall is attributable per row
  // (see IndexVisitClientTimings).
  let readEnd = Date.now();
  readSteps.prep = readEnd - prepStart;
  clearTimeout(loopLagTimer);
  let readMs = readEnd - start;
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
      renderRpc: Math.max(0, renderClientMs - serverRenderMs),
    },
    readSteps,
  );

  logDebug(
    `${jobIdentity(jobInfo)} completed render of file ${url.href} in ${Date.now() - start}ms`,
  );

  return {
    localPath,
    lastModified,
    resourceCreatedAt,
    isModule,
    parsedCardResource,
    card,
    fileExtract: indexResponse.fileExtract,
    fileRender: fileRenderResult,
    pageUnusableError,
    diagnostics,
  };
}

// The DB-bound half of a visit: route the merged render sub-results into the
// card/file indexers, which do the post-render bookkeeping (dependency-error
// propagation) and write the rows. Kept separate from `renderFileForIndexing`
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
