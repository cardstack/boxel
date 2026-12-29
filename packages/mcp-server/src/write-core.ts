// The write core: what every write tool does around its one realm call, so
// that each tells the model truthfully what happened (ADR 070).
//
// A tool names the workspace, the files it writes, and how to save them. The
// core mints the write's id, refuses a path outside the workspace or a file
// over the realm's size limit before anything is sent, saves without waiting
// for indexing, then checks the write within a budget, and answers one shape:
// what was saved apart from how its check went. A save the realm refuses is
// answered as a refusal, which never claims a save; one whose outcome isn't
// known (it threw, or ran past the call's time limit) says so, never that it
// failed.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type {
  Limits,
  McpCallReport,
  McpCaller,
  ToolContext,
  WriteByteLimits,
} from './types.ts';
import {
  isRealmRefusal,
  type JsonApiResource,
  type Outcome,
  type RealmRefusal,
  type StaleCard,
} from './realm-access.ts';
import { boundedResult, longestFitting } from './limits.ts';
import { refusedResult, toolResult } from './tool-results.ts';
import {
  anyReading,
  decodedSegments,
  encodePathSegment,
  isHttpURL,
} from './paths.ts';
import {
  CHECK_NEXT,
  checkReport,
  checkWrites,
  type CheckResult,
  type WriteCheck,
} from './write-check.ts';

// What a write saves: card data, through the card routes or `/_operations`,
// or source and other files.
export type WriteKind = 'card' | 'source';

// How long a write waits for its own indexing before answering `pending`
// (ADR 070 §1.3). Source is the most that fits in the call's time limit with
// room for a slow save. A tool whose own work before the save takes longer,
// such as a lint or a download, gets what is left before the call's deadline.
export const WRITE_CHECK_BUDGET_MS: Record<WriteKind, number> = {
  card: 10_000,
  source: 40_000,
};

// The time kept back from the call's time limit for answering, so a check
// cut short by a slow save still answers before the limit does.
export const ANSWER_MARGIN_MS = 2_000;

// One file a write sends: its path in the workspace (no leading `/`), and
// the size of what is sent for it, in bytes.
export interface WriteFile {
  path: string;
  bytes: number;
}

// One file the realm saved: its path in the workspace, and the versions a
// later write of it names, where the realm gives them.
export interface SavedFile {
  path: string;
  etag?: string;
  contentVersion?: string;
  // The path the call asked for, where the realm chose the path itself.
  requested?: string;
  // The fields sent for this card that its type doesn't declare, which the
  // realm left out of what it saved: attributes by path (`address.stret`),
  // relationships by field. At most 100 of each; `droppedFieldsTruncated` is
  // set when more were left out than they name.
  droppedAttributes?: string[];
  droppedRelationships?: string[];
  droppedFieldsTruncated?: true;
}

// The dropped fields an `/_operations` write result reports in its `meta`, as
// a saved card carries them.
export function droppedFieldsOf(
  meta: unknown,
): Pick<
  SavedFile,
  'droppedAttributes' | 'droppedRelationships' | 'droppedFieldsTruncated'
> {
  let names = (value: unknown) =>
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((name) => typeof name === 'string')
      ? (value as string[])
      : undefined;
  let record =
    typeof meta === 'object' && meta !== null
      ? (meta as Record<string, unknown>)
      : {};
  let droppedAttributes = names(record.droppedAttributes);
  let droppedRelationships = names(record.droppedRelationships);
  return {
    ...(droppedAttributes ? { droppedAttributes } : {}),
    ...(droppedRelationships ? { droppedRelationships } : {}),
    ...(record.droppedFieldsTruncated === true
      ? { droppedFieldsTruncated: true as const }
      : {}),
  };
}

export interface WriteRequest {
  // The workspace's URL, as `boxel_list_workspaces` gives it.
  workspace: string;
  kind: WriteKind;
  files: readonly WriteFile[];
  // The tool's realm call, sent with the write's id as its client request id
  // and the files' URLs in the order `files` names them. It answers what was
  // saved, or the realm's refusal, or a refusal it knows wrote nothing (such
  // as of a body it failed to read), which is passed on as it is.
  save(
    writeId: string,
    urls: readonly string[],
  ): Promise<
    Outcome<SavedFile[] | SaveAnswer> | { nothingWritten: RealmRefusal }
  >;
  // What the tool adds to a saved write's answer, if anything, read once the
  // write's check has ended, so a tool can learn it from the realm while the
  // check runs. It never throws.
  extra?(): Promise<AnswerExtra | undefined>;
  // What the model is told when the save's outcome isn't known, in place of
  // `UNKNOWN_NEXT`, read once the save has ended, for a tool whose save may
  // land somewhere reading the target won't find.
  unknownNext?(): string | undefined;
}

