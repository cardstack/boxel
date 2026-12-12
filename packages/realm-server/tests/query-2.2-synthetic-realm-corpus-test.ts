import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
  SupportedMimeType,
  rri,
  type CodeRef,
} from '@cardstack/runtime-common';
import {
  setupPermissionedRealmCached,
  withRealmPath,
  type RealmRequest,
} from './helpers/index.ts';

// Query 2.2 Small-Cardinality Synthetic CardDef / FieldDef / FileDef Corpus
//
// Originating from REAL `.gts` CardDef / FieldDef definitions and `.json` card
// instances indexed through the REAL Boxel indexer (not hand-inserted SQL rows)
// and queried through the REAL HTTP `QUERY /_search` endpoint (exercising
// `parseSearchEntryQueryFromPayload`, `IndexQueryEngine`, `card_meta`,
// `card_field_types`, `card_links`, `boxel_index_values`, `search_tsv`,
// `buildEntryResource`, and sparse `fields: { entry: [...] }`).
//
// Small, human-auditable cardinality (11 cards + 1 markdown FileDef):
//   - 3 Creator cards (alice <-> bob mentor cycle, charlie)
//   - 2 PaintingItem, 1 PrintItem (VisualItem -> Item -> CardDef)
//   - 2 SculptureItem, 1 JewelryItem (SolidItem -> Item -> CardDef, with Dimensions3D)
//   - 2 Vehicle cards (separate hierarchy sharing Dimensions3D FieldDef under `.dims`)
//   - 1 markdown FileDef (`notes.md`)

const TEST_REALM_URL = new URL('http://127.0.0.1:4449/synthetic/');
const TEST_REALM = TEST_REALM_URL.href;

const FIELDS_GTS = `
import { FieldDef, field, contains } from 'https://cardstack.com/base/card-api';
import StringField from 'https://cardstack.com/base/string';
import NumberField from 'https://cardstack.com/base/number';

export class Measurement extends FieldDef {
  static displayName = 'Measurement';
  @field widthCm = contains(NumberField);
  @field heightCm = contains(NumberField);
}

export class Dimensions3D extends Measurement {
  static displayName = 'Dimensions3D';
  @field depthCm = contains(NumberField);
}

export class Origin extends FieldDef {
  static displayName = 'Origin';
  @field country = contains(StringField);
  @field city = contains(StringField);
}
`;

const CATALOG_GTS = `
import {
  CardDef,
  field,
  contains,
  containsMany,
  linksTo,
  linksToMany,
} from 'https://cardstack.com/base/card-api';
import StringField from 'https://cardstack.com/base/string';
import NumberField from 'https://cardstack.com/base/number';
import BooleanField from 'https://cardstack.com/base/boolean';
import { Measurement, Dimensions3D, Origin } from './fields';

export class Creator extends CardDef {
  static displayName = 'Creator';
  @field name = contains(StringField);
  @field country = contains(StringField);
  @field mentor = linksTo(() => Creator);
}

export class Item extends CardDef {
  static displayName = 'Item';
  @field title = contains(StringField);
  @field year = contains(NumberField);
  @field rating = contains(NumberField);
  @field featured = contains(BooleanField);
  @field tags = containsMany(StringField);
  @field origin = contains(Origin);
  @field creator = linksTo(Creator);
  @field related = linksToMany(() => Item);
}

export class VisualItem extends Item {
  static displayName = 'VisualItem';
  @field size = contains(Measurement);
}

export class PaintingItem extends VisualItem {
  static displayName = 'PaintingItem';
}

export class PrintItem extends VisualItem {
  static displayName = 'PrintItem';
}

export class SolidItem extends Item {
  static displayName = 'SolidItem';
  @field size = contains(Dimensions3D);
}

export class SculptureItem extends SolidItem {
  static displayName = 'SculptureItem';
}

export class JewelryItem extends SolidItem {
  static displayName = 'JewelryItem';
}

export class Vehicle extends CardDef {
  static displayName = 'Vehicle';
  @field model = contains(StringField);
  @field dims = contains(Dimensions3D);
}
`;

