import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
  rri,
  type CodeRef,
  type LooseCardResource,
  type SingleCardDocument,
} from '@cardstack/runtime-common';
import { resolveDefinition } from '@cardstack/runtime-common/definition-resolver/resolve';
import {
  compareIndexResults,
  type ComparedCardResult,
} from '@cardstack/runtime-common/index-runner/compare-index-results';
import { parseModuleIR } from '@cardstack/runtime-common/module-ir/parse';
import {
  computeCardDeps,
  ModuleGraph,
  staticImportGraph,
  type CardSource,
  type KnownSchemas,
  type LinkedRead,
} from '@cardstack/runtime-common/node-indexer/index-deps';
import { transpileJS } from '@cardstack/runtime-common/transpile';
import type { ModuleSource } from '@cardstack/runtime-common/translator/helpers';
import type { PgAdapter } from '@cardstack/postgres';
import { contextFor } from './helpers/definition-resolver.ts';
import { setupPermissionedRealmCached } from './helpers/index.ts';

const REALM = 'http://127.0.0.1:4463/index-deps/';
const ICONS_URL = process.env.ICONS_URL ?? 'http://localhost:4206';
const CARD_API = '@cardstack/base/card-api';
const SEARCHABLE = '@cardstack/base/searchable';

const MODULES: Record<string, string> = {
  'person.gts': `
import { CardDef, Component, StringField, field, contains, linksTo } from '@cardstack/base/card-api';
import { Avatar } from './avatar';
import { City } from './city';
export class Person extends CardDef {
  @field nick = contains(StringField);
  @field city = linksTo(() => City);
  static embedded = class Embedded extends Component<typeof this> {
    <template><Avatar @name={{@model.nick}} /></template>
  };
}
`,
  // A subtype that only a card's file names.
  'employee.gts': `
import { StringField, field, contains, Component } from '@cardstack/base/card-api';
import { Person } from './person';
import { Badge } from './badge';
export class Employee extends Person {
  @field role = contains(StringField);
  static embedded = class Embedded extends Component<typeof this> {
    <template><Badge /></template>
  };
}
`,
  // Its formula reads the mayor's city, which can be the city itself.
  'city.gts': `
import { CardDef, StringField, field, contains, linksTo } from '@cardstack/base/card-api';
import { bxl, jq } from '@cardstack/bxl';
import { Person } from './person';
export class City extends CardDef {
  @field label = contains(StringField);
  @field mayor = linksTo(() => Person);
  @field mayorCity = contains(StringField, { computeVia: bxl(jq\`.mayor.city.label\`) });
}
`,
  'badge.gts': `export const Badge = <template><b>badge</b></template>;`,
  'avatar.gts': `
import GlimmerComponent from '@glimmer/component';
import UserIcon from '@cardstack/boxel-icons/user';
import { eq } from '@cardstack/boxel-ui/helpers';
import { on } from '@ember/modifier';
import { shade } from './palette';
export class Avatar extends GlimmerComponent<{ Args: { name?: string } }> {
  click = async () => { await import('./lazy'); };
  <template>
    <span class={{shade}} {{on 'click' this.click}}><UserIcon />{{if (eq @name 'Ann') 'A'}}</span>
    <style scoped>span { color: red; }</style>
  </template>
}
`,
  'palette.ts': `
import './setup';
export const shade = 'dark';
`,
  'setup.ts': `export {};`,
  'lazy.ts': `export const lazy = true;`,
  'money.ts': `
import { fx } from '@cardstack/bxl';
export const netOf = fx\`def netOf(amount; pct): amount - amount * pct / 100;\`;
`,
  'fields.gts': `
import { FieldDef, field, contains } from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
export class Price extends FieldDef {
  @field amount = contains(NumberField);
}
`,
  // A subtype that only a card's file names.
  'taxed-price.gts': `
import { field, contains } from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
import { Price } from './fields';
import { rateLabel } from './rate-label';
export class TaxedPrice extends Price {
  @field rate = contains(NumberField);
  label = rateLabel;
}
`,
  'rate-label.ts': `export const rateLabel = 'rate';`,
  'index.ts': `
export { Price } from './fields';
export { netOf } from './money';
`,
  'order-icon.gts': `export const OrderIcon = <template><svg viewBox="0 0 1 1"><path d="M0 0h1v1z" /></svg></template>;`,
  'document.gts': `
import { CardDef, StringField, field, contains } from '@cardstack/base/card-api';
export class Document extends CardDef {
  @field title = contains(StringField);
}
`,
  'order.gts': `
import { StringField, field, contains, linksTo, linksToMany } from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
import { bxl, jq } from '@cardstack/bxl';
import { Document } from './document';
import { Person } from './person';
import { Price, netOf } from './index';
import { FileDef } from '@cardstack/base/file-api';
import { OrderIcon } from './order-icon';
import { Badge } from './badge';
export class Order extends Document {
  static icon = OrderIcon;
  @field receipt = linksTo(() => FileDef, { searchable: true });
  @field subtotal = contains(NumberField);
  @field price = contains(Price);
  @field total = contains(NumberField, { computeVia: bxl.with({ netOf })\`netOf(Subtotal; 10)\` });
  @field customer = linksTo(() => Person, { searchable: ['city'] });
  @field watchers = linksToMany(() => Person, { searchable: true });
  @field seller = linksTo(() => Person);
  @field sellerNick = contains(StringField, { computeVia: bxl(jq\`.seller.nick\`) });
  @field sellerCity = contains(StringField, { computeVia: bxl(jq\`.seller.city.label\`) });
  @field unread = linksTo(() => Person);
  static badge = Badge;
}
`,
};

