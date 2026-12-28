import { createRequire } from 'node:module';
import { join } from 'node:path';
import ts from 'typescript';

// content-tag isn't a root dependency; resolve the copy runtime-common uses to
// transpile realm modules, so card sources are split the way the realm server
// splits them.
const require = createRequire(
  join(
    import.meta.dirname,
    '..',
    '..',
    'packages',
    'runtime-common',
    'package.json',
  ),
);
const { Preprocessor } = require('content-tag') as {
  Preprocessor: new () => {
    parse(src: string): unknown[];
    process(src: string): { code: string } | string;
  };
};

export interface SplitModule {
  js: string;
  // the source with each <template> block blanked out
  jsOnly: string;
  templates: string[];
}

interface ParsedTemplate {
  contents: string;
  range: { startUtf16Codepoint: number; endUtf16Codepoint: number };
}

// Splits a .gts/.gjs source into its JS (templates replaced by calls) and the
// contents of its <template> blocks. Other sources pass through unchanged.
export function splitModule(source: string, filename: string): SplitModule {
  if (!/\.g[jt]s$/.test(filename)) {
    return { js: source, jsOnly: source, templates: [] };
  }
  let preprocessor = new Preprocessor();
  let parsed = preprocessor.parse(source) as ParsedTemplate[];
  let jsOnly = '';
  let at = 0;
  for (let { range } of parsed) {
    jsOnly += source.slice(at, range.startUtf16Codepoint) + ' ';
    at = range.endUtf16Codepoint;
  }
  jsOnly += source.slice(at);
  let processed = preprocessor.process(source);
  return {
    js: typeof processed === 'string' ? processed : processed.code,
    jsOnly,
    templates: parsed.map((t) => t.contents),
  };
}

export function parseJS(js: string, filename: string): ts.SourceFile {
  return ts.createSourceFile(
    filename.replace(/\.g([jt])s$/, '.$1s'),
    js,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TS,
  );
}

// Strings, so a `/*` inside `'image/*'` opens nothing. They end at the line,
// so a stray quote can't shield a comment lines below, and a `'` right after a
// letter or digit is an apostrophe in prose, not a string.
const STRING =
  /"(?:\\.|[^"\\\n])*"|(?<![\p{L}\p{N}])'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\\n])*`/u
    .source;

const CSS_COMMENT_OR_STRING = new RegExp(
  `(${STRING})|\\/\\*[\\s\\S]*?\\*\\/`,
  'gu',
);
// Template text has only Handlebars and HTML comments; a `/*` in prose is
// text. Each <style> block's CSS is stripped by CSS rules.
const TEMPLATE_COMMENT_OR_STYLE =
  /(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)|\{\{!--[\s\S]*?--\}\}|\{\{![\s\S]*?\}\}|<!--[\s\S]*?-->/g;

function keepStrings(pattern: RegExp, text: string): string {
  return text.replace(
    pattern,
    (_, quoted: string | undefined) => quoted ?? ' ',
  );
}

// A `/` after one of these is division; anywhere else it starts a regex. A
// `}` ends a block or an object, and an object is never divided, so a regex
// can follow it; a `)` is checked by `regexCanStart`.
const ENDS_OPERAND = new Set([
  ts.SyntaxKind.Identifier,
  ts.SyntaxKind.PrivateIdentifier,
  ts.SyntaxKind.NumericLiteral,
  ts.SyntaxKind.BigIntLiteral,
  ts.SyntaxKind.StringLiteral,
  ts.SyntaxKind.NoSubstitutionTemplateLiteral,
  ts.SyntaxKind.TemplateTail,
  ts.SyntaxKind.RegularExpressionLiteral,
  ts.SyntaxKind.CloseParenToken,
  ts.SyntaxKind.CloseBracketToken,
  ts.SyntaxKind.PlusPlusToken,
  ts.SyntaxKind.MinusMinusToken,
  ts.SyntaxKind.ThisKeyword,
  ts.SyntaxKind.SuperKeyword,
  ts.SyntaxKind.NullKeyword,
  ts.SyntaxKind.TrueKeyword,
  ts.SyntaxKind.FalseKeyword,
]);
// Keywords a regex can follow; any other keyword is a name here.
const BEFORE_EXPRESSION = new Set([
  ts.SyntaxKind.ReturnKeyword,
  ts.SyntaxKind.TypeOfKeyword,
  ts.SyntaxKind.CaseKeyword,
  ts.SyntaxKind.DoKeyword,
  ts.SyntaxKind.ElseKeyword,
  ts.SyntaxKind.InKeyword,
  ts.SyntaxKind.InstanceOfKeyword,
  ts.SyntaxKind.NewKeyword,
  ts.SyntaxKind.DeleteKeyword,
  ts.SyntaxKind.VoidKeyword,
  ts.SyntaxKind.ThrowKeyword,
  ts.SyntaxKind.YieldKeyword,
  ts.SyntaxKind.AwaitKeyword,
  ts.SyntaxKind.OfKeyword,
]);

// Keywords whose `(…)` is a statement header, so a regex can follow the `)`.
const BEFORE_HEADER = new Set([
  ts.SyntaxKind.IfKeyword,
  ts.SyntaxKind.WhileKeyword,
  ts.SyntaxKind.ForKeyword,
  ts.SyntaxKind.WithKeyword,
]);

