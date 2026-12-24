'use strict';

const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { Linter } = require('eslint');
const parser = require('ember-eslint-parser');
const { marked } = require('marked');
const plugin = require('../../../lib');
const {
  parseModuleIRSync,
} = require('../../../../runtime-common/module-ir/parse.ts');
const { analyzeBxlFormula } = require('../../../../bxl/src/index.ts');

// Documentation that shows how to write a definition shows only forms the rule
// accepts (ADR 066 §1.12). This lints every code block with a `@field` or a
// `computeVia` in it, or with a statement that is a formula, in every Markdown
// file but the authoring reference, which shows rejected forms on purpose and
// has a test of its own. Inline code isn't checked.
const REFERENCE = 'docs/card-definition-syntax.md';
const ROOT = path.resolve(__dirname, '../../../../..');

// Where the names a definition is built from come from, for an example that
// leaves out their imports.
const PLATFORM_IMPORTS = {
  CardDef: `import { CardDef } from '@cardstack/base/card-api';`,
  Component: `import { Component } from '@cardstack/base/card-api';`,
  FieldDef: `import { FieldDef } from '@cardstack/base/card-api';`,
  contains: `import { contains } from '@cardstack/base/card-api';`,
  containsMany: `import { containsMany } from '@cardstack/base/card-api';`,
  field: `import { field } from '@cardstack/base/card-api';`,
  linksTo: `import { linksTo } from '@cardstack/base/card-api';`,
  linksToMany: `import { linksToMany } from '@cardstack/base/card-api';`,
  enumField: `import enumField from '@cardstack/base/enum';`,
  markDefinition: `import { markDefinition } from '@cardstack/base/mark-definition';`,
  operation: `import { operation } from '@cardstack/base/operations';`,
  bxl: `import { bxl } from '@cardstack/bxl';`,
  expr: `import { expr } from '@cardstack/bxl';`,
  expression: `import { expression } from '@cardstack/bxl';`,
  fx: `import { fx } from '@cardstack/bxl';`,
  jq: `import { jq } from '@cardstack/bxl';`,
};

const FIELD = /@field\s+\w+\s*=/;
const COMPUTE_VIA = /\bcomputeVia\s*[:(]/;
const FORMULA = /^(?:bxl|expr|expression)\b[(.`]/m;

function definitionExamples(markdown) {
  let examples = [];
  marked.walkTokens(marked.lexer(markdown), (token) => {
    let shown =
      token.type === 'code' &&
      [FIELD, COMPUTE_VIA, FORMULA].find((form) => form.test(token.text));
    if (shown) {
      examples.push({ source: token.text, shown });
    }
  });
  let lines = markdown.split('\n');
  let from = 0;
  return examples.map(({ source, shown }) => {
    // A token has no position, so an example is found by the first line in it
    // that shows a definition.
    let first = source.split('\n').find((line) => shown.test(line));
    let index = lines.findIndex(
      (line, i) => i >= from && line.includes(first.trim()),
    );
    from = index + 1;
    return { line: index + 1, source };
  });
}

function lint(source, rules) {
  return new Linter()
    .verify(
      source,
      [
        {
          files: ['**/*.gts'],
          languageOptions: { parser, ecmaVersion: 2022, sourceType: 'module' },
          plugins: { '@cardstack/boxel': plugin },
          rules,
        },
      ],
      'example.gts',
    )
    .map(({ message }) => message);
}

// An example's fields, with one added for whatever it shows without a field: a
// `contains(…)` call, a `computeVia` option or formulas.
function withFields(example) {
  if (FIELD.test(example)) {
    return example;
  }
  if (/^\s*(contains|linksTo)(Many)?\(/.test(example)) {
    return `@field example = ${example}`;
  }
  if (COMPUTE_VIA.test(example)) {
    return `@field example = contains(CardDef, {\n${example}\n});`;
  }
  let count = 0;
  return example.replace(
    /^((?:bxl|expr|expression)\b[(.`][^]*?);$/gm,
    (_, formula) =>
      `@field example${++count} = contains(CardDef, { computeVia: ${formula} });`,
  );
}

// An example as a whole module: fields shown without their class get one, and
// each name the example uses but doesn't declare or import gets an import.
function asModule(example) {
  example = withFields(example);
  if (parseModuleIRSync('example.gts', example).parseError) {
    let start = example.search(FIELD);
    let inClass = `${example.slice(0, start)}
export class Example extends CardDef {
${example.slice(start)}
}`;
    if (!parseModuleIRSync('example.gts', inClass).parseError) {
      example = inClass;
    }
  }
  let missing = new Set(
    lint(example, { 'no-undef': 'error' }).flatMap(
      (message) => message.match(/^'(\w+)' is not defined/)?.[1] ?? [],
    ),
  );
  let imports = [...missing].flatMap(
    (name) =>
      PLATFORM_IMPORTS[name] ??
      (/^[A-Z]/.test(name) ? `import { ${name} } from './not-shown';` : []),
  );
  return [...imports, example].join('\n');
}