function card(
  module: string,
  name: string,
  attributes: Record<string, unknown> = {},
  links: Record<string, string> = {},
  fields?: Record<string, unknown>,
): { data: LooseCardResource } {
  return {
    data: {
      type: 'card',
      attributes,
      relationships: Object.fromEntries(
        Object.entries(links).map(([field, self]) => [
          field,
          { links: { self } },
        ]),
      ),
      meta: { adoptsFrom: { module, name }, ...(fields ? { fields } : {}) },
    },
  } as { data: LooseCardResource };
}

const CARDS: Record<string, { data: LooseCardResource }> = {
  'people/ann.json': card(
    '../person',
    'Person',
    { nick: 'Ann' },
    { city: '../cities/nyc' },
  ),
  'people/bob.json': card(
    '../person',
    'Person',
    { nick: 'Bob' },
    { city: '../cities/rome' },
  ),
  'people/eve.json': card('../employee', 'Employee', { nick: 'Eve' }),
  // Ann's city, whose mayor is Ann.
  'cities/nyc.json': card(
    '../city',
    'City',
    { label: 'NYC' },
    { mayor: '../people/ann' },
  ),
  'cities/rome.json': card('../city', 'City', { label: 'Rome' }),
  'orders/bare.json': card('../order', 'Order', { title: 'bare' }),
  'orders/linked.json': card(
    '../order',
    'Order',
    { subtotal: 10 },
    { customer: '../people/ann', seller: '../people/bob' },
  ),
  'orders/subtypes.json': card(
    '../order',
    'Order',
    { price: { amount: 1, rate: 2 } },
    { customer: '../people/eve' },
    { price: { adoptsFrom: { module: '../taxed-price', name: 'TaxedPrice' } } },
  ),
  'orders/dangling.json': card(
    '../order',
    'Order',
    {},
    { customer: '../people/none', seller: '../people/gone' },
  ),
  'orders/watched.json': card(
    '../order',
    'Order',
    {},
    { 'watchers.0': '../people/ann', 'watchers.1': '../people/none' },
  ),
  'orders/filed.json': card(
    '../order',
    'Order',
    {},
    { receipt: '../files/receipt.txt' },
  ),
  'orders/unfiled.json': card(
    '../order',
    'Order',
    {},
    { receipt: '../files/none.txt' },
  ),
  'orders/unread.json': card(
    '../order',
    'Order',
    {},
    { unread: '../people/ann' },
  ),
  'plain.json': card(CARD_API, 'CardDef', { cardInfo: { name: 'Plain' } }),
};

