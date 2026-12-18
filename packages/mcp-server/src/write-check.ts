// Whether writes to one workspace indexed cleanly, and what the model does
// next.
//
// Each write is asked about on its own, through `RealmAccess.indexingErrors`
// with the write's id as `touchedBy`: the realm finds the write's index jobs,
// waits on them for at most `waitMs` whichever replica took the write, and
// answers how they went, with the findings on every row they rewrote, the
// write's dependents included (`meta.write`). The writes are asked about at
// once, within one budget.

import {
  isRealmRefusal,
  type JsonApiResource,
  type RealmAccess,
  type RealmRefusal,
} from './realm-access.ts';
import type { McpCaller } from './types.ts';

// What a check found, worst first: a workspace whose indexing failed, errors
// to fix, indexing not finished, a check that can't be made, and clean.
export const CHECK_RESULTS = [
  'index-failed',
  'errors',
  'pending',
  'unavailable',
  'ok',
] as const;

export type CheckResult = (typeof CHECK_RESULTS)[number];

// Why a write is `pending` or `unavailable`, where it isn't the usual reason:
// - `not-started`: no indexing carries its id yet. A write that saved what
//   was already there starts none, so asking again would never end.
// - `not-reported`: the workspace answered without a report on the write, so
//   its findings can't be told apart from the rest of the workspace's.
export type CheckCause = 'not-started' | 'not-reported';

// One write's check.
export interface CheckedWrite {
  writeId: string;
  checks: CheckResult;
  cause?: CheckCause;
  // Why the workspace's indexing failed, without a stack (`index-failed`).
  failure?: string;
}

export interface WriteCheck {
  // Every write's indexing finished, so `checks` is `ok` or `errors`.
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
    "Saved, but indexing hasn't started for this write. Call `boxel_check` " +
    'once more with this writeId; if it is still pending, the content may be ' +
    "unchanged: read it back to confirm. Don't write again.",
  'index-failed':
    "Saved, but this workspace's indexing has failed; tell the user.",
  unavailable:
    "Saved; it can't be checked with your access. Read it back to confirm.",
  'not-reported':
    "Saved, but this workspace can't report on one write. Read it back to " +
    'confirm.',
};

// The same, for several writes.
export const CHECK_NEXT_MANY: Record<NextKey, string> = {
  ...CHECK_NEXT,
  pending: "Saved. Call `boxel_check` with these writeIds; don't write again.",
  'not-started':
    "Saved, but indexing hasn't started for these writes. Call " +
    '`boxel_check` once more with these writeIds; if they are still pending, ' +
    "their content may be unchanged: read them back to confirm. Don't write " +
    'again.',
  unavailable:
    "Saved; they can't be checked with your access. Read them back to " +
    'confirm.',
  'not-reported':
    "Saved, but this workspace can't report on one write. Read them back to " +
    'confirm.',
};

// The longest wait the realm takes for one write (its `waitMs` cap), and the
// time kept back from the budget for the realm's own queries and the answer.
export const MAX_WRITE_WAIT_MS = 50_000;
export const WAIT_MARGIN_MS = 1_000;

// The writes `writeIds` made to `workspace`, checked within `budgetMs`: a
// write not indexed by then is `pending`, and so is every write once `signal`
// aborts. A refusal of the check is the answer, except `forbidden`: a caller
// a realm policy admits to write but not to read the workspace's indexing
// errors gets `unavailable`.
export async function checkWrites<C extends McpCaller>(
  access: RealmAccess<C>,
  caller: C,
  { workspace, writeIds }: { workspace: string; writeIds: readonly string[] },
  { budgetMs, signal }: { budgetMs: number; signal?: AbortSignal },
): Promise<WriteCheck | RealmRefusal> {
  let deadline = Date.now() + budgetMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  let stopped = new Promise<typeof STOPPED>((resolve) => {
    timer = setTimeout(() => resolve(STOPPED), Math.max(0, budgetMs));
    onAbort = () => resolve(STOPPED);
    if (signal?.aborted) {
      resolve(STOPPED);
    } else {
      signal?.addEventListener('abort', onAbort, { once: true });
    }
  });
  try {
    let checked = await Promise.all(
      writeIds.map((writeId) =>
        checkOne(access, caller, workspace, writeId, deadline, stopped),
      ),
    );
    let refusal = checked.find(isRealmRefusal);
    if (refusal) {
      return refusal;
    }
    return combinedChecks(checked as WriteCheck[]);
  } finally {
    clearTimeout(timer);
    if (onAbort) {
      signal?.removeEventListener('abort', onAbort);
    }
  }
}

