import { createTwoFilesPatch } from 'diff';
import { computeContentHash } from '../content-hash.ts';
import {
  isCaptureServingPath,
  isPartialWritePath,
  type LocalPath,
} from '../paths.ts';
import { StagedFile } from '../staged-file.ts';
import type {
  RealmHistoryReader,
  TreeFileAtRevision,
} from '../realm-history.ts';
import type { RecordingStatus } from '../realm-history-status.ts';
import type { OperationCore } from './dispatch.ts';
import type { BatchCore } from './coordinator.ts';
import {
  contentCardChain,
  grantCoversPath,
  nonGrantableInChain,
  storedCardChain,
  type GateDecision,
} from './gate.ts';
import {
  authorNames,
  historyFailure,
  historyPathOf,
  historyUnavailable,
  invalidParam,
  recordedHistoryRead,
  stringParam,
  visiblePending,
  HistoryVisibility,
  type HistoryPath,
  type OperationHistoryAccess,
} from './read-history.ts';
import {
  OperationFailure,
  type OperationHistoryResult,
  type OperationRequest,
} from './types.ts';

// ============================================================================
// Reverting a path to an earlier revision, and the dry run that previews it.
//
// A revert moves history forward: it writes each file under the path back to
// its content at the target revision, creates the files deleted since, and
// removes the files created since, as one ordinary batch write that
// realm-historian records as a revision of its own. Nothing is rewound.
//
// The plan compares the target revision's tree with the files on disk now,
// not with the repo's HEAD, so a write recording hasn't reached yet can't make
// it stale. A file history kept only the size of (a size-only entry) can't be
// restored: the plan leaves it as it is and says so in
// `warnings.notRestorable`, as it does a file larger than the realm stores and
// a file under a path the realm reserves against writes.
//
// `dryRunRevert` answers with the plan, its diffs, advisory warnings and a
// preview token. The token pins a fingerprint of every file under the path as
// the plan saw them, so `revertHistory` refuses with a 409 when anything under
// the path changed after the preview, a file created there included, unless
// the caller passes `force: true`.
// ============================================================================

// What a revert reads and writes besides the repo, which the realm supplies.
export interface RevertAccess {
  // The files stored at or under `path` now (`''` for the whole realm, a
  // directory ending in `/`, or a file), as realm-relative paths.
  listFiles(path: string): Promise<string[]>;
  readFile(path: string): Promise<Uint8Array | undefined>;
  fileExists(path: string): Promise<boolean>;
  // Each card whose index row links to one of `cardURLs`, paired with the
  // URL it links to, or undefined where the index can't say.
  cardsLinkingTo(
    cardURLs: string[],
  ): Promise<{ from: string; to: string }[] | undefined>;
  // Whether index passes for the realm are still pending, so what the index
  // says about links may be behind the files.
  indexBehind(): Promise<boolean>;
  signPreview(claims: RevertPreviewClaims): string;
  // Throws where the token doesn't verify or has expired.
  verifyPreview(token: string): RevertPreviewClaims;
  batch: Pick<
    BatchCore,
    'withWriteLocks' | 'commitUnlocked' | 'assertWriteSize'
  >;
}

export const REVERT_PREVIEW_SCOPE = 'revert-preview';
export const REVERT_PREVIEW_TTL = '30m';

// The signing key for preview tokens: the realm secret seed under a
// family-specific suffix, never the bare seed, which signs sessions (see
// `captureURLTokenSecret`).
export function revertPreviewSecret(realmSecretSeed: string): string {
  return `${realmSecretSeed}:${REVERT_PREVIEW_SCOPE}`;
}

export interface RevertPreviewClaims {
  scope: typeof REVERT_PREVIEW_SCOPE;
  realm: string;
  user: string;
  revision: string;
  // `/` for the whole realm.
  path: string;
  // The fingerprint of every file under the path when the plan was made.
  digest: string;
}

