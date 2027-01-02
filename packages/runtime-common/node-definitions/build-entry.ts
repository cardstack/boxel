import type { CodeRef } from '../code-ref.ts';
import type { DefinitionBuildResult } from '../definition-builder.ts';
import type {
  ResolutionError,
  ResolvedDefinition,
  ResolvedModule,
  ResolverContext,
} from '../definition-resolver/types.ts';
import {
  executableExtensions,
  hasExecutableExtension,
  trimExecutableExtension,
} from '../executable-extensions.ts';
import type { ModuleIR } from '../module-ir/types.ts';
import type { RealmResourceIdentifier } from '../realm-identifiers.ts';
import { isPastLimit } from '../syntax-nesting.ts';
import type { ModuleSource } from '../translator/helpers.ts';
import {
  definitionHash,
  operationsHash,
  sourceHash,
} from './definition-hashes.ts';

// What a Node build stores for a module: this file shapes the entry, so
// `indexer_version` hashes it, and everything it needs from outside the hash
// (fetching files, spelling URLs and keys) is handed in.

// Finds the file that holds a module, as the realm does: a module named with
// its extension is that file, and any other is the first of `dep` (its URL
// without an extension) with each extension that exists. Undefined when there
// is none. Throws when a read doesn't say whether the file exists.
export async function findModuleSource(
  identifier: RealmResourceIdentifier,
  dep: string,
  readFile: (url: string) => Promise<{ content: string } | { status: number }>,
): Promise<{ url: string; source: string } | undefined> {
  let extensions = hasExecutableExtension(identifier)
    ? executableExtensions.filter((ext) => identifier.endsWith(ext))
    : executableExtensions;
  // Each file that isn't there costs a request, so they are made together.
  let reads = extensions.map((extension) => {
    let url = `${dep}${extension}`;
    let read = readFile(url);
    // One after the file that is found isn't waited for.
    read.catch(() => {});
    return { url, read };
  });
  for (let { url, read } of reads) {
    let file = await read;
    if ('content' in file) {
      return { url, source: file.content };
    }
    // The realm redirects a path with no file of its own to the file it
    // stands for, which isn't this module.
    if (file.status !== 404 && file.status >= 400) {
      throw new Error(
        `could not read ${url}: the realm answered ${file.status}`,
      );
    }
  }
  return undefined;
}

// Parses a module's authored source into its IR.
export type ModuleParser = (
  moduleURL: string,
  source: string,
) => Promise<ModuleIR>;

// Reads a module a resolve reaches. A resolve on a thread passes the parser
// that parses on that thread, for a module whose IR isn't cached: the thread
// is waiting for the answer, so it must not wait for a thread of its pool.
export type ModuleLookup = (
  identifier: Parameters<ResolverContext['lookupModule']>[0],
  parseModule?: ModuleParser,
) => ReturnType<ResolverContext['lookupModule']>;

// Resolves a module's definitions, reading the modules it reaches through
// `lookupModule`: `resolveModuleDefinitions`, with the platform's icons and
// operation lowering, in-process or on a thread (ADR 074 §1.6).
export type ModuleResolver = (
  module: ModuleSource,
  lookupModule: ModuleLookup,
) => Promise<ResolvedModule>;

export interface BuildEntryContext {
  // The module's IR and authored source, or why there is none.
  readModule(
    identifier: RealmResourceIdentifier,
    parseModule?: ModuleParser,
  ): Promise<ModuleSource | 'missing' | 'non-realm'>;
  // A module's URL without its extension, spelled as the definition cache
  // records a dep. Undefined for one in a realm this server doesn't know.
  depFor(identifier: ResolutionError['module']): string | undefined;
  // The internal key a `types` list and an entry's `definitions` use.
  keyFor(ref: CodeRef): string;
  // Whether a module is one of the platform's, the base realm's, which a
  // definition's source hash leaves out and its platform hash covers.
  isPlatformModule(dep: string): boolean;
  resolveModule: ModuleResolver;
}