// Several checks as one: every write, in `order` when given, the worst check
// with its `next`, and each finding once (a dependent two writes both broke is
// one finding).
export function combinedChecks(
  checks: readonly WriteCheck[],
  order?: readonly string[],
): WriteCheck {
  let writes = checks.flatMap((check) => check.writes);
  if (order) {
    let byId = new Map(writes.map((write) => [write.writeId, write]));
    writes = order.flatMap((writeId) => byId.get(writeId) ?? []);
  }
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
  let errors = new Map<string, JsonApiResource>();
  for (let check of checks) {
    for (let finding of check.errors ?? []) {
      errors.set(JSON.stringify([finding.type, finding.id]), finding);
    }
  }
  return {
    indexed: writes.every(
      (write) => write.checks === 'ok' || write.checks === 'errors',
    ),
    checks: worst,
    ...(errors.size > 0 ? { errors: [...errors.values()] } : {}),
    next: (writes.length > 1 ? CHECK_NEXT_MANY : CHECK_NEXT)[key],
    writes,
  };
}

const STOPPED = Symbol('stopped');

// The realm's report on one write (`meta.write`). The connector can't import
// the realm's types (ADR 057 §1.1), so it reads the report as data.
interface WriteReport {
  outcome?: unknown;
  failure?: unknown;
}

async function checkOne<C extends McpCaller>(
  access: RealmAccess<C>,
  caller: C,
  workspace: string,
  writeId: string,
  deadline: number,
  stopped: Promise<typeof STOPPED>,
): Promise<WriteCheck | RealmRefusal> {
  let waitMs = Math.max(
    0,
    Math.min(
      MAX_WRITE_WAIT_MS,
      Math.floor(deadline - Date.now() - WAIT_MARGIN_MS),
    ),
  );
  let one = (
    write: Omit<CheckedWrite, 'writeId'>,
    findings: JsonApiResource[] = [],
  ) =>
    combinedChecks([
      {
        indexed: false,
        checks: write.checks,
        ...(findings.length > 0 ? { errors: findings } : {}),
        next: '',
        writes: [{ writeId, ...write }],
      },
    ]);
  // The in-process call can't be stopped, so the check stops waiting for it.
  let answer = await Promise.race([
    access.indexingErrors(
      { realm: workspace, touchedBy: writeId, waitMs },
      caller,
    ),
    stopped,
  ]);
  if (answer === STOPPED) {
    return one({ checks: 'pending' });
  }
  if (isRealmRefusal(answer)) {
    return answer.refused === 'forbidden'
      ? one({ checks: 'unavailable' })
      : answer;
  }
  let report = answer.meta?.write as WriteReport | undefined;
  switch (report?.outcome) {
    case 'clean':
      return one({ checks: 'ok' });
    case 'errors':
      return one(
        { checks: 'errors' },
        Array.isArray(answer.data) ? answer.data : [],
      );
    case 'pending':
      return one({ checks: 'pending' });
    case 'no-index-pass':
      return one({ checks: 'pending', cause: 'not-started' });
    case 'index-failed':
      return one({
        checks: 'index-failed',
        ...(typeof report.failure === 'string'
          ? { failure: report.failure }
          : {}),
      });
    default:
      return one({ checks: 'unavailable', cause: 'not-reported' });
  }
}
