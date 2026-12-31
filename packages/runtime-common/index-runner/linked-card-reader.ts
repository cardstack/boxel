import { SupportedMimeType } from '../supported-mime-type.ts';
import type { DBAdapter } from '../db.ts';
import {
  dbAdapterQuerier,
  param,
  type Expression,
  type Querier,
} from '../expression.ts';
import { computeContentHash } from '../content-hash.ts';
import { isCardResource } from '../card-document-shape.ts';
import type { SerializedError } from '../error.ts';
import { RealmPaths } from '../paths.ts';
import type { VirtualNetwork } from '../virtual-network.ts';
import { DiskTimeoutError, type Reader } from '../worker.ts';
import type { WrittenFileRereads } from './written-file-rereads.ts';

// Linked-card reads for a Node index visit. There are two readers, which
// differ in the view of the index they read:
//
// - `withLinkedCardSnapshot`, for a visit compared with the browser's row,
//   reads one committed snapshot.
// - `linkedCardsForPass`, for a visit whose row an index pass writes, reads
//   what that pass has staged and, for the rest, the index as it is.
//
// Both read as the indexing realm's own identity, never as the card's author:
// a target in a realm that identity can't read is a broken link, as it is for
// the browser index visit. A target in a realm this server doesn't serve has no
// row here, so it is read over HTTP and recorded as an off-snapshot read. And
// both take a target's stored fields from its file, never from `pristine_doc`,
// which writes `null` for a field the file leaves out.
//
// The snapshot gives a visit exactly the inputs the browser's row was built
// from. A pass commits every row it writes at once, and usually re-indexes a
// card in the same commit as anything in its realm it read. It doesn't always:
// a pass whose commit keeps meeting peer commits gives up after a few rounds,
// commits with some rows still stale and leaves them to a follow-up job. And a
// pass never re-indexes another realm. So the reader says when each target it
// read from the index was written: its commit time, and also its generation
// for a target in the indexing realm (`sameRealmReads`, beside
// `crossRealmReads` for one in another realm).
//
// `withLinkedCardSnapshot` opens one read-only, repeatable-read transaction
// and hands its callback a reader whose every database read runs inside it,
// so every target, in this realm or another realm on this server, is read as
// of the same commit. It says `superseded` when a target's file no longer holds
// the bytes the target's committed row was built from.
//
// A live pass can run for minutes, so its reader holds no transaction and no
// connection between reads, and a file ahead of its row is normal there, so it
// never says `superseded`. A target in the pass's own realm reads as:
//
// - what the row this pass staged for it says, live or broken;
// - what its file says, when the pass is to visit it and has staged no live row
//   for it: found when the file is a card, whatever the committed row holds,
//   and missing otherwise. A visit writes a row for such a file and no other,
//   so a target exists before its visit exactly when it does after;
// - missing, when the pass has staged its deletion;
// - what its committed row says, when the pass doesn't touch it.
//
// Another realm's targets read from their committed rows as they are at the
// read. Peers of the pass can commit between two reads. The pass finds those
// that matter when it commits, and visits their dependents again through a new
// reader, since a reader keeps its answers.

export type LinkedCardSnapshotRead =
  // The target's file bytes. `sourceContentHash` and `types` are its
  // committed row's; both are null for an off-snapshot read, which has no
  // row, and in a live pass, whose files can be ahead of their rows.
  | {
      status: 'found';
      fileURL: string;
      content: string;
      sourceContentHash: string | null;
      types: string[] | null;
      offSnapshot: boolean;
    }
  // No live instance row, or no file on another server.
  | { status: 'not-found' }
  // A broken link of kind `error`: the target's row is an error row
  // (`error-row`, with its error), the target's realm is archived, which
  // answers 403 (`archived`), the indexing realm's identity can't read the
  // target (`unreadable`), or the read failed for another reason, an id that
  // resolves to no URL included (`read-failed`).
  //
  // `unreadable-under-policy` is `unreadable` in a realm whose config names
  // an operation-permission policy. The browser's tab asks such a realm
  // anonymously, and a policy can open a card to anonymous callers, so the
  // browser may have read a target the reader refuses; a comparison sets
  // these aside rather than counting them as mismatches.
  | {
      status: 'error';
      reason:
        | 'error-row'
        | 'archived'
        | 'unreadable'
        | 'unreadable-under-policy'
        | 'read-failed';
      error?: SerializedError;
    }
  // The target's file no longer holds the bytes its committed row was built
  // from, so the browser never saw what a read now would. The caller skips
  // the URL rather than comparing it. Only a snapshot's reader says so.
  | {
      status: 'superseded';
      fileURL: string;
      fileContentHash: string | null;
      rowContentHash: string | null;
    };

export interface LinkedCardReader {
  // `id` is a card id in either spelling a card stores, a URL or a
  // registered prefix such as `@cardstack/base/`, with or without its
  // `.json` extension.
  read(id: string): Promise<LinkedCardSnapshotRead>;
  // A linked file's metadata document, which describes the file as its index
  // row does. Its committed row is read inside the snapshot and recorded as a
  // card's is, and the document itself is fetched over HTTP, as the browser's
  // index visit reads it. `id` is the file's URL or prefix-form identifier.
  readFile(id: string): Promise<LinkedFileRead>;
  // The realm that holds a card the reader has read, or the indexed card
  // itself. Undefined when that can't be told: for a card on another server
  // whose answer didn't say.
  realmOf(id: string): Promise<string | undefined>;
  // Whether links to cards and files are broken, in the order given, for links
  // whose targets the row takes no value from. It reads the targets' committed
  // rows, those of one realm together, and not their files, except for a target
  // on another server, which has no row here. The targets aren't recorded in
  // the lists below, which set aside a whole comparison: the row takes only
  // the status from them, so each answer says what it was read from instead.
  linkStatuses(targets: readonly LinkTarget[]): Promise<LinkCheck[]>;
  // The ids read over HTTP from another server, outside the snapshot, in
  // the order first read. A difference that traces to one is `superseded`.
  readonly offSnapshotReads: readonly string[];
  // The ids read from the committed rows of another realm on this server,
  // whatever they held, in the order first read. They are inside the
  // snapshot, but a pass re-indexes only its own realm, so the linking card's
  // row may have been built from an older row of one of them.
  //
  // `writtenAt` says when the target's row, live or deleted, became visible
  // to other realms, in epoch milliseconds on the workers' clock: its pass's
  // `realm_index_commits.committed_at`, or the row's `indexed_at` once the
  // ledger has pruned that commit. A target written after the linking row's
  // visit (its `diagnostics.indexedAt`, which a render-only restamp doesn't
  // move) may differ from what that visit read. Null when the target has no
  // row at all, so no older row of it could have been read either.
  readonly crossRealmReads: readonly CrossRealmRead[];
  // The ids read from the committed rows of the indexing realm, whatever they
  // held, in the order first read, each with its row's generation and
  // `writtenAt` (as for `crossRealmReads`), live or deleted. Both are null
  // when the target has no row at all.
  //
  // A pass that gives up on its commit leaves two kinds of stale row. A card
  // outside the pass that read a target the pass re-indexed (`extend`) has a
  // generation below that target's. A card the pass visited before a peer
  // committed one of its targets (`revisit`) is committed after the peer,
  // with the pass's own, higher generation. So the linking card's row may
  // have been built from an older row of a target whose generation is above
  // its own, or whose generation differs from its own and whose `writtenAt`
  // is after the card's visit (its `diagnostics.indexedAt`). Rows committed
  // together share a generation, which is why the second test needs it.
  readonly sameRealmReads: readonly SameRealmRead[];
}