// Why BXL refuses a formula. A helper from a module that isn't shown can't be
// checked, nor can the calls to it.
function formulaProblems({ mode, source, with: refs }, { helpers }) {
  let shown = Object.entries(refs).flatMap(([key, ref]) => {
    let helper = helpers.find(
      ({ defName }) => ref.kind === 'local' && ref.name === defName,
    );
    return helper ? [[key, { mode: helper.mode, source: helper.source }]] : [];
  });
  let allShown = shown.length === Object.keys(refs).length;
  return analyzeBxlFormula({ mode, source, with: Object.fromEntries(shown) })
    .violations.filter(({ code }) => allShown || code !== 'unknown-helper')
    .map(({ code, message }) => `${message} (${code})`);
}

function problemsIn(example) {
  let source = asModule(example);
  let ir = parseModuleIRSync('example.gts', source);
  // The rule has nothing to say about a module its own parser can't read.
  if (ir.parseError) {
    return [`doesn't parse: ${ir.parseError.message}`];
  }
  let fields = ir.classes.flatMap((cls) => cls.fields);
  let shown = source.match(new RegExp(FIELD, 'g'))?.length ?? 0;
  return [
    ...lint(source, { '@cardstack/boxel/definition-syntax': 'error' }),
    // Nor about a field the parser doesn't recognize as one.
    ...(fields.length < shown
      ? [`the parser reads ${fields.length} of its ${shown} fields`]
      : []),
    ...fields.flatMap(({ options: { computeVia } }) =>
      computeVia?.mode ? formulaProblems(computeVia, ir) : [],
    ),
  ];
}

function problemsInMarkdown(file, markdown) {
  return definitionExamples(markdown).flatMap(({ line, source }) =>
    problemsIn(source).map((problem) => `${file}:${line}: ${problem}`),
  );
}

const documents = execFileSync('git', ['ls-files', '-z', '*.md'], {
  cwd: ROOT,
  encoding: 'utf8',
})
  .split('\0')
  .filter((file) => file && file !== REFERENCE)
  .map((file) => ({
    file,
    markdown: readFileSync(path.join(ROOT, file), 'utf8'),
  }))
  .filter(({ markdown }) => definitionExamples(markdown).length > 0);

describe('definition examples in Markdown', () => {
  it('finds the examples', () => {
    expect(documents.map(({ file }) => file)).toEqual(
      expect.arrayContaining([
        'docs/card-def-field-def-relationships.md',
        'docs/computed-fields.md',
        'packages/bxl/README.md',
      ]),
    );
  });

  it.each(documents)('$file shows only allowed forms', ({ file, markdown }) => {
    expect(problemsInMarkdown(file, markdown)).toEqual([]);
  });

  const FUNCTION = `@field total = contains(NumberField, {
  computeVia: function () { return 1; },
});`;

  it.each([
    ['in a list item', `- \`\`\`ts\n  ${FUNCTION.replaceAll('\n', '\n  ')}`],
    ['in a quote', `> ~~~~ts\n> ${FUNCTION.replaceAll('\n', '\n> ')}\n> ~~~~`],
    [
      'in a file with CRLF line endings',
      `\`\`\`ts\n${FUNCTION}\n\`\`\` \n`.replaceAll('\n', '\r\n'),
    ],
    [
      'beside other uses of the word "field"',
      `\`\`\`ts
import { MoneyField } from './money-field';
// A class field.
export class Order extends CardDef {
  @field price = contains(MoneyField);
  ${FUNCTION}
  get first() { const field = 'price'; return this[field]; }
}
\`\`\``,
    ],
    ['without its field', "```ts\ncomputeVia: expression('Total * 2'),\n```"],
    [
      'on one line with its class',
      '```ts\nclass A extends CardDef { @field t = contains(NumberField, { computeVia: () => 1 }); }\n```',
    ],
    [
      'in a field type call shown alone',
      "```ts\ncontains(NumberField, { computeVia: expression('Total * 2') })\n```",
    ],
    [
      'in one of several formulas shown alone',
      "```ts\nbxl`Total * 2`;\nexpression('Total * 2');\nbxl(\n  jq`.total * 2`,\n);\n```",
    ],
    [
      'in a formula that does not compile',
      '```ts\n@field total = contains(NumberField, {\n  computeVia: bxl`ROUND(A`,\n});\n```',
    ],
  ])('reports a rejected form %s', (_, markdown) => {
    expect(problemsInMarkdown('example.md', markdown)).toHaveLength(1);
  });

  it('accepts an example that leaves out its class and imports', () => {
    expect(
      problemsInMarkdown(
        'example.md',
        `\`\`\`ts
import { Money } from './money'
export const double = fx\`def double(x): x * 2;\`;
function label() { return 'Total'; }

@field price = contains(Money);
@field total = contains(NumberField, {
  computeVia: bxl.with({ double })\`double(Price)\`,
});
\`\`\``,
      ),
    ).toEqual([]);
  });
});
