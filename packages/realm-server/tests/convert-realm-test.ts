import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { computeContentHash } from '@cardstack/runtime-common/content-hash';
import {
  convertRealm,
  type RealmToConvert,
} from '@cardstack/runtime-common/codemod/convert-realm';
import { realmReportMarkdown } from '@cardstack/runtime-common/codemod/realm-report';
import { trimExecutableExtension } from '@cardstack/runtime-common';
import { repoModule } from './helpers/definition-resolver.ts';

const REALM = 'https://realm.example/garden/';
const SHARED = '@cardstack/catalog/';

type Files = Record<string, string>;

// Converts the `REALM` files of `files`, which are given by URL. Each lookup
// takes its own time, so the modules arrive in no fixed order.
async function convert(files: Files, options: Partial<RealmToConvert> = {}) {
  return await convertRealm({ ...realmsOf(files), ...options });
}

// The same, for a report that depends on the base realm's own definitions.
async function convertWithBase(files: Files) {
  let { lookupModule } = realmsOf(files);
  return await convert(files, {
    async lookupModule(identifier) {
      if (!identifier.startsWith('@cardstack/base/')) {
        return await lookupModule(identifier);
      }
      let found = await repoModule(trimExecutableExtension(identifier));
      return found === 'missing'
        ? found
        : {
            moduleURL: found.ir.moduleURL,
            realm: '@cardstack/base/',
            source: found.source,
          };
    },
  });
}

function realmsOf(files: Files): RealmToConvert {
  return {
    realm: REALM,
    modules: Object.keys(files).filter((url) => url.startsWith(REALM)),
    async lookupModule(identifier) {
      await new Promise((r) => setTimeout(r, Math.random() * 5));
      let realm = [REALM, SHARED].find((realm) => identifier.startsWith(realm));
      let moduleURL = Object.keys(files).find(
        (url) =>
          url === identifier || trimExecutableExtension(url) === identifier,
      );
      if (moduleURL) {
        return { moduleURL, realm: realm!, source: files[moduleURL] };
      }
      return realm ? 'missing' : 'non-realm';
    },
  };
}

function withChanges(
  files: Files,
  { files: changed }: Awaited<ReturnType<typeof convert>>,
): Files {
  return {
    ...files,
    ...Object.fromEntries(changed.map((f) => [f.moduleURL, f.source])),
  };
}

// What each changed file of `REALM` needs, by name.
function needsOf({ report }: Awaited<ReturnType<typeof convert>>) {
  return Object.fromEntries(
    report.files
      .filter(({ realm, changed }) => realm === REALM && changed)
      .map(({ module, needs }) => [module.slice(REALM.length), needs]),
  );
}

const IMPORTS = `import { CardDef, FieldDef, contains, field } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
`;

// A definition for each outcome, with values that no report may hold.
const GARDEN: Files = {
  [`${REALM}plant.gts`]: `${IMPORTS}import { label } from './text';

export class Plant extends CardDef {
  static displayName = 'SECRET plant';
  @field name = contains(StringField);
  @field title = contains(StringField, { computeVia() { return label(this.name); } });
  @field copy = contains(StringField, { computeVia() { return this.name; } });
}
`,
  [`${REALM}text.ts`]: `export const label = (s: string) => s ?? 'SECRET label';
export const shout = (s: string) => s.notAMethod('SECRET shout');
`,
  [`${REALM}bed.gts`]: `${IMPORTS}import { shout } from './text';

export class Bed extends CardDef {
  static displayName = ['SECRET', 'bed'].join('');
  @field place = contains(StringField, { computeVia() { return this.row; } });
  @field sign = contains(StringField, { computeVia() { return shout(this.row); } });
  @field age = contains(StringField, {
    computeVia() { return Date.now() - this.dug + Date.now(); },
  });
}

export class Pot extends FieldDef {
  @field made = contains(StringField, { computeVia: () => Date.now() });
}

export class Tool extends CardDef {
  @field name = contains(StringField);
}
`,
  [`${REALM}price.gts`]: `${IMPORTS}import { money } from '@cardstack/catalog/money';
import { rate } from '@cardstack/catalog/gone';

export class Price extends CardDef {
  @field shown = contains(StringField, { computeVia() { return money(this.amount); } });
}
export class Tax extends CardDef {
  @field due = contains(StringField, { computeVia() { return rate(this.amount); } });
}
`,
  [`${REALM}broken.gts`]: `${IMPORTS}
export class Broken extends CardDef {
  @field name = contains(SECRET SECRET);
}
`,
  [`${REALM}wrapped.ts`]: `import { field } from '@cardstack/base/card-api';
export const stored = field;
`,
  [`${SHARED}money.ts`]: `export const money = (n: number) => n + 1;
`,
  [`${SHARED}unread.ts`]: `export const unread = 1;
`,
};

