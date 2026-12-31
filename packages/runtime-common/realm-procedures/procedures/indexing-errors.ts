// `indexingErrors`: what is wrong in a realm's index, as a procedure (ADR 055
// §1.1, §1.3). The work of the indexing errors route (`GET _indexing-errors`
// with `application/vnd.api+json`). The route serves it through
// `Realm.serve`, and `/mcp`'s in-process access runs it through
// `Realm.execute`, each under the clearance the realm's Clear granted the
// call, so both give one answer for one requester (ADR 057 §1.1).
//
// The report covers the whole realm: every index row that failed to index or
// carries a finding (broken links, unparseable frontmatter, tool schemas that
// failed, transient render failures that used up their retries), and every
// rendering whose transient render failures used up theirs. It waits first,
// bounded, on the indexing a caller is most likely asking about (see
// `RealmProcedureHost.drainForIndexReport`), and says when indexing was still
// in flight as it answered.
//
// Given a write's client request id (`touchedBy`), the report is on that one
// write instead: it finds the write's index jobs in the jobs table, waits for
// them up to `waitMs`, and reports only the findings on the index rows they
// rewrote, which includes the written files' dependents. It reads the jobs
// table rather than this replica's in-flight passes, so it answers the same
// whichever replica took the write. `meta.write` says how the write's
// indexing went (`WriteReport`). Given a list of ids, the report is on each
// of those writes, within one wait: `meta.writes` says how each went, in the
// list's order, and `data` lists each finding on what any of them rewrote
// once.
//
// A run that has staged a file or a removal in the realm is refused the report
// (`run-staged`, ADR 027 §1.3): the index holds only what the realm made from
// its committed files, so the report would describe files the run no longer
// sees.
//
// A caller the realm ACL refuses, whom the realm's policy judges, is served
// only the report on writes of their own (`RouteOptions.
// admitsOnlyOwnWriteReports`): a policy-only contributor asking how writes
// they made indexed. Anything else they ask, the report on the whole realm or
// on a list naming any other user's write, is refused as the ACL refuses
// them. Their report
// keeps only the findings, and the indexed URLs, on paths their policy lets
// them read; it counts the findings it leaves out (`WriteReport.withheld`).
// A finding it keeps leaves out what its error says of other paths: the errors
// of what the card's links reach, counted as `withheldErrors`, and the
// dependencies they may not read.
//
// The stored error documents keep their stacks here. Whether a caller is shown
// them is the HTTP adapter's disclosure rule (`Disclosure.withholdStacks`).

import {
  checkCapabilities,
  type CapabilityCaller,
} from '../../card-operations/capabilities.ts';
import type { CapabilityCheck } from '../../card-operations/capability-wire.ts';
import { scopeCallerFor } from '../../card-operations/dispatch.ts';
import { searchPrincipal } from '../../card-operations/policy-query.ts';
import type { SerializedError } from '../../error.ts';
import { transientRenderRetriesExhausted } from '../../error.ts';
import {
  byDeadline,
  isUnreadWrite,
  type WriteIndexOutcome,
} from '../../jobs/indexing.ts';
import { withoutQueueClaim } from '../../jobs/queue-claim.ts';
import type { Clearance, CoarseVerdict } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import { reasonOfDeclined } from '../refusal.ts';
import { invalidInput, workRefusal } from '../work-refusal.ts';
import type { Refusal } from '../refusal-value.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';

export interface IndexingErrorsInput {
  // The URL the call named, which a refusal names.
  url: string;
  // Answer from the index as it stands, without waiting on indexing: a
  // request that asks not to wait, or one from inside a render.
  skipIndexWait: boolean;
  // The client request id of the write to report on, alone, or the ids of
  // the writes to report on together (1 to `MAX_REPORTED_WRITES` distinct
  // ids; one named twice is reported once). Absent,
  // the report covers the whole realm.
  touchedBy?: string | string[];
  // How long to wait for those writes' indexing to finish, in milliseconds,
  // from 0 to `MAX_WRITE_WAIT_MS`. Absent, `DEFAULT_WRITE_WAIT_MS`. Only
  // with `touchedBy`. `skipIndexWait` makes it 0.
  waitMs?: number;
}