// What a save that learns what it wrote from the realm's answer answers: the
// files saved, the workspace that ran it (which the write's check is asked
// about), and anything else the realm answered (`more`), carried beside
// `saved`, such as files deleted.
export interface SaveAnswer {
  saved: SavedFile[];
  workspace: string;
  // What the save itself has to tell the model about what it saved: that it
  // can't say what it wrote, or what lint found in it. It takes the place of
  // the check's word where the check found nothing, and goes before it
  // otherwise.
  next?: string;
  more?: Record<string, unknown>;
}

// Fields a tool adds to a saved write's answer, placed before the check's
// findings: `fields`, or, where they and every finding don't fit the size
// limit together, the list `ifTooLarge.list` with `ifTooLarge.next` added to
// what the model is told. That list keeps as many of its first items in full
// (as `fields` holds them) as fit, and the rest in their short form
// (`ifTooLarge.items`, one for each); where even the short forms don't all
// fit, it keeps as many of its first short forms as fit, and says how many
// it has in all, as `<list>Count`, so the saved write always answers. The
// findings come first, since the model can read the rest back.
export interface AnswerExtra {
  fields: Record<string, unknown>;
  ifTooLarge: { list: string; items: readonly unknown[]; next: string };
}

// What the model is told after a refusal that a retried write causes, when
// its first attempt landed (ADR 070 §1.7).
export const RETRY_NEXT: Partial<Record<RealmRefusal['refused'], string>> = {
  'already-exists':
    "If you were retrying, your earlier attempt saved this. Read it; don't write it again.",
  'version-conflict':
    'Re-read; if you were retrying, your earlier attempt may have landed.',
};

// What the model is told, after how the check went, when the realm left out
// fields a saved card's type doesn't declare. After it, because the check's
// own `next` may say not to write yet.
export const DROPPED_NEXT =
  "Some fields weren't saved because the card's type doesn't declare them " +
  '(`droppedAttributes` and `droppedRelationships` on each card; ' +
  '`droppedFieldsTruncated` means more were left out than are named). ' +
  'Once the ' +
  'check is done, read `boxel_card_schema` for the type and set the right ' +
  'fields with `boxel_update_cards`.';

// What the model is told when the write may or may not have been saved (ADR
// 070 §1.5).
export const UNKNOWN_NEXT =
  'Read the target before retrying; the write may have landed.';

// What the model is told when the caller may write the workspace but not
// read its indexing errors, as a token whose scopes stop short of it may not.
export const UNCHECKABLE_NEXT =
  "Saved; it can't be checked with your access. Read it back to confirm.";

// What the model is told when a saved write's `result` was too large to
// answer with.
export const RESULT_LEFT_OUT =
  'Its result was too large to show and is left out; read the target to see what it holds.';

// The folders the connector never enters, at any depth. A workspace's own
// endpoints (`_atomic`, `_search`) are refused too, as a first segment
// starting `_`.
const REFUSED_FOLDERS: readonly string[] = ['.history', '.git'];

