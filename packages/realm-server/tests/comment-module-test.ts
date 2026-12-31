import QUnit from 'qunit';
const { module, test } = QUnit;
import { readFileSync } from 'fs';
import { basename } from 'path';
import { BXL_FORMULA_VIOLATION_CODES } from '@cardstack/bxl';
import {
  commentModule,
  type ModuleReason,
} from '@cardstack/runtime-common/codemod/comment-module';
import { convertModules } from '@cardstack/runtime-common/codemod/convert-module';
import {
  messageFor,
  type ReasonCode,
} from '@cardstack/runtime-common/codemod/reason-messages';
import { definitionMarkers } from '@cardstack/runtime-common/definition-resolver/definition-markers';
import { resolverReasons } from '@cardstack/runtime-common/definition-resolver/types';
import { parseModuleIR } from '@cardstack/runtime-common/module-ir/parse';
import { unreadReasons } from '@cardstack/runtime-common/module-ir/types';
import {
  HelperTranslator,
  type ModuleSource,
} from '@cardstack/runtime-common/translator/helpers';
import { TRANSLATOR_REASONS } from '@cardstack/runtime-common/translator/reasons';

const REALM = 'https://realm.example/';
const TRANSLATOR_CODES = Object.keys(TRANSLATOR_REASONS) as ReasonCode[];
const SYNTAX_CODES: ReasonCode[] = [
  ...unreadReasons,
  ...resolverReasons,
  ...BXL_FORMULA_VIOLATION_CODES,
];
const ALL_CODES = [
  ...new Set<ReasonCode>([
    ...SYNTAX_CODES,
    ...TRANSLATOR_CODES,
    'import-cycle',
    'class-name-hidden',
    'reads-getter',
    'table-changed',
  ]),
];

const IMPORTS = `import { CardDef, FieldDef, contains, field } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
`;

async function moduleOf(source: string, name = 'card.gts') {
  return { ir: await parseModuleIR(REALM + name, source), source };
}

// Converts a realm's modules, then comments each with what is left in it: the
// parser's markers, with the translator's reasons in place of `js-compute`.
async function runCodemod(files: Record<string, string>) {
  let lookupIn = (modules: Map<string, ModuleSource>) => {
    return new HelperTranslator(async (specifier, from) =>
      modules.get(new URL(specifier, from).href),
    );
  };
  let read = async (files: Record<string, string>) => {
    let modules = new Map<string, ModuleSource>();
    for (let [name, source] of Object.entries(files)) {
      modules.set(REALM + name, await moduleOf(source, name));
    }
    return modules;
  };
  let convert = (modules: Map<string, ModuleSource>) =>
    convertModules(
      [...modules.values()],
      lookupIn(modules),
      () => REALM,
      () => true,
    );
  let sources: Record<string, string> = {};
  for (let { moduleURL, source } of await convert(await read(files))) {
    sources[moduleURL.slice(REALM.length)] = source;
  }
  let converted = await read(sources);
  let reasons = new Map<string, ModuleReason[]>();
  let add = (url: string, reason: ModuleReason) =>
    reasons.set(url, [...(reasons.get(url) ?? []), reason]);
  for (let [url, module] of converted) {
    for (let { reason: code, span } of definitionMarkers(module.ir)) {
      if (code !== 'js-compute') {
        add(url, { code, span });
      }
    }
  }
  for (let { moduleURL, left } of await convert(converted)) {
    for (let field of left) {
      if (field.why === 'rejected') {
        for (let { code, span, at } of field.reasons) {
          add(at?.module ?? moduleURL, { code, span });
        }
      } else if (
        field.why === 'import-cycle' ||
        field.why === 'class-name-hidden'
      ) {
        add(moduleURL, { code: field.why, span: field.span });
      }
    }
  }
  let output: Record<string, string> = {};
  for (let name of Object.keys(files)) {
    let { source } = await commentModule(
      converted.get(REALM + name)!,
      reasons.get(REALM + name) ?? [],
    );
    output[name] = source;
  }
  return output;
}

