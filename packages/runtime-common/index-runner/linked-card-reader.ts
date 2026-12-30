import { SupportedMimeType } from '../supported-mime-type.ts';
import type { DBAdapter } from '../db.ts';
import { param, type Expression, type Querier } from '../expression.ts';
import { computeContentHash } from '../content-hash.ts';
import type { SerializedError } from '../error.ts';
import type { VirtualNetwork } from '../virtual-network.ts';

// Linked-card reads for a Node index visit, served from one committed
// snapshot of the index, so a visit compared with the browser's row reads
// exactly the inputs that row was built from. A pass commits every row it
// writes at once, and usually re-indexes a card in the same commit as
// anything in its realm it read. It doesn't always: a pass whose commit keeps
// meeting peer commits gives up after a few rounds, commits with some rows
// still stale and leaves them to a follow-up job. And a pass never re-indexes
// another realm. So the reader says when each target it read from the index
// was written: its commit time, and also its generation for a target in the
// indexing realm (`sameRealmReads`, beside `crossRealmReads` for one in
// another realm).
//
// `withLinkedCardSnapshot` opens one read-only, repeatable-read transaction
// and hands its callback a reader whose every database read runs inside it,
// so every target, in this realm or another realm on this server, is read as
// of the same commit. A target's stored fields come from its file, never from
// `pristine_doc`, which writes `null` for a field the file leaves out, so the
// reader also fetches the file's bytes, and says `superseded` when they are
// not the bytes the target's committed row was built from.
//
// Reads run as the indexing realm's own identity, never as the card's author:
// a target in a realm that identity can't read is a broken link, as it is for
// the browser index visit. A target in a realm this server doesn't serve has no
// row here, so it is read over HTTP and recorded as an off-snapshot read.

export type LinkedCardSnapshotRead =
  // The target's file bytes. `sourceContentHash` and `types` are its
  // committed row's; both are null for an off-snapshot read, which has no
  // row.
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
  // A broken link of kind `error`: the committed row is an error row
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
  // the URL rather than comparing it.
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
  realmOf(id: string): Promise<CardRealm | undefined>;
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

export interface CardRealm {
  // As the realm is registered, with its trailing slash.
  url: string;
  isIndexingRealm: boolean;
}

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
  // `crossRealmReads` describe one. Absent when it has none.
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
}

export interface LinkedCardSnapshotOptions {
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
  // How long one file fetch may take before the target reads as
  // `read-failed`. The snapshot holds a pooled connection in an open
  // transaction while it waits.
  fetchTimeoutMs?: number;
}

const DEFAULT_FETCH_TIMEOUT_MS = 30_000;

// How many files the reader fetches from other servers at once.
const OFF_SERVER_FETCHES = 10;

// The snapshot holds one pooled connection in an open transaction until `fn`
// returns, so `fn` should do only the visit's reads and evaluation.
export async function withLinkedCardSnapshot<T>(
  {
    dbAdapter,
    virtualNetwork,
    realmURL,
    realmUserId,
    fetch,
    fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  }: LinkedCardSnapshotOptions,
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
      let links = new SnapshotLinkedCardReader(
        txQuerier,
        virtualNetwork,
        realmURL,
        realmUserId,
        fetch,
        fetchTimeoutMs,
      );
      return await fn({ links, query: txQuerier });
    },
    { label: `linked-card snapshot for ${realmURL.href}`, maxAttempts: 1 },
  );
}

const coerceTypes = Object.freeze({
  types: 'JSON',
  error_doc: 'JSON',
  has_error: 'BOOLEAN',
  read: 'BOOLEAN',
} as const);

type TargetRealm =
  | { kind: 'same-server'; url: string }
  | { kind: 'archived' }
  | { kind: 'unreadable'; underPolicy: boolean }
  | { kind: 'other-server' };

type FetchedSource =
  | {
      status: 'found';
      content: string;
      contentHash: string;
      // The realm the answer says it is from.
      realmURL: string | null;
    }
  | { status: 'not-found' }
  | { status: 'unreadable' }
  // `answered` says whether the server sent any response.
  | { status: 'read-failed'; answered: boolean };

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

