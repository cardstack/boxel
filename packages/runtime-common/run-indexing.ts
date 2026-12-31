import type * as JSONTypes from 'json-typescript';

import { getAutomationRun, type AutomationRun } from './automation-runs.ts';
import {
  automationRunLogTag,
  emitAutomationRunEvent,
  jobOfAttempt,
  type AutomationRunIds,
} from './automation-run-telemetry.ts';
import type { DBAdapter } from './db.ts';
import type { Prerenderer, PrerenderResponseMeta } from './index.ts';
import type { MeteredCharges } from './metered-charges.ts';

// The indexing an automation run's commit causes, carried on the jobs that do
// it so the run's identity can be charged for it once it is done (ADR 029
// §1.1, §1.5).
//
// A commit's indexing can take more than one job: a batch that writes a module
// and then instances runs an index pass for the module before the one for the
// whole write, and the write's last index pass hands its HTML renders to a
// `prerender_html` job. Each job adds what it measured to the usage it was
// handed and passes the total to the next, and the last job charges it. The
// charge is written once per run, so the run's indexing is one charge, priced
// when its last job completes.
//
// A job carrying a run's indexing never shares a pass with another writer's
// work, in either direction (see `sameRunIndexing`). When another writer's
// pass commits while a run's pass runs, the run's pass checks what that
// commit left stale and re-visits it before committing, and may enqueue a
// follow-up pass for what is still stale after that. Those rounds, and the
// follow-up, are caused by the other writer, so the run's pass measures
// neither: it leaves out the rounds' worker time (`validationMs`) and the tab
// time of renders made in them (`meteredPrerenderer`'s `excluding`), and the
// follow-up carries no run. Everything else it measures was caused by the
// run.
export interface RunIndexing extends JSONTypes.Object {
  // The `automation_runs` id of the run whose commit is being indexed.
  runId: string;
  // Seconds a worker process spent on the jobs that have finished so far.
  workerProcessSeconds: number;
  // Seconds of prerender tab time those jobs' renders took.
  prerenderTabSeconds: number;
}

// The indexing a run's commit causes before any job has run.
export function runIndexingFor(runId: string): RunIndexing {
  return { runId, workerProcessSeconds: 0, prerenderTabSeconds: 0 };
}

// Read loosely, from job args or a job result: anything but the full shape
// reads as no run, so a job published without the field indexes as it always
// has and charges nothing.
export function parseRunIndexing(value: unknown): RunIndexing | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  let { runId, workerProcessSeconds, prerenderTabSeconds } = value as Record<
    string,
    unknown
  >;
  if (
    typeof runId !== 'string' ||
    !isUsage(workerProcessSeconds) ||
    !isUsage(prerenderTabSeconds)
  ) {
    return null;
  }
  return { runId, workerProcessSeconds, prerenderTabSeconds };
}

