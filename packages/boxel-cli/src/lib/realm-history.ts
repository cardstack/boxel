import { ensureTrailingSlash } from '@cardstack/runtime-common/paths';
import { SupportedMimeType } from '@cardstack/runtime-common/supported-mime-type';
import type { ProfileManager } from './profile-manager.ts';
import { resolveRealmAuthenticator } from './auth-resolver.ts';
import type { RealmIdentifier } from '@cardstack/runtime-common/realm-identifiers';
import { resolveRealmIdentifier } from './resolve-realm-identifier.ts';
import type { RealmAuthenticator } from './realm-authenticator.ts';

// A realm's revision history, read from the realm server through the
// `readHistory` and `readAtRevision` operations on its `_operations`
// endpoint. realm-historian records every write to the realm, whoever made
// it (the app, the AI assistant, anyone's CLI), as git revisions; the realm
// server reads them back. Both operations need write access to the realm, or a
// policy grant for them.

// Mirrors of `RevisionSummary` and `PendingWrite` in
// @cardstack/runtime-common/realm-history, kept local so the CLI doesn't pull
// that module's graph into its bundle.
export interface RevisionChange {
  path: string;
  status: 'A' | 'M' | 'D';
  // Git blob ids. They identify content within history only.
  beforeBlob?: string;
  afterBlob?: string;
  size?: number;
  diff?: string;
  diffOmitted?: 'binary' | 'too-large' | 'budget' | 'content-not-kept';
}

export interface RevisionSummary {
  id: string;
  parent?: string;
  // A Matrix user id, or `boxel-system`.
  author: string;
  timestamp: string;
  message: string;
  // The `Boxel-*` trailers by their git names, such as `Boxel-Channel`.
  trailers: Record<string, string[]>;
  gap?: boolean;
  changes: RevisionChange[];
}

export interface PendingWrite {
  seq: number;
  author: string;
  channel: string;
  correlationId?: string;
  occurredAt: string;
  paths: string[];
}

// How far recording has got, on every answer that reached the realm's
// history: `recordedThrough` is the last journal entry recorded, `pending`
// the writes under the path made since, and `authors` the display names of
// the Matrix users the answer names.
export interface HistoryRecording {
  recordedThrough: number;
  pending: PendingWrite[];
  pendingTruncated?: boolean;
  authors: Record<string, string>;
}

export type HistoryPage = {
  kind: 'history';
  path: string;
  // Newest first.
  revisions: RevisionSummary[];
  hasMore: boolean;
  // Where the next page starts when it isn't the last revision listed.
  nextBefore?: string;
  diffsTruncated?: boolean;
} & HistoryRecording;

export type HistoryAnswer =
  | HistoryPage
  | { kind: 'revision-not-found' }
  | { kind: 'history-unavailable' };

export type AtRevisionContent =
  | {
      kind: 'file';
      // UTF-8 text, or base64 when `binary` is set (always for a range).
      content: string;
      binary: boolean;
      size: number;
      range?: { start: number; length: number };
    }
  | {
      kind: 'directory';
      entries: { name: string; kind: 'file' | 'directory' }[];
    }
  | { kind: 'too-large'; size: number }
  | { kind: 'content-not-kept'; size: number }
  | {
      kind:
        | 'revision-not-found'
        | 'path-not-found-at-revision'
        | 'path-deleted-at-revision';
    };

export type AtRevisionAnswer =
  | (AtRevisionContent & HistoryRecording & { path: string; revision: string })
  | { kind: 'history-unavailable' };

export type HistoryCallResult<T> =
  | { ok: true; answer: T }
  | { ok: false; status?: number; code?: string; error: string };

export interface HistoryRequestOptions {
  profileManager?: ProfileManager;
  /** @internal Test hook: supply an already-constructed authenticator. */
  authenticator?: RealmAuthenticator;
}

export interface ReadHistoryOptions extends HistoryRequestOptions {
  /** 1 to 500. The realm's default is 50. */
  limit?: number;
  /** A revision a previous page ended on: the listing continues after it. */
  before?: string;
  /** Include each change's diff. Defaults to false. */
  includeDiffs?: boolean;
}

/**
 * List the revisions that changed `path` in a realm, newest first, with the
 * writes not yet recorded. `path` is a file, a directory ending in `/`, or `/`
 * (the default) for the whole realm.
 */
