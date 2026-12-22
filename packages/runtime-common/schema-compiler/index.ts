// Static `<schema>...</schema>` parser, acyclic `export fn` DAG resolver,
// link-dependency extractor, and `@cardstack/bxl` compiler for `.gts` modules.
//
// Zero author JavaScript is imported or executed. Every `<schema>` block is
// parsed statically from `.gts` source, compiled into immutable IR +
// `PreparedNativeJq` evaluators under BXL's deterministic `derive` profile,
// and content-hashed independently of `<template>`, CSS, and client-only TS.

import { createHash } from 'node:crypto';
import { parse as babelParse } from '@babel/parser';
import {
  assertValidBxlProfile,
  parseBxlAst,
  prepareNativeJq,
  type ReadableSchema,
} from '@cardstack/bxl';

export type PreparedNativeJq = ReturnType<typeof prepareNativeJq>;

export type FieldKind =
  | 'contains'
  | 'containsMany'
  | 'linksTo'
  | 'linksToMany'
  | 'containsMap';

export interface ParsedImport {
  localName: string;
  importedName: string;
  specifier: string;
  isNamespace?: boolean;
}

export interface ParsedReexport {
  /** Exported name from this module (`'*'` for `export * from '...'`). */
  exportName: string;
  /** Imported name in the target module (`'*'` for `export *` / `export * as ns`). */
  importedName: string;
  specifier: string;
}

export interface ParsedModuleDeclaration {
  kind: 'class' | 'function' | 'reexport' | 'variable';
  localName?: string;
  exportName?: string;
  superClass?: string;
  start: number;
  end: number;
}

export interface ParsedSchemaFn {
  name: string;
  exported: boolean;
  params: Array<{ name: string; typeName: string }>;
  returnType: string;
  body: string;
}

export interface ParsedSchemaField {
  name: string;
  kind: FieldKind;
  typeName: string;
  keyTypeName?: string;
  searchable: boolean | string;
  defaultExpr?: string;
  onCreateExpr?: string;
  computeVia?: string;
  computeParams?: Array<{ name: string; typeName: string }>;
  querySpec?: string;
}

export interface ParsedSchemaOp {
  name: string;
  base: string;
  params: Array<{ name: string; typeName: string; defaultExpr?: string }>;
  body: string;
}

export interface ParsedClassSchema {
  className: string;
  exportName?: string;
  baseClass: string;
  fields: ParsedSchemaField[];
  ops: ParsedSchemaOp[];
  rawBlock: string;
}

export interface ParsedModuleSchema {
  moduleId: string;
  imports: ParsedImport[];
  reexports: ParsedReexport[];
  /** Local-name -> exported-name aliases (including `default` and `export { Local as Exported }`). */
  localExports: Array<{ localName: string; exportName: string }>;
  declarations: ParsedModuleDeclaration[];
  functions: ParsedSchemaFn[];
  classes: ParsedClassSchema[];
  schemaHash: string;
}

export interface CompiledComputeField {
  name: string;
  kind: FieldKind;
  sourceExpr: string;
  inlinedExpr: string;
  compiledJq: string;
  prepared: PreparedNativeJq;
  deps: string[];
  linkDependencies: string[];
}

export interface CompiledDefaultField {
  name: string;
  kind: FieldKind;
  literalValue?: unknown;
  prepared?: PreparedNativeJq;
}

export interface CompiledClassSchema {
  moduleId: string;
  className: string;
  baseClass: string;
  schemaHash: string;
  fields: ParsedSchemaField[];
  fieldByName: Map<string, ParsedSchemaField>;
  linkFields: Set<string>;
  linkManyFields: Set<string>;
  defaults: CompiledDefaultField[];
  /** Topologically sorted `computeVia` fields (excluding parameterized views). */
  computedFields: CompiledComputeField[];
  /** Union of all static `linkDependencies` across `computeVia` fields. */
  allLinkDependencies: string[];
  ops: ParsedSchemaOp[];
}

interface EmbeddedTagSpan {
  tag: 'schema' | 'template';
  start: number;
  end: number;
  bodyStart: number;
  bodyEnd: number;
  body: string;
}

/**
 * Scans `.gts` source outside JS/TS comments and string/template literals to
 * locate `<schema>...</schema>` and `<template>...</template>` spans, and
 * produces a same-length masked string that `@babel/parser` can parse with
 * exact source offsets (zero JS execution).
 */
function scanAndMaskEmbeddedTags(source: string): {
  masked: string;
  schemaBlocks: EmbeddedTagSpan[];
} {
  let chars = source.split('');
  let schemaBlocks: EmbeddedTagSpan[] = [];
  let i = 0;
  let len = source.length;

  let maskRange = (start: number, end: number) => {
    for (let k = start; k < end; k++) {
      if (chars[k] !== '\n' && chars[k] !== '\r') {
        chars[k] = ' ';
      }
    }
  };

  while (i < len) {
    let ch = source[i];
    // Line comment
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i++;
      continue;
    }
    // Block comment
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i + 1 < len && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    // String or template literal
    if (ch === '"' || ch === "'" || ch === '`') {
      let quote = ch;
      i++;
      while (i < len) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    // Embedded `<schema>` or `<template>` tag
    if (ch === '<') {
      for (let tag of ['schema', 'template'] as const) {
        let open = `<${tag}>`;
        let close = `</${tag}>`;
        if (source.startsWith(open, i)) {
          let bodyStart = i + open.length;
          let closeIdx = source.indexOf(close, bodyStart);
          if (closeIdx !== -1) {
            let end = closeIdx + close.length;
            if (tag === 'schema') {
              schemaBlocks.push({
                tag,
                start: i,
                end,
                bodyStart,
                bodyEnd: closeIdx,
                body: source.slice(bodyStart, closeIdx),
              });
            }
            maskRange(i, end);
            i = end;
            break;
          }
        }
      }
      if (source[i] === '<') i++;
      continue;
    }
    i++;
  }

  return { masked: chars.join(''), schemaBlocks };
}

