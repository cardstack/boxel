import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
  IndexQueryEngine,
  VirtualNetwork,
  type DBAdapter,
  rri,
  type CodeRef,
} from '@cardstack/runtime-common';
import { setupDB } from './helpers/index.ts';

const REALM = 'http://test-realm/plan-lab/';
const PRODUCT_TYPE = `${REALM}product/Product`;
const CARD_DEF_TYPE = '@cardstack/base/card-api/CardDef';
const BASE_DEF_TYPE = '@cardstack/base/card-api/BaseDef';

const TYPES: Record<string, CodeRef> = {
  Product: { module: rri(`${REALM}product`), name: 'Product' },
};

async function seedProduct(
  db: DBAdapter,
  id: string,
  attrs: {
    title: string;
    brand: string;
    rating: number;
    price: number;
    views: number;
    featured?: boolean;
  },
) {
  let url = `${REALM}Product/${id}`;
  await db.execute(
    `INSERT INTO boxel_index (
       url, file_alias, realm_url, type, generation, is_deleted, has_error,
       types, search_doc, pristine_doc,
       last_modified, resource_created_at, indexed_at
     ) VALUES (
       $1, $1, $2, 'instance', 1, FALSE, FALSE,
       $3::jsonb, $4::jsonb, $5::jsonb,
       1700000000, 1700000000, 1700000000000
     )`,
    {
      bind: [
        url,
        REALM,
        JSON.stringify([PRODUCT_TYPE, CARD_DEF_TYPE, BASE_DEF_TYPE]),
        JSON.stringify({
          _title: attrs.title,
          _cardType: 'Product',
          cardTitle: attrs.title,
          ...attrs,
        }),
        JSON.stringify({
          id: url,
          type: 'card',
          attributes: { title: attrs.title },
          meta: { realmURL: REALM },
        }),
      ],
    },
  );
}