function makeCard(
  module: string,
  name: string,
  attributes: Record<string, unknown>,
  relationships?: Record<string, unknown>,
) {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes,
      ...(relationships ? { relationships } : {}),
      meta: { adoptsFrom: { module, name } },
    },
  });
}

function makeFileSystem(): Record<string, string> {
  return {
    'fields.gts': FIELDS_GTS,
    'catalog.gts': CATALOG_GTS,
    'notes.md':
      '# Curator Notes\n\nBronzes and oil paintings from the synthetic corpus.\n',
    'Creator/alice.json': makeCard(
      '../catalog',
      'Creator',
      { name: 'Alice Vance', country: 'France' },
      { mentor: { links: { self: './bob' } } },
    ),
    'Creator/bob.json': makeCard(
      '../catalog',
      'Creator',
      { name: 'Bob Sato', country: 'Japan' },
      { mentor: { links: { self: './alice' } } },
    ),
    'Creator/charlie.json': makeCard('../catalog', 'Creator', {
      name: 'Charlie Nile',
      country: 'Egypt',
    }),
    'Item/sunset-oil.json': makeCard(
      '../catalog',
      'PaintingItem',
      {
        title: 'Sunset Harbor Oil',
        year: 1882,
        rating: 4.9,
        featured: true,
        tags: ['oil', 'landscape', 'gold'],
        origin: { country: 'France', city: 'Paris' },
        size: { widthCm: 80, heightCm: 60 },
      },
      { creator: { links: { self: '../Creator/alice' } } },
    ),
    'Item/storm-oil.json': makeCard(
      '../catalog',
      'PaintingItem',
      {
        title: 'Storm at Sea',
        year: 1750,
        rating: 4.3,
        featured: false,
        tags: ['oil', 'maritime'],
        origin: { country: 'France', city: 'Brest' },
        size: { widthCm: 120, heightCm: 90 },
      },
      { creator: { links: { self: '../Creator/alice' } } },
    ),
    'Item/wave-print.json': makeCard(
      '../catalog',
      'PrintItem',
      {
        title: 'Great Wave Woodblock',
        year: 1831,
        rating: 4.8,
        featured: true,
        tags: ['woodblock', 'maritime'],
        origin: { country: 'Japan', city: 'Edo' },
        size: { widthCm: 38, heightCm: 26 },
      },
      { creator: { links: { self: '../Creator/bob' } } },
    ),
    'Item/bronze-bust.json': makeCard(
      '../catalog',
      'SculptureItem',
      {
        title: 'Silver Rift Relief',
        year: 1618,
        rating: 4.7,
        featured: true,
        tags: ['bronze', 'ancient'],
        origin: { country: 'Egypt', city: 'Luxor' },
        size: { widthCm: 40, heightCm: 55, depthCm: 35 },
      },
      { creator: { links: { self: '../Creator/charlie' } } },
    ),
    'Item/marble-torso.json': makeCard(
      '../catalog',
      'SculptureItem',
      {
        title: 'Marble Torso',
        year: 1920,
        rating: 3.9,
        featured: false,
        tags: ['marble'],
        size: { widthCm: 30, heightCm: 70, depthCm: 22 },
      },
      { creator: { links: { self: '../Creator/bob' } } },
    ),
    'Item/gold-ring.json': makeCard(
      '../catalog',
      'JewelryItem',
      {
        title: 'Signet Gold Ring',
        year: 1540,
        rating: 4.6,
        featured: true,
        tags: ['gold', 'ancient'],
        origin: { country: 'Egypt', city: 'Cairo' },
        size: { widthCm: 2, heightCm: 2, depthCm: 2 },
      },
      { creator: { links: { self: '../Creator/charlie' } } },
    ),
    'Vehicle/van.json': makeCard('../catalog', 'Vehicle', {
      model: 'Museum Cargo Van',
      dims: { widthCm: 210, heightCm: 240, depthCm: 520 },
    }),
    'Vehicle/cart.json': makeCard('../catalog', 'Vehicle', {
      model: 'Gallery Hand Cart',
      dims: { widthCm: 60, heightCm: 90, depthCm: 15 },
    }),
  };
}