// The links each card's searchable routes and formulas read.
const READS: Record<string, string[]> = {
  // The mayor of Ann's city is Ann, so the city reads itself through her.
  'cities/nyc.json': ['people/ann', 'cities/nyc'],
  // The route reads Ann's city, and the formula Bob's.
  'orders/linked.json': [
    'people/ann',
    'cities/nyc',
    'people/bob',
    'cities/rome',
  ],
  'orders/subtypes.json': ['people/eve'],
  'orders/dangling.json': ['people/none', 'people/gone'],
  'orders/watched.json': ['people/ann', 'people/none'],
  'orders/filed.json': ['files/receipt.txt'],
  'orders/unfiled.json': ['files/none.txt'],
};

const FILES: Record<string, string> = { 'files/receipt.txt': 'paid' };

function graphOf(modules: Record<string, string>): ModuleGraph {
  return new ModuleGraph({
    ...contextFor(REALM, modules),
    iconsURL: ICONS_URL,
  });
}

function sourceOf(
  id: string,
  { data }: { data: LooseCardResource },
  modules = MODULES,
): CardSource {
  let context = contextFor(REALM, modules);
  return {
    id: rri(REALM + id),
    resource: data,
    async lookupDefinition(codeRef) {
      let entry = await resolveDefinition(codeRef, context);
      if (!entry || 'error' in entry) {
        throw new Error(
          entry?.error.message ?? `no definition ${JSON.stringify(codeRef)}`,
        );
      }
      return entry.definition;
    },
  };
}

const readsOf = (file: string): LinkedRead[] =>
  (READS[file] ?? []).map((id) =>
    id.startsWith('files/')
      ? {
          kind: 'file',
          id: REALM + id,
          ...(id in FILES ? {} : { broken: true }),
        }
      : {
          kind: 'card',
          id: REALM + id,
          resource: CARDS[`${id}.json`]?.data,
        },
  );

// The dependencies of a card of one type, with the realm's own URL left off.
async function depsOf(
  modules: Record<string, string>,
  adoptsFrom: CodeRef,
  reads: LinkedRead[] = [],
  stored: Partial<LooseCardResource> = {},
) {
  let resource = {
    type: 'card',
    ...stored,
    meta: { adoptsFrom, ...stored.meta },
  } as LooseCardResource;
  let { deps, renderEdgeModules } = await computeCardDeps(
    sourceOf('card', { data: resource }, modules),
    reads,
    graphOf(modules),
  );
  let short = (urls: string[]) => urls.map((url) => url.replace(REALM, './'));
  return { deps: short(deps), renderEdge: short(renderEdgeModules) };
}

const ref = (module: string, name: string): CodeRef => ({
  module: rri(module),
  name,
});

