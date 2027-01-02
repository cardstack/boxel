import { isCardResource } from '../card-document-shape.ts';
import type { ResolvedCodeRef } from '../code-ref.ts';
import { computeContentHash } from '../content-hash.ts';
import type { DBAdapter } from '../db.ts';
import { isCardError } from '../error.ts';
import { dbAdapterQuerier } from '../expression.ts';
import { getFileMetaForPaths } from '../file-meta.ts';
import { PACKAGES_FAKE_ORIGIN } from '../host-package-names.ts';
import { internalKeyOf } from '../internal-key.ts';
import {
  baseRealm,
  DiskTimeoutError,
  RealmPaths,
  rri,
  verdictCoversRow,
  type JobInfo,
  type LooseCardResource,
  type NodeIndexVisitTimings,
  type Reader,
  type ReadFileTimings,
} from '../index.ts';
import {
  compareFileResults,
  compareIndexResults,
  supersedingCodes,
  type CompareIndexResultsOptions,
  type ComparedCardError,
  type ComparedCardResult,
  type IndexResultDifference,
  type IndexResultVerdict,
} from '../index-runner/compare-index-results.ts';
import type { IndexRunnerDependencyManager } from '../index-runner/dependency-resolver.ts';
import {
  withLinkedCardSnapshot,
  type ExpectedLinks,
  type LinkedCardReader,
} from '../index-runner/linked-card-reader.ts';
import {
  produceIndexVisit,
  readFileForIndexing,
  type IndexVisitFileRead,
  type IndexVisitRenderResult,
} from '../index-runner/visit-file.ts';
import type {
  NodeDefinitions,
  IndexedModule,
  ReadIndexedModules,
} from '../node-definitions/node-definitions.ts';
import type { FailedField } from '../node-indexer/computed-fields.ts';
import {
  ModuleGraph,
  schemaModulesOf,
  staticImportGraph,
  type CardSource,
} from '../node-indexer/index-deps.ts';
import {
  NodeIndexVisitProducer,
  type NodeIndexVisitOptions,
  type NodeIndexVisitOutput,
  type VisitDefinitions,
} from '../node-indexer/index-visit.ts';
import type { VirtualNetwork } from '../virtual-network.ts';
import {
  cardResultOf,
  committedDependencies,
  fileResultOf,
  readCommittedRows,
  readGenerations,
  readIndexedModules,
  readFileChars,
  rowsOfVisit,
  type CommittedIndexRow,
  type CommittedRows,
  type IndexRow,
  type RowType,
} from './index-rows.ts';

// What a process gives its Node index visits.
export type NodeVisitSettings = Pick<
  NodeIndexVisitOptions,
  'iconsURL' | 'fileSizeLimitBytes'
>;

// Why a check that isn't a match gave its verdict. A mismatch has the column of
// its first unexplained difference, or `failed-formula`. A superseded check
// whose differences all trace to one read has that read's
// allowed-difference code instead, and a rejected one can have what the Node
// producer can't extract from the file, such as `skill-tool-definitions`.
export type RowCheckReason =
  // The row was written again, or removed, during the check. The pass that did
  // it has a shadow job of its own.
  | 'row-moved'
  // The file isn't the one the row was built from.
  | 'file-moved'
  // The visit that wrote the row failed for a reason that wasn't the card's, so
  // the row is an older visit's.
  | 'older-row-kept'
  // A linked card's file isn't the one its row was built from.
  | 'linked-card-moved'
  // A linked card couldn't be read, which says nothing about the card.
  | 'linked-card-unread'
  // A module the card depends on isn't the one that was indexed.
  | 'module-moved'
  // A formula ran out of time.
  | 'evaluation-time'
  // A formula failed in Node, which gives its field `null`, and in the browser
  // failed the card.
  | 'failed-formula'
  // The Node indexer can't compute a type the card needs.
  | 'definition-rejected'
  // The documents of the file's rows are too long to compare in a worker's
  // memory.
  | 'row-too-large';

export interface RowCheck {
  url: string;
  verdict: IndexResultVerdict;
  reason: string | null;
  differences: IndexResultDifference[];
  // The rows the Node producer made, unless they matched.
  nodeRows: Partial<Record<RowType, IndexRow>> | null;
  // Of the committed row: the instance's, for a card.
  generation: number;
  passId: string | null;
  passCommittedAt: number | null;
  browserCostMs: number | null;
  nodeVisit: NodeIndexVisitTimings | null;
  // The formulas that failed, and the limit each went over, if that is why. No
  // message, since one can quote a value.
  failedFields: Omit<FailedField, 'error'>[];
  // The exported definitions the visit used.
  definitions: ResolvedCodeRef[];
  // The card's own type, or the file's when it isn't a card. Null when neither
  // the committed row nor the visit has one, and for two error rows that match.
  type: string | null;
}