// `content` is the file-meta document's JSON. A file that has no live row, or
// no file on another server, is `not-found`, and an error is one a card read
// would give for the same row or realm.
export type LinkedFileRead =
  | { status: 'found'; fileURL: string; content: string }
  | { status: 'not-found' }
  | Extract<LinkedCardSnapshotRead, { status: 'error' }>;

export interface LinkTarget {
  // The target's URL or prefix-form identifier.
  id: string;
  kind: 'card' | 'file';
}

// `error` is a broken link of that kind, for any of the reasons a read gives.
export type LinkStatus = 'found' | 'not-found' | 'error';

export interface LinkCheck {
  status: LinkStatus;
  // Why the status is `error`, as a read gives it.
  reason?: Extract<LinkedCardSnapshotRead, { status: 'error' }>['reason'];
  // The target's committed row, live or deleted, as `sameRealmReads` and
  // `crossRealmReads` describe one. Absent when it has none, and in a live pass
  // when the status came from what the pass staged or from the target's file.
  row?: {
    inIndexingRealm: boolean;
    generation: number | null;
    writtenAt: number | null;
  };
  // Whether the status came from another server.
  offSnapshot?: true;
}

interface CommittedRow {
  url: string;
  source_content_hash: string | null;
  types: string[] | null;
  has_error: boolean | null;
  error_doc: SerializedError | null;
  is_deleted: boolean | null;
  generation: string | number | null;
  indexed_at: string | number | null;
  committed_at: string | number | null;
}

export interface SameRealmRead {
  id: string;
  generation: number | null;
  writtenAt: number | null;
}

export interface CrossRealmRead {
  id: string;
  writtenAt: number | null;
}

export interface LinkedCardSnapshot {
  links: LinkedCardReader;
  // The snapshot's own querier, so definition lookups read the same commit.
  query: Querier;
  // Starts reading what a run of visits is expected to need of its links, so
  // that they don't each ask for their own. It changes no answer and records no
  // read: what isn't among `expected` is read when a visit reaches it, and what
  // no visit reaches is let go.
  readAhead(expected: ExpectedLinks): LinksReadAhead;
}

export interface ExpectedLinks {
  // The targets of links, whose rows say whether each is broken.
  linked: Iterable<string>;
  // The cards and files the visits are expected to read.
  read: Iterable<string>;
}

export interface LinksReadAhead {
  // Starts no more reads, and settles when those under way have ended. It
  // rejects when the disk didn't answer for one, which fails a job (ADR 078
  // §1.4) whether or not a visit needed the file.
  end(): Promise<void>;
}

export interface LinkedCardReaderOptions {
  dbAdapter: DBAdapter;
  // Resolves a card id to the URL it is served at, and maps a served URL to
  // the spelling its realm is registered under, which keys its permission
  // and index rows (the base realm's are keyed by its alias, for one).
  virtualNetwork: VirtualNetwork;
  // The realm being indexed, whose own files are always readable.
  realmURL: URL;
  // The indexing realm's matrix user id, whose permission rows decide which
  // other realms on this server it can read.
  realmUserId: string;
  // Fetches files as the indexing realm's identity, for the bytes of every
  // target and for targets on another server.
  fetch: typeof globalThis.fetch;
  // Reads the indexing realm's own files, in place of `fetch`, for the cards a
  // snapshot's reader is asked for. It can read them from disk, which is only
  // for that realm (ADR 078 §1.1).
  reader?: Reader;
  // How long one file fetch may take before the target reads as
  // `read-failed`. A snapshot holds a pooled connection in an open
  // transaction while it waits.
  fetchTimeoutMs?: number;
}

// What a live pass's reader needs to know of the pass. It describes one round
// of visits: the pass's own, or one of those it makes after a peer's commit.
export interface LivePass {
  // `Batch.stagingId`, which keeps another pass's staged rows out of view.
  stagingId: string;
  // The URLs of the files this round visits, whether or not it has yet. It
  // leaves out files the realm ignores, which never get a row, and files the
  // pass was told were deleted.
  visits: ReadonlySet<string>;
  // Resolves once `boxel_index_pending` holds every row that a visit which has
  // ended produced for these files. Such a row can still be in the batch's
  // write buffer (`Batch.flushRowsOf`) or on its way there, since a pass
  // starts a visit while it writes the rows of the one before. Without the
  // wait, whether a target that failed reads as broken would depend on timing.
  whenStaged(urls: string[]): Promise<void>;
  // Re-reads of a file in the pass's realm that reads as missing although the
  // realm just created it, through the budget the pass's own visits share.
  // `recordedCreatedAt` is `Batch.recordedCreatedAt`, by the file's URL.
  rereads?: {
    budget: WrittenFileRereads;
    recordedCreatedAt(fileURL: string): Promise<number | undefined>;
  };
}

const DEFAULT_FETCH_TIMEOUT_MS = 30_000;

// How many files the reader fetches from other servers at once.
const OFF_SERVER_FETCHES = 10;

// How long a live pass's reader leaves alone a server that gave no answer, in
// fetch timeouts. At two, a server that stays down takes at most a third of the
// time.
const SILENT_ORIGIN_TIMEOUTS = 2;

// How many links' rows one query looks for. A card's URL is bound twice, and
// SQLite takes about 1000 parameters.
const LINKS_PER_QUERY = 400;

// How many linked cards and files a snapshot reads ahead at once, beside the
// files it visits.
const FILES_READ_AHEAD = 4;

// It starts no more once those it has read hold this many bytes, since they are
// all held until the snapshot ends. The reads under way then can go past it.
const FILES_AHEAD_BYTES = 16 * 1024 * 1024;

