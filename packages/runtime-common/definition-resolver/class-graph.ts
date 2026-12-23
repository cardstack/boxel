import type { CodeRef } from '../code-ref.ts';
import type { DefinitionKind } from '../definitions.ts';
import { trimExecutableExtension } from '../executable-extensions.ts';
import type { ClassIR, ModuleIR, Ref } from '../module-ir/types.ts';
import {
  resolveRRIReference,
  rri,
  type RealmResourceIdentifier,
} from '../realm-identifiers.ts';
import {
  baseRealmAliasURL,
  baseRealmRRI,
  PREFIX_REALM_PREFIXES,
} from '../realm-prefixes.ts';
import type { ResolutionError, ResolverContext } from './types.ts';

const CARD_API = `${baseRealmRRI}card-api`;

// The base classes that decide which family a definition belongs to.
const FAMILY_ROOTS: Record<string, DefinitionKind> = {
  CardDef: 'card-def',
  FileDef: 'file-def',
  FieldDef: 'field-def',
};

// A class in the module that declares it.
export interface ClassNode {
  ir: ModuleIR;
  cls: ClassIR;
}

// What a reference names.
export type Target =
  | ({ kind: 'class' } & ClassNode)
  // `BaseDef`, which every definition extends. It extends nothing, so the
  // IR doesn't record it.
  | { kind: 'base-def' }
  // Something the module declares that the IR holds no class for: a function,
  // a value, a class that extends nothing, or a class a function built.
  | { kind: 'other' }
  // An import from a package or the host.
  | { kind: 'non-realm' };

// A class and everything it extends, nearest first.
export interface Lineage {
  classes: ClassNode[];
  // Where the chain stops: at `BaseDef`, at an `extends` the parser couldn't
  // read, or at a target that isn't a class in a realm.
  end: 'base-def' | 'unread' | 'other' | 'non-realm';
}

export class ResolutionFailure extends Error {
  error: ResolutionError;
  constructor(module: RealmResourceIdentifier, message: string) {
    super(message);
    this.error = { module, message };
  }
}

// The canonical identifier of a module, as a code ref names it.
export function moduleOf(ir: ModuleIR): RealmResourceIdentifier {
  return canonical(ir.moduleURL);
}

function canonical(identifier: string): RealmResourceIdentifier {
  return trimExecutableExtension(
    rri(
      identifier.startsWith(baseRealmAliasURL)
        ? baseRealmRRI + identifier.slice(baseRealmAliasURL.length)
        : identifier,
    ),
  );
}

export function inBaseRealm(ir: ModuleIR): boolean {
  return moduleOf(ir).startsWith(baseRealmRRI);
}

export const baseDefRef: CodeRef = { module: rri(CARD_API), name: 'BaseDef' };

function isCardAPIClass({ ir, cls }: ClassNode, name: string): boolean {
  return cls.local === name && moduleOf(ir) === CARD_API;
}

const RELATIVE = /^\.{0,2}\//;

// Whether a module specifier may name a module a realm serves, rather than a
// package or a host module.
export function namesRealmModule(specifier: string): boolean {
  return (
    RELATIVE.test(specifier) ||
    /^https?:\/\//.test(specifier) ||
    PREFIX_REALM_PREFIXES.some((prefix) => specifier.startsWith(prefix))
  );
}

export function isCardAPISpecifier(specifier: string): boolean {
  return canonical(specifier) === CARD_API;
}

// A module specifier as an absolute identifier, or undefined when it names a
// package or a host module rather than one a realm serves.
function realmModule(
  specifier: string,
  ir: ModuleIR,
): RealmResourceIdentifier | undefined {
  let absolute;
  if (RELATIVE.test(specifier)) {
    absolute = resolveRRIReference(specifier, rri(ir.moduleURL));
  } else if (namesRealmModule(specifier)) {
    absolute = specifier;
  }
  return absolute === undefined ? undefined : canonical(absolute);
}

// Follows references between classes across modules, through their IRs. It
// goes one class at a time, so modules that import each other, as cards that
// link to each other do, are no trouble: only `extends` has to end.
export class ClassGraph {
  #lookup: ResolverContext['lookupModuleIR'];
  #modules = new Map<string, Promise<ModuleIR | 'missing' | 'non-realm'>>();
  #lineages = new Map<ClassIR, Promise<Lineage>>();

