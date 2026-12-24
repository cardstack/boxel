import type { ClassIR, ModuleIR, Unread } from '../module-ir/types.ts';
import { isCardAPISpecifier, namesRealmModule } from './class-graph.ts';
import { contains, hasDefinitionMembers } from './reasons.ts';

// The markers of a module that may belong to a card or field definition, for a
// caller that has only that module, such as lint. The parser marks every class
// it can't read, but a component, a command or an error is no definition, and
// the supported syntax doesn't govern it (ADR 066 §1.1). A marker in one is
// left out. A class whose parent is imported from another realm module may be a
// definition, so its markers are kept.
export function definitionMarkers(ir: ModuleIR): Unread[] {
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
  return ir.unread.filter((marker) => {
    let holders = ir.classes.filter((cls) => contains(cls.span, marker.span));
    return (
      marker.reason === 'platform-name-not-static' ||
      holders.length === 0 ||
      holders.some((cls) => reached.has(cls))
    );
  });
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