function isUsage(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

// Whether two publishes, given by their job args, may be done by one job: only
// when neither carries a run's indexing. A job that indexed one run's commit
// together with any other write would charge the run for the other write's
// indexing, or leave part of the run's uncharged, so a run's job neither
// joins another job nor is joined.
export function sameRunIndexing(aArgs: unknown, bArgs: unknown): boolean {
  return runIndexingOf(aArgs) === null && runIndexingOf(bArgs) === null;
}

// The run's indexing a job's args carry, or null.
function runIndexingOf(args: unknown): RunIndexing | null {
  return args && typeof args === 'object' && !Array.isArray(args)
    ? parseRunIndexing((args as Record<string, unknown>).runIndexing)
    : null;
}

// `runIndexing` with one more job's measured usage added.
export function addRunIndexingUsage(
  runIndexing: RunIndexing,
  usage: { workerProcessSeconds: number; prerenderTabSeconds: number },
): RunIndexing {
  return {
    runId: runIndexing.runId,
    workerProcessSeconds:
      runIndexing.workerProcessSeconds + usage.workerProcessSeconds,
    prerenderTabSeconds:
      runIndexing.prerenderTabSeconds + usage.prerenderTabSeconds,
  };
}

// The tab time of one prerender call that started at `startedAt` (epoch ms)
// and answered `meta`. It is the server's own measure of the render
// (`renderElapsedMs`), which leaves out the wait for a tab, when the tab was
// not yet the caller's. A response without it falls back to the server's
// total (`totalElapsedMs`, which includes that wait), and a response without
// either, from an in-process prerenderer, to the time the call took. Each
// fallback is longer than the render, so a missing measure never charges less
// than the render took.
export function renderTabMs(
  meta: PrerenderResponseMeta | undefined,
  startedAt: number,
): number {
  let diagnostics = meta?.diagnostics;
  return (
    diagnostics?.renderElapsedMs ??
    diagnostics?.totalElapsedMs ??
    Date.now() - startedAt
  );
}

// A prerenderer that adds up the tab time of every render made through it,
// each measured by `renderTabMs`.
//
// It sees only the renders made through it. The module renders that fill the
// shared definition cache go through the worker's definition lookup, or the
// prerender server's own, on prerenderers a job doesn't own, so a job's
// measurement leaves their tab time out; the job's wall clock still counts the
// time it waited on them.
//
// `excluding` runs work whose renders are not counted: a commit-validation
// round re-visiting what another writer's commit left stale is caused by that
// writer, not by the run (see `RunIndexing`). A render counts or not by
// whether it started inside such work.
export function meteredPrerenderer(prerenderer: Prerenderer): {
  prerenderer: Prerenderer;
  tabSeconds(): number;
  excluding<T>(work: () => Promise<T>): Promise<T>;
} {
  let tabMs = 0;
  let excludingDepth = 0;
  async function meter<T extends { meta?: PrerenderResponseMeta }>(
    call: () => Promise<T>,
  ): Promise<T> {
    if (excludingDepth > 0) {
      return await call();
    }
    let start = Date.now();
    let response: T;
    try {
      response = await call();
    } catch (e) {
      tabMs += Date.now() - start;
      throw e;
    }
    tabMs += renderTabMs(response?.meta, start);
    return response;
  }
  let metered: Prerenderer = {
    prerenderModule: (args) => meter(() => prerenderer.prerenderModule(args)),
    prerenderVisit: (args) => meter(() => prerenderer.prerenderVisit(args)),
    runCommand: (args) => prerenderer.runCommand(args),
    ...(prerenderer.releaseBatch
      ? { releaseBatch: (args) => prerenderer.releaseBatch!(args) }
      : {}),
    ...(prerenderer.prerenderCapture
      ? { prerenderCapture: (args) => prerenderer.prerenderCapture!(args) }
      : {}),
    ...(prerenderer.prerenderDefinitionIcon
      ? {
          prerenderDefinitionIcon: (args) =>
            meter(() => prerenderer.prerenderDefinitionIcon!(args)),
        }
      : {}),
  };
  return {
    prerenderer: metered,
    tabSeconds: () => tabMs / 1000,
    async excluding(work) {
      excludingDepth++;
      try {
        return await work();
      } finally {
        excludingDepth--;
      }
    },
  };
}

// How many times a step that hands on or charges a run's indexing is tried
// before it is given up, and how long it waits before each retry. The work
// being charged for has already happened and can't be redone for the charge,
// so a transient database error is retried here rather than by failing the
// job, which would index the commit again.
export const RUN_INDEXING_ATTEMPT_DELAYS_MS = [0, 1000, 4000];

// Runs `step` until it resolves, trying it once per entry of `delaysMs` after
// waiting that long, and rejects with the last error when every try failed.
export async function withRunIndexingRetries<T>(
  step: () => Promise<T>,
  delaysMs: readonly number[] = RUN_INDEXING_ATTEMPT_DELAYS_MS,
): Promise<T> {
  let lastError: unknown;
  for (let delay of delaysMs) {
    if (delay > 0) {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    try {
      return await step();
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError;
}

// Charges a run's indexing to the run's identity, as a `run_indexing` charge
// referencing the run, priced from the usage its jobs measured. Called by the
// last job the run's commit causes, once it is done. The job records the
// usage it charged on its result too (`chargedRunIndexing`), so a charge that
// could not be written can be priced again from the job.
//
// It never throws. A transient failure is retried a few times (see
// `withRunIndexingRetries`), and a charge that still can't be written is
// logged, since failing the job would index the commit again. The charge is
// written once per run (see `spendCredits`), so a retry, or a job that runs
// again after its charge was written, charges nothing more.
export async function chargeRunIndexing({
  dbAdapter,
  meteredCharges,
  runIndexing,
  indexJob,
  log,
  attemptDelaysMs,
}: {
  dbAdapter: DBAdapter;
  meteredCharges: MeteredCharges | undefined;
  runIndexing: RunIndexing;
  // The index or render job that finished the run's indexing, for the run's
  // telemetry.
  indexJob?: number;
  log: {
    info(message: string): void;
    warn(message: string): void;
    error(message: string, ...args: unknown[]): void;
  };
  attemptDelaysMs?: readonly number[];
}): Promise<void> {
  let { runId, workerProcessSeconds, prerenderTabSeconds } = runIndexing;
  let measured = `${workerProcessSeconds.toFixed(3)} worker-process seconds and ${prerenderTabSeconds.toFixed(3)} prerender-tab seconds`;
  let telemetry = await runTelemetryIds(dbAdapter, runId);
  let readForTelemetry = telemetry?.run;
  if (telemetry) {
    emitAutomationRunEvent({
      kind: 'index-pass',
      ...telemetry.ids,
      realm: telemetry.realm,
      ...(indexJob !== undefined ? { indexJob } : {}),
      completedAt: new Date().toISOString(),
      workerProcessSeconds,
      prerenderTabSeconds,
    });
  }
  if (!meteredCharges) {
    log.warn(
      `not charging the indexing of run ${runId} (${measured}): this worker writes no metered charges`,
    );
    return;
  }
  try {
    await withRunIndexingRetries(async () => {
      // Deleting a realm deletes its runs, so a run can be gone by the time
      // its commit's indexing finishes. Its payer is not recorded anywhere
      // else. The first try uses the run the telemetry read.
      let run = readForTelemetry ?? (await getAutomationRun(dbAdapter, runId));
      readForTelemetry = undefined;
      if (!run) {
        log.warn(
          `not charging the indexing of run ${runId} (${measured}): the run no longer exists`,
        );
        return;
      }
      let usage = {
        worker_process_seconds: workerProcessSeconds,
        prerender_tab_seconds: prerenderTabSeconds,
      };
      let result = await meteredCharges.charge({
        payer: run.actsAs,
        charge: { kind: 'run_indexing', realm: run.realm, runId },
        usage,
      });
      let credits = meteredCharges.exactCredits(usage);
      emitAutomationRunEvent({
        kind: 'charged',
        automation: run.automationId,
        run: runId,
        ...(telemetry?.ids.job !== undefined ? { job: telemetry.ids.job } : {}),
        ...(run.attempt != null ? { attempt: run.attempt } : {}),
        realm: run.realm,
        chargeKind: 'run_indexing',
        result,
        at: new Date().toISOString(),
        ...(credits !== undefined ? { credits: Math.ceil(credits) } : {}),
        workerProcessSeconds,
        prerenderTabSeconds,
      });
      let tag = telemetry ? automationRunLogTag(telemetry.ids) : `run ${runId}`;
      let message = `in ${run.realm} for ${run.actsAs} (${measured}): ${result}`;
      if (result === 'no-prices' || result === 'no-payer') {
        log.error(`${tag} indexing could not be charged ${message}`);
      } else {
        log.info(`${tag} indexing charged ${message}`);
      }
    }, attemptDelaysMs);
  } catch (e) {
    log.error(`failed to charge the indexing of run ${runId} (${measured})`, e);
  }
}

// A run's ids and realm for its telemetry, or undefined when the run is gone
// or can't be read: telemetry never fails the charge it describes.
async function runTelemetryIds(
  dbAdapter: DBAdapter,
  runId: string,
): Promise<
  { ids: AutomationRunIds; realm: string; run: AutomationRun } | undefined
> {
  try {
    let run = await getAutomationRun(dbAdapter, runId);
    if (!run) {
      return undefined;
    }
    let job = await jobOfAttempt(dbAdapter, run.attempt);
    return {
      ids: {
        automation: run.automationId,
        run: runId,
        ...(job !== undefined ? { job } : {}),
        ...(run.attempt != null ? { attempt: run.attempt } : {}),
      },
      realm: run.realm,
      run,
    };
  } catch {
    return undefined;
  }
}
