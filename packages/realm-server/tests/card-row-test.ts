import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
  rri,
  type LooseCardResource,
  type SingleCardDocument,
} from '@cardstack/runtime-common';
import { resolveDefinition } from '@cardstack/runtime-common/definition-resolver/resolve';
import {
  compareIndexResults,
  type ComparedCardResult,
} from '@cardstack/runtime-common/index-runner/compare-index-results';
import {
  computeCardRow,
  type CardRowInput,
} from '@cardstack/runtime-common/node-indexer/card-row';
import { readStoredFields } from '@cardstack/runtime-common/node-indexer/stored-fields';
import type { PgAdapter } from '@cardstack/postgres';
import { contextFor } from './helpers/definition-resolver.ts';
import { setupPermissionedRealmCached } from './helpers/index.ts';

const REALM = 'http://127.0.0.1:4463/card-row/';

const MODULES: Record<string, string> = {
  'fields.gts': `
import { FieldDef, StringField, field, contains, containsMany, linksTo, linksToMany, primitive } from '@cardstack/base/card-api';
import { fieldSerializer } from '@cardstack/runtime-common';
import BooleanField from '@cardstack/base/boolean';
import NumberField from '@cardstack/base/number';
import { Person } from './person';

// Primitives a realm declares: with a serializer, without one, and with the
// serializer of a base field it doesn't extend.
export class DayField extends FieldDef {
  static [primitive]: string;
  static [fieldSerializer] = 'date' as const;
}
export class RawField extends FieldDef {
  static [primitive]: unknown;
}
export class SwitchField extends FieldDef {
  static [primitive]: boolean;
  static [fieldSerializer] = 'boolean' as const;
}
export class LoudField extends StringField {
  static displayName = 'Loud';
}

export class Money extends FieldDef {
  static displayName = 'Money';
  @field amount = contains(NumberField);
  @field currency = contains(StringField);
}
export class TaxedMoney extends Money {
  @field rate = contains(NumberField);
  @field exempt = contains(BooleanField);
  @field collector = linksTo(() => Person);
}
export class Line extends FieldDef {
  @field label = contains(StringField);
  @field price = contains(Money);
  @field tags = containsMany(StringField);
  @field buyer = linksTo(() => Person);
  @field reviewers = linksToMany(() => Person);
}
export class LongLine extends Line {
  @field detail = contains(StringField);
}
`,
  'person.gts': `
import { CardDef, StringField, field, contains } from '@cardstack/base/card-api';
export class Person extends CardDef {
  static displayName = 'Person';
  @field nick = contains(StringField);
}
`,
  'order.gts': `
import { CardDef, FieldDef, StringField, field, contains, containsMany, linksTo, linksToMany } from '@cardstack/base/card-api';
import { CodeRefField } from './refs';
import { AbsoluteCodeRefField } from '@cardstack/base/code-ref';
import { JsonField } from '@cardstack/base/json-field';
import { RichMarkdownField } from '@cardstack/base/rich-markdown';
import BigIntegerField from '@cardstack/base/big-integer';
import BooleanField from '@cardstack/base/boolean';
import DateField from '@cardstack/base/date';
import DateTimeField from '@cardstack/base/datetime';
import EmailField from '@cardstack/base/email';
import EthereumAddressField from '@cardstack/base/ethereum-address';
import NumberField from '@cardstack/base/number';
import PathSpecifierField from '@cardstack/base/path-specifier';
import PhoneNumberField from '@cardstack/base/phone-number';
import { DayField, Line, Money, RawField, SwitchField } from './fields';
import { Person } from './person';

class Address extends FieldDef {
  @field street = contains(StringField);
  @field resident = linksTo(() => Person);
  @field homeOwned = contains(BooleanField);
}
export class Document extends CardDef {
  static displayName = 'Document';
  @field title = contains(StringField);
}
export class Order extends Document {
  @field day = contains(DayField);
  @field days = containsMany(DayField);
  @field raw = contains(RawField);
  @field on = contains(SwitchField);
  @field count = contains(NumberField);
  @field counts = containsMany(NumberField);
  @field big = contains(BigIntegerField);
  @field paid = contains(BooleanField);
  @field due = contains(DateField);
  @field at = contains(DateTimeField);
  @field email = contains(EmailField);
  @field phone = contains(PhoneNumberField);
  @field wallet = contains(EthereumAddressField);
  @field wallets = containsMany(EthereumAddressField);
  @field ref = contains(CodeRefField);
  @field absoluteRef = contains(AbsoluteCodeRefField);
  @field json = contains(JsonField);
  @field paths = contains(PathSpecifierField);
  @field body = contains(RichMarkdownField);
  @field names = containsMany(StringField);
  @field shipTo = contains(Address);
  @field billTo = contains(Address);
  @field price = contains(Money);
  @field lines = containsMany(Line);
  @field customer = linksTo(() => Person);
  @field backup = linksTo(() => Person);
  @field watchers = linksToMany(() => Person);
  @field fans = linksToMany(() => Person);
  @field similar = linksToMany(() => Person, { query: { filter: { eq: { nick: '$this.title' } } } });
}
`,
  'refs.gts': `
export { default as CodeRefField } from '@cardstack/base/code-ref';
`,
  // Two private ancestors, one shared with another card.
  'report.gts': `
import { CardDef } from '@cardstack/base/card-api';
class Sheet extends CardDef {}
class Paper extends Sheet {}
export class Memo extends Paper {}
export class Report extends Paper {
  static displayName = 'Quarterly Report';
}
`,
  'unnamed.gts': `
import { CardDef, StringField, field, contains } from '@cardstack/base/card-api';
class Inner extends CardDef {
  @field word = contains(StringField);
}
export { Inner as Outer };
export default class extends CardDef {
  @field word = contains(StringField);
}
`,
};