class SnapshotLinkedCardReader implements LinkedCardReader {
  #query: Querier;
  #virtualNetwork: VirtualNetwork;
  #realmURL: URL;
  #realmUserId: string;
  #fetch: typeof globalThis.fetch;
  #fetchTimeoutMs: number;
  #offSnapshotReads = new Set<string>();
  #crossRealmReads = new Map<string, number | null>();
  #sameRealmReads = new Map<
    string,
    { generation: number | null; writtenAt: number | null }
  >();
  // One answer per target for the life of the snapshot, so a target read
  // twice reads as the same bytes both times.
  #reads = new Map<string, Promise<LinkedCardSnapshotRead>>();
  #fileReads = new Map<string, Promise<LinkedFileRead>>();
  // By kind and URL.
  #statuses = new Map<string, LinkCheck>();
  // The other servers that gave a fetch no answer. Later fetches there fail
  // without being tried, so that a card with many links to a server that is
  // down holds the snapshot's connection for about one timeout.
  #silentOrigins = new Set<string>();
  #realms = new Map<string, Promise<TargetRealm>>();
  // The realms of the cards read from other servers, by the card's URL.
  #realmsElsewhere = new Map<string, string>();
  #offServerFetches = 0;
  // The fetches from other servers that wait for one of those to end.
  #waitingFetches: (() => void)[] = [];

