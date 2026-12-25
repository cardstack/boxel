import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
  IndexQueryEngine,
  VirtualNetwork,
  combineSearchEntryResults,
  parseSearchEntryQueryFromPayload,
  type DBAdapter,
  rri,
  type CodeRef,
} from '@cardstack/runtime-common';
import { setupDB } from './helpers/index.ts';

const REALM = 'http://test-realm/facets-lab/';
const ARTWORK_TYPE = `${REALM}artwork/Artwork`;
const ART3D_TYPE = `${REALM}three-d-art/ThreeDimensionalArt`;
const PAINTING_TYPE = `${REALM}visual-art/Painting`;
const SCULPTURE_TYPE = `${REALM}three-d-art/Sculpture`;
const JEWELRY_TYPE = `${REALM}three-d-art/Jewelry`;
const CARD_DEF_TYPE = '@cardstack/base/card-api/CardDef';
const BASE_DEF_TYPE = '@cardstack/base/card-api/BaseDef';

const TYPES: Record<string, CodeRef> = {
  Artwork: { module: rri(`${REALM}artwork`), name: 'Artwork' },
  Art3D: { module: rri(`${REALM}three-d-art`), name: 'ThreeDimensionalArt' },
  Painting: { module: rri(`${REALM}visual-art`), name: 'Painting' },
  Sculpture: { module: rri(`${REALM}three-d-art`), name: 'Sculpture' },
  Jewelry: { module: rri(`${REALM}three-d-art`), name: 'Jewelry' },
};

async function seedCard(
  db: DBAdapter,
  row: {
    url: string;
    types: string[];
    title: string;
    cardType: string;
    searchDoc: Record<string, unknown>;
  },
) {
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
        row.url,
        REALM,
        JSON.stringify(row.types),
        JSON.stringify({
          _title: row.title,
          _cardType: row.cardType,
          cardTitle: row.title,
          ...row.searchDoc,
        }),
        JSON.stringify({
          id: row.url,
          type: 'card',
          attributes: { title: row.title },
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
          lookupDefinition: async (codeRef) => ({ codeRef, fields: {} }) as any,
        },
        new VirtualNetwork(),
      );
      await seedCard(dbAdapter, {
        url: `${REALM}Artwork/1`,
        types: [PAINTING_TYPE, ARTWORK_TYPE, CARD_DEF_TYPE, BASE_DEF_TYPE],
        title: 'Wave',
        cardType: 'Painting',
        searchDoc: { culture: 'Japan', tags: ['ukiyo-e', 'blue'] },
      });
      await seedCard(dbAdapter, {
        url: `${REALM}Artwork/2`,
        types: [PAINTING_TYPE, ARTWORK_TYPE, CARD_DEF_TYPE, BASE_DEF_TYPE],
        title: 'Fuji',
        cardType: 'Painting',
        searchDoc: { culture: 'Japan', tags: ['ukiyo-e'] },
      });
      await seedCard(dbAdapter, {
        url: `${REALM}Artwork/3`,
        types: [
          SCULPTURE_TYPE,
          ART3D_TYPE,
          ARTWORK_TYPE,
          CARD_DEF_TYPE,
          BASE_DEF_TYPE,
        ],
        title: 'Sphinx',
        cardType: 'Sculpture',
        searchDoc: { culture: 'Egypt', tags: ['ancient', 'blue'] },
      });
      await seedCard(dbAdapter, {
        url: `${REALM}Artwork/4`,
        types: [
          JEWELRY_TYPE,
          ART3D_TYPE,
          ARTWORK_TYPE,
          CARD_DEF_TYPE,
          BASE_DEF_TYPE,
        ],
        title: 'Signet',
        cardType: 'Jewelry',
        searchDoc: { culture: null, tags: ['ancient'] },
      });
    },
  });

  test('card_meta facets (_realm and _cardType) compute exact counts with limit and hasMore in one query', async function (assert) {
    let res = await engine.search(
      new URL(REALM),
      {
        facets: [{ by: '_realm' }, { by: '_cardType', limit: 2 }],
        page: { size: 1, total: 'exact' },
      },
      {},
      { kind: 'dataOnly' },
    );

    assert.strictEqual(res.meta.page.total, 4);
    assert.deepEqual(res.meta.facets, [
      {
        by: '_realm',
        buckets: [{ value: REALM, count: 4 }],
      },
      {
        by: '_cardType',
        buckets: [
          { value: 'Painting', count: 2 },
          { value: 'Jewelry', count: 1 },
        ],
        hasMore: true,
      },
    ]);
  });

  test('search_doc scalar, missing, and array facets compose with Query 2.2 bxl filters', async function (assert) {
    let res = await engine.search(
      new URL(REALM),
      {
        types: TYPES,
        filter: {
          expression: 'is($Artwork)',
          types: TYPES,
        },
        facets: [{ by: 'culture', missing: true }, { by: 'tags' }],
        page: { size: 1, total: 'capped' },
      },
      {},
      { kind: 'dataOnly' },
    );

    assert.strictEqual(res.meta.page.total, 4);
    assert.deepEqual(res.meta.facets, [
      {
        by: 'culture',
        buckets: [
          { value: 'Japan', count: 2 },
          { value: 'Egypt', count: 1 },
          { value: null, count: 1 },
        ],
      },
      {
        by: 'tags',
        buckets: [
          { value: 'ancient', count: 2 },
          { value: 'blue', count: 2 },
          { value: 'ukiyo-e', count: 2 },
        ],
      },
    ]);
  });

  test('search-entry parses facets and combineSearchEntryResults merges per-realm facet counts', async function (assert) {
    let parsed = parseSearchEntryQueryFromPayload({
      facets: [{ by: 'item._cardType', limit: 2 }, { by: '_realm' }],
      page: { size: 10, total: 'capped' },
    });
    assert.deepEqual(parsed.itemQuery.facets, [
      { by: '_cardType', limit: 2 },
      { by: '_realm' },
    ]);

    let merged = combineSearchEntryResults(
      [
        {
          data: [],
          meta: {
            page: { total: 3 },
            facets: [
              {
                by: '_cardType',
                buckets: [
                  { value: 'Painting', count: 2 },
                  { value: 'Jewelry', count: 1 },
                ],
              },
            ],
          },
        },
        {
          data: [],
          meta: {
            page: { total: 4 },
            facets: [
              {
                by: '_cardType',
                buckets: [
                  { value: 'Sculpture', count: 3 },
                  { value: 'Painting', count: 1 },
                ],
              },
            ],
          },
        },
      ],
      2,
      parsed.itemQuery.facets,
    );

    assert.strictEqual(merged.meta.page.total, 7);
    assert.deepEqual(merged.meta.facets as any, {
      _cardType: [
        { value: 'Painting', count: 3 },
        { value: 'Sculpture', count: 3 },
      ],
      _realm: [],
    });
  });
});