export type PlannedChange =
  | {
      path: string;
      action: 'create' | 'write';
      // Text, or bytes for a binary file.
      content: string | Uint8Array;
      // What is on disk now, for a write's diff.
      current?: Uint8Array;
    }
  | { path: string; action: 'delete'; current: Uint8Array };

export interface NotRestorable {
  path: string;
  size: number;
  reason: 'content-not-kept' | 'too-large' | 'reserved';
}

export interface RevertPlan {
  kind: 'plan';
  // Sorted by path.
  changes: PlannedChange[];
  notRestorable: NotRestorable[];
  // Every file under the path now, so link analysis can tell which stay.
  currentPaths: Set<string>;
  digest: string;
}

export type RevertPlanResult =
  | RevertPlan
  | { kind: 'revision-not-found' | 'history-unavailable' };

// Reads a range at a time once a file passes the reader's response limit.
const RANGE_BYTES = 4 * 1024 * 1024;

// The plan for reverting `target` to `revision`, computed against the files
// stored now.
export async function buildRevertPlan(
  history: OperationHistoryAccess,
  revert: RevertAccess,
  realmId: string,
  revision: string,
  target: HistoryPath,
  request: OperationRequest,
): Promise<RevertPlanResult> {
  let tree;
  try {
    tree = await history.reader.readTreeAtRevision(
      realmId,
      revision,
      target.path === '' ? '/' : target.path,
    );
  } catch (e: unknown) {
    throw historyFailure(request, e);
  }
  if (
    tree.kind === 'revision-not-found' ||
    tree.kind === 'history-unavailable'
  ) {
    return { kind: tree.kind };
  }
  // A path that held nothing at the revision is reverted by removing what it
  // holds now.
  let atRevision = new Map<string, TreeFileAtRevision>(
    tree.kind === 'tree' ? tree.files.map((file) => [file.path, file]) : [],
  );

  let changes: PlannedChange[] = [];
  let notRestorable: NotRestorable[] = [];
  let fingerprints: string[] = [];
  let currentPaths = new Set<string>();
  for (let path of (await revert.listFiles(target.path)).sort()) {
    if (!historyHolds(path)) {
      continue;
    }
    let bytes = await revert.readFile(path);
    if (!bytes) {
      continue;
    }
    currentPaths.add(path);
    fingerprints.push(`${path}\0${computeContentHash(bytes)}`);
    let then = atRevision.get(path);
    atRevision.delete(path);
    if (!then) {
      changes.push({ path, action: 'delete', current: bytes });
      continue;
    }
    if (then.sizeOnly) {
      notRestorable.push({
        path,
        size: then.size,
        reason: 'content-not-kept',
      });
      continue;
    }
    if (
      then.size === bytes.byteLength &&
      (await blobId(bytes, then.id.length)) === then.id
    ) {
      continue;
    }
    await planRestore(path, then, bytes);
  }
  for (let then of atRevision.values()) {
    if (then.sizeOnly) {
      notRestorable.push({
        path: then.path,
        size: then.size,
        reason: 'content-not-kept',
      });
      continue;
    }
    await planRestore(then.path, then, undefined);
  }
  changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  notRestorable.sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  return {
    kind: 'plan',
    changes,
    notRestorable,
    currentPaths,
    digest: await sha256Hex(fingerprints.join('\n')),
  };

  async function planRestore(
    path: string,
    then: TreeFileAtRevision,
    current: Uint8Array | undefined,
  ) {
    // Every other way into the realm refuses to write here, so a revert
    // doesn't either. Removing such a file stays allowed, as it does
    // everywhere.
    if (isCaptureServingPath(path as LocalPath)) {
      notRestorable.push({ path, size: then.size, reason: 'reserved' });
      return;
    }
    // A file that isn't a card is held to the file ceiling whatever its
    // bytes, so its size alone can rule it out before any of it is read.
    if (!path.endsWith('.json') && !fitsAsFile(path, then.size)) {
      notRestorable.push({ path, size: then.size, reason: 'too-large' });
      return;
    }
    let content = await contentAtRevision(
      history.reader,
      realmId,
      revision,
      path,
      then.size,
      request,
    );
    if (content === undefined) {
      notRestorable.push({ path, size: then.size, reason: 'content-not-kept' });
      return;
    }
    try {
      revert.batch.assertWriteSize(path as LocalPath, content);
    } catch {
      notRestorable.push({ path, size: then.size, reason: 'too-large' });
      return;
    }
    changes.push({
      path,
      action: current ? 'write' : 'create',
      content,
      ...(current ? { current } : {}),
    });
  }

  function fitsAsFile(path: string, size: number): boolean {
    try {
      revert.batch.assertWriteSize(
        path as LocalPath,
        new StagedFile('', size, '', ''),
      );
      return true;
    } catch {
      return false;
    }
  }
}

