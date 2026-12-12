// Browser- and Node-safe `<schema>...</schema>` lowering pre-pass.
//
// Runs directly before `content-tag` in `transpile.ts` (and `module-syntax.ts`),
// lowering static `<schema>` declarations inside `.gts` modules into runtime
// `@field` / `@operation` / `@cardstack/bxl` bindings for the browser and
// module-definition prerenderer, while keeping the `.gts` source file 100%
// declarative `<schema>` with zero `@field` / `@operation` decorators.
//
// Zero `node:*` imports so this file bundles cleanly in both Node and Vite.

const PRIMITIVE_FIELD_TYPES = new Set([
  'StringField',
  'NumberField',
  'BooleanField',
  'DateField',
  'DateTimeField',
  'TextAreaField',
  'MarkdownField',
  'UrlField',
  'EmailField',
  'JsonField',
  'CodeRefField',
  'BaseInstance',
  'CardDef',
]);

interface LoweredField {
  name: string;
  kind: 'contains' | 'containsMany' | 'linksTo' | 'linksToMany' | 'containsMap';
  typeExpr: string;
  keyTypeExpr?: string;
  options: string[];
  computeViaBxl?: string;
  computeViaRaw?: string;
  computeIsJq?: boolean;
  defaultExpr?: string;
  onCreateExpr?: string;
}

interface LoweredOp {
  name: string;
  base: string;
  params: Array<{ name: string; typeExpr: string; defaultExpr?: string }>;
  body: string;
}