function superClassNameFromAst(node: any): string {
  if (!node) return '';
  if (node.type === 'Identifier') return node.name;
  if (
    node.type === 'MemberExpression' &&
    !node.computed &&
    node.object?.type === 'Identifier' &&
    node.property?.type === 'Identifier'
  ) {
    return `${node.object.name}.${node.property.name}`;
  }
  return '';
}

function exportedIdName(node: any): string {
  if (!node) return '';
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'StringLiteral') return node.value;
  return '';
}

interface ParsedModuleShell {
  imports: ParsedImport[];
  reexports: ParsedReexport[];
  localExports: Array<{ localName: string; exportName: string }>;
  declarations: ParsedModuleDeclaration[];
  classes: Array<{
    localName: string;
    exportName?: string;
    baseClass: string;
    start: number;
    end: number;
    hasLegacyDecorators: boolean;
  }>;
  schemaBlocks: EmbeddedTagSpan[];
  masked: string;
}

function parseModuleShellAst(source: string): ParsedModuleShell {
  let { masked, schemaBlocks } = scanAndMaskEmbeddedTags(source);
  let imports: ParsedImport[] = [];
  let reexports: ParsedReexport[] = [];
  let localExports: Array<{ localName: string; exportName: string }> = [];
  let declarations: ParsedModuleDeclaration[] = [];
  let classes: ParsedModuleShell['classes'] = [];

  let ast = babelParse(masked, {
    sourceType: 'module',
    errorRecovery: true,
    plugins: [
      'typescript',
      'decorators-legacy',
      'classProperties',
      'classPrivateProperties',
      'classPrivateMethods',
      'classStaticBlock',
    ],
  });

  let recordClass = (node: any, exportName?: string) => {
    let localName =
      node.id?.name ?? (exportName === 'default' ? 'default' : '');
    let baseClass = superClassNameFromAst(node.superClass);
    let hasLegacyDecorators = false;
    for (let item of node.body?.body ?? []) {
      for (let dec of item.decorators ?? []) {
        let expr = dec.expression;
        let decName =
          expr?.type === 'Identifier'
            ? expr.name
            : expr?.type === 'CallExpression' &&
                expr.callee?.type === 'Identifier'
              ? expr.callee.name
              : '';
        if (decName === 'field' || decName === 'operation') {
          hasLegacyDecorators = true;
        }
      }
    }
    let start = node.start ?? 0;
    let end = node.end ?? 0;
    classes.push({
      localName,
      exportName,
      baseClass,
      start,
      end,
      hasLegacyDecorators,
    });
    declarations.push({
      kind: 'class',
      localName: localName || undefined,
      exportName,
      superClass: baseClass || undefined,
      start,
      end,
    });
    if (localName && exportName) {
      localExports.push({ localName, exportName });
    }
  };

  for (let stmt of ast.program.body as any[]) {
    if (stmt.type === 'ImportDeclaration') {
      if (stmt.importKind === 'type') continue;
      let spec = stmt.source.value as string;
      for (let s of stmt.specifiers ?? []) {
        if (s.importKind === 'type') continue;
        if (s.type === 'ImportSpecifier') {
          imports.push({
            importedName: exportedIdName(s.imported),
            localName: s.local.name,
            specifier: spec,
          });
        } else if (s.type === 'ImportDefaultSpecifier') {
          imports.push({
            importedName: 'default',
            localName: s.local.name,
            specifier: spec,
          });
        } else if (s.type === 'ImportNamespaceSpecifier') {
          imports.push({
            importedName: '*',
            localName: s.local.name,
            specifier: spec,
            isNamespace: true,
          });
        }
      }
    } else if (stmt.type === 'ExportNamedDeclaration') {
      if (stmt.exportKind === 'type') continue;
      if (stmt.source) {
        let spec = stmt.source.value as string;
        for (let s of stmt.specifiers ?? []) {
          if (s.exportKind === 'type') continue;
          if (s.type === 'ExportSpecifier') {
            let exportName = exportedIdName(s.exported);
            let importedName = exportedIdName(s.local);
            reexports.push({ exportName, importedName, specifier: spec });
            declarations.push({
              kind: 'reexport',
              localName: importedName,
              exportName,
              start: s.start ?? stmt.start ?? 0,
              end: s.end ?? stmt.end ?? 0,
            });
          } else if (s.type === 'ExportNamespaceSpecifier') {
            let exportName = exportedIdName(s.exported);
            reexports.push({ exportName, importedName: '*', specifier: spec });
            declarations.push({
              kind: 'reexport',
              exportName,
              start: s.start ?? stmt.start ?? 0,
              end: s.end ?? stmt.end ?? 0,
            });
          }
        }
      } else if (stmt.declaration) {
        let decl = stmt.declaration;
        if (decl.type === 'ClassDeclaration') {
          recordClass(decl, decl.id?.name);
        } else if (decl.type === 'FunctionDeclaration') {
          let name = decl.id?.name;
          declarations.push({
            kind: 'function',
            localName: name,
            exportName: name,
            start: decl.start ?? 0,
            end: decl.end ?? 0,
          });
          if (name) localExports.push({ localName: name, exportName: name });
        } else if (decl.type === 'VariableDeclaration') {
          for (let d of decl.declarations ?? []) {
            if (d.id?.type === 'Identifier') {
              declarations.push({
                kind: 'variable',
                localName: d.id.name,
                exportName: d.id.name,
                start: d.start ?? 0,
                end: d.end ?? 0,
              });
              localExports.push({
                localName: d.id.name,
                exportName: d.id.name,
              });
            }
          }
        }
      } else {
        for (let s of stmt.specifiers ?? []) {
          if (s.exportKind === 'type') continue;
          if (s.type === 'ExportSpecifier') {
            let localName = exportedIdName(s.local);
            let exportName = exportedIdName(s.exported);
            localExports.push({ localName, exportName });
            for (let c of classes) {
              if (c.localName === localName && !c.exportName) {
                c.exportName = exportName;
              }
            }
          }
        }
      }
    } else if (stmt.type === 'ExportAllDeclaration') {
      if (stmt.exportKind === 'type') continue;
      let spec = stmt.source.value as string;
      reexports.push({ exportName: '*', importedName: '*', specifier: spec });
      declarations.push({
        kind: 'reexport',
        exportName: '*',
        start: stmt.start ?? 0,
        end: stmt.end ?? 0,
      });
    } else if (stmt.type === 'ExportDefaultDeclaration') {
      let decl = stmt.declaration;
      if (decl.type === 'ClassDeclaration') {
        recordClass(decl, 'default');
      } else if (decl.type === 'FunctionDeclaration') {
        declarations.push({
          kind: 'function',
          localName: decl.id?.name,
          exportName: 'default',
          start: decl.start ?? 0,
          end: decl.end ?? 0,
        });
        if (decl.id?.name) {
          localExports.push({ localName: decl.id.name, exportName: 'default' });
        }
      } else if (decl.type === 'Identifier') {
        localExports.push({ localName: decl.name, exportName: 'default' });
        for (let c of classes) {
          if (c.localName === decl.name && !c.exportName) {
            c.exportName = 'default';
          }
        }
      }
    } else if (stmt.type === 'ClassDeclaration') {
      recordClass(stmt, undefined);
    } else if (stmt.type === 'FunctionDeclaration') {
      declarations.push({
        kind: 'function',
        localName: stmt.id?.name,
        start: stmt.start ?? 0,
        end: stmt.end ?? 0,
      });
    }
  }

  return {
    imports,
    reexports,
    localExports,
    declarations,
    classes,
    schemaBlocks,
    masked,
  };
}

