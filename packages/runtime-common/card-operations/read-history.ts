import { logger } from '../log.ts';
import type { LocalPath } from '../paths.ts';
import {
  DEFAULT_HISTORY_LIMIT,
  MAX_HISTORY_LIMIT,
  TRAILERS,
  type ChangeStatus,
  type PendingWrite,
  type RealmHistoryReader,
  type RevisionSummary,
} from '../realm-history.ts';
import type { RecordingStatus } from '../realm-history-status.ts';
import {
  localPathFor,
  pathsFor,
  realmPathOf,
  type OperationCore,
} from './dispatch.ts';
import {
  contentCardChain,
  storedCardChain,
  type GateDecision,
} from './gate.ts';
import { recordSafely } from './telemetry.ts';
import type { RevertAccess } from './dry-run-revert.ts';
import {
  OperationFailure,
  type OperationHistoryResult,
  type OperationRequest,
} from './types.ts';

// ============================================================================
// The `readHistory` executor, and what both history reads share.
//
// A realm's history is the git repo realm-historian keeps for it. The realm
// server reads that repo itself, through a `RealmHistoryReader`, and never
// calls realm-historian. Every answer also says how far recording has got:
// `recordedThrough` is the journal sequence number of the last write
// recorded, and `pending` lists the writes under the path the journal holds
// and the repo doesn't yet, so a caller can tell a write still on its way from
// one that never happened.
//
// The target is a path in the realm, carried by `RealmPath`: a file, a
// directory (its URL ends in `/`), or the realm's root for the whole realm. A
// card's id names its `.json`, which `canonicalizeTarget` settles before the
// gate places the target, so a deleted card is read by the id it had.
//
// Who may read it is settled before this runs. Both operations need the
// realm's write permission, or a policy grant on `RealmPath` whose paths
// cover the target. A caller admitted only through a grant never sees the
// realm's authorization cards or a path the realm ignores, even under a grant
// on `/`: they are left out of the revisions, their changes, the pending
// writes, and the files and listings at a revision (ADR 024 §1.5).
// ============================================================================

// What the realm hands the history operations. A core without it records no
// history, as the in-browser realm records none, and both operations answer
// `history-unavailable`.
export interface OperationHistoryAccess {
  reader: RealmHistoryReader;
  // The realm's id and how far recording has got for writes under `path`
  // (`''` for the whole realm, a directory ending in `/`, or a file), or
  // undefined for a realm whose history was never turned on.
  recording(path: string): Promise<RecordingStatus | undefined>;
  // The display names of Matrix users, looked up when they are read. A user
  // with no profile, or one the lookup can't reach, is left out.
  displayNames(users: string[]): Promise<Map<string, string>>;
  // What a revert reads and writes besides the repo. A core without it
  // reverts nothing, and both revert operations answer `history-unavailable`.
  revert?: RevertAccess;
}

// The path a history operation reads, as the realm resolved its target.
export interface HistoryPath {
  // Relative to the realm's root: `''` for the whole realm, a directory with
  // its trailing `/`, or a file.
  path: string;
  directory: boolean;
  url: URL;
}

export function historyPathOf(
  core: OperationCore,
  request: OperationRequest,
): HistoryPath {
  let { target } = request;
  if (target.kind !== 'instance') {
    throw new OperationFailure({
      status: 400,
      code: 'invalid-params',
      title: 'History needs a path',
      detail: `operation "${request.name}" reads the history of a path in the realm, and a type is not one`,
    });
  }
  let url = new URL(target.url);
  return { ...realmPathOf(core, url), url };
}

// What a caller admitted only through a policy grant may not see of the
// realm's history: the realm's config card, every policy card, and the paths
// the realm ignores (ADR 024 §1.5). A policy card is any card of `RealmPolicy`
// or a subtype, whether or not the realm's policy key names it, judged as the
// gate judges stored bytes: by the content on disk, and, where a read reaches
// a file's content at a revision, by that content too, so a policy card that
// has since been deleted or rewritten stays out of sight. A card whose type
// can't be read might be a policy card, so it is hidden as well. A caller the
// realm's own permissions let write sees everything.
export class HistoryVisibility {
  #core: OperationCore;
  #grantOnly: boolean;
  #contentAt: ContentAt | undefined;
  #policyPath: Promise<string | undefined> | undefined;
  #hidden = new Map<string, Promise<boolean>>();
  #hiddenAt = new Map<string, Promise<boolean>>();

