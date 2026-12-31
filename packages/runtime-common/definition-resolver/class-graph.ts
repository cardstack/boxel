import type { CodeRef } from '../code-ref.ts';
import type { DefinitionKind } from '../definitions.ts';
import { trimExecutableExtension } from '../executable-extensions.ts';
import type {
  ClassIR,
  FieldIR,
  HelperIR,
  ModuleIR,
  Ref,
} from '../module-ir/types.ts';
import {
  resolveRRIReference,
  rri,
  type RealmResourceIdentifier,
} from '../realm-identifiers.ts';
import {
  baseRealmAliasURL,
  baseRealmRRI,
  namesRealmModule,
} from '../realm-prefixes.ts';
import { isPastLimit } from '../syntax-nesting.ts';
import type { ModuleSource } from '../translator/helpers.ts';
import type {
  PlatformIconSpecifier,
  ResolutionError,
  ResolverContext,
} from './types.ts';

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
  // a value, a class that extends nothing, a class a function built, or
  // anything a module past a limit of the parser's exports. `ir` is the module
  // that declares it, and `helper` is set for a BXL helper.
  | { kind: 'other'; ir?: ModuleIR; helper?: HelperIR }
  // An import from a package or the host.
  | { kind: 'non-realm' };

// A class and everything it extends, nearest first.
export interface Lineage {
  classes: ClassNode[];
  // Where the chain stops: at `BaseDef`, at an `extends` the parser couldn't
  // read, or at a target that isn't a class in a realm.
  end: 'base-def' | 'unread' | 'other' | 'non-realm';
}

// A field as a class has it: the nearest declaration of its name.
export interface ResolvedField {
  field: FieldIR;
  // The place in the lineage of the class that declares it.
  owner: number;
  // Undefined when the type is a marker.
  type?: FieldType;
}

export interface FieldType {
  // `missing-export` is for a thunk, as in `linksTo(() => Gone)`, that names
  // something the module it is imported from doesn't export.
  target: Target | { kind: 'missing-export' };
  // Set for a class.
  lineage?: Lineage;
}

export class ResolutionFailure extends Error {
  error: ResolutionError;
  constructor(module: ResolutionError['module'], message: string) {
    super(message);
    this.error = { module, message };
  }
}

// A module that was read doesn't export the name asked of it.
class MissingExport extends ResolutionFailure {}

// All that is needed of a module to say which one it is.
export type ModuleAddress = Pick<ModuleIR, 'moduleURL'>;

// The canonical identifier of a module, as a code ref names it.
export function moduleOf(ir: ModuleAddress): RealmResourceIdentifier {
  return canonical(ir.moduleURL);
}

