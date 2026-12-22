import { parse as babelParse } from '@babel/parser';
import type { NodePath } from '@babel/traverse';
import type * as t from '@babel/types';

import { getBabelOptions } from '../babel-options.ts';
import { computeContentHash } from '../content-hash.ts';
import {
  contentTagPreprocessor,
  loadContentTag,
} from '../content-tag-loader.ts';
import { baseRealmAliasURL } from '../realm-prefixes.ts';
import { readHelperLiteral, type HelperLiteral } from './formula.ts';
import { readClassMembers } from './members.ts';
import { PlatformNames } from './platform-names.ts';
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
// It reads imports, exports, each class's header and members (fields with
// their options and formulas, operations, primitives and serializer names,
// serialization hook overrides), bindings built by `enumField`, and exported
// BXL helpers. Icons are not lifted yet: `icons` stays empty, and a class's
// `icon` is set only when it is a `non-literal-icon` marker.
export async function parseModuleIR(
  moduleURL: string,
  source: string,
): Promise<ModuleIR> {
  let contentHash = computeContentHash(source);
  let hasTemplates = source.includes('<template');
  // Outside the try: content-tag failing to load says nothing about the
  // module, and must not be stored as its parse error.
  if (hasTemplates) {
    await loadContentTag();
  }
  let file: t.File;
  let program: NodePath<t.Program>;
  let templateStarts = new Set<number>();
  try {
    let js = hasTemplates ? blankTemplates(source, templateStarts) : source;
    file = babelParse(js, {
      ...getBabelOptions(),
      tokens: false,
    });
    program = programPath(file);
  } catch (error) {
    let parseError = parseErrorOf(error, source);
    if (!parseError) {
      // Not a syntax error, such as running out of stack on deep nesting:
      // the result would depend on the machine rather than the bytes.
      throw error;
    }
    return {
      moduleURL,
      contentHash,
      imports: [],
      exports: [],
      classes: [],
      helpers: [],
      icons: {},
      unread: [],
      parseError,
    };
  }
  let reader = new ModuleReader(
    program,
    templateStarts,
    baseRealmModuleURL(moduleURL),
  );
  return {
    moduleURL,
    contentHash,
    imports: reader.imports,
    exports: reader.exports,
    classes: reader.classes,
    helpers: reader.helpers,
    icons: {},
    unread: reader.unread.sort(
      (a, b) => a.span.start - b.span.start || a.span.end - b.span.end,
    ),
  };
}

