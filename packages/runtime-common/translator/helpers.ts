import { parse as babelParse } from '@babel/parser';
import type * as t from '@babel/types';
import { bxl, jq } from '@cardstack/bxl';

import { getBabelOptions } from '../babel-options.ts';
import { loadContentTag } from '../content-tag-loader.ts';
import { blankTemplates } from '../module-ir/parse.ts';
import { programPath } from '../module-ir/static-names.ts';
import { unwrap } from '../module-ir/syntax.ts';
import type { ImportBinding, ModuleIR } from '../module-ir/types.ts';
import { changedNames, literalValue, type ConstantValue } from './constants.ts';
import {
  inSourceOrder,
  parameters,
  translateBody,
  translateHelper,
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

  // `source` is the text of a `computeVia` value written in `module`.
  async translateComputeVia(
    source: string,
    module: ModuleSource,
  ): Promise<ComputeViaTranslation> {
    let home = await this.#module(module);
    // Translating is synchronous, and only translating shows which imports a
    // body calls. So one that meets an import not read yet is translated
    // again once it has been.
    for (;;) {
      let missing = new Map<string, MissingImport>();
      let result = this.#translate(source, home, missing);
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
        return value !== null && typeof value === 'object' && found!.changed()
          ? undefined
          : value;
      },
      binds: (name) => module.bindings.has(name),
    });
    let translationOf = (helper: HelperFunction): TranslatedFunction => {
      let translated = this.#translated.get(helper);
      if (!translated) {
        let missingHere = new Map<string, MissingImport>();
        let home = this.#modules.get(helper.module)!;
        translated = translateHelper(helper, findIn(home, missingHere));
        if (missingHere.size === 0) {
          this.#translated.set(helper, translated);
        }
        for (let [key, value] of missingHere) {
          missing.set(key, value);
        }
      }
      return translated;
    };
    let body = translateBody(source, findIn(home, missing));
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
      formula: { mode: 'jq', source: body.code },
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
        ? this.#importOf(binding, module, missing)
        : declaredIn(module, node.name);
    } else if (
      node.type === 'MemberExpression' &&
      node.object.type === 'Identifier' &&
      !node.computed &&
      node.property.type === 'Identifier'
    ) {
      let binding = importOf(node.object.name);
      if (binding?.imported === '*') {
        found = this.#importOf(
          { ...binding, imported: node.property.name },
          module,
          missing,
        );
      }
    }
    return found === 'unreadable' ? undefined : found;
  }

  // What an import of `importer` names, which `importer` may change too.
  #importOf(
    binding: ImportBinding,
    importer: HelperModule,
    missing: Map<string, MissingImport>,
    visited?: Set<string>,
  ): Declared | 'unreadable' | undefined {
    let found = this.#exportOf(binding, importer, missing, visited);
    return found && found !== 'unreadable'
      ? {
          ...found,
          changed: () => found.changed() || importer.changes(binding.local),
        }
      : found;
  }

  // The binding a module exports under a name, followed through re-exports,
  // or `unreadable` for an export that can't be followed to one, or that may
  // be one. Undefined when the module has no such export. When two `export *`
  // hold the name the loader installs the last one's.
  #exportOf(
    { specifier, imported }: { specifier: string; imported: string },
    importer: HelperModule,
    missing: Map<string, MissingImport>,
    visited = new Set<string>(),
  ): Declared | 'unreadable' | undefined {
    let from = importer.ir.moduleURL;
    let key = JSON.stringify([from, specifier]);
    if (!this.#imports.has(key)) {
      missing.set(key, { specifier, from });
      return 'unreadable';
    }
    let module = this.#imports.get(key);
    if (!module || imported === '*') {
      return 'unreadable';
    }
    let step = JSON.stringify([module.ir.moduleURL, imported]);
    if (visited.has(step)) {
      return undefined;
    }
    visited.add(step);
    let { exports, imports } = module.ir;
    let entry = exports.find((e) => e.exported === imported);
    if (entry) {
      if ('from' in entry) {
        return this.#exportOf(entry.from, module, missing, visited);
      }
      let binding = imports.find(({ local }) => local === entry.local);
      return binding
        ? this.#importOf(binding, module, missing, visited)
        : declaredIn(module, entry.local);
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
  // Whether a module it was followed through changes the object it holds.
  changed(): boolean;
}

function declaredIn(module: HelperModule, local: string): Declared {
  return { module, local, changed: () => module.changes(local) };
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
  // Whether its code changes the object a top-level name holds.
  changes(local: string): boolean;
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
      changes: () => false,
    };
  }
  let js = source;
  if (source.includes('<template')) {
    await loadContentTag();
    js = blankTemplates(source, new Map());
  }
  let program = programPath(
    babelParse(js, { ...getBabelOptions(), tokens: false }),
  );
  let { bindings } = program.scope;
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
  let changed: ReadonlySet<string> | undefined;
  let module: HelperModule = {
    ir,
    bindings: new Set(Object.keys(bindings)),
    functions: new Map(),
    constants,
    changes: (local) => (changed ??= changedNames(program)).has(local),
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
  'empty',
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