export async function readRealmHistory(
  realmUrl: RealmIdentifier,
  path = '/',
  options: ReadHistoryOptions = {},
): Promise<HistoryCallResult<HistoryAnswer>> {
  return await invokeHistoryOperation<HistoryAnswer>(
    realmUrl,
    'readHistory',
    path,
    {
      includeDiffs: options.includeDiffs ?? false,
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
      ...(options.before ? { before: options.before } : {}),
    },
    options,
  );
}

/**
 * A file's content or a directory's listing as it was at `revision`. A
 * directory is named with a trailing `/`; `/` is the realm's root.
 */
export async function readRealmAtRevision(
  realmUrl: RealmIdentifier,
  revision: string,
  path: string,
  options: HistoryRequestOptions & {
    range?: { start: number; length: number };
  } = {},
): Promise<HistoryCallResult<AtRevisionAnswer>> {
  return await invokeHistoryOperation<AtRevisionAnswer>(
    realmUrl,
    'readAtRevision',
    path,
    { revision, ...(options.range ? { range: options.range } : {}) },
    options,
  );
}

// The largest part of a file one `readAtRevision` asks for when the whole of
// it is too large for one answer. Halved when the realm refuses it.
const RANGE_BYTES = 4 * 1024 * 1024;

/**
 * A file's bytes at `revision`, read a range at a time. For a file the realm
 * answered `too-large` for.
 */
export async function readRealmFileBytesAtRevision(
  realmUrl: RealmIdentifier,
  revision: string,
  path: string,
  size: number,
  options: HistoryRequestOptions = {},
): Promise<HistoryCallResult<Buffer>> {
  let parts: Buffer[] = [];
  let start = 0;
  let length = RANGE_BYTES;
  while (start < size) {
    let result = await readRealmAtRevision(realmUrl, revision, path, {
      ...options,
      range: { start, length: Math.min(length, size - start) },
    });
    if (!result.ok) {
      return result;
    }
    let answer = result.answer;
    if (answer.kind === 'too-large' && length > 1) {
      length = Math.floor(length / 2);
      continue;
    }
    if (answer.kind !== 'file' || !answer.range) {
      return {
        ok: false,
        code: answer.kind,
        error: `reading ${path} at ${revision} a range at a time answered ${answer.kind}`,
      };
    }
    if (answer.range.length === 0) {
      break;
    }
    parts.push(Buffer.from(answer.content, 'base64'));
    start += answer.range.length;
  }
  return { ok: true, answer: Buffer.concat(parts) };
}

export interface FoundRevision {
  revision: RevisionSummary;
  authors: Record<string, string>;
  diffsTruncated?: boolean;
}

// How many revisions each page of the search for a revision reads.
const SEARCH_PAGE = 500;

/**
 * One revision, with its diffs, by its id or an abbreviation of it. The
 * realm's history is read from the newest revision back until it is found.
 */
export async function findRealmRevision(
  realmUrl: RealmIdentifier,
  revision: string,
  options: HistoryRequestOptions = {},
): Promise<
  HistoryCallResult<
    | ({ kind: 'revision' } & FoundRevision)
    | { kind: 'revision-not-found' }
    | { kind: 'ambiguous'; matches: string[] }
    | { kind: 'history-unavailable' }
  >
