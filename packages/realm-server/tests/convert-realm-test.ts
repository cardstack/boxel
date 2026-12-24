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

const REALM = 'https://realm.example/garden/';
const SHARED = '@cardstack/catalog/';

type Files = Record<string, string>;

// Converts the `REALM` files of `files`, which are given by URL. Each lookup
// takes its own time, so the modules arrive in no fixed order.
async function convert(files: Files, options: Partial<RealmToConvert> = {}) {
  return await convertRealm({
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
    ...options,
  });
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
          'non-literal-display-name': 1,
          'reads-clock': 2,
          'realm-not-writable': 1,
        },
      },
      definitions: [
        {
          module: `${REALM}bed.gts`,
          definition: 'Bed',
          outcome: 'partly-converted',
          fields: [
            { field: 'place', outcome: 'converted', reasons: [] },
            {
              field: 'sign',
              outcome: 'left',
              reasons: [{ code: 'method-call', module: `${REALM}text.ts` }],
            },
            {
              field: 'age',
              outcome: 'left',
              reasons: [{ code: 'reads-clock' }],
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
            },
          ],
          reasons: [],
        },
        {
          module: `${REALM}plant.gts`,
          definition: 'Plant',
          outcome: 'converted',
          fields: [
            { field: 'title', outcome: 'converted', reasons: [] },
            { field: 'copy', outcome: 'converted', reasons: [] },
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
                { code: 'realm-not-writable', module: `${SHARED}money.ts` },
              ],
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
            },
          ],
          reasons: [],
        },
      ],
      outsideDefinitions: [
        { module: `${REALM}wrapped.ts`, code: 'platform-name-not-static' },
      ],
      skipped: [{ module: `${REALM}broken.gts`, why: 'parse-error', line: 5 }],
      convertFirst: [{ realm: SHARED, modules: [`${SHARED}money.ts`] }],
      missingImports: [
        {
          module: `${REALM}price.gts`,
          specifier: '@cardstack/catalog/gone',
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
        changed,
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
      sourceOf('price.gts').includes('realm-not-writable'),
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
    assert.deepEqual(first.report.convertFirst, [
      { realm: SHARED, modules: [`${SHARED}money.ts`] },
    ]);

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
    let again = await convert(withChanges(files, first));
    assert.deepEqual(again.files, []);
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
    let sections = new Map(
      markdown
        .split(/^## /m)
        .slice(1)
        .map((section) => {
          let [title, ...body] = section.split('\n');
          return [title, body.join('\n')];
        }),
    );
    let toChange = sections.get('What you need to change')!;
    assert.true(toChange.includes('### reads-clock\n'), markdown);
    assert.true(toChange.includes('- `Bed.age` in `bed.gts`\n- `Pot.made`'));
    assert.true(
      toChange.includes('- `Bed.sign` in `bed.gts`, because of `text.ts`'),
    );
    assert.true(toChange.includes('- `wrapped.ts`'));
    assert.false(toChange.includes('Price'));
    let elsewhere = sections.get(
      'Left because of something outside this workspace',
    )!;
    assert.true(elsewhere.includes('- `Price.shown` in `price.gts`'));
    assert.true(
      sections.get('Files left alone')!.includes('- `broken.gts`: syntax'),
    );
  });
});
