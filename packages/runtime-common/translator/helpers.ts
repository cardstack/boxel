import type { NodePath } from '@babel/traverse';
import type * as t from '@babel/types';
import { bxl, jq } from '@cardstack/bxl';

import { parseProgram } from '../module-ir/parse.ts';
import { unwrap } from '../module-ir/syntax.ts';
import type { ModuleIR, Ref } from '../module-ir/types.ts';
import {
  isInTemplate,
  isTableOnlyRead,
  literalValue,
  setTemplateNames,
  type ConstantValue,
} from './constants.ts';
import {
  inSourceOrder,
  parameters,
  translateBody,
  translateHelper,
  type ComputedFieldType,
  type ComputeViaTranslation,
  type EnclosingModule,
  type HelperFunction,
  type HelperNode,
  type TranslatedFunction,
  type TranslatedHelper,
  type TranslatorReason,
} from './translate.ts';

// A module as authored, and its IR, which says what it imports and exports.
export interface ModuleSource {
  ir: ModuleIR;
  source: string;
}

// The module a specifier names in the module at `from`, or undefined when no
// realm serves it, such as a package or a host module. The IR's `moduleURL`
// must be the same however the module is reached, since it identifies the
// module's helpers.
export type LookupModule = (
  specifier: string,
  from: string,
) => Promise<ModuleSource | undefined>;

// Translates `computeVia` bodies together with the JavaScript helpers they
// call. A helper is a function at the top level of a module: it becomes a BXL
// `def` in the module that declares it, and a body in another module only
// names it. A body that reaches a helper that can't be expressed is rejected
// with that helper's reasons. A constant at the top level of a module, found
// the same way, becomes its value.
//
// It keeps the modules it reads and the helpers it translates, so one
// instance serves every body of a realm, as long as no module changes.
export class HelperTranslator {
  #lookupModule: LookupModule;
  #reading = new Map<string, Promise<HelperModule>>();
  // The modules read, by URL.
  #modules = new Map<string, HelperModule>();
  // What each import read so far names, by importing module and specifier.
  #imports = new Map<string, HelperModule | undefined>();
  #translated = new Map<HelperFunction, TranslatedFunction>();

  constructor(lookupModule: LookupModule) {
    this.#lookupModule = lookupModule;
  }

  // `source` is the text of a `computeVia` value written in `module`. Without
  // the `field` it computes, a body that builds a compound value is rejected.
  async translateComputeVia(
    source: string,
    module: ModuleSource,
    field?: ComputedFieldType,
  ): Promise<ComputeViaTranslation> {
    let home = await this.#module(module);
    // Translating is synchronous, and only translating shows which imports a
    // body calls. So one that meets an import not read yet is translated
    // again once it has been.
    for (;;) {
      let missing = new Map<string, MissingImport>();
      let result = this.#translate(source, home, missing, field);
      if (missing.size === 0) {
        return result;
      }
      await Promise.all(
        [...missing].map(async ([key, { specifier, from }]) => {
          let found = await this.#lookupModule(specifier, from);
          this.#imports.set(key, found && (await this.#module(found)));
        }),
      );
    }
  }