function regexCanStart(
  previous: ts.SyntaxKind | undefined,
  beforePrevious: ts.SyntaxKind | undefined,
  closedHeader: boolean,
): boolean {
  if (previous === undefined) {
    return true;
  }
  if (previous === ts.SyntaxKind.CloseParenToken) {
    return closedHeader;
  }
  // `x! / 2` divides; `!/re/` and `return !/re/` don't
  if (previous === ts.SyntaxKind.ExclamationToken) {
    return beforePrevious === undefined || !ENDS_OPERAND.has(beforePrevious);
  }
  if (
    previous >= ts.SyntaxKind.FirstKeyword &&
    previous <= ts.SyntaxKind.LastKeyword
  ) {
    // `x.return / 2` divides
    return (
      BEFORE_EXPRESSION.has(previous) &&
      beforePrevious !== ts.SyntaxKind.DotToken &&
      beforePrevious !== ts.SyntaxKind.QuestionDotToken
    );
  }
  return !ENDS_OPERAND.has(previous);
}

const EMPTIED_TEMPLATE = new Map<ts.SyntaxKind, string>([
  [ts.SyntaxKind.NoSubstitutionTemplateLiteral, '``'],
  [ts.SyntaxKind.TemplateHead, '`${'],
  [ts.SyntaxKind.TemplateMiddle, '}${'],
  [ts.SyntaxKind.TemplateTail, '}`'],
]);

// Removes JS comments with TypeScript's scanner, which knows where strings,
// template literals and regex literals start and end. `templateLiterals: false`
// also empties template literals, keeping their substitutions.
export function stripJS(
  text: string,
  { templateLiterals = true } = {},
): string {
  let scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    ts.LanguageVariant.Standard,
    text,
  );
  // per open brace: whether it closes a template substitution
  let braces: boolean[] = [];
  // per open paren: whether it opens a statement header
  let parens: boolean[] = [];
  // whether the last `)` closed a statement header
  let closedHeader = false;
  let previous: ts.SyntaxKind | undefined;
  let beforePrevious: ts.SyntaxKind | undefined;
  let out = '';
  let at = 0;
  for (
    let kind = scanner.scan();
    kind !== ts.SyntaxKind.EndOfFileToken;
    kind = scanner.scan()
  ) {
    if (
      (kind === ts.SyntaxKind.SlashToken ||
        kind === ts.SyntaxKind.SlashEqualsToken) &&
      regexCanStart(previous, beforePrevious, closedHeader)
    ) {
      kind = scanner.reScanSlashToken();
    } else if (kind === ts.SyntaxKind.OpenParenToken) {
      parens.push(
        previous !== undefined &&
          BEFORE_HEADER.has(previous) &&
          beforePrevious !== ts.SyntaxKind.DotToken &&
          beforePrevious !== ts.SyntaxKind.QuestionDotToken,
      );
    } else if (kind === ts.SyntaxKind.CloseParenToken) {
      closedHeader = parens.pop() ?? false;
    } else if (kind === ts.SyntaxKind.OpenBraceToken) {
      braces.push(false);
    } else if (kind === ts.SyntaxKind.TemplateHead) {
      braces.push(true);
    } else if (kind === ts.SyntaxKind.CloseBraceToken && braces.pop()) {
      kind = scanner.reScanTemplateToken(false);
      if (kind === ts.SyntaxKind.TemplateMiddle) {
        braces.push(true);
      }
    }
    let end = scanner.getTextPos();
    if (
      kind === ts.SyntaxKind.SingleLineCommentTrivia ||
      kind === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      out += ' ';
    } else {
      out +=
        !templateLiterals && !scanner.isUnterminated()
          ? (EMPTIED_TEMPLATE.get(kind) ?? text.slice(at, end))
          : text.slice(at, end);
      if (
        kind !== ts.SyntaxKind.WhitespaceTrivia &&
        kind !== ts.SyntaxKind.NewLineTrivia
      ) {
        beforePrevious = previous;
        previous = kind;
      }
    }
    at = end;
  }
  return out + text.slice(at);
}

export function stripCSS(text: string): string {
  return keepStrings(CSS_COMMENT_OR_STRING, text);
}

export function stripTemplate(text: string): string {
  return text.replace(
    TEMPLATE_COMMENT_OR_STYLE,
    (_, open?: string, css?: string, close?: string) =>
      open === undefined ? ' ' : open + stripCSS(css!) + close,
  );
}

// A whole module, each part stripped by its own rules.
export function stripModule(text: string, filename: string): string {
  if (filename.endsWith('.css')) {
    return stripCSS(text);
  }
  let { jsOnly, templates } = splitModule(text, filename);
  return [stripJS(jsOnly), ...templates.map(stripTemplate)].join('\n');
}

export interface BoxelVarMatch {
  name: string;
  index: number;
}

// Every `--boxel-*` custom property name in the text, skipping families
// written as `--boxel-foo-*` and names built by interpolation.
export function boxelVarMatches(text: string): BoxelVarMatch[] {
  let result: BoxelVarMatch[] = [];
  for (let match of text.matchAll(/--boxel-[A-Za-z0-9_-]*[A-Za-z0-9_]/g)) {
    let after = text.slice(
      match.index + match[0].length,
      match.index + match[0].length + 2,
    );
    if (/^-(\*|\$|\{)/.test(after)) {
      continue;
    }
    result.push({ name: match[0], index: match.index });
  }
  return result;
}

export function boxelVarNames(text: string, filename: string): Set<string> {
  return new Set(
    boxelVarMatches(stripModule(text, filename)).map((m) => m.name),
  );
}
