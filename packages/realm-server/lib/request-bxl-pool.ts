// The realm server's `RequestBxlRunner`: evaluates the BXL a request runs (a
// policy's predicates and grant expressions, an operation's transform stages
// and programs) in a pool of child processes, off the thread that serves
// requests, with a time and a memory budget for each program (ADR 064 §1.4).
//
// BXL's own runtime limits meter the evaluator's loops. They don't stop a
// single regular expression match or an allocation, and nothing on one thread
// can stop synchronous code running on it. So each pool process
// (`request-bxl-host.ts`) runs one program at a time on a worker thread
// (`request-bxl-thread.ts`), and stops it from outside:
//
// - **Time.** A program may run for `timeBudgetMs` on its thread. The thread
//   keeps the job's clock in memory it shares with its process
//   (`RequestBxlClock`), so the time it waits on the realm server to resolve
//   a link is not charged, and the process's own main thread, which runs no
//   program, enforces the budget. A stall of the realm server's event loop
//   never counts against a program. When the budget runs out the process
//   terminates the thread and starts another.
// - **Memory.** The thread has a heap limit of `heapLimitMb`. A program that
//   exceeds it either ends the thread, which the process replaces, or makes
//   V8 abort the whole process, which is why it is a process: the abort ends
//   only it, and the pool starts another.
//
// Either way the program fails with the error BXL throws for a program that
// fails on its input, so a predicate or grant expression that runs out
// refuses, and an operation answers 400, as it would for a program that
// exceeds BXL's own limits.
//
// A process runs one program at a time, so stopping it fails only that
// program. No realm, the one each program is evaluated for, holds more than
// all but one of the processes at once, and realms take turns for a free
// one, so other realms' programs wait at most about one budget behind any
// number of runaway ones.
//
// A process that can't start, because it ends before BXL has loaded, fails
// the programs waiting for it with a `RequestBxlFault`, and the pool waits
// `START_RETRY_MS` before it starts another. A process that stops answering
// for `UNRESPONSIVE_MS` past the time budget is killed, and its program fails
// the same way.
//
// A process starts with an empty environment, so it holds none of the realm
// server's secrets.
//
// Each program stopped over budget logs a warning to `boxel:request-bxl`,
// with the realm, the kind of program and the budget it ran out of. The line
// carries no program source and no values, which can quote a stored card.

import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { BxlTransformError } from '@cardstack/bxl/transform';
import {
  BxlMutationError,
  type BxlMutationErrorDetails,
  type BxlMutationErrorPhase,
} from '@cardstack/bxl/mutation';
import { logger, type CardResource } from '@cardstack/runtime-common';
import {
  RequestBxlFault,
  type RequestBxlRunner,
  type RequestMutationOptions,
  type RequestTransformProgram,
} from '@cardstack/runtime-common/card-operations/request-bxl';
import type { TransformProgramContext } from '@cardstack/runtime-common/card-operations/transforms';

import type {
  RequestBxlHostOptions,
  RequestBxlHostRequest,
  RequestBxlHostResponse,
} from './request-bxl-host.ts';
import type {
  RequestBxlMutationTrail,
  RequestBxlResolveAnswer,
  RequestBxlThreadError,
  RequestBxlThreadRequest,
} from './request-bxl-thread.ts';

export const REQUEST_BXL_CHANNEL = 'boxel:request-bxl';

export const REQUEST_BXL_DEFAULT_PROCESSES = 2;

// A predicate or grant expression runs in well under a millisecond, and a
// transform stage over a large document in a few, so a second is only ever
// spent by a program that won't finish.
export const REQUEST_BXL_TIME_BUDGET_MS = 1_000;

// A thread holds about 17 MB once BXL has loaded, which leaves about 110 MB
// for one program and the documents it is handed.
export const REQUEST_BXL_HEAP_LIMIT_MB = 128;

// How long the pool waits after a process fails to start before it starts
// another, so a process that can't start isn't restarted in a loop.
const START_RETRY_MS = 1_000;

// How long past the time budget a process may go without a word about its
// program before the pool kills it. A process enforces the budget itself, so
// only a process that has stopped working gets here.
const UNRESPONSIVE_MS = 10_000;