  async #module(module: ModuleSource): Promise<HelperModule> {
    let url = module.ir.moduleURL;
    let reading = this.#reading.get(url);
    if (!reading) {
      reading = readHelperModule(module);
      this.#reading.set(url, reading);
    }
    let read = await reading;
    this.#modules.set(url, read);
    return read;
  }

  #translate(
    source: string,
    home: HelperModule,
    missing: Map<string, MissingImport>,
    field: ComputedFieldType | undefined,
  ): ComputeViaTranslation {
    let findIn = (
      module: HelperModule,
      missing: Map<string, MissingImport>,
    ): EnclosingModule => ({
      findHelper: (callee) => {
        let found = this.#find(callee, module, missing);
        return found?.module.functions.get(found.local);
      },
      findConstant: (node, helper) => {
        let within = helper ? this.#modules.get(helper.module)! : module;
        let found = this.#find(node, within, missing);
        let value = found?.module.constants.get(found.local);
        return value === null ||
          typeof value !== 'object' ||
          this.#isOnlyRead(found!, value, missing)
          ? value
          : undefined;
      },
      returnedBy: (helper) =>
        // A helper that calls itself is a reason of its own.
        translating.has(helper) ? {} : translationOf(helper, missing).returned,
      refOf: (callee) => refOf(callee, module.ir),
      binds: (name) => module.bindings.has(name),
      enclosing: (helper) => findIn(this.#modules.get(helper.module)!, missing),
    });
    let translating = new Set<HelperFunction>();
    // The helpers that wait for an import, with what each waits for. They are
    // translated again once it is read.
    let waiting = new Map<
      HelperFunction,
      { translated: TranslatedFunction; needs: Map<string, MissingImport> }
    >();
    // `into` takes the imports the translation still needs.
    let translationOf = (
      helper: HelperFunction,
      into = missing,
    ): TranslatedFunction => {
      let done = this.#translated.get(helper);
      if (done) {
        return done;
      }
      let found = waiting.get(helper);
      if (!found) {
        let needs = new Map<string, MissingImport>();
        let home = this.#modules.get(helper.module)!;
        translating.add(helper);
        let translated = translateHelper(helper, findIn(home, needs));
        translating.delete(helper);
        if (needs.size === 0) {
          this.#translated.set(helper, translated);
          return translated;
        }
        found = { translated, needs };
        waiting.set(helper, found);
      }
      for (let [key, value] of found.needs) {
        into.set(key, value);
      }
      return found.translated;
    };
    let body = translateBody(source, findIn(home, missing), field);
    let reached = new Map<string, HelperFunction>();
    let visited = new Set<HelperFunction>();
    let reasons: TranslatorReason[] = [];
    let visit = (translated: TranslatedFunction, within?: HelperFunction) => {
      let at = within && {
        at: { module: within.module, name: within.local },
      };
      let found = [...translated.reasons, ...translated.calls];
      for (let item of found.sort(inSourceOrder)) {
        if (!('helper' in item)) {
          reasons.push({ ...item, ...at });
          continue;
        }
        let { helper, span } = item;
        if (within && reaches(helper, within, translationOf)) {
          reasons.push({ code: 'recursive-helper', span, ...at });
        }
        let namesake = reached.get(helper.name);
        if (namesake && namesake !== helper) {
          reasons.push({ code: 'helper-name-conflict', span, ...at });
        } else {
          reached.set(helper.name, helper);
        }
        if (!visited.has(helper)) {
          visited.add(helper);
          visit(translationOf(helper), helper);
        }
      }
    };
    visit(body);
    if (reasons.length > 0) {
      return { status: 'rejected', reasons };
    }
    let helpers: Record<string, TranslatedHelper> = {};
    let include = ({ calls }: TranslatedFunction): string[] => {
      let called = new Set<string>();
      for (let { helper, discarded } of calls) {
        let { module, name, local } = helper;
        if (discarded || called.has(name)) {
          continue;
        }
        called.add(name);
        if (!Object.hasOwn(helpers, name)) {
          let translated = translationOf(helper);
          helpers[name] = {
            defined: { module, name },
            function: local,
            mode: 'jq',
            source: translated.code,
            calls: [],
          };
          helpers[name].calls = include(translated);
        }
      }
      return [...called];
    };
    include(body);
    return {
      status: 'translated',
      formula: {
        mode: 'jq',
        source: body.code,
        ...(body.as ? { as: body.as } : {}),
      },
      helpers,
    };
  }

  // The top-level binding an identifier or `ns.name` names in `module`, in
  // the module that declares it.
  #find(
    node: t.Node,
    module: HelperModule,
    missing: Map<string, MissingImport>,
  ): Declared | undefined {
    let importOf = (local: string) =>
      module.ir.imports.find((binding) => binding.local === local);
    let found: Declared | 'unreadable' | undefined;
    if (node.type === 'Identifier') {
      let binding = importOf(node.name);
      found = binding
        ? this.#exportOf(binding, module, missing)
        : { module, local: node.name, through: [] };
    } else if (
      node.type === 'MemberExpression' &&
      node.object.type === 'Identifier' &&
      !node.computed &&
      node.property.type === 'Identifier'
    ) {
      let binding = importOf(node.object.name);
      if (binding?.imported === '*') {
        let { specifier } = binding;
        let imported = node.property.name;
        found = this.#exportOf({ specifier, imported }, module, missing);
      }
    }
    return found === 'unreadable' ? undefined : found;
  }

  // Whether the module that declares a table, and each one it was found
  // through, only read it, whatever names they import it by.
  #isOnlyRead(
    { module, local, through }: Declared,
    value: ConstantValue,
    missing: Map<string, MissingImport>,
  ): boolean {
    let isTable = (found: Declared) =>
      found.module === module && found.local === local;
    // `path` is an import's name, or a property of a namespace import.
    let reads = (
      path: NodePath,
      found: Declared | 'unreadable' | undefined,
    ): boolean => {
      if (!found || found === 'unreadable') {
        return true;
      }
      if (found.local !== '*') {
        return !isTable(found) || isTableOnlyRead([path], value);
      }
      let member = path.parentPath!;
      return (
        member.isTSEntityName() ||
        member.isTSType() ||
        (path.key === 'object' &&
          member.isMemberExpression({ computed: false }) &&
          member.node.property.type === 'Identifier' &&
          reads(
            member,
            this.#exportIn(found.module, member.node.property.name, missing),
          ))
      );
    };
    return (
      !module.isInTemplate(local) &&
      isTableOnlyRead(module.references(local), value) &&
      through.every((importer) =>
        importer.ir.imports.every((binding) => {
          let found = this.#exportOf(binding, importer, missing);
          if (
            importer.isInTemplate(binding.local) &&
            found &&
            found !== 'unreadable' &&
            (found.local === '*' || isTable(found))
          ) {
            return false;
          }
          return importer
            .references(binding.local)
            .every((path) => reads(path, found));
        }),
      )
    );
  }

  // What `importer` gets by an import or a re-export, or `unreadable` when
  // the translator can't tell. The module itself, under the name `*`, when
  // that is what is imported.
  #exportOf(
    { specifier, imported }: { specifier: string; imported: string },
    importer: HelperModule,
    missing: Map<string, MissingImport>,
    visited?: Set<string>,
  ): Declared | 'unreadable' | undefined {
    let from = importer.ir.moduleURL;
    let key = JSON.stringify([from, specifier]);
    if (!this.#imports.has(key)) {
      missing.set(key, { specifier, from });
      return 'unreadable';
    }
    let module = this.#imports.get(key);
    if (!module) {
      return 'unreadable';
    }
    let found =
      imported === '*'
        ? { module, local: '*', through: [] }
        : this.#exportIn(module, imported, missing, visited);
    return found && found !== 'unreadable'
      ? { ...found, through: [importer, ...found.through] }
      : found;
  }

  // The binding a module exports under a name, followed through re-exports.
  // Undefined when the module has no such export. When two `export *` hold
  // the name the loader installs the last one's.
  #exportIn(
    module: HelperModule,
    imported: string,
    missing: Map<string, MissingImport>,
    visited = new Set<string>(),
  ): Declared | 'unreadable' | undefined {
    let step = JSON.stringify([module.ir.moduleURL, imported]);
    if (visited.has(step)) {
      return undefined;
    }
    visited.add(step);
    let { exports, imports } = module.ir;
    let entry = exports.find((e) => e.exported === imported);
    if (entry) {
      let source =
        'from' in entry
          ? entry.from
          : imports.find((binding) => binding.local === entry.local);
      return source
        ? this.#exportOf(source, module, missing, visited)
        : { module, local: (entry as { local: string }).local, through: [] };
    }
    if (imported === 'default') {
      return undefined;
    }
    for (let star of [...exports].reverse()) {
      if (star.exported === '*' && 'from' in star) {
        let { specifier } = star.from;
        let found = this.#exportOf(
          { specifier, imported },
          module,
          missing,
          visited,
        );
        if (found) {
          return found;
        }
      }
    }
    return undefined;
  }
}

