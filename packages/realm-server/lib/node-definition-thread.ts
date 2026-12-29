// Entry point of a Node definition thread (`node-definition-pool.ts`). It
// parses a module into its IR, or resolves a module's definitions, asking the
// main thread for each module the resolve reaches.
import { lowerOperationDeclarations } from '@cardstack/runtime-common/card-operations';
import { resolveModuleDefinitions } from '@cardstack/runtime-common/definition-resolver/resolve';
import type {
  LowerOperations,
  ResolverContext,
} from '@cardstack/runtime-common/definition-resolver/types';
import { parseModuleIR } from '@cardstack/runtime-common/module-ir/parse';
import type { ModuleSource } from '@cardstack/runtime-common/translator/helpers';

import { lookupPlatformIconModuleIR } from './platform-icon-modules.ts';
import { serveJobs } from './thread-pool-thread.ts';

export type NodeDefinitionRequest =
  | { parse: { moduleURL: string; source: string } }
  | { resolve: { module: ModuleSource } };

// What a resolve asks the main thread for.
export interface LookupModuleCall {
  lookupModule: string;
}

serveJobs<NodeDefinitionRequest>(async (request, call) => {
  if ('parse' in request) {
    let { moduleURL, source } = request.parse;
    return await parseModuleIR(moduleURL, source);
  }
  return await resolveModuleDefinitions(request.resolve.module, {
    lookupModule: (identifier) =>
      call({
        lookupModule: identifier,
      } satisfies LookupModuleCall) as ReturnType<
        ResolverContext['lookupModule']
      >,
    lookupIconModuleIR: lookupPlatformIconModuleIR,
    lowerOperations: lowerOperationDeclarations as LowerOperations,
  });
});