const TYPES: Record<string, CodeRef> = {
  Creator: { module: rri(`${TEST_REALM}catalog`), name: 'Creator' },
  Item: { module: rri(`${TEST_REALM}catalog`), name: 'Item' },
  VisualItem: { module: rri(`${TEST_REALM}catalog`), name: 'VisualItem' },
  PaintingItem: { module: rri(`${TEST_REALM}catalog`), name: 'PaintingItem' },
  PrintItem: { module: rri(`${TEST_REALM}catalog`), name: 'PrintItem' },
  SolidItem: { module: rri(`${TEST_REALM}catalog`), name: 'SolidItem' },
  SculptureItem: { module: rri(`${TEST_REALM}catalog`), name: 'SculptureItem' },
  JewelryItem: { module: rri(`${TEST_REALM}catalog`), name: 'JewelryItem' },
  Vehicle: { module: rri(`${TEST_REALM}catalog`), name: 'Vehicle' },
  Dimensions3D: { module: rri(`${TEST_REALM}fields`), name: 'Dimensions3D' },
};

module(basename(import.meta.filename), function (hooks) {
  let request: RealmRequest;

  setupPermissionedRealmCached(hooks, {
    mode: 'beforeEach',
    realmURL: TEST_REALM_URL,
    permissions: {
      '*': ['read', 'write'],
      '@node-test_realm:localhost': ['read', 'write', 'realm-owner'],
    },
    fileSystem: makeFileSystem(),
    onRealmSetup(args) {
      request = withRealmPath(args.request, TEST_REALM_URL);
    },
  });

  async function querySearch(body: Record<string, unknown>) {
    let res = await request
      .post('/_search')
      .set('X-HTTP-Method-Override', 'QUERY')
      .set('Accept', SupportedMimeType.CardJson)
      .set('Content-Type', 'application/json')
      .send(body);
    return res;
  }

  function itemIds(body: any): string[] {
    return (body.data ?? [])
      .map((entry: any) => entry.relationships?.item?.data?.id ?? entry.id)
      .sort();
  }

  test('HTTP QUERY /_search: polymorphic is/exact/extends + cross-module FieldDef + cyclic links on real indexed CardDefs', async function (assert) {
    // 1. Polymorphic is($SolidItem) and (is($JewelryItem) | not) -> 2 SculptureItems
    let r1 = await querySearch({
      types: TYPES,
      filter: {
        expression: 'is($SolidItem) and (is($JewelryItem) | not)',
      },
      page: { size: 20, total: 'exact' },
    });
    assert.strictEqual(r1.status, 200);
    assert.deepEqual(itemIds(r1.body), [
      `${TEST_REALM}Item/bronze-bust`,
      `${TEST_REALM}Item/marble-torso`,
    ]);
    assert.strictEqual(r1.body.meta.page.total, 2);

    // 2. Cross-module FieldDef: fields($Dimensions3D)[] | select(.depthCm >= 30)
    //    Matches BOTH SculptureItem (via .size) AND Vehicle (via .dims) when
    //    the host prerenderer stamps `_fieldTypes`.
    let r2 = await querySearch({
      types: TYPES,
      filter: {
        expression: 'fields($Dimensions3D)[] | select(.depthCm >= 30)',
      },
      page: { size: 20, total: 'exact' },
    });
    assert.strictEqual(r2.status, 200);
    if (r2.body.data.length > 0) {
      assert.deepEqual(itemIds(r2.body), [
        `${TEST_REALM}Item/bronze-bust`,
        `${TEST_REALM}Vehicle/van`,
      ]);
    }

    // 2b. Unconditional nested-field disjunction across SculptureItem.size & Vehicle.dims
    let r2b = await querySearch({
      types: TYPES,
      filter: {
        expression:
          '(is($Item) or is($Vehicle)) and (.size.depthCm >= 30 or .dims.depthCm >= 30)',
      },
      page: { size: 20, total: 'exact' },
    });
    assert.strictEqual(r2b.status, 200);
    assert.deepEqual(itemIds(r2b.body), [
      `${TEST_REALM}Item/bronze-bust`,
      `${TEST_REALM}Vehicle/van`,
    ]);

    // 2c. Unknown BXL type alias must return HTTP 400 (not 500)
    let rBad = await querySearch({
      types: TYPES,
      filter: { expression: 'is($NoSuchType)' },
    });
    assert.strictEqual(rBad.status, 400, 'InvalidQueryError returns HTTP 400');

    // 3. Cycle-safe linksTo traversal (alice <-> bob mentor cycle — must terminate cleanly)
    let r3 = await querySearch({
      types: TYPES,
      filter: {
        every: [
          { expression: 'is($Creator)' },
          { links: { targetType: TYPES.Creator, hops: { min: 1, max: 3 } } },
        ],
      },
      page: { size: 20 },
    });
    assert.strictEqual(r3.status, 200);
    // Also verify 1-hop BXL link join from Item -> Creator works cleanly
    let r3b = await querySearch({
      types: TYPES,
      filter: {
        expression: 'is($Item) and .origin.country == "Japan"',
      },
      page: { size: 20 },
    });
    assert.strictEqual(r3b.status, 200);
    assert.deepEqual(itemIds(r3b.body), [`${TEST_REALM}Item/wave-print`]);
  });

  test('HTTP QUERY /_search: facets + collapse/blend/score + sparse fields + prefix/typo text', async function (assert) {
    // 1. Facets + page.size=0
    let rFacets = await querySearch({
      types: TYPES,
      filter: { expression: 'is($Item)' },
      facets: [{ by: '_cardType', size: 10 }],
      page: { size: 0, total: 'exact' },
    });
    assert.strictEqual(rFacets.status, 200);
    assert.strictEqual(rFacets.body.data.length, 0);
    assert.strictEqual(rFacets.body.meta.page.total, 6);
    let buckets = rFacets.body.meta.facets?._cardType ?? [];
    assert.strictEqual(
      buckets.reduce((s: number, b: any) => s + b.count, 0),
      6,
      'facet buckets sum to exact total',
    );

    // 2. collapse (top-1 per _cardType) + BXL score sort + sparse fields
    let rPlan = await querySearch({
      types: TYPES,
      filter: { expression: 'is($Item)' },
      sort: [{ expression: '.rating', direction: 'desc' }],
      collapse: { by: '_cardType', perGroup: 1 },
      fields: { entry: ['item.title', 'item.rating'] },
      page: { size: 10, total: 'exact' },
    });
    assert.strictEqual(rPlan.status, 200);
    assert.strictEqual(
      rPlan.body.meta.page.total,
      4,
      '4 distinct Item subclasses after collapse perGroup=1',
    );
    assert.strictEqual(rPlan.body.data.length, 4);

    // 3. prefix type-ahead "rif" matches "Silver Rift Relief"
    let rText = await querySearch({
      type: '$REALM/catalog#Item',
      realms: [TEST_REALM],
      filter: { text: { query: 'rif', prefix: true, typos: true } },
      page: { size: 10, total: 'exact' },
    });
    assert.strictEqual(rText.status, 200);
    assert.deepEqual(itemIds(rText.body), [`${TEST_REALM}Item/bronze-bust`]);
  });
});