// The longest wait a report on one write takes: inside the connector's limit
// on one tool call (55 s, ADR 057 §1.5), with room left for the report's own
// queries, so a tool that passes it through still answers within that limit.
export const MAX_WRITE_WAIT_MS = 50_000;

// The wait a report on one write takes when the caller names none: the read
// budget a report on the whole realm waits within.
export const DEFAULT_WRITE_WAIT_MS = 10_000;

// The part of a report's wait kept for reading the findings on what its
// writes' indexing rewrote, once the wait on that indexing ends: up to
// `FINDINGS_SHARE_MS`, and never more than half the wait.
const FINDINGS_SHARE_MS = 1_000;
function findingsShareOf(waitMs: number): number {
  return Math.min(FINDINGS_SHARE_MS, Math.floor(waitMs / 2));
}

// The most writes one report is on: each one still pending is read again
// whenever an index job finishes while the report waits.
export const MAX_REPORTED_WRITES = 20;

// How the indexing of the write a report is on went.
//
// - `clean`: indexed, and no finding on any row its indexing rewrote.
// - `errors`: indexed, and `data` lists the findings. A rendering whose
//   transient render failures used up their retries is one of them: it kept
//   an older render, so the write is not known to be good.
// - `incomplete`: its indexing took more index jobs than one report follows,
//   and no finding is on any row the jobs it followed rewrote. The jobs left
//   out may not have finished, so the write is not known to be good: the
//   report on the whole realm (without `touchedBy`) covers the rest.
// - `pending`: its indexing had not finished when the wait ran out. Ask
//   again.
// - `index-failed`: one of its index jobs was rejected; `failure` says why.
// - `no-index-pass`: no index job of this realm carries the id (see
//   `WriteIndexOutcome`).
export type WriteOutcome =
  | 'clean'
  | 'errors'
  | 'incomplete'
  | 'pending'
  | 'index-failed'
  | 'no-index-pass';

export interface WriteReport {
  touchedBy: string;
  outcome: WriteOutcome;
  // The index rows the write's indexing rewrote (`clean`, `errors` and
  // `incomplete`): for `incomplete`, those its followed jobs rewrote.
  indexedURLs?: string[];
  // False when the report followed only part of the write's indexing
  // (`incomplete`, or `errors` found in that part).
  complete?: false;
  // The rejected job's message (`index-failed`).
  failure?: string;
  // How many findings the report left out because they are on paths the
  // caller's policy doesn't let them read. Present only for a caller the
  // realm ACL refused, and only where it left one out.
  withheld?: number;
}

// An index row the report reads: one that failed to index or carries a
// finding.
export interface IndexingErrorRow {
  url: string;
  type: string;
  has_error: boolean | null;
  error_doc: SerializedError | null;
  diagnostics: Record<string, unknown> | null;
}

// A rendering whose transient render failures used up their retries.
export interface StaleRenderingRow {
  url: string;
  type: string;
  diagnostics: Record<string, unknown> | null;
}

export type IndexingFindingType =
  | 'indexing-error'
  | 'broken-link'
  | 'frontmatter-error'
  | 'tool-schema-error'
  | 'transient-render-retries-exhausted';

// One finding, as a JSON:API resource.
export interface IndexingFinding {
  type: IndexingFindingType;
  id: string;
  attributes: Record<string, unknown>;
}

