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

// One module a deep check loaded, or didn't:
// - `ok`: it evaluated.
// - `error`: it threw while loading; `message` says what.
// - `unavailable`: it couldn't be loaded this time (the renderer was busy, a
//   fetch it needed failed, the connection's rate ran out, or the check's time
//   did); `message` says why.
export interface ModuleCheck {
  module: string;
  status: 'ok' | 'error' | 'unavailable';
  message?: string;
}

// What a deep check found: each module it loaded, and how many more modules
// the writes' indexing rewrote than one check loads.
export interface DeepCheck {
  modules: ModuleCheck[];
  skipped?: number;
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
  // With `deep`: the modules among the rows the writes' indexing rewrote,
  // loaded through the renderer.
  deep?: DeepCheck;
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

// Added to `next` when a deep check found a module that failed to load.
export const DEEP_NEXT_ERRORS =
  ' A module in `deep` failed to load: re-read it and fix it as you would ' +
  'an indexing error.';

// Added to `next` when a deep check couldn't load a module this time.
export const DEEP_NEXT_UNAVAILABLE =
  ' A module in `deep` could not be loaded this time: call `boxel_check` ' +
  'with `deep` again in a minute to load it. If its message names a URL that ' +
  'still fails then, check that URL.';

// The most modules one deep check loads, each a render the connection's
// module-render rate counts.
export const MAX_DEEP_MODULES = 5;

// The files a deep check loads: the realm's modules, by extension.
const MODULE_EXTENSION = /\.(gts|gjs|ts|js)$/;

// The outcomes of a write whose indexing rewrote rows a deep check loads.
const INDEXED_OUTCOMES: unknown[] = ['clean', 'errors', 'incomplete'];

// The writes `writeIds` made to `workspace`, checked within `budgetMs`: a
// write not indexed by then is `pending`. With `deep`, each module among the
// rows the writes' indexing rewrote is then loaded within what is left of the
// budget. A refusal of the check, `forbidden` included, is the answer
// (ADR 057 §1.2).
export async function checkWrites<C extends McpCaller>(
  access: RealmAccess<C>,
  caller: C,
  { workspace, writeIds }: { workspace: string; writeIds: readonly string[] },
  { budgetMs, deep = false }: { budgetMs: number; deep?: boolean },
): Promise<WriteCheck | RealmRefusal> {
  let deadline = Date.now() + budgetMs;
  let waitMs = Math.max(
    0,
    Math.min(MAX_WRITE_WAIT_MS, Math.floor(budgetMs - WAIT_MARGIN_MS)),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timerFired = false;
  let stopped = new Promise<typeof STOPPED>((resolve) => {
    timer = setTimeout(
      () => {
        timerFired = true;
        resolve(STOPPED);
      },
      Math.max(0, budgetMs),
    );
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
    let written = answer.meta.writes as WriteReport[];
    let reports = writeIds.map((writeId) =>
      written.find((report) => report?.touchedBy === writeId),
    );
    let combined = combinedChecks(
      writeIds.map((writeId, i) => checkOne(writeId, reports[i])),
      Array.isArray(answer.data) ? answer.data : [],
    );
    // A write still indexing is checked again, deep included, so nothing is
    // loaded until every write has finished. A write whose indexing never
    // started has no modules to load and holds up no other write's.
    if (
      !deep ||
      combined.writes.some(
        (write) => write.checks === 'pending' && write.cause !== 'not-started',
      )
    ) {
      return combined;
    }
    let { held, more } = await heldModules(
      access,
      caller,
      [
        ...new Set(
          reports.flatMap((report) =>
            INDEXED_OUTCOMES.includes(report?.outcome) &&
            Array.isArray(report?.indexedURLs)
              ? report.indexedURLs.filter(
                  (url): url is string =>
                    typeof url === 'string' &&
                    MODULE_EXTENSION.test(new URL(url).pathname),
                )
              : [],
          ),
        ),
      ],
      stopped,
    );
    // A timer can fire a millisecond before the clock reaches the deadline,
    // and a busy process can pass the deadline before its timer fires. Either
    // one ends the budget.
    let outOfTime = timerFired || Date.now() >= deadline;
    let loaded = await loadModules(access, caller, held, outOfTime, stopped);
    return {
      ...combined,
      next:
        combined.next +
        (loaded.some((module) => module.status === 'error')
          ? DEEP_NEXT_ERRORS
          : '') +
        (loaded.some((module) => module.status === 'unavailable')
          ? DEEP_NEXT_UNAVAILABLE
          : ''),
      deep: { modules: loaded, ...(more > 0 ? { skipped: more } : {}) },
    };
  } finally {
    clearTimeout(timer);
  }
}

// The first `MAX_DEEP_MODULES` of `modules` the workspace still holds, and
// how many more there are, or may be, past them. The rows a write's indexing
// rewrote include the files it deleted, which are left out rather than
// loaded. A module whose read doesn't answer within the check's time is
// kept, and its load says so.
async function heldModules<C extends McpCaller>(
  access: RealmAccess<C>,
  caller: C,
  modules: readonly string[],
  stopped: Promise<typeof STOPPED>,
): Promise<{ held: string[]; more: number }> {
  let held: string[] = [];
  let next = 0;
  while (held.length < MAX_DEEP_MODULES && next < modules.length) {
    let batch = modules.slice(next, next + MAX_DEEP_MODULES - held.length);
    next += batch.length;
    let answers = await Promise.all(
      batch.map((url) =>
        Promise.race([access.readFile({ url, maxBytes: 1 }, caller), stopped]),
      ),
    );
    held.push(
      ...batch.filter(
        (_url, i) =>
          !(
            isRealmRefusal(answers[i]) &&
            (answers[i] as RealmRefusal).refused === 'not-found'
          ),
      ),
    );
  }
  return { held, more: modules.length - next };
}

// Each of `modules` loaded through the renderer, at once. A load the check's
// budget ran out on, or that would start after it had, is `unavailable`
// without taking a render.
async function loadModules<C extends McpCaller>(
  access: RealmAccess<C>,
  caller: C,
  modules: readonly string[],
  outOfTime: boolean,
  stopped: Promise<typeof STOPPED>,
): Promise<ModuleCheck[]> {
  return await Promise.all(
    modules.map(async (module): Promise<ModuleCheck> => {
      if (outOfTime) {
        return { module, status: 'unavailable', message: OUT_OF_TIME };
      }
      let answer = await Promise.race([
        access.prerenderModule({ url: module }, caller),
        stopped,
      ]);
      if (answer === STOPPED) {
        return { module, status: 'unavailable', message: OUT_OF_TIME };
      }
      if (isRealmRefusal(answer)) {
        return {
          module,
          status: 'unavailable',
          message: answer.message,
        };
      }
      let attributes = (
        answer.data as { attributes?: Record<string, unknown> } | undefined
      )?.attributes;
      if (attributes?.status === 'ready') {
        return { module, status: 'ok' };
      }
      let error = attributes?.error as { error?: ModuleError } | undefined;
      if (rendererFailed(error?.error)) {
        return { module, status: 'unavailable', message: RENDERER_FAILED };
      }
      // A fetch that failed at the network layer is usually a dropped
      // connection, but an import from a host that doesn't exist fails the
      // same way every time. The error's own message names the URL, so the
      // caller can tell.
      let fetchFailed = error?.error?.gatewayFailure === true;
      return {
        module,
        status: fetchFailed ? 'unavailable' : 'error',
        message:
          typeof error?.error?.message === 'string'
            ? error.error.message
            : 'The module failed to load.',
      };
    }),
  );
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

const OUT_OF_TIME = "It didn't load within the check's time.";

const RENDERER_FAILED = "The renderer couldn't finish loading it this time.";

// The fields of a module check's error that say whether the module failed, or
// the renderer or a fetch did. The connector can't import the realm's types (ADR 057
// §1.1), so it reads them as data.
interface ModuleError {
  message?: unknown;
  title?: unknown;
  status?: unknown;
  renderTimeout?: unknown;
  rendererCrashed?: unknown;
  gatewayFailure?: unknown;
}

// Whether a module check's error is the renderer's rather than the module's:
// a render that timed out, a renderer that exited, a 502, 503 or 504 on the
// way to it, or a stale response from a tab that had moved on. A module that
// fails on its own carries none of these.
function rendererFailed(error: ModuleError | undefined): boolean {
  let status = Number(error?.status);
  return (
    error?.renderTimeout === true ||
    error?.rendererCrashed === true ||
    error?.title === 'Render timeout' ||
    error?.title === 'Stale module response' ||
    status === 502 ||
    status === 503 ||
    status === 504
  );
}

// The realm's report on one write (an entry of `meta.writes`). The connector
// can't import the realm's types (ADR 057 §1.1), so it reads the report as
// data.
interface WriteReport {
  touchedBy?: unknown;
  outcome?: unknown;
  failure?: unknown;
  complete?: unknown;
  indexedURLs?: unknown;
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
