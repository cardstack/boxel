#!/usr/bin/env node
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compileClassSchema,
  parseModuleSchema,
  resolveClassAncestors,
} from '../packages/runtime-common/schema-compiler/index.ts';
import { SchemaBxlIndexer } from '../packages/realm-server/lib/schema-bxl-indexer.ts';

test('multi-level cross-module inheritance merges fields, defaults, computeVia, links, ops, and helper fns', () => {
  let baseSrc = `
    import { CardDef } from '@cardstack/base/card-api';
    import NumberField from '@cardstack/base/number';
    import StringField from '@cardstack/base/string';
    import { Seller } from './seller';

    <schema>
      fn round2(n: NumberField): NumberField => ROUND(n, 2);
    </schema>

    export class BaseItem extends CardDef {
      <schema>
        title: contains<StringField> searchable = "Untitled";
        price: contains<NumberField> = 100;
        discountPct: contains<NumberField> = 0;
        seller: linksTo<Seller> searchable;

        netPrice: contains<NumberField> computeVia round2(price * (1 - discountPct / 100));
        headline: contains<StringField> computeVia CONCAT(title, " ($", netPrice, ")");
        sellerName: contains<StringField> computeVia seller.cardTitle;

        op rename(nextTitle: StringField) {
          title = params("nextTitle");
        }
      </schema>
    }
  `;

  let childSrc = `
    import NumberField from '@cardstack/base/number';
    import StringField from '@cardstack/base/string';
    import { BaseItem } from './base-item';

    export class FlashDeal extends BaseItem {
      <schema>
        discountPct: contains<NumberField> = 25;
        badge: contains<StringField> = "FLASH";
        banner: contains<StringField> computeVia badge + ": " + headline;

        op setBadge(nextBadge: StringField) {
          badge = params("nextBadge");
        }
      </schema>
    }
  `;

  let baseMod = parseModuleSchema('catalog/base-item', baseSrc);
  let childMod = parseModuleSchema('catalog/flash-deal', childSrc);
  let parsedByMod = new Map([
    ['catalog/base-item', baseMod],
    ['catalog/flash-deal', childMod],
  ]);

  let childCls = childMod.classes[0];
  let ancestors = resolveClassAncestors(
    'catalog/flash-deal',
    childCls,
    parsedByMod,
  );
  assert.equal(ancestors.length, 1);
  assert.equal(ancestors[0].cls.className, 'BaseItem');

  let compiled = compileClassSchema(childMod, childCls, new Map(), ancestors);

  // Merged fields, searchable flags, links, ops, and linkDependencies
  assert.equal(compiled.fieldByName.get('title')?.searchable, true);
  assert.equal(compiled.fieldByName.get('seller')?.searchable, true);
  assert.ok(compiled.linkFields.has('seller'));
  assert.ok(compiled.allLinkDependencies.includes('seller.cardTitle'));
  assert.deepEqual(compiled.ops.map((o) => o.name).sort(), [
    'rename',
    'setBadge',
  ]);

  // Evaluate with overridden default (discountPct = 25) + inherited computeVia + child computeVia
  let indexer = new SchemaBxlIndexer();
  let linkedDocs = new Map([
    ['https://example.test/Seller/1', { cardTitle: 'Acme Co' }],
  ]);
  let { searchDoc } = indexer.evaluateCardDocument(
    compiled,
    {
      data: {
        id: 'https://example.test/FlashDeal/1',
        attributes: { title: 'Headphones', price: 200 },
        relationships: {
          seller: { links: { self: 'https://example.test/Seller/1' } },
        },
      },
    },
    linkedDocs,
  );

  assert.equal(searchDoc.discountPct, 25);
  assert.equal(searchDoc.netPrice, 150);
  assert.equal(searchDoc.headline, 'Headphones ($150)');
  assert.equal(searchDoc.banner, 'FLASH: Headphones ($150)');
  assert.equal(searchDoc.sellerName, 'Acme Co');
});

test('subclass computeVia override is observed by inherited computeVia (dynamic dispatch) and parent edits change child schemaHash', () => {
  let makeParent = (suffix) =>
    parseModuleSchema(
      'parent',
      `
      import { CardDef } from '@cardstack/base/card-api';
      import StringField from '@cardstack/base/string';
      export class Parent extends CardDef {
        <schema>
          name: contains<StringField>;
          displayLabel: contains<StringField> computeVia name;
          formatted: contains<StringField> computeVia displayLabel + "${suffix}";
        </schema>
      }
    `,
    );

  let childMod = parseModuleSchema(
    'child',
    `
    import StringField from '@cardstack/base/string';
    import { Parent } from './parent';
    export class Child extends Parent {
      <schema>
        displayLabel: contains<StringField> computeVia UPPER(name);
      </schema>
    }
  `,
  );

  let parentV1 = makeParent('!');
  let parentV2 = makeParent('?');

  let c1 = compileClassSchema(
    childMod,
    childMod.classes[0],
    new Map(),
    resolveClassAncestors(
      'child',
      childMod.classes[0],
      new Map([
        ['parent', parentV1],
        ['child', childMod],
      ]),
    ),
  );
  let c2 = compileClassSchema(
    childMod,
    childMod.classes[0],
    new Map(),
    resolveClassAncestors(
      'child',
      childMod.classes[0],
      new Map([
        ['parent', parentV2],
        ['child', childMod],
      ]),
    ),
  );

  assert.notEqual(
    c1.schemaHash,
    c2.schemaHash,
    'editing parent <schema> must invalidate child schemaHash',
  );

  let indexer = new SchemaBxlIndexer();
  let { searchDoc } = indexer.evaluateCardDocument(
    c1,
    { data: { attributes: { name: 'boxel' } } },
    new Map(),
  );
  assert.equal(searchDoc.displayLabel, 'BOXEL');
  assert.equal(searchDoc.formatted, 'BOXEL!');
});

test('cyclic class inheritance throws a clear error', () => {
  let modA = parseModuleSchema(
    'a',
    `
    import { B } from './b';
    export class A extends B {
      <schema>
        x: contains<StringField>;
      </schema>
    }
  `,
  );
  let modB = parseModuleSchema(
    'b',
    `
    import { A } from './a';
    export class B extends A {
      <schema>
        y: contains<StringField>;
      </schema>
    }
  `,
  );
  assert.throws(
    () =>
      resolveClassAncestors(
        'a',
        modA.classes[0],
        new Map([
          ['a', modA],
          ['b', modB],
        ]),
      ),
    /Cyclic class inheritance/,
  );
});
