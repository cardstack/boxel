// Runs rules' transforms for the realm server, off the thread that serves
// requests.
//
// A transform is an author's program run over as many rows as their query
// matched. Each one runs in a worker thread, so however long it takes the
// realm server goes on answering. Three limits hold whatever the program
// does:
//
// - what it is handed (the rows and the owner's fields, as JSON) is at most
//   1,000,000 bytes, checked before anything is sent;
// - the evaluator stops itself after one second, and refuses a value larger
//   than 1,000,000 bytes;
// - a thread that has not answered shortly after that second is ended and
//   replaced. That is what stops the few things the evaluator cannot count,
//   such as one long regular expression match.
//
// A transform that hits a limit fails for its owner alone, with the reason.

import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import {
  TRANSFORM_INPUT_LIMIT_BYTES,
  TRANSFORM_TIME_LIMIT_MS,
  installRuleTransforms,
  type RuleTransforms,
} from '@cardstack/runtime-common/invalidation/transform';
import {
  checkTransform,
  inspectExpression,
  ownerReads,
  readsToday,
  type ExpressionAnswer,
  type TransformFailure,
} from './transform-bxl.ts';
import type { TransformAnswer, TransformJob } from './transform-worker.ts';
import {
  profileMark,
  profiling,
} from '@cardstack/runtime-common/invalidation/profile';

// How long past the evaluator's own limit a thread is given to say so.
const GRACE_MS = 250;
// How long a new thread is given to load the evaluator before its first job.
const START_MS = 10_000;
// Threads are started as jobs wait for them, up to half the machine's
// parallelism, at least two and at most eight. A level of refreshes hands
// over one transform an owner at once, and two threads made the transforms
// of a game's sixty owners wait on each other longer than they ran.
export function defaultThreads(parallelism = availableParallelism()): number {
  return Math.min(8, Math.max(2, Math.floor(parallelism / 2)));
}

export class TransformError extends Error {
  phase: TransformFailure['phase'];
  constructor(phase: TransformFailure['phase'], message: string) {
    super(message);
    this.name = 'TransformError';
    this.phase = phase;
  }
}

interface Waiting {
  // When the job was queued and handed to a thread, for the profile marks.
  queuedAt?: number;
  sentAt?: number;
  job: TransformJob;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface Thread {
  worker: Worker;
  running: Waiting | undefined;
  // The thread has loaded the evaluator and takes a job as soon as it is sent.
  ready: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export class TransformPool {
  #size: number;
  #threads = new Set<Thread>();
  #queue: Waiting[] = [];
  #nextId = 1;
  #closed = false;
  // How many threads were ended for not answering in time.
  ended = 0;

  constructor(
    size = Number(process.env.DERIVED_FIELD_TRANSFORM_THREADS) ||
      defaultThreads(),
  ) {
    this.#size = Math.max(1, Math.floor(size));
  }

  // How many threads the pool runs at most.
  get size(): number {
    return this.#size;
  }

  // The value the transform gives for these rows and this owner. Rejects with
  // a `TransformError` when it gives none.
  run(
    source: string,
    rows: unknown[],
    self: unknown,
    // The day the transform sees as `$today`; see `transformProgram`.
    today = Math.floor(Date.now() / 86_400_000),
  ): Promise<unknown> {
    if (this.#closed) {
      return Promise.reject(
        new TransformError('evaluate', 'the transform pool is closed'),
      );
    }
    let bytes = Buffer.byteLength(JSON.stringify({ rows, self }));
    if (bytes > TRANSFORM_INPUT_LIMIT_BYTES) {
      return Promise.reject(
        new TransformError(
          'limit',
          `the transform's rows are ${bytes} bytes, over the limit of ${TRANSFORM_INPUT_LIMIT_BYTES}`,
        ),
      );
    }
    return this.#enqueue({ id: this.#nextId++, source, rows, self, today });
  }

  // What each of a card's expressions gives over the card's fields, run in
  // the order given under the limits a transform runs under. Rejects with a
  // `TransformError` when the thread gave nothing at all.
  runExpressions(
    expressions: { field: string; source: string }[],
    input: Record<string, unknown>,
  ): Promise<Record<string, ExpressionAnswer>> {
    if (this.#closed) {
      return Promise.reject(
        new TransformError('evaluate', 'the transform pool is closed'),
      );
    }
    let bytes = Buffer.byteLength(JSON.stringify(input));
    if (bytes > TRANSFORM_INPUT_LIMIT_BYTES) {
      return Promise.reject(
        new TransformError(
          'limit',
          `the card's fields are ${bytes} bytes, over the limit of ${TRANSFORM_INPUT_LIMIT_BYTES}`,
        ),
      );
    }
    return this.#enqueue({
      id: this.#nextId++,
      expressions,
      input,
    }) as Promise<Record<string, ExpressionAnswer>>;
  }