// The reader for the visits of one round of a live index pass. Each read takes
// a connection only while its queries run. A new round needs a new reader: this
// one keeps the answers it gave before the peer's commit.
export function linkedCardsForPass({
  dbAdapter,
  pass,
  ...options
}: LinkedCardReaderOptions & { pass: LivePass }): LinkedCardReader {
  return new IndexLinkedCardReader(dbAdapterQuerier(dbAdapter), options, pass);
}

// The snapshot holds one pooled connection in an open transaction until `fn`
// returns, so `fn` should do only the visit's reads and evaluation.
export async function withLinkedCardSnapshot<T>(
  { dbAdapter, ...options }: LinkedCardReaderOptions,
  fn: (snapshot: LinkedCardSnapshot) => Promise<T>,
): Promise<T> {
  return await dbAdapter.withTransaction(
    async (txQuerier) => {
      // Postgres takes a repeatable-read snapshot at the transaction's first
      // query, so this must run before any read. SQLite has no snapshot to
      // take: its one shared connection sees, inside this transaction, every
      // write made on it while `fn` runs.
      if (dbAdapter.kind === 'pg') {
        await txQuerier([
          'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY',
        ]);
      }
      let links = new IndexLinkedCardReader(txQuerier, options);
      try {
        return await fn({
          links,
          query: txQuerier,
          readAhead: (expected) => links.readAhead(expected),
        });
      } finally {
        // The connection goes to another job next.
        await links.stopQueryingAhead();
      }
    },
    {
      label: `linked-card snapshot for ${options.realmURL.href}`,
      maxAttempts: 1,
    },
  );
}

// The columns a status is read from hold no document, and a read's also say
// what its row was built from. Each list ends with a comma.
const STATUS_COLUMNS = '';
const READ_COLUMNS = 'i.source_content_hash, i.types, i.error_doc,';

const coerceTypes = Object.freeze({
  types: 'JSON',
  error_doc: 'JSON',
  has_error: 'BOOLEAN',
  is_deleted: 'BOOLEAN',
  read: 'BOOLEAN',
} as const);

type TargetRealm =
  | { kind: 'same-server'; url: string }
  | { kind: 'archived' }
  | { kind: 'unreadable'; underPolicy: boolean }
  | { kind: 'other-server' };

interface PermissionRow {
  realm_url: string;
  username: string;
  read: boolean;
  archived: boolean | number | null;
}

interface FileRequest {
  // The file's own bytes unless given.
  accept?: string;
  // `HEAD` when only whether the file exists matters.
  method?: 'HEAD';
}

type FetchedSource =
  | {
      status: 'found';
      content: string;
      contentHash: string;
      // In bytes.
      size: number;
      // The realm the answer says it is from.
      realmURL: string | null;
    }
  | { status: 'not-found' }
  | { status: 'unreadable' }
  // `answered` says whether the server sent any response.
  | { status: 'read-failed'; answered: boolean };

// Keeps an answer under `key` unless its read throws, as a dropped connection
// makes it, or gives one that doesn't `stand`, so that the next one tries again.
function keepAnswer<T>(
  answers: Map<string, Promise<T>>,
  key: string,
  answer: Promise<T>,
  stands: (answer: T) => boolean = () => true,
) {
  let drop = () => {
    if (answers.get(key) === answer) {
      answers.delete(key);
    }
  };
  answers.set(key, answer);
  answer.then((value) => {
    if (!stands(value)) {
      drop();
    }
  }, drop);
}

// Whether an answer says that a file couldn't be fetched, which can be
// different the next time, rather than anything about the target.
function isFetchFailure(
  answer: FetchedSource | LinkedCardSnapshotRead | LinkCheck,
): boolean {
  let failure = 'reason' in answer ? answer.reason : answer.status;
  return failure === 'read-failed' || failure === 'unreadable';
}

// Why a link to a target in a realm that won't serve it is broken.
function refusalReason(
  realm: Extract<TargetRealm, { kind: 'archived' | 'unreadable' }>,
) {
  return realm.kind === 'archived'
    ? 'archived'
    : realm.underPolicy
      ? 'unreadable-under-policy'
      : 'unreadable';
}

// A row's generation, and when it became visible: its commit, or, once the
// ledger has pruned that commit, the row's own write, which is at most one pass
// earlier.
function versionOf(
  row:
    | Pick<CommittedRow, 'generation' | 'indexed_at' | 'committed_at'>
    | undefined,
): { generation: number | null; writtenAt: number | null } {
  let writtenAt = row?.committed_at ?? row?.indexed_at;
  return {
    generation: row?.generation == null ? null : Number(row.generation),
    writtenAt: writtenAt == null ? null : Number(writtenAt),
  };
}

// What a target's URL says it is: only a file's link has an extension other than
// a card's. A guess, for reading ahead.
function likelyKindOf(url: string): LinkTarget['kind'] {
  return /\.(?!json$)[^/.]+$/.test(url) ? 'file' : 'card';
}

// Whether a file's text is a card's, as an index visit decides it: only then
// does the visit write the row of a card.
function isCardFile(content: string): boolean {
  try {
    let resource: unknown = JSON.parse(content)?.data;
    return Boolean(resource) && isCardResource(resource);
  } catch {
    return false;
  }
}

// What says how a target in a realm on this server reads: its row, which may be
// absent, or its file, for one the pass has yet to visit.
type TargetSource =
  | { from: 'committed' | 'staged'; row: CommittedRow | undefined }
  | { from: 'file' };

