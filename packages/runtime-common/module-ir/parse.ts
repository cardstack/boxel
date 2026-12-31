import { parse as babelParse } from '@babel/parser';
import type { NodePath } from '@babel/traverse';
import type * as t from '@babel/types';

import {
  estimatedNodes,
  hasMoreNodesThan,
  MAX_MODULE_NESTING,
  MAX_MODULE_NODES,
  nestsDeeperThan,
  TOO_DEEP_MESSAGE,
  TOO_LARGE_MESSAGE,
} from '../syntax-nesting.ts';
import { getBabelOptions } from '../babel-options.ts';
import { computeContentHash } from '../content-hash.ts';
import {
  contentTagPreprocessor,
  loadContentTag,
} from '../content-tag-loader.ts';
import { namesRealmModule } from '../realm-prefixes.ts';
import { readHelperLiteral, type HelperLiteral } from './formula.ts';
import { liftIcon, readIcon } from './icons.ts';
import { readLoads, scanLoads } from './loads.ts';
import { readClassMembers } from './members.ts';
import { changeToConst, findOperationChanges } from './operation-changes.ts';
import { baseRealmModuleURL, PlatformNames } from './platform-names.ts';
import {
  findNonStaticPlatformNames,
  programPath,
  ScopeError,
} from './static-names.ts';
import { keyName, spanOf, unwrap, type ReaderContext } from './syntax.ts';
import type {
  ClassIR,
  ExportEntry,
  HelperIR,
  ImportBinding,
  ModuleIR,
  Ref,
  Span,
  Unread,
  UnreadReason,
} from './types.ts';

// Parses one module's authored source into its module IR. It never follows an
// import, never reads another module and never runs any of the module's code.
// A form it doesn't recognize becomes an `unread` marker, or is passed over
// quietly when nothing in the IR could depend on it; a module that doesn't
// parse at all gives an IR holding only `parseError`.
//
// The same bytes give the same IR, byte for byte: every list is in source
// order, every object is built with its keys in a fixed order, and nothing
// outside `moduleURL` and `source` is read.
//
// It reads imports, exports, the modules the module loads, each class's header
// and members (fields with their options and formulas, operations, primitives
// and serializer names, serialization hook overrides), bindings built by
// `enumField`, exported BXL helpers, and the markup of template-literal icons.
export async function parseModuleIR(
  moduleURL: string,
  source: string,
): Promise<ModuleIR> {
  // content-tag failing to load says nothing about the module, and must not
  // be stored as its parse error.
  if (hasTemplates(source)) {
    await loadContentTag();
  }
  return parseModuleIRSync(moduleURL, source);
}

function hasTemplates(source: string): boolean {
  return source.includes('<template');
}

class TooDeep extends Error {}

class TooLarge extends Error {}

function isStackOverflow(error: unknown): boolean {
  return (
    error instanceof RangeError &&
    error.message.includes('Maximum call stack size exceeded')
  );
}

// `parseModuleIR` for a caller that can't wait, such as an ESLint rule.
// content-tag must be loaded already (see `contentTagPreprocessor`).
export function parseModuleIRSync(moduleURL: string, source: string): ModuleIR {
  let contentHash = computeContentHash(source);
  let program: NodePath<t.Program>;
  let templates: Templates = new Map();
  let js = source;
  try {
    // Checked before anything is parsed, then exactly, before the scopes are
    // tracked, which takes twice the memory the parse did.
    if (estimatedNodes(source) > MAX_MODULE_NODES) {
      throw new TooLarge();
    }
    if (hasTemplates(source)) {
      js = blankTemplates(source, templates);
    }
    let file = parseScript(js);
    if (hasMoreNodesThan(file, MAX_MODULE_NODES)) {
      throw new TooLarge();
    }
    if (nestsDeeperThan(file, MAX_MODULE_NESTING)) {
      throw new TooDeep();
    }
    program = programPath(file);
  } catch (error) {
    // Babel runs out of stack only on a module nested far deeper than the
    // limit, so a module past it gets the same parse error on any thread.
    let isTooLarge = error instanceof TooLarge;
    let limit = isTooLarge
      ? TOO_LARGE_MESSAGE
      : error instanceof TooDeep || isStackOverflow(error)
        ? TOO_DEEP_MESSAGE
        : undefined;
    let parseError = limit
      ? { message: limit, span: { start: 0, end: 0 } }
      : parseErrorOf(error, source);
    if (!parseError) {
      // Not a syntax error: the result would depend on the machine rather
      // than the bytes.
      throw error;
    }
    return {
      moduleURL,
      contentHash,
      imports: [],
      exports: [],
      // The browser loads the module, so what it imports is still part of what
      // the cards that reach it depend on.
      loads: isTooLarge ? scanLoads(source, hasTemplates(source)) : [],
      classes: [],
      helpers: [],
      built: [],
      factories: [],
      icons: {},
      unread: [],
      parseError,
    };
  }
  let reader = new ModuleReader(
    program,
    templates,
    baseRealmModuleURL(moduleURL),
  );
  return {
    moduleURL,
    contentHash,
    imports: reader.imports,
    exports: reader.exports,
    // Blanking changes the text of every template.
    loads: readLoads(program, {
      any: js !== source,
      expression: [...templates.values()].some((t) => t.expression),
    }),
    classes: reader.classes,
    helpers: reader.helpers,
    built: reader.built,
    factories: reader.factories,
    icons: reader.icons,
    ...(reader.inheritedChanges.length > 0
      ? {
          inheritedChanges: reader.inheritedChanges.sort(
            (a, b) => a.span.start - b.span.start,
          ),
        }
      : {}),
    unread: reader.unread.sort(
      (a, b) => a.span.start - b.span.start || a.span.end - b.span.end,
    ),
  };
}