module(basename(import.meta.filename), function (hooks) {
  let dbAdapter: DBAdapter;
  let engine: IndexQueryEngine;

  setupDB(hooks, {
    beforeEach: async (_dbAdapter) => {
      dbAdapter = _dbAdapter;
      engine = new IndexQueryEngine(
        dbAdapter,
        {
          lookupDefinition: async (codeRef) =>
            ({
              codeRef,
              fields: {
                brand: 'brand',
                price: 'price',
              },
              fieldDefs: {
                brand: {
                  type: 'contains',
                  card: {
                    module: '@cardstack/base/card-api',
                    name: 'StringField',
                  },
                  isPrimitive: true,
                },
                price: {
                  type: 'contains',
                  card: {
                    module: '@cardstack/base/card-api',
                    name: 'NumberField',
                  },
                  isPrimitive: true,
                  serializerName: 'number',
                },
              },
            }) as any,
        },
        new VirtualNetwork(),
      );
      await seedProduct(dbAdapter, 'acme-1', {
        title: 'Acme Pro',
        brand: 'Acme',
        rating: 4.9,
        price: 100,
        views: 500,
        featured: true,
      });
      await seedProduct(dbAdapter, 'acme-2', {
        title: 'Acme Mini',
        brand: 'Acme',
        rating: 4.2,
        price: 40,
        views: 900,
      });
      await seedProduct(dbAdapter, 'beta-1', {
        title: 'Beta Max',
        brand: 'Beta',
        rating: 4.8,
        price: 200,
        views: 800,
        featured: true,
      });
      await seedProduct(dbAdapter, 'beta-2', {
        title: 'Beta Lite',
        brand: 'Beta',
        rating: 3.5,
        price: 20,
        views: 100,
      });
      await seedProduct(dbAdapter, 'gamma-1', {
        title: 'Gamma Eco',
        brand: 'Gamma',
        rating: 4.5,
        price: 50,
        views: 1200,
      });
    },
  });

  test('BXL score expression sort ranks rows by numeric formula on Postgres', async function (assert) {
    let res = await engine.search(
      new URL(REALM),
      {
        types: TYPES,
        filter: { expression: 'is($Product)', types: TYPES },
        sort: [{ expression: '.rating / LN(.price + 1)', direction: 'desc' }],
      },
      {},
      { kind: 'dataOnly' },
    );

    // Beta Lite: 3.5/ln(21)=1.150, Gamma Eco: 4.5/ln(51)=1.145, Acme Mini: 4.2/ln(41)=1.131,
    // Acme Pro: 4.9/ln(101)=1.062, Beta Max: 4.8/ln(201)=0.905
    assert.deepEqual(
      res.results.map((r) => r.url),
      [
        `${REALM}Product/beta-2`,
        `${REALM}Product/gamma-1`,
        `${REALM}Product/acme-2`,
        `${REALM}Product/acme-1`,
        `${REALM}Product/beta-1`,
      ],
    );
  });

  test('collapse top-1 per brand keeps highest-rated product in each brand and reports post-collapse total', async function (assert) {
    let res = await engine.search(
      new URL(REALM),
      {
        types: TYPES,
        filter: { expression: 'is($Product)', types: TYPES },
        sort: [{ expression: '.rating', direction: 'desc' }],
        collapse: { by: 'brand', perGroup: 1 },
      },
      {},
      { kind: 'dataOnly' },
    );

    assert.strictEqual(
      res.meta.page.total,
      3,
      'post-collapse total is 3 brands',
    );
    assert.deepEqual(
      res.results.map((r) => r.url),
      [
        `${REALM}Product/acme-1`,
        `${REALM}Product/beta-1`,
        `${REALM}Product/gamma-1`,
      ],
    );
  });

  test('blend RRF sort fuses rating + views rankings and composes cleanly with collapse', async function (assert) {
    let res = await engine.search(
      new URL(REALM),
      {
        types: TYPES,
        filter: { expression: 'is($Product)', types: TYPES },
        sort: [
          {
            blend: [
              { expression: '.rating', direction: 'desc', weight: 1 },
              { expression: '.views', direction: 'desc', weight: 1 },
            ],
            method: 'rrf',
            k: 10,
          },
        ],
        collapse: { by: 'brand', perGroup: 1 },
      },
      {},
      { kind: 'dataOnly' },
    );

    assert.strictEqual(res.meta.page.total, 3);
    // Gamma Eco: rank #3 rating (4.5) + rank #1 views (1200) -> 1/13 + 1/11 = 0.1678
    // Beta Max:  rank #2 rating (4.8) + rank #3 views (800)  -> 1/12 + 1/13 = 0.1603
    assert.strictEqual(
      res.results[0].url,
      `${REALM}Product/gamma-1`,
      'Gamma Eco (1/13 + 1/11 = 0.1678) wins RRF fusion over Beta Max (0.1603)',
    );
  });

  test('let bindings resolve list ($featuredBrands) and scalar ($anchor.price) subqueries before main search', async function (assert) {
    let res = await engine.search(
      new URL(REALM),
      {
        let: {
          $featuredBrands: {
            from: {
              types: TYPES,
              filter: {
                expression: 'is($Product) and .featured == true',
                types: TYPES,
              },
            },
            select: 'brand',
          },
          $anchor: {
            from: {
              types: TYPES,
              filter: {
                expression: 'is($Product) and .featured == true',
                types: TYPES,
              },
              sort: [{ expression: '.price', direction: 'asc' }],
            },
            one: true,
          },
        },
        filter: {
          on: TYPES.Product,
          every: [
            { in: { brand: '$featuredBrands' } },
            { range: { price: { gte: '$anchor.price' } } },
          ],
        },
        sort: [{ expression: '.price', direction: 'asc' }],
      },
      {},
      { kind: 'dataOnly' },
    );

    // Featured brands are Acme & Beta; lowest featured price ($anchor.price) is 100.
    // Products in Acme/Beta with price >= 100: Acme Pro (100), Beta Max (200).
    assert.deepEqual(
      res.results.map((r) => r.url),
      [`${REALM}Product/acme-1`, `${REALM}Product/beta-1`],
    );
  });
});
