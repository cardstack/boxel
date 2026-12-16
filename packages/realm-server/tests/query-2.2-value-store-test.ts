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

const REALM = 'http://test-realm/value-store/';
const ARTWORK_TYPE = `${REALM}artwork/Artwork`;
const DIMENSIONS_TYPE = `${REALM}dimensions/Dimensions`;
const CARD_DEF_TYPE = '@cardstack/base/card-api/CardDef';
const BASE_DEF_TYPE = '@cardstack/base/card-api/BaseDef';

const TYPES: Record<string, CodeRef> = {
  Artwork: { module: rri(`${REALM}artwork`), name: 'Artwork' },
  Dimensions: { module: rri(`${REALM}dimensions`), name: 'Dimensions' },
};

async function seedArtwork(
  db: DBAdapter,
  id: string,
  attrs: {
    title: string;
    culture: string;
    yearCreated: number;
    featured: boolean;
    tags: string[];
    size?: { widthCm: number; heightCm: number };
  },
) {
  let url = `${REALM}Artwork/${id}`;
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
        JSON.stringify([ARTWORK_TYPE, CARD_DEF_TYPE, BASE_DEF_TYPE]),
        JSON.stringify({
          _title: attrs.title,
          _cardType: 'Artwork',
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
  if (attrs.size) {
    await db.execute(
      `INSERT INTO card_field_types (realm_url, url, type, field_path, field_type)
       VALUES ($1, $2, 'instance', 'size', $3)
       ON CONFLICT DO NOTHING`,
      { bind: [REALM, url, DIMENSIONS_TYPE] },
    );
  }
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
          lookupDefinition: async (codeRef) => ({
            type: 'card-def',
            codeRef,
            displayName: null,
            fields: {},
            fieldDefs: {},
          }),
        },
        new VirtualNetwork(),
      );
      await seedArtwork(dbAdapter, 'mask', {
        title: 'Gold Funerary Mask',
        culture: 'Egyptian',
        yearCreated: -1323,
        featured: true,
        tags: ['gold', 'royal', 'ancient'],
        size: { widthCm: 39, heightCm: 54 },
      });
      await seedArtwork(dbAdapter, 'vase', {
        title: 'Terracotta Amphora',
        culture: 'Greek',
        yearCreated: -530,
        featured: false,
        tags: ['ceramic', 'ancient'],
        size: { widthCm: 24, heightCm: 61 },
      });
      await seedArtwork(dbAdapter, 'screen', {
        title: 'Folding Screen of Irises',
        culture: 'Japanese',
        yearCreated: 1701,
        featured: true,
        tags: ['gold', 'botanical'],
        size: { widthCm: 358, heightCm: 151 },
      });
    },
  });

  test('sync trigger populates, updates, and cleans up boxel_index_values automatically', async function (assert) {
    let rows = (await dbAdapter.execute(
      `SELECT vp.path, v.txt, v.num
       FROM boxel_index_values v
       JOIN boxel_index_value_paths vp ON vp.id = v.path_id
       JOIN boxel_index_value_cards vc ON vc.id = v.card_id
       WHERE vc.url = $1
       ORDER BY vp.path, v.txt NULLS LAST, v.num NULLS LAST`,
      { bind: [`${REALM}Artwork/mask`] },
    )) as Array<{ path: string; txt: string | null; num: number | null }>;

    assert.ok(
      rows.some((r) => r.path === 'yearCreated' && r.num === -1323),
      'numeric leaf materialized in num column',
    );
    assert.ok(
      rows.some((r) => r.path === 'featured' && r.txt === 'true'),
      'boolean leaf materialized in txt column',
    );
    assert.ok(
      rows.some((r) => r.path === 'tags' && r.txt === 'gold'),
      'array elements unnested under parent path',
    );
    assert.ok(
      rows.some((r) => r.path === 'size.widthCm' && r.num === 39),
      'nested FieldDef leaf materialized with dotted path',
    );

    // Update yearCreated and verify old value is replaced
    await dbAdapter.execute(
      `UPDATE boxel_index
       SET search_doc = jsonb_set(search_doc, '{yearCreated}', '-1300')
       WHERE url = $1`,
      { bind: [`${REALM}Artwork/mask`] },
    );
    let updated = (await dbAdapter.execute(
      `SELECT v.num FROM boxel_index_values v
       JOIN boxel_index_value_paths vp ON vp.id = v.path_id
       JOIN boxel_index_value_cards vc ON vc.id = v.card_id
       WHERE vc.url = $1 AND vp.path = 'yearCreated'`,
      { bind: [`${REALM}Artwork/mask`] },
    )) as Array<{ num: number }>;
    assert.deepEqual(
      updated.map((r) => r.num),
      [-1300],
      'UPDATE refreshes value-store rows',
    );

    // Soft-delete clears value-store rows
    await dbAdapter.execute(
      `UPDATE boxel_index SET is_deleted = TRUE WHERE url = $1`,
      { bind: [`${REALM}Artwork/mask`] },
    );
    let afterDelete = (await dbAdapter.execute(
      `SELECT COUNT(*)::int AS cnt FROM boxel_index_values v
       JOIN boxel_index_value_cards vc ON vc.id = v.card_id
       WHERE vc.url = $1`,
      { bind: [`${REALM}Artwork/mask`] },
    )) as Array<{ cnt: number }>;
    assert.strictEqual(
      afterDelete[0].cnt,
      0,
      'soft-delete removes value-store rows',
    );
  });

  test('differential parity: value_store matches search_doc across numeric, boolean, stream, and nested FieldDef queries', async function (assert) {
    let queries = [
      'is($Artwork) and .yearCreated < 0',
      'is($Artwork) and .featured == true',
      'is($Artwork) and ((.culture, .tags)[] | select(. == "gold"))',
      'is($Artwork) and (fields($Dimensions)[] | select(.widthCm >= 35))',
      'is($Artwork) and (.culture | contains("Egypt"))',
    ];

    let expectedUrls: string[][] = [
      [`${REALM}Artwork/mask`, `${REALM}Artwork/vase`],
      [`${REALM}Artwork/mask`, `${REALM}Artwork/screen`],
      [`${REALM}Artwork/mask`, `${REALM}Artwork/screen`],
      [`${REALM}Artwork/mask`, `${REALM}Artwork/screen`],
      [`${REALM}Artwork/mask`],
    ];

    for (let idx = 0; idx < queries.length; idx++) {
      let expr = queries[idx];
      delete process.env.BOXEL_DISABLE_VALUE_STORE;
      let vsRes = await engine.search(
        new URL(REALM),
        { types: TYPES, filter: { expression: expr, types: TYPES } },
        {},
        { kind: 'dataOnly' },
      );

      process.env.BOXEL_DISABLE_VALUE_STORE = '1';
      let sdRes = await engine.search(
        new URL(REALM),
        { types: TYPES, filter: { expression: expr, types: TYPES } },
        {},
        { kind: 'dataOnly' },
      );
      delete process.env.BOXEL_DISABLE_VALUE_STORE;

      let vsUrls = vsRes.results.map((r) => r.url).sort();
      let sdUrls = sdRes.results.map((r) => r.url).sort();

      assert.deepEqual(
        vsUrls,
        sdUrls,
        `value_store == search_doc parity for: ${expr}`,
      );
      assert.deepEqual(
        vsUrls,
        expectedUrls[idx].slice().sort(),
        `exact expected results for: ${expr}`,
      );
    }
  });

  test('cross-type covering indexes exist on boxel_index_values', async function (assert) {
    let idxs = (await dbAdapter.execute(
      `SELECT indexname FROM pg_indexes WHERE tablename = 'boxel_index_values' ORDER BY indexname`,
    )) as Array<{ indexname: string }>;
    let names = idxs.map((r) => r.indexname);
    assert.ok(
      names.includes('idx_biv_realm_path_num'),
      'numeric cross-type covering index exists',
    );
    assert.ok(
      names.includes('idx_biv_realm_path_txt'),
      'text cross-type covering index exists',
    );
    assert.ok(
      names.includes('idx_biv_card_id'),
      'card_id trigger-maintenance index exists',
    );
  });
});
