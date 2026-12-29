// A bounded pool of worker threads, for work the realm server must keep off
// its main thread (ADR 074): the module compile pool and the Node definition
// pool are each one of these.
//
// A thread starts on the first job that finds no thread free, up to
// `threads`. A job that arrives while every thread is busy waits its turn. A
// thread that has been idle for `idleMs` exits: its heap keeps the memory of
// the largest file it handled, and a new thread takes a while to load its
// code again.
//
// A thread fails only the work it was running (ADR 074 §1.4), and the next job
// that needs a thread starts a replacement. That covers a thread that dies,
// one that runs out of its `heapLimitMb`, and one whose job runs past
// `timeLimitMs`, which the pool terminates: a job that never ends would
// otherwise keep its thread for the life of the process, while the health
// check still passes. A job's time starts once its thread has loaded its code,
// which takes a second or two, so the limit measures the work. A thread that
// hasn't loaded within `THREAD_START_LIMIT_MS` is stopped as well, failing
// the jobs given to it.
//
// A job may call back to the main thread while it runs, for something only
// the main thread can do, such as reading a file from a realm (`onCall`). The
// answer can start jobs on the thread that made the call (`runHere`), beside
// the job waiting there for it, rather than in the queue. So a job that needs
// other work done before it can go on, such as a resolve that needs a module
// parsed, never waits for a thread that another such job holds. An answer
// must not wait for a job in the queue: every thread could be held by a job
// waiting for such an answer.
//
// Nothing here touches the database, so neither a job waiting for a thread nor
// one running on it holds a database connection (ADR 074 §1.3). A main-thread
// answer to a call takes and returns connections as any request does.

import v8 from 'node:v8';
import { Worker } from 'node:worker_threads';

import { logger } from '@cardstack/runtime-common';

import {
  errorFrom,
  serializeError,
  type FromThread,
  type ToThread,
} from './thread-pool-thread.ts';

// How long a thread may take to load its code: a few seconds on a busy
// machine, and the same whatever a pool's limit on a job.
const THREAD_START_LIMIT_MS = 60_000;

// V8 applies a `--max-old-space-size` the process started with, as the
// deployed realm server does, to every thread in place of its
// `resourceLimits`, so each thread could grow as large as the main heap.
// Clearing the flag once the process has started leaves the main heap's
// limit as it is and gives each thread started after it its own.
let heapFlagCleared = false;
function clearProcessHeapFlag() {
  if (!heapFlagCleared) {
    v8.setFlagsFromString('--max-old-space-size=0');
    heapFlagCleared = true;
  }
}

export interface ThreadPoolOptions {
  threads?: number;
  timeLimitMs?: number;
  idleMs?: number;
  heapLimitMb?: number;
}

export interface ThreadPoolStats {
  threads: number;
  busyThreads: number;
  queued: number;
}

// The pool's state now, and what its queue did since the last take.
export interface ThreadPoolWindowStats extends ThreadPoolStats {
  queuedMax: number;
  // The longest a job that started in the window waited for a thread.
  waitMsMax: number;
  // Jobs failed because their thread died, ran out of memory or ran past the
  // time limit.
  threadFailures: number;
}

export interface ThreadJob {
  // Names the work in an error, such as `compiling /bundle.js`.
  label: string;
  // Called when the job gets its thread.
  onStart?: () => void;
  // Answers a call the thread makes while it runs the job. `runHere` runs
  // another job on that thread.
  onCall?: (call: unknown, runHere: RunHere) => Promise<unknown>;
}

export type RunHere = <Result>(
  request: unknown,
  job: ThreadJob,
) => Promise<Result>;

// What a pool calls its threads in errors and logs.
export interface ThreadPoolNames {
  // Such as `compile thread`.
  thread: string;
  // Such as `module compile pool`.
  pool: string;
  logChannel: string;
}

interface Job extends ThreadJob {
  id: number;
  request: unknown;
  resolve: (result: unknown) => void;
  reject: (e: Error) => void;
  queuedAt: number;
  timer?: ReturnType<typeof setTimeout>;
}

interface Thread {
  worker: Worker;
  jobs: Map<number, Job>;
  // Whether it has loaded its code.
  ready: boolean;
  startTimer?: ReturnType<typeof setTimeout>;
  idleTimer?: ReturnType<typeof setTimeout>;
}