// The contents of each template, and whether it is in expression position
// rather than a class body, by the offset its `<template>` starts at.
type Templates = Map<number, { contents: string; expression: boolean }>;

// Replaces each `<template>` with JavaScript of exactly the same UTF-16
// length, so Babel can parse the module and every offset it reports is an
// offset into the authored source. A template in expression position becomes
// `void` and a blank template literal; `void` can't continue the expression
// before it, so a template after a statement with no semicolon still starts a
// statement of its own, as it does for content-tag. One in a class body
// becomes an empty static block. Line breaks are kept, so line numbers in a
// parse error stay right too. Each template is added to `templates`.
function blankTemplates(source: string, templates: Templates): string {
  // content-tag's offsets come out short when the source starts with a byte
  // order mark, so it parses the source without one and the offsets are
  // moved back.
  let bom = source.startsWith('\uFEFF') ? 1 : 0;
  let parsed = contentTagPreprocessor().parse(source.slice(bom));
  let output = '';
  let offset = 0;
  for (let template of parsed) {
    let start = template.range.startUtf16Codepoint + bom;
    let end = template.range.endUtf16Codepoint + bom;
    let [open, close] =
      template.type === 'class-member' ? ['static{', '}'] : ['void`', '`'];
    templates.set(start, {
      contents: template.contents,
      expression: template.type === 'expression',
    });
    let filler = source
      .slice(start + open.length, end - close.length)
      .replace(/[^\r\n]/g, ' ');
    output += source.slice(offset, start) + open + filler + close;
    offset = end;
  }
  return output + source.slice(offset);
}

// Parses a module whose templates are blanked. No one Babel plugin reads every
// decorator the compiler accepts: `decorators-legacy` rejects one after
// `export`, and `decorators` rejects one on a parameter. A module with both gets
// a parse error, though it compiles. When neither plugin reads a module, the
// first one's error says what is wrong with it, unless that error is about a
// decorator.
function parseScript(js: string): t.File {
  let options = { ...getBabelOptions(), tokens: false };
  try {
    return babelParse(js, options);
  } catch (error) {
    if (error instanceof RangeError) {
      throw error;
    }
    try {
      return babelParse(js, {
        ...options,
        plugins: options.plugins.map((plugin) =>
          plugin === 'decorators-legacy' ? 'decorators' : plugin,
        ),
      });
    } catch (retryError) {
      if (retryError instanceof RangeError) {
        throw retryError;
      }
      let { pos } = error as { pos?: number };
      throw pos !== undefined && js[pos] === '@' ? retryError : error;
    }
  }
}

// The program of a module that parses, with its scope tracked. Every offset in
// it is an offset into the authored source. `templates` holds the contents of
// each template, which the program doesn't have.
export async function parseProgram(
  source: string,
): Promise<{ program: NodePath<t.Program>; templates: string[] }> {
  let js = source;
  let templates: Templates = new Map();
  if (source.includes('<template')) {
    await loadContentTag();
    js = blankTemplates(source, templates);
  }
  let program = programPath(parseScript(js));
  return {
    program,
    templates: [...templates.values()].map((t) => t.contents),
  };
}

// The parse error a syntax error from Babel or content-tag gives, or undefined
// for any other error.
function parseErrorOf(
  error: unknown,
  source: string,
): { message: string; span: Span } | undefined {
  let e = error as {
    message?: string;
    pos?: number;
    source_code?: string;
  };
  if (error instanceof ScopeError) {
    return {
      message: error.message,
      span: { start: error.node.start!, end: error.node.end! },
    };
  }
  // Babel reports a UTF-16 offset.
  if (typeof e?.pos === 'number') {
    return {
      message: String(e.message),
      span: { start: e.pos, end: e.pos },
    };
  }
  // content-tag reports `Parse Error at <anon>:line:column: …` and explains
  // the problem on the line of its `source_code` that starts with `×`.
  if (typeof e?.source_code !== 'string') {
    return undefined;
  }
  let message = String(e.message);
  let reason = e.source_code
    .split('\n')
    .find((line) => line.trim().startsWith('×'))
    ?.trim()
    .slice(1)
    .trim();
  let at = /:(\d+):(\d+)/.exec(message);
  let start = at ? offsetOf(source, Number(at[1]), Number(at[2])) : 0;
  return {
    message: reason ? `${reason} (${at ? `${at[1]}:${at[2]}` : ''})` : message,
    span: { start, end: start },
  };
}