export interface RowCheckContext {
  dbAdapter: DBAdapter;
  virtualNetwork: VirtualNetwork;
  realmURL: string;
  realmUserId: string;
  // Fetches as the realm's user.
  fetch: typeof globalThis.fetch;
  reader: Reader;
  // What `startReading` gave for these files, whose reads can be older than the
  // snapshot of the index.
  earlyReads?: EarlyReads;
  nodeDefinitions: NodeDefinitions;
  settings: NodeVisitSettings;
  jobInfo: JobInfo;
  // Called ahead of each file, and ends the run by answering false.
  beforeEach(): boolean;
  // Called when no file is left to read, with the comparing still to do.
  onFilesRead?(): void;
  logWarn(message: string, error?: unknown): void;
}

export interface RowsChecked {
  checks: RowCheck[];
  // How many files couldn't be checked, for a reason that says nothing about
  // them, such as a realm that didn't answer.
  failed: number;
}

type Outcome = Pick<RowCheck, 'verdict'> &
  Partial<Pick<RowCheck, 'reason' | 'differences' | 'nodeRows'>>;

// How many files are being read or are held for their visits, the one a visit
// is waiting for included. A read from a network volume takes several visits'
// time, so visits that each waited for their own would mostly wait. It is more
// than are read at once, so that a slow read finds others already made.
const READ_AHEAD = 24;

// How many of them are read before the first visit, which waits for one. A read
// has one file operation under way at a time, and a worker runs 12 at once
// (`fileOperationLimit` in the realm server's `limited-fs.ts`), so with more
// under way the first file's operations would wait behind other files'.
const FIRST_READS = 12;

// No read starts while those files hold this many bytes, so that large files
// don't fill the memory. A read under way counts the size the realm recorded
// for its file, or else the one in the file's row, or nothing without either.
const READ_AHEAD_BYTES = 32 * 1024 * 1024;

// How many modules are read at once to see whether they have moved.
const MODULES_READ_AT_ONCE = 6;

// Files checked against one snapshot of the index. The snapshot holds a
// transaction open, and what a check makes is held until all of them are
// compared.
const MAX_BATCH_FILES = 50;

// How long the documents of a batch's committed rows can be together. The Node
// rows are about as long again, and each is parsed, so this is about 80 MB of
// heap. A file whose rows are longer has a batch of its own.
const MAX_BATCH_CHARS = 4_000_000;

// The given files, in order, in batches for `checkRows` that each fit in memory.
// Rows can grow while a job runs, so they are measured only as it gets to them.
export async function* batchesToCheck(
  urls: readonly string[],
  { dbAdapter, realmURL }: Pick<RowCheckContext, 'dbAdapter' | 'realmURL'>,
): AsyncGenerator<string[], undefined> {
  for (let i = 0; i < urls.length; i += MAX_BATCH_FILES) {
    let files = urls.slice(i, i + MAX_BATCH_FILES);
    let sizes = await readFileChars(
      dbAdapterQuerier(dbAdapter),
      realmURL,
      files,
    );
    let batch: string[] = [];
    let batchChars = 0;
    for (let url of files) {
      let chars = sizes.get(url) ?? 0;
      if (batch.length > 0 && batchChars + chars > MAX_BATCH_CHARS) {
        yield batch;
        batch = [];
        batchChars = 0;
      }
      batch.push(url);
      batchChars += chars;
    }
    yield batch;
  }
  return undefined;
}

interface FileToVisit {
  url: URL;
  committed: CommittedRows;
}

// A failed read is a value, since nothing may be waiting for a read made ahead.
type VisitRead =
  | { fileRead: IndexVisitFileRead }
  // The check ended without a visit.
  | { outcome: Outcome }
  | { error: unknown };

interface Visited {
  url: URL;
  committed: CommittedRows;
  // Absent when the check ended before the visit.
  result?: IndexVisitRenderResult & NodeIndexVisitOutput;
  outcome?: Outcome;
}

interface EarlyRead {
  read: ReturnType<Reader['readFile']>;
  timings: ReadFileTimings;
}

// The reads made for a `checkRows` before it began.
export class EarlyReads {
  #reads: Map<string, EarlyRead>;

  constructor(reads: Map<string, EarlyRead>) {
    this.#reads = reads;
  }

  // Gives a file's read, once.
  take(url: string): EarlyRead | undefined {
    let read = this.#reads.get(url);
    this.#reads.delete(url);
    return read;
  }