  constructor(root: ModuleIR, lookup: ResolverContext['lookupModuleIR']) {
    this.#lookup = lookup;
    this.#modules.set(moduleOf(root), Promise.resolve(root));
  }

  // The module a specifier names, or undefined when no realm serves it.
  async #import(
    specifier: string,
    from: ModuleIR,
  ): Promise<ModuleIR | undefined> {
    let identifier = realmModule(specifier, from);
    if (identifier === undefined) {
      return undefined;
    }
    return await this.#module(identifier, `imported by ${moduleOf(from)}`);
  }

  async #module(
    identifier: RealmResourceIdentifier,
    why: string,
  ): Promise<ModuleIR | undefined> {
    let pending = this.#modules.get(identifier);
    if (!pending) {
      pending = this.#lookup(identifier);
      this.#modules.set(identifier, pending);
    }
    let ir = await pending;
    if (ir === 'non-realm') {
      return undefined;
    }
    if (ir === 'missing') {
      throw new ResolutionFailure(
        identifier,
        `${identifier}, ${why}, does not exist`,
      );
    }
    assertParsed(ir);
    return ir;
  }

  // What a reference written in `from` names.
  async resolve(ref: Ref, from: ModuleIR): Promise<Target> {
    if (ref.kind === 'local') {
      return localTarget(ref.name, from);
    }
    let ir = await this.#import(ref.specifier, from);
    if (!ir) {
      return { kind: 'non-realm' };
    }
    return await this.resolveExport(
      ir,
      ref.kind === 'import' ? ref.imported : ref.member,
    );
  }

  async resolveCodeRef(ref: {
    module: RealmResourceIdentifier;
    name: string;
  }): Promise<Target> {
    let ir = await this.#module(canonical(ref.module), 'named by a code ref');
    return ir ? await this.resolveExport(ir, ref.name) : { kind: 'non-realm' };
  }

  // What a module exports under a name, followed through re-exports to where
  // it is declared.
  async resolveExport(ir: ModuleIR, name: string): Promise<Target> {
    let target = await this.findExport(ir, name);
    if (!target) {
      throw new ResolutionFailure(
        moduleOf(ir),
        `${moduleOf(ir)} does not export ${name}`,
      );
    }
    return target;
  }

  // As `resolveExport`, but undefined when nothing the export leads to has a
  // value: a re-exported interface, say, which only the module declaring it
  // can tell from a class.
  async findExport(
    ir: ModuleIR,
    name: string,
    // `module name` pairs being followed, so re-exports that lead back to
    // themselves stop.
    visited = new Set<string>(),
  ): Promise<Target | undefined> {
    let key = `${moduleOf(ir)} ${name}`;
    if (visited.has(key)) {
      return undefined;
    }
    visited.add(key);
    let entry = ir.exports.find((e) => e.exported === name && name !== '*');
    if (entry) {
      let from: { specifier: string; imported: string } | undefined;
      if ('from' in entry) {
        from = entry.from;
      } else {
        // `import { A } from './a'; export { A }` re-exports it too.
        let { local } = entry;
        from = ir.imports.find((binding) => binding.local === local);
        if (!from) {
          return localTarget(local, ir);
        }
      }
      if (from.imported === '*') {
        return { kind: 'other' };
      }
      let source = await this.#import(from.specifier, ir);
      return source
        ? await this.findExport(source, from.imported, visited)
        : { kind: 'non-realm' };
    }
    if (name === 'default') {
      // `export *` leaves out the default export.
      return undefined;
    }
    // When two `export *` hold the name, the loader installs the last one's:
    // it doesn't leave the name out, as a native module namespace does.
    let throughPackage = false;
    for (let star of [...ir.exports].reverse()) {
      if (star.exported !== '*' || !('from' in star)) {
        continue;
      }
      let source = await this.#import(star.from.specifier, ir);
      if (!source) {
        throughPackage = true;
        continue;
      }
      let target = await this.findExport(source, name, visited);
      if (target) {
        return target;
      }
    }
    // A package's names can't be listed, so one re-exported whole may hold it.
    return throughPackage ? { kind: 'non-realm' } : undefined;
  }

  // Every name a module exports, those of the modules it re-exports whole
  // included. The names of a re-exported package can't be known, and none of
  // them is a definition.
  async exportedNames(
    ir: ModuleIR,
    visited = new Set<string>(),
  ): Promise<Set<string>> {
    let names = new Set<string>();
    if (visited.has(moduleOf(ir))) {
      return names;
    }
    visited.add(moduleOf(ir));
    for (let entry of ir.exports) {
      if (entry.exported !== '*') {
        names.add(entry.exported);
      } else if ('from' in entry) {
        let source = await this.#import(entry.from.specifier, ir);
        if (source) {
          for (let name of await this.exportedNames(source, visited)) {
            if (name !== 'default') {
              names.add(name);
            }
          }
        }
      }
    }
    return names;
  }

  async lineage(node: ClassNode): Promise<Lineage> {
    let lineage = this.#lineages.get(node.cls);
    if (!lineage) {
      lineage = this.#walk(node);
      this.#lineages.set(node.cls, lineage);
    }
    return await lineage;
  }

  async #walk(node: ClassNode): Promise<Lineage> {
    let classes: ClassNode[] = [];
    for (;;) {
      if (classes.some((c) => c.cls === node.cls)) {
        throw new ResolutionFailure(
          moduleOf(node.ir),
          `${node.cls.local} in ${moduleOf(node.ir)} extends itself`,
        );
      }
      classes.push(node);
      let parent = node.cls.extends;
      if (parent.kind === 'unread') {
        return { classes, end: 'unread' };
      }
      let target = await this.resolve(parent, node.ir);
      if (target.kind !== 'class') {
        return { classes, end: target.kind };
      }
      node = target;
    }
  }
}

