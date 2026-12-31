import type { NodePath } from '@babel/traverse';
import type * as t from '@babel/types';
import { isEqual, uniqWith } from 'lodash-es';

import { parseProgram } from '../module-ir/parse.ts';
import { spanOf, unwrap } from '../module-ir/syntax.ts';
import { estimatedNodes, MAX_MODULE_NODES } from '../syntax-nesting.ts';
import type { ModuleIR, Ref } from '../module-ir/types.ts';
import {
  isInTemplate,
  isTableOnlyRead,
  literalValue,
  setTemplateNames,
  type ConstantValue,
} from './constants.ts';
import {
  asBxl,
  caughtFallback,
  distinctDifferences,
  inSourceOrder,
  omittedGiven,
  translateBody,
  translateHelper,
  undefinedResult,
  type ArgumentPart,
  type ComputedFieldType,
  type ComputeViaTranslation,
  type ConstantRead,
  type EnclosingModule,
  type HelperFunction,
  type HelperNode,
  type ModulePlace,
  type Omitted,
  type TranslatedFunction,
  type TranslatedHelper,
  type TranslatorReason,
  type ValueDifference,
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
// A list or object that code changes isn't a constant. The modules it is
// found through are checked for that, and so are `others`: modules that may
// import it too, such as the rest of the realm.
//
// It keeps the modules it reads and the helpers it translates, so one
// instance serves every body of a realm, as long as no module changes.
export class HelperTranslator {
  #lookupModule: LookupModule;
  #write: (code: string) => string;
  #read: (module: ModuleSource) => Promise<HelperModule>;
  #reading = new Map<string, Promise<HelperModule>>();
  // The modules read, by URL.
  #modules = new Map<string, HelperModule>();
  // What each import read so far names, by importing module, then specifier.
  #imports = new Map<string, Map<string, HelperModule | undefined>>();
  #translated = new Map<HelperFunction, Translated>();
  #others: ModuleSource[];
  // The imports in `others` that could name a table, once they are read.
  #otherImports: TableImport[] | undefined;
  #held = new Map<HelperModule, ReadonlySet<string>>();
  // Where each table that can't be copied may change, by the identifier that
  // the code reading it starts with.
  #changes = new WeakMap<t.Node, ModulePlace[]>();

  // `write` gives the sources of the formulas and helpers from a translation's
  // code: `asBxl`, or `asTrackedBxl` when they are only to be evaluated.
  // `parsed` shares parsed modules with other translators, whose helpers can
  // then have other names than this one alone would give them.
  constructor(
    lookupModule: LookupModule,
    others: ModuleSource[] = [],
    write: (code: string) => string = asBxl,
    parsed?: ParsedModules,
  ) {
    this.#read = parsed ? (module) => parsed.read(module) : readHelperModule;
    this.#lookupModule = lookupModule;
    this.#others = others;
    this.#otherImports = others.length === 0 ? [] : undefined;
    this.#write = write;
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
      let missing: Missing = new Map();
      let result = this.#translate(source, home, missing, field);
      if (missing.size === 0) {
        return result;
      }
      await readAll(missing);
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
      reading = this.#read(module);
      this.#reading.set(url, reading);
    }
    let read = await reading;
    this.#modules.set(url, read);
    return read;
  }

  async #readOtherImports() {
    let modules = await Promise.all(
      this.#others.map((module) => this.#module(module)),
    );
    let found = await Promise.all(
      modules.flatMap((importer) =>
        importer.ir.imports.map(async (binding) => {
          for (;;) {
            let missing: Missing = new Map();
            let named = this.#mayName(binding, importer, missing);
            if (missing.size === 0) {
              return { importer, local: binding.local, named };
            }
            await readAll(missing);
          }
        }),
      ),
    );
    this.#otherImports = found.filter(({ named }) =>
      named.some(
        ({ module, local }) =>
          local === '*' || typeof module.constants.get(local) === 'object',
      ),
    );
  }

  #translate(
    source: string,
    home: HelperModule,
    missing: Missing,
    field: ComputedFieldType | undefined,
  ): ComputeViaTranslation {
    // `constants` takes those whose value is given.
    let findIn = (
      module: HelperModule,
      missing: Missing,
      constants: Map<string, ConstantRead>,
    ): EnclosingModule => ({
      findHelper: (callee) => {
        let found = this.#find(callee, module, missing);
        let helper = found?.module.functions.get(found.local);
        // Whether the name is the helper's shows once it is translated, and
        // the call is written with the name.
        if (
          helper &&
          found!.module.written.has(helper.name) &&
          !translating.has(helper)
        ) {
          translationOf(helper, missing);
        }
        return helper;
      },
      findConstant: (node, helper) => {
        let within = helper ? this.#modules.get(helper.module)! : module;
        let found = this.#find(node, within, missing);
        let value = found?.module.constants.get(found.local);
        if (value === undefined) {
          return undefined;
        }
        if (value !== null && typeof value === 'object') {
          if (!this.#otherImports) {
            missing.set('others', () => this.#readOtherImports());
            return undefined;
          }
          let changes = this.#changesIn(
            found!,
            value,
            this.#otherImports,
            missing,
          );
          if (changes.length > 0) {
            let name = node.type === 'MemberExpression' ? node.object : node;
            this.#changes.set(name, changes);
            return undefined;
          }
        }
        let read = { module: found!.module.ir.moduleURL, name: found!.local };
        constants.set(JSON.stringify([read.module, read.name]), read);
        return value;
      },
      changesTo: (node) => this.#changes.get(node),
      returnedBy: (helper) =>
        // A helper that calls itself is a reason of its own.
        translating.has(helper) ? {} : translationOf(helper, missing).returned,
      refOf: (callee) => refOf(callee, module.ir),
      binds: (name) => module.bindings.has(name),
      enclosing: (helper) =>
        findIn(this.#modules.get(helper.module)!, missing, constants),
    });
    let translating = new Set<HelperFunction>();
    // The helpers that wait for an import, with what each waits for. They are
    // translated again once it is read.
    let waiting = new Map<
      HelperFunction,
      { translated: Translated; needs: Missing }
    >();
    // `into` takes the imports the translation still needs.
    let translationOf = (
      helper: HelperFunction,
      into = missing,
    ): Translated => {
      let done = this.#translated.get(helper);
      if (done) {
        return done;
      }
      let found = waiting.get(helper);
      if (!found) {
        let needs: Missing = new Map();
        let home = this.#modules.get(helper.module)!;
        translating.add(helper);
        let constants = new Map<string, ConstantRead>();
        let within = findIn(home, needs, constants);
        let translate = () => ({
          ...translateHelper(helper, within),
          constants: [...constants.values()],
        });
        let translated = translate();
        // A BXL helper the module has under the name already is this
        // function's when it is the same one. Any other, such as one written
        // before the function was last edited, keeps its name.
        let isAnothers = () => {
          let written = home.written.get(helper.name);
          return written !== undefined && written !== asBxl(translated.code);
        };
        while (
          needs.size === 0 &&
          translated.reasons.length === 0 &&
          isAnothers()
        ) {
          helper.name = home.nextName(helper.local);
          translated = translate();
        }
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
    let constants = new Map<string, ConstantRead>();
    let body = translateBody(source, findIn(home, missing, constants), field);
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
            source: this.#write(translated.code),
            calls: [],
            constants: translated.constants,
          };
          helpers[name].calls = include(translated);
        }
      }
      return [...called];
    };
    include(body);
    let differences: ValueDifference[] = [];
    // The paths converted, and '' for what isn't known.
    let converts = new Set<string>();
    let gathered = new Set<string>();
    // Takes the differences in a function, and in the helpers it calls, that
    // happen when it is given `given`.
    let gather = (
      { differences: found, calls }: TranslatedFunction,
      given: ReadonlyMap<ArgumentPart, Omitted>,
      within?: HelperFunction,
    ) => {
      let key = JSON.stringify([
        within?.module,
        within?.local,
        [...given.keys()].sort(),
      ]);
      if (gathered.has(key)) {
        return;
      }
      gathered.add(key);
      for (let { kind, module = within?.module, when, unset } of found) {
        if (omittedGiven(when, given)) {
          // What reaches a conversion in a helper isn't followed to the card.
          for (let path of within || !Array.isArray(unset) ? [''] : unset) {
            converts.add(path.startsWith('.') ? path.slice(1) : '');
          }
          differences.push(
            module === undefined || module === home.ir.moduleURL
              ? { kind }
              : { kind, module },
          );
        }
      }
      for (let { helper, discarded, given: passed } of calls) {
        if (!discarded) {
          let parts = [...passed.keys()].filter((part) =>
            omittedGiven(passed.get(part), given),
          );
          gather(
            translationOf(helper),
            new Map(parts.map((part) => [part, true])),
            helper,
          );
        }
      }
    };
    gather(body, new Map());
    return {
      status: 'translated',
      formula: {
        mode: 'jq',
        source: this.#write(body.code),
        ...(body.as ? { as: body.as } : {}),
      },
      helpers,
      constants: [...constants.values()],
      differences: distinctDifferences(differences),
      ...(converts.size > 0
        ? { converts: converts.has('') || [...converts].sort() }
        : {}),
      ...undefinedResult(body.returned),
      ...caughtFallback(body.fallbacks),
    };
  }

  // The top-level binding an identifier or `ns.name` names in `module`, in
  // the module that declares it.
  #find(
    node: t.Node,
    module: HelperModule,
    missing: Missing,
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

  // Where the module that declares a table, each one it was found through and
  // the other modules do more than read it, whatever names they import it by.
  #changesIn(
    { module, local, through }: Declared,
    value: ConstantValue,
    otherImports: TableImport[],
    missing: Missing,
  ): ModulePlace[] {
    let mayBeTable = (named: Named) =>
      named.local === '*'
        ? this.#heldBy(named.module, missing).has(bindingKey({ module, local }))
        : named.module === module && named.local === local;
    // `path` is an import's name, or a property of a namespace import.
    let reads = (path: NodePath, named: Named[]): boolean =>
      named.filter(mayBeTable).every((found) => {
        if (found.local !== '*') {
          return isTableOnlyRead(path, value);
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
              this.#mayExport(found.module, member.node.property.name, missing),
            ))
        );
      });
    let imports = through.flatMap((importer): TableImport[] =>
      importer.ir.imports.map((binding) => ({
        importer,
        local: binding.local,
        named: this.#mayName(binding, importer, missing),
      })),
    );
    let changes = (
      within: HelperModule,
      name: string,
      isRead: (path: NodePath) => boolean,
    ): ModulePlace[] =>
      [
        // A template's own code isn't parsed, so the name's declaration stands
        // for it.
        ...(within.isInTemplate(name) ? [within.declarationOf(name)!] : []),
        ...within
          .references(name)
          .filter((path) => !isRead(path))
          .map(({ node }) => node),
      ].map((node) => ({ module: within.ir.moduleURL, span: spanOf(node) }));
    return uniqWith(
      [
        ...changes(module, local, (path) => isTableOnlyRead(path, value)),
        ...[...imports, ...otherImports]
          .filter(({ named }) => named.some(mayBeTable))
          .flatMap(({ importer, local, named }) =>
            changes(importer, local, (path) => reads(path, named)),
          ),
      ],
      isEqual,
    );
  }

  // Every binding an import or a re-export in `importer` may name. Unlike
  // `#exportOf`, it goes past an `export *` that can't be read, and takes what
  // each of the others has under the name, since any of them may be the one.
  #mayName(
    { specifier, imported }: { specifier: string; imported: string },
    importer: HelperModule,
    missing: Missing,
    visited?: Set<string>,
  ): Named[] {
    let module = this.#imported(specifier, importer, missing);
    if (!module) {
      return [];
    }
    return imported === '*'
      ? [{ module, local: '*' }]
      : this.#mayExport(module, imported, missing, visited);
  }

  #mayExport(
    module: HelperModule,
    imported: string,
    missing: Missing,
    visited = new Set<string>(),
  ): Named[] {
    let step = JSON.stringify([module.ir.moduleURL, imported]);
    if (visited.has(step)) {
      return [];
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
        ? this.#mayName(source, module, missing, visited)
        : [{ module, local: (entry as { local: string }).local }];
    }
    return imported === 'default'
      ? []
      : exports.flatMap((star) =>
          star.exported === '*' && 'from' in star
            ? this.#mayName(
                { specifier: star.from.specifier, imported },
                module,
                missing,
                visited,
              )
            : [],
        );
  }

  // The key of every binding that a namespace import of a module holds,
  // through its re-exports and the namespaces it exports.
  #heldBy(module: HelperModule, missing: Missing): ReadonlySet<string> {
    let known = this.#held.get(module);
    if (known) {
      return known;
    }
    let held = new Set<string>();
    let unread: Missing = new Map();
    let namespaces = new Set([module]);
    for (let namespace of namespaces) {
      for (let entry of namespace.ir.exports) {
        let named =
          entry.exported === '*' && 'from' in entry
            ? this.#mayName(
                { specifier: entry.from.specifier, imported: '*' },
                namespace,
                unread,
              )
            : this.#mayExport(namespace, entry.exported, unread);
        for (let found of named) {
          if (found.local === '*') {
            namespaces.add(found.module);
          } else {
            held.add(bindingKey(found));
          }
        }
      }
    }
    if (unread.size === 0) {
      this.#held.set(module, held);
    }
    for (let [key, read] of unread) {
      missing.set(key, read);
    }
    return held;
  }

  // The module an import read so far names, or undefined when it can't be
  // read. One not read yet is added to `missing`.
  #imported(
    specifier: string,
    importer: HelperModule,
    missing: Missing,
  ): HelperModule | undefined {
    let from = importer.ir.moduleURL;
    let read = this.#imports.get(from);
    if (!read?.has(specifier)) {
      missing.set(JSON.stringify([from, specifier]), () =>
        this.#import(specifier, from),
      );
    }
    return read?.get(specifier);
  }

  // What `importer` gets by an import or a re-export, or `unreadable` when
  // the translator can't tell. The module itself, under the name `*`, when
  // that is what is imported.
  #exportOf(
    { specifier, imported }: { specifier: string; imported: string },
    importer: HelperModule,
    missing: Missing,
    visited?: Set<string>,
  ): Declared | 'unreadable' | undefined {
    let module = this.#imported(specifier, importer, missing);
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
    missing: Missing,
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

// How many nodes the modules a `ParsedModules` keeps may have between them, which
// is enough for any one module.
const MAX_KEPT_NODES = MAX_MODULE_NODES;

// Modules parsed for translators that are made one after another, each let go of
// before the next. It keeps the last ones read, so that few are parsed twice,
// and no more of them than fit in `MAX_KEPT_NODES`.
export class ParsedModules {
  // The least recently read first. By IR, which is another when the source is.
  #kept = new Map<ModuleIR, { read: Promise<HelperModule>; nodes: number }>();
  #nodes = 0;

  read(module: ModuleSource): Promise<HelperModule> {
    let { ir, source } = module;
    let kept = this.#kept.get(ir);
    // A module that doesn't parse has no syntax to hold.
    let nodes = kept?.nodes ?? (ir.parseError ? 0 : estimatedNodes(source));
    this.#drop(ir);
    // Before the module is parsed, so that both aren't held at once.
    for (let oldest of this.#kept.keys()) {
      if (this.#nodes + nodes <= MAX_KEPT_NODES) {
        break;
      }
      this.#drop(oldest);
    }
    let read = kept?.read ?? readHelperModule(module);
    this.#kept.set(ir, { read, nodes });
    this.#nodes += nodes;
    read.catch(() => this.#drop(ir));
    return read;
  }

  #drop(ir: ModuleIR) {
    this.#nodes -= this.#kept.get(ir)?.nodes ?? 0;
    this.#kept.delete(ir);
  }
}

// A name at the top level of a module, or the module itself under `*`.
interface Named {
  module: HelperModule;
  local: string;
}

interface Declared extends Named {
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

// What an import in `importer` may name, under the name `local` there.
interface TableImport {
  importer: HelperModule;
  local: string;
  named: Named[];
}

function bindingKey({ module, local }: Named): string {
  return JSON.stringify([module.ir.moduleURL, local]);
}

type Translated = TranslatedFunction & { constants: ConstantRead[] };

// What a translation needs that isn't read yet, with how to read each.
type Missing = Map<string, () => Promise<unknown>>;

async function readAll(missing: Missing) {
  await Promise.all([...missing.values()].map((read) => read()));
}

interface HelperModule extends ModuleSource {
  // Every name the module declares or imports.
  bindings: ReadonlySet<string>;
  // Its top-level functions, by binding.
  functions: Map<string, HelperFunction>;
  // Its top-level constants whose value is a literal, or an array or object
  // of literals, by binding.
  constants: ReadonlyMap<string, ConstantValue>;
  // Where its code names a top-level binding.
  references(local: string): NodePath[];
  // What declares or imports a top-level binding.
  declarationOf(local: string): t.Node | undefined;
  // Whether a template of it has the name in it.
  isInTemplate(local: string): boolean;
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
      constants: new Map(),
      references: () => [],
      declarationOf: () => undefined,
      isInTemplate: () => false,
      written: new Map(),
      loads: new Set(),
      nextName: helperName,
    };
  }
  let { program, templates } = await parseProgram(source);
  let { bindings } = program.scope;
  setTemplateNames(program.scope, templates);
  // Babel's scope leaves out an enum and a namespace, which are values too.
  let names = new Set(Object.keys(bindings));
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
    } else if (
      (declaration?.type === 'TSEnumDeclaration' ||
        declaration?.type === 'TSModuleDeclaration') &&
      !declaration.declare &&
      declaration.id.type === 'Identifier'
    ) {
      names.add(declaration.id.name);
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
    ...names,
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
    bindings: names,
    functions: new Map(
      found.map(([local, node]) => [
        local,
        { module: ir.moduleURL, local, name: nextName(local), node },
      ]),
    ),
    constants,
    references: (local) => bindings[local]?.referencePaths ?? [],
    declarationOf: (local) =>
      bindings[local]?.path.node ??
      program.node.body.find(({ type }) => type === 'ExportDefaultDeclaration'),
    isInTemplate: (local) => isInTemplate(program.scope, local),
    written,
    loads: loadsOf(program),
    nextName,
  };
}

// The specifiers of the modules that a compiled module loads. The compiler
// drops an import whose names are only types, whether or not it says `type`,
// and an `export … from` whose names all say it.
function loadsOf(program: NodePath<t.Program>): Set<string> {
  let isValue = (local: string) =>
    isInTemplate(program.scope, local) ||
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