export async function saveThenCheck<C extends McpCaller>(
  context: ToolContext<C>,
  caller: C,
  report: McpCallReport,
  request: WriteRequest,
): Promise<CallToolResult> {
  let { realmAccess, limits } = context;
  let targets = checkBeforeSending(request, limits);
  if (isRealmRefusal(targets)) {
    return refusedResult(targets, report);
  }
  if (Date.now() >= context.deadline) {
    // The handler has answered this call already, saying nothing was written
    // and to call the tool again (`writeTimedOut`), so the write is not
    // started: it would land after the model was told to retry.
    return refusedResult(NOTHING_WRITTEN, report);
  }
  let writeId = crypto.randomUUID();
  // Before the save is awaited, so a call still saving at the time limit
  // names its write (`writeTimedOut`), and is recorded as not known to have
  // saved.
  report.writeId = writeId;
  let files = request.files.length;
  report.write = { files, saved: 'unknown' };
  let answered:
    | Outcome<SavedFile[] | SaveAnswer>
    | { nothingWritten: RealmRefusal };
  try {
    answered = await request.save(writeId, targets.urls);
  } catch {
    return toolResult(unknownSave(writeId, request.unknownNext?.()));
  }
  if ('nothingWritten' in answered) {
    report.write = { files, saved: 'refused' };
    return refusedResult(answered.nothingWritten, report);
  }
  if (isRealmRefusal(answered) && answered.landed) {
    // The write landed and only its answer failed, so the model reads the
    // target before running it again, rather than correcting its input. It
    // stays recorded as possibly saved.
    return toolResult({ ...unknownSave(writeId), error: answered.message });
  }
  // A save the access could not complete may have committed, so it isn't
  // recorded as refused.
  report.write = {
    files,
    saved: !isRealmRefusal(answered)
      ? 'saved'
      : answered.refused === 'unavailable'
        ? 'unknown'
        : 'refused',
  };
  if (isRealmRefusal(answered)) {
    let refusal = refusalWithNext(answered, {
      unavailable: request.unknownNext?.(),
    });
    let refused = refusedResult(refusal, report);
    if (!refusal.stale) {
      return refused;
    }
    // A batch of many cards can find more of them stale than fit in a result,
    // and the handler would then answer `result-too-large` in place of the
    // refusal and what to do next. The cards that don't fit are named by URL
    // in `cut`, to be read again like the rest.
    let { stale, ...rest } = refused.structuredContent as Record<
      string,
      unknown
    > & { stale: StaleCard[] };
    return {
      isError: true,
      ...boundedResult({ ...rest, stale }, 'stale', report, limits, {
        cutAs: (card) => card.url,
      }),
    };
  }
  let { saved, workspace, more } = Array.isArray(answered)
    ? { saved: answered, workspace: targets.workspace, more: undefined }
    : answered;
  let budgetMs = Math.max(
    0,
    Math.min(
      WRITE_CHECK_BUDGET_MS[request.kind],
      context.deadline - Date.now() - ANSWER_MARGIN_MS,
    ),
  );
  let checked: WriteCheck | RealmRefusal;
  let checkStarted = performance.now();
  try {
    checked = await checkWrites(
      realmAccess,
      caller,
      { workspace, writeIds: [writeId] },
      { budgetMs },
    );
  } catch {
    // A check that threw says nothing of the save, which landed.
    checked = { refused: 'unavailable', message: 'the check failed' };
  }
  let indexWaitMs = Math.round(performance.now() - checkStarted);
  let check: {
    indexed: boolean;
    checks: CheckResult;
    next: string;
    errors?: JsonApiResource[];
  };
  if (isRealmRefusal(checked)) {
    // The write is saved whatever the check's answer: a refused check is not
    // a refused write.
    let uncheckable =
      checked.refused === 'forbidden' || checked.refused === 'ceiling-exceeded';
    check = uncheckable
      ? { indexed: false, checks: 'unavailable', next: UNCHECKABLE_NEXT }
      : { indexed: false, checks: 'pending', next: CHECK_NEXT.pending };
    // A check that failed is told apart from one still pending on the record.
    report.write = {
      ...report.write,
      checkBudgetMs: budgetMs,
      indexWaitMs,
      checks: check.checks,
      ...(uncheckable ? {} : { cause: 'check-failed' }),
      budgetRanOut: false,
    };
  } else {
    let { indexed, checks, next, errors } = checked;
    check = { indexed, checks, next, ...(errors ? { errors } : {}) };
    report.write = {
      ...report.write,
      ...checkReport(checked, budgetMs, indexWaitMs),
    };
  }
  if (
    saved.some((file) => file.droppedAttributes || file.droppedRelationships)
  ) {
    check.next = `${check.next} ${DROPPED_NEXT}`;
  }
  // The findings go last, so a list cut to the size limit is cut at the end
  // of the answer.
  let { errors, ...rest } = check;
  // A save with something to tell the model about what it saved says it in
  // place of the check's word where the check found nothing, and before it
  // otherwise: an operation whose answer names no card can't say what it
  // wrote, and a module can be saved with lint findings to fix.
  let saveNext = Array.isArray(answered) ? undefined : answered.next;
  if (saveNext) {
    rest.next = rest.checks === 'ok' ? saveNext : `${saveNext} ${rest.next}`;
  }
  let base: Record<string, unknown> & { next: string } = {
    ...more,
    ...rest,
    writeId,
  };
  // A result the save carried, such as one an operation's `output`
  // projected, is left out where it would take more than the half of the
  // size limit `saved` doesn't, so the write still answers that it saved.
  if (
    more?.result !== undefined &&
    jsonBytes(base) > Math.floor(limits.resultBytes / 2)
  ) {
    let { result: _tooLarge, ...kept } = more;
    base = {
      ...kept,
      ...rest,
      next: `${rest.next} ${RESULT_LEFT_OUT}`,
      writeId,
    };
    report.truncated = true;
  }
  let bounded = boundedSaved(saved, base, limits.resultBytes, report);
  let extra = await request.extra?.();
  let answer: Record<string, unknown> = {
    ...bounded,
    ...base,
    ...extra?.fields,
  };
  if (
    extra &&
    jsonBytes({ ...answer, ...(errors ? { errors } : {}) }) > limits.resultBytes
  ) {
    let { list, items, next } = extra.ifTooLarge;
    let full = extra.fields[list] as readonly unknown[];
    let fits = (candidate: Record<string, unknown>) =>
      jsonBytes({ ...candidate, ...(errors ? { errors } : {}) }) <=
      limits.resultBytes;
    let withFull = (count: number) => ({
      ...bounded,
      ...base,
      next: base.next + next,
      [list]: [...full.slice(0, count), ...items.slice(count)],
    });
    let withItems = (count: number) => ({
      ...bounded,
      ...base,
      next: base.next + next,
      [list]: items.slice(0, count),
      ...(count < items.length ? { [`${list}Count`]: items.length } : {}),
    });
    if (fits(withFull(0))) {
      answer = withFull(
        longestFitting(items.length, (count) => fits(withFull(count))),
      );
    } else {
      let count = longestFitting(items.length, (count) =>
        fits(withItems(count)),
      );
      report.truncated = true;
      answer = withItems(count);
    }
  }
  return errors
    ? boundedResult({ ...answer, errors }, 'errors', report, limits)
    : toolResult(answer);
}

