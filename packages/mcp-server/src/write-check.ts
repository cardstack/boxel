// Whether writes to one workspace indexed cleanly, and what the model does
// next.
//
// The writes are asked about together, in one `RealmAccess.indexingErrors`
// call with their ids as `touchedBy`: the realm finds each write's index jobs,
// waits on them for at most `waitMs` whichever replica took the writes, and
// answers how each went (`meta.writes`), with the findings on every row they
// rewrote, the writes' dependents included. A write whose indexing takes more
// index jobs than one report follows is answered for the part it followed
// (`complete: false`).

import {
  isRealmRefusal,
  type JsonApiResource,
  type RealmAccess,
  type RealmRefusal,
} from './realm-access.ts';
import type { McpCaller, McpWriteReport } from './types.ts';

// What a check found, worst first: a workspace whose indexing failed, errors
// to fix, indexing not finished, a workspace that answered without a report
// on the write, indexing clean in the part one report follows but going
// further, and clean.
export const CHECK_RESULTS = [
  'index-failed',
  'errors',
  'pending',
  'unavailable',
  'incomplete',
  'ok',
] as const;

export type CheckResult = (typeof CHECK_RESULTS)[number];

// Why a write is `pending`, where it isn't the usual reason:
// - `not-started`: no indexing in the workspace carries its id yet. A write
//   that saved what was already there starts none, and neither does a write
//   to another workspace, so asking again would never end.
export type CheckCause = 'not-started';

// One write's check.
export interface CheckedWrite {
  writeId: string;
  checks: CheckResult;
  cause?: CheckCause;
  // Why the workspace's indexing failed, without a stack (`index-failed`).
  failure?: string;
  // The write's indexing went past what one report follows, so its `errors`
  // are those found in the part followed, and more may follow.
  complete?: false;
  // How many of the write's errors are on files the caller may not read, and
  // so are left out of `errors`.
  withheld?: number;
}

export interface WriteCheck {
  // Every write's indexing finished, so `checks` is `ok` or `errors`, and was
  // followed all the way.
  indexed: boolean;
  // The worst of the writes' checks.
  checks: CheckResult;
  // The findings on the rows the writes' indexing rewrote (`errors`), each a
  // JSON:API resource as the realm reports it, its `attributes.url` naming
  // the file or card.
  errors?: JsonApiResource[];
  // What the model does next, for the worst check.
  next: string;
  writes: CheckedWrite[];
}

type NextKey = CheckResult | CheckCause;

// What the model is told to do next, for one write, by check or cause.
export const CHECK_NEXT: Record<NextKey, string> = {
  ok: 'Saved and checked.',
  errors:
    'Saved, but indexing found the errors listed. Re-read each failing file, ' +
    'then fix all of them in as few writes as you can, using its exact ' +
    "current text; don't repeat a failed match without re-reading. Then " +
    'call `boxel_check` with the new writeIds. After three rounds that ' +
    'still fail, stop and show the user the errors.',
  pending: "Saved. Call `boxel_check` with this writeId; don't write again.",
  'not-started':
    "Indexing hasn't started for this write in this workspace. If the write " +
    'went to another workspace, check it there. Otherwise call ' +
    '`boxel_check` once more with this writeId; if it is still pending, the ' +
    "content may be unchanged: read it back to confirm. Don't write again.",
  'index-failed':
    "Saved, but this workspace's indexing has failed; tell the user.",
  unavailable:
    "Saved, but this workspace can't report on one write. Read it back to " +
    'confirm.',
  incomplete:
    'Saved. The part of its indexing that one check follows found no ' +
    'errors, but its indexing went further. Read back what matters to you ' +
    'to confirm.',
};

// Added to `errors`' next when a write's indexing went past what one check
// follows.
export const CHECK_NEXT_PARTIAL =
  ' Indexing went further than one check follows, so more errors may turn ' +
  'up when you check again.';

// Added to `errors`' next when some errors are left out of what the caller
// is shown.
export const CHECK_NEXT_WITHHELD =
  " Some errors aren't shown to you; tell the user how many (`withheld`).";

// `errors`' next when every error is left out of what the caller is shown.
export const CHECK_NEXT_ALL_WITHHELD =
  "Saved, but indexing found errors that aren't shown to you; tell the " +
  'user how many (`withheld`).';

// The same, for several writes.
export const CHECK_NEXT_MANY: Record<NextKey, string> = {
  ...CHECK_NEXT,
  pending: "Saved. Call `boxel_check` with these writeIds; don't write again.",
  'not-started':
    "Indexing hasn't started for these writes in this workspace. If they " +
    'went to another workspace, check them there. Otherwise call ' +
    '`boxel_check` once more with these writeIds; if they are still ' +
    'pending, their content may be unchanged: read them back to confirm. ' +
    "Don't write again.",
  unavailable:
    "Saved, but this workspace can't report on one write. Read them back " +
    'to confirm.',
  incomplete:
    'Saved. The part of their indexing that one check follows found no ' +
    'errors, but their indexing went further. Read back what matters to you ' +
    'to confirm.',
};

// The longest wait the realm takes for the writes (its `waitMs` cap), and the
// time kept back from the budget for the realm's own queries and the answer.
export const MAX_WRITE_WAIT_MS = 50_000;
export const WAIT_MARGIN_MS = 1_000;

