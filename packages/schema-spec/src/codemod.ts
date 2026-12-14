import type { FieldKind, ImportBinding } from './ir.ts';
import { extractImports, maskCommentsAndStrings } from './scanner.ts';

export interface LegacyFieldExtract {
  name: string;
  kind: FieldKind;
  typeName: string;
  keyTypeName?: string;
  nestedMapValueKind?: FieldKind;
  searchable?: boolean | string | string[];
  defaultRaw?: string;
  hasQuery?: boolean;
  queryRaw?: string;
  isComputed: boolean;
  computeViaRaw?: string;
  computeBxlRaw?: string;
  computeParamsRaw?: string;
  extraDecorators: string[];
  startOffset: number;
  endOffset: number;
}

export interface LegacyClassExtract {
  className: string;
  extendsName?: string;
  bodyStart: number;
  bodyEnd: number;
  fields: LegacyFieldExtract[];
  imports: ImportBinding[];
}

export interface CodemodIssue {
  className: string;
  fieldName: string;
  reason: string;
}

export interface CodemodResult {
  changed: boolean;
  code: string;
  classesConverted: number;
  fieldsConverted: number;
  manualReview: CodemodIssue[];
}

function splitTopLevelArgs(argStr: string): string[] {
  const parts: string[] = [];
  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;
  let quote: string | null = null;
  let start = 0;

  for (let i = 0; i < argStr.length; i++) {
    const ch = argStr[i]!;
    if (quote) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') depthParen++;
    else if (ch === ')') depthParen--;
    else if (ch === '{') depthBrace++;
    else if (ch === '}') depthBrace--;
    else if (ch === '[') depthBracket++;
    else if (ch === ']') depthBracket--;
    else if (
      ch === ',' &&
      depthParen === 0 &&
      depthBrace === 0 &&
      depthBracket === 0
    ) {
      parts.push(argStr.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = argStr.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function unwrapThunkType(raw: string): string {
  const m = raw.trim().match(/^\(\s*\)\s*=>\s*([A-Za-z_$][\w$.]*)$/);
  return m ? m[1]! : raw.trim();
}

function extractBalancedFrom(
  source: string,
  openPos: number,
  openChar: string,
  closeChar: string,
): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = openPos; i < source.length; i++) {
    const ch = source[i]!;
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        i++;
      }
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseObjectProp(objRaw: string, propName: string): string | undefined {
  const trimmed = objRaw.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined;
  const inner = trimmed.slice(1, -1);
  const entries = splitTopLevelArgs(inner);
  for (const entry of entries) {
    // Handle method shorthand `computeVia(this: Product) { ... }`
    const methodRe = new RegExp(`^${propName}\\s*\\([\\s\\S]*\\)\\s*\\{[\\s\\S]*\\}$`);
    if (methodRe.test(entry)) {
      return entry;
    }
    const kv = entry.match(new RegExp(`^${propName}\\s*:\\s*([\\s\\S]+)$`));
    if (kv) return kv[1]!.trim();
  }
  return undefined;
}

function parseSearchableOption(raw?: string): boolean | string | string[] | undefined {
  if (!raw) return undefined;
  const t = raw.trim();
  if (t === 'true') return true;
  if (t === 'false') return false;
  if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) {
    return t.slice(1, -1);
  }
  if (t.startsWith('[') && t.endsWith(']')) {
    return splitTopLevelArgs(t.slice(1, -1)).map((s) =>
      s.replace(/^['"]|['"]$/g, ''),
    );
  }
  return undefined;
}

function normalizeContractModifier(rawDec: string): string | undefined {
  const m = rawDec.trim().match(/^@(seat|custody|bucket)(?:\(([\s\S]*)\))?$/);
  if (!m) return undefined;
  const name = m[1]!;
  const arg = m[2]?.trim();
  if (!arg) return name;
  if (arg.startsWith('{') && arg.endsWith('}')) {
    const inner = arg.slice(1, -1).trim();
    const pairs = splitTopLevelArgs(inner).map((p) => p.replace(/'/g, '"'));
    return `${name}(${pairs.join(', ')})`;
  }
  return `${name}(${arg.replace(/'/g, '"')})`;
}

export function extractLegacyClasses(source: string): LegacyClassExtract[] {
  const masked = maskCommentsAndStrings(source);
  const imports = extractImports(source);
  const classes: LegacyClassExtract[] = [];

  const classRe =
    /(?:export\s+(?:default\s+)?)?\bclass\s+([A-Za-z_$][\w$]*)(?:\s+extends\s+([A-Za-z_$][\w$.]*))?\s*\{/g;
  let cm: RegExpExecArray | null;
  while ((cm = classRe.exec(masked)) !== null) {
    const bodyStart = cm.index + cm[0].length - 1;
    if (classes.some((c) => bodyStart > c.bodyStart && bodyStart < c.bodyEnd)) {
      continue;
    }
    const bodyEnd = extractBalancedFrom(source, bodyStart, '{', '}');
    if (bodyEnd === -1) continue;

    const classBody = source.slice(bodyStart + 1, bodyEnd);
    const maskedBody = masked.slice(bodyStart + 1, bodyEnd);
    if (/<schema\b/.test(maskedBody)) continue; // already migrated

    const fields: LegacyFieldExtract[] = [];
    const fieldRe =
      /((?:@(?:seat|custody|bucket)(?:\([^)]*\))?\s*)*)(?:@field\s+)?([A-Za-z_$][\w$]*)\s*=\s*(contains|containsMany|linksTo|linksToMany|containsMap|containsSet)\s*\(/g;

    let fm: RegExpExecArray | null;
    while ((fm = fieldRe.exec(maskedBody)) !== null) {
      // Only match declarations that have `@field` OR `@seat`/`@custody`/`@bucket`
      const fullPrefix = classBody.slice(fm.index, fm.index + fm[0].length);
      if (!/@(?:field|seat|custody|bucket)\b/.test(fullPrefix)) continue;

      const openParenLocal = fm.index + fm[0].length - 1;
      const closeParenLocal = extractBalancedFrom(
        classBody,
        openParenLocal,
        '(',
        ')',
      );
      if (closeParenLocal === -1) continue;

      let endLocal = closeParenLocal + 1;
      while (endLocal < classBody.length && /[ \t]/.test(classBody[endLocal]!)) {
        endLocal++;
      }
      if (classBody[endLocal] === ';') endLocal++;

      const fieldName = fm[2]!;
      const kind = fm[3]! as FieldKind;
      const argsRaw = classBody.slice(openParenLocal + 1, closeParenLocal);
      const args = splitTopLevelArgs(argsRaw);

      let typeName = '';
      let keyTypeName: string | undefined;
      let nestedMapValueKind: FieldKind | undefined;
      let optsRaw: string | undefined;

      if (kind === 'containsMap') {
        keyTypeName = unwrapThunkType(args[0] ?? 'unknown');
        const valArg = args[1] ?? 'unknown';
        const mapOfMatch = valArg.match(/^mapOf\s*\(([\s\S]+)\)$/);
        if (mapOfMatch) {
          const innerArgs = splitTopLevelArgs(mapOfMatch[1]!);
          nestedMapValueKind = 'containsMap';
          typeName = `${unwrapThunkType(innerArgs[0] ?? 'unknown')}, ${unwrapThunkType(innerArgs[1] ?? 'unknown')}`;
          optsRaw = innerArgs[2] ?? args[2];
        } else {
          typeName = unwrapThunkType(valArg);
          optsRaw = args[2];
        }
      } else {
        typeName = unwrapThunkType(args[0] ?? 'unknown');
        optsRaw = args[1];
      }

      const searchable = parseSearchableOption(
        optsRaw ? parseObjectProp(optsRaw, 'searchable') : undefined,
      );
      const defaultRaw = optsRaw ? parseObjectProp(optsRaw, 'default') : undefined;
      const queryRaw = optsRaw ? parseObjectProp(optsRaw, 'query') : undefined;
      const computeViaRaw = optsRaw
        ? parseObjectProp(optsRaw, 'computeVia')
        : undefined;
      const computeParamsRaw = optsRaw
        ? parseObjectProp(optsRaw, 'params')
        : undefined;

      let computeBxlRaw: string | undefined;
      if (computeViaRaw) {
        const bxlMatch = computeViaRaw.match(/^bxl`([\s\S]*)`$/);
        if (bxlMatch) computeBxlRaw = bxlMatch[1]!.trim();
      }

      const decStr = classBody.slice(fm.index, fm.index + (fm[1]?.length ?? 0));
      const extraDecorators: string[] = [];
      for (const dm of decStr.matchAll(/@(?:seat|custody|bucket)(?:\([^)]*\))?/g)) {
        const norm = normalizeContractModifier(dm[0]);
        if (norm) extraDecorators.push(norm);
      }
      if (optsRaw) {
        const bits = parseObjectProp(optsRaw, 'bits');
        if (bits) extraDecorators.push(`bits(${bits})`);
        const optional = parseObjectProp(optsRaw, 'optional');
        if (optional === 'true') extraDecorators.push('optional');
      }

      fields.push({
        name: fieldName,
        kind,
        typeName,
        keyTypeName,
        nestedMapValueKind,
        searchable,
        defaultRaw,
        hasQuery: Boolean(queryRaw),
        queryRaw,
        isComputed: Boolean(computeViaRaw),
        computeViaRaw,
        computeBxlRaw,
        computeParamsRaw,
        extraDecorators,
        startOffset: bodyStart + 1 + fm.index,
        endOffset: bodyStart + 1 + endLocal,
      });

      fieldRe.lastIndex = endLocal;
    }

    if (fields.length > 0) {
      classes.push({
        className: cm[1]!,
        extendsName: cm[2],
        bodyStart,
        bodyEnd,
        fields,
        imports,
      });
    }
  }

  return classes;
}

function translateSimpleJsComputeToBxl(
  rawCompute: string,
): string | undefined {
  // Extract single return expression inside `function (...) { return EXPR; }` or `computeVia(...) { return EXPR; }`
  const bodyMatch = rawCompute.match(/\{([\s\S]*)\}$/);
  if (!bodyMatch) return undefined;
  const body = bodyMatch[1]!.trim();

  // Pattern 1: `[this.a, this.b].filter(Boolean).join(' ')`
  const joinMatch = body.match(
    /^return\s+\[([^\]]+)\]\.filter\(Boolean\)\.join\((['"])([^'"]*)\2\)\s*;?$/,
  );
  if (joinMatch) {
    const items = joinMatch[1]!
      .split(',')
      .map((s) => s.trim().replace(/^this\??\./, ''))
      .join(', ');
    const sep = joinMatch[3]!;
    return `TEXTJOIN("${sep}", TRUE, [${items}])`;
  }

  // Pattern 2: `return this.cardInfo?.name?.trim()?.length ? this.cardInfo.name : (this.foo ?? 'Fallback');`
  const cardInfoTitleMatch = body.match(
    /^return\s+this\.cardInfo\??\.name\??\.trim\(\)\??\.length\s*\?\s*this\.cardInfo\.name\s*:\s*\(?this\.([A-Za-z_]\w*)\s*\?\?\s*(['"])([^'"]*)\2\)?\s*;?$/,
  );
  if (cardInfoTitleMatch) {
    const fallbackField = cardInfoTitleMatch[1]!;
    const fallbackLit = cardInfoTitleMatch[3]!;
    return `IF(ISBLANK(TRIM(cardInfo.name)), IF(ISBLANK(${fallbackField}), "${fallbackLit}", ${fallbackField}), cardInfo.name)`;
  }

  // Pattern 3: `return this.cardInfo?.name?.trim() || 'Fallback';`
  const cardInfoOrMatch = body.match(
    /^return\s+this\.cardInfo\??\.name\??\.trim\(\)\s*\|\|\s*(['"])([^'"]*)\1\s*;?$/,
  );
  if (cardInfoOrMatch) {
    return `IF(ISBLANK(TRIM(cardInfo.name)), "${cardInfoOrMatch[2]!}", TRIM(cardInfo.name))`;
  }

  // Pattern 4: `return this.a ?? this.b;` or `return this.a ?? 'fallback';`
  const nullishMatch = body.match(
    /^return\s+this\??\.([A-Za-z_][\w.?]*)\s*\?\?\s*(this\??\.[A-Za-z_][\w.?]*|['"][^'"]*['"]|[0-9.]+)\s*;?$/,
  );
  if (nullishMatch) {
    const lhs = nullishMatch[1]!.replace(/\?\./g, '.');
    const rhs = nullishMatch[2]!
      .replace(/^this\??\./, '')
      .replace(/\?\./g, '.')
      .replace(/^'([^']*)'$/, '"$1"');
    return `IF(ISBLANK(${lhs}), ${rhs}, ${lhs})`;
  }

  // Pattern 5: `return this.a?.b` or `return this.images?.[0]` or `return this.name`
  const pickMatch = body.match(
    /^return\s+this\??\.([A-Za-z_][\w.?[\]0-9]*)\s*;?$/,
  );
  if (pickMatch) {
    return pickMatch[1]!.replace(/\?\./g, '.').replace(/\.\[/g, '[');
  }

  // Pattern 6: `return this.status.label !== 'Closed Won' && this.status.label !== 'Closed Lost';`
  const neqAndMatch = body.match(
    /^return\s+\(?\s*this\.([A-Za-z_][\w.]*)\s*!==\s*(['"])([^'"]*)\2\s*&&\s*this\.([A-Za-z_][\w.]*)\s*!==\s*(['"])([^'"]*)\5\s*\)?\s*;?$/,
  );
  if (neqAndMatch) {
    return `${neqAndMatch[1]!} != "${neqAndMatch[3]!}" AND ${neqAndMatch[4]!} != "${neqAndMatch[6]!}"`;
  }

  return undefined;
}

function formatSchemaFieldLine(
  f: LegacyFieldExtract,
  className: string,
  manualReview: CodemodIssue[],
): string | undefined {
  let kindExpr: string;
  if (f.kind === 'containsMap') {
    if (f.nestedMapValueKind === 'containsMap') {
      const [k2, v2] = f.typeName.split(',').map((s) => s.trim());
      kindExpr = `containsMap<${f.keyTypeName}, containsMap<${k2}, ${v2}>>`;
    } else {
      kindExpr = `containsMap<${f.keyTypeName}, ${f.typeName}>`;
    }
  } else {
    kindExpr = `${f.kind}<${f.typeName}>`;
  }

  const mods: string[] = [...f.extraDecorators];
  if (f.searchable === true) {
    mods.push('searchable');
  } else if (typeof f.searchable === 'string') {
    mods.push(`searchable("${f.searchable}")`);
  } else if (Array.isArray(f.searchable)) {
    mods.push(`searchable(${f.searchable.map((s) => `"${s}"`).join(', ')})`);
  }
  if (f.hasQuery && f.queryRaw) {
    const cleanQuery = f.queryRaw
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/\/\/[^\n]*/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    mods.push(cleanQuery.startsWith('{') ? `query ${cleanQuery}` : `query(${cleanQuery})`);
  }

  const modStr = mods.length ? ' ' + mods.join(' ') : '';

  if (f.computeBxlRaw) {
    const cleanedBxl = f.computeBxlRaw
      .replace(/\$([A-Za-z_]\w*)/g, '$1')
      .replace(/\.([A-Za-z_]\w*)/g, '$1');
    if (f.computeParamsRaw) {
      const paramsInner = f.computeParamsRaw.trim().replace(/^\{|\}$/g, '').trim();
      const paramPairs = splitTopLevelArgs(paramsInner).join(', ');
      return `    ${f.name}: ${kindExpr}${modStr} computeVia(${paramPairs}) => ${cleanedBxl};`;
    }
    return `    ${f.name}: ${kindExpr}${modStr} computeVia ${cleanedBxl};`;
  }

  if (f.computeViaRaw) {
    const translated = translateSimpleJsComputeToBxl(f.computeViaRaw);
    if (!translated) {
      manualReview.push({
        className,
        fieldName: f.name,
        reason: 'Complex JS computeVia requires manual BXL translation or expressionLib helper.',
      });
      return undefined;
    }
    return `    ${f.name}: ${kindExpr}${modStr} computeVia ${translated};`;
  }

  if (f.defaultRaw !== undefined) {
    const cleanedDefault = f.defaultRaw.replace(/n$/, '');
    return `    ${f.name}: ${kindExpr}${modStr} = ${cleanedDefault};`;
  }

  return `    ${f.name}: ${kindExpr}${modStr};`;
}

/**
 * Codemod converting legacy `@field` declarations in a `.gts` file into bare
 * `<schema>...</schema>` blocks (preserving ESM imports, host metadata, client
 * methods, `<template>`, and `<style scoped>`).
 *
 * Classes containing untranslatable complex JS `computeVia` are skipped unless
 * `partial: true` is passed, preventing mixed `<schema>` + `@field` output.
 */
export function codemodLegacyToSchema(
  source: string,
  options: { partial?: boolean } = {},
): CodemodResult {
  const classes = extractLegacyClasses(source);
  const manualReview: CodemodIssue[] = [];
  let out = source;
  let classesConverted = 0;
  let fieldsConverted = 0;

  // Apply edits from back to front so offsets remain valid
  for (let i = classes.length - 1; i >= 0; i--) {
    const cls = classes[i]!;
    const classIssues: CodemodIssue[] = [];
    const lines: string[] = [];

    for (const f of cls.fields) {
      const line = formatSchemaFieldLine(f, cls.className, classIssues);
      if (line) lines.push(line);
    }

    manualReview.push(...classIssues);

    // Never emit a class that mixes <schema> with leftover @field decorators
    if (classIssues.length > 0 && !options.partial) {
      continue;
    }
    if (lines.length === 0) continue;

    // Remove legacy @field spans from back to front inside this class
    const sortedFields = [...cls.fields].sort(
      (a, b) => b.startOffset - a.startOffset,
    );
    const firstFieldStart = Math.min(...cls.fields.map((f) => f.startOffset));

    let nextOut = out;
    for (const f of sortedFields) {
      // Also trim trailing newline/indentation of removed field line
      let cutStart = f.startOffset;
      while (cutStart > 0 && (nextOut[cutStart - 1] === ' ' || nextOut[cutStart - 1] === '\t')) {
        cutStart--;
      }
      let cutEnd = f.endOffset;
      if (nextOut[cutEnd] === '\r') cutEnd++;
      if (nextOut[cutEnd] === '\n') cutEnd++;
      nextOut = nextOut.slice(0, cutStart) + nextOut.slice(cutEnd);
    }

    // Recompute insertion offset at the start of the first removed field's line
    let insertAt = firstFieldStart;
    while (insertAt > 0 && (out[insertAt - 1] === ' ' || out[insertAt - 1] === '\t')) {
      insertAt--;
    }

    const schemaBlock = `  <schema>\n${lines.join('\n')}\n  </schema>\n`;
    nextOut = nextOut.slice(0, insertAt) + schemaBlock + nextOut.slice(insertAt);
    out = nextOut;
    classesConverted++;
    fieldsConverted += lines.length;
  }

  return {
    changed: out !== source,
    code: out,
    classesConverted,
    fieldsConverted,
    manualReview,
  };
}
