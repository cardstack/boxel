import { analyzeBxlFormula } from '@cardstack/bxl';

import type {
  ClassIR,
  HelperIR,
  ModuleIR,
  Span,
  Unread,
} from '../module-ir/types.ts';
import { isSerializerName } from '../serializers/names.ts';
import { isCardAPISpecifier, namesRealmModule } from './class-graph.ts';
import { importedHelperKey, type ImportedHelperNames } from './helper-names.ts';
import { contains, hasDefinitionMembers } from './reasons.ts';

// The markers of a module that may belong to a card or field definition, for a
// caller that has only that module, such as lint. The parser marks every class
// it can't read, but a component, a command or an error is no definition, and
// the supported syntax doesn't govern it (ADR 066 §1.1). A marker in one is
// left out. A class whose parent is imported from another realm module may be a
// definition, so its markers are kept.
export function definitionMarkers(ir: ModuleIR): Unread[] {
  let reached = definitionClasses(ir);
  return ir.unread.filter((marker) => {
    let holders = ir.classes.filter((cls) => contains(cls.span, marker.span));
    return (
      marker.reason === 'platform-name-not-static' ||
      holders.length === 0 ||
      holders.some((cls) => reached.has(cls))
    );
  });
}

// A form the parser reads and the resolver rejects, with what a message about
// it says.
export type DefinitionProblem =
  // `span` is the helper's literal.
  | {
      code: 'helper-name-mismatch';
      span: Span;
      exported: string;
      defName: string;
    }
  // `span` is the class.
  | { code: 'unknown-serializer'; span: Span; name: string }
  // `span` is the formula.
  | { code: 'with-key-mismatch'; span: Span; key: string; defName: string };

// The names in a module that the resolver would reject, for the same caller.
// `imported` has the `def` name of each imported helper the caller could look
// up. A key for any other imported helper isn't checked.
export function definitionProblems(
  ir: ModuleIR,
  imported: ImportedHelperNames = {},
): DefinitionProblem[] {
  let problems: DefinitionProblem[] = [];
  for (let helper of ir.helpers) {
    let { exported, defName, span } = helper;
    if (exported !== defName && holdsOneDef(helper)) {
      problems.push({ code: 'helper-name-mismatch', span, exported, defName });
    }
  }
  for (let { serializerName, fields, span } of definitionClasses(ir)) {
    if (
      typeof serializerName === 'string' &&
      !isSerializerName(serializerName)
    ) {
      problems.push({
        code: 'unknown-serializer',
        span,
        name: serializerName,
      });
    }
    for (let { options } of fields) {
      let { computeVia } = options;
      if (!computeVia || !('with' in computeVia)) {
        continue;
      }
      for (let [key, ref] of Object.entries(computeVia.with)) {
        let defName =
          ref.kind === 'local'
            ? localDefName(ref.name, ir)
            : imported[importedHelperKey(ref)];
        if (defName !== undefined && defName !== key) {
          problems.push({
            code: 'with-key-mismatch',
            span: computeVia.span,
            key,
            defName,
          });
        }
      }
    }
  }
  return problems;
}

// Undefined for a helper with no export of its `def` name, whose own
// `helper-name-mismatch` is reported in this module already.
function localDefName(local: string, ir: ModuleIR): string | undefined {
  return ir.helpers.find(
    ({ exported, defName }) =>
      exported === defName &&
      ir.exports.some(
        (e) => 'local' in e && e.local === local && e.exported === exported,
      ),
  )?.defName;
}

// Whether an exported literal can be a helper. It can also be a whole formula
// that starts with a `def` of its own, whose export may have any name. Passing
// one to `bxl.with` is a `helper-not-one-def`, whatever its name.
export function holdsOneDef({ defName, mode, source }: HelperIR): boolean {
  let { violations } = analyzeBxlFormula({
    mode: 'jq',
    source: '.',
    with: { [defName]: { mode, source } },
  });
  return !violations.some(({ code }) => code === 'helper-not-one-def');
}

// The module's classes that may be definitions, and those they lead to.
function definitionClasses(ir: ModuleIR): Set<ClassIR> {
  let byName = new Map(ir.classes.map((cls) => [cls.local, cls]));
  let reached = new Set<ClassIR>();
  let reach = (cls: ClassIR | undefined) => {
    if (!cls || reached.has(cls)) {
      return;
    }
    reached.add(cls);
    // What a definition extends or uses as a type is held to the syntax too.
    for (let ref of [
      cls.extends,
      ...cls.fields.flatMap(({ type, options: { computeVia } }) => [
        type,
        ...(computeVia && 'as' in computeVia && computeVia.as
          ? [computeVia.as]
          : []),
      ]),
    ]) {
      if (ref.kind === 'local') {
        reach(byName.get(ref.name));
      }
    }
  };
  for (let cls of ir.classes) {
    if (mayBeDefinition(cls, ir, byName)) {
      reach(cls);
    }
  }
  return reached;
}

function mayBeDefinition(
  cls: ClassIR,
  ir: ModuleIR,
  byName: Map<string, ClassIR>,
): boolean {
  let lineage: ClassIR[] = [];
  let next: ClassIR | undefined = cls;
  let end: 'unread' | 'other' | 'non-realm' = 'other';
  while (next && !lineage.includes(next)) {
    lineage.push(next);
    let parent: ClassIR['extends'] = next.extends;
    next = undefined;
    if (parent.kind === 'local') {
      next = byName.get(parent.name);
    } else if (parent.kind === 'unread') {
      end = 'unread';
    } else {
      let name = parent.kind === 'import' ? parent.imported : parent.member;
      if (
        namesRealmModule(parent.specifier) &&
        // The one class of the card API that cards extend and isn't a
        // definition: what their templates' components extend.
        !(name === 'Component' && isCardAPISpecifier(parent.specifier))
      ) {
        return true;
      }
      end = 'non-realm';
    }
  }
  return lineage.some((c) => hasDefinitionMembers({ ir, cls: c }, end));
}
