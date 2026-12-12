/* global console, process */
// Materializes local copies of `.gts` files for the 4 OrbStack demo realms
// (keeping all data directories / `.json` / images symlinked read-only) and
// codemods `@field` declarations into `<schema>...</schema>` blocks, then
// verifies every codemodded `.gts` file compiles cleanly through `transpileJS`.

import fs from 'node:fs';
import path from 'node:path';
import { transpileJS } from '../packages/runtime-common/transpile.ts';

const SOURCE_ROOT =
  process.env.STUDIO_ORB_SOURCE_ROOT ||
  path.resolve(
    import.meta.dirname,
    '../packages/realm-server/realms/studio-orb-cached',
  );
const TARGET_ROOT =
  process.env.SCHEMA_ORB_DEMO_ROOT ||
  path.resolve(
    import.meta.dirname,
    '../packages/realm-server/realms/schema-orb-demo',
  );

const REALMS = [
  { src: 'developer/chorus', dst: 'developer/chorus' },
  { src: 'user/objectiv', dst: 'user/objectiv' },
  { src: 'developer/updraft', dst: 'developer/updraft' },
  { src: 'developer/ontube', dst: 'developer/ontube' },
];

function materializeRealm(srcDir, dstDir) {
  const st = fs.lstatSync(dstDir, { throwIfNoEntry: false });
  if (st?.isSymbolicLink()) {
    fs.unlinkSync(dstDir);
  }
  fs.mkdirSync(dstDir, { recursive: true });

  const gtsFiles = [];
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isFile() && entry.name.endsWith('.gts')) {
      // Copy `.gts` as a real editable file
      if (fs.lstatSync(dstPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
        fs.unlinkSync(dstPath);
      }
      fs.copyFileSync(srcPath, dstPath);
      gtsFiles.push(dstPath);
    } else {
      // Symlink everything else (card JSON dirs, images, .ts, .realm, etc.)
      if (!fs.lstatSync(dstPath, { throwIfNoEntry: false })) {
        fs.symlinkSync(srcPath, dstPath);
      }
    }
  }
  return gtsFiles;
}

