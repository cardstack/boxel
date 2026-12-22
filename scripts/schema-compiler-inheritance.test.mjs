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

test('re-exports (named alias + wildcard), default exports, and namespace imports resolve full inheritance', () => {
  let implMod = parseModuleSchema(
    'lib/impl',
    `
    import { CardDef } from '@cardstack/base/card-api';
    import NumberField from '@cardstack/base/number';
    import StringField from '@cardstack/base/string';

    class InternalBase extends CardDef {
      <schema>
        sku: contains<StringField> searchable;
        cost: contains<NumberField> = 40;
        doubled: contains<NumberField> computeVia cost * 2;
      </schema>
    }
    export { InternalBase as ExportedBase };
    export default InternalBase;
  `,
  );

  let barrelMod = parseModuleSchema(
    'lib/barrel',
    `
    export { ExportedBase as PublicBase } from './impl';
    export * from './impl';
  `,
  );

  let nsChildMod = parseModuleSchema(
    'app/ns-child',
    `
    import * as lib from '../lib/barrel';
    import NumberField from '@cardstack/base/number';

    export class NsChild extends lib.PublicBase {
      <schema>
        cost: contains<NumberField> = 55;
        quadrupled: contains<NumberField> computeVia doubled * 2;
      </schema>
    }
  `,
  );

  let defaultChildMod = parseModuleSchema(
    'app/default-child',
    `
    import BaseCard from '../lib/impl';
    import StringField from '@cardstack/base/string';

    export default class DefaultChild extends BaseCard {
      <schema>
        tag: contains<StringField> = "v1";
      </schema>
    }
  `,
  );

  let parsedByMod = new Map([
    ['lib/impl', implMod],
    ['lib/barrel', barrelMod],
    ['app/ns-child', nsChildMod],
    ['app/default-child', defaultChildMod],
  ]);

  // 1. Namespace import through aliased barrel re-export
  let nsAncestors = resolveClassAncestors(
    'app/ns-child',
    nsChildMod.classes[0],
    parsedByMod,
  );
  assert.equal(nsAncestors.length, 1);
  assert.equal(nsAncestors[0].cls.className, 'InternalBase');
  let nsCompiled = compileClassSchema(
    nsChildMod,
    nsChildMod.classes[0],
    new Map(),
    nsAncestors,
  );
  let indexer = new SchemaBxlIndexer();
  let { searchDoc } = indexer.evaluateCardDocument(
    nsCompiled,
    { data: { attributes: { sku: 'A-1' } } },
    new Map(),
  );
  assert.equal(searchDoc.cost, 55);
  assert.equal(searchDoc.doubled, 110);
  assert.equal(searchDoc.quadrupled, 220);

  // 2. Default import of local aliased default export
  let defAncestors = resolveClassAncestors(
    'app/default-child',
    defaultChildMod.classes[0],
    parsedByMod,
  );
  assert.equal(defAncestors.length, 1);
  assert.equal(defAncestors[0].cls.className, 'InternalBase');
  assert.equal(defaultChildMod.classes[0].exportName, 'default');
});

test('cross-realm / external module inheritance resolves via module map and custom resolver', () => {
  let catalogMod = parseModuleSchema(
    '@cardstack/catalog/base-item',
    `
    import { CardDef } from '@cardstack/base/card-api';
    import StringField from '@cardstack/base/string';
    export class CatalogItem extends CardDef {
      <schema>
        kind: contains<StringField> searchable = "catalog";
      </schema>
    }
  `,
  );

  let userMod = parseModuleSchema(
    'my-item',
    `
    import StringField from '@cardstack/base/string';
    import { CatalogItem } from '@cardstack/catalog/base-item';
    export class MyItem extends CatalogItem {
      <schema>
        code: contains<StringField> computeVia UPPER(kind);
      </schema>
    }
  `,
  );

  let parsedByMod = new Map([
    ['@cardstack/catalog/base-item', catalogMod],
    ['my-item', userMod],
  ]);

  let ancestors = resolveClassAncestors(
    'my-item',
    userMod.classes[0],
    parsedByMod,
  );
  assert.equal(ancestors.length, 1);
  assert.equal(ancestors[0].mod.moduleId, '@cardstack/catalog/base-item');

  let compiled = compileClassSchema(
    userMod,
    userMod.classes[0],
    new Map(),
    ancestors,
  );
  let indexer = new SchemaBxlIndexer();
  let { searchDoc } = indexer.evaluateCardDocument(
    compiled,
    { data: { attributes: {} } },
    new Map(),
  );
  assert.equal(searchDoc.kind, 'catalog');
  assert.equal(searchDoc.code, 'CATALOG');
});