function card(
  module: string,
  name: string,
  attributes: Record<string, unknown> = {},
  relationships?: Record<string, unknown>,
  fields?: Record<string, unknown>,
): { data: LooseCardResource } {
  return {
    data: {
      type: 'card',
      attributes,
      ...(relationships ? { relationships } : {}),
      meta: { adoptsFrom: { module, name }, ...(fields ? { fields } : {}) },
    },
  } as { data: LooseCardResource };
}

const link = (self: string | null) => ({ links: { self } });
const typed = (name: string, module = '../fields') => ({
  adoptsFrom: { module, name },
});

const ORDER_FIELDS = [
  ...['day', 'days', 'raw', 'on', 'count', 'counts', 'big', 'paid', 'due'],
  ...['at', 'email', 'phone', 'wallet', 'wallets', 'ref', 'absoluteRef'],
  ...['json', 'paths', 'body', 'names', 'shipTo', 'price', 'lines', 'title'],
];

const CARDS: Record<string, { data: LooseCardResource }> = {
  'people/ann.json': card('../person', 'Person', { nick: 'Ann' }),
  'people/bob.json': card(`${REALM}person`, 'Person', { nick: 'Bob' }),
  'orders/full.json': card(
    '../order',
    'Order',
    {
      title: ' Full ',
      notAField: 'dropped',
      day: '2024-02-29',
      days: ['2024-03-02', null, '2024-03-01'],
      raw: { any: ['thing', null, 1] },
      on: 'yes',
      count: '12.50',
      counts: [3, 'not a number', 1, null],
      big: '90071992547409931',
      paid: true,
      due: '2024-12-31',
      at: '2024-05-06T07:08:09.123Z',
      email: ' ann@example.com ',
      phone: '+1 415 555 2671',
      wallet: '0x5AEDA56215b167893e80B4fE645BA6d5Bab767DE',
      wallets: ['0x5AEDA56215b167893e80B4fE645BA6d5Bab767DE', '', 'bad'],
      ref: { module: '../person', name: 'Person' },
      absoluteRef: { module: '../person', name: 'Person' },
      json: { a: null, b: [1, { c: 2 }] },
      paths: ['b/', 'a/'],
      body: 'plain text',
      names: ['z', 'a', null, 'm'],
      shipTo: { street: '1 Main', unknown: 1, homeOwned: null },
      price: { amount: 5 },
      lines: [
        { label: 'second', price: { amount: 2 }, tags: ['x', 'b'] },
        { label: 'first', tags: null },
        null,
      ],
      cardInfo: { name: 'Named', summary: null },
    },
    {
      customer: link('../people/ann'),
      backup: link(null),
      // Renumbered in the order the file has them.
      'watchers.7': link(`${REALM}people/bob`),
      'watchers.2': link('../people/ann'),
      'watchers.4': link(null),
      fans: link(null),
      'shipTo.resident': link('../people/bob'),
      'lines.0.buyer': link('../people/ann'),
      'lines.1.buyer': link(null),
      'lines.1.reviewers.0': link('../people/bob'),
      'lines.1.reviewers.1': link('../people/ann'),
      'cardInfo.theme': link('@cardstack/base/Theme/none'),
      similar: link(null),
    },
  ),
  // Every field missing, and every field null.
  'orders/absent.json': card('../order', 'Order'),
  'orders/null.json': card(
    '../order',
    'Order',
    Object.fromEntries(ORDER_FIELDS.map((name) => [name, null])),
  ),
  'orders/links.json': card(
    '@cardstack/base/card-api',
    'CardDef',
    { cardInfo: {} },
    {
      'cardInfo.theme': link('https://elsewhere.test/themes/none'),
    },
  ),
  'orders/subtypes.json': card(
    '../order',
    'Order',
    {
      title: 'loud',
      names: ['a', 'b'],
      count: 1,
      price: { amount: 5, rate: 0.2, currency: 'EUR' },
      lines: [
        { label: 'long', detail: 'd', price: { amount: 1, rate: 2 } },
        { label: 'short', price: { amount: 3 } },
      ],
    },
    {
      'price.collector': link('../people/ann'),
      'lines.0.price.collector': link('../people/bob'),
    },
    {
      title: typed('LoudField'),
      'names.1': typed('LoudField'),
      // Not a subtype of the field's own type.
      count: typed('LoudField'),
      price: typed('TaxedMoney', `${REALM}fields`),
      lines: [
        {
          ...typed('LongLine'),
          // A primitive inside a compound value keeps its declared type.
          fields: { price: typed('TaxedMoney'), label: typed('LoudField') },
        },
        { fields: { price: typed('Money') } },
      ],
    },
  ),
  // A subtype named where it is the declared type already.
  'orders/same-type.json': card(
    '../order.gts',
    'Order',
    { price: { amount: 5 }, lines: [{ label: 'a' }] },
    undefined,
    { price: typed('Money'), lines: [typed('Line')] },
  ),
  // Compound values that aren't objects.
  'orders/misshapen.json': card('../order', 'Order', {
    price: 'five',
    lines: [7],
  }),
  'reports/memo.json': card('../report', 'Memo'),
  'reports/report.json': card('../report', 'Report'),
  'named/outer.json': card('../unnamed', 'Outer', { word: 'w' }),
  'named/default.json': card('../unnamed', 'default', { word: 'w' }),
};

