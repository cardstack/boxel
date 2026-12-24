import type { NodePath } from '@babel/traverse';
import type * as t from '@babel/types';

import { isInTemplates, parseProgram } from '../module-ir/parse.ts';
import { unwrap } from '../module-ir/syntax.ts';
import type { ModuleIR } from '../module-ir/types.ts';
import {
  inSourceOrder,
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
// with that helper's reasons.
//
// It keeps the modules it reads and the helpers it translates, so one
// instance serves every body of a realm, as long as no module changes.
export class HelperTranslator {
  #lookupModule: LookupModule;
  #reading = new Map<string, Promise<HelperModule>>();
  // The modules read, by URL.
  #modules = new Map<string, HelperModule>();
  // What each import read so far names, by importing module, then specifier.
  #imports = new Map<string, Map<string, HelperModule | undefined>>();
  #translating = new Set<HelperFunction>();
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
        [...missing.values()].map(({ specifier, from }) =>
          this.#import(specifier, from),
        ),
      );
    }
  }

  // A module read so far.
  moduleAt(url: string): ModuleSource {
    let { ir, source } = this.#modules.get(url)!;
    return { ir, source };
  }

  // A specifier that names the module at `to` in the one at `from`: the
  // author's own, or the specifiers of the imports that lead there, joined.
  // Undefined when no import read so far does.
  specifierOf(to: string, from: string): string | undefined {
    let paths = new Map<string, string | undefined>([[from, undefined]]);
    for (let [url, path] of paths) {
      for (let [specifier, module] of this.#imports.get(url) ?? []) {
        if (!module || paths.has(module.ir.moduleURL)) {
          continue;
        }
        let joined =
          path === undefined ? specifier : joinSpecifiers(path, specifier);
        if (module.ir.moduleURL === to) {
          return joined;
        }
        paths.set(module.ir.moduleURL, joined);
      }
    }
    return undefined;
  }

  // Whether loading the module at `from` loads the one at `to`.
  async loads(from: string, to: string): Promise<boolean> {
    let visited = new Set([from]);
    for (let url of visited) {
      if (url === to) {
        return true;
      }
      for (let specifier of this.#modules.get(url)!.loads) {
        let module = await this.#import(specifier, url);
        if (module) {
          visited.add(module.ir.moduleURL);
        }
      }
    }
    return false;
  }

  async #import(
    specifier: string,
    from: string,
  ): Promise<HelperModule | undefined> {
    let read = this.#imports.get(from) ?? new Map();
    this.#imports.set(from, read);
    if (!read.has(specifier)) {
      let found = await this.#lookupModule(specifier, from);
      read.set(specifier, found && (await this.#module(found)));
    }
    return read.get(specifier);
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
    let body = translateBody(source, this.#enclosing(home, missing));
    let translationOf = (helper: HelperFunction) =>
      this.#translationOf(helper, missing);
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
        let { helper, span, discarded, omitted, nullishAlike } = item;
        if (within && reaches(helper, within, translationOf)) {
          reasons.push({ code: 'recursive-helper', span, ...at });
        }
        let namesake = reached.get(helper.name);
        if (namesake && namesake !== helper) {
          reasons.push({ code: 'helper-name-conflict', span, ...at });
        } else {
          reached.set(helper.name, helper);
        }
        let called = translationOf(helper);
        if (!discarded && omitted.some((index) => called.needs.has(index))) {
          reasons.push({ code: 'missing-argument', span, ...at });
        }
        // A rejected statement may be what returns.
        if (
          !discarded &&
          !nullishAlike &&
          called.mayGiveUndefined &&
          called.reasons.length === 0
        ) {
          reasons.push({ code: 'missing-return', span, ...at });
        }
        if (!visited.has(helper)) {
          visited.add(helper);
          visit(called, helper);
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

  #enclosing(
    module: HelperModule,
    missing: Map<string, MissingImport>,
  ): EnclosingModule {
    return {
      findHelper: (callee) => {
        let helper = this.#find(callee, module, missing);
        // Whether the name is the helper's shows once it is translated, and
        // the call is written with the name.
        if (
          helper &&
          this.#modules.get(helper.module)!.written.has(helper.name) &&
          !this.#translating.has(helper)
        ) {
          this.#translationOf(helper, missing);
        }
        return helper;
      },
      binds: (name) => module.bindings.has(name),
      enclosing: (helper) =>
        this.#enclosing(this.#modules.get(helper.module)!, missing),
    };
  }

  #translationOf(
    helper: HelperFunction,
    missing: Map<string, MissingImport>,
  ): TranslatedFunction {
    let known = this.#translated.get(helper);
    if (known) {
      return known;
    }
    let home = this.#modules.get(helper.module)!;
    let missingHere = new Map<string, MissingImport>();
    let enclosing = this.#enclosing(home, missingHere);
    this.#translating.add(helper);
    let translated = translateHelper(helper, enclosing);
    // A BXL helper the module has under the name already is this function's
    // when it is the same one. Any other, such as one written before the
    // function was last edited, keeps its name.
    let isAnothers = () => {
      let written = home.written.get(helper.name);
      return written !== undefined && written !== translated.code;
    };
    while (
      missingHere.size === 0 &&
      translated.reasons.length === 0 &&
      isAnothers()
    ) {
      helper.name = home.nextName(helper.local);
      translated = translateHelper(helper, enclosing);
    }
    this.#translating.delete(helper);
    if (missingHere.size === 0) {
      this.#translated.set(helper, translated);
    }
    for (let [key, value] of missingHere) {
      missing.set(key, value);
    }
    return translated;
  }

  // The helper an identifier or `ns.name` names in `module`.
  #find(
    callee: t.Node,
    module: HelperModule,
    missing: Map<string, MissingImport>,
  ): HelperFunction | undefined {
    let importOf = (local: string) =>
      module.ir.imports.find((binding) => binding.local === local);
    if (callee.type === 'Identifier') {
      let binding = importOf(callee.name);
      return binding
        ? helperOrNone(this.#exportOf(binding, module, missing))
        : module.functions.get(callee.name);
    }
    if (
      callee.type === 'MemberExpression' &&
      callee.object.type === 'Identifier' &&
      !callee.computed &&
      callee.property.type === 'Identifier'
    ) {
      let binding = importOf(callee.object.name);
      if (binding?.imported === '*') {
        let { specifier } = binding;
        let imported = callee.property.name;
        return helperOrNone(
          this.#exportOf({ specifier, imported }, module, missing),
        );
      }
    }
    return undefined;
  }

  // The function a module exports under a name, followed through re-exports,
  // or `unreadable` for an export that isn't one, or that may be. Undefined
  // when the module has no such export. When two `export *` hold the name the
  // loader installs the last one's.
  #exportOf(
    { specifier, imported }: { specifier: string; imported: string },
    importer: HelperModule,
    missing: Map<string, MissingImport>,
    visited = new Set<string>(),
  ): HelperFunction | 'unreadable' | undefined {
    let from = importer.ir.moduleURL;
    let read = this.#imports.get(from);
    if (!read?.has(specifier)) {
      missing.set(JSON.stringify([from, specifier]), { specifier, from });
      return 'unreadable';
    }
    let module = read.get(specifier);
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
      let source =
        'from' in entry
          ? entry.from
          : imports.find((binding) => binding.local === entry.local);
      return source
        ? this.#exportOf(source, module, missing, visited)
        : (module.functions.get((entry as { local: string }).local) ??
            'unreadable');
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

function helperOrNone(
  found: HelperFunction | 'unreadable' | undefined,
): HelperFunction | undefined {
  return found === 'unreadable' ? undefined : found;
}

interface MissingImport {
  specifier: string;
  from: string;
}

interface HelperModule extends ModuleSource {
  // Every name the module declares or imports.
  bindings: ReadonlySet<string>;
  // Its top-level functions, by binding.
  functions: Map<string, HelperFunction>;
  // The BXL helpers it has already, by name.
  written: ReadonlyMap<string, string>;
  // The specifiers of the modules that loading it loads.
  loads: ReadonlySet<string>;
  // The next name that a function's helper can have.
  nextName(local: string): string;
}

// The specifier, for a module that imports another by `path`, of what that
// other module imports by `specifier`.
function joinSpecifiers(path: string, specifier: string): string {
  if (/^[./]/.test(specifier) && URL.canParse(path)) {
    return new URL(specifier, path).href;
  }
  if (!specifier.startsWith('.')) {
    return specifier;
  }
  let joined = path.split('/').slice(0, -1);
  for (let segment of specifier.split('/')) {
    let last = joined.at(-1);
    if (segment === '..' && last === '.') {
      joined = ['..'];
    } else if (segment === '..' && last !== '..') {
      joined.pop();
    } else if (segment !== '.') {
      joined.push(segment);
    }
  }
  return joined.join('/');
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
      source,
      bindings: new Set(),
      functions: new Map(),
      written: new Map(),
      loads: new Set(),
      nextName: helperName,
    };
  }
  let { program, templates } = await parseProgram(source);
  let { bindings } = program.scope;
  let found: [string, HelperNode][] = [];
  let add = (local: string, value: t.Node | null | undefined) => {
    let node = value && unwrap(value);
    if (
      (node?.type === 'FunctionDeclaration' ||
        node?.type === 'FunctionExpression' ||
        node?.type === 'ArrowFunctionExpression') &&
      // A binding assigned again may hold another function when it is called.
      (local === 'default' || bindings[local]?.constant)
    ) {
      found.push([local, node]);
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
  let written = new Map(
    ir.helpers
      .filter(
        ({ exported, defName, mode }) =>
          exported === defName &&
          mode === 'jq' &&
          ir.exports.some(
            (e) =>
              'local' in e && e.exported === exported && e.local === exported,
          ),
      )
      .map(({ exported, source }) => [exported, source]),
  );
  // Inside `class a extends b { … }`, `a` is the class whatever the module
  // declares, so a helper by that name is out of reach there.
  let classNames = new Set<string>();
  program.traverse({
    ClassExpression({ node }) {
      if (node.id) {
        classNames.add(node.id.name);
      }
    },
  });
  let taken = new Set([
    ...Object.keys(bindings),
    ...ir.exports.map(({ exported }) => exported),
    ...classNames,
  ]);
  let unclaimed = new Set(
    [...written.keys()].filter((name) => !classNames.has(name)),
  );
  let nextName = (local: string): string => {
    let name = helperName(local);
    for (let n = 2; taken.has(name) && !unclaimed.has(name); n++) {
      name = `${helperName(local)}_${n}`;
    }
    taken.add(name);
    unclaimed.delete(name);
    return name;
  };
  return {
    ir,
    source,
    bindings: new Set(Object.keys(bindings)),
    functions: new Map(
      found.map(([local, node]) => [
        local,
        { module: ir.moduleURL, local, name: nextName(local), node },
      ]),
    ),
    written,
    loads: loadsOf(program, templates),
    nextName,
  };
}

// The specifiers of the modules that a compiled module loads. The compiler
// drops an import whose names are only types, whether or not it says `type`,
// and an `export … from` whose names all say it.
function loadsOf(program: NodePath<t.Program>, templates: string): Set<string> {
  let isValue = (local: string) =>
    isInTemplates(local, templates) ||
    program.scope.bindings[local].referencePaths.some(
      (path) =>
        !path.findParent(
          (parent) =>
            parent.isTSType() ||
            parent.isTSExpressionWithTypeArguments() ||
            parent.isTSInterfaceDeclaration() ||
            parent.isTSTypeAliasDeclaration() ||
            ((parent.isExportNamedDeclaration() ||
              parent.isExportSpecifier()) &&
              parent.node.exportKind === 'type'),
        ),
    );
  return new Set(
    program.node.body.flatMap((statement) => {
      let isLoaded = false;
      if (statement.type === 'ImportDeclaration') {
        let { importKind, specifiers } = statement;
        isLoaded =
          importKind !== 'type' &&
          (specifiers.length === 0 ||
            specifiers.some(({ local }) => isValue(local.name)));
      } else if (
        statement.type === 'ExportNamedDeclaration' ||
        statement.type === 'ExportAllDeclaration'
      ) {
        let specifiers = 'specifiers' in statement ? statement.specifiers : [];
        isLoaded =
          statement.exportKind !== 'type' &&
          (specifiers.length === 0 ||
            specifiers.some(
              (s) => !(s.type === 'ExportSpecifier' && s.exportKind === 'type'),
            ));
      }
      return isLoaded && 'source' in statement && statement.source
        ? [statement.source.value]
        : [];
    }),
  );
}

// The name of the BXL helper for a function: its `def`, its export and its
// key in `bxl.with`. It is never the function's own, since the function may
// have to stay for the templates, other code and other realms that call it.
// The prefix also keeps it clear of every jq keyword and BXL builtin.
function helperName(local: string): string {
  return `helper_${local.replace(/[^A-Za-z0-9_]/g, '_')}`;
}
