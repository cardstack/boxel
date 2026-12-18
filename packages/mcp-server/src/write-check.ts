// Whether writes to one workspace indexed cleanly: what `boxel_check` answers,
// and what a read after a write (`boxel_read_card`'s `afterWrite`) answers with
// its card.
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
// to fix, indexing not finished, a check the caller's access can't make, and
// clean.
export const CHECK_RESULTS = [
  'index-failed',
  'errors',
  'pending',
  'unavailable',
  'ok',
] as const;

export type CheckResult = (typeof CHECK_RESULTS)[number];

// One write's check.
export interface CheckedWrite {
  writeId: string;
  checks: CheckResult;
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

// What the model is told to do next, by check. A write that is `pending`
// because its indexing hasn't started has its own: a write that saved what was
// already there starts no indexing, so asking again would never end.
export const CHECK_NEXT = {
  ok: 'Saved and checked.',
  errors:
    'Saved, but indexing found the errors listed. Read each failing file ' +
    'again, then fix all of them in as few writes as you can, and call ' +
    '`boxel_check` with the new writeIds. After three rounds that still fail, ' +
    'stop and show the user the errors.',
  pending: "Saved. Call `boxel_check` with this writeId; don't write again.",
  'not-started':
    "Saved, but indexing hasn't started for this write. Call `boxel_check` " +
    'once more with this writeId; if it is still pending, the content may be ' +
    "unchanged: read it back to confirm. Don't write again.",
  'index-failed':
    "Saved, but this workspace's indexing has failed; tell the user.",
  unavailable:
    "Saved; it can't be checked with your access. Read it back to confirm.",
} as const;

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
    return summed(checked as Checked[]);
  } finally {
    clearTimeout(timer);
    if (onAbort) {
      signal?.removeEventListener('abort', onAbort);
    }
  }
}

const STOPPED = Symbol('stopped');

interface Checked extends CheckedWrite {
  findings: JsonApiResource[];
  notStarted?: true;
}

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
): Promise<Checked | RealmRefusal> {
  let waitMs = Math.max(
    0,
    Math.min(
      MAX_WRITE_WAIT_MS,
      Math.floor(deadline - Date.now() - WAIT_MARGIN_MS),
    ),
  );
  // The in-process call can't be stopped, so the check stops waiting for it.
  let answer = await Promise.race([
    access.indexingErrors(
      { realm: workspace, touchedBy: writeId, waitMs },
      caller,
    ),
    stopped,
  ]);
  if (answer === STOPPED) {
    return { writeId, checks: 'pending', findings: [] };
  }
  if (isRealmRefusal(answer)) {
    return answer.refused === 'forbidden'
      ? { writeId, checks: 'unavailable', findings: [] }
      : answer;
  }
  let report = answer.meta?.write as WriteReport | undefined;
  switch (report?.outcome) {
    case 'clean':
      return { writeId, checks: 'ok', findings: [] };
    case 'errors':
      return {
        writeId,
        checks: 'errors',
        findings: Array.isArray(answer.data) ? answer.data : [],
      };
    case 'pending':
      return { writeId, checks: 'pending', findings: [] };
    case 'no-index-pass':
      return { writeId, checks: 'pending', findings: [], notStarted: true };
    case 'index-failed':
      return {
        writeId,
        checks: 'index-failed',
        findings: [],
        ...(typeof report.failure === 'string'
          ? { failure: report.failure }
          : {}),
      };
    default:
      // A realm that doesn't report on one write: the write can't be told
      // apart from the rest of the workspace, so it isn't checked.
      return { writeId, checks: 'unavailable', findings: [] };
  }
}

function summed(checked: Checked[]): WriteCheck {
  let checks =
    CHECK_RESULTS.find((result) =>
      checked.some((write) => write.checks === result),
    ) ?? 'ok';
  let next: string =
    checks === 'pending' &&
    checked.every((write) => write.checks !== 'pending' || write.notStarted)
      ? CHECK_NEXT['not-started']
      : CHECK_NEXT[checks];
  // A dependent two writes both broke is one finding.
  let errors = new Map<string, JsonApiResource>();
  for (let { findings } of checked) {
    for (let finding of findings) {
      errors.set(JSON.stringify([finding.type, finding.id]), finding);
    }
  }
  return {
    indexed: checked.every(
      (write) => write.checks === 'ok' || write.checks === 'errors',
    ),
    checks,
    ...(errors.size > 0 ? { errors: [...errors.values()] } : {}),
    next,
    writes: checked.map(({ writeId, checks, failure }) => ({
      writeId,
      checks,
      ...(failure !== undefined ? { failure } : {}),
    })),
  };
}
