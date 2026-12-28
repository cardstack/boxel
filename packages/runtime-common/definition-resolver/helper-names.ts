import type { ModuleIR, Ref } from '../module-ir/types.ts';
import type { ModuleSource } from '../translator/helpers.ts';
import { ClassGraph, ResolutionFailure } from './class-graph.ts';
import type { ResolverContext } from './types.ts';

// The `def` name of each helper a module imports for `bxl.with`, by
// `importedHelperKey`. Plain data, so it can be sent to a lint thread.
export type ImportedHelperNames = Record<string, string>;

type ImportedRef = Exclude<Ref, { kind: 'local' }>;

export function importedHelperKey(ref: ImportedRef): string {
  let name = ref.kind === 'import' ? ref.imported : ref.member;
  return `${ref.specifier} ${name}`;
}

// Follows each helper a module's formulas import to the literal that declares
// it, as the resolver does, through any re-exports. One that can't be followed
// is left out: the module that declares it is missing, doesn't parse or
// exports no such helper. So is one exported under another name than its `def`,
// whose `helper-name-mismatch` belongs to the module that declares it.
export async function importedHelperNames(
  module: ModuleSource,
  lookupModule: ResolverContext['lookupModule'],
): Promise<ImportedHelperNames> {
  let { ir } = module;
  let graph = new ClassGraph(
    { lookupModule, lookupIconModuleIR: async () => 'missing' },
    module,
  );
  let names: ImportedHelperNames = {};
  for (let ref of importedHelpers(ir)) {
    try {
      let target = await graph.resolve(ref, ir);
      let helper = target.kind === 'other' ? target.helper : undefined;
      if (helper && helper.exported === helper.defName) {
        names[importedHelperKey(ref)] = helper.defName;
      }
    } catch (error) {
      if (!(error instanceof ResolutionFailure)) {
        throw error;
      }
    }
  }
  return names;
}

export function importedHelpers(ir: ModuleIR): ImportedRef[] {
  return ir.classes
    .flatMap(({ fields }) => fields)
    .flatMap(({ options: { computeVia } }) =>
      computeVia && 'with' in computeVia ? Object.values(computeVia.with) : [],
    )
    .filter((ref) => ref.kind !== 'local');
}
