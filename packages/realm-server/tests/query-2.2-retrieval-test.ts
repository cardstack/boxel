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

const REALM = 'http://test-realm/retrieval-lab/';
const ARTICLE_TYPE = `${REALM}article/Article`;
const CARD_DEF_TYPE = '@cardstack/base/card-api/CardDef';
const BASE_DEF_TYPE = '@cardstack/base/card-api/BaseDef';

const TYPES: Record<string, CodeRef> = {
  Article: { module: rri(`${REALM}article`), name: 'Article' },
};

async function seedArticle(
  db: DBAdapter,
  id: string,
  opts: {
    title: string;
    code: string;
    summary: string;
    passages?: Array<{ heading: string; body: string }>;
    embedding?: number[];
  },
) {
  let url = `${REALM}Article/${id}`;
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
        JSON.stringify([ARTICLE_TYPE, CARD_DEF_TYPE, BASE_DEF_TYPE]),
        JSON.stringify({
          _title: opts.title,
          _cardType: 'Article',
          code: opts.code,
          summary: opts.summary,
        }),
        JSON.stringify({
          id: url,
          type: 'card',
          attributes: { title: opts.title },
          meta: { realmURL: REALM },
        }),
      ],
    },
  );
  if (opts.passages) {
    for (let idx = 0; idx < opts.passages.length; idx++) {
      let p = opts.passages[idx];
      await db.execute(
        `INSERT INTO card_passages (realm_url, url, type, passage_index, heading, body)
         VALUES ($1, $2, 'instance', $3, $4, $5)`,
        { bind: [REALM, url, idx, p.heading, p.body] },
      );
    }
  }
  if (opts.embedding) {
    await db.execute(
      `INSERT INTO card_embeddings (realm_url, url, type, field_path, model, dims, vec)
       VALUES ($1, $2, 'instance', '', 'default', $3, $4::double precision[])`,
      {
        bind: [
          REALM,
          url,
          opts.embedding.length,
          `{${opts.embedding.join(',')}}`,
        ],
      },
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
          lookupDefinition: async (codeRef) =>
            ({ codeRef, fields: {}, fieldDefs: {} }) as any,
        },
        new VirtualNetwork(),
      );
      await seedArticle(dbAdapter, 'postgres', {
        title: 'PostgreSQL Query Planner Internals',
        code: 'ENG-2026-01',
        summary:
          'Covering indexes and bitmap heap scans for algebraic queries.',
        passages: [
          {
            heading: 'Optimizer',
            body: 'The relational optimizer rewrites predicates onto narrow tables.',
          },
          {
            heading: 'log',
            body: '2026-12-09T12:00:00Z [ERROR] timeout connecting to replica-2',
          },
        ],
        embedding: [1, 0, 0],
      });
      await seedArticle(dbAdapter, 'ceramics', {
        title: 'Ancient Greek Terracotta Pottery',
        code: 'ART-1998-04',
        summary: 'Black-figure amphorae from classical Athens.',
        passages: [
          {
            heading: 'Kiln Technique',
            body: 'Three-stage firing produces glossy iron-oxide slip.',
          },
          {
            heading: 'log',
            body: '2026-12-09T12:05:00Z [INFO] catalog import completed cleanly',
          },
        ],
        embedding: [0, 1, 0],
      });
      await seedArticle(dbAdapter, 'vectors', {
        title: 'Semantic Vector Retrieval Guide',
        code: 'eng-2026-09',
        summary: 'Cosine similarity and HNSW nearest neighbors.',
        passages: [
          {
            heading: 'Optimizer',
            body: 'Approximate nearest-neighbor graphs accelerate cosine search.',
          },
        ],
        embedding: [0.95, 0.05, 0],
      });
    },
  });

  test('text filter supports weighted full-text, prefix type-ahead, typo tolerance, and title scope', async function (assert) {
    // Full-text on body summary
    let fts = await engine.search(
      new URL(REALM),
      { filter: { text: { query: 'algebraic bitmap' } } },
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(
      fts.results.map((r) => r.url),
      [`${REALM}Article/postgres`],
      'weighted search_tsv matches summary terms',
    );

    // Prefix type-ahead
    let prefix = await engine.search(
      new URL(REALM),
      { filter: { text: { query: 'postg plan', prefix: true } } },
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(
      prefix.results.map((r) => r.url),
      [`${REALM}Article/postgres`],
      'prefix type-ahead matches partial tokens',
    );

    // Typo tolerance via pg_trgm word_similarity
    let typo = await engine.search(
      new URL(REALM),
      { filter: { text: { query: 'Terracota', typos: true } } },
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(
      typo.results.map((r) => r.url),
      [`${REALM}Article/ceramics`],
      'typo-tolerant search matches misspelled title via pg_trgm',
    );

    // Title-only scope excludes summary-only match
    let titleOnly = await engine.search(
      new URL(REALM),
      { filter: { text: { query: 'amphorae', scope: 'title' } } },
      {},
      { kind: 'dataOnly' },
    );
    assert.strictEqual(
      titleOnly.results.length,
      0,
      'scope: "title" ignores terms that only appear in summary',
    );
  });

  test('pattern filter matches regex case-sensitively and case-insensitively and rejects ReDoS', async function (assert) {
    let sensitive = await engine.search(
      new URL(REALM),
      { filter: { pattern: { field: 'code', regex: '^ENG-2026-[0-9]{2}$' } } },
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(
      sensitive.results.map((r) => r.url),
      [`${REALM}Article/postgres`],
    );

    let insensitive = await engine.search(
      new URL(REALM),
      {
        filter: {
          pattern: {
            field: 'code',
            regex: '^ENG-2026-[0-9]{2}$',
            caseInsensitive: true,
          },
        },
      },
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(insensitive.results.map((r) => r.url).sort(), [
      `${REALM}Article/postgres`,
      `${REALM}Article/vectors`,
    ]);

    await assert.rejects(
      engine.search(
        new URL(REALM),
        { filter: { pattern: { field: 'code', regex: '(a+)+$' } } },
        {},
        { kind: 'dataOnly' },
      ),
      /nested quantifiers/,
      'rejects pathological ReDoS regex',
    );
  });

  test('within passage filter, near semantic vector filter, and logLines filter compose with Query 2.2 types', async function (assert) {
    // Passage search scoped by heading
    let passages = await engine.search(
      new URL(REALM),
      {
        filter: {
          every: [
            { expression: 'is($Article)', types: TYPES },
            { within: { query: 'relational optimizer', heading: 'Optimizer' } },
          ],
        },
      },
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(
      passages.results.map((r) => r.url),
      [`${REALM}Article/postgres`],
      'within matches passage body + heading',
    );

    // Semantic vector cosine similarity
    let nearest = await engine.search(
      new URL(REALM),
      {
        filter: {
          every: [
            { expression: 'is($Article)', types: TYPES },
            { near: { vector: [1, 0, 0], maxDistance: 0.1 } },
          ],
        },
      },
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(
      nearest.results.map((r) => r.url).sort(),
      [`${REALM}Article/postgres`, `${REALM}Article/vectors`],
      'near returns articles within cosine distance 0.1 of [1,0,0]',
    );

    // Structured logLines query
    let logs = await engine.search(
      new URL(REALM),
      {
        filter: {
          logLines: { level: 'error', contains: 'replica-2' },
        },
      },
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(
      logs.results.map((r) => r.url),
      [`${REALM}Article/postgres`],
      'logLines matches [ERROR] + substring in log passages',
    );
  });

  test('regression: wire entry query with top-level $REALM type + prefix/typo text matches card title field when _title is generic', async function (assert) {
    let url = `${REALM}Article/silver-rift`;
    await dbAdapter.execute(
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
          JSON.stringify([ARTICLE_TYPE, CARD_DEF_TYPE, BASE_DEF_TYPE]),
          JSON.stringify({
            _title: 'Untitled Sculpture',
            _cardType: 'Sculpture',
            title: 'Silver Rift',
            medium: 'Steel and walnut',
          }),
          JSON.stringify({
            id: url,
            type: 'card',
            attributes: { title: 'Silver Rift' },
            meta: { realmURL: REALM },
          }),
        ],
      },
    );

    let parsed = parseSearchEntryQueryFromPayload({
      realms: [REALM],
      type: '$REALM/article#Article',
      filter: { text: { query: 'rif', prefix: true, typos: true } },
      facets: [{ by: '_type', size: 15 }],
      page: { size: 24, number: 0, total: 'exact' },
    });

    let res = await engine.search(
      new URL(REALM),
      parsed.itemQuery,
      {},
      { kind: 'dataOnly' },
    );

    assert.deepEqual(
      res.results.map((r) => r.url),
      [url],
      'prefix search "rif" matches "Silver Rift" even when _title is "Untitled Sculpture"',
    );
    assert.strictEqual(res.meta.page.total, 1);
  });
});