function stripSchemaComments(body: string): string {
  let out = '';
  let i = 0;
  let inStr: string | null = null;
  while (i < body.length) {
    let ch = body[i];
    if (inStr) {
      out += ch;
      if (ch === '\\' && i + 1 < body.length) {
        out += body[i + 1];
        i += 2;
        continue;
      }
      if (ch === inStr) inStr = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inStr = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && body[i + 1] === '/') {
      // Only treat `//` as a line comment when it starts a line (after optional
      // indentation); inline `//` inside an expression is BXL's null-coalescing
      // operator (e.g. `heading // "Objet"`).
      let lineStart = out.lastIndexOf('\n') + 1;
      if (/^[ \t]*$/.test(out.slice(lineStart))) {
        while (i < body.length && body[i] !== '\n') i++;
        continue;
      }
    }
    if (ch === '/' && body[i + 1] === '*') {
      i += 2;
      while (i + 1 < body.length && !(body[i] === '*' && body[i + 1] === '/')) {
        i++;
      }
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function splitTopLevelStatements(body: string): string[] {
  let stmts: string[] = [];
  let cur = '';
  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;
  let inStr: string | null = null;

  for (let i = 0; i < body.length; i++) {
    let ch = body[i];
    if (inStr) {
      cur += ch;
      if (ch === '\\' && i + 1 < body.length) {
        cur += body[i + 1];
        i++;
        continue;
      }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inStr = ch;
      cur += ch;
      continue;
    }
    if (ch === '(') depthParen++;
    else if (ch === ')') depthParen--;
    else if (ch === '{') depthBrace++;
    else if (ch === '}') {
      depthBrace--;
      cur += ch;
      if (
        depthBrace === 0 &&
        depthParen === 0 &&
        depthBracket === 0 &&
        /^\s*op\s+/.test(cur)
      ) {
        let trimmed = cur.trim();
        if (trimmed) stmts.push(trimmed);
        cur = '';
        continue;
      }
      continue;
    } else if (ch === '[') depthBracket++;
    else if (ch === ']') depthBracket--;
    else if (
      ch === ';' &&
      depthParen === 0 &&
      depthBrace === 0 &&
      depthBracket === 0
    ) {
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

function readBalanced(
  src: string,
  startIdx: number,
  openCh: string,
  closeCh: string,
): { content: string; endIdx: number } {
  let depth = 0;
  let inStr: string | null = null;
  let i = startIdx;
  for (; i < src.length; i++) {
    let ch = src[i];
    if (inStr) {
      if (ch === '\\' && i + 1 < src.length) {
        i++;
        continue;
      }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inStr = ch;
      continue;
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) {
        return {
          content: src.slice(startIdx + 1, i),
          endIdx: i + 1,
        };
      }
    }
  }
  return { content: src.slice(startIdx + 1), endIdx: src.length };
}

function parseFieldStatement(stmt: string): LoweredField | null {
  let headMatch = stmt.match(
    /^([A-Za-z_$][A-Za-z0-9_$]*)\s*:\s*(containsMany|containsMap|contains|linksToMany|linksTo)\s*<([^>]+)>\s*([\s\S]*)$/,
  );
  if (!headMatch) return null;

  let name = headMatch[1];
  let kind = headMatch[2] as LoweredField['kind'];
  let rawType = headMatch[3].trim();
  let rest = headMatch[4].trim();

  let typeExpr = rawType;
  let keyTypeExpr: string | undefined;
  if (kind === 'containsMap') {
    let parts = rawType.split(',').map((s) => s.trim());
    keyTypeExpr = parts[0];
    typeExpr = parts[1] ?? parts[0];
  }

  let options: string[] = [];
  let computeViaBxl: string | undefined;
  let computeViaRaw: string | undefined;
  let computeIsJq = false;
  let defaultExpr: string | undefined;
  let onCreateExpr: string | undefined;

  let i = 0;
  while (i < rest.length) {
    while (i < rest.length && /\s/.test(rest[i])) i++;
    if (i >= rest.length) break;

    let slice = rest.slice(i);

    if (/^computeViaRaw\b/.test(slice)) {
      let after = slice.slice('computeViaRaw'.length).trim();
      computeViaRaw = after;
      break;
    }

    if (/^computeViaJq\b/.test(slice)) {
      let after = slice.slice('computeViaJq'.length).trim();
      computeViaBxl = after;
      computeIsJq = true;
      break;
    }

    if (/^computeVia\b/.test(slice)) {
      let after = slice.slice('computeVia'.length).trim();
      computeViaBxl = after;
      break;
    }

    if (/^onCreate\b/.test(slice)) {
      let after = slice.slice('onCreate'.length).trim();
      onCreateExpr = after;
      break;
    }

    if (slice.startsWith('=')) {
      defaultExpr = slice.slice(1).trim();
      break;
    }

    if (/^searchable\s*\(/.test(slice)) {
      let openIdx = i + slice.indexOf('(');
      let { content, endIdx } = readBalanced(rest, openIdx, '(', ')');
      options.push(`searchable: ${content.trim()}`);
      i = endIdx;
      continue;
    }

    if (/^searchable\b/.test(slice)) {
      options.push('searchable: true');
      i += 'searchable'.length;
      continue;
    }

    if (/^isUsed\b/.test(slice)) {
      options.push('isUsed: true');
      i += 'isUsed'.length;
      continue;
    }

    if (/^search\s*\(/.test(slice)) {
      let openIdx = i + slice.indexOf('(');
      let { content, endIdx } = readBalanced(rest, openIdx, '(', ')');
      options.push(`search: ${content.trim()}`);
      i = endIdx;
      continue;
    }

    if (/^description\s*\(/.test(slice)) {
      let openIdx = i + slice.indexOf('(');
      let { content, endIdx } = readBalanced(rest, openIdx, '(', ')');
      options.push(`description: ${content.trim()}`);
      i = endIdx;
      continue;
    }

    if (/^query\s*\{/.test(slice)) {
      let openIdx = i + slice.indexOf('{');
      let { content, endIdx } = readBalanced(rest, openIdx, '{', '}');
      options.push(`query: { ${content.trim()} }`);
      i = endIdx;
      continue;
    }

    // Unknown token — skip one character to avoid infinite loop
    i++;
  }

  return {
    name,
    kind,
    typeExpr,
    keyTypeExpr,
    options,
    computeViaBxl,
    computeViaRaw,
    computeIsJq,
    defaultExpr,
    onCreateExpr,
  };
}

function parseOpStatement(stmt: string): LoweredOp | null {
  let m = stmt.match(
    /^op\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(([^)]*)\)(?:\s*:\s*[^\{a]+?)?(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?\s*\{([\s\S]*)\}\s*$/,
  );
  if (!m) return null;
  let name = m[1];
  let paramsRaw = m[2].trim();
  let base = m[3] ?? 'transform';
  let body = m[4].trim();
  let params: LoweredOp['params'] = [];
  if (paramsRaw) {
    for (let part of paramsRaw.split(',')) {
      let pm = part
        .trim()
        .match(
          /^([A-Za-z_$][A-Za-z0-9_$]*)\s*:\s*([^=]+?)(?:\s*=\s*([\s\S]+))?$/,
        );
      if (pm) {
        params.push({
          name: pm[1],
          typeExpr: pm[2].trim(),
          defaultExpr: pm[3]?.trim(),
        });
      }
    }
  }
  return { name, base, params, body };
}

function lowerBareFieldRefsToJq(
  expr: string,
  knownFields: Set<string>,
): string {
  // Rewrite bare field identifiers (e.g. `heading // "Objet"`, `clips[0].vid // null`)
  // into jq dot-paths (`.heading // "Objet"`, `.clips[0].vid // null`) while
  // preserving string literals, keywords, function calls (`FOO(`), and already-dotted paths.
  let keywords = new Set([
    'null',
    'true',
    'false',
    'and',
    'or',
    'not',
    'if',
    'then',
    'elif',
    'else',
    'end',
    'as',
    'try',
    'catch',
    'reduce',
    'foreach',
    'def',
    'empty',
    'length',
    'add',
    'unique',
    'sort',
    'min',
    'max',
    'keys',
    'values',
    'reverse',
    'flatten',
    'tostring',
    'tonumber',
    'type',
    'round',
    'floor',
    'ceil',
    'abs',
    'ascii_downcase',
    'ascii_upcase',
  ]);
  let out = '';
  let i = 0;
  let inStr: string | null = null;
  while (i < expr.length) {
    let ch = expr[i];
    if (inStr) {
      out += ch;
      if (ch === '\\' && i + 1 < expr.length) {
        out += expr[++i];
      } else if (ch === inStr) {
        inStr = null;
      }
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inStr = ch;
      out += ch;
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let start = i;
      while (i < expr.length && /[A-Za-z0-9_$]/.test(expr[i])) i++;
      let ident = expr.slice(start, i);
      let prevNonWs = out.trimEnd().slice(-1);
      let nextNonWs = expr.slice(i).trimStart()[0];
      let isAlreadyDotted = prevNonWs === '.' || prevNonWs === '$';
      let isFunctionCall = nextNonWs === '(';
      let isObjectKey =
        nextNonWs === ':' && expr.slice(i).trimStart()[1] !== ':';
      let isUpperFn = /^[A-Z_][A-Z0-9_]*$/.test(ident);
      if (
        !isAlreadyDotted &&
        !isFunctionCall &&
        !isObjectKey &&
        !isUpperFn &&
        !keywords.has(ident) &&
        (knownFields.has(ident) || /^[a-z]/.test(ident))
      ) {
        out += `.${ident}`;
      } else {
        out += ident;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function emitField(
  f: LoweredField,
  knownFieldNames: Set<string>,
  linkFieldNames: Set<string>,
  needs: { bxl: boolean; overLinks: boolean },
): string {
  let opts = [...f.options];

  if (f.computeViaRaw) {
    opts.push(`computeVia: ${f.computeViaRaw}`);
  } else if (f.computeViaBxl !== undefined) {
    needs.bxl = true;
    let isCompound = !PRIMITIVE_FIELD_TYPES.has(f.typeExpr);
    let jqExpr = f.computeIsJq
      ? f.computeViaBxl
      : lowerBareFieldRefsToJq(f.computeViaBxl, knownFieldNames);
    let bxlOpts = isCompound
      ? `{ libraries: ['core', 'formula'], readableSyntax: false, as: ${f.typeExpr} }`
      : `{ libraries: ['core', 'formula'], readableSyntax: false }`;
    let computeExpr = `__schema_bxl(${JSON.stringify(jqExpr)}, ${bxlOpts})`;

    // Detect any link fields referenced by this formula so the client triggers
    // lazy link loading automatically (no manual `overLinks` boilerplate).
    let touchedLinks: string[] = [];
    for (let ln of linkFieldNames) {
      let re = new RegExp(`\\b${ln}\\b`);
      if (re.test(f.computeViaBxl)) {
        touchedLinks.push(ln);
      }
    }
    if (touchedLinks.length > 0) {
      needs.overLinks = true;
      let linkArgs = touchedLinks.map((l) => JSON.stringify(l)).join(', ');
      computeExpr = `__schema_overLinks(${computeExpr}, ${linkArgs})`;
    }
    opts.push(`computeVia: ${computeExpr}`);
  }

  let fnName =
    f.kind === 'containsMap' ? '__schema_contains' : `__schema_${f.kind}`;
  let typeArg =
    f.kind === 'linksTo' || f.kind === 'linksToMany'
      ? `() => ${f.typeExpr}`
      : f.typeExpr;
  let args = opts.length > 0 ? `${typeArg}, { ${opts.join(', ')} }` : typeArg;

  return `  @__schema_field ${f.name} = ${fnName}(${args});`;
}

function emitOp(
  op: LoweredOp,
  needs: { operation: boolean; program: boolean },
): string {
  needs.operation = true;
  let paramsEntries = op.params
    .map((p) => {
      let t = p.typeExpr;
      let manyMatch = t.match(/^containsMany<(.+)>$/);
      if (manyMatch) {
        return `${p.name}: __schema_containsMany(${manyMatch[1].trim()})`;
      }
      return `${p.name}: ${t}`;
    })
    .join(', ');
  let paramsProp = op.params.length > 0 ? `params: { ${paramsEntries} }, ` : '';

  if (op.base === 'transform') {
    needs.program = true;
    // Allow either raw JS object clauses (if body starts with `raw:`) or
    // verbatim `@cardstack/bxl/mutation` statements.
    if (op.body.startsWith('raw:')) {
      let rawBody = op.body.slice(4).trim();
      return `  @__schema_operation static ${op.name} = { base: 'transform', ${paramsProp}${rawBody} };`;
    }
    return `  @__schema_operation static ${op.name} = { base: 'transform', ${paramsProp}bxl: __schema_program(${JSON.stringify(op.body)}) };`;
  }

  if (op.base === 'appendContainsMany') {
    let fieldMatch = op.body.match(/\bfield\s*:\s*([A-Za-z_$][A-Za-z0-9_$]*)/);
    let itemMatch = op.body.match(/\bitem\s*:\s*([\s\S]+?)\s*;?\s*$/);
    let fieldName = fieldMatch ? JSON.stringify(fieldMatch[1]) : '""';
    let itemExpr = itemMatch ? itemMatch[1].replace(/;\s*$/, '').trim() : '{}';
    return `  @__schema_operation static ${op.name} = { base: 'appendContainsMany', ${paramsProp}field: ${fieldName}, item: ${itemExpr} };`;
  }

  // callApi / query / create / transact — preserve key: value clauses inside `{ ... }`
  let clauseBody = op.body.replace(/;\s*$/g, '').replace(/;\s*\n/g, ',\n');
  return `  @__schema_operation static ${op.name} = { base: ${JSON.stringify(op.base)}, ${paramsProp}${clauseBody} };`;
}

/**
 * Lowers `<schema>...</schema>` blocks inside `.gts` source into runtime
 * `@field` / `@operation` / `@cardstack/bxl` bindings before `content-tag`
 * runs. Returns `source` untouched when no `<schema>` tag is present.
 */
export function lowerSchemaBlocksForRuntime(source: string): string {
  if (!source.includes('<schema>')) {
    return source;
  }

  let needs = {
    field: false,
    bxl: false,
    overLinks: false,
    operation: false,
    program: false,
  };

  let lowered = source.replace(
    /<schema>([\s\S]*?)<\/schema>/g,
    (_full, rawBlock: string) => {
      let cleaned = stripSchemaComments(rawBlock);
      let stmts = splitTopLevelStatements(cleaned);
      let parsedFields: LoweredField[] = [];
      let parsedOps: LoweredOp[] = [];
      let linkFieldNames = new Set<string>();

      for (let stmt of stmts) {
        if (/^op\s+/.test(stmt)) {
          let op = parseOpStatement(stmt);
          if (op) parsedOps.push(op);
          continue;
        }
        let field = parseFieldStatement(stmt);
        if (field) {
          parsedFields.push(field);
          if (field.kind === 'linksTo' || field.kind === 'linksToMany') {
            linkFieldNames.add(field.name);
          }
        }
      }

      if (parsedFields.length > 0) {
        needs.field = true;
      }

      let knownFieldNames = new Set<string>(parsedFields.map((f) => f.name));
      let lines: string[] = [];
      for (let f of parsedFields) {
        lines.push(emitField(f, knownFieldNames, linkFieldNames, needs));
      }
      for (let op of parsedOps) {
        lines.push(emitOp(op, needs));
      }
      return lines.join('\n');
    },
  );

  let headerLines: string[] = [];
  if (needs.field) {
    headerLines.push(
      `import { field as __schema_field, contains as __schema_contains, containsMany as __schema_containsMany, linksTo as __schema_linksTo, linksToMany as __schema_linksToMany } from '@cardstack/base/card-api';`,
    );
  }
  if (needs.bxl) {
    headerLines.push(`import { bxl as __schema_bxl } from '@cardstack/bxl';`);
  }
  if (needs.operation || needs.program) {
    let opsImports = [
      needs.operation ? 'operation as __schema_operation' : '',
      needs.program ? 'bxl as __schema_program' : '',
    ]
      .filter(Boolean)
      .join(', ');
    headerLines.push(
      `import { ${opsImports} } from '@cardstack/base/operations';`,
    );
  }
  if (needs.overLinks) {
    headerLines.push(
      `const __schema_overLinks = (compute: (this: any) => unknown, ...links: string[]) => function (this: any) { for (let link of links) { let v = this[link]; if (Array.isArray(v)) v.length; } return compute.call(this); };`,
    );
  }

  if (headerLines.length === 0) {
    return lowered;
  }
  return `${headerLines.join('\n')}\n${lowered}`;
}
