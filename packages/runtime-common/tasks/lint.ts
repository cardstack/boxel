import { readFileSync } from 'node:fs';
import { freemem, loadavg, totalmem } from 'node:os';
import { resolve, sep } from 'node:path';
import { Worker } from 'node:worker_threads';

import type { ImportedTargets } from '../definition-resolver/imported-targets.ts';
import type { IndexingStage } from '../etc/indexing-stage.cjs';
import type { LintCheck } from '../lint-headers.ts';
import type { Task } from './index.ts';
import type { LintPass } from './lint-engines.ts';
import type { ImportLookup } from './lint-imports.ts';
import type {
  EngineStageTiming,
  LintThreadRequest,
  LintThreadResponse,
} from './lint-thread.ts';

import {
  heartbeatJob,
  jobIdentity,
  LINT_FAILED_RULE_ID,
  LINT_NOT_RUN_RULE_IDS,
  MAX_LINT_SOURCE_BYTES,
} from '../index.ts';

import { indexingStage } from '../etc/indexing-stage.cjs';
import { logger } from '../log.ts';

import { LINT_ANCHOR } from './lint-engines.ts';

export { isLintableFilename } from './lint-engines.ts';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type LintMessageSource = 'eslint' | 'template-lint';

export interface LintMessage {
  ruleId: string | null;
  severity: 1 | 2; // ESLint convention: 1=warning, 2=error
  message: string;
  line: number;
  column: number;
  endLine?: number;
  endColumn?: number;
  /** Which engine produced this finding. Optional for backwards compat. */
  source?: LintMessageSource;
  // The next three come only from a check (`LintArgs.check`), and are absent
  // when the source couldn't be checked, such as when it doesn't parse or
  // doesn't import `field`.
  /** The reason code, which `message` also ends with. */
  code?: string;
  /** The reason code's entry in the authoring reference. */
  url?: string;
  /** Whether a lint without `check` would repair this in the source it
   * returns. */
  fixable?: boolean;
}

export interface LintArgs {
  source: string;
  filename?: string;
  // Lets the lint read the modules that declare the classes and BXL helpers the
  // source's definitions import: the realm that `filename` is a path in, and
  // the user whose read access they are read with, '' for someone who isn't
  // signed in. Without it those imports aren't checked.
  imports?: { realmURL: string; readAs: string };
  // 'definitions' reports only what `@cardstack/boxel/definition-syntax` finds
  // in the source as written, or why its definitions can't be read. Nothing is
  // fixed or formatted, so each line and column is the source's own.
  check?: LintCheck;
  // The source is final: no later edit will come to use an import it doesn't
  // use yet, as with a submission. Lint then removes every unused import,
  // including the ones it keeps for an edit to come.
  final?: boolean;
}

export interface LintResult {
  output: string;
  fixed: boolean;
  messages: LintMessage[];
  /** True iff `messages` contains no error-severity entries. Optional for
   * backwards compat — callers can also compute from `messages`. */
  passed?: boolean;
  /** The indexing rollout stage a check was made at, which decides whether its
   * rule is off, warns or errors (ADR 066 §1.10). Every check names it, and a
   * lint without `check` never does. */
  stage?: IndexingStage;
  /** Why what the source imports from realms wasn't looked up, when the lookup
   * was given up on, so what only those modules show isn't reported. Another
   * lint may succeed. An import that can't be followed isn't a reason. */
  importsNotChecked?: string;
}

// No coalesce handler: each lint enqueue carries its own `source` (the file
// the user is editing) and the caller awaits a result derived from THAT
// source. Two concurrent lint requests across instances are for distinct
// sources; coalescing would return one caller's lint output to a different
// caller. The work is also short and bucketed across 10 random concurrency
// groups, so duplicate-instance contention is negligible.

// ---------------------------------------------------------------------------
// Lint thread
// ---------------------------------------------------------------------------

// The engines run in a worker thread with its own heap limit, so a file that
// is expensive to lint can only fail its own lint job. Without the limit the
// engines grow inside the worker process, whose heap limit is sized for the
// whole container; several workers share that container, so one expensive
// lint exhausts the container's memory and the kernel kills whichever worker
// it picks, along with the job that worker was running.
//
// The loaded engines hold about 200 MB of heap. Every module in this repo up
// to the size limit lints within this, and a denser one that doesn't gets the
// out-of-memory warning instead of a lint. The worker-manager budgets this
// limit into each worker's share of the task's memory.
export const LINT_THREAD_HEAP_LIMIT_MB = 256;

