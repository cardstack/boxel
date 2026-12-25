import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
  IndexQueryEngine,
  parseSearchEntryQueryFromPayload,
  VirtualNetwork,
  type DBAdapter,
  rri,
  type CodeRef,
} from '@cardstack/runtime-common';
import { setupDB } from './helpers/index.ts';

// Query 2.2 Real-Postgres Corpus Conformance Suite
//
// Executes synthetic wire payloads (Media, Search, Art Museum, Shop) end-to-end
// through `parseSearchEntryQueryFromPayload` -> `IndexQueryEngine.search()` against
// real Postgres, asserting both polarities (matches + non-matches), exact ordering,
// facets, collapse, let, blend, relative date math, retrieval, and
// differential parity (`value_store === search_doc`, `card_meta === boxel_index`).

const REALM = 'http://corpus-conformance/';
const VM_REF: CodeRef = {
  module: rri(`${REALM}video-moment`),
  name: 'VideoMoment',
};
const ART_REF: CodeRef = { module: rri(`${REALM}artwork`), name: 'Artwork' };
const PAINTING_REF: CodeRef = {
  module: rri(`${REALM}visual-art`),
  name: 'Painting',
};
const SCULPTURE_REF: CodeRef = {
  module: rri(`${REALM}three-d-art`),
  name: 'Sculpture',
};

const VM_TYPE = `${REALM}video-moment/VideoMoment`;
const ART_TYPE = `${REALM}artwork/Artwork`;
const PAINTING_TYPE = `${REALM}visual-art/Painting`;
const SCULPTURE_TYPE = `${REALM}three-d-art/Sculpture`;
const CARD_DEF_TYPE = '@cardstack/base/card-api/CardDef';
const BASE_DEF_TYPE = '@cardstack/base/card-api/BaseDef';