class IndexLinkedCardReader implements LinkedCardReader {
  #query: Querier;
  #virtualNetwork: VirtualNetwork;
  #realmURL: URL;
  #realmPaths: RealmPaths;
  #realmUserId: string;
  #fetch: typeof globalThis.fetch;
  #fetchTimeoutMs: number;
  #reader: Reader | undefined;
  // Set for a live pass's reader.
  #pass: LivePass | undefined;
  #offSnapshotReads = new Set<string>();
  #crossRealmReads = new Map<string, number | null>();
  #sameRealmReads = new Map<
    string,
    { generation: number | null; writtenAt: number | null }
  >();
  // One answer per target for the life of the reader, so a target read
  // twice reads as the same bytes both times. An answer a file gave for a
  // target the pass has yet to visit isn't kept, since the visit can find the
  // target broken, but its file is (`#realmFiles`). Nor does a live pass's
  // reader keep a failed fetch, which would break every later link to the target
  // for as long as the pass runs. A snapshot's reader does, so that all it says
  // of a target agrees.
  #reads = new Map<string, Promise<LinkedCardSnapshotRead>>();
  #fileReads = new Map<string, Promise<LinkedFileRead>>();
  // By kind and URL.
  #statuses = new Map<string, LinkCheck>();
  // What the files of a live pass's own realm answered, by request.
  #realmFiles = new Map<string, Promise<FetchedSource>>();
  // The committed rows a snapshot read ahead, by kind and URL. Undefined for a
  // target that has none.
  #rowsAhead = new Map<string, CommittedRow | undefined>();
  // Settles once `#rowsAhead` has them, or no more queries are made for it.
  #readingRows: Promise<void> | undefined;
  #hasStoppedReadingAhead = false;
  // The files of a snapshot's targets that are cards, and the metadata documents
  // of those that are files, by kind and URL. One file can be read as both.
  #snapshotFiles = new Map<string, Promise<FetchedSource>>();
  // The end of the last of the re-reads under way, which take turns.
  #rereading: Promise<void> | undefined;
  // The other servers that gave a fetch no answer, and until when, in epoch
  // milliseconds. Fetches there fail without being tried until then, so that a
  // card with many links to a server that is down waits for about one timeout.
  // A snapshot, which holds a connection meanwhile, never tries one again.
  #silentOrigins = new Map<string, number>();
  #realms = new Map<string, Promise<TargetRealm>>();
  // The realms of the cards read from other servers, by the card's URL.
  #realmsElsewhere = new Map<string, string>();
  #offServerFetches = 0;
  // The fetches from other servers that wait for one of those to end.
  #waitingFetches: (() => void)[] = [];

  constructor(
    query: Querier,
    {
      virtualNetwork,
      realmURL,
      realmUserId,
      fetch,
      reader,
      fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
    }: Omit<LinkedCardReaderOptions, 'dbAdapter'>,
    pass?: LivePass,
  ) {
    this.#query = (expression: Expression) => query(expression, coerceTypes);
    this.#virtualNetwork = virtualNetwork;
    this.#realmURL = realmURL;
    this.#realmPaths = new RealmPaths(realmURL);
    this.#realmUserId = realmUserId;
    this.#fetch = fetch;
    this.#fetchTimeoutMs = fetchTimeoutMs;
    this.#reader = reader;
    this.#pass = pass;
  }