// How long an idle thread is kept. Loading the engines takes over a second, so
// a burst of lints (an assistant writing several files) shares one thread;
// once the burst is over the thread exits, and its few hundred MB go back to
// the worker rather than sitting in every worker that has ever linted.
export const LINT_THREAD_IDLE_MS = 60_000;

// A thread loads every engine when it starts, before it lints anything. That
// usually takes a few seconds, but on a busy host it has taken well over a
// minute, longer than a lint job's no-progress deadline. So a starting thread
// counts as progress for every lint waiting on it, this often, for as long as
// `LINT_THREAD_START_TIMEOUT_MS` allows. A thread that has not loaded by then
// is stopped, and the lints waiting on it fail with an error.
export const LINT_THREAD_START_HEARTBEAT_MS = 5_000;
export const LINT_THREAD_START_TIMEOUT_MS = 300_000;

// A thread start that takes at least this long is logged as a warning, with
// the time each step took.
export const SLOW_LINT_THREAD_START_MS = 10_000;

// What a lint reports as it goes: its thread is still starting, or one of its
// passes completed.
export type LintProgress = 'starting' | LintPass;

export class LintThreadStartTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(
      `the lint thread did not finish loading its engines within ${
        timeoutMs / 1000
      } s`,
    );
  }
}

export class LintThreadOutOfMemoryError extends Error {
  readonly heapLimitMb: number;
  constructor(heapLimitMb: number) {
    super(`the lint thread ran out of its ${heapLimitMb} MB heap limit`);
    this.heapLimitMb = heapLimitMb;
  }
}

// One thread per worker process, started on the first lint and stopped once
// it has been idle for `idleMs`. When the thread dies — out of memory or
// otherwise — the requests it held are rejected and the next lint starts a
// fresh thread.
export class LintThread {
  #worker: Worker | undefined;
  #pending = new Map<
    number,
    {
      resolve: (result: LintResult) => void;
      reject: (e: Error) => void;
      onProgress?: (progress: LintProgress) => void;
    }
  >();
  #nextId = 0;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  #startHeartbeat: ReturnType<typeof setInterval> | undefined;
  #startTimeout: ReturnType<typeof setTimeout> | undefined;
  #startup: LintThreadStartup | undefined;
  readonly heapLimitMb: number;
  readonly idleMs: number;
  readonly startHeartbeatMs: number;
  readonly startTimeoutMs: number;

  constructor(
    heapLimitMb = LINT_THREAD_HEAP_LIMIT_MB,
    idleMs = LINT_THREAD_IDLE_MS,
    {
      startHeartbeatMs = LINT_THREAD_START_HEARTBEAT_MS,
      startTimeoutMs = LINT_THREAD_START_TIMEOUT_MS,
    }: { startHeartbeatMs?: number; startTimeoutMs?: number } = {},
  ) {
    this.heapLimitMb = heapLimitMb;
    this.idleMs = idleMs;
    this.startHeartbeatMs = startHeartbeatMs;
    this.startTimeoutMs = startTimeoutMs;
  }

  // How the running thread's start went: when it started, each engine-loading
  // step, and when it was ready.
  get startup(): LintThreadStartup | undefined {
    return this.#startup;
  }

  // Whether a thread is running, for tests.
  get isRunning(): boolean {
    return this.#worker !== undefined;
  }