// What a caller may revert and be told about. A caller the realm lets write
// may revert and see anything. A caller admitted only through a grant may
// revert only the files that grant covers, and never the realm's authorization
// cards or a path the realm ignores, which history keeps from them (see
// `HistoryVisibility`), and is told only about those files. A policy the
// revert restores takes effect only once it is written, so it never authorizes
// the revert itself: the decision was made against the policy in force now.
//
// A revert writes files, so a grant's revert is held to what a grant may
// write. It may not change a card whose type keeps that change out of every
// grant (ADR 024 §1.5): a revert that rewrites a card is its `update`, one
// that removes it its `delete`, and one that brings it back its `create`,
// judged by the card's type now and by the type the revert restores. Nor may
// it change the script a switched-on automation names, which only the realm's
// direct writers may change (ADR 028 §1.2).
export class RevertScope {
  #core: OperationCore;
  #visibility: HistoryVisibility;
  #decision: GateDecision | undefined;
  // The scripts switched-on automations name, read once per revert.
  #automationScripts: Promise<ReadonlySet<string>> | undefined;

  constructor(
    core: OperationCore,
    plan: RevertPlan,
    decision: GateDecision | undefined,
  ) {
    // A file the plan restores is judged by the content it would hold too,
    // so a policy card deleted since the revision isn't written back.
    let planned = new Map(plan.changes.map((change) => [change.path, change]));
    this.#visibility = new HistoryVisibility(
      core,
      decision,
      async (_, path) => {
        let change = planned.get(path);
        return change &&
          change.action !== 'delete' &&
          typeof change.content === 'string'
          ? change.content
          : undefined;
      },
    );
    this.#core = core;
    this.#decision = decision;
  }

  // Whether the caller may change, and hear about, `path`.
  async covers(path: string): Promise<boolean> {
    if (!this.#visibility.grantOnly) {
      return true;
    }
    return (
      !(await this.#visibility.hidesAt(path, ['planned'])) &&
      (this.#decision?.kind !== 'granted' ||
        grantCoversPath(this.#decision.grant, { path, kind: 'file' }))
    );
  }

  // Refuses a plan the caller may not carry out, before anything mutates.
  // The refusal names no path: the one refused may be one the caller isn't
  // allowed to learn about.
  async assertAuthorized(
    request: OperationRequest,
    plan: RevertPlan,
  ): Promise<void> {
    for (let change of plan.changes) {
      if (!(await this.covers(change.path))) {
        throw new OperationFailure({
          status: 403,
          code: 'operation-not-permitted',
          title: 'Operation not permitted',
          detail:
            `operation "${request.name}" would change a file this caller ` +
            `may not change, so nothing was reverted; revert a path the ` +
            `caller's grant covers`,
          meta: { operation: request.name },
        });
      }
    }
    for (let change of plan.changes) {
      if (await this.#keptFromGrants(change)) {
        throw new OperationFailure({
          status: 403,
          code: 'operation-not-permitted',
          title: 'Operation not permitted',
          detail:
            `operation "${request.name}" would change a file only the ` +
            `realm's direct writers may change, so nothing was reverted`,
          meta: { operation: request.name },
        });
      }
    }
  }

  // Whether `change` is one no grant may make, for a caller a grant admits.
  // A card whose type can't be read might be one whose type keeps the change
  // out of every grant, so it is kept from them as well.
  async #keptFromGrants(change: PlannedChange): Promise<boolean> {
    if (!this.#visibility.grantOnly) {
      return false;
    }
    let core = this.#core;
    let path = change.path as LocalPath;
    this.#automationScripts ??=
      core.policy?.automationScripts?.() ?? Promise.resolve(new Set<string>());
    if ((await this.#automationScripts).has(path)) {
      return true;
    }
    if (!path.endsWith('.json')) {
      return false;
    }
    let kept = async (
      chain: string[] | 'not-a-card' | undefined,
      operation: 'create' | 'update' | 'delete',
    ) =>
      chain === undefined ||
      (chain !== 'not-a-card' &&
        (await nonGrantableInChain(core, chain, operation)));
    if (
      change.action !== 'create' &&
      (await kept(
        await storedCardChain(core, path),
        change.action === 'delete' ? 'delete' : 'update',
      ))
    ) {
      return true;
    }
    return (
      change.action !== 'delete' &&
      typeof change.content === 'string' &&
      (await kept(
        await contentCardChain(core, path, change.content),
        change.action === 'create' ? 'create' : 'update',
      ))
    );
  }

  // The plan's `notRestorable` entries the caller may hear about.
  async visibleNotRestorable(plan: RevertPlan): Promise<NotRestorable[]> {
    let visible: NotRestorable[] = [];
    for (let entry of plan.notRestorable) {
      if (await this.covers(entry.path)) {
        visible.push(entry);
      }
    }
    return visible;
  }
}

// Whether history can hold a file at this path, as realm-historian's walk
// decides: never a partial write's staging file, a path with a line break, or
// a segment git refuses or size-only entries reserve.
function historyHolds(path: string): boolean {
  if (isPartialWritePath(path as LocalPath) || path.includes('\n')) {
    return false;
  }
  return !path
    .split('/')
    .some(
      (segment) =>
        /^\.git$/i.test(segment) || segment === '.realm-history-size-only',
    );
}

// A file's content at a revision: text, or bytes for a binary file. Undefined
// where history kept only its size.
async function contentAtRevision(
  reader: RealmHistoryReader,
  realmId: string,
  revision: string,
  path: string,
  size: number,
  request: OperationRequest,
): Promise<string | Uint8Array | undefined> {
  let result;
  try {
    result = await reader.readAtRevision(realmId, revision, path);
  } catch (e: unknown) {
    throw historyFailure(request, e);
  }
  if (result.kind === 'file') {
    return result.binary ? fromBase64(result.content) : result.content;
  }
  if (result.kind === 'content-not-kept') {
    return undefined;
  }
  if (result.kind !== 'too-large') {
    throw new Error(
      `reading ${path} at ${revision} for a revert answered ${result.kind}`,
    );
  }
  let bytes = new Uint8Array(size);
  for (let start = 0; start < size; start += RANGE_BYTES) {
    let part;
    try {
      part = await reader.readAtRevision(realmId, revision, path, {
        start,
        length: Math.min(RANGE_BYTES, size - start),
      });
    } catch (e: unknown) {
      throw historyFailure(request, e);
    }
    if (part.kind !== 'file') {
      throw new Error(
        `reading ${path} at ${revision} for a revert answered ${part.kind}`,
      );
    }
    bytes.set(fromBase64(part.content), start);
  }
  return utf8(bytes) ?? bytes;
}

// The id git gives a blob of these bytes, in the repo's object format, which
// the length of an id it reported tells.
async function blobId(bytes: Uint8Array, idLength: number): Promise<string> {
  let header = new TextEncoder().encode(`blob ${bytes.byteLength}\0`);
  let object = new Uint8Array(header.byteLength + bytes.byteLength);
  object.set(header);
  object.set(bytes, header.byteLength);
  return hex(
    await crypto.subtle.digest(idLength === 64 ? 'SHA-256' : 'SHA-1', object),
  );
}

async function sha256Hex(text: string): Promise<string> {
  return hex(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)),
  );
}

