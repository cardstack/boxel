// Static `<schema>...</schema>` parser, acyclic `export fn` DAG resolver,
// link-dependency extractor, and `@cardstack/bxl` compiler for `.gts` modules.
//
// Zero author JavaScript is imported or executed. Every `<schema>` block is
// parsed statically from `.gts` source, compiled into immutable IR +
// `PreparedNativeJq` evaluators under BXL's deterministic `derive` profile,
// and content-hashed independently of `<template>`, CSS, and client-only TS.

import { createHash } from 'node:crypto';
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
  baseClass: string;
  fields: ParsedSchemaField[];
  ops: ParsedSchemaOp[];
  rawBlock: string;
}

export interface ParsedModuleSchema {
  moduleId: string;
  imports: ParsedImport[];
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

const IMPORT_NAMED_RE =
  /^\s*import\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]\s*;?/gm;
const IMPORT_DEFAULT_RE =
  /^\s*import\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s+['"]([^'"]+)['"]\s*;?/gm;

export function parseEsmImports(source: string): ParsedImport[] {
  let out: ParsedImport[] = [];
  for (let m of source.matchAll(IMPORT_NAMED_RE)) {
    let spec = m[2];
    for (let part of m[1].split(',')) {
      let trimmed = part.trim().replace(/^type\s+/, '');
      if (!trimmed) continue;
      let asMatch = trimmed.match(/^(\w+)\s+as\s+(\w+)$/);
      if (asMatch) {
        out.push({
          importedName: asMatch[1],
          localName: asMatch[2],
          specifier: spec,
        });
      } else {
        out.push({
          importedName: trimmed,
          localName: trimmed,
          specifier: spec,
        });
      }
    }
  }
  for (let m of source.matchAll(IMPORT_DEFAULT_RE)) {
    out.push({
      importedName: 'default',
      localName: m[1],
      specifier: m[2],
    });
  }
  return out;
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
  let imports = parseEsmImports(source);
  let functions: ParsedSchemaFn[] = [];
  let classes: ParsedClassSchema[] = [];

  // Enforce Rule 1: bare `<schema>` tag only (no attributes)
  if (/<schema\s+[^>]+>/.test(source)) {
    throw new Error(
      `[${moduleId}] <schema> must be a bare tag with no attributes`,
    );
  }

  // Locate every `<schema>...</schema>` block and determine if it is inside an
  // enclosing `export class Name extends Base { ... }` or at module top level.
  let schemaRe = /<schema>([\s\S]*?)<\/schema>/g;
  let match: RegExpExecArray | null;
  let canonicalParts: string[] = [];

  while ((match = schemaRe.exec(source)) !== null) {
    let blockBody = match[1];
    let blockStart = match.index;

    // Enforce Rule 2: zero `@` decorators inside `<schema>`
    let stripped = stripLineComments(blockBody);
    if (/(?:^|\s)@[A-Za-z_]/.test(stripped)) {
      throw new Error(
        `[${moduleId}] @decorators are not allowed inside <schema>`,
      );
    }

    // Determine enclosing class by scanning backwards for the nearest unclosed
    // `class Name extends Base {`
    let before = source.slice(0, blockStart);
    let classHeaderRe =
      /(?:export\s+)?class\s+([A-Za-z_][A-Za-z0-9_]*)\s+extends\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/g;
    let enclosing: {
      className: string;
      baseClass: string;
      start: number;
    } | null = null;
    let cm: RegExpExecArray | null;
    while ((cm = classHeaderRe.exec(before)) !== null) {
      // Count net braces between cm.index and blockStart to confirm we're still inside
      let segment = before.slice(cm.index);
      let depth = 0;
      for (let ch of segment) {
        if (ch === '{') depth++;
        else if (ch === '}') depth--;
      }
      if (depth > 0) {
        enclosing = {
          className: cm[1],
          baseClass: cm[2],
          start: cm.index,
        };
      }
    }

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
      let classSlice = source.slice(enclosing.start, blockStart);
      if (/@(?:field|operation)\b/.test(classSlice)) {
        throw new Error(
          `[${moduleId}] Class ${enclosing.className} cannot mix <schema> with legacy @field or @operation decorators`,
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
        className: enclosing.className,
        baseClass: enclosing.baseClass,
        fields,
        ops,
        rawBlock: blockBody.trim(),
      });
      canonicalParts.push(
        `class:${enclosing.className}:${enclosing.baseClass}:${JSON.stringify({ fields, ops })}`,
      );
    }
  }

  let schemaHash = createHash('sha256')
    .update(canonicalParts.join('\n'))
    .digest('hex');

  return {
    moduleId,
    imports,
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

/**
 * Resolves a class's `<schema>` ancestor chain (root-most parent first, up to
 * immediate parent) across same-module declarations and relative ESM imports.
 * Stops cleanly at external base classes (`CardDef`, `FieldDef`, `@cardstack/base/*`).
 */
export function resolveClassAncestors(
  modId: string,
  cls: ParsedClassSchema,
  parsedByModId: Map<string, ParsedModuleSchema>,
  fnEnvByModId?: Map<string, Map<string, ParsedSchemaFn>>,
): ClassSchemaAncestor[] {
  let ancestorsReversed: ClassSchemaAncestor[] = [];
  let visited = new Set<string>([`${modId}#${cls.className}`]);
  let curModId = modId;
  let curMod = parsedByModId.get(modId);
  let curCls = cls;

  while (curMod && curCls.baseClass) {
    let baseLocal = curCls.baseClass;
    if (
      baseLocal === 'CardDef' ||
      baseLocal === 'FieldDef' ||
      baseLocal === 'FileDef' ||
      baseLocal === 'BaseDef'
    ) {
      break;
    }

    let parentModId: string | undefined;
    let parentClassName: string | undefined;

    let sameModClass = curMod.classes.find((c) => c.className === baseLocal);
    if (sameModClass) {
      parentModId = curModId;
      parentClassName = sameModClass.className;
    } else {
      let imp = curMod.imports.find((i) => i.localName === baseLocal);
      if (imp && imp.specifier.startsWith('.')) {
        let dir = curModId.includes('/')
          ? curModId.slice(0, curModId.lastIndexOf('/'))
          : '';
        let rawParts = (dir ? `${dir}/${imp.specifier}` : imp.specifier)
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
        parentModId = normParts.join('/');
        parentClassName =
          imp.importedName === 'default' ? baseLocal : imp.importedName;
      }
    }

    if (!parentModId || !parentClassName) break;

    let parentKey = `${parentModId}#${parentClassName}`;
    if (visited.has(parentKey)) {
      throw new Error(
        `Cyclic class inheritance involving "${curModId}#${curCls.className}" -> "${parentKey}"`,
      );
    }
    visited.add(parentKey);

    let parentMod = parsedByModId.get(parentModId);
    if (!parentMod) break;
    let parentCls = parentMod.classes.find(
      (c) => c.className === parentClassName,
    );
    if (!parentCls) break;

    ancestorsReversed.push({
      mod: parentMod,
      cls: parentCls,
      fnEnv: fnEnvByModId?.get(parentModId),
    });
    curModId = parentModId;
    curMod = parentMod;
    curCls = parentCls;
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