// The report, as the route's JSON:API document.
export interface IndexingErrorsReport {
  data: IndexingFinding[];
  meta: {
    // Present when the report answered while indexing was still in flight,
    // so rows a pending pass rewrites may still change.
    indexPending?: true;
    // How many index rows and renderings are stale because their transient
    // render failures used up their retries.
    transientRenderRetriesExhausted: number;
    // Present when the report is on one write (`touchedBy` names one id).
    write?: WriteReport;
    // Present when the report is on a list of writes (`touchedBy` is a
    // list): one report per distinct id, in the list's order.
    writes?: WriteReport[];
  };
}

// The report on the whole realm reads the index alone, which no policy grant
// opens, so the realm ACL alone decides who may read it. The report on
// writes is also served to a caller the policy judges, where the writes are
// theirs, so the route consumes the ACL's outcome and refuses that caller the
// rest itself (`RouteOptions.admitsOnlyOwnWriteReports`). It applies an
// archived realm's seal itself, once it knows the write is the caller's, so a
// caller it refuses is not told the realm is archived.
export const INDEXING_ERRORS: RealmDescriptor = {
  name: 'indexing-errors.read',
  level: 'read',
  posture: {
    consumesCoarseOutcome: true,
    appliesArchivedSeal: true,
    admitsOnlyOwnWriteReports: true,
  },
};

// What the procedure reads of the realm.
type Reads = Pick<
  RealmProcedureHost,
  | 'runHasStaged'
  | 'drainForIndexReport'
  | 'writeIndexOutcomes'
  | 'indexingErrorRows'
  | 'staleRenderingRows'
  | 'capabilityCore'
>;

export const indexingErrors: RealmProcedure<
  IndexingErrorsInput,
  IndexingErrorsReport,
  Reads
> = defineProcedure(INDEXING_ERRORS, report);

// The failure a caller the realm ACL refused is told of, for a write of their
// own whose indexing failed: the index job's own message may name files
// beyond the paths their policy lets them read.
export const POLICY_INDEX_FAILED_MESSAGE = 'Indexing this write failed.';

// The words a report on the whole realm from the index refuses a run that has
// staged files with.
export function runStagedMessage(representation: string): string {
  return `${representation} unavailable: this run has staged files, and the index holds only what the realm made from the committed ones`;
}

// The refusal a run that has staged files in the realm is given for a report
// on the whole realm from the index, naming the URL the call named.
export function runStagedRefusal(
  clearance: Clearance,
  url: string,
  representation: string,
): Refusal {
  return workRefusal(
    clearance,
    { code: 'run-staged', id: url },
    runStagedMessage(representation),
  );
}

async function report(
  { url, skipIndexWait, touchedBy, waitMs }: IndexingErrorsInput,
  clearance: Clearance,
  host: Reads,
): Promise<IndexingErrorsReport | Refusal> {
  let invalid = invalidWriteFilter(touchedBy, waitMs);
  if (invalid) {
    return invalidInput(clearance, invalid);
  }
  let { run, coarse } = clearance;
  // A caller the realm ACL refused, whom the policy judges, is served only
  // the report on a write of their own.
  let declined = typeof coarse === 'object' ? coarse : undefined;
  if (declined && touchedBy === undefined) {
    return aclRefusal(clearance, declined);
  }
  if (run && (await host.runHasStaged(run))) {
    return runStagedRefusal(clearance, url, 'indexing errors');
  }
  if (touchedBy !== undefined) {
    let one = typeof touchedBy === 'string';
    let reports = await writeReports(
      typeof touchedBy === 'string' ? [touchedBy] : [...new Set(touchedBy)],
      skipIndexWait ? 0 : (waitMs ?? DEFAULT_WRITE_WAIT_MS),
      clearance,
      host,
      declined,
    );
    if ('refusal' in reports) {
      return reports;
    }
    let { data, writes } = reports;
    return {
      data,
      meta: {
        transientRenderRetriesExhausted: retriesExhaustedCount(data),
        ...(one ? { write: writes[0] } : { writes }),
      },
    };
  }
  // A caller that pushes a fix and polls the report straight away sees the
  // error the fix cleared go, or a fresh failure from the same write.
  let { indexPending } = await host.drainForIndexReport({
    user: clearance.effectiveUser,
    anonymous: clearance.anonymous === true,
    skipWait: skipIndexWait,
  });
  let data = await findings(host);
  return {
    data,
    meta: {
      ...(indexPending ? { indexPending: true } : {}),
      transientRenderRetriesExhausted: retriesExhaustedCount(data),
    },
  };
}