  // Lets go at once of the files that aren't among `urls`, and settles when
  // their reads have ended. It throws when the disk didn't answer for one, which
  // fails a job (ADR 078 §1.4) whether or not it needs the file.
  async dropAllBut(urls: ReadonlySet<string>): Promise<void> {
    await Promise.all(
      [...this.#reads.keys()]
        .filter((url) => !urls.has(url))
        .map((url) =>
          this.take(url)!.read.then(
            () => {},
            (error) => {
              if (error instanceof DiskTimeoutError) {
                throw error;
              }
            },
          ),
        ),
    );
  }
}

// Starts reading the first of the files that a later `checkRows` is given. The
// files it reads are bounded as `readAhead` bounds them, by the sizes the realm
// recorded.
export async function startReading(
  urls: readonly string[],
  {
    dbAdapter,
    realmURL,
    reader,
  }: Pick<RowCheckContext, 'dbAdapter' | 'realmURL' | 'reader'>,
): Promise<EarlyReads> {
  let paths = new RealmPaths(new URL(realmURL));
  let first = urls
    .slice(0, FIRST_READS)
    .map((url) => ({ url, path: paths.local(new URL(url)) }));
  let recorded = await getFileMetaForPaths(
    dbAdapter,
    realmURL,
    first.map(({ path }) => path),
  );
  let reads = new Map<string, EarlyRead>();
  let bytes = 0;
  for (let { url, path } of first) {
    if (bytes >= READ_AHEAD_BYTES) {
      break;
    }
    bytes += recorded.get(path)?.contentSize ?? 0;
    let timings: ReadFileTimings = {
      requests: 0,
      headersMs: 0,
      bodyMs: 0,
      metadataMs: 0,
    };
    let read = reader.readFile(new URL(url), { timings });
    // What takes or drops it hears of it.
    read.catch(() => {});
    reads.set(url, { read, timings });
  }
  return new EarlyReads(reads);
}

// Visits each file with the Node producer and compares the rows it gives with
// the committed ones, reading the index from one snapshot, so that both were
// built from the same linked cards. It writes nothing. A file with no live row
// has no check.
//
// The files are all visited before any is compared: comparing reads linked
// cards and definitions too, which a later visit would find already read, and
// its timings would leave them out.
//
// Each file is read ahead of its visit. One that changes in between is visited
// as it was read, as one that changes after its visit is.
export async function checkRows(
  urls: readonly string[],
  context: RowCheckContext,
): Promise<RowsChecked> {
  let { dbAdapter, virtualNetwork, realmURL, realmUserId, fetch } = context;
  let failed = 0;
  let checks: RowCheck[] = [];
  if (urls.length === 0) {
    return { checks, failed };
  }
  await withLinkedCardSnapshot(
    {
      dbAdapter,
      virtualNetwork,
      realmURL: new URL(realmURL),
      realmUserId,
      fetch,
      reader: context.reader,
    },
    async ({ links, query, readAhead }) => {
      let committed = await readCommittedRows(query, realmURL, urls);
      let linksAhead = readAhead(expectedLinks(committed, virtualNetwork));
      let definitions = context.nodeDefinitions.definitionsFor(realmUserId, {
        readIndexed: (modules) => readIndexedModules(query, modules),
        // A file mostly depends on the modules it did when it was last indexed.
        expected: new Set(
          [...committed.values()]
            .flatMap(({ instance, file }) => [
              ...(instance?.deps ?? []),
              ...(file?.deps ?? []),
            ])
            .filter((dep) => !dep.endsWith('.json')),
        ),
      });
      try {
        let visitor = new RowVisitor(context, definitions, links);
        let comparer = new RowComparer(
          context,
          definitions,
          links,
          committedDependencies({
            querier: query,
            realmURL,
            virtualNetwork,
            readDefinitionCacheEntries: (moduleURLs) =>
              context.nodeDefinitions.cachedEntries(moduleURLs, realmURL),
            readNodeEntries: (moduleURLs, deadline) =>
              context.nodeDefinitions.entriesFor(
                moduleURLs,
                realmUserId,
                deadline,
              ),
          }),
          (modules) => readIndexedModules(query, modules),
          context.nodeDefinitions.definitionsFor(realmUserId).lookupModule,
        );
        let attempt = async <T>(url: string, run: () => Promise<T>) => {
          try {
            return await run();
          } catch (error) {
            // Every other file would wait for the same volume.
            if (error instanceof DiskTimeoutError) {
              throw error;
            }
            failed++;
            context.logWarn(`could not check ${url}`, error);
            return undefined;
          }
        };
        let visits: Visited[] = [];
        let files = urls.flatMap((url): FileToVisit[] => {
          let rows = committed.get(url);
          return rows ? [{ url: new URL(url), committed: rows }] : [];
        });
        let dropped = context.earlyReads?.dropAllBut(
          new Set(
            files
              .filter(({ committed }) => canReadEarly(committed))
              .map(({ url }) => url.href),
          ),
        );
        // Heard of once the files are visited.
        dropped?.catch(() => {});
        let claimRead = await visitor.readAhead(files);
        for (let file of files) {
          if (!context.beforeEach()) {
            return;
          }
          // Taken first, so that a row's cost has the work done for reads while
          // the loop yields and waits.
          let claimedAt = Date.now();
          // A read takes several turns of the event loop, and a visit that finds
          // all it needs in memory gives it none.
          await new Promise<void>((resolve) => setImmediate(resolve));
          let read = await claimRead();
          let visited = await attempt(file.url.href, () =>
            visitor.visit(file, read, claimedAt),
          );
          if (visited) {
            visits.push(visited);
          }
        }
        await dropped;
        await linksAhead.end();
        context.onFilesRead?.();
        for (let visited of visits) {
          if (!context.beforeEach()) {
            return;
          }
          let check = await attempt(visited.url.href, async () =>
            checkOf(
              visited,
              visited.outcome ?? (await comparer.compare(visited)),
            ),
          );
          if (check) {
            checks.push(check);
          }
        }
      } finally {
        definitions.close();
      }
    },
  );

  // Read outside the snapshot, after everything read for the checks.
  let generations = await readGenerations(
    dbAdapterQuerier(dbAdapter),
    realmURL,
    checks.map(({ url }) => url),
  );
  return {
    failed,
    checks: checks.map((check) => {
      let current =
        generations.get(`instance ${check.url}`) ??
        generations.get(`file ${check.url}`);
      return current === check.generation
        ? check
        : {
            ...check,
            verdict: 'superseded',
            reason: 'row-moved' satisfies RowCheckReason,
            differences: [],
            nodeRows: null,
          };
    }),
  };
}

// What visits are expected to read of the cards their files link to: mostly
// what the browser did when it last indexed them.
function expectedLinks(
  committed: ReadonlyMap<string, CommittedRows>,
  virtualNetwork: VirtualNetwork,
): ExpectedLinks {
  let linked = new Set<string>();
  let read = new Set<string>();
  for (let [url, { instance }] of committed) {
    let deps = new Set(instance?.deps);
    for (let dep of deps) {
      if (dep.endsWith('.json')) {
        read.add(dep);
      }
    }
    let { relationships } = (instance?.pristine_doc ??
      {}) as Partial<LooseCardResource>;
    for (let { links } of Object.values(relationships ?? {}).flat()) {
      let target: URL | undefined;
      try {
        target = links?.self
          ? virtualNetwork.resolveURL(links.self, url)
          : undefined;
      } catch {
        // It names no URL, which the card's own visit hears of.
      }
      if (target) {
        linked.add(target.href);
        // A file that was read is among the deps by its own URL.
        if (deps.has(virtualNetwork.unresolveURL(target.href))) {
          read.add(target.href);
        }
      }
    }
  }
  return { linked, read };
}

function checkOf(
  { url, committed, result }: Visited,
  { verdict, reason, differences, nodeRows }: Outcome,
): RowCheck {
  let row = (committed.instance ?? committed.file)!;
  let timedOut = result?.timedOut;
  return {
    url: url.href,
    verdict,
    reason: reason ?? null,
    differences: differences ?? [],
    nodeRows: nodeRows ?? null,
    generation: row.generation,
    passId: row.diagnostics?.passId ?? null,
    passCommittedAt: row.pass_committed_at,
    browserCostMs: row.diagnostics?.indexVisitClientMs?.indexVisit ?? null,
    nodeVisit: result?.diagnostics?.nodeVisit ?? null,
    failedFields: [
      ...(result?.failedFields ?? []).map(({ field, limit }) => ({
        field,
        ...(limit ? { limit } : {}),
      })),
      ...(timedOut
        ? [{ field: timedOut.field, limit: 'maxMillis' as const }]
        : []),
    ],
    definitions: result?.definitions ?? [],
    type: typeOf(row, verdict, result),
  };
}

// The type a check is of. The visit's goes first for an error row, which has no
// types when the browser never rendered the card, and otherwise those of the
// card's last good row, which can be of another type. Two error rows that match
// say nothing of how the type's rows compare, so that check is of none.
function typeOf(
  row: CommittedIndexRow,
  verdict: RowCheck['verdict'],
  result: Visited['result'],
): string | null {
  if (!row.has_error) {
    return row.types?.[0] ?? cardTypeOf(result) ?? null;
  }
  return verdict === 'match'
    ? null
    : (cardTypeOf(result) ?? row.types?.[0] ?? null);
}

// The type a visit found its card to have.
function cardTypeOf(result: Visited['result']): string | undefined {
  let ref = result?.parsedCardResource && result.definitions[0];
  return ref && internalKeyOf(ref);
}

function superseded(reason: RowCheckReason): Outcome {
  return { verdict: 'superseded', reason };
}

class RowVisitor {
  #context: RowCheckContext;
  #producer: NodeIndexVisitProducer;
  #links: LinkedCardReader;
  #realmPaths: RealmPaths;