  // `contentAt` reads a file at a revision, for judging what it held then.
  constructor(
    core: OperationCore,
    decision: GateDecision | undefined,
    contentAt?: ContentAt,
  ) {
    this.#core = core;
    // An absent decision is judged as a grant's, so a caller that forgets to
    // pass one is shown less, never more.
    this.#grantOnly = decision?.kind !== 'coarse';
    this.#contentAt = contentAt;
  }

  get grantOnly(): boolean {
    return this.#grantOnly;
  }

  // Whether the caller may not see `path`, judged by what is stored now.
  async hides(path: string): Promise<boolean> {
    if (!this.#grantOnly) {
      return false;
    }
    let hidden = this.#hidden.get(path);
    if (!hidden) {
      hidden = this.#judge(path);
      this.#hidden.set(path, hidden);
    }
    return await hidden;
  }

  // Whether the caller may not see `path`, judged by what is stored now and by
  // what it held at each of `revisions`.
  async hidesAt(
    path: string,
    revisions: (string | undefined)[],
  ): Promise<boolean> {
    if (!this.#grantOnly) {
      return false;
    }
    if (await this.hides(path)) {
      return true;
    }
    if (!path.endsWith('.json') || !this.#contentAt) {
      return false;
    }
    for (let revision of revisions) {
      if (revision && (await this.#hiddenAtRevision(path, revision))) {
        return true;
      }
    }
    return false;
  }

  async #judge(path: string): Promise<boolean> {
    if (path === 'realm.json' || path === (await this.#policyPathOf())) {
      return true;
    }
    if (await this.#core.isIgnored(pathsFor(this.#core).fileURL(path))) {
      return true;
    }
    return (
      path.endsWith('.json') &&
      isPolicyChain(
        this.#core,
        await storedCardChain(this.#core, path as LocalPath),
      )
    );
  }

  #hiddenAtRevision(path: string, revision: string): Promise<boolean> {
    let key = `${revision}\0${path}`;
    let hidden = this.#hiddenAt.get(key);
    if (!hidden) {
      hidden = (async () => {
        let content = await this.#contentAt!(revision, path);
        if (content === undefined) {
          return false;
        }
        // Content too large to read whole can't be judged, and could still
        // be read a range at a time.
        if (content === UNJUDGED) {
          return true;
        }
        return isPolicyChain(
          this.#core,
          await contentCardChain(this.#core, path as LocalPath, content),
        );
      })();
      this.#hiddenAt.set(key, hidden);
    }
    return hidden;
  }

  #policyPathOf(): Promise<string | undefined> {
    return (this.#policyPath ??= (async () => {
      let pointer = await this.#core.policy?.policyCard();
      if (!pointer) {
        return undefined;
      }
      let local: LocalPath;
      try {
        local = localPathFor(this.#core, new URL(pointer));
      } catch {
        return undefined;
      }
      return local.endsWith('.json') ? local : `${local}.json`;
    })());
  }
}

// A file's text at a revision, undefined where it held no text then, or
// `UNJUDGED` where it was too large to read whole.
export type ContentAt = (
  revision: string,
  path: string,
) => Promise<string | typeof UNJUDGED | undefined>;

export const UNJUDGED = Symbol('unjudged');