export function assertParsed(ir: ModuleIR) {
  if (ir.parseError) {
    throw new ResolutionFailure(
      moduleOf(ir),
      `${moduleOf(ir)} does not parse: ${ir.parseError.message}`,
    );
  }
}

function localTarget(local: string, ir: ModuleIR): Target {
  let cls = ir.classes.find((c) => c.local === local);
  if (cls) {
    return { kind: 'class', ir, cls };
  }
  return local === 'BaseDef' && moduleOf(ir) === CARD_API
    ? { kind: 'base-def' }
    : { kind: 'other' };
}

// The name the compiler tags a class with, which is the name its code ref
// carries, or undefined for a class with no identity of its own: one the
// module doesn't export, or an `enumField` without `markDefinition`. The name
// its own declaration exports it under comes first, then the first in source
// order.
export function exportedNameOf({ ir, cls }: ClassNode): string | undefined {
  if (cls.form === 'enumField' && !cls.marked) {
    return undefined;
  }
  return (
    cls.exportedAs ??
    ir.exports.find((e) => 'local' in e && e.local === cls.local)?.exported
  );
}

export function exportedRefOf(node: ClassNode): CodeRef | undefined {
  let name = exportedNameOf(node);
  return name === undefined ? undefined : { module: moduleOf(node.ir), name };
}

// A code ref for each class of a lineage, given the first one's. A class with
// no identity of its own is the ancestor of the one before it.
export function lineageRefs(lineage: Lineage, own: CodeRef): CodeRef[] {
  let refs: CodeRef[] = [own];
  for (let node of lineage.classes.slice(1)) {
    refs.push(
      exportedRefOf(node) ?? {
        type: 'ancestorOf',
        card: refs[refs.length - 1],
      },
    );
  }
  return refs;
}

// The family of a definition, and how many of its classes come before or at
// the family's base class. A class whose chain can't be followed to one is a
// `field-def`, as every definition that is neither a card nor a file is.
export function familyOf(lineage: Lineage): {
  type: DefinitionKind;
  depth: number | undefined;
} {
  for (let [i, node] of lineage.classes.entries()) {
    for (let [name, type] of Object.entries(FAMILY_ROOTS)) {
      if (isCardAPIClass(node, name)) {
        return { type, depth: i + 1 };
      }
    }
  }
  return { type: 'field-def', depth: undefined };
}
