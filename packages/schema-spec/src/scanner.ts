import type { DeclarationOwnerKind, ImportBinding, SourceSpan } from './ir.ts';

export interface ScannedSchemaBlock {
  rawContent: string;
  openTagStart: number;
  openTagEnd: number;
  contentStart: number;
  contentEnd: number;
  closeTagEnd: number;
  openTagAttrs: string;
  ownerKind: DeclarationOwnerKind;
  className?: string;
  extendsName?: string;
  implementsInterfaces?: string[];
  exported: boolean;
  classBodyOutsideSchema?: string;
  classBodyStart?: number;
  hasTemplate: boolean;
  span: SourceSpan;
}

export interface ScannedModule {
  filePath: string;
  source: string;
  imports: ImportBinding[];
  localTypes: string[];
  blocks: ScannedSchemaBlock[];
  hasAnyTemplate: boolean;
  hasLegacyFields: boolean;
}

export function offsetToLineCol(
  source: string,
  offset: number,
): { line: number; column: number } {
  let line = 1;
  let lastNewline = -1;
  const clamped = Math.max(0, Math.min(offset, source.length));
  for (let i = 0; i < clamped; i++) {
    if (source.charCodeAt(i) === 10) {
      line++;
      lastNewline = i;
    }
  }
  return { line, column: clamped - lastNewline };
}

/**
 * Strips comments and string/template literals into same-length spaces while
 * preserving newlines so regex/structural scans keep exact offsets.
 */
export function maskCommentsAndStrings(source: string): string {
  const out = source.split('');
  const n = source.length;
  let i = 0;
  while (i < n) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      while (i < n && source[i] !== '\n') {
        out[i] = ' ';
        i++;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out[i] = ' ';
      out[i + 1] = ' ';
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] !== '\n') out[i] = ' ';
        i++;
      }
      if (i + 1 < n) {
        out[i] = ' ';
        out[i + 1] = ' ';
        i += 2;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      out[i] = ' ';
      i++;
      while (i < n && source[i] !== quote) {
        if (source[i] === '\\' && i + 1 < n) {
          if (source[i] !== '\n') out[i] = ' ';
          if (source[i + 1] !== '\n') out[i + 1] = ' ';
          i += 2;
          continue;
        }
        if (source[i] !== '\n') out[i] = ' ';
        i++;
      }
      if (i < n) {
        out[i] = ' ';
        i++;
      }
      continue;
    }
    i++;
  }
  return out.join('');
}

export function extractImports(source: string): ImportBinding[] {
  const bindings: ImportBinding[] = [];
  // Strip comments only (keep string literals for module specifiers)
  const noComments = source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, '');

  const importRe =
    /\bimport\s+(type\s+)?([\s\S]*?)\s+from\s+(['"])([^'"]+)\3\s*;?/g;
  let match: RegExpExecArray | null;
  while ((match = importRe.exec(noComments)) !== null) {
    if (match[1]) continue; // skip `import type ...`
    const clause = match[2]!.trim();
    const moduleSpecifier = match[4]!;

    // Split default + named/namespace
    const braceIdx = clause.indexOf('{');
    const starIdx = clause.indexOf('*');

    if (braceIdx >= 0) {
      const beforeBrace = clause.slice(0, braceIdx).replace(/,\s*$/, '').trim();
      if (beforeBrace) {
        bindings.push({
          localName: beforeBrace,
          importedName: 'default',
          moduleSpecifier,
        });
      }
      const closeBrace = clause.indexOf('}', braceIdx);
      const inner = clause.slice(braceIdx + 1, closeBrace >= 0 ? closeBrace : undefined);
      for (const rawPart of inner.split(',')) {
        const part = rawPart.trim();
        if (!part || /^type\s+/.test(part)) continue;
        const asMatch = part.match(/^(\w+)\s+as\s+(\w+)$/);
        if (asMatch) {
          bindings.push({
            importedName: asMatch[1]!,
            localName: asMatch[2]!,
            moduleSpecifier,
          });
        } else {
          bindings.push({
            importedName: part,
            localName: part,
            moduleSpecifier,
          });
        }
      }
    } else if (starIdx >= 0) {
      const nsMatch = clause.match(/^(?:(\w+)\s*,\s*)?\*\s+as\s+(\w+)$/);
      if (nsMatch) {
        if (nsMatch[1]) {
          bindings.push({
            localName: nsMatch[1],
            importedName: 'default',
            moduleSpecifier,
          });
        }
        bindings.push({
          localName: nsMatch[2]!,
          importedName: '*',
          moduleSpecifier,
        });
      }
    } else if (/^\w+$/.test(clause)) {
      bindings.push({
        localName: clause,
        importedName: 'default',
        moduleSpecifier,
      });
    }
  }
  return bindings;
}

export function extractLocalTypes(maskedSource: string): string[] {
  const names = new Set<string>();
  const classRe = /\bclass\s+([A-Za-z_$][\w$]*)\b/g;
  let m: RegExpExecArray | null;
  while ((m = classRe.exec(maskedSource)) !== null) {
    names.add(m[1]!);
  }
  const constFieldRe =
    /\bconst\s+([A-Z][\w$]*)\s*=\s*(?:markDefinition|enumField|decimalField|createField)\b/g;
  while ((m = constFieldRe.exec(maskedSource)) !== null) {
    names.add(m[1]!);
  }
  const typeRe = /\b(?:type|interface)\s+([A-Za-z_$][\w$]*)\b/g;
  while ((m = typeRe.exec(maskedSource)) !== null) {
    names.add(m[1]!);
  }
  return [...names];
}

function classifyOwner(extendsName?: string): DeclarationOwnerKind {
  if (!extendsName) return 'module-lib';
  if (extendsName === 'InterfaceDef' || /InterfaceDef$/.test(extendsName)) {
    return 'interface-def';
  }
  if (extendsName === 'ContractDef' || /ContractDef$/.test(extendsName)) {
    return 'contract-def';
  }
  if (
    extendsName === 'FieldDef' ||
    /Field$|FieldDef$/.test(extendsName)
  ) {
    return 'field-def';
  }
  if (
    extendsName === 'FileDef' ||
    /FileDef$|ImageDef$|AudioDef$|VideoDef$|FontDef$|ModelDef$/.test(extendsName)
  ) {
    return 'file-def';
  }
  return 'card-def';
}

interface ClassRange {
  exported: boolean;
  className: string;
  extendsName?: string;
  implementsInterfaces?: string[];
  bodyStart: number;
  bodyEnd: number;
}

function findTopLevelClasses(masked: string): ClassRange[] {
  const ranges: ClassRange[] = [];
  const classRe =
    /(export\s+(?:default\s+)?)?\bclass\s+([A-Za-z_$][\w$]*)(?:\s+extends\s+([A-Za-z_$][\w$.]*))?(?:\s+implements\s+([A-Za-z_$][\w$.\s,]*))?\s*\{/g;
  let m: RegExpExecArray | null;
  while ((m = classRe.exec(masked)) !== null) {
    const bodyStart = m.index + m[0].length - 1;
    // Skip nested classes inside another already-recorded class
    if (ranges.some((r) => bodyStart > r.bodyStart && bodyStart < r.bodyEnd)) {
      continue;
    }
    let depth = 0;
    let bodyEnd = masked.length - 1;
    for (let i = bodyStart; i < masked.length; i++) {
      const ch = masked[i];
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          bodyEnd = i;
          break;
        }
      }
    }
    const implementsInterfaces = m[4]
      ? m[4]
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    ranges.push({
      exported: Boolean(m[1]),
      className: m[2]!,
      extendsName: m[3],
      implementsInterfaces,
      bodyStart,
      bodyEnd,
    });
  }
  return ranges;
}

