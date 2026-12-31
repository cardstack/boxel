import type { HelperIR, ModuleIR, Ref } from '../module-ir/types.ts';
import { baseRealmRRI, namesRealmModule } from '../realm-prefixes.ts';
import type { ModuleSource } from '../translator/helpers.ts';
import {
  canonical,
  ClassGraph,
  ResolutionFailure,
  type Lineage,
  type Target,
} from './class-graph.ts';
import { interpolatedHelper } from './formula-reasons.ts';
import { isDefinition } from './reasons.ts';
import type { ResolverContext } from './types.ts';

// What a name a module imports leads to, through any re-exports.
export type ImportedTarget =
  // `end` is where the chain of classes it extends stops.
  | { kind: 'class'; isDefinition: boolean; end: Lineage['end'] }
  // `moduleURL` is the module that declares it.
  | { kind: 'helper'; moduleURL: string; helper: HelperIR }
  | { kind: 'base-def' }
  // Anything else a realm's module declares, such as a function.
  | { kind: 'other' }
  | { kind: 'non-realm' };

// The targets that could be looked up, by `importedKey`. Plain data, so it can
// be sent to a lint thread.
export type ImportedTargets = Record<string, ImportedTarget>;

export type ImportedRef = Exclude<Ref, { kind: 'local' }>;

export function importedKey(ref: ImportedRef): string {
  return `${ref.specifier} ${importedName(ref)}`;
}

export function importedName(ref: ImportedRef): string {
  return ref.kind === 'import' ? ref.imported : ref.member;
}

// What an import leads to, as far as is known: a package's or the host's is
// known without a lookup. Undefined when only a lookup that wasn't made, or
// failed, can tell.
export function importedTarget(
  ref: ImportedRef,
  targets: ImportedTargets,
): ImportedTarget | undefined {
  return namesRealmModule(ref.specifier)
    ? targets[importedKey(ref)]
    : { kind: 'non-realm' };
}

// How many imports are followed at once. A lookup that is given up on has no
// more reads than these under way.
const MAX_FOLLOWED_AT_ONCE = 8;

// Follows each import a module's definitions depend on, as the resolver does.
// One that can't be followed is left out: a module on the way is missing,
// can't be read or doesn't parse, or doesn't export the name.
export async function importedTargets(
  module: ModuleSource,
  lookupModule: ResolverContext['lookupModule'],
): Promise<ImportedTargets> {
  let { ir } = module;
  let graph = new ClassGraph(
    { lookupModule, lookupIconModuleIR: async () => 'missing' },
    module,
  );
  let targets: ImportedTargets = {};
  // Each follower takes the next import from the one iterator.
  let refs = refsToLookUp(ir).values();
  let follow = async () => {
    for (let ref of refs) {
      try {
        let target = await describe(await graph.resolve(ref, ir), graph);
        if (target) {
          targets[importedKey(ref)] = target;
        }
      } catch (error) {
        if (!(error instanceof ResolutionFailure)) {
          throw error;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: MAX_FOLLOWED_AT_ONCE }, follow));
  return targets;
}

async function describe(
  target: Target,
  graph: ClassGraph,
): Promise<ImportedTarget | undefined> {
  if (target.kind === 'class') {
    let lineage = await graph.lineage(target);
    if (lineage.classes.some(({ cls }) => graph.isBuilt(cls))) {
      // A call builds it or a class it extends, so the module that uses it
      // reports the `class-factory`: the module that builds it has no marker,
      // and one that only extends it may not count its class as a
      // definition (ADR 066 §1.10).
      return { kind: 'other' };
    }
    return {
      kind: 'class',
      isDefinition: isDefinition(lineage),
      end: lineage.end,
    };
  }
  if (target.kind !== 'other') {
    return target;
  }
  let { ir, helper } = target;
  if (ir && helper) {
    return { kind: 'helper', moduleURL: ir.moduleURL, helper };
  }
  // It may be a helper with a `${…}` in it, which its own module's lint reports.
  return interpolatedHelper(ir) ? undefined : { kind: 'other' };
}

// Whether a source may import something `importedTargets` looks up, without
// parsing it.
export function mayNeedLookup(source: string): boolean {
  return (
    /\bwith\s*\(/.test(source) ||
    [...source.matchAll(/\bfrom\s*(['"])(.+?)\1/g)].some(
      ([, , specifier]) =>
        namesRealmModule(specifier) && !isBaseRealmModule(specifier),
    )
  );
}

export function refsToLookUp(ir: ModuleIR): ImportedRef[] {
  let refs = new Map<string, ImportedRef>();
  let add = (ref: ClassRef | undefined, isHelper: boolean) => {
    if (
      ref &&
      ref.kind !== 'unread' &&
      ref.kind !== 'local' &&
      namesRealmModule(ref.specifier) &&
      // Nearly every definition builds on the base realm's classes, and those
      // are definitions Node can read.
      (isHelper || !isBaseRealmModule(ref.specifier))
    ) {
      refs.set(importedKey(ref), ref);
    }
  };
  for (let { extends: parent, fields } of ir.classes) {
    add(parent, false);
    for (let { type, options } of fields) {
      add(type, false);
      let { computeVia } = options;
      if (computeVia && 'with' in computeVia) {
        add(computeVia.as, false);
        Object.values(computeVia.with).forEach((ref) => add(ref, true));
      }
    }
  }
  return [...refs.values()];
}

type ClassRef = ModuleIR['classes'][number]['extends'];

function isBaseRealmModule(specifier: string): boolean {
  return canonical(specifier).startsWith(baseRealmRRI);
}