> {
  let wanted = revision.toLowerCase();
  let before: string | undefined;
  // The revision listed just before the one found, newer than it.
  let previous: string | undefined;
  let matches: { summary: RevisionSummary; previous?: string }[] = [];
  for (;;) {
    let page = await readRealmHistory(realmUrl, '/', {
      ...options,
      limit: SEARCH_PAGE,
      includeDiffs: false,
      ...(before ? { before } : {}),
    });
    if (!page.ok) {
      return page;
    }
    let answer = page.answer;
    if (answer.kind !== 'history') {
      return { ok: true, answer: { kind: answer.kind } };
    }
    for (let summary of answer.revisions) {
      if (summary.id.startsWith(wanted)) {
        matches.push({ summary, ...(previous ? { previous } : {}) });
      }
      previous = summary.id;
    }
    // The search ends with the page that found a match. An abbreviation that
    // matches two revisions on that page is refused as ambiguous.
    if (matches.length > 0 || !answer.hasMore) {
      break;
    }
    before = answer.nextBefore ?? previous;
    if (!before) {
      break;
    }
  }
  if (matches.length === 0) {
    return { ok: true, answer: { kind: 'revision-not-found' } };
  }
  if (matches.length > 1) {
    return {
      ok: true,
      answer: {
        kind: 'ambiguous',
        matches: matches.map(({ summary }) => summary.id),
      },
    };
  }
  let [{ summary, previous: newer }] = matches;
  // The search saw only the pages up to the match, so an abbreviation is
  // checked against the whole history the way `readAtRevision` checks it
  // (`git rev-parse --verify`, which refuses an ambiguous one): `show` with
  // and without a path then agree on what it names.
  if (wanted !== summary.id) {
    let check = await readRealmAtRevision(realmUrl, wanted, '/', options);
    if (!check.ok) {
      return check;
    }
    if (check.answer.kind === 'revision-not-found') {
      return {
        ok: true,
        answer: { kind: 'ambiguous', matches: [summary.id] },
      };
    }
  }
  // The revision again, with its diffs: the page that starts just after the
  // revision listed before it. The newest revision has none before it, and a
  // revision recorded since the search would come first, so that read takes a
  // few.
  let detail = await readRealmHistory(realmUrl, '/', {
    ...options,
    limit: newer ? 1 : 3,
    includeDiffs: true,
    ...(newer ? { before: newer } : {}),
  });
  if (!detail.ok) {
    return detail;
  }
  let found =
    detail.answer.kind === 'history'
      ? detail.answer.revisions.find(({ id }) => id === summary.id)
      : undefined;
  let authors = detail.answer.kind === 'history' ? detail.answer.authors : {};
  // Diffs left out of the answer: past its budget, or, when the read missed
  // the revision, all of them.
  let diffsTruncated =
    !found || found.changes.some(({ diffOmitted }) => diffOmitted === 'budget');
  return {
    ok: true,
    answer: {
      kind: 'revision',
      revision: found ?? summary,
      authors,
      ...(diffsTruncated ? { diffsTruncated: true } : {}),
    },
  };
}

export interface RevertPlanEntry {
  path: string;
  action: 'create' | 'write' | 'delete';
  diff?: string;
  diffOmitted?: 'binary' | 'too-large' | 'budget';
}

export interface NotRestorable {
  path: string;
  size: number;
  reason: 'content-not-kept' | 'too-large' | 'reserved';
}

export type RevertPlanAnswer =
  | ({
      kind: 'revert-plan';
      path: string;
      revision: string;
      // Sorted by path. Empty when the path already matches the revision.
      plan: RevertPlanEntry[];
      diffsTruncated?: boolean;
      warnings: {
        // Files the revert leaves as they are, since history can't restore
        // them.
        notRestorable: NotRestorable[];
        // Links the realm would hold broken once the revert is applied.
        brokenLinks: { from: string; to: string }[];
        // The index was behind, so links to removed cards may be missing.
        incomplete?: boolean;
      };
      // Pass to `revertRealmPath` to apply exactly this plan.
      previewToken: string;
    } & Omit<HistoryRecording, 'pendingTruncated'> & {
        pendingTruncated?: boolean;
      })
  | { kind: 'revision-not-found' }
  | { kind: 'history-unavailable' };

export type RevertAnswer =
  | {
      kind: 'reverted';
      path: string;
      revision: string;
      forced?: boolean;
      changes: { path: string; action: 'create' | 'write' | 'delete' }[];
      notRestorable: NotRestorable[];
    }
  | { kind: 'revision-not-found' }
  | { kind: 'history-unavailable' };

/**
 * Preview reverting `path` (a file, a directory ending in `/`, or `/` for
 * the whole realm) to `revision`: the files it would write, create and
 * delete, with diffs, warnings, and a token that applies exactly this plan.
 * Writes nothing.
 */
export async function dryRunRealmRevert(
  realmUrl: RealmIdentifier,
  revision: string,
  path = '/',
  options: HistoryRequestOptions = {},
): Promise<HistoryCallResult<RevertPlanAnswer>> {
  return await invokeHistoryOperation<RevertPlanAnswer>(
    realmUrl,
    'dryRunRevert',
    path,
    { revision },
    options,
  );
}