// The workspace's URL and each file's URL in it, or the refusal of a path no
// write names (W8) or of a file over the realm's size limit for its kind
// (W9): what the core checks before anything is sent. A tool that does work
// of its own on the files first, such as linting them, checks them with this
// before it starts.
export function checkBeforeSending(
  request: Pick<WriteRequest, 'workspace' | 'kind' | 'files'>,
  limits: Pick<Limits, 'writeBytes'>,
): { workspace: string; urls: string[] } | RealmRefusal {
  let targets = writeTargets(request.workspace, request.files);
  if (isRealmRefusal(targets)) {
    return targets;
  }
  return oversizeRefusal(request, limits.writeBytes) ?? targets;
}

// The answer when the call runs past its time limit while it writes: the
// write may have landed, so it never says it failed (ADR 070 §1.5). A call
// that ran out of time before its write was sent wrote nothing, and says so.
// Each write tool answers it as its `timedOut`.
export function writeTimedOut(
  report: McpCallReport,
  next?: string,
): CallToolResult {
  if (!report.writeId) {
    return refusedResult(NOTHING_WRITTEN, report);
  }
  return toolResult(unknownSave(report.writeId, next));
}

// A refusal of a write, with what the model should do next. A save the
// access could not complete (`unavailable`) may have committed before it
// failed, so the model reads before writing again, whatever else the access
// says to do (such as when to call again). Otherwise the access's own `next`
// stands, else the retry wording for a refusal a retry causes (W5). A write
// tool that answers its own refusals, as `boxel_create_workspace` does, words
// them through this too, with its own wording in place of the core's.
export function refusalWithNext(
  refusal: RealmRefusal,
  wording: Partial<Record<RealmRefusal['refused'], string>> = {},
): RealmRefusal {
  let own = wording[refusal.refused];
  let next =
    refusal.refused === 'unavailable'
      ? [own ?? UNKNOWN_NEXT, refusal.next].filter(Boolean).join(' ')
      : (refusal.next ?? own ?? RETRY_NEXT[refusal.refused]);
  return next ? { ...refusal, next } : refusal;
}