// The Markdown's sections, by title.
function sectionsOf(markdown: string): Map<string, string> {
  return new Map(
    markdown
      .split(/^## /m)
      .slice(1)
      .map((section) => {
        let [title, ...body] = section.split('\n');
        return [title, body.join('\n')];
      }),
  );
}

module(basename(import.meta.filename), function () {
  test('converts what it can and reports on every definition', async function (assert) {
    let { files, report } = await convert(GARDEN);
    let hashOf = (name: string) => computeContentHash(GARDEN[name]);
    assert.deepEqual(report, {
      realm: REALM,
      summary: {
        definitions: {
          converted: 1,
          'partly-converted': 1,
          commented: 2,
          'not-converted': 1,
        },
        fields: { converted: 3, left: 5 },
        reasons: {
          'helper-call': 1,
          'method-call': 1,
          'module-not-writable': 1,
          'non-literal-display-name': 1,
          'reads-clock': 2,
        },
        comments: 6,
      },
      definitions: [
        {
          module: `${REALM}bed.gts`,
          definition: 'Bed',
          outcome: 'partly-converted',
          fields: [
            {
              field: 'place',
              outcome: 'converted',
              reasons: [],
              inlined: [],
              differsWhenEmpty: [],
            },
            {
              field: 'sign',
              outcome: 'left',
              reasons: [{ code: 'method-call', module: `${REALM}text.ts` }],
              inlined: [],
              differsWhenEmpty: [],
            },
            {
              field: 'age',
              outcome: 'left',
              reasons: [{ code: 'reads-clock' }],
              inlined: [],
              differsWhenEmpty: [],
            },
          ],
          reasons: [{ code: 'non-literal-display-name' }],
        },
        {
          module: `${REALM}bed.gts`,
          definition: 'Pot',
          outcome: 'commented',
          fields: [
            {
              field: 'made',
              outcome: 'left',
              reasons: [{ code: 'reads-clock' }],
              inlined: [],
              differsWhenEmpty: [],
            },
          ],
          reasons: [],
        },
        {
          module: `${REALM}plant.gts`,
          definition: 'Plant',
          outcome: 'converted',
          fields: [
            {
              field: 'title',
              outcome: 'converted',
              reasons: [],
              inlined: [],
              differsWhenEmpty: [],
            },
            {
              field: 'copy',
              outcome: 'converted',
              reasons: [],
              inlined: [],
              differsWhenEmpty: [],
            },
          ],
          reasons: [],
        },
        {
          module: `${REALM}price.gts`,
          definition: 'Price',
          outcome: 'not-converted',
          fields: [
            {
              field: 'shown',
              outcome: 'left',
              reasons: [
                { code: 'module-not-writable', module: `${SHARED}money.ts` },
              ],
              inlined: [],
              differsWhenEmpty: [],
            },
          ],
          reasons: [],
        },
        {
          module: `${REALM}price.gts`,
          definition: 'Tax',
          outcome: 'commented',
          fields: [
            {
              field: 'due',
              outcome: 'left',
              reasons: [{ code: 'helper-call' }],
              inlined: [],
              differsWhenEmpty: [],
            },
          ],
          reasons: [],
        },
      ],
      outsideDefinitions: [
        { module: `${REALM}wrapped.ts`, code: 'platform-name-not-static' },
      ],
      skipped: [{ module: `${REALM}broken.gts`, why: 'parse-error', line: 5 }],
      convertFirst: [
        {
          realm: SHARED,
          modules: [{ module: `${SHARED}money.ts`, functions: ['money'] }],
        },
      ],
      unreadImports: [
        {
          module: `${REALM}price.gts`,
          specifier: '@cardstack/catalog/gone',
          why: 'missing',
        },
      ],
      files: [
        [SHARED, `${SHARED}money.ts`, false] as const,
        [REALM, `${REALM}bed.gts`, true] as const,
        [REALM, `${REALM}broken.gts`, false] as const,
        [REALM, `${REALM}plant.gts`, true] as const,
        [REALM, `${REALM}price.gts`, true] as const,
        [REALM, `${REALM}text.ts`, true] as const,
        [REALM, `${REALM}wrapped.ts`, true] as const,
      ].map(([realm, module, changed]) => ({
        module,
        realm,
        contentHash: hashOf(module),
        listed: realm === REALM,
        changed,
        needs: module === `${REALM}plant.gts` ? [`${REALM}text.ts`] : [],
      })),
    });
    assert.deepEqual(
      files.map(({ moduleURL, realm }) => [moduleURL, realm]),
      report.files
        .filter(({ changed }) => changed)
        .map(({ module, realm }) => [module, realm]),
    );
    let sourceOf = (name: string) =>
      files.find(({ moduleURL }) => moduleURL === REALM + name)!.source;
    assert.true(
      sourceOf('plant.gts').includes(
        'computeVia: bxl.with({ helper_label })(jq`helper_label(.name)`)',
      ),
      sourceOf('plant.gts'),
    );
    assert.true(
      /helper_label[^]*@boxel-codemod[^]*method-call: [^]*export const shout/.test(
        sourceOf('text.ts'),
      ),
      sourceOf('text.ts'),
    );
    assert.false(
      sourceOf('price.gts').includes('module-not-writable'),
      'no comment on what the author has no say in',
    );
  });

  test('the same modules give the same report, in any order', async function (assert) {
    let first = await convert(GARDEN);
    let second = await convert(
      Object.fromEntries(Object.entries(GARDEN).reverse()),
    );
    assert.strictEqual(JSON.stringify(second), JSON.stringify(first));
  });

  test('converting the result again changes nothing', async function (assert) {
    let first = await convert(GARDEN);
    let { files, report } = await convert(withChanges(GARDEN, first));
    assert.deepEqual(files, []);
    assert.strictEqual(report.summary.fields.converted, 0);
    assert.deepEqual(
      report.definitions.map(({ definition, outcome }) => [
        definition,
        outcome,
      ]),
      [
        ['Bed', 'commented'],
        ['Pot', 'commented'],
        ['Price', 'not-converted'],
        ['Tax', 'commented'],
      ],
    );
  });

  test('neither form of the report holds text from the source', async function (assert) {
    let { report } = await convert(GARDEN);
    assert.false(JSON.stringify(report).includes('SECRET'));
    assert.false(realmReportMarkdown(report).includes('SECRET'));
  });

  test('adds a helper to another realm that may be written', async function (assert) {
    let first = await convert(GARDEN, {
      canWriteRealm: (realm) => realm === SHARED,
    });
    let money = first.files.find(({ realm }) => realm === SHARED);
    assert.strictEqual(money?.moduleURL, `${SHARED}money.ts`);
    assert.true(money?.source.includes('export const helper_money = jq`'));
    let price = first.report.definitions.find((d) => d.definition === 'Price');
    assert.strictEqual(price?.outcome, 'converted');
    assert.deepEqual(first.report.convertFirst, []);
    assert.deepEqual(needsOf(first)['price.gts'], [`${SHARED}money.ts`]);

    // Once that realm has the helper, this one converts by itself.
    let { report } = await convert({
      ...GARDEN,
      [`${SHARED}money.ts`]: money!.source,
    });
    assert.strictEqual(
      report.definitions.find((d) => d.definition === 'Price')?.outcome,
      'converted',
    );
    assert.deepEqual(report.convertFirst, []);
  });

  test('goes on until nothing more converts', async function (assert) {
    // `label` can't be a helper while its module imports the card. Converting
    // `Label.text` takes that import away.
    let files: Files = {
      [`${REALM}card.gts`]: `${IMPORTS}import { label } from './label';

export const PREFIX = 'No. ';
export class Card extends CardDef {
  @field shown = contains(StringField, { computeVia() { return label(this.name); } });
}
`,
      [`${REALM}label.gts`]: `${IMPORTS}import { PREFIX } from './card';

export const label = (s: string) => s ?? 'no label';
export class Label extends CardDef {
  @field text = contains(StringField, { computeVia() { return this.name ?? PREFIX; } });
}
`,
    };
    let first = await convert(files);
    assert.deepEqual(first.report.summary.fields, { converted: 2, left: 0 });
    assert.deepEqual(first.report.summary.reasons, {});
    assert.deepEqual(needsOf(first), {
      'card.gts': [`${REALM}label.gts`],
      'label.gts': [],
    });
    let again = await convert(withChanges(files, first));
    assert.deepEqual(again.files, []);
  });

  test('a file needs one whose import had to go first', async function (assert) {
    // `card.gts` and `label.ts` alone would still load each other through
    // `prefix.gts`, which gets no helper.
    let files: Files = {
      [`${REALM}card.gts`]: `${IMPORTS}import { label } from './label';

export const PREFIX = 'No. ';
export class Card extends CardDef {
  @field shown = contains(StringField, { computeVia() { return label(this.name); } });
}
`,
      [`${REALM}label.ts`]: `import { Prefix } from './prefix';

export const label = (s: string) => s ?? 'no label';
export const prefix = () => Prefix;
`,
      [`${REALM}prefix.gts`]: `${IMPORTS}import { PREFIX } from './card';

export class Prefix extends CardDef {
  @field text = contains(StringField, { computeVia() { return this.name ?? PREFIX; } });
}
`,
    };
    let result = await convert(files);
    assert.strictEqual(result.report.summary.fields.converted, 2);
    assert.deepEqual(needsOf(result), {
      'card.gts': [`${REALM}label.ts`, `${REALM}prefix.gts`],
      'label.ts': [],
      'prefix.gts': [],
    });
  });

  test("a module that can't be read doesn't stop the others", async function (assert) {
    let deep = `export const deep = ${'['.repeat(5000)}${']'.repeat(5000)};
export const twice = (n: number) => n * 2;
`;
    let card = (
      specifier: string,
    ) => `${IMPORTS}import { twice } from '${specifier}';

export class Card extends CardDef {
  @field copy = contains(StringField, { computeVia() { return this.name; } });
  @field sum = contains(StringField, { computeVia() { return twice(this.amount); } });
}
`;
    let { files, report } = await convert({
      [`${REALM}a.gts`]: card('./deep'),
      [`${REALM}b.gts`]: card('@cardstack/catalog/deep'),
      [`${REALM}c.gts`]: card('@cardstack/catalog/broken'),
      [`${REALM}deep.ts`]: deep,
      [`${SHARED}deep.ts`]: deep,
      [`${SHARED}broken.ts`]: `export const fine = 1;\nexport const = 2;\n`,
    });
    assert.deepEqual(report.skipped, [
      { module: `${REALM}deep.ts`, why: 'too-deep' },
    ]);
    assert.deepEqual(report.unreadImports, [
      { module: `${REALM}a.gts`, specifier: './deep', why: 'too-deep' },
      {
        module: `${REALM}b.gts`,
        specifier: '@cardstack/catalog/deep',
        why: 'too-deep',
      },
      {
        module: `${REALM}c.gts`,
        specifier: '@cardstack/catalog/broken',
        why: 'parse-error',
        line: 2,
      },
    ]);
    assert.deepEqual(report.summary.fields, { converted: 3, left: 3 });
    assert.deepEqual(
      files.map(({ moduleURL }) => moduleURL),
      ['a.gts', 'b.gts', 'c.gts'].map((name) => REALM + name),
    );
    let markdown = realmReportMarkdown(report);
    assert.true(
      markdown.includes(
        '- `deep.ts`: code too large or nested too deeply to read',
      ),
      markdown,
    );
    assert.true(
      markdown.includes(
        '- `@cardstack/catalog/broken` in `c.gts`: syntax error on line 2',
      ),
      markdown,
    );
  });

  test("never changes a module of the realm that isn't listed", async function (assert) {
    let files: Files = {
      [`${REALM}card.gts`]: `${IMPORTS}import { money, tax } from './money';
import { shout } from './text';

export class Card extends CardDef {
  @field shown = contains(StringField, { computeVia() { return money(tax(this.amount)); } });
  @field loud = contains(StringField, { computeVia() { return shout(this.name); } });
}
`,
      [`${REALM}money.ts`]: `export const money = (n: number) => n + 1;
export const tax = (n: number) => n * 2;
`,
      [`${REALM}text.ts`]: `/* @boxel-codemod
 * method-call: an earlier run's
 */
export const shout = (s: string) => s.notAMethod();
`,
    };
    let result = await convert(files, { modules: [`${REALM}card.gts`] });
    assert.deepEqual(result.files, []);
    assert.deepEqual(result.report.convertFirst, [
      {
        realm: REALM,
        modules: [{ module: `${REALM}money.ts`, functions: ['money', 'tax'] }],
      },
    ]);
    assert.deepEqual(
      result.report.definitions.map(({ outcome }) => outcome),
      ['not-converted'],
    );
    let markdown = realmReportMarkdown(result.report);
    assert.false(markdown.includes('## What you need to change'), markdown);
    assert.true(markdown.includes('- `money`, `tax` in `money.ts`'), markdown);
  });

  test("comments a formula that passes an imported helper under another's name", async function (assert) {
    let { files, report } = await convert({
      [`${REALM}card.gts`]: `${IMPORTS}import { bxl, jq } from '@cardstack/bxl';
import { helper_a } from './helpers';

export class Card extends CardDef {
  @field text = contains(StringField, { computeVia: bxl.with({ wrong: helper_a })(jq\`wrong(.name)\`) });
}
`,
      [`${REALM}helpers.ts`]: `import { jq } from '@cardstack/bxl';
export const helper_a = jq\`def helper_a($s): $s;\`;
`,
    });
    assert.deepEqual(report.summary.reasons, { 'with-key-mismatch': 1 });
    assert.true(files[0]?.source.includes('with-key-mismatch: '));
  });

  test("puts a fault inside a helper in the helper's own module", async function (assert) {
    let card = (
      from: string,
    ) => `${IMPORTS}import { bxl } from '@cardstack/bxl';
import { since } from '${from}';

export class Card extends CardDef {
  @field age = contains(StringField, { computeVia: bxl.with({ since })\`since(Born)\` });
}
`;
    let helpers = `import { jq } from '@cardstack/bxl';
export const since = jq\`def since(d): now - d;\`;
`;
    let { files, report } = await convert({
      [`${REALM}card.gts`]: card('./helpers'),
      [`${REALM}helpers.ts`]: helpers,
    });
    assert.deepEqual(
      files.map(({ moduleURL }) => moduleURL),
      [`${REALM}helpers.ts`],
    );
    assert.true(files[0].source.includes('derive-call-banned: '));
    assert.deepEqual(report.definitions[0].fields[0].reasons, [
      { code: 'derive-call-banned', module: `${REALM}helpers.ts` },
    ]);

    let shared = await convert({
      [`${REALM}card.gts`]: card(`${SHARED}helpers`),
      [`${SHARED}helpers.ts`]: helpers,
    });
    assert.deepEqual(shared.files, []);
    assert.deepEqual(shared.report.definitions[0].fields[0].reasons, [
      { code: 'derive-call-banned', module: `${SHARED}helpers.ts` },
    ]);
  });

  test('leaves a field that reads a table another module of the realm changes', async function (assert) {
    let card = `${IMPORTS}import { RATES } from './rates';
import { price } from './money';

export class Card extends CardDef {
  @field rate = contains(StringField, { computeVia() { return RATES.gold * this.n; } });
  @field price = contains(StringField, { computeVia() { return price(this.n); } });
}
`;
    let files = (setup: string): Files => ({
      [`${REALM}card.gts`]: card,
      [`${REALM}all.ts`]: `export * from './rates';\n`,
      [`${REALM}icons.ts`]: `export const Star = 1;\n`,
      [`${REALM}mixed.ts`]: `export * from './rates';
export * as rates from './rates';
export * from 'some-package';
`,
      [`${REALM}money.ts`]: `import { RATES } from './rates';
export const price = (n: number) => n * RATES.silver;
`,
      [`${REALM}rates.ts`]: `export const RATES = { gold: 1, silver: 2 };\n`,
      [`${REALM}setup.ts`]: setup,
    });
    let changed = [
      { code: 'table-changed' as const, module: `${REALM}setup.ts` },
    ];
    for (let setup of [
      `import { RATES } from './rates';\nRATES.gold = 100;\n`,
      `import { RATES as rates } from './all';\nObject.assign(rates, { gold: 100 });\n`,
      `import * as all from './all';\ndelete all.RATES.gold;\n`,
      `import { RATES } from './mixed';\nRATES.gold = 100;\n`,
      `import * as mixed from './mixed';\nmixed.RATES.gold = 100;\n`,
      `import { rates } from './mixed';\nrates.RATES.gold = 100;\n`,
      `import * as mixed from './mixed';\nregister(mixed);\n`,
    ]) {
      let { files: output, report } = await convert(files(setup));
      assert.deepEqual(
        report.definitions.map(({ outcome, fields }) => [
          outcome,
          ...fields.map(({ reasons }) => reasons),
        ]),
        [['commented', changed, changed]],
        setup,
      );
      // The comment is right above the code that changes the table, and in no
      // other file.
      let [imported, change] = setup.split('\n');
      assert.deepEqual(
        output.map(({ moduleURL, source }) => [
          moduleURL,
          source.replace(
            /\/\* @boxel-codemod[^]*? \* table-changed: [^]*?\*\//,
            '…',
          ),
        ]),
        [[`${REALM}setup.ts`, `${imported}\n…\n${change}\n`]],
      );
      assert.true(
        output[0].source.includes("keeps Boxel's BXL codemod from converting"),
        output[0].source,
      );
      assert.true(
        realmReportMarkdown(report).includes(
          '- `Card.price` in `card.gts`, because of `setup.ts`',
        ),
      );
    }

    // Each place that changes it is commented, a template's at its import, and
    // the one in the card's own module.
    let several = await convert({
      ...files(`import { RATES } from './rates';\nRATES.gold = 100;\n`),
      [`${REALM}card.gts`]: `${card}RATES.gold = 2;\n`,
      [`${REALM}page.gts`]: `import { RATES } from './rates';
<template><Edit @rates={{RATES}} /></template>
`,
    });
    assert.deepEqual(several.report.definitions[0].fields[0].reasons, [
      { code: 'table-changed' },
      { code: 'table-changed', module: `${REALM}page.gts` },
      { code: 'table-changed', module: `${REALM}setup.ts` },
    ]);
    assert.deepEqual(
      several.files.map(({ moduleURL, source }) => [
        moduleURL,
        /\*\/\n(.*)/.exec(source)?.[1],
      ]),
      [
        [`${REALM}card.gts`, 'RATES.gold = 2;'],
        [`${REALM}page.gts`, "import { RATES } from './rates';"],
        [`${REALM}setup.ts`, 'RATES.gold = 100;'],
      ],
    );

    // Neither changes the table: one only reads it, and the other's namespace
    // doesn't hold it.
    let { report } = await convert({
      ...files(
        `import * as all from './all';\nexport const names = Object.keys(all.RATES);\n`,
      ),
      [`${REALM}page.gts`]: `import * as Icons from './icons';
import * as pkg from 'some-package';

export const all = [Icons, pkg];
<template><Icons.Star /></template>
`,
    });
    let rates = [{ module: `${REALM}rates.ts`, name: 'RATES' }];
    assert.deepEqual(
      report.definitions.flatMap(({ fields }) => fields),
      [
        { field: 'rate', differsWhenEmpty: [{ kind: 'number' as const }] },
        {
          field: 'price',
          differsWhenEmpty: [
            { kind: 'number' as const, module: `${REALM}money.ts` },
          ],
        },
      ].map((field) => ({
        ...field,
        outcome: 'converted' as const,
        reasons: [],
        inlined: rates,
      })),
      'a table that nothing changes is copied',
    );
    let markdown = realmReportMarkdown(report);
    assert.true(
      markdown.includes('- `RATES` in `rates.ts`: `Card.rate`, `Card.price`'),
      markdown,
    );
  });

  test("leaves a field that reads another realm's table this realm changes", async function (assert) {
    let { files, report } = await convert(
      {
        [`${REALM}card.gts`]: `${IMPORTS}import { price } from '@cardstack/catalog/money';

export class Card extends CardDef {
  @field price = contains(StringField, { computeVia() { return price(this.n); } });
}
`,
        [`${REALM}setup.ts`]: `import { RATES } from '@cardstack/catalog/money';
RATES.gold = 100;
`,
        [`${SHARED}money.ts`]: `export const RATES = { gold: 1 };
export const price = (n: number) => n * RATES.gold;
`,
      },
      { canWriteRealm: () => true },
    );
    assert.deepEqual(
      files.map(({ moduleURL }) => moduleURL),
      [`${REALM}setup.ts`],
    );
    let markdown = realmReportMarkdown(report);
    assert.true(
      markdown.includes('- `Card.price` in `card.gts`, because of `setup.ts`'),
      markdown,
    );
    assert.false(markdown.includes('## Left because'), markdown);
  });

  test('puts code that changes an operation under the class that declares it', async function (assert) {
    let { report } = await convert({
      [`${REALM}pet.gts`]: `${IMPORTS}import { operation } from '@cardstack/base/operations';

export class Pet extends CardDef {
  @operation static rename = { base: 'transform', set: {} };
}
Object.assign(Pet.rename, { nonGrantable: true });
`,
    });
    assert.deepEqual(
      report.definitions.map(({ definition, reasons }) => [
        definition,
        reasons,
      ]),
      [['Pet', [{ code: 'operation-form' }]]],
    );
    assert.deepEqual(report.outsideDefinitions, []);
  });

  test('says which constants a converted field holds the values of', async function (assert) {
    let { report } = await convert({
      [`${REALM}card.gts`]: `${IMPORTS}import { TAX as rate } from './tax';

const UNUSED = 1;
export class Card extends CardDef {
  @field due = contains(StringField, { computeVia() { return this.n * rate; } });
  @field n = contains(StringField, { computeVia() { return this.m; } });
}
`,
      [`${REALM}tax.ts`]: 'export const TAX = 0.2;\n',
    });
    assert.deepEqual(
      report.definitions[0].fields.map(({ field, inlined }) => [
        field,
        inlined,
      ]),
      [
        ['due', [{ module: `${REALM}tax.ts`, name: 'TAX' }]],
        ['n', []],
      ],
    );
  });

  test('lists the converted fields whose value differs when an input is empty', async function (assert) {
    let { report } = await convert({
      [`${REALM}card.gts`]: `${IMPORTS}import { yearOf } from './dates';

export class Card extends CardDef {
  @field year = contains(StringField, { computeVia() { return yearOf(this.due); } });
  @field total = contains(StringField, { computeVia() { return this.price + this.tax; } });
  @field note = contains(StringField, { computeVia() { return 'Note: ' + this.text; } });
  @field guarded = contains(StringField, { computeVia() { return (this.price ?? 0) + (this.tax ?? 0); } });
  @field left = contains(StringField, { computeVia() { return this.price + Date.now(); } });
}
`,
      [`${REALM}dates.ts`]: `export const yearOf = (day: string) => new Date(day).getUTCFullYear();
`,
    });
    assert.deepEqual(
      report.definitions[0].fields.map(({ field, differsWhenEmpty }) => [
        field,
        differsWhenEmpty,
      ]),
      [
        ['year', [{ kind: 'date', module: `${REALM}dates.ts` }]],
        ['total', [{ kind: 'number' }]],
        ['note', [{ kind: 'text' }]],
        ['guarded', []],
        ['left', []],
      ],
    );
    let sections = sectionsOf(realmReportMarkdown(report));
    let wrong = sections.get(
      'Fields that give a wrong value when an input is empty',
    )!;
    assert.true(
      /### Dates\n[^#]*- `Card\.year` in `card\.gts`, because of `dates\.ts`\n/.test(
        wrong,
      ),
      wrong,
    );
    assert.true(
      /### Numbers\n[^#]*- `Card\.total` in `card\.gts`\n/.test(wrong),
      wrong,
    );
    assert.false(
      /note|guarded|left/.test(wrong.replaceAll('this.', '')),
      wrong,
    );
    let nulls = sections.get('Fields that say "null" when an input is empty')!;
    assert.true(nulls.includes('- `Card.note` in `card.gts`'), nulls);
    assert.false(/total|year|guarded/.test(nulls), nulls);
  });

  test('lists the converted fields that go from an empty value to null when an input is empty', async function (assert) {
    let { report } = await convertWithBase({
      [`${REALM}person.gts`]: `import { CardDef, contains, containsMany, field, linksTo, linksToMany } from '@cardstack/base/card-api';
import BooleanField from '@cardstack/base/boolean';
import StringField from '@cardstack/base/string';
import { bxl, jq } from '@cardstack/bxl';
import { Gone } from '@cardstack/catalog/gone';
import { Money } from './money';
import { Pet } from './pet';

export class Person extends CardDef {
  @field friend = linksTo(() => Person);
  @field pets = linksToMany(Pet);
  @field tags = containsMany(StringField);
  @field note = contains(StringField);
  @field price = contains(Money);
  @field active = contains(BooleanField);
  @field formulaPets = linksToMany(Pet, { computeVia: bxl(jq\`.friend.pets\`) });

  @field friendPets = linksToMany(Pet, { computeVia() { return this.friend?.pets; } });
  @field friendTags = containsMany(StringField, { computeVia() { return this.friend?.tags; } });
  @field friendPrice = contains(Money, { computeVia() { return this.friend?.price; } });
  @field returnsFirst = linksToMany(Pet, {
    computeVia() { if (!this.friend) return; return this.friend.pets; },
  });
  @field words = containsMany(StringField, { computeVia() { return this.note?.split(' '); } });

  @field friendActive = contains(BooleanField, { computeVia() { return this.friend?.active; } });
  @field petNames = containsMany(StringField, {
    computeVia() { return this.formulaPets?.map((pet) => pet.id); },
  });

  @field activeOrNot = contains(BooleanField, { computeVia() { return this.friend?.active ?? false; } });
  @field sameActive = contains(BooleanField, { computeVia() { return this.active; } });
  @field activePets = linksToMany(Pet, { computeVia() { return this.active && this.pets; } });
  @field unreadType = contains(Gone, { computeVia() { return this.friend?.price; } });
  @field petsOrNone = linksToMany(Pet, { computeVia() { return this.friend?.pets ?? []; } });
  @field priceOrNew = contains(Money, { computeVia() { return this.friend?.price ?? new Money(); } });
  @field returnsNone = linksToMany(Pet, {
    computeVia() { if (!this.friend) return []; return this.friend.pets; },
  });
  @field newPrice = contains(Money, {
    computeVia() { if (!this.friend) return; return new Money({ amount: 1 }); },
  });
  @field samePets = linksToMany(Pet, { computeVia() { return this.pets; } });
  @field samePrice = contains(Money, { computeVia() { return this.price; } });
  @field friendNote = contains(StringField, { computeVia() { return this.friend?.note; } });
  @field friendOfFriend = linksTo(() => Person, { computeVia() { return this.friend?.friend; } });
}
`,
      [`${REALM}pet.gts`]: `import { CardDef } from '@cardstack/base/card-api';
export class Pet extends CardDef {}
`,
      [`${REALM}money.gts`]: `import { FieldDef, contains, field } from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
export class Money extends FieldDef {
  @field amount = contains(NumberField);
}
`,
    });
    let person = report.definitions.find((d) => d.definition === 'Person')!;
    assert.deepEqual(
      person.fields.filter(({ outcome }) => outcome !== 'converted'),
      [],
      'every field converts',
    );
    assert.deepEqual(
      person.fields
        .filter(({ differsWhenEmpty }) => differsWhenEmpty.length > 0)
        .map(({ field, differsWhenEmpty }) => [field, differsWhenEmpty]),
      [
        ['friendPets', [{ kind: 'list' }]],
        ['friendTags', [{ kind: 'list' }]],
        ['friendPrice', [{ kind: 'compound' }]],
        ['returnsFirst', [{ kind: 'list' }]],
        ['words', [{ kind: 'list' }]],
        ['friendActive', [{ kind: 'boolean' }]],
        ['petNames', [{ kind: 'list' }]],
      ],
    );
    assert.deepEqual(
      report.unreadImports,
      [
        {
          module: `${REALM}person.gts`,
          specifier: '@cardstack/catalog/gone',
          why: 'missing',
        },
      ],
      'the type that hides whether a field is compound is reported',
    );
    let section = sectionsOf(realmReportMarkdown(report)).get(
      'Fields that become null when an input is empty',
    )!;
    let [, booleans, compounds, lists] = section.split('### ');
    let listed = (part: string) =>
      [...part.matchAll(/^- `Person\.(\w+)` in `person\.gts`$/gm)].map(
        ([, field]) => field,
      );
    assert.true(lists.includes('this.friend?.pets ?? []'), lists);
    assert.deepEqual(listed(lists).sort(), [
      'friendPets',
      'friendTags',
      'petNames',
      'returnsFirst',
      'words',
    ]);
    assert.true(compounds.includes('?? new Money()'), compounds);
    assert.deepEqual(listed(compounds), ['friendPrice']);
    assert.true(booleans.includes('?? false'), booleans);
    assert.deepEqual(listed(booleans), ['friendActive']);
  });

  test('comments a field whose class the class expression around it hides', async function (assert) {
    let { files, report } = await convert({
      [`${REALM}card.gts`]: `${IMPORTS}class Money extends FieldDef {}
export const Local = class Money extends CardDef {
  @field cost = contains(Money, { computeVia() { return new Money(); } });
};
`,
    });
    assert.deepEqual(
      report.definitions.map(({ outcome, fields }) => [outcome, fields]),
      [
        [
          'commented',
          [
            {
              field: 'cost',
              outcome: 'left',
              reasons: [{ code: 'class-name-hidden' }],
              inlined: [],
              differsWhenEmpty: [],
            },
          ],
        ],
      ],
    );
    assert.true(files[0]?.source.includes('class-name-hidden: '));
    assert.true(
      realmReportMarkdown(report).includes('### class-name-hidden\n'),
    );
  });

  test("leaves a field that reads a member that isn't a field", async function (assert) {
    let { files, report } = await convert({
      [`${REALM}part.gts`]: `import { CardDef, FieldDef, contains, field } from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
import StringField from '@cardstack/base/string';
export class Price extends FieldDef {
  @field amount = contains(StringField);
  get shown() { return '$' + this.amount; }
}
export class Part extends CardDef {
  @field name = contains(StringField);
  @field rank = contains(NumberField);
  @field price = contains(Price);
  get label(): string { return 'Part'; }
}
`,
      [`${REALM}kit.gts`]: `import { CardDef, contains, field, linksTo, linksToMany } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
import { Part } from './part';
const labelOf = (part: Part) => part.label;
export class Kit extends Part {
  static size = 1;
  declare owner: string;
  color = 'red';
  @field main = linksTo(() => Part);
  @field parts = linksToMany(() => Part);
  @field own = contains(StringField, { computeVia() { return this.badge; } });
  @field inherited = contains(StringField, { computeVia() { return this.label + ' kit'; } });
  @field property = contains(StringField, { computeVia() { return this.color; } });
  @field linked = contains(StringField, { computeVia() { return this.main?.price?.shown; } });
  @field listed = contains(StringField, { computeVia() { return this.parts.map((p) => p.label).join(); } });
  @field first = contains(StringField, { computeVia() { return this.parts[0]?.label; } });
  @field lowest = contains(StringField, { computeVia() { return [...this.parts].sort((a, b) => a.rank - b.rank)[0]?.label; } });
  @field firstName = contains(StringField, { computeVia() { return this.parts[0]?.name; } });
  @field helped = contains(StringField, { computeVia() { return labelOf(this.main); } });
  @field plain = contains(StringField, { computeVia() { return this.main?.price?.amount; } });
  @field length = contains(StringField, { computeVia() { return this.name.length; } });
  @field undeclared = contains(StringField, { computeVia() { return this.main?.weight; } });
  @field statics = contains(StringField, { computeVia() { return this.size ?? this.owner ?? this.tint; } });
  get badge() { return 'kit'; }
  set tint(value: string) {}
}
export class BigKit extends Kit {
  @field label = contains(StringField);
  @field big = contains(StringField, { computeVia() { return this.label; } });
  @field bigOwn = contains(StringField, { computeVia() { return this.badge; } });
}
`,
    });
    let outcomes = Object.fromEntries(
      report.definitions.flatMap(({ fields }) =>
        fields.map(({ field, outcome, reasons }) => [
          field,
          outcome === 'left' ? reasons.map(({ code }) => code).join() : outcome,
        ]),
      ),
    );
    let left = 'reads-getter';
    assert.deepEqual(outcomes, {
      // No base realm is read here, so what a link is to isn't known to be one.
      main: 'non-realm-definition',
      parts: 'non-realm-definition',
      own: left,
      inherited: left,
      property: left,
      linked: left,
      listed: left,
      first: left,
      lowest: left,
      firstName: 'converted',
      helped: left,
      plain: 'converted',
      length: 'converted',
      undeclared: 'converted',
      statics: 'converted',
      big: 'converted',
      bigOwn: left,
    });
    let kit = files.find(({ moduleURL }) => moduleURL === `${REALM}kit.gts`)!;
    assert.strictEqual(kit.source.split('reads-getter: ').length - 1, 9);
    assert.true(realmReportMarkdown(report).includes('### reads-getter\n'));
  });

  test('counts the comments it leaves, not the fields or the reasons', async function (assert) {
    let { files, report } = await convert({
      [`${REALM}rates.gts`]: `${IMPORTS}
const now = () => Date.now();

export class Rate extends CardDef {
  @field a = contains(StringField, { computeVia() { return now(); } });
  @field b = contains(StringField, { computeVia() { return now(); } });
  @field c = contains(StringField, { computeVia() { return now(); } });
  @field d = contains(StringField, { computeVia() { return Date.now() + Math.random(); } });
}
`,
    });

    assert.strictEqual(report.summary.comments, 2);
    assert.strictEqual(
      files[0].source.match(/@boxel-codemod/g)!.length,
      2,
      'one on the function, and one on the field with two reasons',
    );
  });

  test('replaces the comments of an earlier run', async function (assert) {
    let first = await convert(GARDEN);
    let files = withChanges(GARDEN, first);
    let bed = `${REALM}bed.gts`;
    files[bed] = files[bed].replaceAll('Date.now()', 'this.name');
    let { files: changed, report } = await convert(files);
    let output = changed.find(({ moduleURL }) => moduleURL === bed)!.source;
    assert.false(output.includes('reads-clock'), output);
    assert.true(output.includes('non-literal-display-name'), output);
    assert.strictEqual(
      report.files.find(({ module }) => module === bed)!.contentHash,
      computeContentHash(files[bed]),
      'the hash is of the file with its comments',
    );
  });

  test('a listed file that is gone is skipped', async function (assert) {
    let gone = `${REALM}gone.gts`;
    let { files, report } = await convert(
      {},
      { modules: [gone], lookupModule: async () => 'missing' },
    );
    assert.deepEqual(files, []);
    assert.deepEqual(report.skipped, [{ module: gone, why: 'missing' }]);
  });

  test('the Markdown says what to change, and what is left for another reason', async function (assert) {
    let { report } = await convert(GARDEN);
    let markdown = realmReportMarkdown(report);
    let sections = sectionsOf(markdown);
    let toChange = sections.get('What you need to change')!;
    assert.true(toChange.includes('### reads-clock\n'), markdown);
    assert.true(toChange.includes('- `Bed.age` in `bed.gts`\n- `Pot.made`'));
    assert.true(
      toChange.includes('- `Bed.sign` in `bed.gts`, because of `text.ts`'),
    );
    assert.true(toChange.includes('- `wrapped.ts`'));
    assert.false(toChange.includes('Price'));
    let elsewhere = sections.get(
      'Left because of something outside the converted files',
    )!;
    assert.true(elsewhere.includes('- `Price.shown` in `price.gts`'));
    assert.true(
      sections.get('Files left alone')!.includes('- `broken.gts`: syntax'),
    );
  });

  test('lists the definitions Node rejects, and those that need one it does', async function (assert) {
    let files: Files = {
      [`${REALM}plant.gts`]: `${IMPORTS}import { now, money } from '@cardstack/catalog/shared';
import { linksTo } from '@cardstack/base/card-api';
import { Gone } from './gone';
import { Outside } from 'https://cdn.example/outside';

export class Seed extends FieldDef {
  @field made = contains(StringField, { computeVia() { return Date.now(); } });
}
export class Plant extends CardDef {
  @field age = contains(StringField, { computeVia() { return Date.now(); } });
}
export class Fern extends Plant {
  @field copy = contains(StringField, { computeVia() { return this.id; } });
}
export class Moss extends Plant {}
export class Stone extends Plant {
  @field age = contains(StringField);
}
export class Packet extends CardDef {
  @field seed = contains(Seed);
}
export class Label extends CardDef {
  @field plant = linksTo(Plant);
}
export class Leaf extends Outside {
  @field age = contains(StringField, { computeVia() { return Date.now(); } });
}
export class Tag extends CardDef {
  @field leaf = linksTo(Leaf);
}
export class Shelf extends CardDef {
  @field packet = linksTo(Packet);
}
export class Shop extends CardDef {
  @field packet = linksTo(Packet, { searchable: true });
}
export class Till extends CardDef {
  @field packet = linksTo(Packet);
  @field name = contains(StringField, { computeVia() { return this.packet?.cardTitle; } });
}
export class Lost extends Gone {
  @field name = contains(StringField);
}
export class Command extends Gone {
  run() {}
}
export class Clock extends CardDef {
  @field time = contains(StringField, { computeVia() { return now(); } });
}
export class Price extends CardDef {
  @field shown = contains(StringField, { computeVia() { return money(this.id); } });
}
`,
      [`${SHARED}shared.ts`]: `export const now = () => Date.now();
export const money = (n: string) => n ?? '0';
`,
    };
    let { report } = await convertWithBase(files);

    let own = { module: `${REALM}plant.gts`, realm: REALM };
    assert.deepEqual(
      report.stopsWorking?.map(({ definition, because }) => [
        definition,
        because,
      ]),
      [
        ['Seed', [own]],
        ['Plant', [own]],
        ['Fern', [own]],
        ['Moss', [own]],
        ['Packet', [own]],
        ['Leaf', [own]],
        ['Tag', [own]],
        ['Shop', [own]],
        ['Till', [own]],
        ['Lost', [{ module: `${REALM}gone`, realm: REALM }]],
        ['Clock', [{ module: `${SHARED}shared.ts`, realm: SHARED }]],
      ],
    );
    assert.deepEqual(
      report.files.map(({ module }) => module),
      [`${SHARED}shared.ts`, `${REALM}plant.gts`],
      'the base realm is not part of the conversion',
    );
  });
});
