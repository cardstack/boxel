// The realm server's `RequestBxlRunner`: evaluates the BXL a request runs (a
// policy's predicates and grant expressions, an operation's transform stages
// and programs) on a pool of worker threads, off the thread that serves
// requests, with a time and a memory budget for each program (ADR 064 §1.4).
//
// BXL's own runtime limits meter the evaluator's loops. They don't stop a
// single regular expression match or an allocation, and nothing on one thread
// can stop synchronous code running on it. The pool can: it terminates the
// thread.
//
// - **Time.** A program may run for `timeBudgetMs` on its thread. The thread
//   keeps the job's clock in shared memory (`RequestBxlClock`), so the time
//   before it takes the job, the time it waits on this thread to resolve a
//   link, and the time its answer waits to be read are not charged: a stall
//   of this thread's event loop never counts against a program. When the
//   budget runs out the thread is terminated and replaced.
// - **Memory.** Each thread has a heap limit of `heapLimitMb`. A thread that
//   exceeds it dies with the program running on it, and the pool starts a
//   replacement.
//
// Either way the program fails with the error BXL throws for a program that
// fails on its input, so a predicate or grant expression that runs out
// refuses, and an operation answers 400, as it would for a program that
// exceeds BXL's own limits.
//
// A thread runs one program at a time, so terminating it fails only that
// program. No realm, the one each program is evaluated for, holds more than
// all but one of the threads at once, and realms take turns for a free
// thread, so other realms' programs wait at most about one budget behind any
// number of runaway ones.
//
// A thread that can't start, because it dies before BXL has loaded, fails the
// programs waiting for it with a `RequestBxlFault`, and the pool waits
// `START_RETRY_MS` before it starts another.
//
// Each program stopped over budget logs a warning to `boxel:request-bxl`,
// with the realm, the kind of program and the budget it ran out of. The line
// carries no program source and no values, which can quote a stored card.

import { MessageChannel, Worker, type MessagePort } from 'node:worker_threads';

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
  RequestBxlMutationTrail,
  RequestBxlResolveAnswer,
  RequestBxlThreadData,
  RequestBxlThreadError,
  RequestBxlThreadRequest,
  RequestBxlThreadResponse,
} from './request-bxl-thread.ts';
import { RequestBxlClock } from './request-bxl-clock.ts';

export const REQUEST_BXL_CHANNEL = 'boxel:request-bxl';

export const REQUEST_BXL_DEFAULT_THREADS = 2;

// A predicate or grant expression runs in well under a millisecond, and a
// transform stage over a large document in a few, so a second is only ever
// spent by a program that won't finish.
export const REQUEST_BXL_TIME_BUDGET_MS = 1_000;

// A thread holds about 17 MB once BXL has loaded, which leaves about 110 MB
// for one program and the documents it is handed.
export const REQUEST_BXL_HEAP_LIMIT_MB = 128;

// How long the pool waits after a thread fails to start before it starts
// another, so a thread that can't start isn't restarted in a loop.
const START_RETRY_MS = 1_000;

export type RequestBxlOverBudgetReason =
  | 'bxl-time-budget'
  | 'bxl-memory-budget';

export interface RequestBxlPoolOptions {
  threads?: number;
  timeBudgetMs?: number;
  heapLimitMb?: number;
}

export interface RequestBxlPoolStats {
  threads: number;
  busyThreads: number;
  queued: number;
  // Programs finished since the pool started: answered, failed or stopped.
  jobs: number;
  // Threads replaced after they were terminated or died.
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
  thread?: Thread;
  timer?: ReturnType<typeof setTimeout>;
}

interface Thread {
  worker: Worker;
  port: MessagePort;
  signal: Int32Array;
  times: Float64Array;
  ready: boolean;
  job?: Job;
}

const log = logger(REQUEST_BXL_CHANNEL);