  // `onProgress` hears 'starting' periodically while the thread loads its
  // engines, then each of this lint's passes as it completes.
  lint(
    source: string,
    filename: string,
    onProgress?: (progress: LintProgress) => void,
    importedTargets?: ImportedTargets,
    check?: LintCheck,
    final?: boolean,
  ): Promise<LintResult> {
    clearTimeout(this.#idleTimer);
    let worker = this.#worker ?? this.#start();
    let id = this.#nextId++;
    return new Promise<LintResult>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject, onProgress });
      // An idle thread must not hold the process open; a busy one must, or
      // a caller awaiting its result could see the process exit under it.
      worker.ref();
      worker.postMessage({
        id,
        source,
        filename,
        importedTargets,
        check,
        final,
      } satisfies LintThreadRequest);
    });
  }

  async terminate(): Promise<void> {
    clearTimeout(this.#idleTimer);
    this.#stopStartTimers();
    let worker = this.#worker;
    this.#worker = undefined;
    await worker?.terminate();
  }

  #start(): Worker {
    let worker = new Worker(new URL('./lint-thread.ts', import.meta.url), {
      resourceLimits: { maxOldGenerationSizeMb: this.heapLimitMb },
    });
    worker.unref();
    let startup: LintThreadStartup = {
      startedAt: Date.now(),
      stages: [],
      ioAtStart: snapshotProcessIo(),
    };
    this.#startup = startup;
    // Every lint sent to a starting thread waits for all of its engines, so
    // the start is progress for each of them.
    this.#startHeartbeat = setInterval(() => {
      for (let pending of this.#pending.values()) {
        pending.onProgress?.('starting');
      }
    }, this.startHeartbeatMs);
    this.#startHeartbeat.unref();
    this.#startTimeout = setTimeout(() => {
      this.#fail(worker, new LintThreadStartTimeoutError(this.startTimeoutMs));
      void worker.terminate();
    }, this.startTimeoutMs);
    this.#startTimeout.unref();
    worker.on('message', (response: LintThreadResponse) => {
      if ('engineStage' in response) {
        startup.stages.push(response.engineStage);
        return;
      }
      if ('ready' in response) {
        startup.readyAt = Date.now();
        startup.ioAtReady = snapshotProcessIo();
        this.#stopStartTimers();
        return;
      }
      if ('pass' in response) {
        this.#pending.get(response.id)?.onProgress?.(response.pass);
        return;
      }
      let pending = this.#pending.get(response.id);
      this.#pending.delete(response.id);
      if (this.#pending.size === 0) {
        worker.unref();
        this.#idleTimer = setTimeout(() => {
          if (this.#worker === worker && this.#pending.size === 0) {
            void this.terminate();
          }
        }, this.idleMs);
        this.#idleTimer.unref();
      }
      if ('error' in response) {
        pending?.reject(new Error(response.error));
      } else {
        pending?.resolve(response.result);
      }
    });
    worker.on('error', (e: Error & { code?: string }) => {
      this.#fail(
        worker,
        e.code === 'ERR_WORKER_OUT_OF_MEMORY'
          ? new LintThreadOutOfMemoryError(this.heapLimitMb)
          : e,
      );
    });
    worker.on('exit', (code) => {
      this.#fail(worker, new Error(`the lint thread exited with code ${code}`));
    });
    this.#worker = worker;
    return worker;
  }

  #stopStartTimers() {
    clearInterval(this.#startHeartbeat);
    clearTimeout(this.#startTimeout);
  }

  #fail(worker: Worker, e: Error) {
    if (this.#worker === worker) {
      this.#worker = undefined;
      this.#stopStartTimers();
    }
    let pending = [...this.#pending.values()];
    this.#pending.clear();
    for (let { reject } of pending) {
      reject(e);
    }
  }
}

export interface LintThreadStartup {
  startedAt: number;
  stages: EngineStageTiming[];
  readyAt?: number;
  ioAtStart?: ProcessIoSnapshot;
  ioAtReady?: ProcessIoSnapshot;
}

// What the process and its host had waited on by some moment. A start whose
// steps take far more wall time than CPU time was waiting on something; the
// difference between the snapshots at the start and at ready says what:
// - `fsRead`: blocks this process read from disk, not from the page cache.
//   Thousands over a start mean the engines' packages were read cold.
// - `majorPageFault`: page faults this process had to wait on I/O for, which
//   includes pages reclaimed under memory pressure.
// - `pressure`: Linux pressure-stall totals (microseconds), keyed like
//   "io some" or "memory full", from /proc/pressure. They cover the whole
//   host, so they show contention from other processes too. Absent on hosts
//   without pressure-stall information.
export interface ProcessIoSnapshot {
  fsRead: number;
  majorPageFault: number;
  pressure: Record<string, number>;
  loadAverage: number;
  freeMemoryMb: number;
}

function snapshotProcessIo(): ProcessIoSnapshot {
  let { fsRead, majorPageFault } = process.resourceUsage();
  let pressure: Record<string, number> = {};
  for (let resource of ['io', 'memory', 'cpu']) {
    let text: string;
    try {
      text = readFileSync(`/proc/pressure/${resource}`, 'utf8');
    } catch {
      continue;
    }
    for (let line of text.split('\n')) {
      let match = /^(some|full) .*\btotal=(\d+)/.exec(line);
      if (match) {
        pressure[`${resource} ${match[1]}`] = Number(match[2]);
      }
    }
  }
  return {
    fsRead,
    majorPageFault,
    pressure,
    loadAverage: loadavg()[0],
    freeMemoryMb: Math.round(freemem() / 1024 / 1024),
  };
}