module(basename(import.meta.filename), function () {
  test('a helper import is in the index edge, and a template-only one only in the render edge', async function (assert) {
    let { deps, renderEdge } = await depsOf(
      {
        'money.ts': MODULES['money.ts'],
        'badge.gts': MODULES['badge.gts'],
        'a.gts': `
import { CardDef, Component, field, contains } from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
import { bxl } from '@cardstack/bxl';
import { netOf } from './money';
import { Badge } from './badge';
export class A extends CardDef {
  @field net = contains(NumberField, { computeVia: bxl.with({ netOf })\`netOf(5; 10)\` });
  static isolated = class Isolated extends Component<typeof this> {
    <template><Badge /></template>
  };
}
`,
      },
      ref('./a', 'A'),
    );
    assert.deepEqual(deps, [
      CARD_API,
      '@cardstack/base/number',
      SEARCHABLE,
      './a',
      './money',
    ]);
    assert.deepEqual(renderEdge, [
      CARD_API,
      '@cardstack/base/number',
      './a',
      './badge',
      './money',
      'https://packages/@cardstack/bxl',
      'https://packages/@ember/component',
      'https://packages/@ember/component/template-only',
      'https://packages/@ember/template-factory',
    ]);
  });

  test('the modules of the functions a JavaScript computed field calls are in the index edge', async function (assert) {
    let { deps, renderEdge } = await depsOf(
      {
        'barrel.ts': `export { netOf } from './net';`,
        'net.ts': `
import { half } from './half';
export function netOf(amount) { return amount - half(amount); }
`,
        'half.ts': `export const half = (x) => x / 2;`,
        'stamp.ts': `export function stamp(x) { return x + Date.now(); }`,
        'label.ts': `export const label = (x) => 'No. ' + x;`,
        'unused.ts': `export const unused = 1;`,
        'a.gts': `
import { CardDef, StringField, field, contains } from '@cardstack/base/card-api';
import { netOf } from './barrel';
import { stamp } from './stamp';
import { gone } from './gone';
import { label } from './label';
import { unused } from './unused';
export class A extends CardDef {
  @field amount = contains(StringField);
  @field net = contains(StringField, { computeVia() { return netOf(this.amount); } });
  @field stamped = contains(StringField, { computeVia: function () { return stamp(this.amount); } });
  @field broken = contains(StringField, { computeVia() { return gone(this.amount) + label(this.amount); } });
  static unused = unused;
}
`,
      },
      ref('./a', 'A'),
    );
    assert.deepEqual(
      deps.filter((dep) => dep.startsWith('./')),
      ['./a', './barrel', './gone', './half', './label', './net', './stamp'],
    );
    assert.true(renderEdge.includes('./unused'));
  });

  test('the modules that decide what a constant a JavaScript computed field reads holds are in the index edge', async function (assert) {
    let modules = {
      'barrel.ts': `export { LABELS } from './labels';`,
      'labels.ts': `export const LABELS = { a: 'Alpha' };`,
      'alias.ts': `export { LABELS as NAMES } from './labels';`,
      'rates.ts': `export const RATE = 2;`,
      'scale.ts': `
import { RATE } from './rates';
import { LABELS } from './labels';
export const scale = (x) => x * RATE;
export const first = LABELS.a;
`,
      'lookup.ts': `
import { LABELS } from './labels';
import { NAMES } from './alias';
export const look = (k) => LABELS[k] ?? '';
export const first = NAMES.a;
`,
      'helped.gts': `
import { CardDef, StringField, field, contains } from '@cardstack/base/card-api';
import { look } from './lookup';
export class Helped extends CardDef {
  @field k = contains(StringField);
  @field label = contains(StringField, { computeVia() { return look(this.k); } });
}
`,
      'table.gts': `
import { CardDef, StringField, field, contains } from '@cardstack/base/card-api';
import { LABELS } from './barrel';
import { NAMES } from './alias';
export class Table extends CardDef {
  @field k = contains(StringField);
  @field label = contains(StringField, { computeVia() { return LABELS[this.k] ?? ''; } });
  static first = NAMES.a;
}
`,
      'scalar.gts': `
import { CardDef, StringField, field, contains } from '@cardstack/base/card-api';
import { scale } from './scale';
export class Scalar extends CardDef {
  @field amount = contains(StringField);
  @field scaled = contains(StringField, { computeVia() { return scale(this.amount); } });
}
`,
    };
    for (let [adoptsFrom, expected, why] of [
      [
        ref('./table', 'Table'),
        ['./alias', './barrel', './labels', './table'],
        'a table, what re-exports it, and what the card’s other imports name',
      ],
      [
        ref('./helped', 'Helped'),
        ['./alias', './helped', './labels', './lookup'],
        'a table that a function reads, and what its module’s other imports name',
      ],
      [
        ref('./scalar', 'Scalar'),
        ['./rates', './scalar', './scale'],
        'a number that a function reads, which nothing can change',
      ],
    ] as [CodeRef, string[], string][]) {
      let { deps } = await depsOf(modules, adoptsFrom);
      assert.deepEqual(
        deps.filter((dep) => dep.startsWith('./')),
        expected,
        why,
      );
    }
  });

  test('the index edge holds every module that leads to an ancestor, a field type or a formula’s type', async function (assert) {
    let { deps } = await depsOf(
      {
        'a.gts': `
import { field, contains, linksTo } from '@cardstack/base/card-api';
import { bxl, jq } from '@cardstack/bxl';
import { Parent } from './parents';
import * as types from './types';
import { Range } from './range';
import { helper } from './not-a-type';
export class A extends Parent {
  @field one = contains(types.One);
  @field range = contains(Range, { computeVia: bxl(jq\`{}\`, { as: Range }) });
  @field other = linksTo(() => types.Other);
  static helper = helper;
}
`,
        'parents.ts': `export * from './unrelated'; export * from './parent';`,
        'parent.gts': `import { CardDef } from '@cardstack/base/card-api'; export class Parent extends CardDef {}`,
        'unrelated.ts': `export const unrelated = 1;`,
        'types.ts': `export { One } from './one'; export { Other } from './other';`,
        'one.gts': `import { FieldDef } from '@cardstack/base/card-api'; export class One extends FieldDef {}`,
        // Links back, so the walk meets a cycle.
        'other.gts': `
import { CardDef, field, contains, linksTo } from '@cardstack/base/card-api';
import { A } from './a';
import { Deep } from './deep';
export class Other extends CardDef {
  @field a = linksTo(() => A);
  @field deep = contains(Deep);
}`,
        'deep.gts': `import { FieldDef } from '@cardstack/base/card-api'; export class Deep extends FieldDef {}`,
        'range.gts': `import { FieldDef } from '@cardstack/base/card-api'; export class Range extends FieldDef {}`,
        'not-a-type.ts': `export const helper = 1;`,
      },
      ref('./a', 'A'),
    );
    assert.deepEqual(deps, [
      CARD_API,
      SEARCHABLE,
      './a',
      './deep',
      './one',
      './other',
      './parent',
      './parents',
      './range',
      './types',
    ]);
  });

  test('the module a card’s file names is a dependency when it only re-exports the type', async function (assert) {
    let modules = {
      'again.ts': `export { Card as Again } from './card';`,
      'card.gts': `import { CardDef } from '@cardstack/base/card-api'; export class Card extends CardDef {}`,
    };
    for (let adoptsFrom of [
      ref('./again.ts', 'Again'),
      { type: 'ancestorOf', card: ref('./again.ts', 'Again') } as CodeRef,
    ]) {
      let { deps } = await depsOf(modules, adoptsFrom);
      assert.deepEqual(deps, [CARD_API, SEARCHABLE, './again', './card']);
    }
  });

  test('a card whose type the host bundles depends on that module, and not on those of its fields', async function (assert) {
    let realmConfig = '@cardstack/base/realm-config';
    let { deps } = await depsOf({}, ref(realmConfig, 'RealmConfig'), [], {
      attributes: { cardInfo: { name: 'A realm' } },
    });
    assert.deepEqual(deps, [realmConfig, SEARCHABLE]);
  });

  test('the render edge follows side-effect, dynamic and missing imports, and stops at a bundled module', async function (assert) {
    let { deps, renderEdge } = await depsOf(
      {
        'a.gts': `
import { CardDef } from '@cardstack/base/card-api';
import { Button } from '@cardstack/pretui/components/button';
import type { T } from './types-only';
import './effect';
import './missing';
export type { U } from './types-only';
export class A extends CardDef {
  static load = () => import('./dynamic');
  static button = Button;
}
`,
        'types-only.ts': `export interface T {} export interface U {}`,
        'effect.ts': `export * from './star';`,
        'star.ts': `import './a';`,
        'dynamic.ts': `import 'https://cdn.test/lib.js';`,
      },
      ref('./a', 'A'),
    );
    assert.deepEqual(deps, [CARD_API, SEARCHABLE, './a']);
    assert.deepEqual(renderEdge, [
      CARD_API,
      '@cardstack/pretui/components/button',
      './a',
      './dynamic',
      './effect',
      './missing',
      './star',
      'https://cdn.test/lib',
    ]);
  });

  test('a card read through a link is a dependency, with its own type, and so is a dangling one', async function (assert) {
    let read = (id: string, resource?: LooseCardResource): LinkedRead => ({
      id: REALM + id,
      kind: 'card',
      resource,
    });
    let { deps, renderEdge } = await depsOf(
      MODULES,
      ref('./person', 'Person'),
      [
        read('people/eve', CARDS['people/eve.json'].data),
        read('people/none'),
        read('v1.5'),
        // The card itself, read back through a cycle of links.
        read('card.json', CARDS['people/ann.json'].data),
        { id: `${REALM}photo.png`, kind: 'file' },
        { id: `${REALM}none.csv`, kind: 'file', broken: true },
      ],
    );
    assert.deepEqual(deps, [
      CARD_API,
      SEARCHABLE,
      './city',
      './employee',
      './none.csv',
      './people/eve.json',
      './people/none.json',
      './person',
      './photo.png',
      './v1.5.json',
    ]);
    assert.deepEqual(
      renderEdge.filter((module) => module.startsWith('@cardstack/base/')),
      [CARD_API, '@cardstack/base/png-image-def'],
      'the render edge has the type of a file that exists',
    );
    assert.true(
      renderEdge.includes('./badge'),
      'what the template of a linked card’s type imports is in the render edge',
    );
  });

  test('a card that can’t be built depends on the module at fault', async function (assert) {
    let cardOf = (imports: string, body: string) => `
import { CardDef, field, contains, containsMany, linksTo, StringField } from '@cardstack/base/card-api';
${imports}
export class A extends ${body}
`;
    let cases: [string, Record<string, string>, string[]][] = [
      ['no module of its own', {}, ['./a']],
      [
        'no parent',
        { 'a.gts': cardOf(`import { P } from './p';`, 'P {}') },
        ['./a', './p'],
      ],
      [
        'a field type that does not parse',
        {
          'a.gts': cardOf(
            `import { F } from './f';`,
            'CardDef { @field f = contains(F); }',
          ),
          'f.gts': 'export class {',
        },
        ['./a', './f'],
      ],
      [
        'no icon',
        {
          'a.gts': cardOf(
            `import { Icon } from './icon';`,
            'CardDef { static icon = Icon; }',
          ),
        },
        ['./a', './icon'],
      ],
    ];
    for (let [why, modules, expected] of cases) {
      let { deps } = await depsOf(modules, ref('./a', 'A'));
      assert.deepEqual(
        deps.filter((dep) => dep.startsWith('./')),
        expected,
        why,
      );
    }

    // The value of `tags` stops the read before it gets to `f`, whose type
    // only the file names.
    let modules = {
      'a.gts': cardOf(
        `import { F } from './f';`,
        'CardDef { @field tags = containsMany(StringField); @field f = contains(F); }',
      ),
      'f.gts': `import { FieldDef } from '@cardstack/base/card-api'; export class F extends FieldDef {}`,
      'g.gts': `import { F } from './f'; export class G extends F {}`,
    };
    let stored = {
      attributes: { tags: 'not a list', f: {} },
      meta: { fields: { f: { adoptsFrom: ref('./g', 'G') } } },
    } as unknown as LooseCardResource;
    let { deps } = await depsOf(modules, ref('./a', 'A'), [], stored);
    assert.deepEqual(
      deps.filter((dep) => dep.startsWith('./')),
      ['./a', './f', './g'],
      'a stored value that does not fit',
    );

    let linked = await depsOf(MODULES, ref('./person', 'Person'), [
      {
        kind: 'card',
        id: `${REALM}linked`,
        resource: card('./gone', 'Gone').data,
      },
    ]);
    assert.true(
      ['./gone', './linked.json'].every((dep) => linked.deps.includes(dep)),
      'a linked card whose type does not exist',
    );
  });

  test('each type that a card reaches has every module its code reads, though they share them', async function (assert) {
    let cardOf = (name: string, body: string) => `
import { CardDef, StringField, field, contains } from '@cardstack/base/card-api';
import { label } from './label';
export class ${name} extends CardDef {
  @field title = contains(StringField, {
    computeVia: function (this: ${name}) { return ${body}; },
  });
}
`;
    let graph = graphOf({
      'one.gts': cardOf('One', `label('one')`),
      'two.gts': cardOf('Two', `label('two')`),
      'label.ts': `
import { prefix } from './prefix';
export function label(name: string) { return prefix + name; }
`,
      'prefix.ts': `export const prefix = 'No. ';`,
    });
    let found = await Promise.all(
      ['One', 'Two'].map((name) =>
        graph.schemaModules([ref(`${REALM}${name.toLowerCase()}`, name)]),
      ),
    );
    assert.deepEqual(
      found.map((modules) => [...modules].sort()),
      ['one', 'two'].map((name) =>
        [CARD_API, `${REALM}label`, `${REALM}${name}`, `${REALM}prefix`].sort(),
      ),
    );
  });

  test('a module lookup that fails is tried again', async function (assert) {
    let context = contextFor(REALM, MODULES);
    let failures = 1;
    let graph = new ModuleGraph({
      ...context,
      iconsURL: ICONS_URL,
      async lookupModule(identifier) {
        if (identifier === `${REALM}city` && failures-- > 0) {
          throw new Error('no answer');
        }
        return await context.lookupModule(identifier);
      },
    });
    let person = [ref(`${REALM}person`, 'Person')];
    await assert.rejects(graph.schemaModules(person), /no answer/);
    assert.deepEqual([...(await graph.schemaModules(person))].sort(), [
      CARD_API,
      `${REALM}city`,
      `${REALM}person`,
    ]);
  });

  test('a graph that shares what another found follows the modules as they are now', async function (assert) {
    let modules: Record<string, string> = { ...MODULES };
    let context = contextFor(REALM, modules);
    let knownSchemas: KnownSchemas = new Map();
    // One source gives one IR, as `RealmModules` does.
    let read = new Map<string, ModuleSource>();
    let unreadable: string | undefined;
    let schemaOf = async (name: string, type: string) => {
      let graph = new ModuleGraph({
        ...context,
        iconsURL: ICONS_URL,
        knownSchemas,
        async lookupModule(identifier) {
          if (identifier === unreadable) {
            throw new Error(`could not read ${identifier}`);
          }
          let found = await context.lookupModule(identifier);
          if (typeof found === 'string') {
            return found;
          }
          let key = `${identifier} ${found.source}`;
          read.set(key, read.get(key) ?? found);
          return read.get(key)!;
        },
      });
      let found = await graph.schemaModules([ref(`${REALM}${name}`, type)]);
      return [...found].sort();
    };
    let before = [CARD_API, `${REALM}city`, `${REALM}person`];
    assert.deepEqual(await schemaOf('person', 'Person'), before);
    let [known] = knownSchemas.values();
    assert.deepEqual(await schemaOf('person', 'Person'), before);
    assert.strictEqual(
      [...knownSchemas.values()][0],
      known,
      'it is used again',
    );

    // An edit to a module that the type only leads to.
    modules['city.gts'] = `
import { CardDef, field, linksTo } from '@cardstack/base/card-api';
import { Country } from './country';
export class City extends CardDef {
  @field country = linksTo(() => Country);
}
`;
    assert.deepEqual(await schemaOf('person', 'Person'), [
      CARD_API,
      `${REALM}city`,
      `${REALM}country`,
      `${REALM}person`,
    ]);

    // A module that didn't exist.
    modules['country.gts'] = `
import { CardDef, field, contains } from '@cardstack/base/card-api';
import { Money } from './money';
export class Country extends CardDef {
  @field debt = contains(Money);
}
`;
    assert.true(
      (await schemaOf('person', 'Person')).includes(`${REALM}money`),
      'what a module created since leads to',
    );

    // A module the type no longer leads to, which can't be read.
    modules['person.gts'] = `
import { CardDef } from '@cardstack/base/card-api';
export class Person extends CardDef {}
`;
    unreadable = `${REALM}city`;
    assert.deepEqual(await schemaOf('person', 'Person'), [
      CARD_API,
      `${REALM}person`,
    ]);
  });

  test('a module’s IR lists every module its compiled code imports', async function (assert) {
    let sources: Record<string, string> = {
      ...MODULES,
      'forms.gts': `
import Value, { type Kind } from './value';
import { type OnlyKind } from './only-kind';
import {} from './nothing';
import * as all from './all';
export { type Shape } from './shape';
export {} from './empty';
export * as named from './named';
export default Value;
export const component = <template><all.Thing /></template>;
let kind: Kind | OnlyKind | undefined;
`,
      'task.ts': `
import { restartableTask } from 'ember-concurrency';
export class Runner {
  run = restartableTask(async () => { await Promise.resolve(); });
}
`,
    };
    for (let [name, source] of Object.entries(sources)) {
      let compiled = await parseModuleIR(
        REALM + name,
        await transpileJS(source, `/${name}`),
      );
      let { loads } = await parseModuleIR(REALM + name, source);
      let imported = compiled.loads.filter(
        (specifier) => !specifier.endsWith('.glimmer-scoped.css'),
      );
      assert.deepEqual(
        imported.filter((specifier) => !loads.includes(specifier)),
        [],
        name,
      );
      assert.false(loads.includes('./only-kind'), name);
      assert.false(loads.includes('./shape'), name);
    }
  });

  module('parity with the row a tab builds', function (hooks) {
    let dbAdapter: PgAdapter;

    setupPermissionedRealmCached(hooks, {
      realmURL: new URL(REALM),
      permissions: { '*': ['read'] },
      fileSystem: {
        ...MODULES,
        ...FILES,
        ...(CARDS as Record<string, any>),
      },
      onRealmSetup(args) {
        dbAdapter = args.dbAdapter;
      },
    });

    test('every card in a fixture realm', async function (assert) {
      let rows = (await dbAdapter.execute(
        `SELECT url, pristine_doc, types, deps, error_doc
         FROM boxel_index WHERE realm_url = $1 AND type = 'instance'`,
        { bind: [REALM] },
      )) as unknown as {
        url: string;
        pristine_doc: SingleCardDocument['data'];
        types: string[];
        deps: string[];
        error_doc: { message?: string } | null;
      }[];
      let graph = graphOf(MODULES);
      let isModule = (dep: string) => !/\.(json|txt)$/.test(dep);
      for (let file of Object.keys(CARDS)) {
        let row = rows.find(({ url }) => url === REALM + file);
        if (!row || row.error_doc) {
          assert.ok(false, `${file}: ${JSON.stringify(row?.error_doc)}`);
          continue;
        }
        let source = sourceOf(file.replace(/\.json$/, ''), CARDS[file]);
        let reads = readsOf(file);
        let { deps, renderEdgeModules } = await computeCardDeps(
          source,
          reads,
          graph,
        );
        // Only the dependencies are compared.
        let result = (deps: string[]): ComparedCardResult => ({
          kind: 'card',
          sourceContentHash: 'same',
          serialized: {},
          types: row.types,
          displayNames: [],
          searchDoc: {},
          deps,
          brokenLinks: [],
        });
        let comparison = compareIndexResults(
          result(row.deps),
          { ...result(deps), renderEdgeModules },
          {
            staticImportGraph: await staticImportGraph(
              [
                source,
                ...Object.keys(CARDS)
                  .filter((other) => /^(people|cities)\//.test(other))
                  .map((other) =>
                    sourceOf(other.replace(/\.json$/, ''), CARDS[other]),
                  ),
              ],
              Object.keys(FILES).map((name) => REALM + name),
              graph,
            ),
            isModule,
            isSchemaModule: (dep) =>
              [
                'person',
                'employee',
                'city',
                'order',
                'order-icon',
                'document',
                'index',
                'fields',
                'taxed-price',
                'money',
              ]
                .map((name) => REALM + name)
                .includes(dep),
          },
        );
        assert.strictEqual(comparison.verdict, 'match', file);
        assert.deepEqual(
          comparison.differences.filter(
            ({ code }) => code !== 'narrower-index-edge',
          ),
          [],
          file,
        );
        let covered = new Set([...deps, ...renderEdgeModules]);
        assert.deepEqual(
          row.deps.filter((dep) => isModule(dep) && !covered.has(dep)),
          [],
          `${file}: every module the browser has is in one of the edges`,
        );
      }
    });
  });
});
