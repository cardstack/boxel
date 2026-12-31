// Parses modules into their IR, and resolves their definitions, on worker
// threads, for the realm server's Node definition builds (ADR 074 §1.2). A
// parse holds its thread for about 0.8 ms per thousand characters (the
// catalog's 600,000-character automation module, 500 ms), and resolving parses
// again: each formula, and the JavaScript the translator reads, which held the
// main thread for up to 180 ms on the base realm's `command.gts` with every
// module it reaches already parsed.
//
// `parseModule` and `resolveModule` are the options `RealmModules` and
// `NodeDefinitions` take. The IR cache in `RealmModules` sits in front of
// `parseModule`, so a module is parsed once. A resolve asks the main thread
// for each module it reaches, which reads it as `RealmModules` does, and
// parses one the cache lacks on the thread that asked, beside the waiting
// resolve (`runHere` in `thread-pool.ts`): with every thread held by a
// resolve, a parse in the queue would never start. A resolve reads the
// platform's icons itself.
//
// `thread-pool.ts` says how threads start, queue, fail and exit. Timeouts and
// deaths are logged on `node-definitions`, and `takeStats` gives the health
// line the pool's state and its queue since the last take.

import type { ResolverContext } from '@cardstack/runtime-common/definition-resolver/types';
import type { ResolvedModule } from '@cardstack/runtime-common/definition-resolver/types';
import type { ModuleIR } from '@cardstack/runtime-common/module-ir/types';
import type {
  ModuleParser,
  ModuleResolver,
} from '@cardstack/runtime-common/node-definitions/build-entry';

import type {
  LookupModuleCall,
  NodeDefinitionRequest,
} from './node-definition-thread.ts';
import { ThreadPool, type ThreadPoolOptions } from './thread-pool.ts';

export const NODE_DEFINITION_POOL_DEFAULT_THREADS = 2;

// A resolve's time includes reading every module it reaches from its realm,
// so this is far above the second or so a parse or resolve of the largest
// catalog module takes on its thread.
export const NODE_DEFINITION_TIME_LIMIT_MS = 120_000;

export const NODE_DEFINITION_THREAD_IDLE_MS = 120_000;

// A parse builds a Babel AST about as large as a compile's.
export const NODE_DEFINITION_THREAD_HEAP_LIMIT_MB = 2048;

export class NodeDefinitionPool extends ThreadPool {
  constructor({
    threads = NODE_DEFINITION_POOL_DEFAULT_THREADS,
    timeLimitMs = NODE_DEFINITION_TIME_LIMIT_MS,
    idleMs = NODE_DEFINITION_THREAD_IDLE_MS,
    heapLimitMb = NODE_DEFINITION_THREAD_HEAP_LIMIT_MB,
  }: ThreadPoolOptions = {}) {
    super(
      new URL('./node-definition-thread.ts', import.meta.url),
      {
        thread: 'definition thread',
        pool: 'Node definition pool',
        logChannel: 'node-definitions',
      },
      { threads, timeLimitMs, idleMs, heapLimitMb },
    );
  }

  parseModule: ModuleParser = (moduleURL, source) =>
    this.run<ModuleIR>(parseRequest(moduleURL, source), {
      label: `parsing ${moduleURL}`,
    });

  resolveModule: ModuleResolver = (module, lookupModule) =>
    this.run<ResolvedModule>(
      { resolve: { module } } satisfies NodeDefinitionRequest,
      {
        label: `resolving ${module.ir.moduleURL}`,
        onCall: (call, runHere) =>
          lookupModule(
            (call as LookupModuleCall).lookupModule as Parameters<
              ResolverContext['lookupModule']
            >[0],
            (moduleURL, source) =>
              runHere<ModuleIR>(parseRequest(moduleURL, source), {
                label: `parsing ${moduleURL}`,
              }),
          ),
      },
    );
}

function parseRequest(
  moduleURL: string,
  source: string,
): NodeDefinitionRequest {
  return { parse: { moduleURL, source } };
}