function offsetOf(source: string, line: number, column: number): number {
  let offset = 0;
  for (let i = 1; i < line; i++) {
    let next = source.indexOf('\n', offset);
    if (next === -1) {
      return source.length;
    }
    offset = next + 1;
  }
  return Math.min(offset + Math.max(column - 1, 0), source.length);
}

function nameOf(node: t.Identifier | t.StringLiteral): string {
  return node.type === 'Identifier' ? node.name : node.value;
}

class ModuleReader {
  imports: ImportBinding[] = [];
  exports: ExportEntry[] = [];
  classes: ClassIR[] = [];
  helpers: HelperIR[] = [];
  built: ModuleIR['built'] = [];
  factories: string[] = [];
  icons: Record<string, string> = {};
  inheritedChanges: NonNullable<ModuleIR['inheritedChanges']> = [];
  unread: Unread[] = [];
  #operationMarkers = new Map<t.Node, Unread>();
  #topLevel: Set<string>;
  #importsByLocal = new Map<string, ImportBinding>();
  // Local name → the name its own declaration exports it under.
  #declaredExports = new Map<string, string>();
  // Top-level names bound to a class in the module: the only names an
  // `extends` may name as a local Ref.
  #classBound = new Set<string>();
  #platform: PlatformNames;
  #templates: Templates;
  #ctx: ReaderContext;
  // Module-level `fx` and `jq` literals, by binding; each is a helper under
  // every name the module exports it as.
  #helperLiterals = new Map<string, HelperLiteral>();
  // The contents of each template a module-level `const` or the default
  // export is, by name.
  #templateBindings = new Map<string, string>();

