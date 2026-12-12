// Lossless, source-preserving `<schema>...</schema>` editor for `ModuleSyntax`.
//
// Mutates `<schema>` blocks directly on the `.gts` source string so Code Mode's
// Schema Editor (add / remove / edit field) and host tools never run Babel
// print/recast over the lowered `@__schema_field` AST, preventing any syntax
// or encoding corruption.
//
// Zero `node:*` imports so this file bundles cleanly in both Node and Vite.

export interface SchemaFieldSpan {
  name: string;
  /** Offset within `schemaInner` where the statement starts (including leading indent). */
  lineStart: number;
  /** Offset within `schemaInner` immediately after the statement's trailing newline (or `;`). */
  lineEnd: number;
}

export interface ClassSchemaLocation {
  classBodyStart: number;
  classBodyEnd: number;
  classIndent: string;
  schemaOpenStart?: number;
  schemaOpenEnd?: number;
  schemaCloseStart?: number;
  schemaCloseEnd?: number;
}

function findMatchingBrace(src: string, openBraceIdx: number): number {
  let depth = 0;
  let inStr: string | null = null;
  for (let i = openBraceIdx; i < src.length; i++) {
    let ch = src[i];
    if (inStr) {
      if (ch === '\\' && i + 1 < src.length) {
        i++;
        continue;
      }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '<' && src.startsWith('<template>', i)) {
      let closeTpl = src.indexOf('</template>', i + '<template>'.length);
      if (closeTpl !== -1) {
        i = closeTpl + '</template>'.length - 1;
        continue;
      }
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inStr = ch;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i + 1 < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i++;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export function findClassSchemaLocation(
  src: string,
  className: string,
): ClassSchemaLocation | null {
  let escaped = className.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let re = new RegExp(
    `^([ \\t]*)(?:export\\s+(?:default\\s+)?)?class\\s+${escaped}\\b[^{]*\\{`,
    'm',
  );
  let m = re.exec(src);
  if (!m) return null;

  let classIndent = m[1] ?? '';
  let openBraceIdx = m.index + m[0].length - 1;
  let closeBraceIdx = findMatchingBrace(src, openBraceIdx);
  if (closeBraceIdx === -1) return null;

  let body = src.slice(openBraceIdx + 1, closeBraceIdx);
  let openTagIdx = body.indexOf('<schema>');
  if (openTagIdx === -1) {
    return {
      classBodyStart: openBraceIdx + 1,
      classBodyEnd: closeBraceIdx,
      classIndent,
    };
  }
  let closeTagIdx = body.indexOf('</schema>', openTagIdx + '<schema>'.length);
  if (closeTagIdx === -1) {
    return {
      classBodyStart: openBraceIdx + 1,
      classBodyEnd: closeBraceIdx,
      classIndent,
    };
  }

  let base = openBraceIdx + 1;
  return {
    classBodyStart: base,
    classBodyEnd: closeBraceIdx,
    classIndent,
    schemaOpenStart: base + openTagIdx,
    schemaOpenEnd: base + openTagIdx + '<schema>'.length,
    schemaCloseStart: base + closeTagIdx,
    schemaCloseEnd: base + closeTagIdx + '</schema>'.length,
  };
}

export function parseSchemaFieldSpans(schemaInner: string): SchemaFieldSpan[] {
  let spans: SchemaFieldSpan[] = [];
  let i = 0;
  let n = schemaInner.length;

  while (i < n) {
    // Remember the start of the current line (for clean indentation/deletion)
    let lineStart = i;
    while (i < n && (schemaInner[i] === ' ' || schemaInner[i] === '\t')) i++;
    if (i >= n) break;

    if (schemaInner[i] === '\n' || schemaInner[i] === '\r') {
      i++;
      continue;
    }

    // Full-line `//` comment
    if (schemaInner[i] === '/' && schemaInner[i + 1] === '/') {
      while (i < n && schemaInner[i] !== '\n') i++;
      if (i < n && schemaInner[i] === '\n') i++;
      continue;
    }

    // Block comment
    if (schemaInner[i] === '/' && schemaInner[i + 1] === '*') {
      i += 2;
      while (
        i + 1 < n &&
        !(schemaInner[i] === '*' && schemaInner[i + 1] === '/')
      ) {
        i++;
      }
      i += 2;
      continue;
    }

    // Scan one top-level statement (`op ... { ... }` or `field: ...;`)
    let stmtStart = i;
    let isOp = /^op\s+/.test(schemaInner.slice(stmtStart));
    let dp = 0;
    let db = 0;
    let dk = 0;
    let inStr: string | null = null;

    for (; i < n; i++) {
      let ch = schemaInner[i];
      if (inStr) {
        if (ch === '\\' && i + 1 < n) {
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
      if (ch === '(') dp++;
      else if (ch === ')') dp--;
      else if (ch === '{') db++;
      else if (ch === '}') {
        db--;
        if (isOp && dp === 0 && db === 0 && dk === 0) {
          i++;
          break;
        }
      } else if (ch === '[') dk++;
      else if (ch === ']') dk--;
      else if (ch === ';' && dp === 0 && db === 0 && dk === 0) {
        i++;
        break;
      }
    }

    let stmtEnd = i;
    // Consume trailing horizontal whitespace + single newline for clean line removal
    let lineEnd = stmtEnd;
    while (
      lineEnd < n &&
      (schemaInner[lineEnd] === ' ' || schemaInner[lineEnd] === '\t')
    ) {
      lineEnd++;
    }
    if (schemaInner[lineEnd] === '\r') lineEnd++;
    if (schemaInner[lineEnd] === '\n') lineEnd++;
    i = lineEnd;

    let stmt = schemaInner.slice(stmtStart, stmtEnd).trim();
    let fm = stmt.match(
      /^([A-Za-z_$][A-Za-z0-9_$]*)\s*:\s*(containsMany|containsMap|contains|linksToMany|linksTo)\s*</,
    );
    if (fm) {
      spans.push({
        name: fm[1],
        lineStart,
        lineEnd,
      });
    }
  }

  return spans;
}

/**
 * Ensures `localName` is imported from `specifier` in `src` (or returns an
 * existing local identifier if `importedName` is already imported from
 * `specifier`). Never injects `@cardstack/base/card-api` field decorators.
 */
export function ensureSchemaTypeImport(
  src: string,
  specifier: string,
  importedName: string,
  suggestedLocalName: string,
): { code: string; localName: string } {
  let escapedSpec = specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  if (importedName === 'default') {
    let defaultRe = new RegExp(
      `^import\\s+([A-Za-z_$][A-Za-z0-9_$]*)\\s+from\\s+['"]${escapedSpec}['"]\\s*;?`,
      'm',
    );
    let m = defaultRe.exec(src);
    if (m) {
      return { code: src, localName: m[1] };
    }
    let importLine = `import ${suggestedLocalName} from '${specifier}';\n`;
    return {
      code: insertImportLine(src, importLine),
      localName: suggestedLocalName,
    };
  }

  // Named import: check if an import from `specifier` already exists
  let namedRe = new RegExp(
    `^import\\s*\\{([^}]*)\\}\\s*from\\s*['"]${escapedSpec}['"]\\s*;?`,
    'm',
  );
  let nm = namedRe.exec(src);
  if (nm) {
    let specs = nm[1]
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (let s of specs) {
      let aliasMatch = s.match(
        /^(?:type\s+)?([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?$/,
      );
      if (aliasMatch && aliasMatch[1] === importedName) {
        return { code: src, localName: aliasMatch[2] ?? aliasMatch[1] };
      }
    }
    let entry =
      suggestedLocalName && suggestedLocalName !== importedName
        ? `${importedName} as ${suggestedLocalName}`
        : importedName;
    let updatedSpecs = [...specs, entry].join(', ');
    let replacement = `import { ${updatedSpecs} } from '${specifier}';`;
    let updated =
      src.slice(0, nm.index) + replacement + src.slice(nm.index + nm[0].length);
    return {
      code: updated,
      localName: suggestedLocalName || importedName,
    };
  }

  let entry =
    suggestedLocalName && suggestedLocalName !== importedName
      ? `${importedName} as ${suggestedLocalName}`
      : importedName;
  let importLine = `import { ${entry} } from '${specifier}';\n`;
  return {
    code: insertImportLine(src, importLine),
    localName: suggestedLocalName || importedName,
  };
}

function insertImportLine(src: string, importLine: string): string {
  // Insert immediately after the last top-level `import ...;` statement
  let importRe = /^import\s+[\s\S]*?from\s+['"][^'"]+['"]\s*;?[ \t]*\r?\n?/gm;
  let lastEnd = 0;
  let m: RegExpExecArray | null;
  while ((m = importRe.exec(src)) !== null) {
    lastEnd = m.index + m[0].length;
  }
  if (lastEnd > 0) {
    let needsNewline = src[lastEnd - 1] !== '\n';
    return (
      src.slice(0, lastEnd) +
      (needsNewline ? '\n' : '') +
      importLine +
      src.slice(lastEnd)
    );
  }
  return importLine + src;
}

export function addSchemaFieldToSource(
  src: string,
  opts: {
    className: string;
    fieldName: string;
    fieldType: string;
    typeName: string;
    addFieldAtIndex?: number;
    computedFieldFunctionSourceCode?: string;
  },
): string {
  let loc = findClassSchemaLocation(src, opts.className);
  if (!loc) {
    throw new Error(
      `Could not find class "${opts.className}" in <schema> module`,
    );
  }

  let fieldIndent = `${loc.classIndent}    `;
  let computeSuffix = '';
  if (opts.computedFieldFunctionSourceCode) {
    let trimmed = opts.computedFieldFunctionSourceCode.trim();
    if (/^(?:async\s+)?function\b|^\([^)]*\)\s*=>/.test(trimmed)) {
      computeSuffix = ` computeViaRaw ${trimmed}`;
    } else {
      computeSuffix = ` computeVia ${trimmed}`;
    }
  }
  let fieldLine = `${fieldIndent}${opts.fieldName}: ${opts.fieldType}<${opts.typeName}>${computeSuffix};\n`;

  if (loc.schemaOpenEnd !== undefined && loc.schemaCloseStart !== undefined) {
    let schemaInner = src.slice(loc.schemaOpenEnd, loc.schemaCloseStart);
    let spans = parseSchemaFieldSpans(schemaInner);

    // Match indentation of existing fields in this <schema> block if present
    if (spans.length > 0) {
      let sample = schemaInner.slice(spans[0].lineStart, spans[0].lineEnd);
      let indentMatch = sample.match(/^([ \t]*)/);
      if (indentMatch && indentMatch[1].length > 0) {
        fieldLine = `${indentMatch[1]}${opts.fieldName}: ${opts.fieldType}<${opts.typeName}>${computeSuffix};\n`;
      }
    }

    if (
      opts.addFieldAtIndex !== undefined &&
      opts.addFieldAtIndex >= 0 &&
      opts.addFieldAtIndex < spans.length
    ) {
      let insertAt = loc.schemaOpenEnd + spans[opts.addFieldAtIndex].lineStart;
      return src.slice(0, insertAt) + fieldLine + src.slice(insertAt);
    }

    // Insert at the end of `<schema>...</schema>` right before the closing tag's line
    let closeLineStart = src.lastIndexOf('\n', loc.schemaCloseStart - 1) + 1;
    if (closeLineStart < loc.schemaOpenEnd) {
      // Single-line `<schema></schema>`
      let insertAt = loc.schemaCloseStart;
      return (
        src.slice(0, insertAt) +
        `\n${fieldLine}${loc.classIndent}  ` +
        src.slice(insertAt)
      );
    }
    return src.slice(0, closeLineStart) + fieldLine + src.slice(closeLineStart);
  }

  // Class has no `<schema>` block yet — create one at the top of the class body
  let block = `\n${loc.classIndent}  <schema>\n${fieldLine}${loc.classIndent}  </schema>\n`;
  let insertAt = loc.classBodyStart;
  return src.slice(0, insertAt) + block + src.slice(insertAt);
}

export function removeSchemaFieldFromSource(
  src: string,
  opts: { className: string; fieldName: string },
): { code: string; fieldIndex: number } {
  let loc = findClassSchemaLocation(src, opts.className);
  if (
    !loc ||
    loc.schemaOpenEnd === undefined ||
    loc.schemaCloseStart === undefined
  ) {
    throw new Error(
      `Could not find <schema> block in class "${opts.className}"`,
    );
  }

  let schemaInner = src.slice(loc.schemaOpenEnd, loc.schemaCloseStart);
  let spans = parseSchemaFieldSpans(schemaInner);
  let fieldIndex = spans.findIndex((s) => s.name === opts.fieldName);
  if (fieldIndex === -1) {
    throw new Error(
      `field "${opts.fieldName}" does not exist in <schema> of class "${opts.className}"`,
    );
  }

  let target = spans[fieldIndex];
  let absStart = loc.schemaOpenEnd + target.lineStart;
  let absEnd = loc.schemaOpenEnd + target.lineEnd;
  let updated = src.slice(0, absStart) + src.slice(absEnd);
  return { code: updated, fieldIndex };
}