// "while it started: this process read 15320 blocks from disk and waited on
// 12 major page faults; host stalls io some 48210ms, …; load 6.1, free memory
// 2104 of 15990 MB".
function describeStartupIo({
  ioAtStart,
  ioAtReady,
}: LintThreadStartup): string | undefined {
  if (!ioAtStart || !ioAtReady) {
    return undefined;
  }
  let stalls = Object.keys(ioAtReady.pressure)
    .filter((key) => key in ioAtStart.pressure)
    .map(
      (key) =>
        `${key} ${Math.round(
          (ioAtReady.pressure[key] - ioAtStart.pressure[key]) / 1000,
        )}ms`,
    );
  return [
    `this process read ${
      ioAtReady.fsRead - ioAtStart.fsRead
    } blocks from disk and waited on ${
      ioAtReady.majorPageFault - ioAtStart.majorPageFault
    } major page faults`,
    stalls.length > 0
      ? `host stalls ${stalls.join(', ')}`
      : 'no host pressure-stall information',
    `load ${ioAtReady.loadAverage.toFixed(1)}, free memory ${
      ioAtReady.freeMemoryMb
    } of ${Math.round(totalmem() / 1024 / 1024)} MB`,
  ].join('; ');
}

let sharedLintThread: LintThread | undefined;

// Stops the thread `lintSource` shares. A thread keeps the environment it
// started with, so a test that sets the indexing stage calls this around it.
export async function stopSharedLintThread(): Promise<void> {
  await sharedLintThread?.terminate();
}

const lintThreadLog = logger('lint-thread');

// "eslint-module 1200ms (cpu 180ms), …": the wall and thread CPU time each
// step took, measured from the previous step. The first step is measured from
// the thread's start, and its CPU time includes starting the thread.
function describeStartup({ startedAt, stages }: LintThreadStartup): string {
  let previous = { at: startedAt, cpuMs: 0 };
  return stages
    .map((s) => {
      let described = `${s.stage} ${s.at - previous.at}ms (cpu ${
        s.cpuMs - previous.cpuMs
      }ms)`;
      previous = s;
      return described;
    })
    .join(', ');
}

// ---------------------------------------------------------------------------
// Task
// ---------------------------------------------------------------------------

// How long a lint waits for the modules its definitions import from. A save
// waits on its lint, so a realm that is slow to answer costs only that check.
const IMPORT_LOOKUP_TIMEOUT_MS = 5_000;

interface LookedUpImports {
  targets?: ImportedTargets;
  // As in `LintResult.importsNotChecked`.
  notChecked?: string;
}

