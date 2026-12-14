import type {
  ChangeStatus,
  PendingWrite,
  ReadAtRevisionResult,
  ReadHistoryParams,
  ReadHistoryResult,
  ReadTreeAtRevisionResult,
  RealmHistory,
  RealmHistoryReader,
  RecordingStatus,
  RevisionChange,
  RevisionSummary,
} from '@cardstack/runtime-common';

// ============================================================================
// A canned history for the in-browser test realm, which records none of its
// own (spec §4.7). A test describes the revisions a realm-historian would have
// recorded, oldest first, and the writes still pending in the journal; the
// realm then answers its four history operations from them, through its own
// executors, exactly as it would from a repo.
//
// Each revision names the files it changed and their content after it (null
// for a deletion). Blob ids are real git blob ids, so a revert's plan tells a
// file that already matches the revision from one that doesn't.
// ============================================================================

export interface FixtureRevision {
  author: string;
  // ISO time of the last write.
  timestamp: string;
  message: string;
  files?: Record<string, string | null>;
  trailers?: Record<string, string[]>;
  gap?: boolean;
}

interface Recorded {
  summary: Omit<RevisionSummary, 'changes'>;
  files: Record<string, string | null>;
  // Every file at this revision.
  tree: Map<string, string>;
}

const encoder = new TextEncoder();

export class HistoryFixture implements RealmHistory {
  #recorded: Recorded[] = [];
  #pending: PendingWrite[] = [];
  #names: Record<string, string>;
  #seq = 0;
  #recordedThrough = 0;

  constructor(
    opts: {
      revisions?: FixtureRevision[];
      pending?: Omit<PendingWrite, 'seq'>[];
      displayNames?: Record<string, string>;
    } = {},
  ) {
    this.#names = opts.displayNames ?? {};
    for (let revision of opts.revisions ?? []) {
      this.commit(revision);
    }
    for (let write of opts.pending ?? []) {
      this.addPending(write);
    }
  }

  // The id of the revision at `index`, oldest first.
  idOf(index: number): string {
    return this.#recorded[index].summary.id;
  }

  get latestId(): string {
    return this.#recorded[this.#recorded.length - 1].summary.id;
  }