  // Whether the reader keeps an answer.
  #stands = (
    answer: FetchedSource | LinkedCardSnapshotRead | LinkCheck,
  ): boolean => !this.#pass || !isFetchFailure(answer);

  get offSnapshotReads(): readonly string[] {
    return [...this.#offSnapshotReads];
  }

  get crossRealmReads(): readonly CrossRealmRead[] {
    return [...this.#crossRealmReads].map(([id, writtenAt]) => ({
      id,
      writtenAt,
    }));
  }

  get sameRealmReads(): readonly SameRealmRead[] {
    return [...this.#sameRealmReads].map(([id, read]) => ({ id, ...read }));
  }

  read(id: string): Promise<LinkedCardSnapshotRead> {
    let cardURL = this.#registeredURL(id)?.replace(/\.json$/, '');
    if (cardURL === undefined) {
      return Promise.resolve({ status: 'error', reason: 'read-failed' });
    }
    let read = this.#reads.get(cardURL);
    if (!read) {
      read = this.#read(cardURL);
      keepAnswer(this.#reads, cardURL, read, this.#stands);
    }
    return read;
  }

  async realmOf(id: string): Promise<string | undefined> {
    let cardURL = this.#registeredURL(id)?.replace(/\.json$/, '');
    if (cardURL === undefined) {
      return undefined;
    }
    let realm = await this.#targetRealm(cardURL);
    return realm.kind === 'same-server'
      ? realm.url
      : realm.kind === 'other-server'
        ? this.#realmsElsewhere.get(cardURL)
        : undefined;
  }

  readFile(id: string): Promise<LinkedFileRead> {
    let fileURL = this.#registeredURL(id);
    if (fileURL === undefined) {
      return Promise.resolve({ status: 'error', reason: 'read-failed' });
    }
    let read = this.#fileReads.get(fileURL);
    if (!read) {
      read = this.#readFile(fileURL);
      keepAnswer(this.#fileReads, fileURL, read, this.#stands);
    }
    return read;
  }

  async linkStatuses(targets: readonly LinkTarget[]): Promise<LinkCheck[]> {
    let keys = targets.map(({ id, kind }) => {
      let url = this.#registeredURL(id);
      return url === undefined
        ? undefined
        : `${kind} ${kind === 'card' ? url.replace(/\.json$/, '') : url}`;
    });
    let answers = new Map<string, LinkCheck>();
    let unchecked: string[] = [];
    for (let key of new Set(keys)) {
      let known = key === undefined ? undefined : this.#statuses.get(key);
      if (known) {
        answers.set(key!, known);
      } else if (key !== undefined) {
        unchecked.push(key);
      }
    }
    let answer = (key: string, check: LinkCheck) => {
      answers.set(key, check);
      if (this.#stands(check)) {
        this.#statuses.set(key, check);
      }
    };
    // By realm and kind.
    let rows = new Map<string, { realmURL: string; urls: string[] }>();
    // The links whose files say whether they are broken.
    let fetches: (() => Promise<void>)[] = [];
    for (let key of unchecked) {
      let [kind, url] = key.split(' ');
      let realm = await this.#targetRealm(url);
      if (realm.kind === 'other-server') {
        fetches.push(async () =>
          answer(key, {
            ...(await this.#statusElsewhere(
              kind === 'card' ? `${url}.json` : url,
            )),
            offSnapshot: true,
          }),
        );
      } else if (realm.kind === 'same-server') {
        let group = `${kind} ${realm.url}`;
        if (!rows.has(group)) {
          rows.set(group, { realmURL: realm.url, urls: [] });
        }
        rows.get(group)!.urls.push(url);
      } else {
        answer(key, { status: 'error', reason: refusalReason(realm) });
      }
    }
    for (let [group, { realmURL, urls }] of rows) {
      let kind = group.split(' ')[0] as LinkTarget['kind'];
      let sources = await this.#targetSources(
        kind,
        realmURL,
        urls,
        STATUS_COLUMNS,
      );
      for (let url of urls) {
        let key = `${kind} ${url}`;
        let source = sources.get(url)!;
        if (source.from === 'file') {
          fetches.push(async () => {
            answers.set(key, await this.#statusFromFile(kind, url));
          });
        } else {
          answer(key, this.#statusFromRow(realmURL, source));
        }
      }
    }
    let next = async (): Promise<void> => {
      let fetch = fetches.shift();
      if (fetch) {
        await fetch();
        await next();
      }
    };
    await Promise.all(Array.from({ length: OFF_SERVER_FETCHES }, next));
    return keys.map((key) =>
      key === undefined
        ? { status: 'error', reason: 'read-failed' }
        : answers.get(key)!,
    );
  }

  #statusFromRow(
    realmURL: string,
    { from, row }: Exclude<TargetSource, { from: 'file' }>,
  ): LinkCheck {
    let missing = this.#missingRead(row);
    return {
      status: missing?.status ?? 'found',
      ...(missing?.status === 'error' ? { reason: missing.reason } : {}),
      ...(row && from === 'committed'
        ? {
            row: {
              inIndexingRealm: realmURL === this.#realmURL.href,
              ...versionOf(row),
            },
          }
        : {}),
    };
  }

  async #statusFromFile(
    kind: LinkTarget['kind'],
    url: string,
  ): Promise<LinkCheck> {
    let file =
      kind === 'card'
        ? await this.#fetchInRealm(`${url}.json`)
        : await this.#fetchInRealm(url, { method: 'HEAD' });
    if (
      kind === 'card' &&
      file.status === 'found' &&
      !isCardFile(file.content)
    ) {
      return { status: 'not-found' };
    }
    return file.status === 'found' || file.status === 'not-found'
      ? { status: file.status }
      : { status: 'error', reason: file.status };
  }

  // What says how each of those targets in one realm on this server reads. A
  // target with no row at all has a committed `row` of undefined.
  async #targetSources(
    kind: LinkTarget['kind'],
    realmURL: string,
    urls: string[],
    columns: string,
  ): Promise<Map<string, TargetSource>> {
    let sources = new Map<string, TargetSource>();
    let pass = realmURL === this.#realmURL.href ? this.#pass : undefined;
    if (pass) {
      let fileURLOf = (url: string) => (kind === 'card' ? `${url}.json` : url);
      await pass.whenStaged(urls.map(fileURLOf));
      let staged = await this.#rowsOf(kind, realmURL, urls, columns, pass);
      for (let url of urls) {
        let row = staged.get(url);
        // A pass stages the deletion of every row it will visit before it
        // visits any, so that alone doesn't say a target is gone.
        if (row && !row.is_deleted) {
          sources.set(url, { from: 'staged', row });
        } else if (pass.visits.has(fileURLOf(url))) {
          sources.set(url, { from: 'file' });
        } else if (row) {
          sources.set(url, { from: 'staged', row });
        }
      }
      urls = urls.filter((url) => !sources.has(url));
    }
    let committed = await this.#rowsOf(kind, realmURL, urls, columns);
    for (let url of urls) {
      sources.set(url, { from: 'committed', row: committed.get(url) });
    }
    return sources;
  }

  // Reads the rows of the expected targets, then the files of those the visits
  // are expected to read.
  readAhead({ linked, read }: ExpectedLinks): LinksReadAhead {
    let urlsOf = (ids: Iterable<string>) =>
      new Set([...ids].flatMap((id) => this.#registeredURL(id) ?? []));
    let readURLs = new Set(
      [...urlsOf(read)].map((url) => url.replace(/\.json$/, '')),
    );
    let timeout: DiskTimeoutError | undefined;
    let rows = this.#readRowsAhead(new Set([...urlsOf(linked), ...readURLs]));
    // A read that failed is made again by the visit that needs it, which hears
    // of it.
    this.#readingRows = rows.catch(() => {});
    let pending = readURLs.values();
    let bytes = 0;
    let readFiles = async () => {
      await this.#readingRows;
      for (let url of pending) {
        if (
          this.#hasStoppedReadingAhead ||
          timeout ||
          bytes >= FILES_AHEAD_BYTES
        ) {
          return;
        }
        let kind = likelyKindOf(url);
        let row = this.#rowsAhead.get(`${kind} ${url}`);
        if (!row || this.#missingRead(row)) {
          continue;
        }
        try {
          let file = await (kind === 'card'
            ? this.#snapshotFile(url, row.url)
            : this.#fileMeta(url));
          bytes += file.status === 'found' ? file.size : 0;
        } catch (error) {
          if (error instanceof DiskTimeoutError) {
            timeout = error;
          }
        }
      }
    };
    let files = Promise.all(
      Array.from({ length: FILES_READ_AHEAD }, readFiles),
    );
    return {
      end: async () => {
        this.#hasStoppedReadingAhead = true;
        await files;
        if (timeout) {
          throw timeout;
        }
      },
    };
  }

  // Settles when no query made to read ahead is under way.
  async stopQueryingAhead(): Promise<void> {
    this.#hasStoppedReadingAhead = true;
    await this.#readingRows;
  }

  async #readRowsAhead(urls: ReadonlySet<string>): Promise<void> {
    // All of them have ended before the first is asked about, so that none is
    // left behind when this stops.
    await this.#lookUpRealms(urls);
    // By realm and kind.
    let groups = new Map<string, { realmURL: string; urls: string[] }>();
    for (let url of urls) {
      if (this.#hasStoppedReadingAhead) {
        return;
      }
      let realm = await this.#targetRealm(url);
      if (realm.kind === 'same-server') {
        // One this takes for the other kind is asked about when a visit
        // reaches it.
        let kind = likelyKindOf(url);
        let group = `${kind} ${realm.url}`;
        if (!groups.has(group)) {
          groups.set(group, { realmURL: realm.url, urls: [] });
        }
        groups
          .get(group)!
          .urls.push(kind === 'card' ? url.replace(/\.json$/, '') : url);
      }
    }
    for (let [group, { realmURL, urls }] of groups) {
      if (this.#hasStoppedReadingAhead) {
        return;
      }
      let kind = group.split(' ')[0] as LinkTarget['kind'];
      let rows = await this.#queryRows(kind, realmURL, urls, READ_COLUMNS);
      for (let url of urls) {
        this.#rowsAhead.set(`${kind} ${url}`, rows.get(url));
      }
    }
  }

  // The rows of those targets in one realm that have one, live or deleted, by
  // the target's URL: the committed ones, or those `pass` has staged.
  async #rowsOf(
    kind: LinkTarget['kind'],
    realmURL: string,
    urls: string[],
    columns: string,
    pass?: LivePass,
  ): Promise<Map<string, CommittedRow>> {
    await this.#readingRows;
    let known = new Map<string, CommittedRow>();
    let unknown: string[] = [];
    for (let url of urls) {
      let key = `${kind} ${url}`;
      let row = this.#rowsAhead.get(key);
      if (row) {
        known.set(url, row);
      } else if (!this.#rowsAhead.has(key)) {
        unknown.push(url);
      }
    }
    return unknown.length === 0
      ? known
      : new Map([
          ...known,
          ...(await this.#queryRows(kind, realmURL, unknown, columns, pass)),
        ]);
  }

  async #queryRows(
    kind: LinkTarget['kind'],
    realmURL: string,
    urls: string[],
    columns: string,
    pass?: LivePass,
  ): Promise<Map<string, CommittedRow>> {
    let list = (values: string[]) =>
      values.flatMap((value, i) =>
        i === 0 ? [param(value)] : [',', param(value)],
      );
    let byURL = new Map<string, CommittedRow>();
    for (let i = 0; i < urls.length; i += LINKS_PER_QUERY) {
      let some = urls.slice(i, i + LINKS_PER_QUERY);
      let rows = (await this.#query([
        `SELECT i.url, i.file_alias, i.has_error, i.is_deleted, ${columns}`,
        'i.generation, i.indexed_at,',
        ...(pass
          ? [
              'NULL AS committed_at FROM boxel_index_pending i',
              'WHERE i.staging_id =',
              param(pass.stagingId),
              'AND',
            ]
          : [
              'c.committed_at',
              'FROM boxel_index i LEFT JOIN realm_index_commits c',
              'ON c.realm_url = i.realm_url AND c.generation = i.generation',
              'WHERE',
            ]),
        'i.realm_url =',
        param(realmURL),
        ...(kind === 'file'
          ? ["AND i.type = 'file' AND i.url IN (", ...list(some), ')']
          : [
              "AND i.type = 'instance' AND (i.url IN (",
              ...list(some.map((url) => `${url}.json`)),
              ')',
              // A staged row's alias always comes from its URL, and the
              // staging table has no index on it, so matching on it would scan
              // every row the pass has staged.
              ...(pass ? [] : ['OR i.file_alias IN (', ...list(some), ')']),
              ')',
            ]),
      ] as Expression)) as unknown as (CommittedRow & {
        file_alias: string | null;
      })[];
      for (let row of rows) {
        byURL.set(
          kind === 'card' ? row.url.replace(/\.json$/, '') : row.url,
          row,
        );
        if (kind === 'card' && row.file_alias) {
          byURL.set(row.file_alias, row);
        }
      }
    }
    return byURL;
  }

  async #statusElsewhere(fileURL: string): Promise<LinkCheck> {
    let file = await this.#fetchElsewhere(fileURL);
    return file.status === 'found' || file.status === 'not-found'
      ? { status: file.status }
      : { status: 'error', reason: file.status };
  }

  // An id spelled the way the index stores a row's URL: the realm's registered
  // spelling, which a link's query or fragment doesn't change. Undefined for
  // one that resolves to no URL.
  #registeredURL(id: string): string | undefined {
    let url: URL;
    try {
      let served = this.#virtualNetwork.toURL(id);
      url = this.#virtualNetwork.mapURL(served, 'real-to-virtual') ?? served;
    } catch {
      return undefined;
    }
    url.search = '';
    url.hash = '';
    return url.href;
  }

  async #readFile(fileURL: string): Promise<LinkedFileRead> {
    let target = await this.#target(fileURL, 'file');
    let accept = SupportedMimeType.FileMeta;
    let file: FetchedSource;
    if (target.from === 'other-server') {
      this.#offSnapshotReads.add(fileURL);
      file = await this.#fetchElsewhere(fileURL, accept);
    } else if (target.from === 'refused') {
      return target.read;
    } else {
      if (target.from === 'file') {
        this.#fileReads.delete(fileURL);
      } else {
        let missing = this.#missingRead(target.row);
        if (missing) {
          return missing;
        }
      }
      // The realm builds the document from the file's committed row, or from
      // the file when it has none. So what an extractor took from a file this
      // pass indexes again is as of the pass before, for the browser too.
      file = this.#pass
        ? await this.#fetchInRealm(fileURL, { accept })
        : await this.#fileMeta(fileURL);
    }
    switch (file.status) {
      case 'found':
        return { status: 'found', fileURL, content: file.content };
      case 'not-found':
        return { status: 'not-found' };
      default:
        return { status: 'error', reason: file.status };
    }
  }

  async #read(cardURL: string): Promise<LinkedCardSnapshotRead> {
    let target = await this.#target(cardURL, 'card');
    if (target.from === 'other-server') {
      return await this.#readOffSnapshot(cardURL);
    }
    if (target.from === 'refused') {
      return target.read;
    }
    let row: CommittedRow | undefined;
    if (target.from === 'file') {
      this.#reads.delete(cardURL);
    } else {
      let missing = this.#missingRead(target.row);
      if (!target.row || missing) {
        return missing ?? { status: 'not-found' };
      }
      row = target.row;
    }

    let fileURL = row?.url ?? `${cardURL}.json`;
    let file = this.#pass
      ? await this.#fetchInRealm(fileURL)
      : await this.#snapshotFile(cardURL, fileURL);
    let rowContentHash = row?.source_content_hash ?? null;
    let fileContentHash = file.status === 'found' ? file.contentHash : null;
    if (file.status !== 'found' && file.status !== 'not-found') {
      return { status: 'error', reason: file.status };
    }
    if (
      !this.#pass &&
      (rowContentHash === null || fileContentHash !== rowContentHash)
    ) {
      return {
        status: 'superseded',
        fileURL,
        fileContentHash,
        rowContentHash,
      };
    }
    if (
      file.status === 'not-found' ||
      (this.#pass && !isCardFile(file.content))
    ) {
      return { status: 'not-found' };
    }
    return {
      status: 'found',
      fileURL,
      content: file.content,
      sourceContentHash: this.#pass ? null : rowContentHash,
      types: this.#pass ? null : (row?.types ?? null),
      offSnapshot: false,
    };
  }

  // What says how a target reads, once its realm is one on this server that the
  // indexing realm's identity can read. A deleted row is read too, so a target
  // removed since the linking card's visit still says when it was removed.
  async #target(
    id: string,
    kind: LinkTarget['kind'],
  ): Promise<
    | TargetSource
    | { from: 'refused'; read: Extract<LinkedFileRead, { status: 'error' }> }
    | { from: 'other-server' }
  > {
    let realm = await this.#targetRealm(id);
    switch (realm.kind) {
      case 'archived':
      case 'unreadable':
        return {
          from: 'refused',
          read: { status: 'error', reason: refusalReason(realm) },
        };
      case 'other-server':
        return { from: 'other-server' };
    }
    let sources = await this.#targetSources(
      kind,
      realm.url,
      [id],
      READ_COLUMNS,
    );
    let source = sources.get(id)!;
    if (source.from === 'committed') {
      let version = versionOf(source.row);
      if (realm.url === this.#realmURL.href) {
        this.#sameRealmReads.set(id, version);
      } else {
        this.#crossRealmReads.set(id, version.writtenAt);
      }
    }
    return source;
  }

  // What a read of a row with no live, indexed target gives.
  #missingRead(
    row:
      | (Pick<CommittedRow, 'has_error' | 'is_deleted'> & {
          error_doc?: SerializedError | null;
        })
      | undefined,
  ): Exclude<LinkedFileRead, { status: 'found' }> | undefined {
    if (!row || row.is_deleted) {
      return { status: 'not-found' };
    }
    if (row.has_error) {
      return {
        status: 'error',
        reason: 'error-row',
        ...(row.error_doc ? { error: row.error_doc } : {}),
      };
    }
    return undefined;
  }

  async #readOffSnapshot(cardURL: string): Promise<LinkedCardSnapshotRead> {
    this.#offSnapshotReads.add(cardURL);
    let fileURL = `${cardURL}.json`;
    let file = await this.#fetchElsewhere(fileURL);
    if (file.status === 'found') {
      if (file.realmURL) {
        this.#realmsElsewhere.set(cardURL, file.realmURL);
      }
      return {
        status: 'found',
        fileURL,
        content: file.content,
        sourceContentHash: null,
        types: null,
        offSnapshot: true,
      };
    }
    if (file.status === 'not-found') {
      return { status: 'not-found' };
    }
    return { status: 'error', reason: file.status };
  }

  // A card's file, read once for the snapshot. The realm that holds the card
  // decides how, since a nested realm's files are under this one's URL too.
  #snapshotFile(cardURL: string, fileURL: string): Promise<FetchedSource> {
    let key = `card ${fileURL}`;
    let file = this.#snapshotFiles.get(key);
    if (!file) {
      file = this.#targetRealm(cardURL).then((realm) =>
        this.#reader &&
        realm.kind === 'same-server' &&
        realm.url === this.#realmURL.href
          ? this.#readOwnFile(this.#reader, fileURL)
          : this.#fetchSource(fileURL),
      );
      keepAnswer(this.#snapshotFiles, key, file);
    }
    return file;
  }

  // A linked file's metadata document, which only the realm server makes.
  #fileMeta(fileURL: string): Promise<FetchedSource> {
    let key = `file ${fileURL}`;
    let file = this.#snapshotFiles.get(key);
    if (!file) {
      file = this.#fetchSource(fileURL, {
        accept: SupportedMimeType.FileMeta,
      });
      keepAnswer(this.#snapshotFiles, key, file);
    }
    return file;
  }

  async #readOwnFile(reader: Reader, fileURL: string): Promise<FetchedSource> {
    let answered = 404;
    let file: Awaited<ReturnType<Reader['readFile']>>;
    try {
      file = await reader.readFile(new URL(fileURL), {
        onNoFile: (status) => (answered = status),
      });
    } catch (error) {
      if (error instanceof DiskTimeoutError) {
        throw error;
      }
      return { status: 'read-failed', answered: false };
    }
    if (file) {
      if (!file.bytes) {
        return await this.#fetchSource(fileURL);
      }
      return {
        status: 'found',
        content: new TextDecoder().decode(file.bytes),
        contentHash: computeContentHash(file.bytes),
        size: file.bytes.byteLength,
        realmURL: this.#realmURL.href,
      };
    }
    return answered === 404
      ? { status: 'not-found' }
      : answered === 401 || answered === 403
        ? { status: 'unreadable' }
        : { status: 'read-failed', answered: true };
  }

  // The realm on this server that holds `cardURL`: the longest realm URL
  // with permission rows that prefixes it, as a realm server routes a
  // request. A realm with no rows is not served here.
  #targetRealm(cardURL: string): Promise<TargetRealm> {
    let { key, prefixes } = this.#realmPrefixes(cardURL);
    let realm = this.#realms.get(key);
    if (!realm) {
      realm = this.#permissionRows(prefixes).then((rows) =>
        this.#realmAmong(rows),
      );
      keepAnswer(this.#realms, key, realm);
    }
    return realm;
  }

  // Asks about the realms of many cards at once, and settles when each has an
  // answer or has failed.
  async #lookUpRealms(cardURLs: Iterable<string>): Promise<void> {
    let unknown = new Map<string, string[]>();
    for (let cardURL of cardURLs) {
      let { key, prefixes } = this.#realmPrefixes(cardURL);
      if (!this.#realms.has(key)) {
        unknown.set(key, prefixes);
      }
    }
    if (unknown.size === 0) {
      return;
    }
    let read = this.#permissionRows([...new Set([...unknown.values()].flat())]);
    await Promise.allSettled(
      [...unknown].map(([key, prefixes]) => {
        let realm = read.then((rows) =>
          this.#realmAmong(
            rows.filter(({ realm_url }) => prefixes.includes(realm_url)),
          ),
        );
        keepAnswer(this.#realms, key, realm);
        return realm;
      }),
    );
  }

  // The URLs a card's realm can have, and the key its answer is kept under.
  #realmPrefixes(cardURL: string): { key: string; prefixes: string[] } {
    let url = new URL(cardURL);
    let prefixes: string[] = [];
    let segments = url.pathname.split('/');
    for (let i = 1; i < segments.length; i++) {
      prefixes.push(`${url.origin}${segments.slice(0, i).join('/')}/`);
    }
    // Every card in one realm shares the answer, and the longest prefix
    // that is a realm is the same for any card under it, so cache by the
    // card's directory.
    return { key: prefixes[prefixes.length - 1], prefixes };
  }

  async #permissionRows(prefixes: string[]): Promise<PermissionRow[]> {
    return (await this.#query([
      'SELECT p.realm_url, p.username, p.read,',
      '(m.archived_at IS NOT NULL) AS archived',
      'FROM realm_user_permissions p',
      'LEFT JOIN realm_metadata m ON m.url = p.realm_url',
      'WHERE p.realm_url IN (',
      ...prefixes.flatMap((prefix, i) =>
        i === 0 ? [param(prefix)] : [',', param(prefix)],
      ),
      ')',
    ] as Expression)) as unknown as PermissionRow[];
  }

  // The realm that holds a card, given the rows of those that could.
  async #realmAmong(rows: PermissionRow[]): Promise<TargetRealm> {
    if (rows.length === 0) {
      return { kind: 'other-server' };
    }
    let realmURL = rows
      .map((row) => row.realm_url)
      .sort((a, b) => b.length - a.length)[0];
    let realmRows = rows.filter((row) => row.realm_url === realmURL);
    // The browser index visit reads with a session minted from the realm
    // user's own permission rows plus every world-readable realm
    // (`fetchUserPermissions` with `includePublicRealms`), and the realm
    // always reads itself. A `users` row grants the session nothing, since
    // `fetchUserPermissions` leaves it out, so unlike the realm's own
    // permission checks (`effectiveRealmPermissions`) it isn't counted here.
    let readable =
      realmURL === this.#realmURL.href ||
      realmRows.some(
        (row) =>
          row.read &&
          (row.username === this.#realmUserId || row.username === '*'),
      );
    if (!readable) {
      return {
        kind: 'unreadable',
        underPolicy: await this.#namesPolicy(realmURL),
      };
    }
    // An archived realm stays routed and answers 403 to a caller it would
    // otherwise serve, which the browser records as a broken link of kind
    // `error`. Checked after readability, so an unreadable realm doesn't
    // reveal that it is archived.
    if (realmRows.some((row) => Boolean(row.archived))) {
      return { kind: 'archived' };
    }
    return { kind: 'same-server', url: realmURL };
  }

  // Whether the realm's config names an operation-permission policy, read
  // as `fetchRealmsNamingPolicy` reads it.
  async #namesPolicy(realmURL: string): Promise<boolean> {
    let [row] = await this.#query([
      "SELECT COALESCE(search_doc->>'policy', pristine_doc->'attributes'->>'policy') AS policy",
      'FROM boxel_index WHERE url =',
      param(`${realmURL}realm.json`),
      'AND realm_url =',
      param(realmURL),
      "AND type = 'instance' AND (is_deleted = FALSE OR is_deleted IS NULL)",
      'LIMIT 1',
    ]);
    return typeof row?.policy === 'string' && row.policy.trim() !== '';
  }

  // Fetches a file from a realm on this server. A live pass's reader keeps what
  // the pass's own realm answered, so that a target reads as the same bytes
  // before its visit and after it.
  #fetchInRealm(
    fileURL: string,
    request: FileRequest = {},
  ): Promise<FetchedSource> {
    if (!this.#pass || !this.#realmPaths.inRealm(new URL(fileURL))) {
      return this.#fetchSource(fileURL, request);
    }
    let key = `${request.method ?? ''} ${request.accept ?? ''} ${fileURL}`;
    let file = this.#realmFiles.get(key);
    if (!file) {
      file = this.#fetchWritten(this.#pass, fileURL, request);
      keepAnswer(this.#realmFiles, key, file, this.#stands);
    }
    return file;
  }

  async #fetchWritten(
    { rereads }: LivePass,
    fileURL: string,
    request: FileRequest,
  ): Promise<FetchedSource> {
    let first = await this.#fetchSource(fileURL, request);
    if (first.status !== 'not-found' || !rereads) {
      return first;
    }
    let recordedCreatedAt = () => rereads.recordedCreatedAt(fileURL);
    // A file that is gone doesn't wait for a turn it has no use for.
    if (!(await rereads.budget.mayStillAppear(recordedCreatedAt))) {
      return first;
    }
    // The budget is a stretch of time for the realm's view to catch up, and
    // misses that waited side by side would spend it in a fraction of that. So
    // they take turns, and each reads its file again once its turn comes, since
    // the view may have caught up while the one before it waited.
    let before = this.#rereading;
    let turn = (async () => {
      if (before) {
        await before;
        let again = await this.#fetchSource(fileURL, request);
        if (again.status !== 'not-found') {
          return again;
        }
      }
      let { value } = await rereads.budget.reread<FetchedSource>(async () => {
        let file = await this.#fetchSource(fileURL, request);
        return file.status === 'not-found' ? { missingStatus: 404 } : { file };
      }, recordedCreatedAt);
      return value ?? first;
    })();
    let end = () => {
      if (this.#rereading === ended) {
        this.#rereading = undefined;
      }
    };
    let ended: Promise<void> = turn.then(end, end);
    this.#rereading = ended;
    return await turn;
  }

  // Fetches a file from another server once fewer than `OFF_SERVER_FETCHES`
  // such fetches are running, unless its server is in `#silentOrigins`.
  // Its deadline starts when the fetch does.
  async #fetchElsewhere(
    fileURL: string,
    accept?: string,
  ): Promise<FetchedSource> {
    if (this.#offServerFetches < OFF_SERVER_FETCHES) {
      this.#offServerFetches++;
    } else {
      // The fetch that ends hands over its place.
      await new Promise<void>((start) => this.#waitingFetches.push(start));
    }
    try {
      let { origin } = new URL(fileURL);
      if (Date.now() < (this.#silentOrigins.get(origin) ?? 0)) {
        return { status: 'read-failed', answered: false };
      }
      let file = await this.#fetchSource(fileURL, { accept });
      if (file.status === 'read-failed' && !file.answered) {
        this.#silentOrigins.set(
          origin,
          this.#pass
            ? Date.now() + SILENT_ORIGIN_TIMEOUTS * this.#fetchTimeoutMs
            : Infinity,
        );
      }
      return file;
    } finally {
      let start = this.#waitingFetches.shift();
      if (start) {
        start();
      } else {
        this.#offServerFetches--;
      }
    }
  }

  async #fetchSource(
    fileURL: string,
    { accept = SupportedMimeType.CardSource, method }: FileRequest = {},
  ): Promise<FetchedSource> {
    // Rows name a file by its realm's registered spelling; fetch it where
    // it is served.
    fileURL =
      this.#virtualNetwork.mapURL(fileURL, 'virtual-to-real')?.href ?? fileURL;
    // The deadline covers the body as well as the headers.
    let signal = AbortSignal.timeout(this.#fetchTimeoutMs);
    let response: Response;
    try {
      response = await this.#fetch(fileURL, {
        ...(method ? { method } : {}),
        headers: { Accept: accept },
        signal,
      });
    } catch {
      return { status: 'read-failed', answered: false };
    }
    // A realm answers a `HEAD` from a caller it won't let read, one whose session
    // has expired included, with a 200 for any path, and leaves out the `etag`
    // it gives for a file. A `GET` gets the realm's real answer, or the 401 that
    // makes `fetch` sign in again.
    if (method === 'HEAD' && response.ok && !response.headers.has('etag')) {
      return await this.#fetchSource(fileURL, { accept });
    }
    if (response.ok) {
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await response.arrayBuffer());
      } catch {
        return { status: 'read-failed', answered: true };
      }
      // Hashed as bytes, the way the render hashes the source it reads:
      // decoding first would drop a byte-order mark and replace malformed
      // sequences, so the hash could never equal the row's.
      return {
        status: 'found',
        content: new TextDecoder().decode(bytes),
        contentHash: computeContentHash(bytes),
        size: bytes.byteLength,
        realmURL: response.headers.get('x-boxel-realm-url'),
      };
    }
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 404) {
      return { status: 'not-found' };
    }
    if (response.status === 401 || response.status === 403) {
      return { status: 'unreadable' };
    }
    return { status: 'read-failed', answered: true };
  }
}