  constructor(
    query: Querier,
    virtualNetwork: VirtualNetwork,
    realmURL: URL,
    realmUserId: string,
    fetch: typeof globalThis.fetch,
    fetchTimeoutMs: number,
  ) {
    this.#query = (expression: Expression) => query(expression, coerceTypes);
    this.#virtualNetwork = virtualNetwork;
    this.#realmURL = realmURL;
    this.#realmUserId = realmUserId;
    this.#fetch = fetch;
    this.#fetchTimeoutMs = fetchTimeoutMs;
  }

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
      this.#reads.set(cardURL, read);
    }
    return read;
  }

  async realmOf(id: string): Promise<CardRealm | undefined> {
    let cardURL = this.#registeredURL(id)?.replace(/\.json$/, '');
    if (cardURL === undefined) {
      return undefined;
    }
    let realm = await this.#targetRealm(cardURL);
    let url =
      realm.kind === 'same-server'
        ? realm.url
        : realm.kind === 'other-server'
          ? this.#realmsElsewhere.get(cardURL)
          : undefined;
    return url === undefined
      ? undefined
      : { url, isIndexingRealm: url === this.#realmURL.href };
  }

  readFile(id: string): Promise<LinkedFileRead> {
    let fileURL = this.#registeredURL(id);
    if (fileURL === undefined) {
      return Promise.resolve({ status: 'error', reason: 'read-failed' });
    }
    let read = this.#fileReads.get(fileURL);
    if (!read) {
      read = this.#readFile(fileURL);
      this.#fileReads.set(fileURL, read);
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
    let unchecked = [...new Set(keys)].filter(
      (key) => key !== undefined && !this.#statuses.has(key),
    ) as string[];
    // By realm and kind.
    let rows = new Map<string, { realmURL: string; urls: string[] }>();
    let elsewhere: string[] = [];
    for (let key of unchecked) {
      let [kind, url] = key.split(' ');
      let realm = await this.#targetRealm(url);
      if (realm.kind === 'other-server') {
        elsewhere.push(key);
      } else if (realm.kind === 'same-server') {
        let group = `${kind} ${realm.url}`;
        if (!rows.has(group)) {
          rows.set(group, { realmURL: realm.url, urls: [] });
        }
        rows.get(group)!.urls.push(url);
      } else {
        this.#statuses.set(key, {
          status: 'error',
          reason: refusalReason(realm),
        });
      }
    }
    for (let [group, { realmURL, urls }] of rows) {
      let kind = group.split(' ')[0] as LinkTarget['kind'];
      let found = await this.#rowStatuses(kind, realmURL, urls);
      for (let url of urls) {
        this.#statuses.set(
          `${kind} ${url}`,
          found.get(url) ?? { status: 'not-found' },
        );
      }
    }
    let next = async (): Promise<void> => {
      let key = elsewhere.shift();
      if (key !== undefined) {
        let [kind, url] = key.split(' ');
        this.#statuses.set(key, {
          ...(await this.#statusElsewhere(
            kind === 'card' ? `${url}.json` : url,
          )),
          offSnapshot: true,
        });
        await next();
      }
    };
    await Promise.all(Array.from({ length: OFF_SERVER_FETCHES }, next));
    return keys.map((key) =>
      key === undefined
        ? { status: 'error', reason: 'read-failed' }
        : this.#statuses.get(key)!,
    );
  }

  // The statuses of those targets in one realm that have a row, by URL.
  async #rowStatuses(
    kind: LinkTarget['kind'],
    realmURL: string,
    urls: string[],
  ): Promise<Map<string, LinkCheck>> {
    let list = (values: string[]) =>
      values.flatMap((value, i) =>
        i === 0 ? [param(value)] : [',', param(value)],
      );
    let rows = (await this.#query([
      'SELECT i.url, i.file_alias, i.has_error, i.is_deleted, i.generation,',
      'i.indexed_at, c.committed_at',
      'FROM boxel_index i LEFT JOIN realm_index_commits c',
      'ON c.realm_url = i.realm_url AND c.generation = i.generation',
      'WHERE i.realm_url =',
      param(realmURL),
      ...(kind === 'file'
        ? ["AND i.type = 'file' AND i.url IN (", ...list(urls), ')']
        : [
            "AND i.type = 'instance' AND (i.url IN (",
            ...list(urls.map((url) => `${url}.json`)),
            ') OR i.file_alias IN (',
            ...list(urls),
            '))',
          ]),
    ] as Expression)) as unknown as (Pick<
      CommittedRow,
      | 'url'
      | 'has_error'
      | 'is_deleted'
      | 'generation'
      | 'indexed_at'
      | 'committed_at'
    > & { file_alias: string | null })[];
    let statuses = new Map<string, LinkCheck>();
    for (let row of rows) {
      let missing = this.#missingRead(row);
      let status: LinkCheck = {
        status: missing?.status ?? 'found',
        ...(missing?.status === 'error' ? { reason: missing.reason } : {}),
        row: {
          inIndexingRealm: realmURL === this.#realmURL.href,
          ...versionOf(row),
        },
      };
      statuses.set(
        kind === 'card' ? row.url.replace(/\.json$/, '') : row.url,
        status,
      );
      if (kind === 'card' && row.file_alias) {
        statuses.set(row.file_alias, status);
      }
    }
    return statuses;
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
    let committed = await this.#committedRow(
      fileURL,
      ['i.url =', param(fileURL)],
      'file',
    );
    if (committed.kind === 'other-server') {
      this.#offSnapshotReads.add(fileURL);
    } else if (committed.kind === 'row') {
      let missing = this.#missingRead(committed.row);
      if (missing) {
        return missing;
      }
    } else {
      return committed.read;
    }
    // The realm builds the document from the same row, unless a pass has
    // re-indexed the file since the snapshot was taken.
    let file = await (committed.kind === 'other-server'
      ? this.#fetchElsewhere(fileURL, SupportedMimeType.FileMeta)
      : this.#fetchSource(fileURL, SupportedMimeType.FileMeta));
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
    let committed = await this.#committedRow(
      cardURL,
      [
        'i.url =',
        param(`${cardURL}.json`),
        'OR i.file_alias =',
        param(cardURL),
      ],
      'instance',
    );
    if (committed.kind === 'other-server') {
      return await this.#readOffSnapshot(cardURL);
    }
    if (committed.kind === 'refused') {
      return committed.read;
    }
    let { row } = committed;
    let missing = this.#missingRead(row);
    if (!row || missing) {
      return missing ?? { status: 'not-found' };
    }

    let file = await this.#fetchSource(row.url);
    let rowContentHash = row.source_content_hash ?? null;
    let fileContentHash = file.status === 'found' ? file.contentHash : null;
    if (file.status !== 'found' && file.status !== 'not-found') {
      return { status: 'error', reason: file.status };
    }
    if (
      file.status === 'not-found' ||
      rowContentHash === null ||
      fileContentHash !== rowContentHash
    ) {
      return {
        status: 'superseded',
        fileURL: row.url,
        fileContentHash,
        rowContentHash,
      };
    }
    return {
      status: 'found',
      fileURL: row.url,
      content: file.content,
      sourceContentHash: rowContentHash,
      types: row.types,
      offSnapshot: false,
    };
  }

  // The target's committed row in its realm on this server, live or deleted,
  // once its realm is one the indexing realm's identity can read. A deleted
  // row is read too, so a target removed since the linking card's visit
  // still says when it was removed. `match` picks the row by its URL.
  async #committedRow(
    id: string,
    match: Expression,
    type: 'instance' | 'file',
  ): Promise<
    | { kind: 'row'; row: CommittedRow | undefined }
    | { kind: 'refused'; read: Extract<LinkedFileRead, { status: 'error' }> }
    | { kind: 'other-server' }
  > {
    let realm = await this.#targetRealm(id);
    switch (realm.kind) {
      case 'archived':
      case 'unreadable':
        return {
          kind: 'refused',
          read: { status: 'error', reason: refusalReason(realm) },
        };
      case 'other-server':
        return { kind: 'other-server' };
    }
    let [row] = (await this.#query([
      'SELECT i.url, i.source_content_hash, i.types, i.has_error, i.error_doc,',
      'i.is_deleted, i.generation, i.indexed_at, c.committed_at',
      'FROM boxel_index i LEFT JOIN realm_index_commits c',
      'ON c.realm_url = i.realm_url AND c.generation = i.generation',
      'WHERE (',
      ...match,
      type === 'file' ? ") AND i.type = 'file'" : ") AND i.type = 'instance'",
      'AND i.realm_url =',
      param(realm.url),
      'LIMIT 1',
    ] as Expression)) as unknown as CommittedRow[];
    let version = versionOf(row);
    if (realm.url === this.#realmURL.href) {
      this.#sameRealmReads.set(id, version);
    } else {
      this.#crossRealmReads.set(id, version.writtenAt);
    }
    return { kind: 'row', row };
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

  // The realm on this server that holds `cardURL`: the longest realm URL
  // with permission rows that prefixes it, as a realm server routes a
  // request. A realm with no rows is not served here.
  #targetRealm(cardURL: string): Promise<TargetRealm> {
    let url = new URL(cardURL);
    let prefixes: string[] = [];
    let segments = url.pathname.split('/');
    for (let i = 1; i < segments.length; i++) {
      prefixes.push(`${url.origin}${segments.slice(0, i).join('/')}/`);
    }
    // Every card in one realm shares the answer, and the longest prefix
    // that is a realm is the same for any card under it, so cache by the
    // card's directory.
    let key = prefixes[prefixes.length - 1];
    let realm = this.#realms.get(key);
    if (!realm) {
      realm = this.#lookUpRealm(prefixes);
      this.#realms.set(key, realm);
    }
    return realm;
  }

  async #lookUpRealm(prefixes: string[]): Promise<TargetRealm> {
    let rows = (await this.#query([
      'SELECT p.realm_url, p.username, p.read,',
      '(m.archived_at IS NOT NULL) AS archived',
      'FROM realm_user_permissions p',
      'LEFT JOIN realm_metadata m ON m.url = p.realm_url',
      'WHERE p.realm_url IN (',
      ...prefixes.flatMap((prefix, i) =>
        i === 0 ? [param(prefix)] : [',', param(prefix)],
      ),
      ')',
    ] as Expression)) as unknown as {
      realm_url: string;
      username: string;
      read: boolean;
      archived: boolean | number | null;
    }[];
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
    let rows = await this.#query([
      'SELECT 1 FROM boxel_index WHERE url =',
      param(`${realmURL}realm.json`),
      'AND realm_url =',
      param(realmURL),
      "AND type = 'instance' AND (is_deleted = FALSE OR is_deleted IS NULL)",
      "AND COALESCE(search_doc->>'policy', pristine_doc->'attributes'->>'policy', '') ~ '[^[:space:]]'",
      'LIMIT 1',
    ]);
    return rows.length > 0;
  }

  // Fetches a file from another server once fewer than `OFF_SERVER_FETCHES`
  // such fetches are running, unless its server gave an earlier one no answer.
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
      if (this.#silentOrigins.has(origin)) {
        return { status: 'read-failed', answered: false };
      }
      let file = await this.#fetchSource(fileURL, accept);
      if (file.status === 'read-failed' && !file.answered) {
        this.#silentOrigins.add(origin);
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
    accept: string = SupportedMimeType.CardSource,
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
        headers: { Accept: accept },
        signal,
      });
    } catch {
      return { status: 'read-failed', answered: false };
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
