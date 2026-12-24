'use strict';

const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { Linter } = require('eslint');
const parser = require('ember-eslint-parser');
const plugin = require('../../../lib');
const {
  parseModuleIRSync,
} = require('../../../../runtime-common/module-ir/parse.ts');

// Documentation that shows how to write a definition shows only forms the rule
// accepts (ADR 066 §1.12). This lints every code block with a `@field` in it,
// in every Markdown file but the authoring reference, which shows rejected
// forms on purpose and has a test of its own.
const REFERENCE = 'docs/card-definition-syntax.md';
const ROOT = path.resolve(__dirname, '../../../../..');

// Where the names a definition is built from come from, for an example that
// leaves out their imports.
const PLATFORM_IMPORTS = {
  '@cardstack/base/card-api': [
    'CardDef',
    'Component',
    'FieldDef',
    'contains',
    'containsMany',
    'field',
    'linksTo',
    'linksToMany',
  ],
  '@cardstack/base/enum': ['default as enumField'],
  '@cardstack/base/mark-definition': ['markDefinition'],
  '@cardstack/base/operations': ['operation'],
  '@cardstack/bxl': ['bxl', 'expr', 'expression', 'fx', 'jq'],
};

function definitionExamples(markdown) {
  return [...markdown.matchAll(/^( *)```.*\n([^]*?)^\1```$/gm)]
    .map(({ index, 2: source }) => ({
      line: markdown.slice(0, index).split('\n').length,
      source,
    }))
    .filter(({ source }) => /@field\s+\w+\s*=/.test(source));
}

// An example as a whole module: fields shown without their class get one, and
// each name the example doesn't declare or import gets an import.
function asModule(example) {
  let ownImports = [];
  let body = example.replace(/^ *import\s[^;]*;/gm, (statement) => {
    ownImports.push(statement);
    return '';
  });
  if (!/^\s*(export\s+)?(default\s+)?class\s/m.test(body)) {
    body = `export class Example extends CardDef {\n${body}\n}`;
  }
  let declared = new Set([
    ...(ownImports.join('\n').match(/\w+/g) ?? []),
    ...[...body.matchAll(/\b(?:class|const)\s+(\w+)/g)].map(([, name]) => name),
  ]);
  let imports = [];
  let addImports = (specifier, names) => {
    let missing = names.filter((name) => {
      let local = name.split(' ').at(-1);
      return !declared.has(local) && declared.add(local);
    });
    imports.push(`import { ${missing.join(', ')} } from '${specifier}';`);
  };
  for (let [specifier, names] of Object.entries(PLATFORM_IMPORTS)) {
    addImports(specifier, names);
  }
  addImports('./not-shown', body.match(/\b[A-Z]\w*/g) ?? []);
  return [...imports, ...ownImports, body].join('\n');
}

function problemsIn(source) {
  let messages = new Linter().verify(
    source,
    [
      {
        files: ['**/*.gts'],
        languageOptions: { parser, ecmaVersion: 2022, sourceType: 'module' },
        plugins: { '@cardstack/boxel': plugin },
        rules: { '@cardstack/boxel/definition-syntax': 'error' },
      },
    ],
    'example.gts',
  );
  // The rule has nothing to say about a module its own parser can't read.
  let { parseError } = parseModuleIRSync('example.gts', source);
  return [
    ...messages.map(({ message }) => message),
    ...(parseError ? [`doesn't parse: ${parseError.message}`] : []),
  ];
}

const documents = execFileSync('git', ['ls-files', '-z', '*.md'], {
  cwd: ROOT,
  encoding: 'utf8',
})
  .split('\0')
  .filter((file) => file && file !== REFERENCE)
  .map((file) => ({
    file,
    examples: definitionExamples(readFileSync(path.join(ROOT, file), 'utf8')),
  }))
  .filter(({ examples }) => examples.length > 0);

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

  it.each(documents)('$file shows only allowed forms', ({ examples }) => {
    expect(
      examples.flatMap(({ line, source }) =>
        problemsIn(asModule(source)).map(
          (problem) => `line ${line}: ${problem}`,
        ),
      ),
    ).toEqual([]);
  });
});
