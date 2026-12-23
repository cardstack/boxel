// Compiles the realm server's modules on worker threads. Babel's transform
// runs synchronously, so compiling a large module on the main thread (a
// bundled `.js` of a few megabytes takes about ten seconds) holds up every
// other request the process is serving (ADR 074 §1.2). Here the compile
// holds up only its own request.
//
// Each thread loads its own copy of Babel and the template compiler, so the
// pool is small (ADR 074 §1.3). A thread starts on the first compile that
// finds no thread free, up to `threads`. A compile that arrives while every
// thread is busy waits its turn. A thread that has been idle for `idleMs`
// exits: its heap keeps the memory of the largest module it compiled, about
// 290 bytes per source character, and a new thread takes about a second to
// load Babel again.
//
// A thread fails only the compile it was running (ADR 074 §1.4), and the next
// compile that needs a thread starts a replacement. That covers a thread that
// dies, one that runs out of its `heapLimitMb`, and one whose compile runs
// past `timeLimitMs`, which the pool terminates: a compile that never ends
// would otherwise keep its thread, and every later request for its module,
// for the life of the process, while the health check still passes.
//
// Telemetry: timeouts and deaths are logged on `realm:transpile`, and
// `takeStats` gives the health line the pool's state and its queue since the
// last take.

import { Worker } from 'node:worker_threads';

import { logger } from '@cardstack/runtime-common';
import type {
  CompiledModule,
  ModuleCompiler,
} from '@cardstack/runtime-common/transpile';

import type {
  ModuleCompileRequest,
  ModuleCompileResponse,
} from './module-compile-thread.ts';

export const MODULE_COMPILE_POOL_DEFAULT_THREADS = 2;

// About ten times the longest compile the size limit allows: a 5.5 million
// character bundle compiles in about 6 s on a thread. The limit counts from
// when the compile gets its thread, so it includes the second or so a new
// thread takes to load Babel.
export const MODULE_COMPILE_TIME_LIMIT_MS = 120_000;

export const MODULE_COMPILE_THREAD_IDLE_MS = 120_000;

// A bundle just over the 5 MB file size limit peaks at about 1.5 GB of heap
// on a thread. A process started with `--max-old-space-size` gives that limit
// to its threads in place of this one.
export const MODULE_COMPILE_THREAD_HEAP_LIMIT_MB = 2048;

export interface ModuleCompilePoolOptions {
  threads?: number;
  timeLimitMs?: number;
  idleMs?: number;
  heapLimitMb?: number;
}

export interface ModuleCompilePoolStats {
  threads: number;
  busyThreads: number;
  queued: number;
}

// The pool's state now, and what its queue did since the last take.
export interface ModuleCompilePoolWindowStats extends ModuleCompilePoolStats {
  queuedMax: number;
  // The longest a compile that started in the window waited for a thread.
  waitMsMax: number;
  // Compiles failed because their thread died, ran out of memory or ran past
  // the time limit.
  threadFailures: number;
}

interface Job {
  request: ModuleCompileRequest;
  resolve: (result: CompiledModule) => void;
  reject: (e: Error) => void;
  onStart?: () => void;
  queuedAt: number;
  timer?: ReturnType<typeof setTimeout>;
}

interface Thread {
  worker: Worker;
  job?: Job;
  idleTimer?: ReturnType<typeof setTimeout>;
}

const log = logger('realm:transpile');

export class ModuleCompilePool {
  readonly size: number;
  readonly timeLimitMs: number;
  readonly idleMs: number;
  readonly heapLimitMb: number;
  #threads = new Set<Thread>();
  #queue: Job[] = [];
  #nextId = 0;
  #closed = false;
  #window = { queuedMax: 0, waitMsMax: 0, threadFailures: 0 };

  constructor({
    threads = MODULE_COMPILE_POOL_DEFAULT_THREADS,
    timeLimitMs = MODULE_COMPILE_TIME_LIMIT_MS,
    idleMs = MODULE_COMPILE_THREAD_IDLE_MS,
    heapLimitMb = MODULE_COMPILE_THREAD_HEAP_LIMIT_MB,
  }: ModuleCompilePoolOptions = {}) {
    if (!(threads >= 1)) {
      throw new Error('a module compile pool needs at least one thread');
    }
    this.size = threads;
    this.timeLimitMs = timeLimitMs;
    this.idleMs = idleMs;
    this.heapLimitMb = heapLimitMb;
  }