// The writes `writeIds` made to `workspace`, checked within `budgetMs`: a
// write not indexed by then is `pending`. A refusal of the check, `forbidden`
// included, is the answer (ADR 057 §1.2).
export async function checkWrites<C extends McpCaller>(
  access: RealmAccess<C>,
  caller: C,
  { workspace, writeIds }: { workspace: string; writeIds: readonly string[] },
  { budgetMs }: { budgetMs: number },
): Promise<WriteCheck | RealmRefusal> {
  let waitMs = Math.max(
    0,
    Math.min(MAX_WRITE_WAIT_MS, Math.floor(budgetMs - WAIT_MARGIN_MS)),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = new Promise<typeof STOPPED>((resolve) => {
    timer = setTimeout(() => resolve(STOPPED), Math.max(0, budgetMs));
  });
  try {
    // The in-process call can't be stopped, so the check stops waiting for it.
    let answer = await Promise.race([
      access.indexingErrors(
        { realm: workspace, touchedBy: [...writeIds], waitMs },
        caller,
      ),
      stopped,
    ]);
    // A realm that answers past the budget answers for every write at once,
    // so every write reads `pending`, those it had settled included. The
    // realm's wait ends `WAIT_MARGIN_MS` before the budget does.
    if (answer === STOPPED) {
      return combinedChecks(
        writeIds.map((writeId) => ({ writeId, checks: 'pending' })),
      );
    }
    if (isRealmRefusal(answer)) {
      return answer;
    }
    // Without reports on the writes, `data` is not known to be theirs.
    if (!Array.isArray(answer.meta?.writes)) {
      return combinedChecks(
        writeIds.map((writeId) => ({ writeId, checks: 'unavailable' })),
      );
    }
    let reports = answer.meta.writes as WriteReport[];
    return combinedChecks(
      writeIds.map((writeId) =>
        checkOne(
          writeId,
          reports.find((report) => report?.touchedBy === writeId),
        ),
      ),
      Array.isArray(answer.data) ? answer.data : [],
    );
  } finally {
    clearTimeout(timer);
  }
}

// What a check tells its call's record: how it went, how long it was given
// and took, and whether a write is `pending` because the budget ended first.
// A write whose indexing hadn't started is `pending` however long it waits.
export function checkReport(
  { checks, writes }: WriteCheck,
  checkBudgetMs: number,
  indexWaitMs: number,
): McpWriteReport {
  let worst = writes.filter((write) => write.checks === checks);
  let cause = worst[0]?.cause;
  return {
    checkBudgetMs,
    indexWaitMs,
    checks,
    ...(cause && worst.every((write) => write.cause === cause)
      ? { cause }
      : {}),
    budgetRanOut: writes.some(
      (write) => write.checks === 'pending' && write.cause !== 'not-started',
    ),
  };
}

// The writes' checks as one: every write, the worst check with its `next`,
// and the findings on what the writes rewrote, which the realm lists once
// each (a dependent two writes both broke is one finding).
function combinedChecks(
  writes: CheckedWrite[],
  findings: JsonApiResource[] = [],
): WriteCheck {
  let worst =
    CHECK_RESULTS.find((result) =>
      writes.some((write) => write.checks === result),
    ) ?? 'ok';
  let worstWrites = writes.filter((write) => write.checks === worst);
  let cause = worstWrites[0]?.cause;
  let key: NextKey =
    cause && worstWrites.every((write) => write.cause === cause)
      ? cause
      : worst;
  let partial =
    worst === 'errors' && worstWrites.some((write) => write.complete === false);
  let withheld =
    worst === 'errors' && worstWrites.some((write) => write.withheld);
  return {
    indexed: writes.every(
      (write) =>
        (write.checks === 'ok' || write.checks === 'errors') &&
        write.complete !== false,
    ),
    checks: worst,
    ...(findings.length > 0 ? { errors: findings } : {}),
    next:
      withheld && findings.length === 0
        ? CHECK_NEXT_ALL_WITHHELD + (partial ? CHECK_NEXT_PARTIAL : '')
        : (writes.length > 1 ? CHECK_NEXT_MANY : CHECK_NEXT)[key] +
          (partial ? CHECK_NEXT_PARTIAL : '') +
          (withheld ? CHECK_NEXT_WITHHELD : ''),
    writes,
  };
}

const STOPPED = Symbol('stopped');

// The realm's report on one write (an entry of `meta.writes`). The connector
// can't import the realm's types (ADR 057 §1.1), so it reads the report as
// data.
interface WriteReport {
  touchedBy?: unknown;
  outcome?: unknown;
  failure?: unknown;
  complete?: unknown;
  withheld?: unknown;
}

// The check of the write `writeId`, from the realm's report on it.
function checkOne(
  writeId: string,
  report: WriteReport | undefined,
): CheckedWrite {
  switch (report?.outcome) {
    case 'clean':
      return { writeId, checks: 'ok' };
    case 'errors':
      return {
        writeId,
        checks: 'errors',
        ...(report.complete === false ? { complete: false as const } : {}),
        ...(typeof report.withheld === 'number' && report.withheld > 0
          ? { withheld: report.withheld }
          : {}),
      };
    case 'incomplete':
      return { writeId, checks: 'incomplete' };
    case 'pending':
      return { writeId, checks: 'pending' };
    case 'no-index-pass':
      return { writeId, checks: 'pending', cause: 'not-started' };
    case 'index-failed':
      return {
        writeId,
        checks: 'index-failed',
        ...(typeof report.failure === 'string'
          ? { failure: report.failure }
          : {}),
      };
    default:
      return { writeId, checks: 'unavailable' };
  }
}
