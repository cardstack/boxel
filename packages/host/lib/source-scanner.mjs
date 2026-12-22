// Reads the modules host compiles into its bundle: base and Pret UI. A
// pattern alone cannot tell code from prose, and a specifier written in a
// comment is not an import. The bundled-module lints
// (scripts/check-bundled-base.mjs, scripts/check-bundled-pretui.mjs) read the
// source with `runtimeImports` and `loaderOnlyUses`, which also skip strings,
// so a code example a component displays is not an import either. The
// `bundled-scoped-css` Vite plugin reads compiled code with `withoutComments`,
// which keeps strings, since that is where its specifiers are, and so does
// the Pret UI lint when it reads the bundle table's glob patterns.
//
// A comment is not a regular language — `/*` appears inside line comments, and
// `//` inside strings — so this walks rather than matches, holding which of
// code, comment, string, regular expression or `<template>` each character is
// in. The `${…}` of a template literal is code.

const IDENTIFIER_CHAR = /[\p{ID_Continue}$]/u;

const KEYWORDS_BEFORE_EXPRESSION = new Set([
  'return',
  'typeof',
  'instanceof',
  'case',
  'do',
  'else',
  'in',
  'of',
  'new',
  'void',
  'delete',
  'throw',
  'yield',
  'await',
  'default',
]);

// `{ text, inCode, unclosed }`: `text` is the source with its comments blanked to spaces,
// keeping newlines, so every offset still lines up with the real source.
// `inCode[i]` is 1 when character `i` is executable code.
function scanSource(code) {
  let n = code.length;
  let text = code.split('');
  let inCode = new Uint8Array(n);
  let unclosed = false;

  let blank = (from, to) => {
    for (let k = from; k < to; k++) {
      if (text[k] !== '\n') {
        text[k] = ' ';
      }
    }
  };

  // A `/` starts a regular expression where an expression may begin, and is
  // division after a value.
  let regexAllowed = (i) => {
    let k = i - 1;
    while (k >= 0 && /\s/.test(text[k])) {
      k--;
    }
    if (k < 0) {
      return true;
    }
    let c = text[k];
    if ((c === '+' || c === '-') && text[k - 1] === c) {
      // A postfix `++` or `--` ends a value.
      return false;
    }
    if (c === '!' && /[\p{ID_Continue}$)\]]/u.test(text[k - 1] ?? '')) {
      // TypeScript's non-null `!` ends a value; a negating `!` never follows one.
      return false;
    }
    if (IDENTIFIER_CHAR.test(c)) {
      let start = k;
      while (start > 0 && IDENTIFIER_CHAR.test(text[start - 1])) {
        start--;
      }
      // After a `.`, a keyword is a property name, so a value.
      return (
        text[start - 1] !== '.' &&
        KEYWORDS_BEFORE_EXPRESSION.has(text.slice(start, k + 1).join(''))
      );
    }
    return !/[)\]}'"`]/.test(c);
  };

  // Each returns the offset just past what it read.
  let quoted = (i) => {
    let quote = code[i];
    for (i++; i < n; i++) {
      if (code[i] === '\\') {
        i++;
      } else if (code[i] === quote || code[i] === '\n') {
        return i + 1;
      }
    }
    return n;
  };

  let regex = (i) => {
    let inClass = false;
    for (i++; i < n; i++) {
      let c = code[i];
      if (c === '\\') {
        i++;
      } else if (c === '\n') {
        return i;
      } else if (inClass) {
        inClass = c !== ']';
      } else if (c === '[') {
        inClass = true;
      } else if (c === '/') {
        i++;
        while (i < n && /[a-z]/i.test(code[i])) {
          i++;
        }
        return i;
      }
    }
    return n;
  };

  let templateLiteral = (i) => {
    for (i++; i < n; i++) {
      if (code[i] === '\\') {
        i++;
      } else if (code[i] === '`') {
        return i + 1;
      } else if (code[i] === '$' && code[i + 1] === '{') {
        inCode[i] = inCode[i + 1] = 1;
        i = codeUntil(i + 2, true) - 1;
      }
    }
    unclosed = true;
    return n;
  };

  // Code from `i`. Inside a `${…}`, stops past the `}` that closes it.
  let codeUntil = (i, inSubstitution) => {
    let depth = 0;
    while (i < n) {
      let c = code[i];
      let next = code[i + 1];
      if (c === '/' && next === '/') {
        let end = code.indexOf('\n', i);
        end = end === -1 ? n : end;
        blank(i, end);
        i = end;
      } else if (c === '/' && next === '*') {
        let close = code.indexOf('*/', i + 2);
        let end = close === -1 ? n : close + 2;
        blank(i, end);
        i = end;
      } else if (c === '/' && regexAllowed(i)) {
        i = regex(i);
      } else if (c === '"' || c === "'") {
        i = quoted(i);
      } else if (c === '`') {
        i = templateLiteral(i);
      } else if (
        c === '<' &&
        code.startsWith('<template', i) &&
        /[\s>]/.test(code[i + 9] ?? '')
      ) {
        let close = code.indexOf('</template>', i);
        i = close === -1 ? n : close + '</template>'.length;
      } else {
        inCode[i] = 1;
        i++;
        if (inSubstitution) {
          if (c === '{') {
            depth++;
          } else if (c === '}' && depth-- === 0) {
            return i;
          }
        }
      }
    }
    return n;
  };

  codeUntil(0, false);
  return { text: text.join(''), inCode, unclosed };
}