function hex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

function fromBase64(text: string): Uint8Array {
  let binary = atob(text);
  let bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function utf8(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

// ----------------------------------------------------------------------------
// The dry run.

const MAX_DIFF_BYTES_PER_FILE = 64 * 1024;
const DIFF_BUDGET_BYTES = 1024 * 1024;

export async function dryRunRevertOperation(
  core: OperationCore,
  request: OperationRequest,
  decision: GateDecision | undefined,
): Promise<OperationHistoryResult> {
  let history = core.history;
  if (!history?.revert) {
    return historyUnavailable();
  }
  let revert = history.revert;
  let target = historyPathOf(core, request);
  let revision = stringParam(request, 'revision');
  if (!revision) {
    throw invalidParam(request, '`revision` is required');
  }
  return await recordedHistoryRead(core, 'dryRunRevert', async () => {
    let recording = await history.recording(target.path);
    if (!recording) {
      return historyUnavailable();
    }
    let plan = await buildRevertPlan(
      history,
      revert,
      recording.realmId,
      revision,
      target,
      request,
    );
    if (plan.kind !== 'plan') {
      return plan.kind === 'history-unavailable'
        ? historyUnavailable()
        : { history: { kind: plan.kind } };
    }
    let scope = new RevertScope(core, plan, decision);
    await scope.assertAuthorized(request, plan);
    let visibility = new HistoryVisibility(core, decision);
    let budget = DIFF_BUDGET_BYTES;
    let diffsTruncated = false;
    let planned = plan.changes.map((change) => {
      let diff = diffOf(change);
      if (typeof diff !== 'string') {
        return { path: change.path, action: change.action, diffOmitted: diff };
      }
      if (diff.length > MAX_DIFF_BYTES_PER_FILE) {
        return {
          path: change.path,
          action: change.action,
          diffOmitted: 'too-large',
        };
      }
      if (diff.length > budget) {
        diffsTruncated = true;
        return {
          path: change.path,
          action: change.action,
          diffOmitted: 'budget',
        };
      }
      budget -= diff.length;
      return { path: change.path, action: change.action, diff };
    });
    let links = await linkWarnings(core, revert, plan, scope);
    let pending = await visiblePending(recording.pending, visibility);
    return {
      history: {
        kind: 'revert-plan',
        path: target.path === '' ? '/' : target.path,
        revision,
        plan: planned,
        ...(diffsTruncated ? { diffsTruncated: true } : {}),
        warnings: {
          notRestorable: await scope.visibleNotRestorable(plan),
          brokenLinks: links.brokenLinks,
          ...(links.incomplete ? { incomplete: true } : {}),
        },
        previewToken: revert.signPreview({
          scope: REVERT_PREVIEW_SCOPE,
          realm: core.realmURL,
          user: request.actor,
          revision,
          path: target.path === '' ? '/' : target.path,
          digest: plan.digest,
        }),
        ...recordedThrough(recording),
        pending,
        authors: await authorNames(
          history,
          pending.map(({ author }) => author),
        ),
      },
    };
  });
}

function recordedThrough(recording: RecordingStatus) {
  return {
    recordedThrough: recording.recordedThrough,
    ...(recording.pendingTruncated ? { pendingTruncated: true } : {}),
  };
}

// A change's diff, or why it has none.
function diffOf(change: PlannedChange): string | 'binary' {
  let before = change.action === 'create' ? '' : utf8(change.current!);
  let after =
    change.action === 'delete'
      ? ''
      : typeof change.content === 'string'
        ? change.content
        : undefined;
  if (before === undefined || after === undefined) {
    return 'binary';
  }
  return createTwoFilesPatch(
    change.action === 'create' ? '/dev/null' : `a/${change.path}`,
    change.action === 'delete' ? '/dev/null' : `b/${change.path}`,
    before,
    after,
  );
}

// The links the realm would hold broken once the plan is applied: a restored
// card linking to a card that won't exist afterwards, and a card the plan
// leaves alone linking to one it removes. A link to a card the plan restores
// is satisfied. The second half reads the index, so it is `incomplete` while
// index passes for the realm are pending. A link either end of which the
// caller may not hear about is left out.
async function linkWarnings(
  core: OperationCore,
  revert: RevertAccess,
  plan: RevertPlan,
  scope: RevertScope,
): Promise<{
  brokenLinks: { from: string; to: string }[];
  incomplete: boolean;
}> {
  let realm = core.realmURL;
  let planned = new Map(plan.changes.map((change) => [change.path, change]));
  let brokenLinks: { from: string; to: string }[] = [];
  let existsAfter = async (path: string): Promise<boolean> => {
    let change = planned.get(path);
    if (change) {
      return change.action !== 'delete';
    }
    return plan.currentPaths.has(path) || (await revert.fileExists(path));
  };

  for (let change of plan.changes) {
    if (
      change.action === 'delete' ||
      !change.path.endsWith('.json') ||
      typeof change.content !== 'string'
    ) {
      continue;
    }
    let cardURL = new URL(change.path.slice(0, -'.json'.length), realm);
    for (let link of relationshipLinks(change.content)) {
      let linked: URL;
      try {
        linked = new URL(link, cardURL);
      } catch {
        continue;
      }
      let path = cardPathIn(realm, linked);
      if (path && !(await existsAfter(path)) && (await scope.covers(path))) {
        brokenLinks.push({ from: change.path, to: path });
      }
    }
  }

  // Each removed card by the URLs a link to it may name: with and without
  // its `.json`.
  let removed = new Map<string, string>();
  for (let { action, path } of plan.changes) {
    if (action === 'delete' && path.endsWith('.json')) {
      let url = new URL(path, realm).href;
      removed.set(url, path);
      removed.set(url.slice(0, -'.json'.length), path);
    }
  }
  let linking =
    removed.size > 0 ? await revert.cardsLinkingTo([...removed.keys()]) : [];
  let seen = new Set<string>();
  for (let link of linking ?? []) {
    let from = cardPathIn(realm, new URL(link.from));
    let to = removed.get(link.to);
    if (
      !from ||
      !to ||
      planned.has(from) ||
      seen.has(`${from}\0${to}`) ||
      !(await existsAfter(from)) ||
      !(await scope.covers(from))
    ) {
      continue;
    }
    seen.add(`${from}\0${to}`);
    brokenLinks.push({ from, to });
  }
  return {
    brokenLinks,
    incomplete: linking === undefined || (await revert.indexBehind()),
  };
}

// The `links.self` of every relationship a card document holds.
function relationshipLinks(source: string): string[] {
  let doc: any;
  try {
    doc = JSON.parse(source);
  } catch {
    return [];
  }
  let relationships = doc?.data?.relationships;
  if (!relationships || typeof relationships !== 'object') {
    return [];
  }
  return Object.values(relationships)
    .map((relationship: any) => relationship?.links?.self)
    .filter((self): self is string => typeof self === 'string' && self !== '');
}

// A card's stored path in this realm, or undefined for a URL outside it.
function cardPathIn(realm: string, url: URL): string | undefined {
  let href = `${url.origin}${url.pathname}`;
  if (!href.startsWith(realm)) {
    return undefined;
  }
  let path: string;
  try {
    path = decodeURIComponent(href.slice(realm.length));
  } catch {
    // A malformed escape names no file the realm could hold.
    return undefined;
  }
  if (path === '' || path.endsWith('/')) {
    return undefined;
  }
  let name = path.slice(path.lastIndexOf('/') + 1);
  return name.includes('.') ? path : `${path}.json`;
}