  constructor(
    context: RowCheckContext,
    definitions: VisitDefinitions,
    links: LinkedCardReader,
  ) {
    let { virtualNetwork, nodeDefinitions, realmURL, settings } = context;
    this.#context = context;
    this.#links = links;
    this.#realmPaths = new RealmPaths(new URL(realmURL));
    this.#producer = new NodeIndexVisitProducer({
      ...settings,
      version: nodeDefinitions.indexerVersion,
      definitions,
      resolveURL: (reference, base) =>
        virtualNetwork.resolveURL(reference, base),
      unresolveURL: (url) => virtualNetwork.unresolveURL(url),
    });
  }

  // Gives what claims the files' reads, in order. The first claim starts the
  // reading, so that the work done for reads is in the cost of some file.
  async readAhead(
    files: readonly FileToVisit[],
  ): Promise<() => Promise<VisitRead>> {
    let { dbAdapter, realmURL } = this.#context;
    let recorded = await getFileMetaForPaths(
      dbAdapter,
      realmURL,
      files.map(({ url }) => this.#realmPaths.local(url)),
    );
    let reads: { read: Promise<VisitRead>; bytes: number }[] = [];
    let next = 0;
    let isStalled = false;
    let window = FIRST_READS;
    let fill = () => {
      while (
        !isStalled &&
        next < files.length &&
        reads.length < window &&
        reads.reduce((sum, { bytes }) => sum + bytes, 0) < READ_AHEAD_BYTES
      ) {
        let file = files[next++];
        let meta = recorded.get(this.#realmPaths.local(file.url));
        let entry = {
          read: this.#read(file, meta),
          bytes: meta?.contentSize ?? contentSizeOf(file.committed.file) ?? 0,
        };
        reads.push(entry);
        void entry.read.then((read) => {
          isStalled ||=
            'error' in read && read.error instanceof DiskTimeoutError;
          entry.bytes =
            'fileRead' in read ? read.fileRead.bytes!.byteLength : 0;
        });
      }
    };
    return async () => {
      fill();
      let read = await reads[0].read;
      reads.shift();
      window = READ_AHEAD;
      fill();
      return read;
    };
  }

  async #read(
    { url, committed: { instance, file } }: FileToVisit,
    recorded: { contentHash?: string; contentSize?: number } | undefined,
  ): Promise<VisitRead> {
    if (isOlderRowKept({ instance, file })) {
      return { outcome: superseded('older-row-kept') };
    }
    if (isTooLarge({ instance, file })) {
      return {
        outcome: {
          verdict: 'rejected',
          reason: 'row-too-large' satisfies RowCheckReason,
        },
      };
    }
    let { realmURL, reader, earlyReads, jobInfo } = this.#context;
    let early = earlyReads?.take(url.href);
    try {
      let fileRead = await readFileForIndexing({
        url,
        realmURL: new URL(realmURL),
        ignoreMap: new Map(),
        realmPaths: this.#realmPaths,
        reader: early
          ? {
              ...reader,
              async readFile(fileURL, opts) {
                let read = await early.read;
                if (!read) {
                  return await reader.readFile(fileURL, opts);
                }
                if (opts?.timings) {
                  Object.assign(opts.timings, early.timings);
                }
                return read;
              },
            }
          : reader,
        batch: {
          // The time the row has. A pass records one for a file that has none,
          // and a check writes nothing.
          ensureFileCreatedAt: async () =>
            (file?.resource_created_at ?? instance?.resource_created_at) || 0,
          // The record can be of a newer version than an early read is, so the
          // hash of one comes from its bytes.
          getContentMeta: async () => ({
            contentHash: early ? undefined : recorded?.contentHash,
            contentSize: early ? undefined : recorded?.contentSize,
          }),
          recordedCreatedAt: async () => undefined,
        },
        jobInfo,
        keepBytes: true,
        logDebug() {},
        logInfo() {},
        logWarn() {},
      });
      if (!fileRead || 'resumeRereads' in fileRead) {
        throw new Error('it is not a file of the realm');
      }
      let { lastModified } = fileRead;
      return [instance, file].some(
        (row) => row && !isBuiltFrom(row, lastModified),
      )
        ? { outcome: superseded('file-moved') }
        : { fileRead };
    } catch (error) {
      return isCardError(error) && error.status === 404
        ? { outcome: superseded('file-moved') }
        : { error };
    }
  }

  // `claimedAt` is when the visit began to wait for its read.
  async visit(
    { url, committed }: FileToVisit,
    read: VisitRead,
    claimedAt: number,
  ): Promise<Visited> {
    if ('error' in read) {
      throw read.error;
    }
    if ('outcome' in read) {
      return { url, committed, outcome: read.outcome };
    }
    let { fileRead } = read;
    let { realmURL, jobInfo, nodeDefinitions } = this.#context;
    let result = (await produceIndexVisit({
      producer: this.#producer,
      url,
      realmURL: new URL(realmURL),
      fileRead,
      claimedAt,
      definitions: nodeDefinitions.lookup,
      links: this.#links,
      jobInfo,
      priority: jobInfo.priority,
      logWarn() {},
    })) as IndexVisitRenderResult & NodeIndexVisitOutput;
    let outcome: Outcome | undefined;
    if (result.timedOut) {
      outcome = { verdict: 'timeout', reason: 'evaluation-time' };
    } else if (result.rejected) {
      outcome = { verdict: 'rejected', reason: 'definition-rejected' };
    } else if (result.supersededReads?.length) {
      outcome = superseded('linked-card-moved');
    } else if (result.failedReads?.length) {
      outcome = superseded('linked-card-unread');
    }
    return { url, committed, result, outcome };
  }
}