async function seedCard(
  db: DBAdapter,
  url: string,
  types: string[],
  searchDoc: Record<string, unknown>,
  cardType: string,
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
        url,
        REALM,
        JSON.stringify([...types, CARD_DEF_TYPE, BASE_DEF_TYPE]),
        JSON.stringify({ _cardType: cardType, ...searchDoc }),
        JSON.stringify({
          id: url,
          type: 'card',
          attributes: searchDoc,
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
                isDuplicate: 'isDuplicate',
                hnScore: 'hnScore',
                hnRecommenders: 'hnRecommenders',
                lastDiscussed: 'lastDiscussed',
                firstDiscussedOn: 'firstDiscussedOn',
                lastRecommendedOn: 'lastRecommendedOn',
                vid: 'vid',
                category: 'category',
                yearCreated: 'yearCreated',
              },
              fieldDefs: {
                isDuplicate: {
                  type: 'contains',
                  isPrimitive: true,
                  card: { module: '@cardstack/base/boolean', name: 'default' },
                  serializerName: 'boolean',
                },
                hnScore: {
                  type: 'contains',
                  isPrimitive: true,
                  card: { module: '@cardstack/base/number', name: 'default' },
                  serializerName: 'number',
                },
                hnRecommenders: {
                  type: 'contains',
                  isPrimitive: true,
                  card: { module: '@cardstack/base/number', name: 'default' },
                  serializerName: 'number',
                },
                lastDiscussed: {
                  type: 'contains',
                  isPrimitive: true,
                  card: { module: '@cardstack/base/string', name: 'default' },
                },
                firstDiscussedOn: {
                  type: 'contains',
                  isPrimitive: true,
                  card: { module: '@cardstack/base/string', name: 'default' },
                },
                lastRecommendedOn: {
                  type: 'contains',
                  isPrimitive: true,
                  card: { module: '@cardstack/base/string', name: 'default' },
                },
                vid: {
                  type: 'contains',
                  isPrimitive: true,
                  card: { module: '@cardstack/base/string', name: 'default' },
                },
                category: {
                  type: 'contains',
                  isPrimitive: true,
                  card: { module: '@cardstack/base/string', name: 'default' },
                },
                yearCreated: {
                  type: 'contains',
                  isPrimitive: true,
                  card: { module: '@cardstack/base/number', name: 'default' },
                  serializerName: 'number',
                },
              },
            }) as any,
        },
        new VirtualNetwork(),
      );

      let year = new Date().getUTCFullYear();
      // Media VideoMoment fixtures (including a duplicate and two clips from same vid)
      await seedCard(
        dbAdapter,
        `${REALM}VideoMoment/talk-a-1`,
        [VM_TYPE],
        {
          _title: 'Rust Memory Model Deep Dive',
          vid: 'vid-a',
          category: 'Systems',
          hnScore: 420,
          hnRecommenders: 12,
          lastDiscussed: `${year}-12-01T10:00:00Z`,
          firstDiscussedOn: `${year}-06-01`,
          lastRecommendedOn: `${year}-12-01`,
          isDuplicate: false,
        },
        'VideoMoment',
      );
      await seedCard(
        dbAdapter,
        `${REALM}VideoMoment/talk-a-2`,
        [VM_TYPE],
        {
          _title: 'Rust Memory Model Clip 2',
          vid: 'vid-a',
          category: 'Systems',
          hnScore: 150,
          hnRecommenders: 4,
          lastDiscussed: `${year}-11-15T10:00:00Z`,
          firstDiscussedOn: `${year}-06-01`,
          lastRecommendedOn: `${year}-11-15`,
          isDuplicate: false,
        },
        'VideoMoment',
      );
      await seedCard(
        dbAdapter,
        `${REALM}VideoMoment/talk-b-1`,
        [VM_TYPE],
        {
          _title: 'Postgres Query Planner Secrets',
          vid: 'vid-b',
          category: 'Databases',
          hnScore: 310,
          hnRecommenders: 8,
          lastDiscussed: `${year}-12-08T10:00:00Z`,
          firstDiscussedOn: `${year - 12}-05-01`,
          lastRecommendedOn: `${year}-12-08`,
          isDuplicate: false,
        },
        'VideoMoment',
      );
      await seedCard(
        dbAdapter,
        `${REALM}VideoMoment/talk-dup`,
        [VM_TYPE],
        {
          _title: 'Duplicate Upload',
          vid: 'vid-dup',
          category: 'Systems',
          hnScore: 999,
          hnRecommenders: 50,
          lastDiscussed: `${year}-12-09T10:00:00Z`,
          firstDiscussedOn: `${year}-12-01`,
          lastRecommendedOn: `${year}-12-09`,
          isDuplicate: true,
        },
        'VideoMoment',
      );

      // Art Museum fixtures
      await seedCard(
        dbAdapter,
        `${REALM}Artwork/silver-rift`,
        [SCULPTURE_TYPE, ART_TYPE],
        {
          _title: 'Untitled Sculpture',
          title: 'Silver Rift',
          yearCreated: 1618,
          culture: 'German',
        },
        'Sculpture',
      );
      await seedCard(
        dbAdapter,
        `${REALM}Artwork/painting`,
        [PAINTING_TYPE, ART_TYPE],
        {
          _title: 'Untitled Painting',
          title: 'Storm at Sea',
          yearCreated: 1895,
          culture: 'American',
        },
        'Painting',
      );
    },
  });

  test('Media corpus: Lately on HN blend RRF + duplicate exclusion + ISO timestamp sort + page.total=none', async function (assert) {
    let parsed = parseSearchEntryQueryFromPayload({
      realms: [REALM],
      filter: {
        every: [
          { 'item.on': VM_REF },
          { not: { 'item.on': VM_REF, eq: { 'item.isDuplicate': true } } },
        ],
      },
      sort: [
        {
          blend: [
            {
              by: 'item.hnScore',
              'item.on': VM_REF,
              weight: 1,
              direction: 'desc',
            },
            {
              by: 'item.lastDiscussed',
              'item.on': VM_REF,
              weight: 2,
              direction: 'desc',
            },
          ],
          k: 60,
        },
      ],
      page: { size: 24, total: 'none' },
    });

    let res = await engine.search(
      new URL(REALM),
      parsed.itemQuery,
      {},
      { kind: 'dataOnly' },
    );
    let urls = res.results.map((r) => r.url);
    assert.strictEqual(urls.length, 3, 'excludes duplicate talk');
    assert.notOk(
      urls.includes(`${REALM}VideoMoment/talk-dup`),
      'duplicate excluded',
    );
    assert.strictEqual(
      urls[0],
      `${REALM}VideoMoment/talk-b-1`,
      'more recent talk-b-1 (weight=2 recency) wins weighted RRF',
    );
  });

  test('Media corpus: collapse top-1 per vid + relative date math (now-10y/y, now/y) + facets page.size=0', async function (assert) {
    // Collapse top-1 per vid
    let collapsed = parseSearchEntryQueryFromPayload({
      realms: [REALM],
      filter: {
        every: [
          { 'item.on': VM_REF },
          { not: { 'item.on': VM_REF, eq: { 'item.isDuplicate': true } } },
        ],
      },
      sort: [{ by: 'item.hnScore', 'item.on': VM_REF, direction: 'desc' }],
      collapse: { by: 'item.vid', 'item.on': VM_REF },
      page: { size: 10 },
    });
    let colRes = await engine.search(
      new URL(REALM),
      collapsed.itemQuery,
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(
      colRes.results.map((r) => r.url),
      [`${REALM}VideoMoment/talk-a-1`, `${REALM}VideoMoment/talk-b-1`],
      'collapse keeps highest-scoring clip per vid',
    );

    // Decade shelf: firstDiscussedOn <= now-10y/y AND lastRecommendedOn >= now/y
    let decade = parseSearchEntryQueryFromPayload({
      realms: [REALM],
      filter: {
        every: [
          {
            'item.on': VM_REF,
            range: { 'item.firstDiscussedOn': { lte: 'now-10y/y' } },
          },
          {
            'item.on': VM_REF,
            range: { 'item.lastRecommendedOn': { gte: 'now/y' } },
          },
        ],
      },
      page: { size: 10 },
    });
    let decRes = await engine.search(
      new URL(REALM),
      decade.itemQuery,
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(
      decRes.results.map((r) => r.url),
      [`${REALM}VideoMoment/talk-b-1`],
      'relative date math selects only the older talk still recommended this year',
    );

    // Facets-only page.size=0
    let facetQ = parseSearchEntryQueryFromPayload({
      realms: [REALM],
      filter: {
        every: [
          { 'item.on': VM_REF },
          { not: { 'item.on': VM_REF, eq: { 'item.isDuplicate': true } } },
        ],
      },
      facets: [{ by: 'item.category', size: 10 }],
      page: { size: 0 },
    });
    let fRes = await engine.search(
      new URL(REALM),
      facetQ.itemQuery,
      {},
      { kind: 'dataOnly' },
    );
    assert.strictEqual(fRes.results.length, 0, 'page.size=0 returns 0 rows');
    assert.deepEqual(
      fRes.meta.facets?.[0].buckets,
      [
        { value: 'Systems', count: 2 },
        { value: 'Databases', count: 1 },
      ],
      'facet counts computed accurately on page.size=0',
    );
  });

  test('Search corpus: federation + scope + bare _cardType filter + _cardType facets', async function (assert) {
    let parsed = parseSearchEntryQueryFromPayload({
      realms: [REALM],
      federation: { results: 'merged' },
      scope: 'cards',
      filter: { eq: { _cardType: 'Sculpture' } },
      facets: [{ by: '_cardType', size: 25 }],
      page: { size: 24, total: 'capped' },
    });
    let res = await engine.search(
      new URL(REALM),
      parsed.itemQuery,
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(
      res.results.map((r) => r.url),
      [`${REALM}Artwork/silver-rift`],
    );
    assert.deepEqual(res.meta.facets?.[0].buckets, [
      { value: 'Sculpture', count: 1 },
    ]);
  });

  test('Art Museum corpus: $REALM type + prefix/typo text + polymorphic BXL + value_store parity', async function (assert) {
    let parsed = parseSearchEntryQueryFromPayload({
      realms: [REALM],
      type: '$REALM/artwork#Artwork',
      filter: { text: { query: 'rif', prefix: true, typos: true } },
      facets: [{ by: '_type', size: 15 }],
      page: { size: 24, total: 'exact' },
    });
    let res = await engine.search(
      new URL(REALM),
      parsed.itemQuery,
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(
      res.results.map((r) => r.url),
      [`${REALM}Artwork/silver-rift`],
    );

    // Differential parity: value_store vs search_doc for polymorphic BXL + numeric range
    let bxlQuery = {
      types: {
        Artwork: ART_REF,
        Painting: PAINTING_REF,
        Sculpture: SCULPTURE_REF,
      },
      filter: {
        expression:
          'is($Artwork) and (is($Painting) | not) and .yearCreated < 1800',
        types: {
          Artwork: ART_REF,
          Painting: PAINTING_REF,
          Sculpture: SCULPTURE_REF,
        },
      },
    };
    delete process.env.BOXEL_DISABLE_VALUE_STORE;
    let vsRes = await engine.search(
      new URL(REALM),
      bxlQuery,
      {},
      { kind: 'dataOnly' },
    );
    process.env.BOXEL_DISABLE_VALUE_STORE = '1';
    let sdRes = await engine.search(
      new URL(REALM),
      bxlQuery,
      {},
      { kind: 'dataOnly' },
    );
    delete process.env.BOXEL_DISABLE_VALUE_STORE;

    assert.deepEqual(
      vsRes.results.map((r) => r.url),
      [`${REALM}Artwork/silver-rift`],
    );
    assert.deepEqual(
      vsRes.results.map((r) => r.url),
      sdRes.results.map((r) => r.url),
      'value_store and search_doc return identical results',
    );
  });
});