  compile: ModuleCompiler = (source, debugFilename, identity, hooks) => {
    if (this.#closed) {
      return Promise.reject(new Error('the module compile pool is closed'));
    }
    return new Promise<CompiledModule>((resolve, reject) => {
      this.#queue.push({
        request: { id: this.#nextId++, source, debugFilename, identity },
        resolve,
        reject,
        onStart: hooks?.onStart,
        queuedAt: performance.now(),
      });
      this.#dispatch();
      this.#window.queuedMax = Math.max(
        this.#window.queuedMax,
        this.#queue.length,
      );
    });
  };

  stats(): ModuleCompilePoolStats {
    let busyThreads = 0;
    for (let thread of this.#threads) {
      if (thread.job) {
        busyThreads++;
      }
    }
    return {
      threads: this.#threads.size,
      busyThreads,
      queued: this.#queue.length,
    };
  }

  takeStats(): ModuleCompilePoolWindowStats {
    let window = this.#window;
    let stats = this.stats();
    this.#window = {
      queuedMax: stats.queued,
      waitMsMax: 0,
      threadFailures: 0,
    };
    return { ...stats, ...window };
  }

  // Stops every thread. Compiles still queued or running reject.
  async close(): Promise<void> {
    this.#closed = true;
    let error = new Error('the module compile pool is closed');
    let threads = [...this.#threads];
    this.#threads.clear();
    for (let job of this.#queue.splice(0)) {
      job.reject(error);
    }
    for (let thread of threads) {
      clearTimeout(thread.idleTimer);
      if (thread.job) {
        clearTimeout(thread.job.timer);
        thread.job.reject(error);
      }
    }
    await Promise.all(threads.map((t) => t.worker.terminate()));
  }

  #dispatch() {
    while (this.#queue.length > 0) {
      let thread = [...this.#threads].find((t) => !t.job);
      if (!thread) {
        if (this.#threads.size >= this.size) {
          return;
        }
        thread = this.#start();
      }
      let job = this.#queue.shift()!;
      clearTimeout(thread.idleTimer);
      thread.job = job;
      this.#window.waitMsMax = Math.max(
        this.#window.waitMsMax,
        performance.now() - job.queuedAt,
      );
      job.onStart?.();
      let picked = thread;
      job.timer = setTimeout(
        () => this.#timeOut(picked, job),
        this.timeLimitMs,
      );
      job.timer.unref();
      // A busy thread holds the process open, or a caller awaiting its result
      // could see the process exit under it; an idle one must not.
      thread.worker.ref();
      thread.worker.postMessage(job.request);
    }
  }

  #start(): Thread {
    let worker = new Worker(
      new URL('./module-compile-thread.ts', import.meta.url),
      { resourceLimits: { maxOldGenerationSizeMb: this.heapLimitMb } },
    );
    worker.unref();
    let thread: Thread = { worker };
    this.#threads.add(thread);
    worker.on('message', (response: ModuleCompileResponse) => {
      let job = thread.job;
      if (!job || job.request.id !== response.id) {
        return;
      }
      clearTimeout(job.timer);
      thread.job = undefined;
      worker.unref();
      thread.idleTimer = setTimeout(() => this.#retire(thread), this.idleMs);
      thread.idleTimer.unref();
      if ('error' in response) {
        let error = new Error(response.error.message);
        if (response.error.stack) {
          error.stack = response.error.stack;
        }
        job.reject(error);
      } else {
        job.resolve(response.result);
      }
      this.#dispatch();
    });
    worker.on('error', (e: Error & { code?: string }) => {
      let file = thread.job?.request.debugFilename;
      this.#die(
        thread,
        e.code === 'ERR_WORKER_OUT_OF_MEMORY' && file
          ? new Error(
              `compiling ${file} ran out of its compile thread's ${this.heapLimitMb} MB heap limit`,
            )
          : e,
      );
    });
    worker.on('exit', (code) =>
      this.#die(
        thread,
        new Error(`the module compile thread exited with code ${code}`),
      ),
    );
    return thread;
  }

  #timeOut(thread: Thread, job: Job) {
    if (thread.job !== job) {
      return;
    }
    let error = new Error(
      `compiling ${job.request.debugFilename} took longer than ${
        this.timeLimitMs / 1000
      } s, so its compile thread was stopped`,
    );
    this.#die(thread, error);
    void thread.worker.terminate();
  }

  // A thread that stopped while it may have held a compile: it died, ran out
  // of memory, or its compile ran past the time limit.
  #die(thread: Thread, error: Error) {
    if (!this.#threads.delete(thread)) {
      return;
    }
    clearTimeout(thread.idleTimer);
    let job = thread.job;
    thread.job = undefined;
    if (job) {
      clearTimeout(job.timer);
      this.#window.threadFailures++;
      log.warn(`module compile thread failed: ${error.message}`);
      job.reject(error);
    }
    this.#dispatch();
  }

  #retire(thread: Thread) {
    if (thread.job || !this.#threads.delete(thread)) {
      return;
    }
    void thread.worker.terminate();
  }
}