  constructor(
    programPath: NodePath<t.Program>,
    templates: Templates,
    baseModuleURL: string | undefined,
  ) {
    let program = programPath.node;
    this.#templates = templates;
    // Imports are hoisted, so a class can extend a binding imported below
    // it: read every import before anything that refers to one.
    for (let statement of program.body) {
      if (statement.type === 'ImportDeclaration') {
        this.#readImport(statement);
      }
    }
    this.#topLevel = topLevelNames(program);
    this.#platform = new PlatformNames(
      this.imports,
      baseModuleURL,
      this.#topLevel,
    );
    // Class declarations are hoisted and a class may extend a binding
    // declared below it, so every class-bound name is known before any
    // `extends` is read.
    for (let statement of program.body) {
      this.#collectClassBound(statement);
    }
    let consts = moduleConsts(program);
    let constChanges = new Map<string, t.Node | undefined>();
    let exportedLocals = exportedLocalNames(program);
    this.#ctx = {
      platform: this.#platform,
      refOf: (node) => this.#refOf(node),
      // `#helperLiterals` fills in source order, so it holds only the helpers
      // above the class being read. One below it isn't initialized yet when
      // the browser runs the class.
      localHelper: (node) =>
        node.type === 'Identifier' &&
        this.#helperLiterals.has(node.name) &&
        exportedLocals.has(node.name)
          ? { kind: 'local', name: node.name }
          : undefined,
      marker: (reason, node) => this.#marker(reason, node),
      consts,
      changeTo: (name, value) => {
        if (!constChanges.has(name)) {
          constChanges.set(name, changeToConst(programPath, name, value));
        }
        return constChanges.get(name);
      },
      inlineDefinition: (node, local) =>
        this.#readInlineDefinition(node, local),
      inBaseRealm: baseModuleURL !== undefined,
    };
    for (let statement of program.body) {
      this.#readStatement(statement);
    }
    this.classes = this.classes.map(({ local, form, ...rest }) => {
      let exportedAs = this.#declaredExports.get(local);
      return {
        local,
        form,
        ...(exportedAs !== undefined ? { exportedAs } : {}),
        ...rest,
      };
    });
    let exported = new Set(
      this.exports.flatMap((e) => ('local' in e ? [e.local] : [])),
    );
    this.built = this.built.filter(({ local }) => exported.has(local));
    this.factories = factoriesOf(programPath, (node) =>
      this.#isEnumField(node)
        ? 'enumField'
        : node.type === 'CallExpression' &&
            this.#platform.is(node.callee, 'mark-definition', 'markDefinition')
          ? 'markDefinition'
          : undefined,
    );
    this.#readHelpers();
    this.#liftIcons(programPath);
    findOperationChanges(
      programPath,
      this,
      (operation, change) => {
        operation.declaration = this.#marker('operation-form', change);
      },
      (through, name, change) => {
        this.inheritedChanges.push({
          through,
          ...(name !== undefined ? { name } : {}),
          span: spanOf(change),
        });
      },
    );
    // A use inside a form that already has a marker isn't reported again:
    // each form gets one reason code (ADR 066 §1.9).
    let marked = [...this.unread];
    findNonStaticPlatformNames(programPath, this.#platform, (node) => {
      let span = spanOf(node);
      if (
        !marked.some(
          (m) => m.span.start <= span.start && span.end <= m.span.end,
        )
      ) {
        this.#marker('platform-name-not-static', node);
      }
    });
  }

  // A helper is an `fx` or `jq` literal holding a `def`, under each name the
  // module exports it as, in the order the literals appear.
  #readHelpers() {
    for (let [local, literal] of this.#helperLiterals) {
      for (let entry of this.exports) {
        if (!('local' in entry) || entry.local !== local) {
          continue;
        }
        if (literal.interpolated) {
          this.#marker('bxl-interpolation', literal.node);
          break;
        }
        this.helpers.push({
          exported: entry.exported,
          defName: literal.defName,
          mode: literal.mode,
          source: literal.source,
          span: spanOf(literal.node),
        });
      }
    }
  }

  // The markup of each template-literal icon that a class in the module names
  // or that the module exports, for a class elsewhere to import. Any other
  // template is part of a component, and no icon can be it.
  #liftIcons(programPath: NodePath<t.Program>) {
    let names = new Set<string>();
    for (let { icon } of this.classes) {
      if (icon && 'local' in icon) {
        names.add(icon.local);
      }
    }
    for (let entry of this.exports) {
      if ('local' in entry) {
        names.add(entry.local);
      }
    }
    for (let [local, template] of this.#templateBindings) {
      let markup = names.has(local)
        ? liftIcon(template, programPath.scope)
        : undefined;
      if (markup !== undefined) {
        this.icons[local] = markup;
      }
    }
  }

  // The contents of the template an expression is, if it is one.
  #templateOf(expression: t.Node): string | undefined {
    return expression.type === 'UnaryExpression' &&
      expression.operator === 'void'
      ? this.#templates.get(expression.start!)?.contents
      : undefined;
  }

  // A class declaration, or a binding whose value is a class expression, an
  // enumField call or a markDefinition call. A class with no `extends` counts
  // too: it is a class in the module, though never a definition.
  #collectClassBound(node: t.Statement) {
    if (
      node.type === 'ExportNamedDeclaration' ||
      node.type === 'ExportDefaultDeclaration'
    ) {
      if (node.declaration && node.declaration.type !== 'ClassExpression') {
        this.#collectClassBound(node.declaration as t.Statement);
      }
      return;
    }
    if (node.type === 'ClassDeclaration' && node.id && !node.declare) {
      this.#classBound.add(node.id.name);
    } else if (node.type === 'VariableDeclaration' && !node.declare) {
      for (let declarator of node.declarations) {
        if (declarator.id.type !== 'Identifier' || !declarator.init) {
          continue;
        }
        let init = unwrap(declarator.init);
        if (
          init.type === 'ClassExpression' ||
          (init.type === 'CallExpression' &&
            (this.#isEnumField(init) ||
              this.#platform.is(
                init.callee,
                'mark-definition',
                'markDefinition',
              )))
        ) {
          this.#classBound.add(declarator.id.name);
        }
      }
    }
  }

  #readImport(node: t.ImportDeclaration) {
    if (node.importKind === 'type' || node.importKind === 'typeof') {
      return;
    }
    let specifier = node.source.value;
    for (let s of node.specifiers) {
      let imported: string;
      if (s.type === 'ImportDefaultSpecifier') {
        imported = 'default';
      } else if (s.type === 'ImportNamespaceSpecifier') {
        imported = '*';
      } else {
        if (s.importKind === 'type' || s.importKind === 'typeof') {
          continue;
        }
        imported = nameOf(s.imported);
      }
      let binding = { local: s.local.name, specifier, imported };
      this.imports.push(binding);
      this.#importsByLocal.set(binding.local, binding);
    }
  }

  #readStatement(node: t.Statement) {
    switch (node.type) {
      case 'ClassDeclaration':
        if (!node.declare) {
          this.#readClass(node, node.id?.name ?? 'default');
        }
        return;
      case 'VariableDeclaration':
        this.#readVariables(node);
        return;
      case 'ExpressionStatement': {
        // A template on its own at the top level is the module's default
        // export, a template-only component.
        let template = this.#templateOf(node.expression);
        if (template !== undefined) {
          this.#templateBindings.set('default', template);
          this.exports.push({ exported: 'default', local: 'default' });
        }
        return;
      }
      case 'ExportNamedDeclaration':
        this.#readExportNamed(node);
        return;
      case 'ExportDefaultDeclaration':
        this.#readExportDefault(node);
        return;
      case 'ExportAllDeclaration':
        if (node.exportKind !== 'type') {
          this.exports.push({
            exported: '*',
            from: { specifier: node.source.value, imported: '*' },
          });
        }
        return;
      default:
        return;
    }
  }

  // An export written on the declaration itself, as opposed to a separate
  // `export { … }` or `export default Name`.
  #exportDeclared(exported: string, local: string) {
    this.exports.push({ exported, local });
    this.#declaredExports.set(local, exported);
  }

  #readExportNamed(node: t.ExportNamedDeclaration) {
    if (node.exportKind === 'type') {
      return;
    }
    let declaration = node.declaration;
    if (declaration) {
      if ('declare' in declaration && declaration.declare) {
        return;
      }
      switch (declaration.type) {
        case 'ClassDeclaration':
        case 'FunctionDeclaration':
        case 'TSEnumDeclaration':
        case 'TSModuleDeclaration': {
          if (declaration.id?.type !== 'Identifier') {
            return;
          }
          let local = declaration.id.name;
          if (declaration.type === 'ClassDeclaration') {
            this.#readClass(declaration, local);
          }
          this.#exportDeclared(local, local);
          return;
        }
        case 'VariableDeclaration':
          for (let declarator of declaration.declarations) {
            for (let local of bindingNames(declarator.id)) {
              this.#exportDeclared(local, local);
            }
          }
          this.#readVariables(declaration);
          return;
        default:
          // Interfaces, type aliases and other type-only declarations.
          return;
      }
    }
    for (let s of node.specifiers) {
      if (s.type === 'ExportSpecifier') {
        if (s.exportKind === 'type') {
          continue;
        }
        let exported = nameOf(s.exported);
        if (node.source) {
          this.exports.push({
            exported,
            from: { specifier: node.source.value, imported: nameOf(s.local) },
          });
        } else {
          this.exports.push({ exported, local: s.local.name });
        }
      } else if (node.source) {
        // `export * as ns from './x'`, and `export v from './x'`.
        this.exports.push({
          exported: nameOf(s.exported as t.Identifier | t.StringLiteral),
          from: {
            specifier: node.source.value,
            imported: s.type === 'ExportNamespaceSpecifier' ? '*' : 'default',
          },
        });
      }
    }
  }

  #readExportDefault(node: t.ExportDefaultDeclaration) {
    let declaration = node.declaration;
    switch (declaration.type) {
      case 'ClassDeclaration':
      case 'FunctionDeclaration': {
        let local = declaration.id?.name ?? 'default';
        if (declaration.type === 'ClassDeclaration') {
          this.#readClass(declaration, local);
        }
        this.#exportDeclared('default', local);
        return;
      }
      case 'TSDeclareFunction':
        return;
      default: {
        // An interface, which Babel's types leave out here.
        if ((declaration.type as string) === 'TSInterfaceDeclaration') {
          return;
        }
        let expression = unwrap(declaration);
        let helper = readHelperLiteral(expression, this.#ctx);
        if (helper) {
          this.#helperLiterals.set('default', helper);
        }
        if (expression.type === 'Identifier') {
          this.exports.push({ exported: 'default', local: expression.name });
          return;
        }
        let template = this.#templateOf(expression);
        if (template !== undefined) {
          this.#templateBindings.set('default', template);
        }
        // A default export built by a call has no binding of its own.
        this.#readBuilt(expression, 'default', spanOf(declaration));
        this.#exportDeclared('default', 'default');
      }
    }
  }

  #readVariables(node: t.VariableDeclaration) {
    if (node.declare) {
      return;
    }
    for (let declarator of node.declarations) {
      if (declarator.id.type === 'Identifier' && declarator.init) {
        let helper = readHelperLiteral(declarator.init, this.#ctx);
        if (helper) {
          this.#helperLiterals.set(declarator.id.name, helper);
        }
        let template = this.#templateOf(unwrap(declarator.init));
        if (template !== undefined && node.kind === 'const') {
          this.#templateBindings.set(declarator.id.name, template);
        }
        this.#readBuilt(
          unwrap(declarator.init),
          declarator.id.name,
          spanOf(declarator),
        );
      }
    }
  }

  // A binding whose value a call or a class expression builds. Only
  // `enumField(Base, { … })` is read, alone or inside `markDefinition(…)`.
  // The parser sees through `markDefinition` and judges what is inside:
  // anything else there is a class built by a function, which no definition
  // can depend on and still be read. A class expression gets the same marker,
  // but is read as a declaration is: its parent says whether it is a
  // definition at all, since a component may be written as one too. Any other
  // call is recorded in `built` when the module exports it, without a marker:
  // only the function it calls, which may be in another module, says whether
  // it built a class.
  #readBuilt(expression: t.Node, local: string, span: Span) {
    if (expression.type === 'ClassExpression') {
      // A class with no `extends` is never a definition (see #readClass).
      if (expression.superClass) {
        this.#marker('class-factory', expression);
        this.#readClass(expression, local);
      }
      return;
    }
    if (expression.type !== 'CallExpression') {
      return;
    }
    if (
      this.#platform.is(expression.callee, 'mark-definition', 'markDefinition')
    ) {
      let inner = expression.arguments[0];
      let unwrapped = inner ? unwrap(inner) : undefined;
      if (unwrapped && this.#isEnumField(unwrapped)) {
        this.#readEnumField(unwrapped as t.CallExpression, local, span);
      } else {
        this.#pushFactory(local, inner ?? expression, span);
      }
      return;
    }
    if (this.#isEnumField(expression)) {
      this.#readEnumField(expression, local, span);
      return;
    }
    let callee = this.#calleeOf(expression.callee);
    if (callee) {
      this.built.push({ local, callee, span });
    }
  }

  // The function a call names: an import, a member of a namespace import, or
  // a module-level binding.
  #calleeOf(node: t.Node): Ref | undefined {
    let callee = unwrap(node);
    if (
      callee.type === 'Identifier' &&
      !this.#importsByLocal.has(callee.name)
    ) {
      return this.#topLevel.has(callee.name)
        ? { kind: 'local', name: callee.name }
        : undefined;
    }
    return this.#refOf(callee);
  }

  // `contains(enumField(Base, { … }))`, with or without `markDefinition(…)`
  // around the call: the same class a binding would give, under `local`. A
  // later field of the same name replaces it, as it replaces the field.
  #readInlineDefinition(node: t.Node, local: string): Ref | undefined {
    let marked =
      node.type === 'CallExpression' &&
      this.#platform.is(node.callee, 'mark-definition', 'markDefinition');
    let call =
      marked && (node as t.CallExpression).arguments[0]
        ? unwrap((node as t.CallExpression).arguments[0])
        : node;
    if (!this.#isEnumField(call)) {
      return undefined;
    }
    this.classes = this.classes.filter((c) => c.local !== local);
    this.#readEnumField(call as t.CallExpression, local, spanOf(node));
    return { kind: 'local', name: local };
  }

  // A binding the parser can't read as a class: recorded with a
  // `class-factory` marker in place of `extends`, so a definition that reaches
  // it is rejected.
  #pushFactory(local: string, builtBy: t.Node, span: Span) {
    this.classes.push({
      local,
      form: 'class',
      extends: this.#marker('class-factory', builtBy),
      fields: [],
      operations: [],
      overrides: [],
      span,
    });
  }

  #isEnumField(node: t.Node): boolean {
    return (
      node.type === 'CallExpression' &&
      this.#platform.is(node.callee, 'enum', 'default')
    );
  }

  // `enumField(Base, config)` is a subclass of `Base` whose `displayName` and
  // `icon` come from the literal config or are inherited. `options` is
  // configuration, and not recorded.
  #readEnumField(call: t.CallExpression, local: string, span: Span) {
    let [base, configArg] = call.arguments;
    let parent = base ? unwrap(base) : undefined;
    let config = configArg ? unwrap(configArg) : undefined;
    let nameBy = config && decidedBy(config, 'displayName');
    let displayName =
      nameBy?.type === 'ObjectProperty' && !nameBy.computed
        ? this.#displayNameOf(nameBy.value)
        : nameBy && this.#marker('non-literal-display-name', nameBy);
    let iconBy = config && decidedBy(config, 'icon');
    let icon: ClassIR['icon'];
    if (iconBy && iconBy === nameBy) {
      // A spread, a computed key or a config that isn't an object literal may
      // set both. It is one form, so it gets one marker (ADR 066 §1.9), held
      // in both places.
      icon = displayName as Unread;
    } else if (iconBy) {
      icon = readIcon(
        iconBy.type === 'ObjectProperty' && !iconBy.computed
          ? iconBy.value
          : undefined,
        iconBy,
        this.#ctx,
      );
    }
    this.classes.push({
      local,
      form: 'enumField',
      extends:
        (parent && this.#refOf(parent)) ??
        this.#marker('non-literal-extends', base ?? call),
      ...(displayName !== undefined ? { displayName } : {}),
      ...(icon ? { icon } : {}),
      fields: [],
      operations: [],
      overrides: [],
      span,
    });
  }

  // A class with no `extends` can never reach a base realm card or field
  // class, so it is never a definition, and is left out.
  #readClass(node: t.ClassDeclaration | t.ClassExpression, local: string) {
    if (!node.superClass) {
      return;
    }
    let parent = unwrap(node.superClass);
    let extendsRef =
      this.#refOf(parent) ??
      this.#marker('non-literal-extends', node.superClass);
    let displayName: string | Unread | undefined;
    for (let member of node.body.body) {
      if (
        (member.type === 'ClassProperty' ||
          member.type === 'ClassMethod' ||
          member.type === 'ClassAccessorProperty') &&
        member.static &&
        !member.computed &&
        !('declare' in member && member.declare) &&
        keyName(member.key) === 'displayName'
      ) {
        if (member.type === 'ClassProperty' && member.value) {
          displayName = this.#displayNameOf(member.value);
        } else {
          // A getter, or a declaration with no value.
          displayName = this.#marker('non-literal-display-name', member);
        }
      }
    }
    // Members may record classes of their own, which follow this one in
    // source order.
    let at = this.classes.length;
    let {
      icon,
      captures,
      fields,
      operations,
      unreadMembers,
      otherMembers,
      primitive,
      serializerName,
      overrides,
    } = readClassMembers(node.body, local, this.#ctx);
    this.classes.splice(at, 0, {
      local,
      form: 'class',
      extends: extendsRef,
      ...(displayName !== undefined ? { displayName } : {}),
      ...(icon ? { icon } : {}),
      ...(captures ? { captures } : {}),
      fields,
      operations,
      ...(unreadMembers ? { unreadMembers } : {}),
      ...(otherMembers ? { otherMembers } : {}),
      ...(primitive ? { primitive } : {}),
      ...(serializerName !== undefined ? { serializerName } : {}),
      overrides,
      span: spanOf(node),
    });
  }

  // A string literal, or a template literal with no substitutions. Anything
  // else is a `non-literal-display-name` marker, held in place so the
  // resolver rejects the definitions that reach it.
  #displayNameOf(node: t.Node): string | Unread {
    let value = unwrap(node);
    if (value.type === 'StringLiteral') {
      return value.value;
    }
    if (value.type === 'TemplateLiteral' && value.expressions.length === 0) {
      return value.quasis[0].value.cooked ?? value.quasis[0].value.raw;
    }
    return this.#marker('non-literal-display-name', node);
  }

  // An identifier bound to an import or to a class in this module, or
  // `ns.Name` on a namespace import. Any other expression is not a reference:
  // an identifier bound to anything else, such as `const Base = Mixin(X)` or
  // the global `Error`, could hide a class the parser can't read.
  #refOf(node: t.Node): Ref | undefined {
    if (node.type === 'Identifier') {
      let binding = this.#importsByLocal.get(node.name);
      if (!binding) {
        return this.#classBound.has(node.name)
          ? { kind: 'local', name: node.name }
          : undefined;
      }
      if (binding.imported === '*') {
        return undefined;
      }
      return {
        kind: 'import',
        specifier: binding.specifier,
        imported: binding.imported,
      };
    }
    if (
      node.type === 'MemberExpression' &&
      !node.computed &&
      node.object.type === 'Identifier' &&
      node.property.type === 'Identifier'
    ) {
      let binding = this.#importsByLocal.get(node.object.name);
      if (binding?.imported === '*') {
        return {
          kind: 'namespace',
          specifier: binding.specifier,
          member: node.property.name,
        };
      }
    }
    return undefined;
  }

  // Code that changes several operations, or a constant several use, gets one
  // marker, held in each.
  #marker(reason: UnreadReason, node: t.Node): Unread {
    let known = this.#operationMarkers.get(node);
    if (known && reason === 'operation-form') {
      return known;
    }
    let marker: Unread = { kind: 'unread', reason, span: spanOf(node) };
    this.unread.push(marker);
    if (reason === 'operation-form') {
      this.#operationMarkers.set(node, marker);
    }
    return marker;
  }
}