// Reads a file's text at a revision through the realm's history.
export function contentAtRevision(
  history: OperationHistoryAccess,
  realmId: string,
): ContentAt {
  return async (revision, path) => {
    let result;
    try {
      result = await history.reader.readAtRevision(realmId, revision, path);
    } catch (e: unknown) {
      // A revision the reader refuses holds nothing to judge, and the read
      // that follows refuses it for the caller.
      if (e instanceof Error && e.name === 'HistoryRequestError') {
        return undefined;
      }
      throw e;
    }
    if (result.kind === 'too-large') {
      return UNJUDGED;
    }
    return result.kind === 'file' && !result.binary
      ? result.content
      : undefined;
  };
}

// A chain that can't be read might be a policy card's.
function isPolicyChain(
  core: OperationCore,
  chain: string[] | 'not-a-card' | undefined,
): boolean {
  if (chain === 'not-a-card') {
    return false;
  }
  return !chain || core.policy?.isPolicyCard(chain) !== false;
}

// The answer of a realm with no history.
export function historyUnavailable(): OperationHistoryResult {
  return { history: { kind: 'history-unavailable' } };
}

// A history read the realm couldn't make, as the caller is told it.
export function historyFailure(request: OperationRequest, e: unknown): unknown {
  // The reader's refusal of a malformed request, such as a revision that
  // isn't one. Matched by name: realm-historian's class isn't reachable from
  // here.
  if (e instanceof Error && e.name === 'HistoryRequestError') {
    return new OperationFailure({
      status: 400,
      code: 'invalid-params',
      title: 'Invalid history request',
      detail: e.message,
      meta: { operation: request.name },
    });
  }
  return e;
}

export function stringParam(
  request: OperationRequest,
  name: string,
): string | undefined {
  let value = request.params?.[name];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string' || value.length === 0) {
    throw invalidParam(request, `\`${name}\` should be a non-empty string`);
  }
  return value;
}

export function invalidParam(
  request: OperationRequest,
  detail: string,
): OperationFailure {
  return new OperationFailure({
    status: 400,
    code: 'invalid-params',
    title: 'Invalid history request',
    detail: `operation "${request.name}": ${detail}`,
    meta: { operation: request.name },
  });
}

// The writes still pending under the path that the caller may see, each with
// its author's display name and only the paths the caller may see.
export async function visiblePending(
  pending: PendingWrite[],
  visibility: HistoryVisibility,
): Promise<PendingWrite[]> {
  let visible: PendingWrite[] = [];
  for (let write of pending) {
    let paths: string[] = [];
    for (let path of write.paths) {
      if (!(await visibility.hides(path))) {
        paths.push(path);
      }
    }
    // A write that names no paths, a scan, is the realm's as a whole.
    if (paths.length === 0 && write.paths.length > 0) {
      continue;
    }
    visible.push({ ...write, paths });
  }
  return visible;
}

// The display names of the authors an answer names, as an object a caller
// reads by Matrix user id.
export async function authorNames(
  history: OperationHistoryAccess,
  authors: Iterable<string>,
): Promise<Record<string, string>> {
  let users = [...new Set(authors)].filter((author) => author.startsWith('@'));
  if (users.length === 0) {
    return {};
  }
  return Object.fromEntries(await history.displayNames(users));
}

// One record per history read: which operation, how long it took and how
// much it answered with.
export const HISTORY_READ_CHANNEL = 'boxel:history-read';

export interface HistoryReadEvent {
  realm: string;
  operation:
    | 'readHistory'
    | 'readAtRevision'
    | 'dryRunRevert'
    | 'revertHistory';
  // `history`, `file`, `directory` or the refusal the reader gave, such as
  // `revision-not-found`, or `failed` for a read that threw.
  outcome: string;
  durationMs: number;
  // The answer's size as JSON, in bytes.
  responseBytes: number;
  revisions?: number;
  pending?: number;
}

let historyReadSink: ((event: HistoryReadEvent) => void) | undefined;

export function setHistoryReadSink(
  sink: ((event: HistoryReadEvent) => void) | undefined,
): void {
  historyReadSink = sink;
}

let historyReadLog: ReturnType<typeof logger> | undefined;