test('AST parsing ignores commented/template-string imports and classes, catalogs module declarations, and executes zero author JS', () => {
  let parentMod = parseModuleSchema(
    'safe/parent',
    `
    /*
      import { Fake } from './fake';
      export class CommentedOut extends Fake {
        <schema> bad: contains<StringField>; </schema>
      }
    */
    import { CardDef } from '@cardstack/base/card-api';
    import NumberField from '@cardstack/base/number';
    import StringField from '@cardstack/base/string';

    process.exit(99);
    throw new Error('PARENT TOP-LEVEL JS MUST NEVER RUN');

    export function helperInJs() { return 1; }

    export class RealParent extends CardDef {
      static { throw new Error('STATIC BLOCK MUST NEVER RUN'); }
      static snippet = \`import { Ghost } from './ghost'; export class GhostCard extends Ghost {}\`;

      <schema>
        name: contains<StringField> searchable;
        price: contains<NumberField> = 100;
        taxRate: contains<NumberField> = 0.1;
        total: contains<NumberField> computeVia ROUND(price * (1 + taxRate), 2);
      </schema>

      constructor() {
        throw new Error('CONSTRUCTOR MUST NEVER RUN');
      }
    }
  `,
  );

  let childMod = parseModuleSchema(
    'safe/child',
    `
    import NumberField from '@cardstack/base/number';
    import StringField from '@cardstack/base/string';
    import { RealParent } from './parent';

    globalThis.__SCHEMA_BOMB = (() => { throw new Error('CHILD BOMB'); })();

    export class RealChild extends RealParent {
      <schema>
        taxRate: contains<NumberField> = 0.2;
        summary: contains<StringField> computeVia CONCAT(UPPER(name), ": $", total);
      </schema>
    }
  `,
  );

  // Commented-out imports/classes must NOT appear in AST output
  assert.equal(
    parentMod.imports.some(
      (i) => i.localName === 'Fake' || i.localName === 'Ghost',
    ),
    false,
  );
  assert.deepEqual(
    parentMod.classes.map((c) => c.className),
    ['RealParent'],
  );
  // Module declarations match Babel module analysis (function + class)
  assert.ok(
    parentMod.declarations.some(
      (d) => d.kind === 'function' && d.exportName === 'helperInJs',
    ),
  );
  assert.ok(
    parentMod.declarations.some(
      (d) => d.kind === 'class' && d.exportName === 'RealParent',
    ),
  );

  let ancestors = resolveClassAncestors(
    'safe/child',
    childMod.classes[0],
    new Map([
      ['safe/parent', parentMod],
      ['safe/child', childMod],
    ]),
  );
  let compiled = compileClassSchema(
    childMod,
    childMod.classes[0],
    new Map(),
    ancestors,
  );
  let indexer = new SchemaBxlIndexer();
  let { searchDoc } = indexer.evaluateCardDocument(
    compiled,
    { data: { attributes: { name: 'widget', price: 50 } } },
    new Map(),
  );
  assert.equal(globalThis.__SCHEMA_BOMB, undefined);
  assert.equal(searchDoc.taxRate, 0.2);
  assert.equal(searchDoc.total, 60);
  assert.equal(searchDoc.summary, 'WIDGET: $60');
});