// Whether the visit that wrote a file's rows left an older visit's in place.
function isOlderRowKept({ instance, file }: CommittedRows): boolean {
  return (
    verdictCoversRow(instance?.diagnostics ?? undefined, 'instance') ||
    verdictCoversRow(file?.diagnostics ?? undefined, 'file')
  );
}

function isTooLarge({ instance, file }: CommittedRows): boolean {
  return Boolean(instance?.is_too_large || file?.is_too_large);
}

// Whether a read from before a file's rows were can be used. An error row
// doesn't say which version of the file it was built from (`isBuiltFrom`), so
// such a read can't be told apart.
function canReadEarly(rows: CommittedRows): boolean {
  return (
    !isOlderRowKept(rows) &&
    !isTooLarge(rows) &&
    !rows.instance?.has_error &&
    !rows.file?.has_error
  );
}

// Whether a file modified at a time is the one a row was built from.
function isBuiltFrom(
  row: CommittedIndexRow,
  lastModified: number | undefined,
): boolean {
  if (lastModified === undefined) {
    return true;
  }
  if (!row.has_error) {
    return row.last_modified === lastModified;
  }
  // An error row doesn't say what file it came from, only when. Modified times
  // are in whole seconds. A visit that failed outright has no start.
  let { visitStartedAt, indexedAt } = row.diagnostics ?? {};
  let builtAt = visitStartedAt ?? indexedAt;
  return builtAt === undefined || lastModified <= builtAt / 1000;
}