export type RequestBxlOverBudgetReason =
  | 'bxl-time-budget'
  | 'bxl-memory-budget';

export interface RequestBxlPoolOptions {
  processes?: number;
  timeBudgetMs?: number;
  heapLimitMb?: number;
}

export interface RequestBxlPoolStats {
  processes: number;
  busyProcesses: number;
  queued: number;
  // Programs finished since the pool started: answered, failed or stopped.
  jobs: number;
  // Threads and processes replaced after a program was stopped or one died.
  restarts: number;
  overBudget: Record<RequestBxlOverBudgetReason, number>;
}

type JobRequest = RequestBxlThreadRequest extends infer R
  ? R extends RequestBxlThreadRequest
    ? Omit<R, 'jobId'>
    : never
  : never;

interface Job {
  id: number;
  realm: string;
  request: JobRequest;
  resolveReference?: (reference: string) => string;
  resolve: (value: unknown, trail?: RequestBxlMutationTrail) => void;
  reject: (error: Error, trail?: RequestBxlMutationTrail) => void;
  host?: Host;
  timer?: ReturnType<typeof setTimeout>;
}

interface Host {
  child: ChildProcess;
  // Whether it can take a program now.
  ready: boolean;
  // Whether it has ever been ready, which tells a failed start from a death.
  started: boolean;
  job?: Job;
}

const log = logger(REQUEST_BXL_CHANNEL);

const HOST_ENTRY = fileURLToPath(
  new URL('./request-bxl-host.ts', import.meta.url),
);