// Why a filter to one write is not well formed, or undefined where it is.
function invalidWriteFilter(
  touchedBy: string | string[] | undefined,
  waitMs: number | undefined,
): string | undefined {
  if (typeof touchedBy === 'string' && touchedBy.length === 0) {
    return 'touchedBy must name a client request id';
  }
  if (
    Array.isArray(touchedBy) &&
    (touchedBy.length === 0 ||
      new Set(touchedBy).size > MAX_REPORTED_WRITES ||
      !touchedBy.every((id) => typeof id === 'string' && id.length > 0))
  ) {
    return `touchedBy must name from 1 to ${MAX_REPORTED_WRITES} client request ids`;
  }
  if (waitMs === undefined) {
    return undefined;
  }
  if (touchedBy === undefined) {
    return 'waitMs is only taken with touchedBy';
  }
  if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > MAX_WRITE_WAIT_MS) {
    return `waitMs must be a whole number of milliseconds from 0 to ${MAX_WRITE_WAIT_MS}`;
  }
  return undefined;
}

// The refusal the realm ACL gave the caller, which the route gives a caller
// the policy judges for anything but the report on a write of their own.
function aclRefusal(
  clearance: Clearance,
  declined: Exclude<CoarseVerdict, string>,
): Refusal {
  return {
    refusal: true,
    kind: declined.kind,
    reason: reasonOfDeclined(declined.refusal),
    requester: clearance.requester,
    ...(clearance.effectiveUser
      ? { effectiveUser: clearance.effectiveUser }
      : {}),
    message: declined.refusal.message,
  };
}