export function emitHistoryRead(event: HistoryReadEvent): void {
  recordSafely('history read', () => {
    if (historyReadSink) {
      historyReadSink(event);
      return;
    }
    (historyReadLog ??= logger(HISTORY_READ_CHANNEL)).info(
      JSON.stringify({ channel: HISTORY_READ_CHANNEL, ...event }),
    );
  });
}

// Runs a history read and records it.
export async function recordedHistoryRead(
  core: OperationCore,
  operation: HistoryReadEvent['operation'],
  read: () => Promise<OperationHistoryResult>,
): Promise<OperationHistoryResult> {
  let started = performance.now();
  let result: OperationHistoryResult;
  try {
    result = await read();
  } catch (e: unknown) {
    emitHistoryRead({
      realm: core.realmURL,
      operation,
      outcome: 'failed',
      durationMs: Math.round(performance.now() - started),
      responseBytes: 0,
    });
    throw e;
  }
  let { history } = result;
  let revisions = history.revisions;
  let pending = history.pending;
  emitHistoryRead({
    realm: core.realmURL,
    operation,
    outcome: String(history.kind),
    durationMs: Math.round(performance.now() - started),
    responseBytes: JSON.stringify(history).length,
    ...(Array.isArray(revisions) ? { revisions: revisions.length } : {}),
    ...(Array.isArray(pending) ? { pending: pending.length } : {}),
  });
  return result;
}

const STATUSES: readonly ChangeStatus[] = ['A', 'M', 'D'];

// How many pages of the reader one `readHistory` reads for a grant-only
// caller before it answers with what it found.
const MAX_PAGES_READ = 10;

// `readHistory({ limit, before, includeDiffs, status, correlationId })` on a
// path: the revisions that changed it, newest first.
export async function readHistoryOperation(
  core: OperationCore,
  request: OperationRequest,
  decision: GateDecision | undefined,
): Promise<OperationHistoryResult> {
  let history = core.history;
  if (!history) {
    return historyUnavailable();
  }
  let target = historyPathOf(core, request);
  let params = readHistoryParams(request);
  return await recordedHistoryRead(core, 'readHistory', async () => {
    let recording = await history.recording(target.path);
    if (!recording) {
      return historyUnavailable();
    }
    let visibility = new HistoryVisibility(
      core,
      decision,
      contentAtRevision(history, recording.realmId),
    );
    // Whether the reader's list of each revision's changes is narrower than
    // the revision: it keeps only the changes the path and status filters
    // match.
    let filtered = target.path !== '' || params.status !== undefined;
    // A page of revisions a grant-only caller may see. Revisions they may
    // not see are left out, so the reader is read a page at a time until the
    // page is full or the history runs out, at most `MAX_PAGES_READ` times.
    // Past that, `nextBefore` says where to continue.
    let revisions: RevisionSummary[] = [];
    let before = params.before;
    let hasMore = false;
    let diffsTruncated = false;
    let nextBefore: string | undefined;
    for (let page = 0; page < MAX_PAGES_READ; page++) {
      let result;
      try {
        result = await history.reader.readHistory(recording.realmId, {
          ...(target.path === '' ? {} : { paths: [target.path] }),
          ...params,
          ...(before ? { before } : {}),
        });
      } catch (e: unknown) {
        throw historyFailure(request, e);
      }
      if (result.kind !== 'history') {
        if (page === 0) {
          return { history: { kind: result.kind } };
        }
        break;
      }
      diffsTruncated ||= Boolean(result.diffsTruncated);
      hasMore = result.hasMore;
      nextBefore = undefined;
      for (let [index, revision] of result.revisions.entries()) {
        let visible = await visibleRevision(
          revision,
          target,
          visibility,
          filtered,
        );
        if (!visible) {
          continue;
        }
        revisions.push(visible);
        if (revisions.length === params.limit) {
          hasMore ||= index < result.revisions.length - 1;
          break;
        }
      }
      let last = result.revisions[result.revisions.length - 1];
      if (revisions.length === params.limit || !hasMore || !last) {
        break;
      }
      before = last.id;
      nextBefore = last.id;
    }
    let pending = await visiblePending(recording.pending, visibility);
    let names = await authorNames(history, [
      ...revisions.map(({ author }) => author),
      ...pending.map(({ author }) => author),
    ]);
    return {
      history: {
        kind: 'history',
        path: target.path === '' ? '/' : target.path,
        revisions,
        hasMore,
        // Where to continue when every revision read was one the caller
        // may not see: a page can then hold fewer than `limit`, or none.
        ...(hasMore && nextBefore ? { nextBefore } : {}),
        ...(diffsTruncated ? { diffsTruncated: true } : {}),
        recordedThrough: recording.recordedThrough,
        pending,
        ...(recording.pendingTruncated ? { pendingTruncated: true } : {}),
        authors: names,
      },
    };
  });
}