// A name at the top level of a module.
interface Declared {
  module: HelperModule;
  local: string;
  // The modules it was found through, which import or re-export it.
  through: HelperModule[];
}

// The import or the module's own class that an identifier or `ns.Name` names,
// as the IR records a reference to it.
function refOf(node: t.Node, { imports, classes }: ModuleIR): Ref | undefined {
  if (node.type === 'Identifier') {
    let binding = imports.find(({ local }) => local === node.name);
    if (binding) {
      let { specifier, imported } = binding;
      return imported === '*'
        ? undefined
        : { kind: 'import', specifier, imported };
    }
    return classes.some(({ local }) => local === node.name)
      ? { kind: 'local', name: node.name }
      : undefined;
  }
  if (
    node.type === 'MemberExpression' &&
    !node.computed &&
    node.object.type === 'Identifier' &&
    node.property.type === 'Identifier'
  ) {
    let { name } = node.object;
    let binding = imports.find(({ local }) => local === name);
    return binding?.imported === '*'
      ? {
          kind: 'namespace',
          specifier: binding.specifier,
          member: node.property.name,
        }
      : undefined;
  }
  return undefined;
}

interface MissingImport {
  specifier: string;
  from: string;
}

interface HelperModule {
  ir: ModuleIR;
  // Every name the module declares or imports.
  bindings: ReadonlySet<string>;
  // Its top-level functions, by binding.
  functions: Map<string, HelperFunction>;
  // Its top-level constants whose value is a literal, or an array or object
  // of literals, by binding.
  constants: ReadonlyMap<string, ConstantValue>;
  // Where its code names a top-level binding.
  references(local: string): NodePath[];
  // Whether a template of it has the name in it.
  isInTemplate(local: string): boolean;
}

// Whether calls lead from one helper to another.
function reaches(
  from: HelperFunction,
  to: HelperFunction,
  translationOf: (helper: HelperFunction) => TranslatedFunction,
  visited = new Set<HelperFunction>(),
): boolean {
  if (from === to) {
    return true;
  }
  if (visited.has(from)) {
    return false;
  }
  visited.add(from);
  return translationOf(from).calls.some(({ helper }) =>
    reaches(helper, to, translationOf, visited),
  );
}

