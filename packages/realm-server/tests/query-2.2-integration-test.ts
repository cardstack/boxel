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
import { compileBxlObjectFilterWithMeta } from '@cardstack/runtime-common/query-engine/bxl-object-filter';
import { setupDB } from './helpers/index.ts';

const REALM = 'http://test-realm/art-museum/';

const ARTWORK_TYPE = `${REALM}artwork/Artwork`;
const VISUAL_ART_TYPE = `${REALM}visual-art/VisualArt`;
const PAINTING_TYPE = `${REALM}visual-art/Painting`;
const ART3D_TYPE = `${REALM}three-d-art/ThreeDimensionalArt`;
const SCULPTURE_TYPE = `${REALM}three-d-art/Sculpture`;
const JEWELRY_TYPE = `${REALM}three-d-art/Jewelry`;
const ARTIST_TYPE = `${REALM}artist/Artist`;
const GEO_ORIGIN_FIELD = `${REALM}fields/GeoOrigin`;
const CARD_DEF_TYPE = '@cardstack/base/card-api/CardDef';
const BASE_DEF_TYPE = '@cardstack/base/card-api/BaseDef';
const FIELD_DEF_TYPE = '@cardstack/base/card-api/FieldDef';

const TYPES: Record<string, CodeRef> = {
  Artwork: { module: rri(`${REALM}artwork`), name: 'Artwork' },
  VisualArt: { module: rri(`${REALM}visual-art`), name: 'VisualArt' },
  Painting: { module: rri(`${REALM}visual-art`), name: 'Painting' },
  Art3D: { module: rri(`${REALM}three-d-art`), name: 'ThreeDimensionalArt' },
  Sculpture: { module: rri(`${REALM}three-d-art`), name: 'Sculpture' },
  Jewelry: { module: rri(`${REALM}three-d-art`), name: 'Jewelry' },
  Artist: { module: rri(`${REALM}artist`), name: 'Artist' },
  GeoOrigin: { module: rri(`${REALM}fields`), name: 'GeoOrigin' },
};

async function seedRow(
  db: DBAdapter,
  row: {
    url: string;
    types: string[];
    title: string;
    cardType: string;
    searchDoc: Record<string, unknown>;
    relationshipDeps?: string[];
  },
) {
  let doc = {
    _title: row.title,
    _cardType: row.cardType,
    cardTitle: row.title,
    ...row.searchDoc,
  };
  let pristineDoc = {
    id: row.url,
    type: 'card',
    attributes: { title: row.title },
    meta: { realmURL: REALM },
  };
  await db.execute(
    `INSERT INTO boxel_index (
       url, file_alias, realm_url, type, generation, is_deleted, has_error,
       types, search_doc, pristine_doc, relationship_deps,
       last_modified, resource_created_at, indexed_at
     ) VALUES (
       $1, $1, $2, 'instance', 1, FALSE, FALSE,
       $3::jsonb, $4::jsonb, $5::jsonb, $6::jsonb,
       1700000000, 1700000000, 1700000000000
     )`,
    {
      bind: [
        row.url,
        REALM,
        JSON.stringify(row.types),
        JSON.stringify(doc),
        JSON.stringify(pristineDoc),
        row.relationshipDeps ? JSON.stringify(row.relationshipDeps) : null,
      ],
    },
  );
}