function readHistoryParams(request: OperationRequest) {
  let params = request.params ?? {};
  let limit = params.limit ?? DEFAULT_HISTORY_LIMIT;
  if (
    typeof limit !== 'number' ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > MAX_HISTORY_LIMIT
  ) {
    throw invalidParam(
      request,
      `\`limit\` should be a whole number from 1 to ${MAX_HISTORY_LIMIT}`,
    );
  }
  let includeDiffs = params.includeDiffs ?? true;
  if (typeof includeDiffs !== 'boolean') {
    throw invalidParam(request, '`includeDiffs` should be true or false');
  }
  let status = params.status;
  if (status !== undefined && !STATUSES.includes(status as ChangeStatus)) {
    throw invalidParam(request, '`status` should be "A", "M" or "D"');
  }
  let before = stringParam(request, 'before');
  let correlationId = stringParam(request, 'correlationId');
  return {
    limit,
    includeDiffs,
    ...(before ? { before } : {}),
    ...(status ? { status: status as ChangeStatus } : {}),
    ...(correlationId ? { correlationId } : {}),
  };
}

// A revision as the caller may see it, or undefined where it changed nothing
// they may see.
//
// The reader's path filter is git's literal pathspec, which matches a file of
// the filter's name and anything under a directory of that name. A file's
// history is the file's alone, so its changes are matched again here: a
// revision in which the path was a directory lists none of the files that
// were in it.
//
// For a caller admitted only through a grant, the changes they may not see
// are left out with their paths, judged by what each path holds now and what
// it held at the revision and its parent. A revision that changed nothing
// else is left out whole. One that changed something else is told in terms of
// what is left: its message is written again from the changes that remain,
// `Boxel-Superseded` and `Boxel-Includes-Superseded` keep only the paths that
// remain under the target, and `Boxel-Write-Count`, `Boxel-Operation-Ids` and
// `Boxel-Correlation-Ids` are left out, since they count or name writes to the
// paths that went too. On a filtered read every revision is told this way.
async function visibleRevision(
  revision: RevisionSummary,
  target: HistoryPath,
  visibility: HistoryVisibility,
  filtered: boolean,
): Promise<RevisionSummary | undefined> {
  let changes = target.directory
    ? revision.changes
    : revision.changes.filter((change) => change.path === target.path);
  if (changes.length === 0 && revision.changes.length > 0) {
    return undefined;
  }
  let shown = [];
  for (let change of changes) {
    if (
      !(await visibility.hidesAt(change.path, [revision.id, revision.parent]))
    ) {
      shown.push(change);
    }
  }
  let superseded = await visibleTrailerPaths(
    revision.trailers[TRAILERS.superseded],
    target,
    visibility,
    (value) => value,
  );
  let includesSuperseded = await visibleTrailerPaths(
    revision.trailers[TRAILERS.includesSuperseded],
    target,
    visibility,
    (value) => value.slice(value.indexOf(' ') + 1),
  );
  // The reader's change list for a filtered read leaves out the changes
  // outside the filters, so whether one of those was hidden can't be told
  // from it, and a grant-only caller is answered as though one was.
  let elided =
    (visibility.grantOnly && filtered) ||
    shown.length < revision.changes.length ||
    superseded.length < (revision.trailers[TRAILERS.superseded]?.length ?? 0) ||
    includesSuperseded.length <
      (revision.trailers[TRAILERS.includesSuperseded]?.length ?? 0);
  if (!elided) {
    return revision;
  }
  // A superseded write's revision changed no path itself: its trailer says
  // which, and it is listed only while one of those is visible.
  if (
    shown.length === 0 &&
    superseded.length === 0 &&
    (revision.changes.length > 0 ||
      (revision.trailers[TRAILERS.superseded]?.length ?? 0) > 0)
  ) {
    return undefined;
  }
  let trailers: Record<string, string[]> = { ...revision.trailers };
  delete trailers[TRAILERS.writeCount];
  // Ids that may name writes to the paths left out.
  if (visibility.grantOnly) {
    delete trailers[TRAILERS.operationIds];
    delete trailers[TRAILERS.correlationIds];
  }
  setOrDelete(trailers, TRAILERS.superseded, superseded);
  setOrDelete(trailers, TRAILERS.includesSuperseded, includesSuperseded);
  return {
    ...revision,
    message: changesMessage(
      shown.length > 0
        ? shown
        : superseded.map((path) => ({ path, status: 'M' as const })),
    ),
    trailers,
    changes: shown,
  };
}