async function readHelperModule({
  ir,
  source,
}: ModuleSource): Promise<HelperModule> {
  if (ir.parseError) {
    return {
      ir,
      bindings: new Set(),
      functions: new Map(),
      constants: new Map(),
      references: () => [],
      isInTemplate: () => false,
    };
  }
  let { program, templates } = await parseProgram(source);
  let { bindings } = program.scope;
  setTemplateNames(program.scope, templates);
  let found: [string, HelperNode][] = [];
  let constants = new Map<string, ConstantValue>();
  let add = (local: string, value: t.Node | null | undefined) => {
    // A binding assigned again may hold another value when it is read.
    if (!value || !(local === 'default' || bindings[local]?.constant)) {
      return;
    }
    let node = unwrap(value);
    if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression'
    ) {
      found.push([local, node]);
      return;
    }
    let constant = literalValue(node);
    if (constant !== undefined) {
      constants.set(local, constant);
    }
  };
  for (let statement of program.node.body) {
    let isDefault = statement.type === 'ExportDefaultDeclaration';
    let declaration =
      statement.type === 'ExportDefaultDeclaration' ||
      statement.type === 'ExportNamedDeclaration'
        ? statement.declaration
        : statement;
    if (declaration?.type === 'VariableDeclaration') {
      for (let { id, init } of declaration.declarations) {
        if (id.type === 'Identifier') {
          add(id.name, init);
        }
      }
    } else if (declaration?.type === 'FunctionDeclaration') {
      add(declaration.id?.name ?? 'default', declaration);
    } else if (isDefault) {
      add('default', declaration);
    }
  }
  let module: HelperModule = {
    ir,
    bindings: new Set(Object.keys(bindings)),
    functions: new Map(),
    constants,
    references: (local) => bindings[local]?.referencePaths ?? [],
    isInTemplate: (local) => isInTemplate(program.scope, local),
  };
  let taken = new Set(module.bindings);
  for (let [local, node] of found) {
    let name = defName(local, node, ir, taken);
    taken.add(name);
    module.functions.set(local, {
      module: ir.moduleURL,
      local,
      name,
      node,
    });
  }
  return module;
}

// The name of a helper's `def`, which is also the name it is exported under:
// the function's own, unless BXL can't call a helper by it or the module
// exports something else as it.
function defName(
  local: string,
  node: HelperNode,
  ir: ModuleIR,
  taken: ReadonlySet<string>,
): string {
  let isFree = (name: string) =>
    isCallable(name, parameters(node).length) &&
    !ir.exports.some(
      (entry) =>
        entry.exported === name && !('local' in entry && entry.local === local),
    );
  // An `export *` may already export the name of a function the module
  // doesn't, and a new export would hide it.
  let mayHide =
    ir.exports.some(({ exported }) => exported === '*') &&
    !ir.exports.some(({ exported }) => exported === local);
  if (!mayHide && isFree(local)) {
    return local;
  }
  let base = `helper_${local.replace(/[^A-Za-z0-9_]/g, '_')}`;
  let name = base;
  for (let suffix = 2; taken.has(name) || !isFree(name); suffix++) {
    name = `${base}_${suffix}`;
  }
  return name;
}

// The builtins without the `js_` prefix that a translation calls. A helper of
// the same name would answer in their place.
const TRANSLATION_BUILTINS = new Set([
  'all',
  'any',
  'empty',
  'first',
  'infinite',
  'nan',
  'to_entries',
]);

const callable = new Map<string, boolean>();

// Whether a formula can call a helper by this name. `bxl.with` decides: it
// refuses a jq keyword, a name the `derive` profile bans, and one that a
// readable formula's call would turn into a builtin, such as `round`, which
// becomes Excel's `ROUND`.
function isCallable(name: string, arity: number): boolean {
  if (
    !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ||
    /^(js_.*|null|true|false|default|__proto__)$/.test(name) ||
    TRANSLATION_BUILTINS.has(name)
  ) {
    return false;
  }
  let key = `${name}/${arity}`;
  let known = callable.get(key);
  if (known === undefined) {
    known = isAccepted(name, arity);
    callable.set(key, known);
  }
  return known;
}

function isAccepted(name: string, arity: number): boolean {
  let literal = (source: string) =>
    jq(Object.assign([source], { raw: [source] }));
  let list = (item: (index: number) => string) =>
    arity === 0
      ? ''
      : `(${Array.from({ length: arity }, (_, i) => item(i)).join('; ')})`;
  try {
    bxl.with({
      [name]: literal(`def ${name}${list((i) => `$a${i}`)}: null;`),
    })(literal(`${name}${list(() => 'null')}`));
    return true;
  } catch {
    return false;
  }
}