export function parseEsmImports(source: string): ParsedImport[] {
  return parseModuleShellAst(source).imports;
}

function stripLineComments(src: string): string {
  let out = '';
  let inStr: '"' | "'" | null = null;
  for (let i = 0; i < src.length; i++) {
    let ch = src[i];
    if (inStr) {
      out += ch;
      if (ch === '\\' && i + 1 < src.length) {
        out += src[++i];
      } else if (ch === inStr) {
        inStr = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
      out += ch;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      if (i < src.length) out += '\n';
      continue;
    }
    out += ch;
  }
  return out;
}

/** Splits top-level statements inside `<schema>...</schema>` respecting braces/parens/brackets/strings. */
function splitTopLevelStatements(body: string): string[] {
  let clean = stripLineComments(body);
  let stmts: string[] = [];
  let cur = '';
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  let inStr: '"' | "'" | null = null;

  for (let i = 0; i < clean.length; i++) {
    let ch = clean[i];
    if (inStr) {
      cur += ch;
      if (ch === '\\' && i + 1 < clean.length) {
        cur += clean[++i];
      } else if (ch === inStr) {
        inStr = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
      cur += ch;
      continue;
    }
    if (ch === '{') {
      brace++;
      cur += ch;
      continue;
    }
    if (ch === '}') {
      brace--;
      cur += ch;
      if (brace === 0 && paren === 0 && bracket === 0) {
        let trimmed = cur.trim();
        if (/^op\s+/.test(trimmed)) {
          stmts.push(trimmed);
          cur = '';
          continue;
        }
      }
      continue;
    }
    if (ch === '(') {
      paren++;
      cur += ch;
      continue;
    }
    if (ch === ')') {
      paren--;
      cur += ch;
      continue;
    }
    if (ch === '[') {
      bracket++;
      cur += ch;
      continue;
    }
    if (ch === ']') {
      bracket--;
      cur += ch;
      continue;
    }
    if (ch === ';' && brace === 0 && paren === 0 && bracket === 0) {
      let trimmed = cur.trim();
      if (trimmed) stmts.push(trimmed);
      cur = '';
      continue;
    }
    cur += ch;
  }
  let tail = cur.trim();
  if (tail) stmts.push(tail);
  return stmts;
}

function parseParamList(
  raw: string,
): Array<{ name: string; typeName: string; defaultExpr?: string }> {
  if (!raw.trim()) return [];
  let params: Array<{ name: string; typeName: string; defaultExpr?: string }> =
    [];
  let depth = 0;
  let cur = '';
  let parts: string[] = [];
  for (let ch of raw) {
    if (ch === '<' || ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === '>' || ch === ')' || ch === ']' || ch === '}') depth--;
    if (ch === ',' && depth === 0) {
      parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());

  for (let p of parts) {
    let m = p.match(
      /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^=]+?)(?:\s*=\s*(.+))?$/,
    );
    if (!m) {
      throw new Error(`Invalid <schema> parameter declaration: "${p}"`);
    }
    params.push({
      name: m[1],
      typeName: m[2].trim(),
      ...(m[3] ? { defaultExpr: m[3].trim() } : {}),
    });
  }
  return params;
}

function parseFnStatement(stmt: string): ParsedSchemaFn {
  let m = stmt.match(
    /^(export\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)\s*:\s*([^=]+?)\s*=>\s*([\s\S]+)$/,
  );
  if (!m) {
    throw new Error(`Invalid <schema> fn declaration: "${stmt}"`);
  }
  return {
    exported: Boolean(m[1]),
    name: m[2],
    params: parseParamList(m[3]).map(({ name, typeName }) => ({
      name,
      typeName,
    })),
    returnType: m[4].trim(),
    body: m[5].trim(),
  };
}

function parseOpStatement(stmt: string): ParsedSchemaOp {
  let m = stmt.match(
    /^op\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)(?:\s*:\s*[^as{]+)?(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?\s*\{([\s\S]*)\}$/,
  );
  if (!m) {
    throw new Error(`Invalid <schema> op declaration: "${stmt}"`);
  }
  return {
    name: m[1],
    params: parseParamList(m[2]),
    base: m[3] ?? 'transform',
    body: m[4].trim(),
  };
}

function parseFieldStatement(stmt: string): ParsedSchemaField {
  let m = stmt.match(
    /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(containsMany|containsMap|contains|linksToMany|linksTo)\s*<([^>]+)>([\s\S]*)$/,
  );
  if (!m) {
    throw new Error(`Invalid <schema> field declaration: "${stmt}"`);
  }
  let name = m[1];
  let kind = m[2] as FieldKind;
  let rawType = m[3].trim();
  let rest = m[4].trim();

  let keyTypeName: string | undefined;
  let typeName = rawType;
  if (kind === 'containsMap') {
    let [k, v] = rawType.split(',').map((s) => s.trim());
    if (!k || !v) {
      throw new Error(`containsMap requires <KeyType, ValueType>: "${stmt}"`);
    }
    keyTypeName = k;
    typeName = v;
  }

  let searchable: boolean | string = false;
  let searchMatch = rest.match(/^searchable(?:\(\s*['"]([^'"]+)['"]\s*\))?\b/);
  if (searchMatch) {
    searchable = searchMatch[1] ?? true;
    rest = rest.slice(searchMatch[0].length).trim();
  }

  let computeVia: string | undefined;
  let computeParams: Array<{ name: string; typeName: string }> | undefined;
  let defaultExpr: string | undefined;
  let onCreateExpr: string | undefined;
  let querySpec: string | undefined;

  if (rest.startsWith('computeVia')) {
    let after = rest.slice('computeVia'.length).trim();
    let paramMatch = after.match(/^\(([^)]*)\)\s*=>\s*([\s\S]+)$/);
    if (paramMatch) {
      computeParams = parseParamList(paramMatch[1]).map((p) => ({
        name: p.name,
        typeName: p.typeName,
      }));
      computeVia = paramMatch[2].trim();
    } else {
      computeVia = after;
    }
  } else if (rest.startsWith('onCreate')) {
    onCreateExpr = rest.slice('onCreate'.length).trim();
  } else if (rest.startsWith('query')) {
    querySpec = rest.slice('query'.length).trim();
  } else if (rest.startsWith('=')) {
    defaultExpr = rest.slice(1).trim();
  } else if (rest.length > 0) {
    throw new Error(
      `Unsupported trailing modifier on field "${name}": "${rest}"`,
    );
  }

  return {
    name,
    kind,
    typeName,
    ...(keyTypeName ? { keyTypeName } : {}),
    searchable,
    ...(defaultExpr !== undefined ? { defaultExpr } : {}),
    ...(onCreateExpr !== undefined ? { onCreateExpr } : {}),
    ...(computeVia !== undefined ? { computeVia } : {}),
    ...(computeParams !== undefined ? { computeParams } : {}),
    ...(querySpec !== undefined ? { querySpec } : {}),
  };
}

/**
 * Parses a `.gts` module's ESM imports and all `<schema>...</schema>` blocks
 * without executing any JavaScript.
 */
export function parseModuleSchema(
  moduleId: string,
  source: string,
): ParsedModuleSchema {
  // Enforce Rule 1: bare `<schema>` tag only (no attributes outside comments/strings)
  let shell = parseModuleShellAst(source);
  if (/<schema\s+[^>]+>/.test(shell.masked)) {
    throw new Error(
      `[${moduleId}] <schema> must be a bare tag with no attributes`,
    );
  }

  let functions: ParsedSchemaFn[] = [];
  let classes: ParsedClassSchema[] = [];
  let canonicalParts: string[] = [];

  for (let block of shell.schemaBlocks) {
    let blockBody = block.body;

    // Enforce Rule 2: zero `@` decorators inside `<schema>`
    let stripped = stripLineComments(blockBody);
    if (/(?:^|\s)@[A-Za-z_]/.test(stripped)) {
      throw new Error(
        `[${moduleId}] @decorators are not allowed inside <schema>`,
      );
    }

    // Match the enclosing ClassDeclaration directly by AST source span
    let enclosing =
      shell.classes.find((c) => block.start >= c.start && block.end <= c.end) ??
      null;

    let stmts = splitTopLevelStatements(blockBody);
    if (!enclosing) {
      for (let stmt of stmts) {
        let fn = parseFnStatement(stmt);
        functions.push(fn);
        canonicalParts.push(
          `fn:${fn.exported ? 'export:' : ''}${fn.name}(${fn.params.map((p) => `${p.name}:${p.typeName}`).join(',')}):${fn.returnType}=>${fn.body}`,
        );
      }
    } else {
      // Enforce Rule 3: zero mixing of legacy @field / @operation in a <schema> class
      if (enclosing.hasLegacyDecorators) {
        throw new Error(
          `[${moduleId}] Class ${enclosing.localName} cannot mix <schema> with legacy @field or @operation decorators`,
        );
      }
      let fields: ParsedSchemaField[] = [];
      let ops: ParsedSchemaOp[] = [];
      for (let stmt of stmts) {
        if (/^op\s+/.test(stmt)) {
          ops.push(parseOpStatement(stmt));
        } else {
          fields.push(parseFieldStatement(stmt));
        }
      }
      classes.push({
        className: enclosing.localName,
        exportName: enclosing.exportName,
        baseClass: enclosing.baseClass,
        fields,
        ops,
        rawBlock: blockBody.trim(),
      });
      canonicalParts.push(
        `class:${enclosing.localName}:${enclosing.baseClass}:${JSON.stringify({ fields, ops })}`,
      );
    }
  }

  let schemaHash = createHash('sha256')
    .update(canonicalParts.join('\n'))
    .digest('hex');

  return {
    moduleId,
    imports: shell.imports,
    reexports: shell.reexports,
    localExports: shell.localExports,
    declarations: shell.declarations,
    functions,
    classes,
    schemaHash,
  };
}

/**
 * Substitutes formal parameters of a BXL `fn` with caller argument expressions
 * (hygienic whole-identifier substitution outside string literals and `.prop` accesses).
 */
function substituteFnParams(
  body: string,
  params: Array<{ name: string }>,
  args: string[],
): string {
  let paramMap = new Map<string, string>();
  for (let i = 0; i < params.length; i++) {
    paramMap.set(params[i].name, `(${args[i] ?? 'null'})`);
  }
  let out = '';
  let inStr: '"' | "'" | null = null;
  for (let i = 0; i < body.length; i++) {
    let ch = body[i];
    if (inStr) {
      out += ch;
      if (ch === '\\' && i + 1 < body.length) out += body[++i];
      else if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
      out += ch;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let prev = i > 0 ? body[i - 1] : '';
      let j = i + 1;
      while (j < body.length && /[A-Za-z0-9_]/.test(body[j])) j++;
      let ident = body.slice(i, j);
      if (prev !== '.' && paramMap.has(ident)) {
        out += paramMap.get(ident);
      } else {
        out += ident;
      }
      i = j - 1;
      continue;
    }
    out += ch;
  }
  return out;
}

/** Splits comma-separated call arguments at depth 0. */
function splitCallArgs(raw: string): string[] {
  if (!raw.trim()) return [];
  let args: string[] = [];
  let cur = '';
  let depth = 0;
  let inStr: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    let ch = raw[i];
    if (inStr) {
      cur += ch;
      if (ch === '\\' && i + 1 < raw.length) cur += raw[++i];
      else if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
      cur += ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    if (ch === ',' && depth === 0) {
      args.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) args.push(cur.trim());
  return args;
}

/**
 * Inlines acyclic `fn` / `export fn` calls inside a Readable BXL expression,
 * throwing on any cycle (Rule 4 + guaranteed termination).
 */
export function inlineSchemaFunctions(
  expr: string,
  fnEnv: Map<string, ParsedSchemaFn>,
  visiting: Set<string> = new Set(),
): string {
  if (fnEnv.size === 0) return expr;
  let out = '';
  let inStr: '"' | "'" | null = null;
  for (let i = 0; i < expr.length; i++) {
    let ch = expr[i];
    if (inStr) {
      out += ch;
      if (ch === '\\' && i + 1 < expr.length) out += expr[++i];
      else if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
      out += ch;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let prev = i > 0 ? expr[i - 1] : '';
      let j = i + 1;
      while (j < expr.length && /[A-Za-z0-9_]/.test(expr[j])) j++;
      let ident = expr.slice(i, j);
      // Look ahead for `(`
      let k = j;
      while (k < expr.length && /\s/.test(expr[k])) k++;
      if (prev !== '.' && expr[k] === '(' && fnEnv.has(ident)) {
        if (visiting.has(ident)) {
          throw new Error(
            `Cyclic <schema> fn call detected involving "${ident}"`,
          );
        }
        // Find matching `)`
        let depth = 1;
        let p = k + 1;
        let argStr: '"' | "'" | null = null;
        while (p < expr.length && depth > 0) {
          let c = expr[p];
          if (argStr) {
            if (c === '\\') p++;
            else if (c === argStr) argStr = null;
          } else if (c === '"' || c === "'") {
            argStr = c;
          } else if (c === '(') {
            depth++;
          } else if (c === ')') {
            depth--;
          }
          p++;
        }
        let rawArgs = expr.slice(k + 1, p - 1);
        let fn = fnEnv.get(ident)!;
        let inlinedArgs = splitCallArgs(rawArgs).map((a) =>
          inlineSchemaFunctions(a, fnEnv, visiting),
        );
        let nextVisiting = new Set(visiting);
        nextVisiting.add(ident);
        let expandedBody = inlineSchemaFunctions(
          substituteFnParams(fn.body, fn.params, inlinedArgs),
          fnEnv,
          nextVisiting,
        );
        out += `(${expandedBody})`;
        i = p - 1;
        continue;
      }
      out += ident;
      i = j - 1;
      continue;
    }
    out += ch;
  }
  return out;
}

export interface ClassSchemaAncestor {
  mod: ParsedModuleSchema;
  cls: ParsedClassSchema;
  fnEnv?: Map<string, ParsedSchemaFn>;
}

export type ModuleSchemaResolver = (
  fromModId: string,
  specifier: string,
) => { modId: string; mod: ParsedModuleSchema } | undefined;

function normalizeRelativeModId(fromModId: string, specifier: string): string {
  let dir = fromModId.includes('/')
    ? fromModId.slice(0, fromModId.lastIndexOf('/'))
    : '';
  let rawParts = (dir ? `${dir}/${specifier}` : specifier)
    .replace(/\.gts$/, '')
    .split('/');
  let normParts: string[] = [];
  for (let part of rawParts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      normParts.pop();
    } else {
      normParts.push(part);
    }
  }
  return normParts.join('/');
}

function defaultResolveModule(
  fromModId: string,
  specifier: string,
  parsedByModId: Map<string, ParsedModuleSchema>,
): { modId: string; mod: ParsedModuleSchema } | undefined {
  if (specifier.startsWith('.')) {
    let modId = normalizeRelativeModId(fromModId, specifier);
    let mod = parsedByModId.get(modId);
    return mod ? { modId, mod } : undefined;
  }
  // Support direct lookup for cross-realm / external module IDs (e.g. `@cardstack/catalog/...` or `https://...`)
  let clean = specifier.replace(/\.gts$/, '');
  let direct = parsedByModId.get(clean) ?? parsedByModId.get(specifier);
  return direct ? { modId: direct.moduleId, mod: direct } : undefined;
}

/**
 * Resolves an exported class from a module, following local export aliases
 * (`export { Local as Exported }`, `export default Local`), explicit re-exports
 * (`export { A as B } from './mod'`), and wildcard re-exports (`export * from './mod'`).
 */
export function resolveExportedClass(
  modId: string,
  exportName: string,
  parsedByModId: Map<string, ParsedModuleSchema>,
  resolveModule?: ModuleSchemaResolver,
  seen: Set<string> = new Set(),
):
  | { modId: string; mod: ParsedModuleSchema; cls: ParsedClassSchema }
  | undefined {
  let visitKey = `${modId}#${exportName}`;
  if (seen.has(visitKey)) return undefined;
  seen.add(visitKey);

  let mod = parsedByModId.get(modId);
  if (!mod) return undefined;

  // 1. Direct class match by exportName or local className
  let direct = mod.classes.find(
    (c) => c.exportName === exportName || c.className === exportName,
  );
  if (direct) return { modId, mod, cls: direct };

  // 2. Local export alias (`export { Local as Exported }` or `export default Local`)
  let alias = mod.localExports.find((e) => e.exportName === exportName);
  if (alias) {
    let aliased = mod.classes.find((c) => c.className === alias.localName);
    if (aliased) return { modId, mod, cls: aliased };
  }

  let lookup = (spec: string) =>
    resolveModule?.(modId, spec) ??
    defaultResolveModule(modId, spec, parsedByModId);

  // 3. Explicit re-exports (`export { Orig as Exported } from './target'`)
  for (let re of mod.reexports) {
    if (re.exportName === exportName && re.importedName !== '*') {
      let target = lookup(re.specifier);
      if (!target) continue;
      let found = resolveExportedClass(
        target.modId,
        re.importedName,
        parsedByModId,
        resolveModule,
        seen,
      );
      if (found) return found;
    }
  }

  // 4. Wildcard re-exports (`export * from './target'`)
  for (let re of mod.reexports) {
    if (re.exportName === '*' && re.importedName === '*') {
      let target = lookup(re.specifier);
      if (!target) continue;
      let found = resolveExportedClass(
        target.modId,
        exportName,
        parsedByModId,
        resolveModule,
        seen,
      );
      if (found) return found;
    }
  }

  return undefined;
}

/**
 * Resolves a class's `<schema>` ancestor chain (root-most parent first, up to
 * immediate parent) across same-module declarations, named/default/namespace
 * ESM imports, barrel re-exports, and optional cross-realm module resolvers.
 * Stops cleanly at external base classes (`CardDef`, `FieldDef`, `@cardstack/base/*`).
 */
export function resolveClassAncestors(
  modId: string,
  cls: ParsedClassSchema,
  parsedByModId: Map<string, ParsedModuleSchema>,
  fnEnvByModId?: Map<string, Map<string, ParsedSchemaFn>>,
  resolveModule?: ModuleSchemaResolver,
): ClassSchemaAncestor[] {
  let ancestorsReversed: ClassSchemaAncestor[] = [];
  let visited = new Set<string>([`${modId}#${cls.className}`]);
  let curModId = modId;
  let curMod = parsedByModId.get(modId);
  let curCls = cls;

  while (curMod && curCls.baseClass) {
    let baseExpr = curCls.baseClass;
    if (
      baseExpr === 'CardDef' ||
      baseExpr === 'FieldDef' ||
      baseExpr === 'FileDef' ||
      baseExpr === 'BaseDef'
    ) {
      break;
    }

    let resolved:
      | { modId: string; mod: ParsedModuleSchema; cls: ParsedClassSchema }
      | undefined;

    if (baseExpr.includes('.')) {
      // Namespace import superclass: `import * as ns from './mod'; class Child extends ns.Base`
      let [nsLocal, memberName] = baseExpr.split('.');
      let nsImp = curMod.imports.find(
        (i) => i.isNamespace && i.localName === nsLocal,
      );
      if (nsImp) {
        let target =
          resolveModule?.(curModId, nsImp.specifier) ??
          defaultResolveModule(curModId, nsImp.specifier, parsedByModId);
        if (target) {
          resolved = resolveExportedClass(
            target.modId,
            memberName,
            parsedByModId,
            resolveModule,
          );
        }
      }
    } else {
      let sameModClass = curMod.classes.find((c) => c.className === baseExpr);
      if (sameModClass) {
        resolved = { modId: curModId, mod: curMod, cls: sameModClass };
      } else {
        let imp = curMod.imports.find(
          (i) => !i.isNamespace && i.localName === baseExpr,
        );
        if (imp) {
          let target =
            resolveModule?.(curModId, imp.specifier) ??
            defaultResolveModule(curModId, imp.specifier, parsedByModId);
          if (target) {
            resolved = resolveExportedClass(
              target.modId,
              imp.importedName,
              parsedByModId,
              resolveModule,
            );
          }
        }
      }
    }

    if (!resolved) break;

    let parentKey = `${resolved.modId}#${resolved.cls.className}`;
    if (visited.has(parentKey)) {
      throw new Error(
        `Cyclic class inheritance involving "${curModId}#${curCls.className}" -> "${parentKey}"`,
      );
    }
    visited.add(parentKey);

    ancestorsReversed.push({
      mod: resolved.mod,
      cls: resolved.cls,
      fnEnv: fnEnvByModId?.get(resolved.modId),
    });
    curModId = resolved.modId;
    curMod = resolved.mod;
    curCls = resolved.cls;
  }

  return ancestorsReversed.reverse();
}

/**
 * Compiles a `ParsedClassSchema` (plus its resolved `fn` environment and
 * optional root-first superclass chain from local & imported `.gts` modules)
 * into an immutable `CompiledClassSchema` backed by real `@cardstack/bxl`
 * `PreparedNativeJq` evaluators.
 */
export function compileClassSchema(
  mod: ParsedModuleSchema,
  cls: ParsedClassSchema,
  fnEnv: Map<string, ParsedSchemaFn>,
  ancestors: ClassSchemaAncestor[] = [],
): CompiledClassSchema {
  // Merge inherited fields, ops, and helper fn environments parent-first so
  // subclass declarations override same-named superclass declarations (matching
  // CardDef prototype inheritance in the browser runtime).
  let mergedFieldsByName = new Map<string, ParsedSchemaField>();
  let mergedOpsByName = new Map<string, ParsedSchemaOp>();
  let effectiveFnEnv = new Map<string, ParsedSchemaFn>();

  for (let anc of ancestors) {
    if (anc.fnEnv) {
      for (let [k, v] of anc.fnEnv.entries()) {
        effectiveFnEnv.set(k, v);
      }
    } else {
      for (let fn of anc.mod.functions) {
        effectiveFnEnv.set(fn.name, fn);
      }
    }
    for (let f of anc.cls.fields) {
      mergedFieldsByName.set(f.name, f);
    }
    for (let op of anc.cls.ops) {
      mergedOpsByName.set(op.name, op);
    }
  }
  for (let [k, v] of fnEnv.entries()) {
    effectiveFnEnv.set(k, v);
  }
  for (let f of cls.fields) {
    mergedFieldsByName.set(f.name, f);
  }
  for (let op of cls.ops) {
    mergedOpsByName.set(op.name, op);
  }

  let mergedFields = Array.from(mergedFieldsByName.values());
  let mergedOps = Array.from(mergedOpsByName.values());

  let fieldByName = new Map<string, ParsedSchemaField>();
  let linkFields = new Set<string>();
  let linkManyFields = new Set<string>();
  let readableFields: ReadableSchema['fields'] = [];

  for (let f of mergedFields) {
    fieldByName.set(f.name, f);
    if (f.kind === 'linksTo') linkFields.add(f.name);
    if (f.kind === 'linksToMany') linkManyFields.add(f.name);
    readableFields.push({
      key: f.name,
      kind:
        f.kind === 'containsMany' || f.kind === 'linksToMany'
          ? 'array'
          : f.kind === 'linksTo' || f.kind === 'containsMap'
            ? 'object'
            : 'scalar',
    });
  }

  let readableSchema: ReadableSchema = { fields: readableFields };

  // Compile pure `=` defaults
  let defaults: CompiledDefaultField[] = [];
  for (let f of mergedFields) {
    if (f.defaultExpr === undefined) continue;
    let trimmed = f.defaultExpr.trim();
    try {
      let literalValue = JSON.parse(trimmed);
      defaults.push({ name: f.name, kind: f.kind, literalValue });
    } catch {
      // Pure BXL default expression (e.g. `LOWER(SUBSTITUTE(TRIM(title), " ", "-"))`)
      let inlined = inlineSchemaFunctions(trimmed, effectiveFnEnv);
      let ast = parseBxlAst(inlined, {
        readableSyntax: true,
        schema: readableSchema,
      });
      assertValidBxlProfile(ast, { profile: 'derive' });
      let prepared = prepareNativeJq(inlined, {
        readableSyntax: true,
        schema: readableSchema,
      });
      defaults.push({ name: f.name, kind: f.kind, prepared });
    }
  }

  // Compile non-parameterized `computeVia` fields under BXL `derive` profile
  let rawComputed: CompiledComputeField[] = [];
  let allLinkDeps = new Set<string>();

  for (let f of mergedFields) {
    if (!f.computeVia || f.computeParams) continue;
    let inlined = inlineSchemaFunctions(f.computeVia, effectiveFnEnv);
    let ast = parseBxlAst(inlined, {
      readableSyntax: true,
      schema: readableSchema,
    });
    // Enforce deterministic `derive` profile (bans NOW(), TODAY(), RAND())
    assertValidBxlProfile(ast, { profile: 'derive' });
    let prepared = prepareNativeJq(inlined, {
      readableSyntax: true,
      schema: readableSchema,
    });

    // Extract static linkDependencies (any dep rooted at a linksTo / linksToMany field)
    let linkDeps = new Set<string>();
    for (let dep of prepared.deps) {
      let root = dep.split('.')[0];
      if (linkFields.has(root) || linkManyFields.has(root)) {
        linkDeps.add(dep);
        allLinkDeps.add(dep);
      }
    }
    // Also scan inlined expression for `<linkField>.<prop>` in case jq compiled a pipe
    for (let lf of [...linkFields, ...linkManyFields]) {
      let re = new RegExp(`\\b${lf}\\.([A-Za-z_][A-Za-z0-9_.]*)`, 'g');
      for (let m of inlined.matchAll(re)) {
        let dep = `${lf}.${m[1]}`;
        linkDeps.add(dep);
        allLinkDeps.add(dep);
      }
    }

    rawComputed.push({
      name: f.name,
      kind: f.kind,
      sourceExpr: f.computeVia,
      inlinedExpr: inlined,
      compiledJq: prepared.compiledSource,
      prepared,
      deps: prepared.deps,
      linkDependencies: Array.from(linkDeps),
    });
  }

  // Topological sort of computed fields so chained `computeVia` fields evaluate in order
  let computedByName = new Map(rawComputed.map((c) => [c.name, c]));
  let sorted: CompiledComputeField[] = [];
  let state = new Map<string, 'visiting' | 'done'>();

  let visit = (c: CompiledComputeField) => {
    let st = state.get(c.name);
    if (st === 'done') return;
    if (st === 'visiting') {
      throw new Error(
        `Cyclic computeVia dependency involving "${cls.className}.${c.name}"`,
      );
    }
    state.set(c.name, 'visiting');
    for (let dep of c.deps) {
      let root = dep.split('.')[0];
      let depField = computedByName.get(root);
      if (depField && depField.name !== c.name) {
        visit(depField);
      }
    }
    state.set(c.name, 'done');
    sorted.push(c);
  };
  for (let c of rawComputed) visit(c);

  // Combine class schemaHash with ancestor schemaHashes and imported `export fn` hashes
  let hash = createHash('sha256').update(mod.schemaHash);
  for (let anc of ancestors) {
    hash.update(
      `|anc:${anc.mod.moduleId}#${anc.cls.className}:${anc.mod.schemaHash}`,
    );
  }
  let fnHash = hash
    .update(
      JSON.stringify(
        Array.from(effectiveFnEnv.entries())
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => [k, v.params, v.body]),
      ),
    )
    .digest('hex');

  return {
    moduleId: mod.moduleId,
    className: cls.className,
    baseClass: cls.baseClass,
    schemaHash: fnHash,
    fields: mergedFields,
    fieldByName,
    linkFields,
    linkManyFields,
    defaults,
    computedFields: sorted,
    allLinkDependencies: Array.from(allLinkDeps),
    ops: mergedOps,
  };
}