// The reports on the writes `touchedBy` names, in its order, and the
// findings on every row their indexing rewrote, each once. For a caller the
// realm ACL refused (`declined`), every write must be theirs, and the reports
// keep only what is on paths their policy lets them read, each write counting
// the findings on what it rewrote that are left out.
//
// A wait longer than 0 is the most the report takes, however busy the
// database is: a read the wait runs out on is given up, and a write whose
// indexing finished but whose findings weren't read in time is reported
// `pending`, as one still indexing is, since how it went isn't known yet. The
// wait on the writes' indexing ends `findingsShareOf(waitMs)` early, so that
// a write that indexed while another in the list kept indexing still has its
// findings read.
async function writeReports(
  touchedBy: string[],
  waitMs: number,
  clearance: Clearance,
  host: Reads,
  declined: Exclude<CoarseVerdict, string> | undefined,
): Promise<{ data: IndexingFinding[]; writes: WriteReport[] } | Refusal> {
  let deadline = waitMs > 0 ? Date.now() + waitMs : undefined;
  let withinWait = <T>(work: Promise<T>): Promise<T | undefined> =>
    deadline === undefined ? work : byDeadline(work, deadline);
  let indexingWaitMs = waitMs - findingsShareOf(waitMs);
  let outcomes: WriteIndexOutcome[];
  if (declined) {
    let verdict = await ownWriteOutcomes(
      touchedBy,
      indexingWaitMs,
      clearance,
      host,
    );
    if (verdict === 'not-theirs') {
      return aclRefusal(clearance, declined);
    }
    if (!Array.isArray(verdict)) {
      return verdict;
    }
    outcomes = verdict;
  } else {
    outcomes = await host.writeIndexOutcomes(touchedBy, indexingWaitMs);
  }
  let indexedURLs = [
    ...new Set(
      outcomes.flatMap((outcome) =>
        outcome.kind === 'indexed' ? outcome.urls : [],
      ),
    ),
  ].sort();
  let findingsRead = await withinWait(findings(host, indexedURLs));
  let readable =
    declined && findingsRead
      ? await withinWait(
          readablePaths(
            [
              ...indexedURLs,
              ...findingsRead.map(findingURL),
              ...findingsRead.flatMap(depsOf),
              ...findingsRead.flatMap(errorIdOf),
            ],
            clearance,
            declined,
            host,
          ),
        )
      : undefined;
  let data: IndexingFinding[] = findingsRead ?? [];
  if (findingsRead === undefined || (declined && readable === undefined)) {
    // The wait ran out before how the indexed writes went could be read.
    outcomes = outcomes.map(
      (outcome): WriteIndexOutcome =>
        outcome.kind === 'indexed'
          ? {
              kind: 'pending',
              jobIds: outcome.jobIds,
              writers: outcome.writers,
            }
          : outcome,
    );
    data = [];
  }
  let writes = touchedBy.map((id, index): WriteReport => {
    let outcome = outcomes[index];
    if (outcome.kind !== 'indexed') {
      return {
        touchedBy: id,
        outcome: outcome.kind,
        ...(outcome.kind === 'index-failed'
          ? {
              failure: declined ? POLICY_INDEX_FAILED_MESSAGE : outcome.message,
            }
          : {}),
      };
    }
    let urls = new Set(outcome.urls);
    let found = data.filter((finding) => urls.has(findingURL(finding)));
    // How the write went is decided on every finding, so a write whose only
    // findings are withheld still reads as having them.
    let withheld = readable
      ? found.filter((finding) => !readable.has(findingURL(finding))).length
      : 0;
    return {
      touchedBy: id,
      outcome:
        found.length > 0 ? 'errors' : outcome.complete ? 'clean' : 'incomplete',
      indexedURLs: readable
        ? outcome.urls.filter((url) => readable.has(url))
        : outcome.urls,
      ...(outcome.complete ? {} : { complete: false as const }),
      ...(withheld > 0 ? { withheld } : {}),
    };
  });
  return {
    data: readable
      ? data
          .filter((finding) => readable.has(findingURL(finding)))
          .map((finding) => withReadableErrors(finding, readable))
      : data,
    writes,
  };
}

// The outcomes of writes, for a caller the realm ACL refused, or
// `not-theirs` where any of them was made by anyone else. Whose writes they
// are is learned as soon as an index job carries each id, before the realm
// waits on their indexing, so a caller can't make the realm wait on
// another's write; a write made a moment ago, whose job isn't queued yet, is
// looked for within the time that takes. A write that matched what was
// stored queues no index job and has no writer to check: its report says
// nothing but that. The archived seal is applied only once some write is
// known to be theirs, so no one else is told the realm is archived.
async function ownWriteOutcomes(
  touchedBy: string[],
  waitMs: number,
  clearance: Clearance,
  host: Reads,
): Promise<WriteIndexOutcome[] | 'not-theirs' | Refusal> {
  let started = Date.now();
  // The whole wait bounds the read, so a slow database read still learns
  // whose the writes are while time is left; the time a job takes to be
  // queued is looked for only within its own grace.
  let outcomes = await host.writeIndexOutcomes(touchedBy, waitMs, {
    untilQueued: true,
  });
  let me = clearance.effectiveUser;
  // A write not read before the wait ran out has no writer to check yet. It
  // answers `pending` whoever made it, so it tells the caller nothing about
  // another's write.
  let allTheirs = () =>
    outcomes.every(
      (outcome) =>
        outcome.kind === 'no-index-pass' ||
        isUnreadWrite(outcome) ||
        madeOnlyBy(outcome, me),
    );
  let someTheirs = () =>
    outcomes.some(
      (outcome) => outcome.kind !== 'no-index-pass' && !isUnreadWrite(outcome),
    );
  let sealed = () => {
    let { seal } = clearance;
    return seal && someTheirs()
      ? workRefusal(clearance, { code: 'archived' }, seal.message)
      : undefined;
  };
  if (!allTheirs()) {
    return 'not-theirs';
  }
  if (outcomes.every((outcome) => outcome.kind === 'no-index-pass')) {
    return outcomes;
  }
  let refusal = sealed();
  if (refusal) {
    return refusal;
  }
  let left = waitMs - (Date.now() - started);
  // A write not read yet is left out: whose it is isn't known, and a caller
  // can't make the realm wait on another's write.
  let pending = touchedBy.filter(
    (_id, index) =>
      outcomes[index].kind === 'pending' && !isUnreadWrite(outcomes[index]),
  );
  if (pending.length > 0 && left > 0) {
    let again = await host.writeIndexOutcomes(pending, left);
    let byId = new Map(pending.map((id, index) => [id, again[index]]));
    outcomes = outcomes.map(
      (outcome, index) => byId.get(touchedBy[index]) ?? outcome,
    );
    // Another write may have sent the same request id while the realm waited.
    if (!allTheirs()) {
      return 'not-theirs';
    }
    // A write first read only now may be the first known to be theirs.
    refusal = sealed();
    if (refusal) {
      return refusal;
    }
  }
  return outcomes;
}