// The trailer values a caller may see. One admitted only through a grant sees
// only the paths under the target they read, since the gate admitted them to
// that target and no further.
async function visibleTrailerPaths(
  values: string[] | undefined,
  target: HistoryPath,
  visibility: HistoryVisibility,
  pathOf: (value: string) => string,
): Promise<string[]> {
  let visible: string[] = [];
  for (let value of values ?? []) {
    let path = pathOf(value);
    if (
      visibility.grantOnly &&
      !(target.directory ? path.startsWith(target.path) : path === target.path)
    ) {
      continue;
    }
    if (!(await visibility.hides(path))) {
      visible.push(value);
    }
  }
  return visible;
}

function setOrDelete(
  trailers: Record<string, string[]>,
  key: string,
  values: string[],
): void {
  if (values.length > 0) {
    trailers[key] = values;
  } else {
    delete trailers[key];
  }
}

const VERBS = { A: 'Add', M: 'Update', D: 'Delete' } as const;
const LOWER_VERBS = { A: 'add', M: 'update', D: 'delete' } as const;

// A revision's subject written from the changes a caller may see, in the
// words realm-historian writes one in (`revisionMessage` in its
// `repo-format.ts`): `Update Author/jane.json`, `Update 3 files in Author/`,
// or `Add 1 file, update 2 and delete 1 in Author/`.
export function changesMessage(
  changes: { path: string; status: ChangeStatus }[],
): string {
  if (changes.length === 0) {
    return 'Changes';
  }
  if (changes.length === 1) {
    let [{ path, status }] = changes;
    return `${VERBS[status]} ${path}`;
  }
  let directory = commonDirectory(changes.map(({ path }) => path));
  let where = directory ? ` in ${directory}` : '';
  let counts = { A: 0, M: 0, D: 0 };
  for (let { status } of changes) {
    counts[status]++;
  }
  let present = STATUSES.filter((status) => counts[status] > 0);
  if (present.length === 1) {
    let [status] = present;
    return `${VERBS[status]} ${counts[status]} files${where}`;
  }
  let parts = present.map((status, index) => {
    let count = counts[status];
    return index === 0
      ? `${VERBS[status]} ${count} ${count === 1 ? 'file' : 'files'}`
      : `${LOWER_VERBS[status]} ${count}`;
  });
  let last = parts.pop()!;
  return `${parts.join(', ')} and ${last}${where}`;
}

function commonDirectory(paths: string[]): string {
  let directories = paths.map((path) =>
    path.slice(0, path.lastIndexOf('/') + 1),
  );
  let common = directories[0] ?? '';
  for (let directory of directories.slice(1)) {
    while (common && !directory.startsWith(common)) {
      common = common.slice(0, common.lastIndexOf('/', common.length - 2) + 1);
    }
  }
  return common;
}