// The files saved that fit in half the result's size limit, with the rest of
// the answer, so a write of many files still answers with its id and what to
// do next, and its findings have the other half. A list cut short says how
// many files were saved in all.
function boundedSaved(
  saved: SavedFile[],
  rest: Record<string, unknown>,
  resultBytes: number,
  report: McpCallReport,
): { saved: SavedFile[]; savedCount?: number } {
  let room = Math.floor(resultBytes / 2);
  let bytes = jsonBytes({ ...rest, saved: [], savedCount: saved.length });
  let count = 0;
  for (let file of saved) {
    // Each entry and the comma before it.
    bytes += jsonBytes(file) + 1;
    if (bytes > room) {
      break;
    }
    count++;
  }
  if (count === saved.length) {
    return { saved };
  }
  report.truncated = true;
  return { saved: saved.slice(0, count), savedCount: saved.length };
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

const NOTHING_WRITTEN: RealmRefusal = {
  refused: 'unavailable',
  message: 'The call ran out of time before anything was written.',
  next: 'Nothing was written; call the tool again.',
};

function unknownSave(writeId: string, next = UNKNOWN_NEXT) {
  return { saved: 'unknown', writeId, next };
}

// The workspace's URL, ending in `/`, and each file's URL in it, or the
// refusal of a path no write names (ADR 070 §1.6): one outside the workspace, a
// folder, a workspace endpoint (a first segment starting `_`), or one inside
// `.history/` or `.git/`, however the realm would read it. A `_` deeper down
// names an ordinary file, such as `styles/_variables.scss`. A tool that reads
// a file before writing it checks its path here first, so nothing is sent for
// a path no write names.
export function writeTargets(
  workspace: string,
  files: readonly Pick<WriteFile, 'path'>[],
): { workspace: string; urls: string[] } | RealmRefusal {
  if (!isHttpURL(workspace)) {
    return pathRefusal(
      '`workspace` must be a workspace URL, as `boxel_list_workspaces` gives it',
    );
  }
  let root = new URL(workspace);
  root.search = '';
  root.hash = '';
  if (!root.pathname.endsWith('/')) {
    root.pathname = `${root.pathname}/`;
  }
  let urls: string[] = [];
  for (let { path } of files) {
    let problem = pathProblem(path);
    if (problem) {
      return pathRefusal(`${JSON.stringify(path)} ${problem}`);
    }
    // The leading `./` keeps a first segment with a colon from reading as a
    // URL scheme.
    let url = new URL(
      `./${path.split('/').map(encodePathSegment).join('/')}`,
      root,
    );
    if (anyReading(url, (reading) => outsideOrRefused(reading, root))) {
      return pathRefusal(
        `${JSON.stringify(path)} is not a file the connector writes`,
      );
    }
    urls.push(url.href);
  }
  return { workspace: root.href, urls };
}

// The refusal of a write to a card or file named by its URL, such as an
// operation's target, at a path no write names, as `writeTargets` refuses a
// path: one inside `.history/` or `.git/`, however the realm would read it,
// and, where the workspace holding it is known, one outside it or whose first
// segment there starts with `_`. A folder may be named, since an operation on
// a realm's history may run on one.
export function writeURLRefusal(
  url: string,
  workspace: string | undefined,
): RealmRefusal | undefined {
  let root = workspace ? new URL(workspace) : undefined;
  let refused = anyReading(new URL(url), (reading) => {
    if (
      root &&
      (reading.origin !== root.origin ||
        !reading.pathname.startsWith(root.pathname))
    ) {
      return true;
    }
    let segments = decodedSegments(
      reading.pathname.slice(root ? root.pathname.length : 0),
    );
    return (
      (root !== undefined && (segments[0] ?? '').startsWith('_')) ||
      segments.some((segment) => segment === '.' || segment === '..') ||
      decodedSegments(reading.pathname).some((segment) =>
        REFUSED_FOLDERS.includes(segment),
      )
    );
  });
  return refused
    ? pathRefusal(`${url} is not a file the connector writes`)
    : undefined;
}

function pathProblem(path: string): string | undefined {
  if (path === '') {
    return 'is empty';
  }
  if (path.includes('://')) {
    return 'is a URL; name the file by its path in the workspace, such as `Person/ada.json`';
  }
  if (path.startsWith('/')) {
    return 'starts with `/`; name the file by its path in the workspace, such as `Person/ada.json`';
  }
  if (path.endsWith('/')) {
    return 'names a folder, not a file';
  }
  let segments = path.split('/');
  if (segments.some((segment) => segment === '')) {
    return 'has an empty segment';
  }
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    return 'has a `.` or `..` segment';
  }
  return undefined;
}