// Whether `me` made every write the outcome carries, since a client chooses
// its request id and two writes may send the same one.
function madeOnlyBy(
  outcome: Exclude<WriteIndexOutcome, { kind: 'no-index-pass' }>,
  me: string | undefined,
): boolean {
  // A writer recorded as `null` wasn't signed in, so is never `me`.
  return (
    !!me &&
    outcome.writers.length > 0 &&
    outcome.writers.every((writer) => writer === me)
  );
}

function findingURL(finding: IndexingFinding): string {
  return finding.attributes.url as string;
}

function errorDocOf(finding: IndexingFinding): SerializedError | undefined {
  return (finding.attributes.errorDoc as SerializedError | null) ?? undefined;
}

function depsOf(finding: IndexingFinding): string[] {
  return errorDocOf(finding)?.deps ?? [];
}

function errorIdOf(finding: IndexingFinding): string[] {
  let id = errorDocOf(finding)?.id;
  return id ? [id] : [];
}

// Whether an error is about another path than the finding's own, as when a
// card takes over the error of a linked card or file that is in error.
function isAboutAnotherPath(finding: IndexingFinding, id: string): boolean {
  let url = findingURL(finding);
  return id !== url && `${id}.json` !== url;
}

// A finding on a path the caller may read, for a caller the realm ACL refused,
// keeping only what its error says about paths they may read. The card's own
// path being readable says nothing of the modules and cards its links reach:
// their stored errors ride along as `additionalErrors`, and their paths among
// the `deps`. An error carries no path to check it by (the one a module throws
// has no id), so every additional error is left out, `withheldErrors` counting
// them, and so is every dep they may not read. A module dep is named without
// its extension, so it names no stored file to check, and is left out too.
// A card whose link is in error takes that error over as its own, naming the
// linked path as its `id`; where they may not read that path, the error says
// only that a dependency is in error, and counts among `withheldErrors`.
function withReadableErrors(
  finding: IndexingFinding,
  readable: Set<string>,
): IndexingFinding {
  let errorDoc = errorDocOf(finding);
  if (!errorDoc) {
    return finding;
  }
  let withheldErrors = errorDoc.additionalErrors?.length ?? 0;
  let deps = errorDoc.deps
    ? { deps: errorDoc.deps.filter((dep) => readable.has(dep)) }
    : {};
  let kept: SerializedError;
  if (
    errorDoc.id &&
    isAboutAnotherPath(finding, errorDoc.id) &&
    !readable.has(errorDoc.id)
  ) {
    withheldErrors++;
    kept = {
      message: `Indexing failed because a dependency of ${findingURL(finding)} is in error state`,
      status: errorDoc.status,
      id: null,
      additionalErrors: null,
      ...deps,
    };
  } else {
    kept = { ...errorDoc, additionalErrors: null, ...deps };
  }
  return {
    ...finding,
    attributes: {
      ...finding.attributes,
      errorDoc: kept,
      ...(withheldErrors > 0 ? { withheldErrors } : {}),
    },
  };
}