// The node that decides what an `enumField` config sets `key` to: the last
// property that sets it, or may set it, as a spread or a computed key may. A
// config that isn't an object literal decides every key.
function decidedBy(config: t.Node, key: string): t.Node | undefined {
  if (config.type !== 'ObjectExpression') {
    return config;
  }
  return [...config.properties]
    .reverse()
    .find(
      (property) =>
        property.type === 'SpreadElement' ||
        property.computed ||
        keyName(property.key) === key,
    );
}

// The module-level `const`s with a single name, exported or not, with where
// each declaration ends.
function moduleConsts(program: t.Program): ReaderContext['consts'] {
  let consts: ReaderContext['consts'] = new Map();
  for (let statement of program.body) {
    let declaration =
      statement.type === 'ExportNamedDeclaration' ||
      statement.type === 'ExportDefaultDeclaration'
        ? statement.declaration
        : statement;
    if (
      declaration?.type !== 'VariableDeclaration' ||
      declaration.kind !== 'const'
    ) {
      continue;
    }
    for (let declarator of declaration.declarations) {
      if (declarator.id.type === 'Identifier' && declarator.init) {
        consts.set(declarator.id.name, {
          init: declarator.init,
          end: declarator.end!,
        });
      }
    }
  }
  return consts;
}

// The top-level bindings the module exports, wherever the export is written.
function exportedLocalNames(program: t.Program): Set<string> {
  let names = new Set<string>();
  for (let node of program.body) {
    if (node.type === 'ExportNamedDeclaration' && !node.source) {
      if (node.declaration?.type === 'VariableDeclaration') {
        for (let { id } of node.declaration.declarations) {
          bindingNames(id).forEach((name) => names.add(name));
        }
      }
      for (let specifier of node.specifiers) {
        if (specifier.type === 'ExportSpecifier') {
          names.add(specifier.local.name);
        }
      }
    }
  }
  return names;
}