export const lintSource: Task<LintArgs, LintResult> = (taskArgs) => {
  let { reportStatus, log } = taskArgs;
  let lookup: Promise<ImportLookup> | undefined;

  // What the source's definitions import, or why it couldn't be looked up.
  // Neither in the shadow stage, when nothing would report it.
  async function importedTargetsFor(args: LintArgs): Promise<LookedUpImports> {
    if (!args.imports || indexingStage() === 'shadow') {
      return {};
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timeout = new AbortController();
    let timedOut = false;
    try {
      // Loaded here because it reaches all of runtime-common, which imports
      // this module.
      lookup ??= import('./lint-imports.ts').then(
        (module) => new module.ImportLookup(taskArgs),
      );
      let targets = await Promise.race([
        lookup.then((imports) => imports.of(args, timeout.signal)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            let error = new Error('it took too long');
            timeout.abort(error);
            reject(error);
          }, IMPORT_LOOKUP_TIMEOUT_MS);
        }),
      ]);
      return { targets };
    } catch (error) {
      // One read that failed ends the lookup, the others under way included.
      timeout.abort(error);
      log.warn(
        `could not look up what ${args.filename} imports, so its lint doesn't check the classes and BXL helpers of other modules`,
        error,
      );
      return {
        notChecked: timedOut
          ? `looking up the modules it imports took longer than ${IMPORT_LOOKUP_TIMEOUT_MS / 1000} seconds`
          : "the modules it imports couldn't be read",
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return async function (args) {
    const { jobInfo } = args as LintArgs & { jobInfo?: unknown };
    const filename = args.filename || 'input.gts';
    log.debug(
      `${jobIdentity(jobInfo as any)} starting lint-source for ${filename}`,
    );
    reportStatus(jobInfo as any, 'start');

    let thread = (sharedLintThread ??= new LintThread());
    // A lint that starts the thread waits for it to load the engines, which
    // is most of its time. Logging those lints, and only those, shows how
    // often a save waits on an engine load and how long it takes on this host.
    // A source rejected before it reaches the thread starts nothing, and a
    // thread that never got ready is not timed.
    let previousStartup = thread.startup;
    // The thread's start and each completed pass are progress, so the queue's
    // no-progress deadline doesn't count the engine load against the lint.
    const result = await lintArgs(
      args,
      thread,
      () => heartbeatJob(args.jobInfo?.reservationId),
      () => importedTargetsFor(args),
    );
    let startup = thread.startup;
    if (startup !== previousStartup && startup?.readyAt !== undefined) {
      let tookMs = startup.readyAt - startup.startedAt;
      let io = describeStartupIo(startup);
      let message = `${jobIdentity(jobInfo as any)} lint-source started the lint thread, which loaded its engines in ${tookMs} ms before linting ${filename}: ${describeStartup(startup)}${
        io ? `. While it started: ${io}` : ''
      }`;
      if (tookMs >= SLOW_LINT_THREAD_START_MS) {
        lintThreadLog.warn(message);
      } else {
        log.info(message);
      }
    }

    log.debug(
      `${jobIdentity(jobInfo as any)} completed lint-source: ${result.messages.length} message(s), fixed=${result.fixed}`,
    );
    reportStatus(jobInfo as any, 'finish');
    return result;
  };
};

export async function lintArgs(
  args: LintArgs,
  thread: LintThread,
  onProgress?: (progress: LintProgress) => void,
  // Called only for a source that is going to be linted.
  lookUpImports?: () => Promise<LookedUpImports>,
): Promise<LintResult> {
  const result = await lintInThread(args, thread, onProgress, lookUpImports);
  return args.check ? { ...result, stage: indexingStage() } : result;
}

async function lintInThread(
  args: LintArgs,
  thread: LintThread,
  onProgress?: (progress: LintProgress) => void,
  lookUpImports?: () => Promise<LookedUpImports>,
): Promise<LintResult> {
  const validated = validateArgs(args);
  if (!validated.ok) {
    return {
      passed: false,
      output: typeof args?.source === 'string' ? args.source : '',
      fixed: false,
      messages: [problem(2, validated.problem)],
    };
  }
  // Too expensive to lint is not a defect in the source, so the source passes
  // through unchanged with a warning rather than failing: callers that refuse
  // to save a file with lint errors still save it.
  const bytes = Buffer.byteLength(args.source, 'utf8');
  if (bytes > MAX_LINT_SOURCE_BYTES) {
    return notLinted(
      args.source,
      LINT_NOT_RUN_RULE_IDS.tooLarge,
      `lint-source: skipped linting this file because it is ${bytes} bytes, over the ${MAX_LINT_SOURCE_BYTES}-byte limit. Split it into smaller modules to lint it.`,
    );
  }
  try {
    if (args.check && indexingStage() === 'shadow') {
      // The one rule a check runs is off.
      return { passed: true, output: args.source, fixed: false, messages: [] };
    }
    let { targets, notChecked } = (await lookUpImports?.()) ?? {};
    let result = await thread.lint(
      args.source,
      validated.filename,
      onProgress,
      targets,
      args.check,
      args.final,
    );
    return notChecked ? { ...result, importsNotChecked: notChecked } : result;
  } catch (e) {
    if (e instanceof LintThreadOutOfMemoryError) {
      return notLinted(
        args.source,
        LINT_NOT_RUN_RULE_IDS.outOfMemory,
        `lint-source: stopped linting this file because it needed more than the ${e.heapLimitMb} MB lint memory limit. Split it into smaller modules to lint it.`,
      );
    }
    return {
      passed: false,
      output: args.source,
      fixed: false,
      messages: [
        {
          ...problem(
            2,
            `lint-source: lint failed: ${e instanceof Error ? e.message : String(e)}`,
          ),
          ruleId: LINT_FAILED_RULE_ID,
        },
      ],
    };
  }
}

function notLinted(
  source: string,
  ruleId: string,
  message: string,
): LintResult {
  return {
    passed: true,
    output: source,
    fixed: false,
    messages: [{ ...problem(1, message), ruleId }],
  };
}

function problem(severity: 1 | 2, message: string): LintMessage {
  return { ruleId: null, severity, message, line: 1, column: 1 };
}

function validateArgs(
  args: LintArgs,
): { ok: true; filename: string } | { ok: false; problem: string } {
  if (typeof (globalThis as any).document !== 'undefined') {
    return {
      ok: false,
      problem: 'Linting is not supported in the browser environment.',
    };
  }
  if (typeof args?.source !== 'string') {
    return { ok: false, problem: 'lint-source: `source` must be a string' };
  }
  // X-Filename is user input; absolute paths and `..` traversal land here.
  const normalized = (args.filename || 'input.gts').replace(/\\/g, '/');
  const resolved = resolve(LINT_ANCHOR, normalized);
  if (!resolved.startsWith(LINT_ANCHOR + sep)) {
    return {
      ok: false,
      problem: `lint-source: invalid filename ${JSON.stringify(args.filename)}`,
    };
  }
  return { ok: true, filename: normalized };
}