export class RequestBxlPool implements RequestBxlRunner {
  readonly size: number;
  readonly timeBudgetMs: number;
  readonly heapLimitMb: number;
  // How many threads one realm may hold at once.
  readonly perRealm: number;
  #threads = new Set<Thread>();
  #queue: Job[] = [];
  #nextJobId = 0;
  #closed = false;
  // When each realm last had a job taken by a thread, as a count of jobs
  // taken. A realm's entry goes once it has nothing queued or running.
  #lastTurn = new Map<string, number>();
  #turns = 0;
  // Until when no thread is started, after one failed to start, and why it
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
    threads = REQUEST_BXL_DEFAULT_THREADS,
    timeBudgetMs = REQUEST_BXL_TIME_BUDGET_MS,
    heapLimitMb = REQUEST_BXL_HEAP_LIMIT_MB,
  }: RequestBxlPoolOptions = {}) {
    if (!(threads >= 1)) {
      throw new Error(`a request BXL pool needs at least one thread`);
    }
    this.size = threads;
    this.timeBudgetMs = timeBudgetMs;
    this.heapLimitMb = heapLimitMb;
    this.perRealm = Math.max(1, threads - 1);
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
      threads: this.#threads.size,
      busyThreads: [...this.#threads].filter((t) => t.job).length,
      queued: this.#queue.length,
      jobs: this.#jobs,
      restarts: this.#restarts,
      overBudget: { ...this.#overBudgetCounts },
    };
  }

  // Stops every thread. Programs still queued or running fail.
  async close(): Promise<void> {
    this.#closed = true;
    let fault = new RequestBxlFault('the request BXL pool is closed');
    for (let job of this.#queue.splice(0)) {
      job.reject(fault);
    }
    let threads = [...this.#threads];
    for (let thread of threads) {
      this.#threads.delete(thread);
      if (thread.job) {
        this.#settle(thread.job, (job) => job.reject(fault));
      }
    }
    await Promise.all(threads.map((t) => t.worker.terminate()));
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
      let idle = [...this.#threads].find((t) => t.ready && !t.job);
      if (!idle) {
        // A thread still loading BXL takes the next job once it's ready, so
        // only start another when the starting ones can't cover the queue.
        let starting = [...this.#threads].filter((t) => !t.ready).length;
        if (this.#threads.size < this.size && starting < this.#queue.length) {
          if (Date.now() < this.#startBlockedUntil) {
            // With no thread to wait for, nothing will run what's queued.
            if (this.#threads.size === 0) {
              this.#failQueue(this.#startFailure!);
            }
            return;
          }
          if (!this.#start()) {
            return;
          }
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
  // backlog never makes another wait longer than one budget for a thread.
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
    for (let thread of this.#threads) {
      if (thread.job?.realm === realm) {
        held++;
      }
    }
    return held;
  }

  #run(thread: Thread, job: Job) {
    this.#lastTurn.set(job.realm, this.#turns++);
    thread.job = job;
    job.thread = thread;
    // A busy thread holds the process open, so a caller awaiting its answer
    // can't see the process exit under it; an idle one must not.
    thread.worker.ref();
    try {
      thread.worker.postMessage({ ...job.request, jobId: job.id });
    } catch (e: unknown) {
      // A value that can't be sent to a thread fails without costing it.
      this.#settle(job, (j) =>
        j.reject(
          new RequestBxlFault(`the program's input could not be sent`, {
            cause: e,
          }),
        ),
      );
      return;
    }
    this.#timeAfter(thread, job, this.timeBudgetMs);
  }

  #timeAfter(thread: Thread, job: Job, ms: number) {
    job.timer = setTimeout(() => this.#checkTime(thread, job), ms);
  }

  // Charges the job for the time its thread has spent on it, and stops it
  // once that reaches the budget. The timer runs on this thread, so it can
  // fire late, but never early: it only ever asks again for what is left.
  #checkTime(thread: Thread, job: Job) {
    if (thread.job !== job) {
      return;
    }
    let charged = this.#charged(thread, job);
    if (charged === undefined) {
      // The thread has answered; reading its answer settles the job.
      return;
    }
    if (charged >= this.timeBudgetMs) {
      this.#overBudget(thread, job, 'bxl-time-budget');
    } else {
      this.#timeAfter(thread, job, Math.max(1, this.timeBudgetMs - charged));
    }
  }

  // The time `job` has run on `thread`, or undefined once it has answered.
  #charged(thread: Thread, job: Job): number | undefined {
    let { signal, times } = thread;
    if (Atomics.load(signal, RequestBxlClock.job) !== job.id) {
      return 0;
    }
    let state = Atomics.load(signal, RequestBxlClock.state);
    if (state === RequestBxlClock.done) {
      return undefined;
    }
    let now = Date.now();
    let charged =
      now - times[RequestBxlClock.startedAt] - times[RequestBxlClock.waited];
    if (state === RequestBxlClock.waiting) {
      charged -= now - times[RequestBxlClock.waitingSince];
    }
    return charged;
  }

  #failQueue(cause: Error) {
    for (let job of this.#queue.splice(0)) {
      job.reject(cause);
    }
  }

  // Starts a thread, or answers false when one can't be started, failing the
  // programs waiting for it.
  #start(): boolean {
    let signal = new SharedArrayBuffer(RequestBxlClock.bytes);
    let flags = new Int32Array(signal, 0, 3);
    Atomics.store(flags, RequestBxlClock.job, -1);
    let { port1, port2 } = new MessageChannel();
    let worker: Worker;
    try {
      worker = new Worker(new URL('./request-bxl-thread.ts', import.meta.url), {
        workerData: { signal, port: port2 } satisfies RequestBxlThreadData,
        transferList: [port2],
        resourceLimits: { maxOldGenerationSizeMb: this.heapLimitMb },
        // A thread inherits `process.execArgv` by default, which couples it
        // to whatever the realm server was launched with. It needs no flags.
        execArgv: [],
      });
    } catch (e: unknown) {
      this.#failQueue(
        new RequestBxlFault('a request BXL thread could not start', {
          cause: e,
        }),
      );
      return false;
    }
    worker.unref();
    port1.unref();
    let thread: Thread = {
      worker,
      port: port1,
      signal: flags,
      times: new Float64Array(signal, RequestBxlClock.float64Offset, 3),
      ready: false,
    };
    this.#threads.add(thread);
    worker.on('message', (response: RequestBxlThreadResponse) =>
      this.#onMessage(thread, response),
    );
    worker.on('error', (e: Error & { code?: string }) => {
      if (e.code === 'ERR_WORKER_OUT_OF_MEMORY' && thread.job) {
        this.#overBudget(thread, thread.job, 'bxl-memory-budget');
      } else {
        this.#die(thread, e);
      }
    });
    worker.on('exit', (code) => {
      this.#die(thread, new Error(`the thread exited with code ${code}`));
    });
    return true;
  }

  #onMessage(thread: Thread, response: RequestBxlThreadResponse) {
    if (response.type === 'ready') {
      thread.ready = true;
      this.#dispatch();
      return;
    }
    let job = thread.job;
    if (!job || job.id !== response.jobId) {
      return;
    }
    switch (response.type) {
      case 'resolve':
        this.#answerResolve(thread, job, response.reference);
        return;
      case 'result':
        this.#settle(job, (j) => j.resolve(response.value, response.trail));
        return;
      case 'error':
        this.#settle(job, (j) =>
          j.reject(programError(response.error), response.trail),
        );
        return;
    }
  }

  #answerResolve(thread: Thread, job: Job, reference: string) {
    let answer: RequestBxlResolveAnswer;
    try {
      answer = { resolved: job.resolveReference!(reference) };
    } catch (e: unknown) {
      answer = { error: e instanceof Error ? e.message : String(e) };
    }
    thread.port.postMessage(answer);
    Atomics.store(thread.signal, 0, 1);
    Atomics.notify(thread.signal, 0);
  }

  #overBudget(thread: Thread, job: Job, reason: RequestBxlOverBudgetReason) {
    if (thread.job !== job) {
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
    // Retired first, so the job's settling doesn't hand the next program to
    // the thread being terminated.
    this.#retire(thread);
    this.#settle(job, (j) =>
      j.reject(overBudgetError(j.request, reason, this)),
    );
  }

  #die(thread: Thread, cause: Error) {
    if (!this.#threads.has(thread)) {
      return;
    }
    if (!thread.ready) {
      this.#startFailed(thread, cause);
      return;
    }
    let job = thread.job;
    this.#retire(thread);
    if (job) {
      this.#settle(job, (j) =>
        j.reject(
          new RequestBxlFault(
            `a request BXL thread stopped: ${cause.message}`,
            {
              cause,
            },
          ),
        ),
      );
    } else {
      this.#dispatch();
    }
  }

  // A thread that died before it was ready runs nothing, so it is removed
  // without a replacement. What's queued waits for the threads still
  // starting or running, or fails when there are none.
  #startFailed(thread: Thread, cause: Error) {
    this.#threads.delete(thread);
    void thread.worker.terminate();
    thread.port.close();
    this.#startBlockedUntil = Date.now() + START_RETRY_MS;
    this.#startFailure = new RequestBxlFault(
      `a request BXL thread could not start: ${cause.message}`,
      { cause },
    );
    if (this.#threads.size === 0) {
      this.#failQueue(this.#startFailure);
    }
  }

  // Takes a thread out of the pool and terminates it. The next dispatch
  // starts its replacement.
  #retire(thread: Thread) {
    if (!this.#threads.delete(thread)) {
      return;
    }
    this.#restarts++;
    void thread.worker.terminate();
    thread.port.close();
  }

  #settle(job: Job, finish: (job: Job) => void) {
    clearTimeout(job.timer);
    let thread = job.thread;
    if (thread?.job === job) {
      thread.job = undefined;
      thread.worker.unref();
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
// the thread stopped isn't known, so the failure names statement 0, which no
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