export function canonical(identifier: string): RealmResourceIdentifier {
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
export const cardDefRef = { module: rri(CARD_API), name: 'CardDef' };

function isCardAPIClass({ ir, cls }: ClassNode, name: string): boolean {
  return cls.local === name && moduleOf(ir) === CARD_API;
}

const RELATIVE = /^(\.{0,2}\/|\.{1,2}$)/;

export function isCardAPISpecifier(specifier: string): boolean {
  return canonical(specifier) === CARD_API;
}

// The platform's icon modules, and the index that re-exports `boxel-ui`'s. No
// realm serves them, so they hold no definitions, but an icon's markup is read
// from them (ADR 066 §1.4). A name that isn't a plain one never gets this far,
// so none leads out of the packages' icon directories.
const PLATFORM_ICON_MODULE =
  /^@cardstack\/(boxel-icons\/[\w-]+|boxel-ui\/icons(\/[\w-]+)?)$/;
// Those a realm's module can import. The host serves `boxel-ui`'s icons only
// through their index.
const IMPORTABLE_ICON_MODULE =
  /^@cardstack\/(boxel-icons\/[\w-]+|boxel-ui\/icons)$/;

// What the host loads in place of a boxel-icons module that doesn't exist, so
// a card module that imports one still loads, with the 404 icon as the
// module's default export (`makeInstance` in the host's loader service).
const MISSING_BOXEL_ICON = '@cardstack/boxel-icons/error-404';

function isPlatformIcon(module: string): module is PlatformIconSpecifier {
  return PLATFORM_ICON_MODULE.test(module);
}

// Where a name is declared: in the module whose IR this is, under `local`,
// which that module exports as `exported`.
type Declaration =
  | { kind: 'declared'; ir: ModuleIR; local: string; exported: string }
  // A whole module, as `export * as ns` gives, or whatever the module `ir`, past
  // a limit of the parser's, exports.
  | { kind: 'other'; ir?: ModuleIR }
  | { kind: 'non-realm' };

// A module specifier as an absolute identifier, or undefined when it names a
// package or a host module rather than one a realm serves.
export function realmModule(
  specifier: string,
  ir: ModuleAddress,
): RealmResourceIdentifier | undefined {
  let absolute;
  if (RELATIVE.test(specifier)) {
    // A path that ends in a folder names the module beside it, as `..` does
    // `trip.gts` in a module of `trip/Trip/`.
    absolute = resolveRRIReference(specifier, rri(ir.moduleURL)).replace(
      /\/$/,
      '',
    );
  } else if (namesRealmModule(specifier)) {
    absolute = specifier;
  }
  return absolute === undefined ? undefined : canonical(absolute);
}

type ModuleLookups = Pick<
  ResolverContext,
  'lookupModule' | 'lookupIconModuleIR'
>;

// Follows references between classes across modules, through their IRs. It
// goes one class at a time, so modules that import each other, as cards that
// link to each other do, are no trouble: only `extends` has to end.
export class ClassGraph {
  #context: ModuleLookups;
  #modules = new Map<string, Promise<ModuleIR | 'missing' | 'non-realm'>>();
  // The classes `#local` makes for exports a function builds, by module and
  // name, so each is one class however it is reached.
  #built = new Map<string, ClassIR>();
  // The authored source of each realm module read.
  #sources = new Map<string, string>();
  #lineages = new Map<ClassIR, Promise<Lineage>>();
  #fields = new Map<ClassIR, Promise<Map<string, ResolvedField>>>();

  // `known` is the modules the caller has read already.
  constructor(context: ModuleLookups, ...known: ModuleSource[]) {
    this.#context = context;
    for (let { ir, source } of known) {
      this.#modules.set(moduleOf(ir), Promise.resolve(ir));
      this.#sources.set(moduleOf(ir), source);
    }
  }

  // A realm module this graph has read, with its authored source.
  withSource(ir: ModuleIR): ModuleSource {
    return { ir, source: this.#sources.get(moduleOf(ir))! };
  }

  // The module a specifier written in the module at `from` names, or undefined
  // when no realm serves it.
  async importedModule(
    specifier: string,
    from: string,
  ): Promise<ModuleSource | undefined> {
    let ir = await this.#import(specifier, { moduleURL: from }, false);
    return ir && this.withSource(ir);
  }

  // The module a specifier names, or undefined when no realm serves it. The
  // platform's icon modules are found only when following an icon.
  async #import(
    specifier: string,
    from: ModuleAddress,
    forIcon: boolean,
  ): Promise<ModuleIR | undefined> {
    let identifier: ResolutionError['module'] | undefined = realmModule(
      specifier,
      from,
    );
    if (identifier === undefined && forIcon) {
      let icon = trimExecutableExtension(specifier);
      if (isPlatformIcon(icon) && IMPORTABLE_ICON_MODULE.test(icon)) {
        identifier = icon;
      }
    }
    if (identifier === undefined) {
      return undefined;
    }
    return await this.#module(identifier, `imported by ${moduleOf(from)}`);
  }

  async #module(
    identifier: ResolutionError['module'],
    why: string,
  ): Promise<ModuleIR | undefined> {
    let pending = this.#modules.get(identifier);
    if (!pending) {
      pending = isPlatformIcon(identifier)
        ? this.#readIconModule(identifier)
        : this.#readModule(identifier);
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
    if (!isPastLimit(ir)) {
      assertParsed(ir);
    }
    return ir;
  }

  async #readIconModule(
    identifier: PlatformIconSpecifier,
  ): Promise<ModuleIR | 'missing'> {
    let ir = await this.#context.lookupIconModuleIR(identifier);
    if (
      ir === 'missing' &&
      identifier.startsWith('@cardstack/boxel-icons/') &&
      identifier !== MISSING_BOXEL_ICON
    ) {
      return await this.#context.lookupIconModuleIR(MISSING_BOXEL_ICON);
    }
    return ir;
  }

  async #readModule(
    identifier: RealmResourceIdentifier,
  ): Promise<ModuleIR | 'missing' | 'non-realm'> {
    let found = await this.#context.lookupModule(identifier);
    if (typeof found === 'string') {
      return found;
    }
    this.#sources.set(moduleOf(found.ir), found.source);
    return found.ir;
  }

  // What a reference written in `from` names.
  async resolve(ref: Ref, from: ModuleIR): Promise<Target> {
    if (ref.kind === 'local') {
      return await this.#local(ref.name, from);
    }
    let ir = await this.#import(ref.specifier, from, false);
    if (!ir) {
      return { kind: 'non-realm' };
    }
    return await this.resolveExport(ir, exportNamedBy(ref));
  }

  // The markup of the icon a class declares itself, or undefined when it
  // declares none or only a render can tell what it is.
  async iconMarkup({ ir, cls }: ClassNode): Promise<string | undefined> {
    let { icon } = cls;
    if (!icon) {
      return undefined;
    }
    if (!('kind' in icon)) {
      return ir.icons[icon.local];
    }
    if (icon.kind === 'unread' || icon.kind === 'local') {
      return undefined;
    }
    let source = await this.#import(icon.specifier, ir, true);
    if (!source) {
      return undefined;
    }
    let name = exportNamedBy(icon);
    let found = await this.#findDeclaration(source, name, true);
    let module = moduleOf(source);
    if (!found && module.startsWith('@cardstack/boxel-ui/')) {
      // The host shims boxel-ui's icons, and its strict namespace throws for
      // a name the index doesn't export. A boxel-icons module and a realm's
      // module are loaded as any module is, and give undefined.
      throw new ResolutionFailure(module, `${module} does not export ${name}`);
    }
    return found?.kind === 'declared' ? found.ir.icons[found.local] : undefined;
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
      throw new MissingExport(
        moduleOf(ir),
        `${moduleOf(ir)} does not export ${name}`,
      );
    }
    return target;
  }

  // As `resolveExport`, but undefined when nothing the export leads to has a
  // value: a re-exported interface, say, which only the module declaring it
  // can tell from a class.
  async findExport(ir: ModuleIR, name: string): Promise<Target | undefined> {
    let found = await this.#findDeclaration(ir, name, false);
    return found?.kind === 'declared'
      ? await this.#local(found.local, found.ir, found.exported)
      : found;
  }

  // As `localTarget`, but an export that a call to a function builds is a
  // class when that function builds a class: one whose `extends` is a
  // `class-factory` marker, so whatever reaches it is rejected rather than
  // left out (ADR 066 §1.5).
  async #local(local: string, ir: ModuleIR, exported?: string) {
    let target = localTarget(local, ir, exported);
    if (target.kind !== 'other' || target.helper) {
      return target;
    }
    let built = ir.built.find((b) => b.local === local);
    if (!built || !(await this.#isFactory(built.callee, ir))) {
      return target;
    }
    let key = `${moduleOf(ir)} ${local}`;
    let cls = this.#built.get(key);
    if (!cls) {
      cls = {
        local,
        form: 'class',
        extends: { kind: 'unread', reason: 'class-factory', span: built.span },
        fields: [],
        operations: [],
        overrides: [],
        span: built.span,
      };
      this.#built.set(key, cls);
    }
    return { kind: 'class' as const, ir, cls };
  }

  // Whether `#local` made the class for an export a function builds.
  isBuilt(cls: ClassIR): boolean {
    return [...this.#built.values()].includes(cls);
  }

  // Whether the function a call names is one its module records as building
  // a class. One the resolver can't find, such as a package's, isn't.
  async #isFactory(callee: Ref, from: ModuleIR): Promise<boolean> {
    if (callee.kind === 'local') {
      return from.factories.includes(callee.name);
    }
    try {
      let source = await this.#import(callee.specifier, from, false);
      let found =
        source &&
        (await this.#findDeclaration(source, exportNamedBy(callee), false));
      return (
        found?.kind === 'declared' && found.ir.factories.includes(found.local)
      );
    } catch (error) {
      if (error instanceof ResolutionFailure) {
        return false;
      }
      throw error;
    }
  }

  async #findDeclaration(
    ir: ModuleIR,
    name: string,
    forIcon: boolean,
    // `module name` pairs being followed, so re-exports that lead back to
    // themselves stop.
    visited = new Set<string>(),
  ): Promise<Declaration | undefined> {
    let key = `${moduleOf(ir)} ${name}`;
    if (visited.has(key)) {
      return undefined;
    }
    visited.add(key);
    if (isPastLimit(ir)) {
      // Nothing is known of what the module exports, so a definition that uses
      // any of it is rejected, and the others beside that one are still built.
      return { kind: 'other', ir };
    }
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
          return { kind: 'declared', ir, local, exported: name };
        }
      }
      if (from.imported === '*') {
        return { kind: 'other' };
      }
      let source = await this.#import(from.specifier, ir, forIcon);
      return source
        ? await this.#findDeclaration(source, from.imported, forIcon, visited)
        : { kind: 'non-realm' };
    }
    if (name === 'default') {
      // `export *` leaves out the default export.
      return undefined;
    }
    // When two `export *` hold the name, the loader installs the last one's:
    // it doesn't leave the name out, as a native module namespace does.
    let throughPackage = false;
    let pastLimit: Declaration | undefined;
    for (let star of [...ir.exports].reverse()) {
      if (star.exported !== '*' || !('from' in star)) {
        continue;
      }
      let source = await this.#import(star.from.specifier, ir, forIcon);
      if (!source) {
        throughPackage = true;
        continue;
      }
      let found = await this.#findDeclaration(source, name, forIcon, visited);
      if (found?.kind === 'other' && found.ir) {
        // It may not export the name, so one known to goes first.
        pastLimit ??= found;
      } else if (found) {
        return found;
      }
    }
    if (pastLimit) {
      return pastLimit;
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
        let source = await this.#import(entry.from.specifier, ir, false);
        if (source) {
          // A module past a limit doesn't say what it exports.
          assertParsed(source);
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

  // Every field of a class, inherited ones included, by name.
  async fields(lineage: Lineage): Promise<Map<string, ResolvedField>> {
    let { cls } = lineage.classes[0];
    let fields = this.#fields.get(cls);
    if (!fields) {
      fields = this.#readFields(lineage);
      this.#fields.set(cls, fields);
    }
    return await fields;
  }

  async #readFields({ classes }: Lineage) {
    let fields = new Map<string, ResolvedField>();
    for (let [owner, { ir, cls }] of classes.entries()) {
      for (let field of cls.fields) {
        if (!fields.has(field.name)) {
          fields.set(field.name, {
            field,
            owner,
            type: await this.#fieldTypeOf(field, ir),
          });
        }
      }
    }
    return fields;
  }

  async #fieldTypeOf(
    field: FieldIR,
    ir: ModuleIR,
  ): Promise<FieldType | undefined> {
    if (field.type.kind === 'unread') {
      return undefined;
    }
    let target: Target;
    try {
      target = await this.resolve(field.type, ir);
    } catch (error) {
      // Loading the module calls no thunk, so only the definition that has the
      // field fails. A type named without one fails the whole module.
      if (field.thunk && error instanceof MissingExport) {
        return { target: { kind: 'missing-export' } };
      }
      throw error;
    }
    return target.kind === 'class'
      ? { target, lineage: await this.lineage(target) }
      : { target };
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

// The export an imported reference asks of its module.
function exportNamedBy(ref: Exclude<Ref, { kind: 'local' }>): string {
  return ref.kind === 'import' ? ref.imported : ref.member;
}

// What a name declared in the module `ir` names.
export function localTarget(
  local: string,
  ir: ModuleIR,
  // The name it is exported under, when an export led to it.
  exported?: string,
): Target {
  let cls = ir.classes.find((c) => c.local === local);
  if (cls) {
    return { kind: 'class', ir, cls };
  }
  if (local === 'BaseDef' && moduleOf(ir) === CARD_API) {
    return { kind: 'base-def' };
  }
  return { kind: 'other', ir, helper: localHelper(local, ir, exported) };
}

// The IR has an entry for each name a helper is exported under. A reference
// from inside the module gives none of them, so it takes the one that is the
// helper's `def` name, if any is.
function localHelper(local: string, ir: ModuleIR, exported?: string) {
  let names = ir.exports.flatMap((e) =>
    'local' in e && e.local === local ? [e.exported] : [],
  );
  let entries = ir.helpers.filter((h) => names.includes(h.exported));
  return exported === undefined
    ? (entries.find((h) => h.exported === h.defName) ?? entries[0])
    : entries.find((h) => h.exported === exported);
}

// The name the compiler tags a class with, which is the name its code ref
// carries, or undefined for a class with no identity of its own: one the
// module doesn't export. The name its own declaration exports it under comes
// first, then the first in source order.
export function exportedNameOf({ ir, cls }: ClassNode): string | undefined {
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