export class ThreadPool {
  readonly size: number;
  readonly timeLimitMs: number;
  readonly idleMs: number;
  readonly heapLimitMb: number;
  #entry: URL;
  #names: ThreadPoolNames;
  #log: ReturnType<typeof logger>;
  #threads = new Set<Thread>();
  #queue: Job[] = [];
  #nextId = 0;
  #closed = false;
  #window = { queuedMax: 0, waitMsMax: 0, threadFailures: 0 };

  // `entry` is the thread's module, which serves jobs with `serveJobs`.
  constructor(
    entry: URL,
    names: ThreadPoolNames,
    {
      threads = 2,
      timeLimitMs = 120_000,
      idleMs = 120_000,
      heapLimitMb = 2048,
    }: ThreadPoolOptions = {},
  ) {
    if (!(threads >= 1)) {
      throw new Error(`a ${names.pool} needs at least one thread`);
    }
    this.#entry = entry;
    this.#names = names;
    this.#log = logger(names.logChannel);
    this.size = threads;
    this.timeLimitMs = timeLimitMs;
    this.idleMs = idleMs;
    this.heapLimitMb = heapLimitMb;
  }

  run<Result>(request: unknown, job: ThreadJob): Promise<Result> {
    return this.#run(request, job, (queued) => {
      this.#queue.push(queued);
      this.#dispatch();
      this.#window.queuedMax = Math.max(
        this.#window.queuedMax,
        this.#queue.length,
      );
    });
  }

  #run<Result>(
    request: unknown,
    job: ThreadJob,
    place: (job: Job) => void,
  ): Promise<Result> {
    if (this.#closed) {
      return Promise.reject(new Error(`the ${this.#names.pool} is closed`));
    }
    return new Promise<Result>((resolve, reject) =>
      place({
        ...job,
        id: this.#nextId++,
        request,
        resolve: resolve as (result: unknown) => void,
        reject,
        queuedAt: performance.now(),
      }),
    );
  }

  stats(): ThreadPoolStats {
    let busyThreads = 0;
    for (let thread of this.#threads) {
      if (thread.jobs.size > 0) {
        busyThreads++;
      }
    }
    return {
      threads: this.#threads.size,
      busyThreads,
      queued: this.#queue.length,
    };
  }

  takeStats(): ThreadPoolWindowStats {
    let window = this.#window;
    let stats = this.stats();
    this.#window = {
      queuedMax: stats.queued,
      waitMsMax: 0,
      threadFailures: 0,
    };
    return { ...stats, ...window };
  }

  // Stops every thread. Jobs still queued or running reject.
  async close(): Promise<void> {
    this.#closed = true;
    let error = new Error(`the ${this.#names.pool} is closed`);
    let threads = [...this.#threads];
    this.#threads.clear();
    for (let job of this.#queue.splice(0)) {
      job.reject(error);
    }
    for (let thread of threads) {
      clearTimeout(thread.startTimer);
      clearTimeout(thread.idleTimer);
      for (let job of thread.jobs.values()) {
        clearTimeout(job.timer);
        job.reject(error);
      }
      thread.jobs.clear();
    }
    await Promise.all(threads.map((t) => t.worker.terminate()));
  }

  #dispatch() {
    while (this.#queue.length > 0) {
      let thread = [...this.#threads].find((t) => t.jobs.size === 0);
      if (!thread) {
        if (this.#threads.size >= this.size) {
          return;
        }
        thread = this.#spawn();
      }
      let job = this.#queue.shift()!;
      this.#window.waitMsMax = Math.max(
        this.#window.waitMsMax,
        performance.now() - job.queuedAt,
      );
      this.#start(thread, job);
    }
  }

  #start(thread: Thread, job: Job) {
    clearTimeout(thread.idleTimer);
    thread.jobs.set(job.id, job);
    job.onStart?.();
    if (thread.ready) {
      this.#startClock(thread, job);
    }
    // A busy thread holds the process open, or a caller awaiting its result
    // could see the process exit under it; an idle one must not.
    thread.worker.ref();
    this.#post(thread, { id: job.id, request: job.request });
  }

  #startClock(thread: Thread, job: Job) {
    job.timer = setTimeout(() => this.#timeOut(thread, job), this.timeLimitMs);
    job.timer.unref();
  }

  #post(thread: Thread, message: ToThread) {
    thread.worker.postMessage(message);
  }

  #spawn(): Thread {
    clearProcessHeapFlag();
    let worker = new Worker(this.#entry, {
      resourceLimits: { maxOldGenerationSizeMb: this.heapLimitMb },
    });
    worker.unref();
    let thread: Thread = { worker, jobs: new Map(), ready: false };
    this.#threads.add(thread);
    thread.startTimer = setTimeout(() => {
      this.#die(
        thread,
        new Error(
          `the ${this.#names.thread} did not start within ${
            THREAD_START_LIMIT_MS / 1000
          } s`,
        ),
      );
      void worker.terminate();
    }, THREAD_START_LIMIT_MS);
    thread.startTimer.unref();
    worker.on('message', (message: FromThread) =>
      this.#receive(thread, message),
    );
    worker.on('error', (e: Error & { code?: string }) => {
      let label = this.#givenLabel(thread);
      this.#die(
        thread,
        e.code === 'ERR_WORKER_OUT_OF_MEMORY' && label
          ? new Error(
              `${label} ran out of its ${this.#names.thread}'s ${this.heapLimitMb} MB heap limit`,
            )
          : e,
      );
    });
    worker.on('exit', (code) =>
      this.#die(
        thread,
        new Error(`the ${this.#names.thread} exited with code ${code}`),
      ),
    );
    return thread;
  }

  // The job the thread was given from the queue. Any other job on it is one
  // that job asked for (`runHere`), so its work is that job's too.
  #givenLabel(thread: Thread): string | undefined {
    return [...thread.jobs.values()][0]?.label;
  }

  #receive(thread: Thread, message: FromThread) {
    if ('ready' in message) {
      clearTimeout(thread.startTimer);
      thread.ready = true;
      for (let job of thread.jobs.values()) {
        this.#startClock(thread, job);
      }
      return;
    }
    let job = thread.jobs.get(message.id);
    if (!job) {
      return;
    }
    if ('call' in message) {
      void this.#answer(thread, job, message.callId, message.call);
      return;
    }
    clearTimeout(job.timer);
    thread.jobs.delete(job.id);
    if (thread.jobs.size === 0) {
      thread.worker.unref();
      thread.idleTimer = setTimeout(() => this.#retire(thread), this.idleMs);
      thread.idleTimer.unref();
    }
    if ('error' in message) {
      job.reject(errorFrom(message.error));
    } else {
      job.resolve(message.result);
    }
    this.#dispatch();
  }

  async #answer(thread: Thread, job: Job, callId: number, call: unknown) {
    let reply: ToThread;
    try {
      if (!job.onCall) {
        throw new Error(`${job.label} made a call nothing answers`);
      }
      let answer = await job.onCall(call, (request, next) =>
        this.#run(request, next, (here) => {
          // Only while the job is still waiting: once it is done, its thread
          // may be running someone else's.
          if (this.#threads.has(thread) && thread.jobs.get(job.id) === job) {
            this.#start(thread, here);
          } else {
            here.reject(
              new Error(
                `${next.label} could not start: the job that needed it had ended`,
              ),
            );
          }
        }),
      );
      reply = { id: job.id, callId, reply: answer };
    } catch (e) {
      reply = { id: job.id, callId, error: serializeError(e) };
    }
    if (this.#threads.has(thread) && thread.jobs.get(job.id) === job) {
      try {
        this.#post(thread, reply);
      } catch (e) {
        // An answer that can't be copied to the thread.
        this.#post(thread, {
          id: job.id,
          callId,
          error: serializeError(e),
        });
      }
    }
  }

  #timeOut(thread: Thread, job: Job) {
    if (thread.jobs.get(job.id) !== job) {
      return;
    }
    let error = new Error(
      `${job.label} took longer than ${
        this.timeLimitMs / 1000
      } s, so its ${this.#names.thread} was stopped`,
    );
    this.#die(thread, error);
    void thread.worker.terminate();
  }

  // A thread that stopped while it may have held jobs: it died, ran out of
  // memory, or a job ran past the time limit. Every job on it fails, which is
  // only the job it was given and those it was waiting on.
  #die(thread: Thread, error: Error) {
    if (!this.#threads.delete(thread)) {
      return;
    }
    clearTimeout(thread.startTimer);
    clearTimeout(thread.idleTimer);
    let jobs = [...thread.jobs.values()];
    thread.jobs.clear();
    if (jobs.length > 0) {
      this.#window.threadFailures += jobs.length;
      this.#log.warn(`${this.#names.thread} failed: ${error.message}`);
    }
    for (let job of jobs) {
      clearTimeout(job.timer);
      job.reject(error);
    }
    this.#dispatch();
  }

  #retire(thread: Thread) {
    if (thread.jobs.size > 0 || !this.#threads.delete(thread)) {
      return;
    }
    void thread.worker.terminate();
  }
}