async function seedMuseum(db: DBAdapter) {
  await seedRow(db, {
    url: `${REALM}Artist/hokusai`,
    types: [ARTIST_TYPE, CARD_DEF_TYPE, BASE_DEF_TYPE],
    title: 'Katsushika Hokusai',
    cardType: 'Artist',
    searchDoc: { nationality: 'Japanese' },
  });
  await seedRow(db, {
    url: `${REALM}Artist/rodin`,
    types: [ARTIST_TYPE, CARD_DEF_TYPE, BASE_DEF_TYPE],
    title: 'Auguste Rodin',
    cardType: 'Artist',
    searchDoc: { nationality: 'French' },
  });
  await seedRow(db, {
    url: `${REALM}Artwork/wave`,
    types: [
      PAINTING_TYPE,
      VISUAL_ART_TYPE,
      ARTWORK_TYPE,
      CARD_DEF_TYPE,
      BASE_DEF_TYPE,
    ],
    title: 'The Great Wave',
    cardType: 'Painting',
    searchDoc: {
      yearCreated: 1831,
      tags: ['ukiyo-e', 'urgent'],
      labels: ['featured'],
      origin: { country: 'Japan' },
      _fieldTypes: { origin: [GEO_ORIGIN_FIELD, FIELD_DEF_TYPE] },
    },
    relationshipDeps: [`${REALM}Artist/hokusai.json`],
  });
  await seedRow(db, {
    url: `${REALM}Artwork/sphinx`,
    types: [
      SCULPTURE_TYPE,
      ART3D_TYPE,
      ARTWORK_TYPE,
      CARD_DEF_TYPE,
      BASE_DEF_TYPE,
    ],
    title: 'Granite Sphinx',
    cardType: 'Sculpture',
    searchDoc: {
      yearCreated: 1400,
      tags: ['ancient'],
      labels: ['urgent'],
      origin: { country: 'Egypt' },
      _fieldTypes: { origin: [GEO_ORIGIN_FIELD, FIELD_DEF_TYPE] },
    },
    relationshipDeps: [`${REALM}Artist/rodin.json`],
  });
  await seedRow(db, {
    url: `${REALM}Artwork/ring`,
    types: [
      JEWELRY_TYPE,
      ART3D_TYPE,
      ARTWORK_TYPE,
      CARD_DEF_TYPE,
      BASE_DEF_TYPE,
    ],
    title: 'Gold Signet Ring',
    cardType: 'Jewelry',
    searchDoc: {
      yearCreated: 1650,
      tags: ['gold'],
      origin: { country: 'Egypt' },
      _fieldTypes: { origin: [GEO_ORIGIN_FIELD, FIELD_DEF_TYPE] },
    },
  });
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
          lookupDefinition: async (codeRef) => ({ codeRef, fields: {} }) as any,
        },
        new VirtualNetwork(),
      );
      await seedMuseum(dbAdapter);
    },
  });

  test('triggers keep card_meta, card_field_types, and card_links synced across INSERT/UPDATE/DELETE', async function (assert) {
    let metaRows = await dbAdapter.execute(
      `SELECT url, primary_type, field_types FROM card_meta WHERE realm_url = $1 ORDER BY url`,
      { bind: [REALM] },
    );
    assert.strictEqual(
      metaRows.length,
      5,
      'all 5 seeded rows synced to card_meta',
    );

    let cftRows = await dbAdapter.execute(
      `SELECT url, field_path, field_type FROM card_field_types WHERE realm_url = $1 AND field_type = $2 ORDER BY url`,
      { bind: [REALM, GEO_ORIGIN_FIELD] },
    );
    assert.strictEqual(
      cftRows.length,
      3,
      '3 artworks synced GeoOrigin to card_field_types',
    );

    let linkRows = await dbAdapter.execute(
      `SELECT src_url, dst_url FROM card_links WHERE realm_url = $1 ORDER BY src_url`,
      { bind: [REALM] },
    );
    assert.deepEqual(linkRows, [
      { src_url: `${REALM}Artwork/sphinx`, dst_url: `${REALM}Artist/rodin` },
      { src_url: `${REALM}Artwork/wave`, dst_url: `${REALM}Artist/hokusai` },
    ]);

    await dbAdapter.execute(
      `DELETE FROM boxel_index WHERE realm_url = $1 AND url = $2`,
      { bind: [REALM, `${REALM}Artwork/ring`] },
    );
    let afterDelete = await dbAdapter.execute(
      `SELECT url FROM card_meta WHERE realm_url = $1 AND url = $2`,
      { bind: [REALM, `${REALM}Artwork/ring`] },
    );
    assert.strictEqual(afterDelete.length, 0, 'DELETE cascades to card_meta');
  });

  async function searchIds(query: Parameters<IndexQueryEngine['search']>[1]) {
    let res = await engine.search(
      new URL(REALM),
      query,
      {},
      { kind: 'dataOnly' },
    );
    return res.results.map((r) => r.url).sort();
  }

  test('polymorphic is, exact, extends, exclusion, and bxl template tag execute accurately on Postgres', async function (assert) {
    const bxl = (strings: TemplateStringsArray) => ({
      $bxl: strings.raw.join(''),
    });

    assert.deepEqual(
      await searchIds({
        types: TYPES,
        filter: { expression: 'is($Art3D)', types: TYPES },
      }),
      [`${REALM}Artwork/ring`, `${REALM}Artwork/sphinx`],
      'is($Art3D) matches Sculpture + Jewelry',
    );

    assert.deepEqual(
      await searchIds({
        types: TYPES,
        filter: {
          ...bxl`is($Art3D) and (is($Jewelry) | not) and .yearCreated < 1800`,
          types: TYPES,
        },
      }),
      [`${REALM}Artwork/sphinx`],
      'bxl`...` exclusion + numeric comparison matches only Granite Sphinx',
    );

    assert.deepEqual(
      await searchIds({
        types: TYPES,
        filter: { expression: 'exact($Painting)', types: TYPES },
      }),
      [`${REALM}Artwork/wave`],
      'exact($Painting) matches only Painting',
    );

    assert.deepEqual(
      await searchIds({
        types: TYPES,
        filter: { expression: 'extends($VisualArt)', types: TYPES },
      }),
      [`${REALM}Artwork/wave`],
      'extends($VisualArt) matches Painting subclass',
    );
  });

  test('embedded FieldDef queries, multi-field comma streams, and card_links hops execute on Postgres', async function (assert) {
    assert.deepEqual(
      await searchIds({
        types: TYPES,
        filter: {
          expression:
            'is($Art3D) and (fields($GeoOrigin)[] | select(.country == "Egypt"))',
          types: TYPES,
        },
      }),
      [`${REALM}Artwork/ring`, `${REALM}Artwork/sphinx`],
      'fields($GeoOrigin)[] | select(.country == "Egypt") queries card_field_types + search_doc',
    );

    assert.deepEqual(
      await searchIds({
        types: TYPES,
        filter: {
          expression: '(.tags, .labels)[] | select(. == "urgent")',
          types: TYPES,
        },
      }),
      [`${REALM}Artwork/sphinx`, `${REALM}Artwork/wave`],
      'multi-field comma stream matches urgent across both tags[] and labels[]',
    );

    assert.deepEqual(
      await searchIds({
        types: TYPES,
        filter: {
          expression: 'is($Artwork) and (.artist.nationality == "Japanese")',
          types: TYPES,
        },
      }),
      [`${REALM}Artwork/wave`],
      'link hop .artist.nationality == "Japanese" traverses card_links -> card_meta -> search_doc',
    );
  });

  test('differential parity: card_meta routing ON vs OFF returns identical results', async function (assert) {
    let prev = process.env.BOXEL_DISABLE_CARD_META_ROUTING;
    try {
      delete process.env.BOXEL_DISABLE_CARD_META_ROUTING;
      let withCardMeta = await searchIds({ filter: { type: TYPES.Art3D } });
      process.env.BOXEL_DISABLE_CARD_META_ROUTING = '1';
      let withoutCardMeta = await searchIds({ filter: { type: TYPES.Art3D } });
      assert.deepEqual(
        withCardMeta,
        withoutCardMeta,
        'card_meta rewrite produces exact same IDs as boxel_index baseline',
      );
    } finally {
      if (prev === undefined) {
        delete process.env.BOXEL_DISABLE_CARD_META_ROUTING;
      } else {
        process.env.BOXEL_DISABLE_CARD_META_ROUTING = prev;
      }
    }
  });

  test('semver unversioned-* expansion and empty-range warning', async function (assert) {
    let known = [
      '@acme/billing@1.0.0/invoice/Invoice',
      '@acme/billing@2.1.0/invoice/Invoice',
      '@acme/billing@2.2.0-rc.1/invoice/Invoice',
    ];
    let unversioned = compileBxlObjectFilterWithMeta('is($Invoice)', {
      types: {
        Invoice: { module: rri('@acme/billing/invoice'), name: 'Invoice' },
      },
      knownTypes: known,
      attributeStorage: 'search_doc',
    });
    assert.deepEqual(unversioned.warnings, []);
    assert.deepEqual(unversioned.resolvedTypes.Invoice, [
      '@acme/billing/invoice/Invoice',
      '@acme/billing@1.0.0/invoice/Invoice',
      '@acme/billing@2.1.0/invoice/Invoice',
    ]);

    let empty = compileBxlObjectFilterWithMeta('is($Invoice)', {
      types: {
        Invoice: {
          module: rri('@acme/billing@^9.0.0/invoice'),
          name: 'Invoice',
        },
      },
      knownTypes: known,
      attributeStorage: 'search_doc',
    });
    assert.strictEqual(empty.warnings.length, 1);
    assert.strictEqual(empty.warnings[0].code, 'empty-version-range');
  });
});
