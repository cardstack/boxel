// Compiles the realm server's modules on worker threads. Babel's transform
// runs synchronously, so compiling a large module on the main thread (a
// bundled `.js` of a few megabytes takes about ten seconds) holds up every
// other request the process is serving (ADR 074 §1.2). Here the compile
// holds up only its own request.
//
// Each thread loads its own copy of Babel and the template compiler, so the
// pool is small (ADR 074 §1.3). A thread's heap keeps the memory of the
// largest module it compiled, about 290 bytes per source character, and a new
// thread takes about a second to load Babel again. `thread-pool.ts` says how
// threads start, queue, fail and exit.
//
// Telemetry: timeouts and deaths are logged on `realm:transpile`, and
// `takeStats` gives the health line the pool's state and its queue since the
// last take.

import type {
  CompiledModule,
  ModuleCompiler,
} from '@cardstack/runtime-common/transpile';

import type { ModuleCompileRequest } from './module-compile-thread.ts';
import {
  ThreadPool,
  type ThreadPoolOptions,
  type ThreadPoolStats,
  type ThreadPoolWindowStats,
} from './thread-pool.ts';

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

export type ModuleCompilePoolOptions = ThreadPoolOptions;
export type ModuleCompilePoolStats = ThreadPoolStats;
export type ModuleCompilePoolWindowStats = ThreadPoolWindowStats;

export class ModuleCompilePool extends ThreadPool {
  constructor({
    threads = MODULE_COMPILE_POOL_DEFAULT_THREADS,
    timeLimitMs = MODULE_COMPILE_TIME_LIMIT_MS,
    idleMs = MODULE_COMPILE_THREAD_IDLE_MS,
    heapLimitMb = MODULE_COMPILE_THREAD_HEAP_LIMIT_MB,
  }: ModuleCompilePoolOptions = {}) {
    super(
      new URL('./module-compile-thread.ts', import.meta.url),
      {
        thread: 'compile thread',
        pool: 'module compile pool',
        logChannel: 'realm:transpile',
      },
      { threads, timeLimitMs, idleMs, heapLimitMb },
    );
  }

  compile: ModuleCompiler = (source, debugFilename, identity, hooks) =>
    this.run<CompiledModule>(
      { source, debugFilename, identity } satisfies ModuleCompileRequest,
      { label: `compiling ${debugFilename}`, onStart: hooks?.onStart },
    );
}