function findBalancedEnd(src, startIdx, openCh, closeCh) {
  let depth = 0;
  let inStr = null;
  for (let i = startIdx; i < src.length; i++) {
    const ch = src[i];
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
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelArgs(argStr) {
  const args = [];
  let cur = '';
  let dp = 0,
    db = 0,
    dk = 0;
  let inStr = null;
  for (let i = 0; i < argStr.length; i++) {
    const ch = argStr[i];
    if (inStr) {
      cur += ch;
      if (ch === '\\' && i + 1 < argStr.length) {
        cur += argStr[++i];
      } else if (ch === inStr) {
        inStr = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inStr = ch;
      cur += ch;
      continue;
    }
    if (ch === '(') dp++;
    else if (ch === ')') dp--;
    else if (ch === '{') db++;
    else if (ch === '}') db--;
    else if (ch === '[') dk++;
    else if (ch === ']') dk--;
    else if (ch === ',' && dp === 0 && db === 0 && dk === 0) {
      args.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) args.push(cur.trim());
  return args;
}

function parseObjectLiteralProps(objInner) {
  const props = [];
  let i = 0;
  const s = objInner.trim();
  while (i < s.length) {
    while (i < s.length && /[\s,]/.test(s[i])) i++;
    if (i >= s.length) break;
    // Skip comments
    if (s[i] === '/' && s[i + 1] === '/') {
      while (i < s.length && s[i] !== '\n') i++;
      continue;
    }
    if (s[i] === '/' && s[i + 1] === '*') {
      i += 2;
      while (i + 1 < s.length && !(s[i] === '*' && s[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    const keyMatch = s.slice(i).match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s*:/);
    if (!keyMatch) break;
    const key = keyMatch[1];
    i += keyMatch[0].length;
    while (i < s.length && /\s/.test(s[i])) i++;

    let valStart = i;
    let dp = 0,
      db = 0,
      dk = 0;
    let inStr = null;
    for (; i < s.length; i++) {
      const ch = s[i];
      if (inStr) {
        if (ch === '\\' && i + 1 < s.length) {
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
      else if (ch === '}') db--;
      else if (ch === '[') dk++;
      else if (ch === ']') dk--;
      else if (ch === ',' && dp === 0 && db === 0 && dk === 0) {
        break;
      }
    }
    props.push({ key, value: s.slice(valStart, i).trim() });
  }
  return props;
}

/**
 * Translates simple idiomatic JS `computeVia` closures into clean Readable BXL.
 * Returns `{ kind: 'bxl', expr }` or `{ kind: 'raw', expr }`.
 */
function translateComputeVia(val) {
  // 1. `function (...) { return this.a || 'Fallback'; }` or `?? 'Fallback'`
  let m = val.match(
    /^(?:function\s*\([^)]*\)\s*\{\s*return\s+|(?:\([^)]*\)|[A-Za-z_$]\w*)\s*=>\s*)this\.([A-Za-z_$]\w*)\s*(?:\|\||\?\?)\s*(['"])([^'"]*)\2\s*;?\s*\}?$/,
  );
  if (m) {
    return { kind: 'bxl', expr: `${m[1]} // ${JSON.stringify(m[3])}` };
  }

  // 2. `function (...) { return this.clips?.[0]?.vid ?? null; }`
  m = val.match(
    /^function\s*\([^)]*\)\s*\{\s*return\s+this\.([A-Za-z_$]\w*)\?\.\[(\d+)\]\?\.([A-Za-z_$]\w*)\s*\?\?\s*null\s*;?\s*\}$/,
  );
  if (m) {
    return { kind: 'bxl', expr: `${m[1]}[${m[2]}].${m[3]} // null` };
  }

  // 3. `function () { return 'Constant'; }`
  m = val.match(
    /^function\s*\([^)]*\)\s*\{\s*return\s+(['"])([^'"]*)\1\s*;?\s*\}$/,
  );
  if (m) {
    return { kind: 'bxl', expr: JSON.stringify(m[2]) };
  }

  // 4. `function () { return this.foo; }`
  m = val.match(
    /^function\s*\([^)]*\)\s*\{\s*return\s+this\.([A-Za-z_$]\w*)\s*;?\s*\}$/,
  );
  if (m) {
    return { kind: 'bxl', expr: m[1] };
  }

  return { kind: 'raw', expr: val };
}

function convertFieldDecl(name, kind, argsStr) {
  const args = splitTopLevelArgs(argsStr);
  if (args.length === 0) return null;

  let typeArg = args[0].trim();
  const thunkMatch = typeArg.match(
    /^\(\s*\)\s*=>\s*([A-Za-z_$][A-Za-z0-9_$.]*)$/,
  );
  if (thunkMatch) {
    typeArg = thunkMatch[1];
  }
  // Only codemod simple identifier / member types
  if (!/^[A-Za-z_$][A-Za-z0-9_$.]*$/.test(typeArg)) return null;

  const modifiers = [];
  let computePart = '';

  if (args.length >= 2) {
    const optStr = args[1].trim();
    if (!optStr.startsWith('{') || !optStr.endsWith('}')) return null;
    const props = parseObjectLiteralProps(optStr.slice(1, -1));
    for (const p of props) {
      if (p.key === 'searchable') {
        if (p.value === 'true') modifiers.push('searchable');
        else modifiers.push(`searchable(${p.value})`);
      } else if (p.key === 'search') {
        modifiers.push(`search(${p.value})`);
      } else if (p.key === 'description') {
        modifiers.push(`description(${p.value})`);
      } else if (p.key === 'isUsed') {
        if (p.value === 'true') modifiers.push('isUsed');
      } else if (p.key === 'computeVia') {
        const translated = translateComputeVia(p.value);
        if (translated.kind === 'bxl') {
          computePart = ` computeVia ${translated.expr}`;
        } else {
          computePart = ` computeViaRaw ${translated.expr}`;
        }
      } else {
        // Unsupported option key — bail out on this field
        return null;
      }
    }
  }

  const modStr = modifiers.length > 0 ? ' ' + modifiers.join(' ') : '';
  return `    ${name}: ${kind}<${typeArg}>${modStr}${computePart};`;
}

function codemodSource(source) {
  // Find all `@field name = (contains|containsMany|linksTo|linksToMany)(...);`
  // statements and group adjacent ones into `<schema>...</schema>` blocks.
  const fieldRe =
    /^([ \t]*)@field\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(containsMany|contains|linksToMany|linksTo)\s*\(/gm;

  const matches = [];
  let m;
  while ((m = fieldRe.exec(source)) !== null) {
    const start = m.index;
    const indent = m[1];
    const name = m[2];
    const kind = m[3];
    const openParenIdx = start + m[0].length - 1;
    const closeParenIdx = findBalancedEnd(source, openParenIdx, '(', ')');
    if (closeParenIdx === -1) continue;
    let end = closeParenIdx + 1;
    while (end < source.length && /[ \t]/.test(source[end])) end++;
    if (source[end] === ';') end++;
    const argsStr = source.slice(openParenIdx + 1, closeParenIdx);
    const converted = convertFieldDecl(name, kind, argsStr);
    if (!converted) continue;
    matches.push({ start, end, indent, converted });
    fieldRe.lastIndex = end;
  }

  if (matches.length === 0) {
    return { code: source, count: 0 };
  }

  // Group contiguous matches separated only by whitespace / single-line comments
  const groups = [];
  for (const item of matches) {
    const prev = groups[groups.length - 1];
    if (prev) {
      const between = source.slice(prev.end, item.start);
      const onlyTrivia =
        /^(\s|\/\/[^\n]*\n)*$/.test(between) && item.indent === prev.indent;
      if (onlyTrivia) {
        // Keep inline comments inside the <schema> block
        const comments = between
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l.startsWith('//'))
          .map((l) => `    ${l}`);
        prev.lines.push(...comments, item.converted);
        prev.end = item.end;
        prev.count++;
        continue;
      }
    }
    groups.push({
      start: item.start,
      end: item.end,
      indent: item.indent,
      lines: [item.converted],
      count: 1,
    });
  }

  let out = '';
  let cursor = 0;
  for (const g of groups) {
    out += source.slice(cursor, g.start);
    out += `${g.indent}<schema>\n${g.lines.join('\n')}\n${g.indent}</schema>`;
    cursor = g.end;
  }
  out += source.slice(cursor);

  // Clean up unused `field`, `contains`, `containsMany`, `linksTo`, `linksToMany`
  // from `@cardstack/base/card-api` import if no `@field` remains.
  if (!/@field\b/.test(out)) {
    out = out.replace(
      /import\s*\{([^}]+)\}\s*from\s*['"]@cardstack\/base\/card-api['"]\s*;/,
      (full, specs) => {
        const drop = new Set([
          'field',
          'contains',
          'containsMany',
          'linksTo',
          'linksToMany',
        ]);
        const kept = specs
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s && !drop.has(s));
        if (kept.length === 0) return '';
        return `import { ${kept.join(', ')} } from '@cardstack/base/card-api';`;
      },
    );
  }

  return { code: out, count: matches.length };
}

async function main() {
  let totalFiles = 0;
  let totalMigratedFiles = 0;
  let totalFields = 0;
  let transpileFailures = 0;

  for (const r of REALMS) {
    const srcDir = path.join(SOURCE_ROOT, r.src);
    const dstDir = path.join(TARGET_ROOT, r.dst);
    const gtsFiles = materializeRealm(srcDir, dstDir);
    let realmFields = 0;
    let realmFiles = 0;
    for (const file of gtsFiles) {
      totalFiles++;
      const orig = fs.readFileSync(file, 'utf8');
      const { code, count } = codemodSource(orig);
      if (count > 0) {
        // Verify transpileJS succeeds before writing!
        try {
          await transpileJS(code, path.basename(file));
        } catch (err) {
          transpileFailures++;
          console.error(`TRANSPILE FAILED for ${file}:`, err.message);
          continue;
        }
        fs.writeFileSync(file, code, 'utf8');
        realmFields += count;
        realmFiles++;
        totalFields += count;
        totalMigratedFiles++;
      }
    }
    console.log(
      `[${r.dst}] materialized ${gtsFiles.length} .gts files → migrated ${realmFiles} files (${realmFields} @field → <schema>)`,
    );
  }

  console.log(
    `\nTOTAL: ${totalMigratedFiles}/${totalFiles} .gts files migrated (${totalFields} fields → <schema>), transpileFailures=${transpileFailures}`,
  );
  if (transpileFailures > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