async function run(source: string): Promise<string> {
  return (await runCodemod({ 'card.gts': source }))['card.gts'];
}

const COMMENT = /\/\* @boxel-codemod\s[^]*?\*\//g;

// The source with each codemod comment cut down to its codes.
function brief(source: string): string {
  return source.replace(
    COMMENT,
    (comment) =>
      `/* ${[...comment.matchAll(/^\s*\* ([a-z-]+): /gm)]
        .map(([, code]) => code)
        .join(', ')} */`,
  );
}

// A module's IR without what a comment changes: its spans and its hash.
async function irOf(source: string) {
  let { ir } = await moduleOf(source);
  return JSON.parse(
    JSON.stringify({ ...ir, contentHash: '' }, (key, value) =>
      key === 'span' ? undefined : value,
    ),
  );
}

module(basename(import.meta.filename), function () {
  test('every reason code has a message, and a link to its entry in the reference', function (assert) {
    let doc = readFileSync(
      new URL('../../../docs/card-definition-syntax.md', import.meta.url),
      'utf8',
    );
    for (let code of ALL_CODES) {
      let { text, link } = messageFor(code);
      assert.true(text?.length > 0, `${code} has a message`);
      let anchor = SYNTAX_CODES.includes(code) ? code : 'js-compute';
      assert.true(
        link.endsWith(`/docs/card-definition-syntax.md#${anchor}`),
        link,
      );
      assert.true(doc.includes(`\n### \`${anchor}\`\n`), `${anchor} entry`);
    }
  });

  test('comments a field, a class and a member where each reason is', async function (assert) {
    let source = `// The cards.
${IMPORTS}import { mixin } from './mixin';

const Icon = <template><svg viewBox="0 0 1 1" ...attributes><path d="M0 0" /></svg></template>;

/** A visit. */
export class Visit extends mixin(CardDef) {
  static icon = Icon;
  // Its name.
  static displayName = ['Vis', 'it'].join('');

  @field name = contains(StringField);
  // How long ago.
  @field age = contains(StringField, {
    computeVia() {
      return Date.now() - this.seen + Math.random() + Date.now();
    },
  });
  @field copy = contains(StringField, { computeVia() { return this.name; } });

  static isolated = <template>{{@model.age}} /* not code */</template>;
}
<template>{{Icon}}</template>
`;
    let output = await run(source);
    assert.strictEqual(
      brief(output),
      source
        .replace(
          'computeVia() { return this.name; }',
          'computeVia: bxl(jq`.name`)',
        )
        .replace(
          "from './mixin';\n",
          "from './mixin';\nimport { bxl, jq } from '@cardstack/bxl';\n",
        )
        .replace(
          'export class Visit',
          '/* non-literal-extends */\nexport class Visit',
        )
        .replace(
          '  static displayName',
          '  /* non-literal-display-name */\n  static displayName',
        )
        .replace(
          '  @field age',
          '  /* reads-clock, reads-random */\n  @field age',
        ),
    );
    assert.strictEqual(await run(output), output, 'a second run');
    assert.deepEqual(
      await irOf(output),
      await irOf(output.replace(COMMENT, '')),
      'the comments change nothing the parser reads',
    );
  });

  test('a comment says what the code does, what to write and where to read more', async function (assert) {
    let output = await run(`${IMPORTS}
export class Visit extends CardDef {
  @field age = contains(StringField, { computeVia: () => Date.now() });
}
`);
    assert.strictEqual(
      output,
      `${IMPORTS}
export class Visit extends CardDef {
  /* @boxel-codemod
   * Boxel's BXL codemod couldn't convert the code below. From rollout stage 3
   * (Node only) on, cards that use it won't be indexed. What to change:
   *
   * reads-clock: This code reads the current time, but a computed field is
   * stored when its card is indexed and keeps that value as time passes. Store
   * the date, and move the calculation into the template that shows it.
   * https://github.com/cardstack/boxel/blob/main/docs/card-definition-syntax.md#js-compute
   */
  @field age = contains(StringField, { computeVia: () => Date.now() });
}
`,
    );
  });

  test('comments a helper in its own module, and not the cards that call it', async function (assert) {
    let card = `${IMPORTS}import { slug } from './text';

export class Post extends CardDef {
  @field slug = contains(StringField, { computeVia() { return slug(this.title); } });
}
`;
    let text = `const DASH = '-';

/** For a URL. */
export const slug = (s) => s.notAMethod(DASH);

export function unused(s) {
  return s.notAMethod();
}
`;
    let output = await runCodemod({ 'card.gts': card, text });
    assert.strictEqual(output['card.gts'], card);
    assert.true(brief(output.text).includes('method-call'), output.text);
    assert.strictEqual(
      output.text.replace(COMMENT, '@'),
      text.replace('export const slug', '@\nexport const slug'),
    );
    assert.deepEqual(await runCodemod(output), output, 'a second run');
  });

  test("comments a field whose helper's module imports its card, until it doesn't", async function (assert) {
    let card = `${IMPORTS}import { label } from './text';
export class Visit extends CardDef {
  @field name = contains(StringField);
  @field title = contains(StringField, {
    computeVia: function (this: Visit) {
      return label(this.name);
    },
  });
}
`;
    let text = `import { Visit } from './card';
export function label(s: string) {
  return s + '!';
}
export const isVisit = (value: unknown) => value instanceof Visit;
`;
    let output = await runCodemod({ card, text });
    assert.strictEqual(
      brief(output.card),
      card.replace('  @field title', '  /* import-cycle */\n  @field title'),
    );
    assert.strictEqual(output.text, text);
    assert.deepEqual(await runCodemod(output), output, 'a second run');

    let { card: fixed } = await runCodemod({
      card: output.card,
      text: text.replace(/^import .*\n|^export const isVisit.*\n/gm, ''),
    });
    assert.false(fixed.includes('@boxel-codemod'), fixed);
    assert.true(fixed.includes('bxl.with({ helper_label })'), fixed);
  });

  test('updates a comment, and removes it once the code is fixed', async function (assert) {
    let card = (body: string) => `${IMPORTS}
export class Visit extends CardDef {
  // The author's. @boxel-codemod said so.
  @field age = contains(StringField, { computeVia: () => ${body} }); /* boxel-codemod */
}
`;
    let commented = await run(card('Date.now()'));
    let edited = await run(commented.replace('Date.now()', 'Math.random()'));
    assert.strictEqual(edited, await run(card('Math.random()')));
    assert.strictEqual(
      await run(edited.replace('Math.random()', "'x'")),
      await run(card("'x'")),
    );
  });

  test("leaves the author's comments that look like its own", async function (assert) {
    let source = `// @boxel-codemod
/* See the @boxel-codemod note. */
${IMPORTS}
/* @boxel-codemods */
export class Visit extends CardDef {
  /** @boxel-codemod */
  @field a = contains(StringField, { computeVia: () => Date.now() });
}
`;
    let output = await run(source);
    assert.strictEqual(
      brief(output),
      source.replace('  @field', '  /* reads-clock */\n  @field'),
    );
    assert.deepEqual(await commentModule(await moduleOf(output), []), {
      source,
      comments: 0,
    });
  });

  test('keeps to its own member, below the directive of the one before', async function (assert) {
    let source = `${IMPORTS}
export class Visit extends CardDef {
  // eslint-disable-next-line no-restricted-globals
  @field a = contains(StringField);
  // @ts-expect-error this type is wrong
  // because upstream is untyped
  @field b = contains(StringField, { computeVia: () => Date.now() });
  @field c = contains(StringField); // eslint-disable-line no-foo
  // Its own.
  @field d = contains(StringField, { computeVia: () => Date.now() });
}
`;
    let output = await run(source);
    assert.strictEqual(
      brief(output),
      source
        .replace('  // @ts', '  /* reads-clock */\n  // @ts')
        .replace('  @field d', '  /* reads-clock */\n  @field d'),
    );
    assert.strictEqual(await run(output), output);
  });

  test('gives a comment that shares its last line with the code a line of its own', async function (assert) {
    let source = `${IMPORTS}
export class Visit extends CardDef {
  @field a = contains(StringField, { computeVia: () => Date.now() });
}
`;
    let output = await run(source);
    let joined = output.replace('*/\n  @field', '*/ @field');
    assert.notStrictEqual(joined, output);
    assert.strictEqual(await run(joined), output);
  });

  test('stays clear of a directive to a tool, and keeps the line endings', async function (assert) {
    let source = `${IMPORTS}
export class Visit extends CardDef {
  // Age.
  // eslint-disable-next-line no-restricted-globals
  // @ts-expect-error untyped
  @field age = contains(StringField, { computeVia: () => Date.now() });
}
`.replaceAll('\n', '\r\n');
    let output = await run(source);
    assert.strictEqual(
      brief(output),
      source.replace('  // eslint', '  /* reads-clock */\r\n  // eslint'),
    );
    assert.notOk(/[^\r]\n/.test(output));
    assert.strictEqual(await run(output), output);
    let [comment] = output.match(COMMENT)!;
    let moved = source.replace('  @field', `  ${comment}\r\n  @field`);
    assert.strictEqual(await run(moved), output, 'one below them moves up');
  });

  test('comments code that shares its line', async function (assert) {
    let source = `${IMPORTS}export class Visit extends CardDef { @field a = contains(StringField, { computeVia: () => Date.now() }); @field b = contains(StringField, { computeVia: () => Math.random() }); }`;
    let output = await run(source);
    assert.strictEqual(
      brief(output),
      source
        .replace('@field a', '/* reads-clock */ @field a')
        .replace('@field b', '/* reads-random */ @field b'),
    );
    assert.strictEqual(await run(output), output);
    assert.deepEqual(await commentModule(await moduleOf(output), []), {
      source,
      comments: 0,
    });
  });

  test('comments each form of class and statement', async function (assert) {
    let before = (statement: string, at: string) => ({ statement, at });
    for (let { statement, at } of [
      before(
        'export default class extends CardDef { static a = X; }',
        'static',
      ),
      before('export const A = class extends CardDef { b = X; };', 'b ='),
      before('class A extends CardDef { @field a = X; }', '@field'),
      before('export class A extends X {}', 'export'),
      before('export const a = 1, b = X;', 'export'),
      before('export function f() { class B { c = X; } }', 'export'),
      before('const f = X;', 'const'),
    ]) {
      let source = `${IMPORTS}${statement}\n`;
      let start = source.indexOf('X');
      let { source: output } = await commentModule(await moduleOf(source), [
        { code: 'reads-clock', span: { start, end: start + 1 } },
      ]);
      let offset = source.indexOf(statement) + statement.indexOf(at);
      let [comment] = output.match(COMMENT)!;
      assert.strictEqual(
        output.replace(/\s$/, '').indexOf(comment),
        offset,
        statement,
      );
      assert.deepEqual(await irOf(output), await irOf(source), statement);
    }
  });

  test('every message can stand in a module with templates', async function (assert) {
    let source = `${IMPORTS}
const Icon = <template><svg viewBox="0 0 1 1" ...attributes><path d="M0 0" /></svg></template>;
${ALL_CODES.map(
  (_, i) => `export class C${i} extends CardDef {
  static icon = Icon;
  @field a = contains(StringField);
  static isolated = <template>{{@model.a}}</template>;
}
`,
).join('')}<template>{{Icon}}</template>
`;
    let { ir } = await moduleOf(source);
    let { source: output } = await commentModule(
      { ir, source },
      ALL_CODES.map((code, i) => ({
        code,
        span: ir.classes[i].fields[0].span,
      })),
    );
    assert.strictEqual(output.match(COMMENT)!.length, ALL_CODES.length);
    assert.deepEqual(await irOf(output), await irOf(source));
    assert.deepEqual(await commentModule(await moduleOf(output), []), {
      source,
      comments: 0,
    });
  });

  test("leaves a module that doesn't parse as it is", async function (assert) {
    let source = 'export class {';
    assert.strictEqual(await run(source), source);
  });
});