  // Records a revision, as realm-historian would.
  commit(revision: FixtureRevision): string {
    let parent = this.#recorded[this.#recorded.length - 1];
    let tree = new Map(parent?.tree ?? []);
    for (let [path, content] of Object.entries(revision.files ?? {})) {
      if (content === null) {
        tree.delete(path);
      } else {
        tree.set(path, content);
      }
    }
    let id = (this.#recorded.length + 1).toString(16).padStart(40, '0');
    this.#recorded.push({
      summary: {
        id,
        ...(parent ? { parent: parent.summary.id } : {}),
        author: revision.author,
        timestamp: revision.timestamp,
        message: revision.message,
        trailers: revision.trailers ?? {},
        ...(revision.gap ? { gap: true } : {}),
      },
      files: revision.files ?? {},
      tree,
    });
    this.#recordedThrough = this.#seq;
    return id;
  }

  addPending(write: Omit<PendingWrite, 'seq'>): void {
    this.#pending.push({ ...write, seq: ++this.#seq });
  }

  // Records the pending writes as `revision`, as realm-historian catching up
  // would.
  recordPending(revision: FixtureRevision): string {
    let id = this.commit(revision);
    this.#pending = [];
    this.#recordedThrough = this.#seq;
    return id;
  }

  recording = async (path: string): Promise<RecordingStatus> => {
    let pending = this.#pending
      .map((write) => ({
        ...write,
        paths: write.paths.filter((p) => matches(p, path)),
      }))
      .filter((write) => write.paths.length > 0);
    return {
      realmId: 'fixture',
      recordedThrough: this.#recordedThrough,
      pending,
    };
  };

  displayNames = async (users: string[]): Promise<Map<string, string>> =>
    new Map(
      users
        .filter((user) => user in this.#names)
        .map((user) => [user, this.#names[user]]),
    );

  reader: RealmHistoryReader = {
    readHistory: (_realmId, params) => this.#readHistory(params),
    readAtRevision: (_realmId, revision, path) =>
      this.#readAtRevision(revision, path),
    readTreeAtRevision: (_realmId, revision, path) =>
      this.#readTree(revision, path),
  };

  async #readHistory(params: ReadHistoryParams): Promise<ReadHistoryResult> {
    let newestFirst = [...this.#recorded].reverse();
    let start = 0;
    if (params.before) {
      let index = newestFirst.findIndex(
        ({ summary }) => summary.id === params.before,
      );
      if (index === -1) {
        return { kind: 'revision-not-found' };
      }
      start = index + 1;
    }
    let filters = params.paths;
    let listed: RevisionSummary[] = [];
    let index = start;
    let limit = params.limit ?? 50;
    for (; index < newestFirst.length && listed.length < limit; index++) {
      let recorded = newestFirst[index];
      let changes = (await this.#changesOf(recorded)).filter(
        (change) =>
          (!filters || filters.some((f) => matches(change.path, f))) &&
          (!params.status || change.status === params.status),
      );
      let superseded = (recorded.summary.trailers['Boxel-Superseded'] ?? [])
        .length;
      let supersededUnder = (
        recorded.summary.trailers['Boxel-Superseded'] ?? []
      ).some((p) => !filters || filters.some((f) => matches(p, f)));
      if (changes.length === 0 && !(superseded > 0 && supersededUnder)) {
        continue;
      }
      listed.push({ ...recorded.summary, changes });
    }
    return {
      kind: 'history',
      revisions: listed,
      hasMore: index < newestFirst.length,
    };
  }

  async #changesOf(recorded: Recorded): Promise<RevisionChange[]> {
    let parentIndex = this.#recorded.indexOf(recorded) - 1;
    let before = this.#recorded[parentIndex]?.tree ?? new Map();
    let changes: RevisionChange[] = [];
    for (let [path, content] of Object.entries(recorded.files)) {
      let previous = before.get(path);
      let status: ChangeStatus =
        content === null ? 'D' : previous === undefined ? 'A' : 'M';
      changes.push({
        path,
        status,
        ...(previous !== undefined
          ? { beforeBlob: await blobId(previous) }
          : {}),
        ...(content !== null ? { afterBlob: await blobId(content) } : {}),
        size: encoder.encode(content ?? previous ?? '').byteLength,
      });
    }
    return changes;
  }

  #find(revision: string): Recorded | undefined {
    return this.#recorded.find(({ summary }) => summary.id === revision);
  }

  async #readAtRevision(
    revision: string,
    path: string,
  ): Promise<ReadAtRevisionResult> {
    let recorded = this.#find(revision);
    if (!recorded) {
      return { kind: 'revision-not-found' };
    }
    if (path === '/' || path.endsWith('/')) {
      let prefix = path === '/' ? '' : path;
      let entries = new Map<string, 'file' | 'directory'>();
      for (let file of recorded.tree.keys()) {
        if (file.startsWith(prefix)) {
          let rest = file.slice(prefix.length);
          let slash = rest.indexOf('/');
          entries.set(
            slash === -1 ? rest : rest.slice(0, slash),
            slash === -1 ? 'file' : 'directory',
          );
        }
      }
      return {
        kind: 'directory',
        entries: [...entries].map(([name, kind]) => ({ name, kind })),
      };
    }
    let content = recorded.tree.get(path);
    if (content === undefined) {
      let upTo = this.#recorded.slice(0, this.#recorded.indexOf(recorded));
      return upTo.some(({ tree }) => tree.has(path))
        ? { kind: 'path-deleted-at-revision' }
        : { kind: 'path-not-found-at-revision' };
    }
    return {
      kind: 'file',
      content,
      binary: false,
      size: encoder.encode(content).byteLength,
    };
  }

  async #readTree(
    revision: string,
    path?: string,
  ): Promise<ReadTreeAtRevisionResult> {
    let recorded = this.#find(revision);
    if (!recorded) {
      return { kind: 'revision-not-found' };
    }
    let filter = !path || path === '/' ? '' : path;
    let files = [];
    for (let [file, content] of recorded.tree) {
      if (matches(file, filter)) {
        files.push({
          path: file,
          id: await blobId(content),
          size: encoder.encode(content).byteLength,
        });
      }
    }
    if (files.length === 0 && filter && !filter.endsWith('/')) {
      return { kind: 'path-not-found-at-revision' };
    }
    return { kind: 'tree', files };
  }
}

// Whether `path` is under `filter`: the whole realm (`''` or `/`), a
// directory ending in `/`, or the file itself.
function matches(path: string, filter: string): boolean {
  if (filter === '' || filter === '/') {
    return true;
  }
  return filter.endsWith('/') ? path.startsWith(filter) : path === filter;
}

// The id git gives a blob of this text, in SHA-1 format.
async function blobId(content: string): Promise<string> {
  let bytes = encoder.encode(content);
  let header = encoder.encode(`blob ${bytes.byteLength}\0`);
  let object = new Uint8Array(header.byteLength + bytes.byteLength);
  object.set(header);
  object.set(bytes, header.byteLength);
  let digest = await crypto.subtle.digest('SHA-1', object);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}