export class RequestBxlPool implements RequestBxlRunner {
  readonly size: number;
  readonly timeBudgetMs: number;
  readonly heapLimitMb: number;
  // How many processes one realm may hold at once.
  readonly perRealm: number;
  #hosts = new Set<Host>();
  #queue: Job[] = [];
  #nextJobId = 0;
  #closed = false;
  // When each realm last had a job taken by a process, as a count of jobs
  // taken. A realm's entry goes once it has nothing queued or running.
  #lastTurn = new Map<string, number>();
  #turns = 0;
  // Until when no process is started, after one failed to start, and why it
  // failed.
  #startBlockedUntil = 0;
  #startFailure: Error | undefined;
  #jobs = 0;
  #restarts = 0;
  #overBudgetCounts: Record<RequestBxlOverBudgetReason, number> = {
    'bxl-time-budget': 0,
    'bxl-memory-budget': 0,
  };

  constructor({
    processes = REQUEST_BXL_DEFAULT_PROCESSES,
    timeBudgetMs = REQUEST_BXL_TIME_BUDGET_MS,
    heapLimitMb = REQUEST_BXL_HEAP_LIMIT_MB,
  }: RequestBxlPoolOptions = {}) {
    if (!(processes >= 1)) {
      throw new Error(`a request BXL pool needs at least one process`);
    }
    this.size = processes;
    this.timeBudgetMs = timeBudgetMs;
    this.heapLimitMb = heapLimitMb;
    this.perRealm = Math.max(1, processes - 1);
  }

  async prepareTransform(
    source: string,
    realm: string,
  ): Promise<RequestTransformProgram> {
    await this.#enqueue({ type: 'prepare', source }, realm);
    return {
      run: (input, context, realm) =>
        this.runTransform(source, input, context, realm),
    };
  }

  async runTransform(
    source: string,
    input: unknown,
    context: TransformProgramContext,
    realm: string,
  ): Promise<unknown> {
    return await this.#enqueue(
      { type: 'transform', source, input, context },
      realm,
    );
  }

  async mutateCardSource(
    document: { data: CardResource },
    source: string,
    options: RequestMutationOptions,
  ): Promise<{ document: { data: CardResource } }> {
    let { realm, resolveReference, onLink, onRead, ...rest } = options;
    // The trail is replayed before the program's answer or failure reaches
    // the caller, as the callbacks would have run inline.
    let replay = (trail: RequestBxlMutationTrail | undefined) => {
      for (let id of trail?.links ?? []) {
        onLink(id);
      }
      for (let event of trail?.reads ?? []) {
        onRead(event);
      }
    };
    return (await this.#enqueue(
      {
        type: 'mutate',
        // The realm's card resource is the JSON:API resource BXL's card
        // source projection reads; the two types describe it separately.
        document: document as unknown as Extract<
          JobRequest,
          { type: 'mutate' }
        >['document'],
        source,
        options: rest as Extract<JobRequest, { type: 'mutate' }>['options'],
      },
      realm,
      resolveReference,
      replay,
    )) as { document: { data: CardResource } };
  }

  stats(): RequestBxlPoolStats {
    return {
      processes: this.#hosts.size,
      busyProcesses: [...this.#hosts].filter((h) => h.job).length,
      queued: this.#queue.length,
      jobs: this.#jobs,
      restarts: this.#restarts,
      overBudget: { ...this.#overBudgetCounts },
    };
  }

  // Stops every process. Programs still queued or running fail.
  async close(): Promise<void> {
    this.#closed = true;
    let fault = new RequestBxlFault('the request BXL pool is closed');
    this.#failQueue(fault);
    let hosts = [...this.#hosts];
    for (let host of hosts) {
      this.#hosts.delete(host);
      if (host.job) {
        this.#settle(host.job, (job) => job.reject(fault));
      }
    }
    await Promise.all(hosts.map((host) => stopHost(host.child)));
  }

  #enqueue(
    request: JobRequest,
    realm: string,
    resolveReference?: (reference: string) => string,
    replay?: (trail: RequestBxlMutationTrail | undefined) => void,
  ): Promise<unknown> {
    if (this.#closed) {
      return Promise.reject(
        new RequestBxlFault('the request BXL pool is closed'),
      );
    }
    return new Promise((resolve, reject) => {
      this.#queue.push({
        id: this.#nextJobId++,
        realm,
        request,
        resolveReference,
        resolve: (value, trail) => {
          replay?.(trail);
          resolve(value);
        },
        reject: (error, trail) => {
          replay?.(trail);
          reject(error);
        },
      });
      this.#dispatch();
    });
  }

  #dispatch() {
    while (this.#queue.length > 0) {
      let index = this.#next();
      if (index === -1) {
        return;
      }
      let idle = [...this.#hosts].find((h) => h.ready && !h.job);
      if (!idle) {
        // A process still loading BXL takes the next job once it's ready, so
        // only start another when the starting ones can't cover the queue.
        let starting = [...this.#hosts].filter((h) => !h.ready).length;
        if (this.#hosts.size < this.size && starting < this.#queue.length) {
          if (Date.now() < this.#startBlockedUntil) {
            // With no process to wait for, nothing will run what's queued.
            if (this.#hosts.size === 0) {
              this.#failQueue(this.#startFailure!);
            }
            return;
          }
          this.#start();
          continue;
        }
        return;
      }
      let [job] = this.#queue.splice(index, 1);
      this.#run(idle, job);
    }
  }

  // The queued job to run next: from the realm under its cap that a thread
  // last took a job from longest ago, so realms take turns and one realm's
  // backlog never makes another wait longer than one budget for a process.
  // Within a realm, jobs run in the order they were queued.
  #next(): number {
    let best = -1;
    let bestTurn = Infinity;
    let seen = new Set<string>();
    for (let i = 0; i < this.#queue.length; i++) {
      let { realm } = this.#queue[i];
      if (seen.has(realm)) {
        continue;
      }
      seen.add(realm);
      if (this.#held(realm) >= this.perRealm) {
        continue;
      }
      let turn = this.#lastTurn.get(realm) ?? -1;
      if (turn < bestTurn) {
        best = i;
        bestTurn = turn;
      }
    }
    return best;
  }

  #held(realm: string): number {
    let held = 0;
    for (let host of this.#hosts) {
      if (host.job?.realm === realm) {
        held++;
      }
    }
    return held;
  }

  #run(host: Host, job: Job) {
    this.#lastTurn.set(job.realm, this.#turns++);
    host.job = job;
    job.host = host;
    // A busy process holds the realm server open, so a caller awaiting its
    // answer can't see the realm server exit under it; an idle one must not.
    refHost(host.child, true);
    try {
      this.#send(host, { type: 'job', job: { ...job.request, jobId: job.id } });
    } catch (e: unknown) {
      // A value that can't be sent to a process fails without costing it.
      this.#settle(job, (j) =>
        j.reject(
          new RequestBxlFault(`the program's input could not be sent`, {
            cause: e,
          }),
        ),
      );
      return;
    }
    this.#watch(host, job);
  }

  #send(host: Host, request: RequestBxlHostRequest) {
    host.child.send(request);
  }

  // Kills a process that has gone quiet about its program for longer than
  // the budget it enforces allows. Each word from it about the program starts
  // the wait again.
  #watch(host: Host, job: Job) {
    clearTimeout(job.timer);
    job.timer = setTimeout(() => {
      if (host.job !== job) {
        return;
      }
      host.child.kill('SIGKILL');
      this.#die(host, new Error('the process stopped answering'));
    }, this.timeBudgetMs + UNRESPONSIVE_MS);
  }

  #failQueue(cause: Error) {
    for (let job of this.#queue.splice(0)) {
      job.reject(cause);
    }
  }

  #start() {
    let child = fork(
      HOST_ENTRY,
      [
        JSON.stringify({
          timeBudgetMs: this.timeBudgetMs,
          heapLimitMb: this.heapLimitMb,
        } satisfies RequestBxlHostOptions),
      ],
      {
        // Structured clone, as a worker thread's messages use, so values
        // reach a program and come back as they would inline.
        serialization: 'advanced',
        // A process inherits `process.execArgv` and the environment by
        // default, which would hand it the realm server's flags and secrets.
        // It needs neither.
        execArgv: [],
        env: { NODE_NO_WARNINGS: '1' },
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      },
    );
    let host: Host = { child, ready: false, started: false };
    this.#hosts.add(host);
    // A process starts only for a program waiting on it, which holds the
    // realm server open as a running one does.
    refHost(child, true);
    child.on('message', (response: RequestBxlHostResponse) =>
      this.#onMessage(host, response),
    );
    // Failing to spawn, or to send to a process that has gone.
    child.on('error', (e) => this.#die(host, e));
    child.on('exit', (code, signal) => {
      let job = host.job;
      // V8 aborts the process when a program's allocation overshoots the
      // heap limit by more than it can give back.
      if (job && host.started && (signal === 'SIGABRT' || code === 134)) {
        this.#overBudget(host, job, 'bxl-memory-budget');
      } else {
        this.#die(
          host,
          new Error(`the process exited with ${signal ?? `code ${code}`}`),
        );
      }
    });
  }

  #onMessage(host: Host, response: RequestBxlHostResponse) {
    if (!this.#hosts.has(host)) {
      return;
    }
    if (response.type === 'ready') {
      host.ready = true;
      host.started = true;
      this.#dispatch();
      if (!host.job) {
        refHost(host.child, false);
      }
      return;
    }
    let job = host.job;
    if (!job || job.id !== response.jobId) {
      return;
    }
    switch (response.type) {
      case 'resolve':
        this.#watch(host, job);
        this.#answerResolve(host, job, response.reference);
        return;
      case 'result':
        this.#settle(job, (j) => j.resolve(response.value, response.trail));
        return;
      case 'error':
        this.#settle(job, (j) =>
          j.reject(programError(response.error), response.trail),
        );
        return;
      case 'over-budget':
        // The process has started a thread for the next program, and says
        // `ready` again once it can take one.
        host.ready = false;
        this.#restarts++;
        this.#overBudget(host, job, response.reason);
        return;
    }
  }

  #answerResolve(host: Host, job: Job, reference: string) {
    let answer: RequestBxlResolveAnswer;
    try {
      answer = { resolved: job.resolveReference!(reference) };
    } catch (e: unknown) {
      answer = { error: e instanceof Error ? e.message : String(e) };
    }
    this.#send(host, { type: 'resolved', jobId: job.id, answer });
  }

  #overBudget(host: Host, job: Job, reason: RequestBxlOverBudgetReason) {
    if (host.job !== job) {
      return;
    }
    this.#overBudgetCounts[reason]++;
    log.warn(
      JSON.stringify({
        channel: REQUEST_BXL_CHANNEL,
        event: 'bxl-over-budget',
        reason,
        program: job.request.type,
        realm: job.realm,
        ...(reason === 'bxl-time-budget'
          ? { budgetMs: this.timeBudgetMs }
          : { heapLimitMb: this.heapLimitMb }),
      }),
    );
    if (host.child.exitCode !== null || host.child.signalCode !== null) {
      // Retired first, so the job's settling doesn't hand the next program
      // to the process that has gone.
      this.#retire(host);
    }
    this.#settle(job, (j) =>
      j.reject(overBudgetError(j.request, reason, this)),
    );
  }

  #die(host: Host, cause: Error) {
    if (!this.#hosts.has(host)) {
      return;
    }
    if (!host.started) {
      this.#startFailed(host, cause);
      return;
    }
    let job = host.job;
    this.#retire(host);
    if (job) {
      this.#settle(job, (j) =>
        j.reject(
          new RequestBxlFault(
            `a request BXL process stopped: ${cause.message}`,
            { cause },
          ),
        ),
      );
    } else {
      this.#dispatch();
    }
  }

  // A process that ended before it was ready ran nothing, so it is removed
  // without a replacement. What's queued waits for the processes still
  // starting or running, or fails when there are none.
  #startFailed(host: Host, cause: Error) {
    this.#hosts.delete(host);
    void stopHost(host.child);
    this.#startBlockedUntil = Date.now() + START_RETRY_MS;
    this.#startFailure = new RequestBxlFault(
      `a request BXL process could not start: ${cause.message}`,
      { cause },
    );
    if (this.#hosts.size === 0) {
      this.#failQueue(this.#startFailure);
    }
  }

  // Takes a process out of the pool and stops it. The next dispatch starts
  // its replacement.
  #retire(host: Host) {
    if (!this.#hosts.delete(host)) {
      return;
    }
    this.#restarts++;
    void stopHost(host.child);
  }

  #settle(job: Job, finish: (job: Job) => void) {
    clearTimeout(job.timer);
    let host = job.host;
    if (host?.job === job) {
      host.job = undefined;
      refHost(host.child, false);
    }
    this.#jobs++;
    if (
      this.#held(job.realm) === 0 &&
      !this.#queue.some((queued) => queued.realm === job.realm)
    ) {
      this.#lastTurn.delete(job.realm);
    }
    finish(job);
    if (!this.#closed) {
      this.#dispatch();
    }
  }
}