// The module-level functions, declared or bound to a function expression,
// that return a class or an `enumField` call. A class built on a package's,
// such as a Glimmer component, or on a global, such as `Error`, isn't one.
function factoriesOf(
  program: NodePath<t.Program>,
  platformCall: PlatformCall,
): string[] {
  let factories: string[] = [];
  let consider = (name: string, fn: NodePath<t.Function>) => {
    if (returnedValues(fn).some((value) => builds(value, fn, platformCall))) {
      factories.push(name);
    }
  };
  for (let statement of program.get('body')) {
    let declaration: NodePath =
      statement.isExportNamedDeclaration() ||
      statement.isExportDefaultDeclaration()
        ? (statement.get('declaration') as NodePath)
        : statement;
    if (declaration.isFunctionDeclaration() && declaration.node.id) {
      consider(declaration.node.id.name, declaration);
    } else if (declaration.isVariableDeclaration()) {
      for (let declarator of declaration.get('declarations')) {
        let id = declarator.node.id;
        let init = declarator.get('init');
        if (
          id.type === 'Identifier' &&
          (init.isArrowFunctionExpression() || init.isFunctionExpression())
        ) {
          consider(id.name, init);
        }
      }
    }
  }
  return factories;
}

// A function's expression body, or what each `return` in its own body returns.
function returnedValues(fn: NodePath<t.Function>): NodePath[] {
  let body = fn.get('body') as NodePath;
  if (!body.isBlockStatement()) {
    return [body];
  }
  let values: NodePath[] = [];
  body.traverse({
    Function(path) {
      path.skip();
    },
    ReturnStatement(path) {
      let argument = path.get('argument');
      if (argument.node) {
        values.push(argument as NodePath);
      }
    },
  });
  return values;
}