function inputFor(
  file: string,
  { data } = CARDS[file],
  modules = MODULES,
): CardRowInput {
  let context = contextFor(REALM, modules);
  return {
    id: rri(REALM + file.replace(/\.json$/, '')),
    realmURL: new URL(REALM),
    resource: data,
    async lookupDefinition(codeRef) {
      let entry = await resolveDefinition(codeRef, context);
      if (!entry || 'error' in entry) {
        throw new Error(
          entry?.error.message ?? `no definition ${JSON.stringify(codeRef)}`,
        );
      }
      if (entry.definition.translation.status === 'rejected') {
        throw new Error(`rejected: ${JSON.stringify(entry.definition)}`);
      }
      return entry.definition;
    },
  };
}

// The computed fields of `CardDef` and of `RichMarkdownField`, the type of
// `body`, which the row doesn't have. The fixture reaches no others.
const BODY_COMPUTEDS = ['cardReferenceUrls', 'fileReferenceUrls'];
const CARD_DEF_COMPUTEDS = [
  'cardTitle',
  'cardDescription',
  'cardThumbnailURL',
  'cardTheme',
];

module(basename(import.meta.filename), function () {
  test('keeps a field the file omits apart from one it holds null for', async function (assert) {
    let absent = await readStoredFields(
      CARDS['orders/absent.json'].data,
      inputFor('orders/absent.json'),
    );
    let explicit = await readStoredFields(
      CARDS['orders/null.json'].data,
      inputFor('orders/null.json'),
    );
    assert.false(absent.values.has('count'));
    assert.deepEqual(explicit.values.get('count'), {
      kind: 'primitive',
      value: null,
    });
    assert.deepEqual(absent.values.get('names'), {
      kind: 'primitives',
      values: [],
    });
    assert.deepEqual(explicit.values.get('names'), {
      kind: 'primitives',
      values: null,
    });
  });

  test('names every type a card adopts from, one its module does not export included', async function (assert) {
    let { types, displayNames } = await computeCardRow(
      inputFor('a.json', card('./report', 'Report'), {
        'report.gts': `
import { CardDef } from '@cardstack/base/card-api';
class Paper extends CardDef {}
export class Report extends Paper {
  static displayName = 'Quarterly Report';
}
`,
      }),
    );
    assert.deepEqual(types, [
      `${REALM}report/Report`,
      `${REALM}report/Report/ancestor`,
      '@cardstack/base/card-api/CardDef',
      '@cardstack/base/card-api/BaseDef',
    ]);
    assert.deepEqual(displayNames, ['Quarterly Report', 'Paper', 'Card']);
  });

  test('names a type by its own module, however the file reaches it', async function (assert) {
    let { serialized, types } = await computeCardRow(
      inputFor(
        'a.json',
        {
          data: {
            type: 'card',
            meta: {
              adoptsFrom: {
                type: 'ancestorOf',
                card: { module: rri('./again.gts'), name: 'Again' },
              },
            },
          },
        },
        {
          'again.gts': `export { Report as Again } from './report';`,
          'report.gts': `
import { CardDef } from '@cardstack/base/card-api';
class Paper extends CardDef {}
export class Report extends Paper {}
`,
        },
      ),
    );
    assert.strictEqual(types[0], `${REALM}report/Report/ancestor`);
    assert.deepEqual(serialized.data.meta.adoptsFrom, {
      type: 'ancestorOf',
      card: { module: rri('./report'), name: 'Report' },
    });
  });

  // The file's spelling, which is what the browser stores for a link it didn't
  // load. For one it loaded, the browser stores the target's own id, so
  // `../themes/dark` would be `@cardstack/catalog/themes/dark`.
  test('spells links from a card in a realm with a prefix as its file does', async function (assert) {
    let themeOf = async (reference: string) => {
      let { serialized } = await computeCardRow({
        ...inputFor(
          'a.json',
          card(
            '@cardstack/base/card-api',
            'CardDef',
            { cardInfo: {} },
            { 'cardInfo.theme': link(reference) },
          ),
        ),
        id: rri('@cardstack/catalog/cards/one'),
        realmURL: new URL('https://catalog.test/catalog/'),
      });
      return serialized.data.relationships?.['cardInfo.theme'];
    };
    for (let [reference, spelled] of [
      ['../themes/dark', '../themes/dark'],
      ['./dark', './dark'],
      ['@cardstack/base/Theme/dark', '@cardstack/base/Theme/dark'],
      ['@cardstack/catalog/themes/dark', '@cardstack/catalog/themes/dark'],
      ['https://elsewhere.test/dark', 'https://elsewhere.test/dark'],
    ]) {
      assert.deepEqual(await themeOf(reference), link(spelled), reference);
    }
  });

  test('throws for a value the card could not be hydrated with', async function (assert) {
    let order = (...args: any[]) =>
      computeCardRow(
        inputFor('orders/bad.json', card('../order', 'Order', ...args)),
      );
    await assert.rejects(order({ names: 'one' }), /Expected array.* names/);
    await assert.rejects(order({ customer: 'ann' }), /'customer'/);
    await assert.rejects(order({ due: 'soon' }), RangeError);
    await assert.rejects(
      order({ price: {} }, undefined, { price: typed('Line') }),
      /'price' holds a .*Line, which is not a .*Money/,
    );
    await assert.rejects(
      order({ lines: [] }, undefined, { lines: [typed('Missing')] }),
      /does not export Missing/,
      'a type past the end of its list',
    );
    await assert.rejects(
      order({ shipTo: {} }, undefined, { shipTo: typed('Money') }),
      /cannot tell whether .*Money/,
      'a type for a field whose own is not exported',
    );
    await assert.rejects(
      computeCardRow(inputFor('order1.json', card('order', 'Order'))),
      /bare package specifier "order"/,
    );
    await assert.rejects(
      computeCardRow(
        inputFor('a.json', card('./loop', 'Loop'), {
          'loop.gts': `
import { CardDef, FieldDef, field, contains } from '@cardstack/base/card-api';
import { Tie } from './tie';
export class Knot extends FieldDef {
  @field tie = contains(Tie);
}
export class Loop extends CardDef {
  @field knot = contains(Knot);
}
`,
          'tie.gts': `
import { FieldDef, field, contains } from '@cardstack/base/card-api';
import { Knot } from './loop';
export class Tie extends FieldDef {
  @field knot = contains(Knot);
}
`,
        }),
      ),
      /contains its own type/,
    );
  });

  module('parity with the row a tab builds', function (hooks) {
    let dbAdapter: PgAdapter;

    setupPermissionedRealmCached(hooks, {
      realmURL: new URL(REALM),
      permissions: { '*': ['read'] },
      fileSystem: {
        ...MODULES,
        ...(CARDS as Record<string, any>),
      },
      onRealmSetup(args) {
        dbAdapter = args.dbAdapter;
      },
    });

    test('every card in a fixture realm', async function (assert) {
      let rows = (await dbAdapter.execute(
        `SELECT url, pristine_doc, types, display_names, error_doc
         FROM boxel_index WHERE realm_url = $1 AND type = 'instance'`,
        { bind: [REALM] },
      )) as unknown as {
        url: string;
        pristine_doc: SingleCardDocument['data'];
        types: string[];
        display_names: string[];
        error_doc: { message?: string } | null;
      }[];
      for (let file of Object.keys(CARDS)) {
        let row = rows.find(({ url }) => url === REALM + file);
        if (!row || row.error_doc) {
          assert.ok(false, `${file}: ${JSON.stringify(row?.error_doc)}`);
          continue;
        }
        let { attributes, relationships, meta, ...rest } = row.pristine_doc;
        // The indexer adds these to every producer's document.
        let {
          lastModified: _lastModified,
          resourceCreatedAt: _resourceCreatedAt,
          ...producedMeta
        } = meta as unknown as Record<string, unknown>;
        let without = (computeds: string[], entries: object = {}) =>
          Object.fromEntries(
            Object.entries(entries).filter(
              ([name]) => !computeds.includes(name),
            ),
          );
        let storedAttributes = without(CARD_DEF_COMPUTEDS, attributes);
        if (storedAttributes.body) {
          storedAttributes.body = without(
            BODY_COMPUTEDS,
            storedAttributes.body,
          );
        }
        let links = without(CARD_DEF_COMPUTEDS, relationships);
        // Only what this row holds is compared.
        let result = (
          serialized: unknown,
          types: string[],
          displayNames: string[],
        ): ComparedCardResult => ({
          kind: 'card',
          sourceContentHash: 'same',
          serialized,
          types,
          displayNames,
          searchDoc: {},
          deps: [],
          brokenLinks: [],
        });
        let node = await computeCardRow(inputFor(file));
        let browser = {
          data: {
            ...rest,
            attributes: storedAttributes,
            ...(Object.keys(links).length ? { relationships: links } : {}),
            meta: producedMeta,
          },
        };
        let comparison = compareIndexResults(
          result(browser, row.types, row.display_names),
          result(node.serialized, node.types, node.displayNames),
          {
            staticImportGraph: new Set(),
            isSchemaModule: () => false,
            isModule: () => false,
          },
        );
        assert.deepEqual(
          comparison,
          { verdict: 'match', differences: [] },
          file,
        );
        if (comparison.verdict !== 'match') {
          assert.deepEqual(node.serialized as unknown, browser, file);
          assert.deepEqual(node.types, row.types, file);
          assert.deepEqual(node.displayNames, row.display_names, file);
        }
      }
    });
  });
});