// Builds the entry of the module at `moduleURL`, whose canonical identifier is
// `identifier`. Its deps are the modules its definitions reach, one that
// doesn't exist included, so that creating it rebuilds the entry.
//
// An import that is missing or doesn't parse fails the whole module, as it
// does when a tab loads it. A read that says neither throws, since it says
// nothing about the module.
export async function buildDefinitionEntry(
  moduleURL: string,
  identifier: RealmResourceIdentifier,
  {
    readModule,
    depFor,
    keyFor,
    isPlatformModule,
    resolveModule,
  }: BuildEntryContext,
): Promise<DefinitionBuildResult> {
  let self = depFor(identifier) ?? trimExecutableExtension(moduleURL);
  let reached = new Map<string, ModuleIR | 'missing'>();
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

  let module = await readModule(identifier);
  if (module === 'missing' || module === 'non-realm') {
    // Naming only the module itself is what tells the lookup that this
    // candidate URL doesn't exist, rather than something it imports.
    return errorEntry('it does not exist', 404, [self]);
  }
  reached.set(self, module.ir);
  let resolved = await resolveModule(module, async (imported, parseModule) => {
    let dep = depFor(imported);
    if (dep === undefined) {
      return 'non-realm';
    }
    let found = await readModule(imported, parseModule);
    if (found !== 'non-realm') {
      reached.set(dep, found === 'missing' ? found : found.ir);
    }
    return found;
  });
  let error =
    'error' in resolved
      ? resolved.error
      : Object.values(resolved.definitions).flatMap((entry) =>
          'error' in entry ? [entry.error] : [],
        )[0];
  if (error) {
    // A platform icon's module is never among those reached, so one that is
    // missing is a 500. A 404 that names no dep would tell the lookup that
    // the module being built doesn't exist.
    let culprit = reached.get(depFor(error.module) ?? '');
    return errorEntry(error.message, failureStatus(culprit));
  }
  // Every definition of the module is built from all it reached, so each
  // records the same sources: the realms' in one hash, and the base realm's,
  // which change only with a deploy, in another.
  let hashOf = (platform: boolean) =>
    sourceHash(
      new Map(
        [...reached]
          .filter(([dep]) => isPlatformModule(dep) === platform)
          .map(([dep, ir]) => [dep, ir === 'missing' ? ir : ir.contentHash]),
      ),
    );
  let sources = hashOf(false);
  let platformSources = hashOf(true);
  let definitions: DefinitionBuildResult['definitions'] = {};
  if ('definitions' in resolved) {
    for (let [name, entry] of Object.entries(resolved.definitions)) {
      if ('definition' in entry) {
        let types = typesOf(entry.definition).map(keyFor);
        definitions[
          keyFor({ module: trimExecutableExtension(identifier), name })
        ] = {
          type: 'definition',
          definition: entry.definition,
          moduleURL: trimExecutableExtension(moduleURL),
          types,
          sourceHash: sources,
          platformHash: platformSources,
          definitionHash: definitionHash(entry.definition, types),
          operationsHash: operationsHash(entry.definition),
        };
      }
    }
  }
  return { status: 'ready', definitions, deps: deps() };
}

// The status of the error a definition gets for what was found at the module at
// fault.
export function failureStatus(culprit: ModuleIR | 'missing' | undefined) {
  if (culprit === 'missing') {
    return 404;
  }
  if (!culprit?.parseError) {
    return 500;
  }
  return isPastLimit(culprit) ? PAST_LIMIT_STATUS : 406;
}

// The status of the error of a module that only a limit of the parser's keeps
// Node from building.
export const PAST_LIMIT_STATUS = 413;

// The adoption chain recorded beside a definition, from the type itself to the
// root of its family. Only a card and a file have a URL to filter on, so any
// other definition records none.
function typesOf({ type, codeRef, extends: ancestors }: ResolvedDefinition) {
  return type === 'card-def' || type === 'file-def'
    ? [codeRef, ...ancestors]
    : [];
}