// Which platform call, if either, a call to a function that builds a class
// may be.
type PlatformCall = (
  node: t.Node,
) => 'enumField' | 'markDefinition' | undefined;

// Whether a value `fn` returns is an `enumField` call, or a class `fn`
// declares on a parent that a realm may serve: directly, through a binding
// `fn` declares, in either branch of a conditional, or wrapped in
// `markDefinition`. `seen` stops bindings that refer to each other.
function builds(
  value: NodePath,
  fn: NodePath<t.Function>,
  platformCall: PlatformCall,
  seen = new Set<t.Node>(),
): boolean {
  while (
    value.isParenthesizedExpression() ||
    value.isTSAsExpression() ||
    value.isTSSatisfiesExpression() ||
    value.isTSNonNullExpression()
  ) {
    value = value.get('expression') as NodePath;
  }
  if (seen.has(value.node)) {
    return false;
  }
  seen.add(value.node);
  let again = (next: NodePath) => builds(next, fn, platformCall, seen);
  let call = platformCall(value.node);
  if (call === 'enumField') {
    return true;
  }
  if (call === 'markDefinition') {
    let [argument] = value.get('arguments') as NodePath[];
    return argument ? again(argument) : false;
  }
  if (value.isConditionalExpression()) {
    return (
      again(value.get('consequent') as NodePath) ||
      again(value.get('alternate') as NodePath)
    );
  }
  if (value.isIdentifier()) {
    let declared = value.scope.getBinding(value.node.name)?.path;
    if (!declared?.isDescendant(fn)) {
      return false;
    }
    if (declared.isVariableDeclarator()) {
      let init = declared.get('init') as NodePath;
      return init.node ? again(init) : false;
    }
    value = declared;
  }
  if (!value.isClass()) {
    return false;
  }
  let parent = value.get('superClass') as NodePath;
  return parent.node ? !outsideRealms(parent) : false;
}