  #enqueue(job: TransformJob): Promise<unknown> {
    return new Promise((resolve, reject) => {
      this.#queue.push({
        job,
        resolve,
        reject,
        ...(profiling ? { queuedAt: performance.now() } : {}),
      });
      this.#dispatch();
    });
  }

  // Ends every thread. What was waiting is refused.
  async close(): Promise<void> {
    this.#closed = true;
    let refused = new TransformError('evaluate', 'the transform pool closed');
    for (let waiting of this.#queue.splice(0)) {
      waiting.reject(refused);
    }
    await Promise.all(
      [...this.#threads].map((thread) => {
        this.#retire(thread);
        thread.running?.reject(refused);
        return thread.worker.terminate();
      }),
    );
  }

  #dispatch(): void {
    while (this.#queue.length > 0) {
      let thread =
        [...this.#threads].find((t) => !t.running) ??
        (this.#threads.size < this.#size ? this.#start() : undefined);
      if (!thread) {
        return;
      }
      let waiting = this.#queue.shift()!;
      thread.running = waiting;
      if (profiling) {
        waiting.sentAt = performance.now();
      }
      // A thread that is still loading starts the job's clock when it says it
      // is ready, so its own start-up is not counted against the program.
      this.#watch(thread, thread.ready ? 0 : START_MS);
      thread.worker.postMessage(waiting.job);
    }
  }

  #start(): Thread {
    let worker = new Worker(new URL('./transform-worker.ts', import.meta.url));
    // An idle thread does not keep the process from ending.
    worker.unref();
    let thread: Thread = {
      worker,
      running: undefined,
      ready: false,
      timer: undefined,
    };
    worker.on('message', (answer: TransformAnswer | 'ready') => {
      if (answer === 'ready') {
        thread.ready = true;
        if (thread.running) {
          this.#watch(thread, 0);
        }
        return;
      }
      let waiting = thread.running;
      if (!waiting || waiting.job.id !== answer.id) {
        return;
      }
      clearTimeout(thread.timer);
      thread.running = undefined;
      if (profiling) {
        let now = performance.now();
        profileMark('pool.job', {
          kind: 'expressions' in waiting.job ? 'expressions' : 'transform',
          waitMs: Math.round((waiting.sentAt! - waiting.queuedAt!) * 10) / 10,
          runMs: Math.round((now - waiting.sentAt!) * 10) / 10,
          queued: this.#queue.length,
        });
      }
      if (answer.ok) {
        waiting.resolve(answer.value);
      } else {
        waiting.reject(new TransformError(answer.phase, answer.message));
      }
      this.#dispatch();
    });
    let lost = (error: unknown) => {
      if (!this.#threads.has(thread)) {
        return;
      }
      this.#retire(thread);
      thread.running?.reject(
        new TransformError(
          'evaluate',
          `the transform's thread stopped: ${(error as Error)?.message ?? error}`,
        ),
      );
      this.#dispatch();
    };
    worker.on('error', lost);
    worker.on('exit', (code) => lost(new Error(`exit ${code}`)));
    this.#threads.add(thread);
    return thread;
  }

  #watch(thread: Thread, extra: number): void {
    clearTimeout(thread.timer);
    thread.timer = setTimeout(
      () => this.#overran(thread),
      TRANSFORM_TIME_LIMIT_MS + GRACE_MS + extra,
    );
    // A pending limit does not keep the process from ending either.
    thread.timer.unref?.();
  }

  #overran(thread: Thread): void {
    let waiting = thread.running;
    this.#retire(thread);
    this.ended++;
    void thread.worker.terminate();
    waiting?.reject(
      new TransformError(
        'limit',
        `the transform ran past its limit of ${TRANSFORM_TIME_LIMIT_MS}ms and was stopped`,
      ),
    );
    this.#dispatch();
  }

  #retire(thread: Thread): void {
    clearTimeout(thread.timer);
    this.#threads.delete(thread);
  }
}

let pool: TransformPool | undefined;

// What the realm server runs rules' transforms with: BXL programs, checked
// when their rule is lowered and run in this process's pool. No thread starts
// until a transform runs.
export function bxlRuleTransforms(): RuleTransforms {
  return {
    run: (source, rows, self, ctx) =>
      (pool ??= new TransformPool()).run(
        source,
        rows,
        self,
        ctx.today(),
      ) as ReturnType<RuleTransforms['run']>,
    checkTransform,
    ownerReads,
    readsToday,
    inspectExpression,
    runExpressions: (expressions, input) =>
      (pool ??= new TransformPool()).runExpressions(expressions, input),
  };
}

// Called once as the realm server starts. A realm with derived fields off never
// reaches it.
export function installTransformPool(): void {
  installRuleTransforms(bxlRuleTransforms());
}

// Takes the pool away again and ends its threads, for a test.
export async function removeTransformPool(): Promise<void> {
  installRuleTransforms(undefined);
  let closing = pool;
  pool = undefined;
  await closing?.close();
}