function refHost(child: ChildProcess, ref: boolean) {
  if (ref) {
    child.ref();
    child.channel?.ref();
  } else {
    child.unref();
    child.channel?.unref();
  }
}

// Kills a process and waits for it to go.
function stopHost(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    // Held, so whoever awaits this sees the exit.
    refHost(child, true);
    child.once('exit', () => resolve());
    child.kill('SIGKILL');
  });
}

// The error BXL would have thrown inline for the program's failure.
function programError(error: RequestBxlThreadError): Error {
  switch (error.kind) {
    case 'transform':
      return new BxlTransformError(error.phase, error.message);
    case 'mutation':
      return new BxlMutationError(
        error.phase as BxlMutationErrorPhase,
        error.code,
        error.statement,
        error.message,
        error.details
          ? { details: error.details as BxlMutationErrorDetails }
          : {},
      );
    case 'other': {
      let e = new Error(error.message);
      e.name = error.name;
      return e;
    }
  }
}

// A program that runs past a budget fails as one that exceeds BXL's own
// runtime limits does: in evaluation, for a transform program, and as a
// failed statement, for a mutation program. Which statement was running when
// the program stopped isn't known, so the failure names statement 0, which no
// statement has: they count from 1.
function overBudgetError(
  request: JobRequest,
  reason: RequestBxlOverBudgetReason,
  pool: RequestBxlPool,
): Error {
  let message =
    reason === 'bxl-time-budget'
      ? `the program ran past its time budget of ${pool.timeBudgetMs} ms`
      : `the program ran past its memory budget of ${pool.heapLimitMb} MB`;
  if (request.type === 'mutate') {
    return new BxlMutationError(
      'plan',
      reason,
      0,
      `Mutation statement failed: ${message}`,
    );
  }
  return new BxlTransformError('evaluate', message);
}
