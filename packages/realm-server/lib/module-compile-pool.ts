// Compiles the realm server's modules on worker threads. Babel's transform
// runs synchronously, so compiling a large module on the main thread (a
// bundled `.js` of a few megabytes takes about ten seconds) holds up every
// other request the process is serving (ADR 071 §1.2). Here the compile
// holds up only its own request.
//
// Each thread loads its own copy of Babel and the template compiler, so the
// pool is small. A thread starts on the first compile that finds no thread
// free, up to `threads`, and then stays for the life of the process. A compile
// that arrives while every thread is busy waits its turn. A thread that dies
// (out of memory on a huge module, say) fails the compile it was running and
// is replaced by the next compile that needs one.

import { Worker } from 'node:worker_threads';

import type {
  CompiledModule,
  ModuleCompiler,
} from '@cardstack/runtime-common/transpile';

import type {
  ModuleCompileRequest,
  ModuleCompileResponse,
} from './module-compile-thread.ts';

export const MODULE_COMPILE_POOL_DEFAULT_THREADS = 2;

interface Job {
  request: ModuleCompileRequest;
  resolve: (result: CompiledModule) => void;
  reject: (e: Error) => void;
}

interface Thread {
  worker: Worker;
  job?: Job;
}

export interface ModuleCompilePoolStats {
  threads: number;
  busyThreads: number;
  queued: number;
}

export class ModuleCompilePool {
  readonly size: number;
  #threads = new Set<Thread>();
  #queue: Job[] = [];
  #nextId = 0;
  #closed = false;

  constructor({
    threads = MODULE_COMPILE_POOL_DEFAULT_THREADS,
  }: { threads?: number } = {}) {
    if (!(threads >= 1)) {
      throw new Error('a module compile pool needs at least one thread');
    }
    this.size = threads;
  }

  compile: ModuleCompiler = (source, debugFilename, identity) => {
    if (this.#closed) {
      return Promise.reject(new Error('the module compile pool is closed'));
    }
    return new Promise<CompiledModule>((resolve, reject) => {
      this.#queue.push({
        request: { id: this.#nextId++, source, debugFilename, identity },
        resolve,
        reject,
      });
      this.#dispatch();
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
      thread.job?.reject(error);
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
      thread.job = job;
      // A busy thread holds the process open, or a caller awaiting its result
      // could see the process exit under it; an idle one must not.
      thread.worker.ref();
      thread.worker.postMessage(job.request);
    }
  }

  #start(): Thread {
    let worker = new Worker(
      new URL('./module-compile-thread.ts', import.meta.url),
    );
    worker.unref();
    let thread: Thread = { worker };
    this.#threads.add(thread);
    worker.on('message', (response: ModuleCompileResponse) => {
      let job = thread.job;
      if (!job || job.request.id !== response.id) {
        return;
      }
      thread.job = undefined;
      worker.unref();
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
    worker.on('error', (e: Error) => this.#die(thread, e));
    worker.on('exit', (code) =>
      this.#die(
        thread,
        new Error(`the module compile thread exited with code ${code}`),
      ),
    );
    return thread;
  }

  #die(thread: Thread, error: Error) {
    if (!this.#threads.delete(thread)) {
      return;
    }
    let job = thread.job;
    thread.job = undefined;
    job?.reject(error);
    this.#dispatch();
  }
}