// The URLs, of those given, whose path the caller's policy lets them read, as
// the gate would decide it: a file's stored bytes through its `readSource`,
// and for a card's document, the card through its `read` as well.
//
// A card that failed to index is what the report is most often about, and its
// error row matches no grant, so its `read` is judged by the type its stored
// document names, where that type still resolves (`erroredCardsByStoredType`).
// A card whose type no longer resolves, such as one whose class the write
// removed, stays withheld.
async function readablePaths(
  urls: string[],
  clearance: Clearance,
  declined: Exclude<CoarseVerdict, string>,
  host: Reads,
): Promise<Set<string>> {
  let checks: CapabilityCheck[] = [];
  let asked: string[] = [];
  for (let url of new Set(urls)) {
    checks.push({ target: url, operation: 'readSource' });
    asked.push(url);
    if (url.endsWith('.json')) {
      checks.push({ target: url.slice(0, -'.json'.length), operation: 'read' });
      asked.push(url);
    }
  }
  if (checks.length === 0) {
    return new Set();
  }
  let actor = clearance.effectiveUser ?? '';
  let who: CapabilityCaller = {
    caller: scopeCallerFor(actor),
    searchPrincipal: searchPrincipal(
      clearance.effectiveUser,
      clearance.realmAuthority,
    ),
    coarseDeclined: declined.declined,
    erroredCardsByStoredType: true,
  };
  let { admitted } = await checkCapabilities(
    host.capabilityCore(clearance.run),
    checks,
    who,
  );
  return new Set(asked.filter((_url, index) => admitted[index]));
}

// The findings on the realm's index rows and renderings, or only on those at
// `urls`.
async function findings(
  host: Reads,
  urls?: string[],
): Promise<IndexingFinding[]> {
  let rowFindings = (await host.indexingErrorRows(urls)).flatMap(findingsOf);
  let renderingFindings = (await host.staleRenderingRows(urls)).map(
    (row): IndexingFinding => ({
      type: 'transient-render-retries-exhausted',
      id: `html::${row.type}::${row.url}::transient-render-retries-exhausted`,
      attributes: {
        url: row.url,
        entryType: row.type,
        channel: 'html',
        failedRenders: row.diagnostics?.transientRenderFailureRenders ?? null,
        transientRenderError: row.diagnostics?.transientRenderError ?? null,
      },
    }),
  );
  return [...renderingFindings, ...rowFindings];
}

function retriesExhaustedCount(data: IndexingFinding[]): number {
  return data.filter(
    (finding) => finding.type === 'transient-render-retries-exhausted',
  ).length;
}