// Whether a reading of a file's URL leaves the workspace, or names a path in
// it that no write names: a folder, or a dot segment an escape left behind.
// `.history/` and `.git/` are refused anywhere in the URL, the workspace's
// own URL included.
function outsideOrRefused(reading: URL, root: URL): boolean {
  if (
    reading.origin !== root.origin ||
    !reading.pathname.startsWith(root.pathname) ||
    reading.pathname.endsWith('/')
  ) {
    return true;
  }
  let segments = decodedSegments(reading.pathname.slice(root.pathname.length));
  return (
    segments[0].startsWith('_') ||
    segments.some((segment) => segment === '.' || segment === '..') ||
    decodedSegments(reading.pathname).some((segment) =>
      REFUSED_FOLDERS.includes(segment),
    )
  );
}

function pathRefusal(message: string): RealmRefusal {
  return {
    refused: 'invalid-input',
    message,
    next:
      'Write only to files inside the workspace, never to a path whose ' +
      'first part starts with `_`, or inside `.history/` or `.git/`.',
  };
}

// The refusal of the first file over the realm's size limit for its kind
// (ADR 070 §1.6), so it isn't sent to be refused there.
function oversizeRefusal(
  { kind, files }: Pick<WriteRequest, 'kind' | 'files'>,
  limits: WriteByteLimits,
): RealmRefusal | undefined {
  for (let { path, bytes } of files) {
    let limit = kind === 'card' ? limits.card : fileLimitFor(path, limits);
    if (bytes > limit) {
      return {
        refused: 'invalid-input',
        message: `${path} is ${bytes} bytes, over the workspace's limit of ${limit} bytes for ${kind === 'card' ? 'a card' : 'this kind of file'}`,
        next: `Make ${path} smaller than ${limit} bytes, or split it into several files.`,
      };
    }
  }
  return undefined;
}

// The realm reads a file's kind from its media type, which it infers from the
// extension: audio and video have their own limits, a floor over the general
// one (`fileSizeLimitFor`). The connector knows the common extensions; one it
// doesn't may be audio or video to the realm, so it is held only to the
// largest limit, and the realm refuses it if it is over its own.
export const AUDIO_EXTENSIONS = [
  'aac',
  'flac',
  'm4a',
  'mp3',
  'oga',
  'ogg',
  'opus',
  'wav',
  'weba',
];
export const VIDEO_EXTENSIONS = [
  'avi',
  'm4v',
  'mkv',
  'mov',
  'mp4',
  'mpeg',
  'mpg',
  'ogv',
  'webm',
];
// Neither audio nor video to the realm.
export const FILE_EXTENSIONS = [
  'avif',
  'cjs',
  'css',
  'csv',
  'gif',
  'gjs',
  'gts',
  'htm',
  'html',
  'ico',
  'jpeg',
  'jpg',
  'js',
  'json',
  'md',
  'mjs',
  'pdf',
  'png',
  'scss',
  'svg',
  'toml',
  'ts',
  'tsv',
  'txt',
  'webp',
  'xml',
  'yaml',
  'yml',
];

export function fileLimitFor(path: string, limits: WriteByteLimits): number {
  let name = path.slice(path.lastIndexOf('/') + 1);
  if (!name.includes('.')) {
    // No extension: the realm reads it as `application/octet-stream`.
    return limits.file;
  }
  let extension = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  if (FILE_EXTENSIONS.includes(extension)) {
    return limits.file;
  }
  if (AUDIO_EXTENSIONS.includes(extension)) {
    return Math.max(limits.file, limits.audio);
  }
  if (VIDEO_EXTENSIONS.includes(extension)) {
    return Math.max(limits.file, limits.video);
  }
  return Math.max(limits.file, limits.audio, limits.video);
}