// Whether a class's parent is a global or comes from a package, so it can't
// be a definition. One the parser can't follow, such as a call, may be.
function outsideRealms(parent: NodePath): boolean {
  let name = parent.isIdentifier()
    ? parent.node.name
    : parent.isMemberExpression() && parent.node.object.type === 'Identifier'
      ? parent.node.object.name
      : undefined;
  if (name === undefined) {
    return false;
  }
  let binding = parent.scope.getBinding(name);
  if (!binding) {
    return true;
  }
  let declaration = binding.path.parentPath;
  return binding.kind === 'module' && declaration?.isImportDeclaration()
    ? !namesRealmModule(declaration.node.source.value)
    : false;
}

// The names the module declares at its top level, exported or not.
function topLevelNames(program: t.Program): Set<string> {
  let names = new Set<string>();
  for (let statement of program.body) {
    let declaration =
      statement.type === 'ExportNamedDeclaration' ||
      statement.type === 'ExportDefaultDeclaration'
        ? statement.declaration
        : statement;
    if (
      (declaration?.type === 'FunctionDeclaration' ||
        declaration?.type === 'ClassDeclaration') &&
      declaration.id
    ) {
      names.add(declaration.id.name);
    } else if (declaration?.type === 'VariableDeclaration') {
      for (let declarator of declaration.declarations) {
        bindingNames(declarator.id).forEach((name) => names.add(name));
      }
    }
  }
  return names;
}

// The names a declaration binds, destructuring included, in source order.
function bindingNames(node: t.LVal | t.Node): string[] {
  switch (node.type) {
    case 'Identifier':
      return [node.name];
    case 'ObjectPattern':
      return node.properties.flatMap((p) =>
        p.type === 'RestElement'
          ? bindingNames(p.argument)
          : bindingNames(p.value),
      );
    case 'ArrayPattern':
      return node.elements.flatMap((e) => (e ? bindingNames(e) : []));
    case 'AssignmentPattern':
      return bindingNames(node.left);
    case 'RestElement':
      return bindingNames(node.argument);
    default:
      return [];
  }
}