// The findings one index row carries. A single row can carry more than one
// independent finding — e.g. a markdown skill with both unparseable
// frontmatter and a broken card reference in its body — and each is its own
// resource, so a consumer filtering by `type` (the JSON CLI, or anyone
// selecting only 'broken-link') never loses a signal just because it
// co-occurs with another.
//
// 'indexing-error' = row.has_error = TRUE (rendered/indexed badly).
//   Any brokenLinks ride along as an attribute since the row's headline is
//   the render failure, not the dead targets.
// 'broken-link' = the index row is healthy but the rendered card has dead
//   linksTo/linksToMany targets surfaced by render.meta.
// 'frontmatter-error' = the index row is healthy but the file's YAML
//   frontmatter wouldn't parse, so anything it declared was dropped.
// 'tool-schema-error' = the index row is healthy but one or more of the
//   skill's frontmatter tools failed schema generation, so those tools won't
//   be callable until fixed.
// 'transient-render-retries-exhausted' = the row kept its last good content
//   because its visit kept failing transiently through every retry.
// All classes share the (entryType, url) key; the discriminator lets
// consumers branch on which attributes to read.
function findingsOf(row: IndexingErrorRow): IndexingFinding[] {
  let brokenLinks =
    row.diagnostics && Array.isArray(row.diagnostics.brokenLinks)
      ? (row.diagnostics.brokenLinks as unknown[])
      : null;
  let frontmatterParseError =
    row.diagnostics &&
    typeof row.diagnostics.frontmatterParseError === 'object' &&
    row.diagnostics.frontmatterParseError !== null
      ? (row.diagnostics.frontmatterParseError as Record<string, unknown>)
      : null;
  let toolSchemaErrors =
    row.diagnostics && Array.isArray(row.diagnostics.toolSchemaErrors)
      ? (row.diagnostics.toolSchemaErrors as unknown[])
      : null;
  // Source of truth is the row's `has_error` column: the query admits rows
  // with `has_error = TRUE` OR diagnostic findings, so a row can arrive here
  // with `has_error = FALSE` but non-empty diagnostics. Branching on
  // `row.error_doc != null` instead would silently drop any row where
  // `has_error = TRUE` but `error_doc` is NULL.
  let hasError = row.has_error === true;
  let baseAttributes = {
    url: row.url,
    entryType: row.type,
    // Any reader of the realm, and a writer the policy admits reading a write
    // of their own, can call this (see `withoutQueueClaim`).
    diagnostics: row.diagnostics
      ? withoutQueueClaim(row.diagnostics)
      : row.diagnostics,
  };
  let findings: {
    type: IndexingFindingType;
    attributes: Record<string, unknown>;
  }[] = [];
  if (hasError) {
    let attributes: Record<string, unknown> = {
      ...baseAttributes,
      errorDoc: row.error_doc,
    };
    if (brokenLinks && brokenLinks.length > 0) {
      attributes.brokenLinks = brokenLinks;
    }
    findings.push({ type: 'indexing-error', attributes });
  } else {
    if (frontmatterParseError) {
      findings.push({
        type: 'frontmatter-error',
        attributes: { ...baseAttributes, frontmatterParseError },
      });
    }
    if (toolSchemaErrors && toolSchemaErrors.length > 0) {
      findings.push({
        type: 'tool-schema-error',
        attributes: { ...baseAttributes, toolSchemaErrors },
      });
    }
    if (brokenLinks && brokenLinks.length > 0) {
      findings.push({
        type: 'broken-link',
        attributes: { ...baseAttributes, brokenLinks },
      });
    }
    if (
      Array.isArray(row.diagnostics?.transientRenderFailure) &&
      transientRenderRetriesExhausted(
        row.diagnostics?.transientRenderFailureRenders as number,
      )
    ) {
      findings.push({
        type: 'transient-render-retries-exhausted',
        attributes: {
          ...baseAttributes,
          channel: 'index',
          failedRenders: row.diagnostics?.transientRenderFailureRenders,
          transientRenderError: row.diagnostics?.transientRenderError,
        },
      });
    }
  }
  return findings.map((finding) => ({
    type: finding.type,
    // `(type, url)` is the boxel_index PK partition; encoding both keeps the
    // JSON:API resource id unique when the same URL fails as both 'instance'
    // and 'file'. When a single row yields more than one finding the finding
    // class is appended too, so the two resources don't collide on a shared
    // id.
    id:
      findings.length > 1
        ? `${row.type}::${row.url}::${finding.type}`
        : `${row.type}::${row.url}`,
    attributes: finding.attributes,
  }));
}
