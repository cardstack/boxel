import { parse as babelParse } from '@babel/parser';
import type * as t from '@babel/types';

import { getBabelOptions } from '../babel-options.ts';
import { computeContentHash } from '../content-hash.ts';
import {
  contentTagPreprocessor,
  loadContentTag,
} from '../content-tag-loader.ts';
import { PlatformNames } from './platform-names.ts';
import type {
  ClassIR,
  ExportEntry,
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
// This reads the module level: imports, exports and each class's header
// (`extends` and `static displayName`), and exports built by `enumField`.
// Class members, field options, formulas, helpers and icons are not read yet,
// so `fields`, `operations`, `overrides`, `helpers` and `icons` stay empty.
export async function parseModuleIR(
  moduleURL: string,
  source: string,
): Promise<ModuleIR> {
  let contentHash = computeContentHash(source);
  let program: t.Program;
  try {
    let js = source.includes('<template')
      ? await blankTemplates(source)
      : source;
    program = babelParse(js, {
      ...getBabelOptions(),
      tokens: false,
    }).program;
  } catch (error) {
    return {
      moduleURL,
      contentHash,
      imports: [],
      exports: [],
      classes: [],
      helpers: [],
      icons: {},
      unread: [],
      parseError: parseErrorOf(error, source),
    };
  }
  let reader = new ModuleReader(program);
  return {
    moduleURL,
    contentHash,
    imports: reader.imports,
    exports: reader.exports,
    classes: reader.classes,
    helpers: [],
    icons: {},
    unread: reader.unread.sort(
      (a, b) => a.span.start - b.span.start || a.span.end - b.span.end,
    ),
  };
}

// Replaces each `<template>` with JavaScript of exactly the same UTF-16
// length, so Babel can parse the module and every offset it reports is an
// offset into the authored source. A template in expression position becomes
// a blank template literal; one in a class body becomes an empty static block.
// Line breaks are kept, so line numbers in a parse error stay right too.
async function blankTemplates(source: string): Promise<string> {
  await loadContentTag();
  let templates = contentTagPreprocessor().parse(source);
  let output = '';
  let offset = 0;
  for (let template of templates) {
    let { startUtf16Codepoint: start, endUtf16Codepoint: end } = template.range;
    let [open, close] =
      template.type === 'class-member' ? ['static{', '}'] : ['`', '`'];
    let filler = source
      .slice(start + open.length, end - close.length)
      .replace(/[^\r\n]/g, ' ');
    output += source.slice(offset, start) + open + filler + close;
    offset = end;
  }
  return output + source.slice(offset);
}

function parseErrorOf(
  error: unknown,
  source: string,
): { message: string; span: Span } {
  let e = error as {
    message?: string;
    pos?: number;
    source_code?: string;
  };
  // Babel reports a UTF-16 offset.
  if (typeof e?.pos === 'number') {
    return {
      message: String(e.message),
      span: { start: e.pos, end: e.pos },
    };
  }
  // content-tag reports `Parse Error at <anon>:line:column: …` and explains
  // the problem on the line of its `source_code` that starts with `×`.
  let message = String(e?.message ?? error);
  let reason = e?.source_code
    ?.split('\n')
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

function spanOf(node: t.Node): Span {
  return { start: node.start!, end: node.end! };
}

// Type-only wrappers say nothing about the value.
function unwrap(node: t.Node): t.Node {
  while (
    node.type === 'TSAsExpression' ||
    node.type === 'TSSatisfiesExpression' ||
    node.type === 'TSNonNullExpression' ||
    node.type === 'TSTypeAssertion' ||
    node.type === 'ParenthesizedExpression'
  ) {
    node = node.expression;
  }
  return node;
}

function nameOf(node: t.Identifier | t.StringLiteral): string {
  return node.type === 'Identifier' ? node.name : node.value;
}

class ModuleReader {
  imports: ImportBinding[] = [];
  exports: ExportEntry[] = [];
  classes: ClassIR[] = [];
  unread: Unread[] = [];
  #importsByLocal = new Map<string, ImportBinding>();
  #platform: PlatformNames;

  constructor(program: t.Program) {
    // Imports are hoisted, so a class can extend a binding imported below
    // it: read every import before anything that refers to one.
    for (let statement of program.body) {
      if (statement.type === 'ImportDeclaration') {
        this.#readImport(statement);
      }
    }
    this.#platform = new PlatformNames(this.imports);
    for (let statement of program.body) {
      this.#readStatement(statement);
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
        this.#readClass(node, node.id?.name ?? 'default');
        return;
      case 'VariableDeclaration':
        this.#readVariables(node);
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
        case 'TSEnumDeclaration': {
          let local = declaration.id!.name;
          if (declaration.type === 'ClassDeclaration') {
            this.#readClass(declaration, local);
          }
          this.exports.push({ exported: local, local });
          return;
        }
        case 'VariableDeclaration':
          for (let declarator of declaration.declarations) {
            for (let local of bindingNames(declarator.id)) {
              this.exports.push({ exported: local, local });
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
            from: { specifier: node.source.value, imported: s.local.name },
          });
        } else {
          this.exports.push({ exported, local: s.local.name });
        }
      } else if (node.source) {
        // `export * as ns from './x'`, and `export v from './x'`.
        this.exports.push({
          exported: s.exported.name,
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
        this.exports.push({ exported: 'default', local });
        return;
      }
      case 'TSDeclareFunction':
        return;
      default: {
        let expression = unwrap(declaration);
        if (expression.type === 'Identifier') {
          this.exports.push({ exported: 'default', local: expression.name });
          return;
        }
        // A default export built by a call has no binding of its own.
        this.#readBuilt(expression, 'default', spanOf(declaration));
        this.exports.push({ exported: 'default', local: 'default' });
      }
    }
  }

  #readVariables(node: t.VariableDeclaration) {
    if (node.declare) {
      return;
    }
    for (let declarator of node.declarations) {
      if (declarator.id.type === 'Identifier' && declarator.init) {
        this.#readBuilt(
          unwrap(declarator.init),
          declarator.id.name,
          spanOf(declarator),
        );
      }
    }
  }

  // A binding whose value a call builds. Only `enumField(Base, { … })` is
  // read, alone or inside `markDefinition(…)`. The parser sees through
  // `markDefinition` and judges the call inside: anything else there is a
  // class built by a function, which no definition can depend on and still be
  // read. Any other call is ordinary code and passed over quietly, since the
  // compiler requires `markDefinition` around every export built by a call.
  #readBuilt(expression: t.Node, local: string, span: Span) {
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
        this.classes.push({
          local,
          form: 'class',
          extends: this.#marker('class-factory', inner ?? expression),
          fields: [],
          operations: [],
          overrides: [],
          span,
        });
      }
      return;
    }
    if (this.#isEnumField(expression)) {
      this.#readEnumField(expression, local, span, false);
    }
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
    let [base, config] = call.arguments;
    let parent = base ? unwrap(base) : undefined;
    let displayName: string | undefined;
    if (config?.type === 'ObjectExpression') {
      for (let property of config.properties) {
        if (
          property.type === 'ObjectProperty' &&
          !property.computed &&
          keyName(property.key) === 'displayName'
        ) {
          displayName = this.#displayNameOf(property.value);
        }
      }
    }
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
  #readClass(node: t.ClassDeclaration, local: string) {
    if (!node.superClass) {
      return;
    }
    let parent = unwrap(node.superClass);
    let extendsRef =
      this.#refOf(parent) ??
      this.#marker('non-literal-extends', node.superClass);
    let displayName: string | undefined;
    for (let member of node.body.body) {
      if (
        (member.type === 'ClassProperty' ||
          member.type === 'ClassMethod' ||
          member.type === 'ClassAccessorProperty') &&
        member.static &&
        !member.computed &&
        keyName(member.key) === 'displayName'
      ) {
        if (member.type === 'ClassProperty' && member.value) {
          displayName = this.#displayNameOf(member.value);
        } else {
          // A getter, or a declaration with no value.
          this.#marker('non-literal-display-name', member);
          displayName = undefined;
        }
      }
    }
    this.classes.push({
      local,
      form: 'class',
      extends: extendsRef,
      ...(displayName !== undefined ? { displayName } : {}),
      fields: [],
      operations: [],
      overrides: [],
      span: spanOf(node),
    });
  }

  // A string literal, or a template literal with no substitutions. Anything
  // else is a `non-literal-display-name` marker, and the display name is
  // left to be inherited.
  #displayNameOf(node: t.Node): string | undefined {
    let value = unwrap(node);
    if (value.type === 'StringLiteral') {
      return value.value;
    }
    if (value.type === 'TemplateLiteral' && value.expressions.length === 0) {
      return value.quasis[0].value.cooked ?? value.quasis[0].value.raw;
    }
    this.#marker('non-literal-display-name', node);
    return undefined;
  }

  // An identifier bound to an import or to anything in this module, or
  // `ns.Name` on a namespace import. Any other expression is not a reference.
  #refOf(node: t.Node): Ref | undefined {
    if (node.type === 'Identifier') {
      let binding = this.#importsByLocal.get(node.name);
      if (!binding) {
        return { kind: 'local', name: node.name };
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

function keyName(key: t.Node): string | undefined {
  if (key.type === 'Identifier') {
    return key.name;
  }
  if (key.type === 'StringLiteral') {
    return key.value;
  }
  return undefined;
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
