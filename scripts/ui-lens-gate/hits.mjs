// Finds the step-0 pattern hits of the UI review procedure that a search can
// find, so a lens run gets a numbered list and answers every entry. Patterns
// that need judgment (a class no element carries, an alias layer) stay with
// the run.

const ANYWHERE = {
  hex: /(?<![{&\w])#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})\b/gi,
  'rgb()': /\brgba?\(/g,
  'viewport unit': /\d(?:vw|vh)\b/g,
  'template-lint-disable': /template-lint-disable/g,
};

const IN_MARKUP = {
  '<button': /<button\b/g,
  '<input': /<input\b/g,
  '<select': /<select\b/g,
  'inline style': /\sstyle=/g,
  '@variant': /@variant=/g,
  'icon without a size':
    /<[A-Z]\w*Icon\b(?!(?:[^>]*\s)?width=(?:[^>]*\s)?height=|(?:[^>]*\s)?height=(?:[^>]*\s)?width=)/g,
  'title field': /@field title = contains\(/g,
  'guarded card title': /\{\{#if @model\.(?:cardInfo\.name|cardTitle)\}\}/g,
  '<style> without scoped': /<style\b(?![^>]*\sscoped\b)/g,
};

const IN_STYLES = {
  ':deep()': /:deep\(/g,
  ':global()': /:global\(/g,
  'font shorthand': /(?<![\w-])font\s*:/g,
  'literal fallback': /var\(\s*--[\w-]+\s*,\s*#/g,
  'private name over a theme token': /var\(\s*--[a-z]+-[a-z-]+\s*,\s*var\(--/g,
  'bare private alias': /(?<![\w-])--_[\w-]+\s*:\s*var\(--/g,
  'breaking words':
    /overflow-wrap\s*:\s*anywhere|word-break\s*:\s*break-(?:all|word)/g,
  '@media': /@media(?!\s*\(\s*prefers-reduced-motion)/g,
};

// Small strokes stay in px. A radius doesn't, so `border-radius` isn't one.
const PX_PROPERTY =
  /^(?:border(?!.*radius)|outline|text-decoration|text-underline|(?:box|text)-shadow$|--(?!.*radius)[\w-]*(?:shadow|border|outline))/;
const PX = /(?<![\w.-])-?(\d*\.?\d+)px\b/g;

// The text with every match blanked out at the same offsets.
function blank(text, pattern) {
  return text.replace(pattern, (match) => match.replace(/[^\n]/g, ' '));
}

function* matches(text, patterns) {
  for (let [pattern, regex] of Object.entries(patterns)) {
    for (let match of text.matchAll(regex)) {
      yield { pattern, index: match.index };
    }
  }
}

function* pxValues(styles) {
  // Container-query breakpoints may stay in px, and @media is its own hit.
  let text = blank(styles, /@(?:container|media)[^{]*/g);
  for (let declaration of text.matchAll(/([\w-]+)\s*:([^;{}]*)(?=[;}])/g)) {
    let [whole, property, raw] = declaration;
    if (PX_PROPERTY.test(property)) {
      continue;
    }
    let value = blank(raw, /drop-shadow\((?:[^()]|\([^()]*\))*\)/g);
    let start = declaration.index + whole.length - raw.length;
    for (let px of value.matchAll(PX)) {
      let subPixel = Number(px[1]) < 1;
      if (subPixel && /^(?:transform|translate)$/.test(property)) {
        continue;
      }
      yield { pattern: 'px', index: start + px.index };
    }
  }
}

function splitStyles(path, source) {
  if (path.endsWith('.css')) {
    return { styles: source, markup: '' };
  }
  let block = /(<style\b[^>]*>)([\s\S]*?)(?=<\/style>)/g;
  let styles = source.replace(/[^\n]/g, ' ');
  for (let match of source.matchAll(block)) {
    let start = match.index + match[1].length;
    styles =
      styles.slice(0, start) + match[2] + styles.slice(start + match[2].length);
  }
  let markup = source.replace(
    block,
    (_, open, body) => open + body.replace(/[^\n]/g, ' '),
  );
  return { styles, markup };
}

// One hit per pattern and line, in file order.
export function findHits(path, source) {
  let { styles, markup } = splitStyles(path, source);
  styles = blank(styles, /\/\*[\s\S]*?\*\//g);
  let lineStarts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '\n') {
      lineStarts.push(i + 1);
    }
  }
  let lines = source.split('\n');
  let hits = new Map();
  for (let { pattern, index } of [
    ...matches(markup, { ...ANYWHERE, ...IN_MARKUP }),
    ...matches(styles, { ...ANYWHERE, ...IN_STYLES }),
    ...pxValues(styles),
  ]) {
    let line = lineStarts.findLastIndex((start) => start <= index) + 1;
    hits.set(`${line} ${pattern}`, {
      path,
      line,
      pattern,
      text: lines[line - 1].trim().slice(0, 160),
    });
  }
  return [...hits.values()].sort((a, b) => a.line - b.line);
}

// The hits of several files as one list, numbered from 1.
export function numberHits(files) {
  return files
    .flatMap(({ path, source }) => findHits(path, source))
    .map((hit, i) => ({ number: i + 1, ...hit }));
}