/**
 * Revert `path` to `revision` as one new revision. Needs the `previewToken`
 * of a dry run of the same revert, which the realm refuses with a 409
 * (`code: 'version-conflict'`) when anything under the path changed since,
 * unless `force` is set.
 */
export async function revertRealmPath(
  realmUrl: RealmIdentifier,
  revision: string,
  path = '/',
  options: HistoryRequestOptions &
    ({ previewToken: string; force?: false } | { force: true }),
): Promise<HistoryCallResult<RevertAnswer>> {
  return await invokeHistoryOperation<RevertAnswer>(
    realmUrl,
    'revertHistory',
    path,
    {
      revision,
      ...('previewToken' in options && options.previewToken
        ? { previewToken: options.previewToken }
        : {}),
      ...(options.force ? { force: true } : {}),
    },
    options,
  );
}

// Invokes one history operation on a path in the realm.
async function invokeHistoryOperation<T>(
  realmUrl: RealmIdentifier,
  name: 'readHistory' | 'readAtRevision' | 'dryRunRevert' | 'revertHistory',
  path: string,
  data: Record<string, unknown>,
  options: HistoryRequestOptions,
): Promise<HistoryCallResult<T>> {
  let resolvedRealm = await resolveRealmIdentifier(realmUrl, {
    profileManager: options.profileManager,
  });
  if (!resolvedRealm.ok) {
    return { ok: false, error: resolvedRealm.error };
  }
  let realm = ensureTrailingSlash(resolvedRealm.url);
  let resolution = resolveRealmAuthenticator({
    realmUrl: realm,
    profileManager: options.profileManager,
    authenticator: options.authenticator,
  });
  if (!resolution.ok) {
    return { ok: false, error: resolution.error };
  }
  let relative = path.replace(/^\/+/, '');
  let href = relative ? new URL(relative, realm).href : realm;

  let response: Response;
  try {
    response = await resolution.authenticator.authedRealmFetch(
      new URL('_operations', realm).href,
      {
        method: 'POST',
        headers: {
          Accept: SupportedMimeType.BoxelOperations,
          'Content-Type': SupportedMimeType.BoxelOperations,
        },
        body: JSON.stringify({
          'boxel:operations': [
            { op: 'invoke', 'boxel:name': name, href, data },
          ],
        }),
      },
    );
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  let text = await response.text().catch(() => '');
  let json: any;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  if (!response.ok) {
    let error = Array.isArray(json?.errors) ? json.errors[0] : undefined;
    let code: string | undefined =
      typeof error?.code === 'string' ? error.code : undefined;
    return {
      ok: false,
      status: response.status,
      ...(code ? { code } : {}),
      error: refusalMessage(response.status, realm, name, error, text),
    };
  }
  let answer = json?.['atomic:results']?.[0];
  if (!answer || typeof answer.kind !== 'string') {
    return {
      ok: false,
      status: response.status,
      error: `${realm} answered ${name} with something other than a history answer: ${text.slice(0, 300)}`,
    };
  }
  return { ok: true, answer: answer as T };
}

function refusalMessage(
  status: number,
  realm: string,
  name: string,
  error: any,
  text: string,
): string {
  if (status === 401) {
    return `${realm} did not accept this profile's credentials. Sign in again with \`boxel profile add\`, or switch to a profile that can reach the realm.`;
  }
  if (status === 403) {
    return name === 'revertHistory' || name === 'dryRunRevert'
      ? `This profile may not revert ${realm}: a revert needs write access to every file it changes, or a policy grant for ${name} that covers them.`
      : `This profile may not read the history of ${realm}: reading a realm's history needs write access to it, or a policy grant for ${name}.`;
  }
  if (status === 409 && error?.code === 'version-conflict') {
    return `Something under the path changed after the revert was previewed, so nothing was reverted. Run the revert again to preview the current state, or force it (\`--force\`, or \`force: true\`) to revert over the change.`;
  }
  if (
    status === 400 &&
    name === 'revertHistory' &&
    error?.code === 'invalid-params' &&
    /previewToken/.test(String(error?.detail ?? '')) &&
    /expired/.test(String(error?.detail ?? ''))
  ) {
    return `The revert's preview is no longer valid (a preview lasts 30 minutes), so nothing was reverted. Run the revert again to preview it.`;
  }
  if (status === 503 && error?.code === 'write-lock-timeout') {
    return `Files under the path kept changing while the revert was starting, so nothing was reverted. Try again shortly.`;
  }
  let detail =
    typeof error?.detail === 'string'
      ? error.detail
      : typeof error?.title === 'string'
        ? error.title
        : text.slice(0, 300);
  return `HTTP ${status}${error?.code ? ` (${error.code})` : ''}: ${detail}`;
}

// What `boxel realm history` lists: a revision, or the revisions of one
// `boxel realm push`, which writes its files in requests that all carry the
// push's id. realm-historian records a push as one revision when it can, and
// as several sharing the `Boxel-Push-Id` trailer when the push was larger
// than one revision holds or another writer's revision came in the middle of
// it.
export type HistoryEntry =
  | { kind: 'revision'; revision: RevisionSummary }
  | {
      kind: 'push';
      pushId: string;
      // The push's revisions, newest first, with any other single revision
      // recorded while the push was being written in its place among them.
      revisions: { revision: RevisionSummary; inPush: boolean }[];
      // When this entry is not the whole push: its newer revisions are listed
      // above (`continued`), or its older ones below, after another push's
      // revisions, or on the next page (`continues`).
      continued?: boolean;
      continues?: 'below' | 'next-page';
    };

const PUSH_ID_TRAILER = 'Boxel-Push-Id';

export function pushIdOf(revision: RevisionSummary): string | undefined {
  return revision.trailers?.[PUSH_ID_TRAILER]?.[0];
}

/**
 * Group a page of revisions (newest first) so that the revisions of one push
 * show as one entry. A push shows where its newest revision is, and holds the
 * revisions from that one to its oldest, other writers' single revisions among
 * them. When another push's revisions come in the middle of it, as they do
 * when two pushes run at once, each push is listed in parts, in order. A push
 * with one revision on the page is listed as that revision, unless it is the
 * page's last. `hasMore` says the page is not the end of the history, so a
 * push whose last part reaches the page's end may continue on the next page.
 */
export function groupPushes(
  revisions: RevisionSummary[],
  opts: { hasMore?: boolean } = {},
): HistoryEntry[] {
  let lastIndex = new Map<string, number>();
  let counts = new Map<string, number>();
  revisions.forEach((revision, index) => {
    let pushId = pushIdOf(revision);
    if (pushId) {
      lastIndex.set(pushId, index);
      counts.set(pushId, (counts.get(pushId) ?? 0) + 1);
    }
  });
  let isGrouped = (pushId: string | undefined): pushId is string =>
    Boolean(pushId) && (counts.get(pushId!) ?? 0) >= 2;
  let listed = new Set<string>();
  let entries: HistoryEntry[] = [];
  let index = 0;
  while (index < revisions.length) {
    let revision = revisions[index];
    let pushId = pushIdOf(revision);
    if (!isGrouped(pushId)) {
      // A push's newest revision as the page's last may have older ones on
      // the next page, so it is listed as a push that may continue there.
      entries.push(
        pushId && opts.hasMore && index === revisions.length - 1
          ? {
              kind: 'push',
              pushId,
              revisions: [{ revision, inPush: true }],
              continues: 'next-page',
            }
          : { kind: 'revision', revision },
      );
      index++;
      continue;
    }
    let last = lastIndex.get(pushId)!;
    let end = index;
    for (let i = index + 1; i <= last; i++) {
      let other = pushIdOf(revisions[i]);
      if (other === pushId) {
        end = i;
      } else if (isGrouped(other)) {
        break;
      }
    }
    let continues: 'below' | 'next-page' | undefined =
      end < last
        ? 'below'
        : end === revisions.length - 1 && opts.hasMore
          ? 'next-page'
          : undefined;
    entries.push({
      kind: 'push',
      pushId,
      revisions: revisions.slice(index, end + 1).map((revision) => ({
        revision,
        inPush: pushIdOf(revision) === pushId,
      })),
      ...(listed.has(pushId) ? { continued: true } : {}),
      ...(continues ? { continues } : {}),
    });
    listed.add(pushId);
    index = end + 1;
  }
  return entries;
}
