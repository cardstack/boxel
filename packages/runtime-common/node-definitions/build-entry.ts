import type { CodeRef } from '../code-ref.ts';
import type { DefinitionBuildResult } from '../definition-builder.ts';
import { resolveModuleDefinitions } from '../definition-resolver/resolve.ts';
import type {
  LowerOperations,
  ResolvedDefinition,
} from '../definition-resolver/types.ts';
import { trimExecutableExtension } from '../executable-extensions.ts';
import type { ModuleIR } from '../module-ir/types.ts';
import type { RealmResourceIdentifier } from '../realm-identifiers.ts';

// What a Node build stores for a module: this file shapes the entry, so
// `indexer_version` hashes it, and everything it needs from outside the hash
// (reading modules, spelling URLs and keys) is handed in.

// A module that couldn't be read, for a reason that doesn't say whether it
// exists.
export class ModuleReadError extends Error {
  status: number;
  constructor(message: string, status: number, opts?: { cause?: unknown }) {
    super(message, opts);
    this.name = 'ModuleReadError';
    this.status = status;
  }
}

export interface BuildEntryContext {
  // The module's IR, or why there is none.
  readModule(
    identifier: RealmResourceIdentifier,
  ): Promise<ModuleIR | 'missing' | 'non-realm'>;
  // A module's URL without its extension, spelled as the definition cache
  // records a dep.
  depFor(identifier: RealmResourceIdentifier): string;
  // The internal key a `types` list and an entry's `definitions` use.
  keyFor(ref: CodeRef): string;
  lowerOperations: LowerOperations;
}

// Builds the entry of the module at `moduleURL`, whose canonical identifier is
// `identifier`. Its deps are the modules its definitions reach, one that
// doesn't exist included, so that creating it rebuilds the entry.
//
// An import that is missing or doesn't parse fails the whole module, as it
// does when a tab loads it.
export async function buildDefinitionEntry(
  moduleURL: string,
  identifier: RealmResourceIdentifier,
  { readModule, depFor, keyFor, lowerOperations }: BuildEntryContext,
): Promise<DefinitionBuildResult> {
  let self = depFor(identifier);
  let reached = new Map<string, ModuleIR | 'missing' | undefined>();
  let deps = () => [...reached.keys()].filter((dep) => dep !== self);
  let errorEntry = (
    message: string,
    status: number,
    errorDeps = deps(),
  ): DefinitionBuildResult => ({
    status: 'error',
    definitions: {},
    deps: errorDeps,
    error: {
      type: 'module-error',
      error: {
        message: `encountered error building definitions of module "${moduleURL}": ${message}`,
        status,
        deps: errorDeps,
        additionalErrors: null,
      },
    },
  });

  try {
    let ir = await readModule(identifier);
    if (ir === 'missing' || ir === 'non-realm') {
      // Naming only the module itself is what tells the lookup that this
      // candidate URL doesn't exist, rather than something it imports.
      return errorEntry('it does not exist', 404, [self]);
    }
    reached.set(self, ir);
    let resolved = await resolveModuleDefinitions(ir, {
      async lookupModuleIR(imported) {
        let dep = depFor(imported);
        // Recorded before the read, so that a read that fails is a dep too.
        reached.set(dep, undefined);
        let found = await readModule(imported);
        if (found === 'non-realm') {
          reached.delete(dep);
        } else {
          reached.set(dep, found);
        }
        return found;
      },
      lowerOperations,
    });
    let error =
      'error' in resolved
        ? resolved.error
        : Object.values(resolved.definitions).flatMap((entry) =>
            'error' in entry ? [entry.error] : [],
          )[0];
    if (error) {
      let culprit = reached.get(depFor(error.module));
      let status =
        culprit === 'missing' ? 404 : culprit?.parseError ? 406 : 500;
      return errorEntry(error.message, status);
    }
    let definitions: DefinitionBuildResult['definitions'] = {};
    if ('definitions' in resolved) {
      for (let [name, entry] of Object.entries(resolved.definitions)) {
        if ('definition' in entry) {
          definitions[
            keyFor({ module: trimExecutableExtension(identifier), name })
          ] = {
            type: 'definition',
            definition: entry.definition,
            moduleURL: trimExecutableExtension(moduleURL),
            types: typesOf(entry.definition).map(keyFor),
          };
        }
      }
    }
    return { status: 'ready', definitions, deps: deps() };
  } catch (error) {
    if (error instanceof ModuleReadError) {
      return errorEntry(error.message, error.status);
    }
    throw error;
  }
}

// The adoption chain recorded beside a definition, from the type itself to the
// root of its family. Only a card and a file have a URL to filter on, so any
// other definition records none.
function typesOf({ type, codeRef, extends: ancestors }: ResolvedDefinition) {
  return type === 'card-def' || type === 'file-def'
    ? [codeRef, ...ancestors]
    : [];
}