// A template literal that runs to the end of the file almost always means a
// regular expression holding a backtick was read as division: after `)` or
// `}` the preceding character can't tell them apart. Everything after it would
// be skipped, so the lints fail loudly instead of passing.
function scanCode(code, file) {
  let scanned = scanSource(code);
  if (scanned.unclosed) {
    throw new Error(
      `${file ?? 'source'}: a template literal runs to the end of the file, so ` +
        `the code after it can't be checked. A regular expression holding a ` +
        `backtick right after \`)\` or \`}\` reads as one; write the ` +
        `backtick in it as \\x60.`,
    );
  }
  return scanned;
}

// The source with its comments blanked and everything else, strings included,
// kept.
export function withoutComments(code) {
  return scanSource(code).text;
}

// Static imports and re-exports that survive to runtime, and dynamic imports
// of a literal specifier, each as its specifier. Only an `import` or `export`
// in code counts.
const RUNTIME_IMPORT =
  /(?:^|\n)\s*(?:import|export)\s+(?!type\s)(?:[^;'"]*?\sfrom\s*)?['"]([^'"]+)['"]/g;
const DYNAMIC_IMPORT = /(?:^|[^.\w$])import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

export function runtimeImports(code, file) {
  let { text, inCode } = scanCode(code, file);
  let found = [];
  for (let pattern of [RUNTIME_IMPORT, DYNAMIC_IMPORT]) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(text))) {
      let keyword = match.index + match[0].search(/import|export/);
      let beforeSpecifier =
        match.index + match[0].search(/\S\s*['"][^'"]+['"]\s*\)?$/);
      if (inCode[keyword] && inCode[beforeSpecifier]) {
        found.push(match[1]);
      } else {
        // A match that starts or ends in a string can run on into a real
        // import, so look again from just past where it started.
        pattern.lastIndex = match.index + 1;
      }
    }
  }
  return found;
}

// Constructs the loader's transform rewrites only in modules it serves. A
// preceding `.` or identifier character means a method or another name
// (`loader.fetch(`, `prefetch(`), which the transform leaves alone too. The
// patterns run over the whole source, so a call split across lines matches.
const LOADER_ONLY = {
  'bare fetch': /(^|[^.\w$])fetch\s*\(/g,
  'dynamic import': /(^|[^.\w$])import\s*\(/g,
  'import.meta.url': /import\.meta[^;\n]{0,24}\.url\b/g,
};

// Each use of a `LOADER_ONLY` construct in code, as `{ construct, line,
// source }`, where `source` is the trimmed text of its line.
export function loaderOnlyUses(code, file) {
  let { text, inCode } = scanCode(code, file);
  let lines = text.split('\n');
  let uses = [];
  for (let [construct, pattern] of Object.entries(LOADER_ONLY)) {
    for (let match of text.matchAll(pattern)) {
      let offset = match.index + (match[1]?.length ?? 0);
      if (!inCode[offset]) {
        continue;
      }
      let line = text.slice(0, offset).split('\n').length;
      uses.push({ construct, line, source: lines[line - 1].trim() });
    }
  }
  return uses;
}