/**
 * Lightweight pre-pass that lowers `<schema>...</schema>` blocks into typed
 * TypeScript `declare` members + `static readonly __schemaIr` so Glint and
 * client code can consume `.gts` modules with full autocomplete.
 */
export function lowerSchemaBlocksToTs(
  moduleId: string,
  source: string,
): string {
  let parsed = parseModuleSchema(moduleId, source);
  let classIdx = 0;
  return source.replace(/<schema>[\s\S]*?<\/schema>/g, () => {
    let cls = parsed.classes[classIdx];
    if (!cls) {
      return '/* <schema> module fn library lowered */';
    }
    classIdx++;
    let lines: string[] = [];
    for (let f of cls.fields) {
      let readonlyMod = f.computeVia ? 'readonly ' : '';
      if (f.computeParams) {
        let sig = f.computeParams
          .map((p) => `${p.name}: InstanceType<typeof ${p.typeName}>`)
          .join(', ');
        lines.push(
          `  declare ${f.name}: (${sig}) => InstanceType<typeof ${f.typeName}>;`,
        );
      } else if (f.kind === 'containsMany' || f.kind === 'linksToMany') {
        lines.push(
          `  declare ${readonlyMod}${f.name}: InstanceType<typeof ${f.typeName}>[];`,
        );
      } else if (f.kind === 'containsMap') {
        lines.push(
          `  declare ${readonlyMod}${f.name}: Record<string, InstanceType<typeof ${f.typeName}>>;`,
        );
      } else {
        lines.push(
          `  declare ${readonlyMod}${f.name}: InstanceType<typeof ${f.typeName}>;`,
        );
      }
    }
    lines.push(
      `  static readonly __schemaHash = ${JSON.stringify(parsed.schemaHash)};`,
    );
    return lines.join('\n');
  });
}