// The hash of the file a row was built from. An error row keeps an older one's.
function contentHashOf(
  row: Pick<IndexRow, 'has_error' | 'search_doc'> | undefined,
): unknown {
  let searchDoc = row?.search_doc as { contentHash?: string } | null;
  return row?.has_error ? undefined : searchDoc?.contentHash;
}

// The size of the file a row was built from, when its extract has one.
function contentSizeOf(row: CommittedIndexRow | undefined): number | undefined {
  return (row?.search_doc as { contentSize?: number } | null | undefined)
    ?.contentSize;
}

class RowComparer {
  #context: RowCheckContext;
  #definitions: VisitDefinitions;
  #links: LinkedCardReader;
  #dependencyResolver: IndexRunnerDependencyManager;
  #readIndexed: ReadIndexedModules;
  // Reads a module's file as it is now.
  #readModule: VisitDefinitions['lookupModule'];
  #graph: ModuleGraph;
  // What has become of the indexed modules it asked about, by URL. Undefined
  // for one the index doesn't settle.
  #indexedModules = new Map<
    string,
    Promise<'same' | 'moved' | 'missing' | undefined>
  >();

  constructor(
    context: RowCheckContext,
    definitions: VisitDefinitions,
    links: LinkedCardReader,
    dependencyResolver: IndexRunnerDependencyManager,
    readIndexed: ReadIndexedModules,
    readModule: VisitDefinitions['lookupModule'],
  ) {
    this.#context = context;
    this.#definitions = definitions;
    this.#links = links;
    this.#dependencyResolver = dependencyResolver;
    this.#readIndexed = readIndexed;
    this.#readModule = readModule;
    this.#graph = new ModuleGraph({
      ...definitions,
      iconsURL: context.settings.iconsURL,
    });
  }

  async compare({ url, committed, result }: Visited): Promise<Outcome> {
    if (!result) {
      throw new Error('it was not visited');
    }
    let { virtualNetwork, realmURL, jobInfo } = this.#context;
    let nodeRows = await rowsOfVisit(url, result, {
      realmURL: new URL(realmURL),
      jobInfo,
      virtualNetwork,
      dependencyResolver: this.#dependencyResolver,
    });
    let outcome = await this.#compareRows(committed, nodeRows, result);
    if (
      (outcome.verdict === 'match' || outcome.verdict === 'mismatch') &&
      (await this.#hasMovedModule(nodeRows, outcome.verdict))
    ) {
      return superseded('module-moved');
    }
    return outcome.verdict === 'match' ? outcome : { ...outcome, nodeRows };
  }

  async #compareRows(
    committed: CommittedRows,
    nodeRows: Partial<Record<RowType, IndexRow>>,
    result: IndexVisitRenderResult & NodeIndexVisitOutput,
  ): Promise<Outcome> {
    let { virtualNetwork } = this.#context;
    let verdict: IndexResultVerdict = 'match';
    let differences: IndexResultDifference[] = [];
    // A file written twice in a second can keep its modified time.
    let [browserHash, nodeHash] = [committed.file, nodeRows.file].map(
      contentHashOf,
    );
    if (browserHash && nodeHash && browserHash !== nodeHash) {
      return superseded('file-moved');
    }
    if (committed.instance && nodeRows.instance) {
      let { diagnostics, generation } = committed.instance;
      let browser = {
        ...cardResultOf(committed.instance, virtualNetwork),
        visitStartedAt: diagnostics?.visitStartedAt,
        indexedAt: diagnostics?.indexedAt,
        generation,
      };
      let node = cardResultOf(nodeRows.instance, virtualNetwork);
      ({ verdict, differences } = compareIndexResults(
        browser,
        { ...factsOf(result), ...node },
        await this.#optionsFor(browser.deps, node, result),
      ));
    } else if (committed.instance || nodeRows.instance) {
      verdict = 'mismatch';
      differences = [{ column: 'pristine_doc', path: '' }];
    }
    if (verdict === 'superseded') {
      let code = differences.find(({ code }) =>
        supersedingCodes.has(code),
      )?.code;
      return { verdict, differences, reason: code ?? 'file-moved' };
    }

    let [browserFile, nodeFile] = [committed.file, nodeRows.file].map(
      (row) => row && fileResultOf(row, virtualNetwork),
    );
    let fileDifferences = compareFileResults(browserFile, nodeFile);
    if (fileDifferences.length > 0) {
      if (!result.fileRejected) {
        verdict = 'mismatch';
        differences = [...differences, ...fileDifferences];
      } else if (verdict === 'match') {
        let [reason] = result.fileRejected.reasons;
        return { verdict: 'rejected', reason, differences };
      }
    }
    if (verdict !== 'mismatch') {
      return { verdict, differences };
    }
    let { column } = differences.find(({ code }) => !code)!;
    let isFailedFormula =
      column === 'error_doc' &&
      committed.instance?.has_error &&
      !nodeRows.instance?.has_error &&
      result.failedFields?.length;
    return {
      verdict,
      differences,
      reason: isFailedFormula ? 'failed-formula' : column,
    };
  }

  async #optionsFor(
    browserDeps: readonly string[],
    { deps: nodeDeps, kind }: ComparedCardResult | ComparedCardError,
    result: IndexVisitRenderResult & NodeIndexVisitOutput,
  ): Promise<CompareIndexResultsOptions> {
    let { virtualNetwork } = this.#context;
    let { sources, linked, files } = await this.#cardsReachedBy(
      result,
      nodeDeps,
    );
    let staticGraph = new Set([
      ...(await staticImportGraph([...sources, ...linked], files, this.#graph)),
      // Its modules are all in the graph already, but for those of a card whose
      // file has changed since the visit read it.
      ...(result.renderEdgeModules ?? []),
    ]);
    // An error row has no values, so nothing in it comes from a linked card.
    let schema = await schemaModulesOf(
      kind === 'error' ? sources.slice(0, 1) : sources,
      this.#graph,
    );
    let modules = new Set([...staticGraph, ...schema]);
    let elsewhere: string[] = [];
    for (let dep of browserDeps) {
      if (modules.has(dep) || dep.endsWith('.json') || files.includes(dep)) {
        continue;
      }
      // A card in another realm is spelled as a module is.
      let found = await this.#definitions.lookupModule(rri(dep));
      if (found === 'non-realm') {
        elsewhere.push(dep);
      } else if (found !== 'missing') {
        modules.add(dep);
      }
    }
    // What no realm here serves can be a package's module, or a file that a
    // linked card links to.
    if (elsewhere.length > 0) {
      let imported = await this.#graph.importedModules(modules);
      for (let dep of elsewhere) {
        if (await this.#isPackageModule(dep, imported)) {
          modules.add(dep);
        }
      }
    }
    return {
      staticImportGraph: staticGraph,
      isSchemaModule: (dep) => schema.has(dep),
      isModule: (dep) => modules.has(dep),
      unresolveURL: (url) => virtualNetwork.unresolveURL(url),
      depFormsForReference: (reference) => {
        let target = virtualNetwork.unresolveURL(reference);
        return [target, `${target}.json`];
      },
    };
  }

  // Whether a dep that no realm here serves is a module of a package. The Node
  // indexer doesn't read packages, so it knows one by its server: the host's, or
  // one that a module among the `imported` comes from.
  async #isPackageModule(
    dep: string,
    imported: ReadonlySet<string>,
  ): Promise<boolean> {
    // The host provides a package named without a URL.
    if (!URL.canParse(dep)) {
      return true;
    }
    let { origin } = new URL(dep);
    let isFromOrigin = (url: string) =>
      URL.canParse(url) && new URL(url).origin === origin;
    if (
      [PACKAGES_FAKE_ORIGIN, this.#context.settings.iconsURL].some(isFromOrigin)
    ) {
      return true;
    }
    for (let module of imported) {
      if (
        isFromOrigin(module) &&
        (await this.#definitions.lookupModule(rri(module))) === 'non-realm'
      ) {
        return true;
      }
    }
    return false;
  }

  // The card with those whose stored fields its row was read from, the others
  // it links to, and the files among the targets of its links.
  async #cardsReachedBy(
    { fileExtract, parsedCardResource }: IndexVisitRenderResult,
    nodeDeps: readonly string[],
  ): Promise<{ sources: CardSource[]; linked: CardSource[]; files: string[] }> {
    let { virtualNetwork } = this.#context;
    if (!parsedCardResource) {
      return { sources: [], linked: [], files: [] };
    }
    let lookupDefinition: CardSource['lookupDefinition'] = async (codeRef) => {
      let read = await this.#definitions.lookup(codeRef);
      if ('error' in read) {
        throw new Error(read.error.message);
      }
      if ('unsupported' in read) {
        throw new Error(read.unsupported);
      }
      return read.definition;
    };
    let sourceOf = (id: string, resource: LooseCardResource): CardSource => ({
      id: rri(virtualNetwork.unresolveURL(id.replace(/\.json$/, ''))),
      resource,
      lookupDefinition,
    });
    let cardURL = fileExtract!.id;
    let sources = [sourceOf(cardURL, parsedCardResource)];
    let linked: CardSource[] = [];
    let files: string[] = [];
    let read = new Set(nodeDeps);
    let targets = new Set(
      Object.values(parsedCardResource.relationships ?? {})
        .flat()
        .flatMap(({ links }) => {
          let url =
            links?.self && virtualNetwork.resolveURL(links.self, cardURL);
          return url ? [virtualNetwork.unresolveURL(url.href)] : [];
        }),
    );
    for (let dep of nodeDeps) {
      if (dep.endsWith('.json')) {
        targets.add(rri(dep.replace(/\.json$/, '')));
      }
    }
    for (let target of targets) {
      let card = await this.#links.read(target);
      if (card.status !== 'found') {
        files.push(target);
        continue;
      }
      let resource: unknown;
      try {
        resource = JSON.parse(card.content).data;
      } catch {
        continue;
      }
      if (isCardResource(resource)) {
        let isRead = read.has(`${target.replace(/\.json$/, '')}.json`);
        (isRead ? sources : linked).push(
          sourceOf(target, resource as LooseCardResource),
        );
      }
    }
    return { sources, linked, files };
  }

  // Whether a module the Node rows depend on differs from the one its realm has
  // indexed. The browser's row was built from modules as they were, and the Node
  // indexer can build a definition from one that has been edited since. An edited
  // module's cards are indexed again by the pass that indexes the edit.
  //
  // Rows can match all the same: a card's `deps` come from the indexed version
  // of a module when the process has parsed it, whatever its definition was
  // built from. For a match, the base realm's modules aren't asked about, since
  // they change only with a deploy. Nor does a missing module count for two
  // error rows that match: one in a realm the owner can't read is always missing
  // to the Node indexer, and leaves the card without its definition.
  async #hasMovedModule(
    nodeRows: Partial<Record<RowType, IndexRow>>,
    verdict: 'match' | 'mismatch',
  ): Promise<boolean> {
    let { virtualNetwork } = this.#context;
    let byURL = new Map<string, string>();
    for (let dep of Object.values(nodeRows).flatMap(({ deps }) => deps ?? [])) {
      if (
        dep.endsWith('.json') ||
        (verdict === 'match' && baseRealm.inRealm(rri(dep)))
      ) {
        continue;
      }
      try {
        let url = virtualNetwork.toURL(dep);
        byURL.set(
          (virtualNetwork.mapURL(url, 'real-to-virtual') ?? url).href,
          dep,
        );
      } catch {
        // A package's module, which no realm holds.
      }
    }
    await this.#askAbout(byURL);
    let canBeMissing = verdict === 'match' && nodeRows.instance?.has_error;
    for (let url of byURL.keys()) {
      let state = await this.#indexedModules.get(url);
      if (state === 'moved' || (state === 'missing' && !canBeMissing)) {
        return true;
      }
    }
    return false;
  }

  // Reads each module once, however many rows depend on it, but for a read that
  // failed.
  async #askAbout(byURL: ReadonlyMap<string, string>): Promise<void> {
    let unasked = [...byURL.keys()].filter(
      (url) => !this.#indexedModules.has(url),
    );
    if (unasked.length === 0) {
      return;
    }
    let indexed = await this.#readIndexed(unasked);
    for (let i = 0; i < unasked.length; i += MODULES_READ_AT_ONCE) {
      await Promise.all(
        unasked.slice(i, i + MODULES_READ_AT_ONCE).map((url) => {
          let state = this.#stateOf(byURL.get(url)!, indexed.get(url));
          this.#indexedModules.set(url, state);
          state.catch(() => this.#indexedModules.delete(url));
          return state;
        }),
      );
    }
  }

  async #stateOf(
    dep: string,
    files: IndexedModule[] | undefined,
  ): Promise<'same' | 'moved' | 'missing' | undefined> {
    if (!files || files.some(({ contentHash }) => contentHash === null)) {
      return undefined;
    }
    // Naming the only file spares looking for its extension.
    let found = await this.#readModule(
      rri(files.length === 1 ? files[0].url : dep),
    );
    if (typeof found === 'string') {
      return found === 'missing' ? 'missing' : undefined;
    }
    let contentHash = computeContentHash(found.source);
    return files.some((file) => file.contentHash === contentHash)
      ? 'same'
      : 'moved';
  }
}

// What the comparison takes from the visit beside the rows.
function factsOf({
  renderEdgeModules,
  nulledFields,
  undefinedReads,
  offSnapshotReads,
  crossRealmReads,
  sameRealmReads,
  unreadableUnderPolicyReads,
  errorRowReads,
  linkChecks,
  unexpandedLinks,
}: NodeIndexVisitOutput) {
  return {
    renderEdgeModules,
    nulledFields,
    undefinedReads,
    offSnapshotReads,
    crossRealmReads,
    sameRealmReads,
    unreadableUnderPolicyReads,
    errorRowReads,
    linkChecks,
    unexpandedLinks,
  };
}