export function scanModuleSource(
  source: string,
  filePath = '<memory>.gts',
): ScannedModule {
  const masked = maskCommentsAndStrings(source);
  const imports = extractImports(source);
  const localTypes = extractLocalTypes(masked);
  const classes = findTopLevelClasses(masked);

  const blocks: ScannedSchemaBlock[] = [];
  const openRe = /<schema(\b[^>]*)?>/g;
  let m: RegExpExecArray | null;
  while ((m = openRe.exec(masked)) !== null) {
    const openTagStart = m.index;
    const openTagEnd = openTagStart + m[0].length;
    const openTagAttrs = source
      .slice(openTagStart + '<schema'.length, openTagEnd - 1)
      .trim();
    const closeIdx = masked.indexOf('</schema>', openTagEnd);
    if (closeIdx === -1) {
      const pos = offsetToLineCol(source, openTagStart);
      blocks.push({
        rawContent: source.slice(openTagEnd),
        openTagStart,
        openTagEnd,
        contentStart: openTagEnd,
        contentEnd: source.length,
        closeTagEnd: source.length,
        openTagAttrs,
        ownerKind: 'module-lib',
        exported: false,
        hasTemplate: false,
        span: { start: openTagStart, end: source.length, ...pos },
      });
      break;
    }
    const closeTagEnd = closeIdx + '</schema>'.length;
    const rawContent = source.slice(openTagEnd, closeIdx);
    const enclosing = classes.find(
      (c) => openTagStart > c.bodyStart && closeTagEnd <= c.bodyEnd,
    );
    const pos = offsetToLineCol(source, openTagStart);

    let classBodyOutsideSchema: string | undefined;
    let hasTemplate = false;
    if (enclosing) {
      const before = source.slice(enclosing.bodyStart + 1, openTagStart);
      const after = source.slice(closeTagEnd, enclosing.bodyEnd);
      classBodyOutsideSchema = before + ' '.repeat(closeTagEnd - openTagStart) + after;
      hasTemplate = /<template\b/.test(
        masked.slice(enclosing.bodyStart, enclosing.bodyEnd),
      );
    }

    blocks.push({
      rawContent,
      openTagStart,
      openTagEnd,
      contentStart: openTagEnd,
      contentEnd: closeIdx,
      closeTagEnd,
      openTagAttrs,
      ownerKind: enclosing ? classifyOwner(enclosing.extendsName) : 'module-lib',
      className: enclosing?.className,
      extendsName: enclosing?.extendsName,
      implementsInterfaces: enclosing?.implementsInterfaces,
      exported: enclosing?.exported ?? false,
      classBodyOutsideSchema,
      classBodyStart: enclosing?.bodyStart,
      hasTemplate,
      span: { start: openTagStart, end: closeTagEnd, ...pos },
    });
    openRe.lastIndex = closeTagEnd;
  }

  // Detect legacy @field outside <schema> blocks
  let outsideMasked = masked;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i]!;
    outsideMasked =
      outsideMasked.slice(0, b.openTagStart) +
      ' '.repeat(b.closeTagEnd - b.openTagStart) +
      outsideMasked.slice(b.closeTagEnd);
  }

  return {
    filePath,
    source,
    imports,
    localTypes,
    blocks,
    hasAnyTemplate: /<template\b/.test(masked),
    hasLegacyFields: /@field\b/.test(outsideMasked),
  };
}