// Replaces each `<template>` with JavaScript of exactly the same UTF-16
// length, so Babel can parse the module and every offset it reports is an
// offset into the authored source. A template in expression position becomes
// `void` and a blank template literal; `void` can't continue the expression
// before it, so a template after a statement with no semicolon still starts a
// statement of its own, as it does for content-tag. One in a class body
// becomes an empty static block. Line breaks are kept, so line numbers in a
// parse error stay right too. The offset of each expression template is added
// to `templateStarts`.
function blankTemplates(source: string, templateStarts: Set<number>): string {
  // content-tag's offsets come out short when the source starts with a byte
  // order mark, so it parses the source without one and the offsets are
  // moved back.
  let bom = source.startsWith('\uFEFF') ? 1 : 0;
  let templates = contentTagPreprocessor().parse(source.slice(bom));
  let output = '';
  let offset = 0;
  for (let template of templates) {
    let start = template.range.startUtf16Codepoint + bom;
    let end = template.range.endUtf16Codepoint + bom;
    let [open, close] =
      template.type === 'class-member' ? ['static{', '}'] : ['void`', '`'];
    if (template.type === 'expression') {
      templateStarts.add(start);
    }
    let filler = source
      .slice(start + open.length, end - close.length)
      .replace(/[^\r\n]/g, ' ');
    output += source.slice(offset, start) + open + filler + close;
    offset = end;
  }
  return output + source.slice(offset);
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

// The base realm may override the serialization hooks (ADR 065), so its
// modules get no `serializer-override` marker. It is known by either of its
// spellings.
// The module's URL in the base realm's `https://cardstack.com/base/`
// spelling, or undefined when the base realm doesn't serve it.
function baseRealmModuleURL(moduleURL: string): string | undefined {
  if (moduleURL.startsWith(baseRealmAliasURL)) {
    return moduleURL;
  }
  if (moduleURL.startsWith('@cardstack/base/')) {
    return baseRealmAliasURL + moduleURL.slice('@cardstack/base/'.length);
  }
  return undefined;
}

class ModuleReader {
  imports: ImportBinding[] = [];
  exports: ExportEntry[] = [];
  classes: ClassIR[] = [];
  helpers: HelperIR[] = [];
  unread: Unread[] = [];
  #importsByLocal = new Map<string, ImportBinding>();
  // Local name → the name its own declaration exports it under.
  #declaredExports = new Map<string, string>();
  // Top-level names bound to a class in the module: the only names an
  // `extends` may name as a local Ref.
  #classBound = new Set<string>();
  #platform: PlatformNames;
  #templateStarts: Set<number>;
  #ctx: ReaderContext;
  // Module-level `fx` and `jq` literals, by binding; each is a helper under
  // every name the module exports it as.
  #helperLiterals = new Map<string, HelperLiteral>();

  constructor(
    programPath: NodePath<t.Program>,
    templateStarts: Set<number>,
    baseModuleURL: string | undefined,
  ) {
    let program = programPath.node;
    this.#templateStarts = templateStarts;
    // Imports are hoisted, so a class can extend a binding imported below
    // it: read every import before anything that refers to one.
    for (let statement of program.body) {
      if (statement.type === 'ImportDeclaration') {
        this.#readImport(statement);
      }
    }
    this.#platform = new PlatformNames(
      this.imports,
      baseModuleURL,
      topLevelNames(program),
    );
    // Class declarations are hoisted and a class may extend a binding
    // declared below it, so every class-bound name is known before any
    // `extends` is read.
    for (let statement of program.body) {
      this.#collectClassBound(statement);
    }
    let consts = moduleConsts(program);
    this.#ctx = {
      platform: this.#platform,
      refOf: (node) => this.#refOf(node),
      marker: (reason, node) => this.#marker(reason, node),
      consts,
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
    this.#readHelpers();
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
      case 'ExpressionStatement':
        // A template on its own at the top level is the module's default
        // export, a template-only component.
        if (
          node.expression.type === 'UnaryExpression' &&
          node.expression.operator === 'void' &&
          this.#templateStarts.has(node.expression.start!)
        ) {
          this.exports.push({ exported: 'default', local: 'default' });
        }
        return;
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
  // call is ordinary code and passed over quietly, since the compiler
  // requires `markDefinition` around every export built by a call.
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
        this.#readEnumField(unwrapped as t.CallExpression, local, span, true);
      } else {
        this.#pushFactory(local, inner ?? expression, span);
      }
      return;
    }
    if (this.#isEnumField(expression)) {
      this.#readEnumField(expression, local, span, false);
    }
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
    this.#readEnumField(call as t.CallExpression, local, spanOf(node), marked);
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

  // `enumField(Base, config)` is a subclass of `Base` whose `displayName`
  // comes from the literal config or is inherited. `options` is
  // configuration, and not recorded.
  #readEnumField(
    call: t.CallExpression,
    local: string,
    span: Span,
    marked: boolean,
  ) {
    let [base, configArg] = call.arguments;
    let parent = base ? unwrap(base) : undefined;
    let config = configArg ? unwrap(configArg) : undefined;
    // The last property that sets `displayName` decides it. A spread or a
    // computed key may set it, so it is a marker unless a literal follows.
    let decidedBy: t.Node | undefined;
    if (config?.type === 'ObjectExpression') {
      for (let property of config.properties) {
        if (
          property.type === 'SpreadElement' ||
          ('computed' in property && property.computed) ||
          ((property.type === 'ObjectProperty' ||
            property.type === 'ObjectMethod') &&
            keyName(property.key) === 'displayName')
        ) {
          decidedBy = property;
        }
      }
    } else if (config) {
      decidedBy = config;
    }
    let displayName =
      decidedBy?.type === 'ObjectProperty' && !decidedBy.computed
        ? this.#displayNameOf(decidedBy.value)
        : decidedBy && this.#marker('non-literal-display-name', decidedBy);
    this.classes.push({
      local,
      form: 'enumField',
      extends:
        (parent && this.#refOf(parent)) ??
        this.#marker('non-literal-extends', base ?? call),
      ...(marked ? { marked: true as const } : {}),
      ...(displayName !== undefined ? { displayName } : {}),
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
    let { icon, fields, operations, primitive, serializerName, overrides } =
      readClassMembers(node.body, local, this.#ctx);
    this.classes.splice(at, 0, {
      local,
      form: 'class',
      extends: extendsRef,
      ...(displayName !== undefined ? { displayName } : {}),
      ...(icon ? { icon } : {}),
      fields,
      operations,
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

  #marker(reason: UnreadReason, node: t.Node): Unread {
    let marker: Unread = { kind: 'unread', reason, span: spanOf(node) };
    this.unread.push(marker);
    return marker;
  }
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
