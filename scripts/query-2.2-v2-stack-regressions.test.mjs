#!/usr/bin/env node
/* global console, process */
// Query 2.2 wire grammar, SQL lowering and query plan regression tests.
// Zero-DB, deterministic, <1s runtime. Validates every generated SQL snippet
// with an independent PostgreSQL CST parser (`sql-parser-cst`).

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  parse: parseSql,
} = require('../packages/postgres/node_modules/sql-parser-cst/lib/main.js');

import {
  desugarWireQuery,
  desugarWireFilter,
} from '../packages/runtime-common/query-engine/wire-desugar.ts';
import { parseSearchEntryQueryFromPayload } from '../packages/runtime-common/search-entry.ts';
import {
  compileScoreExpressionSql,
  executeAlgebraicPlanPostgres,
} from '../packages/runtime-common/query-engine/plan-operators.ts';
import { compileNearCondition } from '../packages/runtime-common/query-engine/retrieval-operators.ts';
import {
  executeFacetsPostgres,
  mergeFacetResults,
} from '../packages/runtime-common/query-engine/facets-card-meta.ts';

const PRODUCT = {
  module: 'https://example.test/sample-user/shop/product',
  name: 'Product',
};

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}\n        ${err?.stack ?? err}`);
  }
}

function assertValidPgSql(sql, label) {
  try {
    parseSql(sql, { dialect: 'postgresql', paramTypes: ['$nr'] });
  } catch (e) {
    throw new Error(
      `Invalid PostgreSQL SQL (${label}): ${e.message}\nSQL: ${sql}`,
    );
  }
}

console.log('Query 2.2 — Query 2.2 Regression Suite\n');

// ---------------------------------------------------------------------------
// 1. Link-object facets (from facet-value-cards-realm-test.ts / Search)
// ---------------------------------------------------------------------------
await test('facets: linksTo/linksToMany SQL extracts id as bucket_val and cardTitle/title/name as bucket_label', async () => {
  let capturedSql = '';
  let mockDb = {
    kind: 'pg',
    async execute(sql) {
      capturedSql = sql;
      return [
        {
          facet_idx: 0,
          bucket_val:
            'https://example.test/sample-user/shop/Brand/sample-brand',
          bucket_label: 'Rivet',
          bucket_count: 493,
        },
      ];
    },
  };
  let res = await executeFacetsPostgres(
    mockDb,
    [{ by: 'brand', limit: 10 }],
    "FROM boxel_index AS i WHERE i.realm_url = $1 AND i.type = 'instance'",
    ['https://example.test/sample-user/shop/'],
  );
  assertValidPgSql(capturedSql, 'link-object facet SQL');
  assert.match(
    capturedSql,
    /elem \? 'id'/,
    'must inspect link object id key in array elements',
  );
  assert.match(
    capturedSql,
    /COALESCE\(.*cardTitle.*title.*name/,
    'must extract human-readable label',
  );
  assert.equal(
    res[0].buckets[0].value,
    'https://example.test/sample-user/shop/Brand/sample-brand',
  );
  assert.equal(res[0].buckets[0].label, 'Rivet');
  assert.equal(res[0].buckets[0].count, 493);
});

await test('facets: mergeFacetResults preserves link-object labels across federated realms', async () => {
  let merged = mergeFacetResults(
    [
      [
        {
          by: 'brand',
          buckets: [
            {
              value: 'https://example.com/Brand/sample-brand',
              label: 'Rivet',
              count: 100,
            },
          ],
        },
      ],
      [
        {
          by: 'brand',
          buckets: [
            {
              value: 'https://example.com/Brand/sample-brand',
              label: 'Rivet',
              count: 50,
            },
          ],
        },
      ],
    ],
    [{ by: 'brand', limit: 10 }],
  );
  assert.deepEqual(merged[0].buckets, [
    {
      value: 'https://example.com/Brand/sample-brand',
      label: 'Rivet',
      count: 150,
    },
  ]);
});

// ---------------------------------------------------------------------------
// 2. let bindings (from search-cases-let-integration-test.ts)
// ---------------------------------------------------------------------------
await test('let: let.$x.from.type folds into filter.on and is idempotent under desugarWireQuery', async () => {
  let raw = {
    type: PRODUCT,
    let: {
      $bulb: {
        from: {
          type: PRODUCT,
          filter: { eq: { itemId: 'B07XWB224F' } },
          sort: [{ by: 'rating', direction: 'desc' }],
        },
        one: true,
      },
    },
    filter: { eq: { productType: '$bulb.productType' } },
  };
  let once = desugarWireQuery(raw);
  let twice = desugarWireQuery(once);
  assert.deepEqual(
    twice,
    once,
    'desugarWireQuery must be idempotent for let.from.type',
  );
  assert.equal(
    once.let.$bulb.from.type,
    undefined,
    'type must be folded out of let.$x.from',
  );
  assert.deepEqual(once.let.$bulb.from.filter.on, PRODUCT);

  let parsed = parseSearchEntryQueryFromPayload(raw);
  assert.ok(parsed.itemQuery.let?.$bulb);
  assert.deepEqual(
    parsed.itemQuery.let.$bulb.from.sort[0].on,
    PRODUCT,
    'let.$x.from.sort must inherit letRootAnchor',
  );
});

await test('let: filter.near.vector accepts $var reference resolved by let at runtime', async () => {
  let raw = {
    type: PRODUCT,
    let: {
      $lamp: {
        from: { type: PRODUCT, filter: { eq: { itemId: 'B07B4YBVQP' } } },
        one: true,
      },
    },
    filter: {
      near: {
        embedding: { to: '$lamp.embedding', minSimilarity: 0.6 },
      },
    },
  };
  let parsed = parseSearchEntryQueryFromPayload(raw);
  let nearClause =
    'near' in parsed.itemQuery.filter
      ? parsed.itemQuery.filter
      : parsed.itemQuery.filter.every.find((c) => 'near' in c);
  assert.equal(nearClause?.near.vector, '$lamp.embedding');
});

await test('let: compileNearCondition returns FALSE cleanly when $var vector resolves to null', async () => {
  let expr = compileNearCondition({
    near: { field: 'embedding', vector: null },
  });
  assert.deepEqual(expr, ['FALSE']);
});

// ---------------------------------------------------------------------------
// 3. Relevance weight objects & sliders (from search-cases-relevance-integration-test.ts)
// ---------------------------------------------------------------------------
await test('relevance: sort[].relevance weight object (Shopping sliders + negative weights) desugars cleanly and is idempotent', async () => {
  let sliderQuery = {
    type: PRODUCT,
    sort: [{ relevance: { quality: 0.63, popularity: 0.37 } }],
  };
  let once = desugarWireQuery(sliderQuery);
  let twice = desugarWireQuery(once);
  assert.deepEqual(twice, once);
  assert.equal(once.sort[0].blend.length, 2);

  let parsedSlider = parseSearchEntryQueryFromPayload(sliderQuery);
  assert.equal(parsedSlider.itemQuery.sort[0].blend.length, 2);

  // Negative weight (case #284: popularity: -1) flips direction to asc
  let negQuery = {
    type: PRODUCT,
    sort: [
      {
        relevance: { text: 1, meaning: 2, popularity: -1 },
        near: '$lamp.embedding',
      },
    ],
  };
  let negDesugared = desugarWireQuery(negQuery);
  let popSignal = negDesugared.sort[0].blend.find(
    (s) => s.by === 'unitsSold30d',
  );
  assert.equal(popSignal.direction, 'asc');
  assert.equal(popSignal.weight, 1);
  let meaningSignal = negDesugared.sort[0].blend.find(
    (s) => s.by === 'embedding',
  );
  assert.equal(meaningSignal.near, '$lamp.embedding');
  assert.equal(meaningSignal.weight, 2);
});

// ---------------------------------------------------------------------------
// 4. Filter & sort surface spelling (from search-cases-spelling-integration-test.ts)
// ---------------------------------------------------------------------------
await test('spelling: filter.exists and filter.missing desugar cleanly and are idempotent', async () => {
  for (let f of [
    { exists: 'compareAtPrice' },
    { missing: 'color' },
    { on: PRODUCT, exists: 'compareAtPrice' },
    { on: PRODUCT, missing: 'color' },
  ]) {
    let once = desugarWireFilter(f);
    let twice = desugarWireFilter(once);
    assert.deepEqual(twice, once);
  }
  let parsed = parseSearchEntryQueryFromPayload({
    type: PRODUCT,
    filter: { every: [{ exists: 'compareAtPrice' }, { missing: 'color' }] },
  });
  assert.ok(parsed.itemQuery.filter);
});

await test('spelling: pattern.glob (field-keyed and explicit) lowers to anchored case-insensitive regex', async () => {
  let q1 = { type: PRODUCT, filter: { pattern: { itemId: 'b07xwb224f' } } };
  let q2 = {
    type: PRODUCT,
    filter: { pattern: { field: 'itemId', glob: 'b07*' } },
  };
  for (let q of [q1, q2]) {
    let once = desugarWireQuery(q);
    let twice = desugarWireQuery(once);
    assert.deepEqual(twice, once);
    assert.equal(typeof once.filter.pattern.regex, 'string');
    let parsed = parseSearchEntryQueryFromPayload(q);
    assert.ok(parsed.itemQuery.filter);
  }
});

await test('spelling: sort[].missing ("first" | "last") passes validation and rejects invalid values', async () => {
  let ok = parseSearchEntryQueryFromPayload({
    type: PRODUCT,
    sort: [
      { by: 'color', missing: 'first' },
      { by: 'unitsSold30d', direction: 'desc', missing: 'last' },
    ],
  });
  assert.equal(ok.itemQuery.sort[0].missing, 'first');
  assert.equal(ok.itemQuery.sort[1].missing, 'last');

  assert.throws(
    () =>
      parseSearchEntryQueryFromPayload({
        type: PRODUCT,
        sort: [{ by: 'color', missing: 'middle' }],
      }),
    /missing must be "first" or "last"/,
  );
});

// ---------------------------------------------------------------------------
// 5. Score expressions (from search-cases-expression-sort-integration-test.ts)
// ---------------------------------------------------------------------------
await test('score-expr: ROUND(a, b) casts numeric/integer for Postgres compatibility', async () => {
  let vals = [];
  let sql1 = compileScoreExpressionSql('ROUND(priceMin)', 'm', vals);
  let sql2 = compileScoreExpressionSql('ROUND(priceMin / 10, 1)', 'm', vals);
  assertValidPgSql(`SELECT ${sql1}, ${sql2} FROM boxel_index AS m`, 'ROUND');
  assert.match(
    sql2,
    /ROUND\(\(.*\)::numeric, \(.*\)::integer\)::double precision/,
  );
});

await test('score-expr: IFERROR, DAYS(NOW(), field), IF(cmp), and IF(boolField) compile to valid PG SQL', async () => {
  let cases = [
    'MIN(IFERROR(totalInventory / (unitsSold7d / 7), 365), 365)',
    'unitsSold7d / MAX(DAYS(NOW(), publishedAt), 3)',
    'rating * IF(priceMin <= 40, 1, EXP(-(priceMin - 40) / 5))',
    'IF(inStock, rating * MIN(1, totalInventory / 20), 0)',
  ];
  for (let expr of cases) {
    let vals = [];
    let sql = compileScoreExpressionSql(expr, 'm', vals);
    assertValidPgSql(`SELECT ${sql} FROM boxel_index AS m`, expr);
  }
});

// ---------------------------------------------------------------------------
// 6. Native pgvector + algebraic plan late materialization + prerendered_html
// ---------------------------------------------------------------------------
await test('pgvector: compileNearCondition binds a vector for cosine distance with dims guard', async () => {
  let expr = compileNearCondition({
    near: {
      field: 'embedding',
      vector: [0.1, 0.2, 0.3, 0.4],
      maxDistance: 0.4,
    },
  });
  let sql = expr.map((p) => (typeof p === 'string' ? p : '$1')).join(' ');
  assertValidPgSql(
    `SELECT i.url FROM boxel_index AS i WHERE ${sql}`,
    'pgvector compileNearCondition',
  );
  assert.match(sql, /cosine_distance\(ce_n\.vec_pg,/);
  assert.match(sql, /ce_n\.dims = 4/);
});

await test('perf: executeAlgebraicPlanPostgres runs single-pass COUNT(*) OVER (), omits DISTINCT ON without JOIN, and late-joins prerendered_html', async () => {
  let executed = [];
  let mockDb = {
    kind: 'pg',
    async execute(sql) {
      executed.push(sql);
      return [{ url: 'u1', _total_count: 42 }];
    },
  };
  let res = await executeAlgebraicPlanPostgres(
    mockDb,
    'm.url, m.pristine_doc, ph.fitted_html AS fitted_html',
    "FROM boxel_index AS i WHERE i.realm_url = $1 AND i.type = 'instance'",
    ['https://example.test/sample-user/shop/'],
    {
      sort: [
        {
          blend: [
            { by: 'rating', weight: 0.63 },
            { by: 'unitsSold30d', weight: 0.37 },
          ],
        },
      ],
      page: { size: 20, number: 0 },
    },
    'prerendered_html',
  );
  assert.equal(
    executed.length,
    1,
    'must execute ONE single SQL pass (no duplicate countSql)',
  );
  assert.equal(res.total, 42);
  assert.equal(
    res.rows[0]._total_count,
    undefined,
    'internal _total_count must be stripped from rows',
  );
  let sql = executed[0];
  assertValidPgSql(sql, 'executeAlgebraicPlanPostgres');
  assert.ok(
    !/DISTINCT ON/.test(sql),
    'must omit DISTINCT ON when FROM has no JOIN',
  );
  assert.match(sql, /COUNT\(\*\) OVER \(\)::int AS _total_count/);
  assert.match(sql, /LEFT JOIN prerendered_html AS ph ON ph\.url = p\.url/);
  // Verify matched CTE does NOT carry pristine_doc
  let matchedPart = sql.slice(0, sql.indexOf('scored AS'));
  assert.ok(
    !matchedPart.includes('pristine_doc'),
    'matched CTE must not carry TOASTed pristine_doc',
  );
});

await test('perf: IndexQueryEngine uses @> GIN containment for positive in-filters and strips unused prerendered_html from queryCount', async () => {
  let fs = await import('node:fs');
  let engineSrc = fs.readFileSync(
    new globalThis.URL(
      '../packages/runtime-common/index-query-engine.ts',
      import.meta.url,
    ),
    'utf8',
  );
  // Ensure fieldInFilter receives polarity and routes small positive in-lists through jsonContainsQuery
  assert.match(
    engineSrc,
    /if \(polarity === 'positive' && nonNullValues\.length <= 16\)/,
    'fieldInFilter must route small positive in-lists through jsonContainsQuery',
  );
  assert.match(
    engineSrc,
    /jsonContainsQuery\(key, onRef, \[param\(v\)\]\)/,
    'fieldInFilter must emit jsonContainsQuery for each positive value',
  );
  // Ensure queryCount only joins prerendered_html on Postgres when everyCondition references ph.
  assert.match(
    engineSrc,
    /let countNeedsPh =[\s\S]*?\/\\bph\\\.\//,
    'queryCount must check whether everyCondition references ph. before joining prerendered_html',
  );
});

await test('guard: classifyQueryExecutionTier & recordQueryPlanObservation detect heap-scan fallbacks and format X-Boxel-Query-Plan', async () => {
  let {
    classifyQueryExecutionTier,
    recordQueryPlanObservation,
    formatQueryPlanHeader,
    setQueryPlanObserver,
  } =
    await import('../packages/runtime-common/query-engine/query-plan-guard.ts');

  assert.equal(
    classifyQueryExecutionTier(
      'SELECT url FROM card_meta AS i WHERE i.realm_url = $1',
    ).tier,
    'card_meta',
  );
  assert.equal(
    classifyQueryExecutionTier(
      'WITH matched_cards AS (SELECT c.id FROM card_meta AS i JOIN boxel_index_value_cards c ON true) SELECT v.txt FROM boxel_index_values v',
    ).tier,
    'card_meta',
  );
  assert.equal(
    classifyQueryExecutionTier(
      'SELECT v.txt FROM boxel_index_values v WHERE v.path_id = $1',
    ).tier,
    'boxel_index_values',
  );
  assert.equal(
    classifyQueryExecutionTier(
      'SELECT i.url FROM boxel_index AS i JOIN card_embeddings ce ON true WHERE cosine_distance(ce.vec_pg, $1::vector) < 0.4',
    ).tier,
    'vector_distance',
  );
  assert.equal(
    classifyQueryExecutionTier(
      'SELECT i.url FROM boxel_index AS i WHERE i.search_doc @> \'{"productType":"SOFA"}\'::jsonb',
    ).tier,
    'gin_path_ops',
  );
  let heapClass = classifyQueryExecutionTier(
    "SELECT i.url FROM boxel_index AS i WHERE i.realm_url = $1 AND (i.search_doc ->> 'rating')::numeric > 4",
  );
  assert.equal(heapClass.tier, 'boxel_index_heap_fallback');
  assert.equal(heapClass.fallbackReason, 'boxel_index_search_doc_heap_scan');

  let seen = [];
  setQueryPlanObserver((obs) => seen.push(obs));
  try {
    let obs = recordQueryPlanObservation({
      kind: 'facets',
      sql: 'SELECT i.search_doc #>> $1 FROM boxel_index AS i WHERE i.realm_url = $2',
      durationMs: 120.4,
      rowCount: 15,
      totalCount: 11206,
    });
    assert.equal(obs.warning, 'heap_scan_fallback');
    assert.equal(seen.length, 1);
    assert.equal(
      formatQueryPlanHeader(seen),
      'facets:boxel_index_heap_fallback(120.4ms,warn=heap_scan_fallback)',
    );
  } finally {
    setQueryPlanObserver(undefined);
  }
});

await test('perf: narrow-meta-rewrite emits bare i.types @> and i.is_card_instance_file = FALSE to match card_meta partial indexes', async () => {
  let { tryRewriteSqlToCardMetaWithValues } =
    await import('../packages/runtime-common/query-engine/narrow-meta-rewrite.ts');
  let res = tryRewriteSqlToCardMetaWithValues(
    "SELECT i.url FROM boxel_index AS i WHERE i.realm_url = $1 AND i.type = 'instance' AND i.is_deleted IS NOT TRUE AND COALESCE(i.types, '[]'::jsonb) @> $2::jsonb",
    [
      'https://example.test/sample-user/shop/',
      '["https://example.test/sample-user/shop/product/Product"]',
    ],
  );
  assert.ok(res, 'must rewrite to card_meta');
  assert.match(res.text, /FROM card_meta AS i/);
  assert.match(res.text, /i\.is_deleted = FALSE/);
  assert.match(res.text, /i\.is_card_instance_file = FALSE/);
  assert.ok(
    res.text.includes('i.types @> $2::text[]') &&
      !res.text.includes('COALESCE(i.types @>'),
    'positive types predicate must not wrap in COALESCE so card_meta_types_gin_idx fires',
  );
  assertValidPgSql(res.text, 'narrow-meta-rewrite card_meta partial index');

  // Also test direct Postgres ph_err render-error anti-join with deeply nested parens + parameterized i.type = $2
  let renderSetRes = tryRewriteSqlToCardMetaWithValues(
    "SELECT COUNT(*) AS total FROM (SELECT DISTINCT i.url, i.type FROM boxel_index AS i WHERE i.realm_url = $1 AND (i.is_deleted = FALSE OR i.is_deleted IS NULL) AND (i.type = $2 AND (NOT COALESCE(i.has_error, FALSE) AND NOT EXISTS (SELECT 1 FROM prerendered_html AS ph_err WHERE ph_err.realm_url = i.realm_url AND ph_err.url = i.url AND ph_err.type = i.type AND ph_err.error_doc IS NOT NULL AND ph_err.generation >= i.generation AND NOT (((ph_err.error_doc -> 'meta' ->> 'transient' = 'true') AND NOT (ph_err.error_doc -> 'meta' ->> 'noGoodRowToKeep' = 'true')))))) AND COALESCE(i.types, '[]'::jsonb) @> $3::jsonb) AS t",
    [
      'https://example.test/sample-user/shop/',
      'instance',
      '["https://example.test/sample-user/shop/product/Product"]',
    ],
  );
  assert.ok(renderSetRes, 'renderSet count query must rewrite to card_meta');
  assert.match(renderSetRes.text, /FROM card_meta AS i/);
  assert.ok(
    !/LEFT JOIN prerendered_html/i.test(renderSetRes.text),
    'outer LEFT JOIN prerendered_html must not be present',
  );
  assert.match(
    renderSetRes.text,
    /NOT EXISTS \(SELECT 1 FROM prerendered_html AS ph_err/,
  );
  assert.match(
    renderSetRes.text,
    /i\.type = 'instance' AND i\.is_card_instance_file = FALSE/,
  );
  assert.ok(
    renderSetRes.text.includes('i.types @> $3::text[]') &&
      !renderSetRes.text.includes('COALESCE(i.types @>'),
    'renderSet count must still emit bare GIN-indexable i.types @> $3::text[]',
  );
  assertValidPgSql(
    renderSetRes.text,
    'narrow-meta-rewrite renderSet anti-join',
  );
});

await test('perf: tryExecuteNarrowSearchPostgres drives Top-N from card_meta + boxel_index_values with single-pass COUNT(*) OVER () and late PK join', async () => {
  let { tryExecuteNarrowSearchPostgres, unwrapAnyValueSelect } =
    await import('../packages/runtime-common/query-engine/narrow-search-plan.ts');
  let { classifyQueryExecutionTier } =
    await import('../packages/runtime-common/query-engine/query-plan-guard.ts');

  assert.equal(
    unwrapAnyValueSelect(
      'SELECT i.url AS url, ANY_VALUE(i.type) as type, ANY_VALUE(COALESCE(i.has_error, FALSE)) as has_error',
    ),
    'SELECT i.url AS url, i.type as type, COALESCE(i.has_error, FALSE) as has_error',
  );

  let executed = [];
  let mockDb = {
    kind: 'pg',
    async execute(sql) {
      executed.push(sql);
      if (sql.includes('boxel_index_value_paths')) {
        return [{ realm_id: 7, path_id: 42, has_num: true, has_txt: false }];
      }
      return [{ url: 'u1', type: 'instance', _total_count: 12075 }];
    },
  };
  let res = await tryExecuteNarrowSearchPostgres({
    dbAdapter: mockDb,
    coerceTypes: {},
    selectSql:
      'SELECT i.url AS url, ANY_VALUE(i.type) as type, ANY_VALUE(i.pristine_doc) as pristine_doc, ANY_VALUE(ph.fitted_html) as fitted_html',
    fromAndWhereSql:
      'FROM boxel_index AS i WHERE i.realm_url = $1 AND i.type = $2 AND (i.is_deleted = FALSE OR i.is_deleted IS NULL) AND NOT COALESCE(i.has_error, FALSE)',
    baseValues: ['https://example.test/sample-user/shop/', 'instance'],
    sort: [{ by: 'item.rating', direction: 'desc' }],
    pageSize: 20,
    pageNumber: 0,
    realmUrl: 'https://example.test/sample-user/shop/',
    sourceTable: 'boxel_index',
    prerenderedTable: 'prerendered_html',
    isCappedRequest: false,
    cappedTotalLimit: 10000,
  });
  assert.ok(res, 'narrow search plan must handle card_meta + BIV numeric sort');
  assert.equal(res.total, 12075);
  assert.equal(res.rows[0]._total_count, undefined);
  let mainSql = executed.find(
    (s) => s.includes('biv AS MATERIALIZED') && s.includes('winners AS'),
  );
  assert.ok(
    mainSql,
    'must emit WITH biv AS MATERIALIZED (...), winners AS CTE',
  );
  assertValidPgSql(mainSql, 'narrow search plan');
  assert.equal(
    classifyQueryExecutionTier(mainSql).tier,
    'boxel_index_values',
    'guard must classify BIV late-materialized search as boxel_index_values',
  );
});

await test('perf: inline LetVectorRef keeps 1024-d vectors inside Postgres without Node float bounce and rejects forged JSON', async () => {
  let { createLetVectorRef, isLetVectorRef } =
    await import('../packages/runtime-common/query-engine/retrieval-operators.ts');
  let forged = {
    __letVectorRef: {
      realmUrl: 'https://private-realm/',
      url: 'https://private-realm/Secret/1.json',
      fieldPath: 'embedding',
    },
  };
  assert.equal(
    isLetVectorRef(forged),
    false,
    'plain JSON object must not forge LetVectorRef',
  );
  let branded = createLetVectorRef({
    realmUrl: 'https://example.test/sample-user/shop/',
    url: 'https://example.test/sample-user/shop/Product/p1.json',
    fieldPath: 'embedding',
  });
  assert.equal(isLetVectorRef(branded), true);
  let expr = compileNearCondition({
    near: {
      field: 'embedding',
      vector: branded,
      maxDistance: 0.4,
    },
  });
  let paramIdx = 0;
  let sql = expr
    .map((p) => (typeof p === 'string' ? p : `$${++paramIdx}`))
    .join(' ');
  assertValidPgSql(
    `SELECT i.url FROM boxel_index AS i WHERE ${sql}`,
    'inline LetVectorRef compileNearCondition',
  );
  assert.match(sql, /JOIN card_embeddings AS ce_ref/);
  assert.match(sql, /AND ce_ref\.model =/);
  assert.match(sql, /cosine_distance\(ce_n\.vec_pg, ce_ref\.vec_pg\)/);
});

await test('perf: executeFederatedCardMetaFacetsPostgres coalesces multi-realm facets into one realm_url = ANY($1) query', async () => {
  let { executeFederatedCardMetaFacetsPostgres } =
    await import('../packages/runtime-common/query-engine/facets-card-meta.ts');
  let executed = [];
  let mockDb = {
    kind: 'pg',
    async execute(sql) {
      executed.push(sql);
      return [
        { facet_idx: -1, bucket_val: 'https://r1/', bucket_count: 100 },
        { facet_idx: -1, bucket_val: 'https://r2/', bucket_count: 50 },
        { facet_idx: 0, bucket_val: 'https://r1/', bucket_count: 100 },
        { facet_idx: 0, bucket_val: 'https://r2/', bucket_count: 50 },
        { facet_idx: 1, bucket_val: 'Product', bucket_count: 120 },
      ];
    },
  };
  let res = await executeFederatedCardMetaFacetsPostgres(
    mockDb,
    ['https://r1/', 'https://r2/'],
    [
      { by: '_realm', limit: 10 },
      { by: '_cardType', limit: 10 },
    ],
  );
  assert.equal(executed.length, 1, 'must execute ONE batched SQL query');
  assertValidPgSql(executed[0], 'federated card_meta facets');
  assert.match(executed[0], /i\.realm_url = ANY\(\$1::text\[\]\)/);
  assert.equal(res.total, 150);
  assert.equal(res.realmTotals['https://r1/'], 100);
  assert.equal(res.facets[1].buckets[0].value, 'Product');
});

await test('0/0 fix: compileLinksCondition supports inbound linkedFrom (Wishlist/sample-list) with relative target and .json tolerance', async () => {
  let { compileLinksCondition } =
    await import('../packages/runtime-common/query-engine/object-navigation-sql.ts');
  let expr = compileLinksCondition(
    {
      links: {
        direction: 'inbound',
        target: 'Wishlist/sample-list',
        field: 'items',
      },
    },
    {
      realmURL: new globalThis.URL('https://example.test/sample-user/shop/'),
    },
  );
  let paramIdx = 0;
  let bound = [];
  let sql = expr
    .map((p) => {
      if (typeof p === 'string') return p;
      bound.push(p.param);
      return `$${++paramIdx}`;
    })
    .join(' ');
  assertValidPgSql(
    `SELECT i.url FROM boxel_index AS i WHERE ${sql}`,
    'inbound linkedFrom compileLinksCondition',
  );
  assert.match(
    sql,
    /cl\.dst_url = i\.url OR cl\.dst_url \|\| '\.json' = i\.url/,
  );
  assert.deepEqual(bound, [
    'https://example.test/sample-user/shop/Wishlist/sample-list',
    'https://example.test/sample-user/shop/Wishlist/sample-list.json',
    'items',
  ]);
});

await test('0/0 fix: resolveLetBindings select:"id" returns canonical card ID without .json (fixes #370 product.id match)', async () => {
  let { resolveLetBindings } =
    await import('../packages/runtime-common/query-engine/plan-operators.ts');
  let resolved = await resolveLetBindings(
    {
      let: {
        $sofas: {
          from: {
            filter: { type: { module: 'https://r/product', name: 'Product' } },
          },
          select: 'id',
        },
      },
      filter: { in: { 'product.id': '$sofas' } },
    },
    async () => [
      {
        url: 'https://example.test/sample-user/shop/Product/B07XYZ.json',
        search_doc: { title: 'Sofa' },
      },
    ],
  );
  assert.deepEqual(resolved.filter.in['product.id'], [
    'https://example.test/sample-user/shop/Product/B07XYZ',
  ]);
});

await test('perf: rewriteTypesToConcretePrimaryTypes expands polymorphic Moment -> [Moment, VideoMoment] for card_meta Index-Only Scan', async () => {
  let { rewriteTypesToConcretePrimaryTypes } =
    await import('../packages/runtime-common/query-engine/biv-catalog.ts');
  let mockDb = {
    kind: 'pg',
    async execute() {
      return [
        { primary_type: 'https://r/moment/Moment' },
        { primary_type: 'https://r/video-moment/VideoMoment' },
      ];
    },
  };
  let out = await rewriteTypesToConcretePrimaryTypes(
    mockDb,
    'https://r/',
    "FROM card_meta AS i WHERE i.realm_url = $1 AND i.type = 'instance' AND i.types @> $2::text[]",
    ['https://r/', ['https://r/moment/Moment']],
  );
  assert.match(out.sql, /i\.primary_type = ANY\(\$2::text\[\]\)/);
  assert.deepEqual(out.values[1], [
    'https://r/moment/Moment',
    'https://r/video-moment/VideoMoment',
  ]);
  assertValidPgSql(`SELECT i.url ${out.sql}`, 'concrete primary_type');
});

await test('perf: compilePatternCondition uses uncorrelated COLLATE "C" IN semi-join on boxel_index_values', async () => {
  let { compilePatternCondition } =
    await import('../packages/runtime-common/query-engine/retrieval-operators.ts');
  let expr = compilePatternCondition({
    pattern: { field: 'itemId', regex: 'b07xwb224f', caseInsensitive: true },
  });
  let sql = expr.filter((x) => typeof x === 'string').join(' ');
  assert.match(
    sql,
    /\(i\.realm_url::text COLLATE "C", i\.url::text COLLATE "C"\) IN \(SELECT vc_pat\.realm_url, vc_pat\.url/,
  );
  assert.match(sql, /v_pat\.txt IS NOT NULL/);
});

await test('perf: hasOuterMultiRowJoin ignores WHERE EXISTS JOIN and 1:1 prerendered_html LEFT JOIN', async () => {
  let { hasOuterMultiRowJoin } =
    await import('../packages/runtime-common/query-engine/biv-catalog.ts');
  assert.equal(
    hasOuterMultiRowJoin(
      'FROM boxel_index AS i LEFT JOIN prerendered_html AS ph ON ph.url = i.url WHERE EXISTS (SELECT 1 FROM boxel_index_values AS v JOIN boxel_index_value_cards AS c ON c.id = v.card_id)',
    ),
    false,
  );
  assert.equal(
    hasOuterMultiRowJoin(
      "FROM boxel_index AS i CROSS JOIN LATERAL jsonb_array_elements(i.search_doc->'tags') AS t WHERE i.realm_url = $1",
    ),
    true,
  );
});

await test('perf: executeFacetsPostgres computes stats and missing in a single SQL round-trip on boxel_index_values', async () => {
  let { executeFacetsPostgres } =
    await import('../packages/runtime-common/query-engine/facets-card-meta.ts');
  let capturedSql = [];
  let mockDb = {
    kind: 'pg',
    async execute(sql) {
      capturedSql.push(sql);
      if (sql.includes('FROM boxel_index_value_paths')) {
        return [
          { path: 'priceMin', id: 10 },
          { path: 'material', id: 11 },
        ];
      }
      if (sql.includes('SELECT DISTINCT primary_type')) {
        return [{ primary_type: 'https://r/product/Product' }];
      }
      return [
        {
          facet_idx: 0,
          bucket_val: 'under $900',
          bucket_label: null,
          bucket_count: 12,
        },
        {
          facet_idx: -1,
          bucket_val: null,
          bucket_label: JSON.stringify({
            count: 12,
            min: 100,
            max: 850,
            sum: 5400,
            avg: 450,
          }),
          bucket_count: 12,
        },
        {
          facet_idx: 1,
          bucket_val: 'wood',
          bucket_label: null,
          bucket_count: 9,
        },
        { facet_idx: 1, bucket_val: null, bucket_label: null, bucket_count: 3 },
      ];
    },
  };
  let res = await executeFacetsPostgres(
    mockDb,
    [
      { by: 'priceMin', ranges: [{ to: 900, key: 'under $900' }], stats: true },
      { by: 'material', missing: true },
    ],
    "FROM boxel_index AS i WHERE i.realm_url = $1 AND i.type = 'instance' AND i.is_deleted = FALSE AND i.types @> $2::jsonb",
    ['https://r/', '["https://r/product/Product"]'],
  );
  let facetQueries = capturedSql.filter((s) => s.includes('matched_cards'));
  assert.equal(
    facetQueries.length,
    1,
    'must execute in a single SQL round-trip',
  );
  assertValidPgSql(facetQueries[0], 'biv stats + missing facets');
  assert.deepEqual(res[0].stats, {
    count: 12,
    min: 100,
    max: 850,
    sum: 5400,
    avg: 450,
  });
  assert.deepEqual(res[1].buckets, [
    { value: 'wood', count: 9 },
    { value: null, count: 3 },
  ]);
});

await test('perf: executeAlgebraicPlanPostgres routes conjunctive eq/range + blend/expression via narrow boxel_index_values CTE', async () => {
  let { executeAlgebraicPlanPostgres } =
    await import('../packages/runtime-common/query-engine/plan-operators.ts');
  let capturedSql = [];
  let mockDb = {
    kind: 'pg',
    async execute(sql) {
      capturedSql.push(sql);
      if (sql.startsWith('SELECT id FROM boxel_index_value_realms')) {
        return [{ id: 23267 }];
      }
      if (sql.includes('AS has_num')) {
        return [{ realm_id: 23267, path_id: 3, has_num: true, has_txt: false }];
      }
      if (sql.includes('FROM boxel_index_value_paths')) {
        return [
          { path: 'inStock', id: 1 },
          { path: 'totalInventory', id: 2 },
          { path: 'unitsSold7d', id: 3 },
          { path: 'unitsSold30d', id: 4 },
          { path: 'rating', id: 5 },
        ];
      }
      if (sql.includes('SELECT DISTINCT primary_type')) {
        return [{ primary_type: 'https://r/product/Product' }];
      }
      return [{ url: 'https://r/Product/1', _total_count: 42 }];
    },
  };
  let res = await executeAlgebraicPlanPostgres(
    mockDb,
    'm.url, m.type',
    'FROM boxel_index AS i WHERE i.realm_url = $1',
    ['https://r/'],
    {
      filter: {
        every: [
          { type: { module: 'https://r/product', name: 'Product' } },
          { eq: { inStock: true } },
          { range: { totalInventory: { gte: 5 } } },
        ],
      },
      sort: [
        {
          blend: [
            {
              expression:
                'MIN(IFERROR(totalInventory / (unitsSold7d / 7), 365), 365)',
              weight: 1,
            },
            { by: 'unitsSold30d', weight: 1 },
            { by: 'rating', weight: 0.5 },
          ],
        },
      ],
      page: { size: 20 },
    },
    'prerendered_html',
    'https://r/',
  );
  let mainSql = capturedSql.find((s) =>
    s.includes('matched_cards AS MATERIALIZED'),
  );
  assert.ok(mainSql, 'must execute narrow BIV algebraic CTE');
  assertValidPgSql(mainSql, 'narrow BIV algebraic plan');
  assert.match(mainSql, /biv_num AS MATERIALIZED/);
  assert.match(mainSql, /v\.num IS NOT NULL/);
  assert.match(mainSql, /v\.txt IS NOT NULL/);
  assert.equal(res.total, 42);
});

await test('perf: executeFacetsPostgres routes filtered eq/range facets via biv-filter-plan matched_cards', async () => {
  let { executeFacetsPostgres } =
    await import('../packages/runtime-common/query-engine/facets-card-meta.ts');
  let capturedSql = [];
  let mockDb = {
    kind: 'pg',
    async execute(sql) {
      capturedSql.push(sql);
      if (sql.startsWith('SELECT id FROM boxel_index_value_realms')) {
        return [{ id: 23267 }];
      }
      if (sql.includes('FROM boxel_index_value_paths')) {
        return [
          { path: 'inStock', id: 1 },
          { path: 'totalInventory', id: 2 },
          { path: 'productType', id: 6 },
        ];
      }
      if (sql.includes('SELECT DISTINCT primary_type')) {
        return [{ primary_type: 'https://r/product/Product' }];
      }
      return [
        {
          facet_idx: 0,
          bucket_val: 'SOFA',
          bucket_label: null,
          bucket_count: 15,
        },
      ];
    },
  };
  let res = await executeFacetsPostgres(
    mockDb,
    [{ by: 'productType', limit: 10 }],
    'FROM boxel_index AS i WHERE i.realm_url = $1 AND i.search_doc @> $2::jsonb',
    ['https://r/', '{"inStock":true}'],
    'https://r/',
    {
      every: [
        { type: { module: 'https://r/product', name: 'Product' } },
        { eq: { inStock: true } },
        { range: { totalInventory: { gte: 5 } } },
      ],
    },
  );
  let facetSql = capturedSql.find((s) =>
    s.includes('matched_cards AS MATERIALIZED'),
  );
  assert.ok(facetSql, 'must route filtered facets via BIV matched_cards');
  assertValidPgSql(facetSql, 'filtered BIV facets');
  assert.deepEqual(res[0].buckets, [{ value: 'SOFA', count: 15 }]);
});

await test('perf: hasSelectiveGinPredicate keeps selective eq/in on gin_path_ops while routing broad boolean/range scans to BIV', async () => {
  let { extractBivFilterPredicates, hasSelectiveGinPredicate } =
    await import('../packages/runtime-common/query-engine/biv-filter-plan.ts');
  let sofaPreds = extractBivFilterPredicates({
    every: [
      { type: { module: 'https://r/product', name: 'Product' } },
      { eq: { productType: 'SOFA' } },
    ],
  });
  assert.equal(hasSelectiveGinPredicate(sofaPreds), true);

  let broadPreds = extractBivFilterPredicates({
    every: [
      { type: { module: 'https://r/product', name: 'Product' } },
      { eq: { inStock: true, status: 'active' } },
      { range: { totalInventory: { gte: 5 } } },
    ],
  });
  assert.equal(hasSelectiveGinPredicate(broadPreds), false);
});

await test('perf: executeFacetsPostgres routes string/ISO-date ranges (e.g. Media lastRecommendedOn) via boxel_index_values.txt', async () => {
  let { executeFacetsPostgres } =
    await import('../packages/runtime-common/query-engine/facets-card-meta.ts');
  let capturedSql = [];
  let mockDb = {
    kind: 'pg',
    async execute(sql) {
      capturedSql.push(sql);
      if (sql.includes('FROM boxel_index_value_paths')) {
        return [{ path: 'lastRecommendedOn', id: 77 }];
      }
      if (sql.includes('SELECT DISTINCT primary_type')) {
        return [
          { primary_type: 'https://r/moment/Moment' },
          { primary_type: 'https://r/video-moment/VideoMoment' },
        ];
      }
      return [
        {
          facet_idx: 0,
          bucket_val: 'month',
          bucket_label: null,
          bucket_count: 140,
        },
        {
          facet_idx: 0,
          bucket_val: 'year',
          bucket_label: null,
          bucket_count: 1850,
        },
      ];
    },
  };
  let res = await executeFacetsPostgres(
    mockDb,
    [
      {
        by: 'lastRecommendedOn',
        ranges: [
          { key: 'month', from: '2026-11-01' },
          { key: 'year', from: '2026-01-01' },
        ],
      },
    ],
    "FROM boxel_index AS i WHERE i.realm_url = $1 AND i.type = 'instance' AND i.is_deleted = FALSE AND i.types @> $2::jsonb",
    ['https://r/', '["https://r/moment/Moment"]'],
  );
  let bivSql = capturedSql.find((s) =>
    s.includes('matched_cards AS MATERIALIZED'),
  );
  assert.ok(bivSql, 'must route ISO-date ranges facet via boxel_index_values');
  assertValidPgSql(bivSql, 'ISO-date ranges facet');
  assert.match(bivSql, /v\.txt >= \$\d+::text/);
  assert.match(bivSql, /AND v\.txt IS NOT NULL/);
  assert.deepEqual(res[0].buckets, [
    { value: 'month', count: 140 },
    { value: 'year', count: 1850 },
  ]);
});

await test('perf: narrow-meta-rewrite rewrites search_doc @> {"_cardType":"Product"} to card_meta.card_type = $N', async () => {
  let { tryRewriteSqlToCardMetaWithValues } =
    await import('../packages/runtime-common/query-engine/narrow-meta-rewrite.ts');
  let out = tryRewriteSqlToCardMetaWithValues(
    "SELECT i.url FROM boxel_index AS i WHERE i.realm_url = $1 AND i.type = 'instance' AND i.is_deleted = FALSE AND i.search_doc @> $2::jsonb",
    ['https://r/', '{"_cardType":"Product"}'],
  );
  assert.ok(out, 'must rewrite _cardType containment to card_meta');
  assert.match(out.text, /FROM card_meta AS i/);
  assert.match(out.text, /i\.card_type = \$2::text/);
  assert.equal(out.values[1], 'Product');
  assertValidPgSql(out.text, '_cardType card_meta rewrite');
});

await test('perf: biv-filter-plan unions all concrete subclasses under a parent type (ImageFileDef -> Png/Jpg/Webp) via primary_type = ANY and never queries boxel_index_value_types', async () => {
  let { tryBuildBivMatchedCte } =
    await import('../packages/runtime-common/query-engine/biv-filter-plan.ts');
  let queriedTypeTable = false;
  let mockDb = {
    kind: 'pg',
    async execute(sql) {
      if (sql.startsWith('SELECT id FROM boxel_index_value_realms')) {
        return [{ id: 100 }];
      }
      if (sql.includes('FROM boxel_index_value_paths')) {
        return [{ path: 'byteSize', id: 500 }];
      }
      if (sql.includes('SELECT DISTINCT primary_type')) {
        return [
          { primary_type: 'https://r/file/PngFileDef' },
          { primary_type: 'https://r/file/JpgFileDef' },
          { primary_type: 'https://r/file/WebpFileDef' },
        ];
      }
      if (sql.includes('boxel_index_value_types')) {
        queriedTypeTable = true;
      }
      return [];
    },
  };
  let values = [];
  let res = await tryBuildBivMatchedCte(
    mockDb,
    'https://r/',
    {
      every: [
        { type: { module: 'https://r/file', name: 'ImageFileDef' } },
        { range: { byteSize: { gte: 1024 } } },
      ],
    },
    ['byteSize'],
    [],
    values,
  );
  assert.ok(
    res,
    'must build primary_type-scoped BIV CTE for parent type union',
  );
  assert.equal(
    queriedTypeTable,
    false,
    'must not query boxel_index_value_types (type_id is NULL on new rows)',
  );
  assert.match(res.cteSql, /i\.primary_type = ANY\(\$\d+::text\[\]\)/);
  assert.match(res.cteSql, /i\.has_error = FALSE/);
  assert.doesNotMatch(res.cteSql, /v\.type_id/);
  assertValidPgSql(
    `WITH ${res.cteSql} SELECT card_id FROM matched_cards`,
    'parent-type union BIV CTE',
  );
});

await test('perf: biv-filter-plan uses per-element BOOL_OR for numeric ranges (array-sound) and honors BIV_FILTER_PLAN_DISABLED kill-switch', async () => {
  let { tryBuildBivMatchedCte } =
    await import('../packages/runtime-common/query-engine/biv-filter-plan.ts');
  let mockDb = {
    kind: 'pg',
    async execute(sql) {
      if (sql.startsWith('SELECT id FROM boxel_index_value_realms')) {
        return [{ id: 101 }];
      }
      if (sql.includes('FROM boxel_index_value_paths')) {
        return [{ path: 'scores', id: 501 }];
      }
      if (sql.includes('SELECT DISTINCT primary_type')) {
        return [{ primary_type: 'https://r/item/Item' }];
      }
      if (sql.includes('FROM boxel_index_value_types')) {
        return [{ type: 'https://r/item/Item', id: 21 }];
      }
      return [];
    },
  };
  let values = [];
  let res = await tryBuildBivMatchedCte(
    mockDb,
    'https://r/',
    {
      every: [
        { type: { module: 'https://r/item', name: 'Item' } },
        { range: { scores: { gte: 10, lte: 50 } } },
      ],
    },
    [],
    [],
    values,
  );
  assert.ok(res);
  assert.match(
    res.cteSql,
    /HAVING BOOL_OR\(v\.path_id = 501 AND v\.num >= \$\d+::numeric AND v\.num <= \$\d+::numeric\)/,
  );
  assertValidPgSql(
    `WITH ${res.cteSql} SELECT card_id FROM matched_cards`,
    'BOOL_OR range',
  );

  process.env.BIV_FILTER_PLAN_DISABLED = '1';
  try {
    let disabled = await tryBuildBivMatchedCte(
      mockDb,
      'https://r/',
      { type: { module: 'https://r/item', name: 'Item' } },
      [],
      [],
      [],
    );
    assert.equal(disabled, null);
  } finally {
    delete process.env.BIV_FILTER_PLAN_DISABLED;
  }
});

await test('perf: bounded LIMIT 501 selectivity probe routes broad eq (country=US, >500 rows) to BIV and selective eq (country=IS, 12 rows) to gin_path_ops', async () => {
  let { tryBuildBivMatchedCte } =
    await import('../packages/runtime-common/query-engine/biv-filter-plan.ts');
  let mockDb = {
    kind: 'pg',
    async execute(sql, opts) {
      if (sql.startsWith('SELECT id FROM boxel_index_value_realms')) {
        return [{ id: 102 }];
      }
      if (sql.includes('FROM boxel_index_value_paths')) {
        return [{ path: 'country', id: 502 }];
      }
      if (sql.includes('SELECT DISTINCT primary_type')) {
        return [{ primary_type: 'https://r/geo/Place' }];
      }
      if (sql.includes('FROM boxel_index_value_types')) {
        return [{ type: 'https://r/geo/Place', id: 22 }];
      }
      if (sql.includes('LIMIT 501')) {
        let val = opts?.bind?.[opts.bind.length - 1];
        return [{ cnt: val === 'US' ? 501 : 12 }];
      }
      return [];
    },
  };
  let broad = await tryBuildBivMatchedCte(
    mockDb,
    'https://r/',
    {
      every: [
        { type: { module: 'https://r/geo', name: 'Place' } },
        { eq: { country: 'US' } },
      ],
    },
    [],
    [],
    [],
  );
  assert.ok(
    broad,
    'country=US (>500 rows) must route to BIV even though not a boolean',
  );

  let selective = await tryBuildBivMatchedCte(
    mockDb,
    'https://r/',
    {
      every: [
        { type: { module: 'https://r/geo', name: 'Place' } },
        { eq: { country: 'IS' } },
      ],
    },
    [],
    [],
    [],
  );
  assert.equal(
    selective,
    null,
    'country=IS (12 rows) must bail out to gin_path_ops',
  );
});

await test('regression: let near binds LetVectorRef when search_doc vector field is null (stripped to card_embeddings)', async () => {
  let fs = await import('node:fs');
  let { fileURLToPath } = await import('node:url');
  let src = fs.readFileSync(
    fileURLToPath(
      new globalThis.URL(
        '../packages/runtime-common/index-query-engine.ts',
        import.meta.url,
      ),
    ),
    'utf8',
  );
  assert.ok(
    src.includes('setNestedIfNull(') &&
      src.includes('createLetVectorRef(') &&
      !src.includes('if (mergedDoc[fp] === undefined)'),
    'index-query-engine must bind unforgeable LetVectorRef via setNestedIfNull when search_doc vector field is null or absent',
  );
});

await test('perf: tryExecuteNarrowSearchPostgres routes broad conjunctive eq+range via biv-filter-plan matched_cards', async () => {
  let { tryExecuteNarrowSearchPostgres } =
    await import('../packages/runtime-common/query-engine/narrow-search-plan.ts');
  let capturedSql = [];
  let mockDb = {
    kind: 'pg',
    async execute(sql) {
      capturedSql.push(sql);
      if (sql.includes('FROM boxel_index_value_realms')) {
        return [{ id: 10 }];
      }
      if (sql.includes('FROM boxel_index_value_paths')) {
        return [
          { path: 'inStock', id: 1 },
          { path: 'totalInventory', id: 2 },
          { path: 'reviewCount', id: 3 },
        ];
      }
      if (sql.includes('SELECT DISTINCT primary_type')) {
        return [{ primary_type: 'https://r/product/Product' }];
      }
      if (sql.includes('FROM boxel_index_value_types')) {
        return [{ type: 'https://r/product/Product', id: 99 }];
      }
      if (sql.includes('SELECT COUNT(*)::int AS cnt FROM')) {
        return [{ cnt: 501 }];
      }
      return [
        {
          url: 'https://r/Product/1.json',
          _total_count: 7414,
        },
      ];
    },
  };
  let res = await tryExecuteNarrowSearchPostgres({
    dbAdapter: mockDb,
    coerceTypes: {},
    selectSql: 'SELECT i.url',
    fromAndWhereSql:
      'FROM boxel_index AS i WHERE i.realm_url = $1 AND i.search_doc @> $2::jsonb',
    baseValues: ['https://r/', '{"inStock":true}'],
    sort: undefined,
    filter: {
      every: [
        { type: { module: 'https://r/product', name: 'Product' } },
        { eq: { inStock: true } },
        { range: { totalInventory: { gte: 5 } } },
        { range: { reviewCount: { gte: 10 } } },
      ],
    },
    includeErrors: false,
    pageSize: 20,
    pageNumber: 0,
    realmUrl: 'https://r/',
    sourceTable: 'boxel_index',
    prerenderedTable: 'prerendered_html',
    isCappedRequest: false,
    cappedTotalLimit: 10_000,
  });
  assert.ok(res, 'broad conjunctive eq+range search must route via BIV');
  assert.equal(res.total, 7414);
  let searchSql = capturedSql.find((s) =>
    s.includes('matched_cards AS MATERIALIZED'),
  );
  assert.ok(searchSql, 'must emit matched_cards CTE');
  assert.ok(
    searchSql.includes('COUNT(*) OVER ()'),
    'must compute total in single pass',
  );
  assert.ok(
    searchSql.includes('JOIN boxel_index AS i ON i.url = w.url'),
    'must PK-late-join boxel_index only for winning rows',
  );
  assertValidPgSql(searchSql, 'narrow-search-plan BIV routing');
});

await test('perf: tryExecuteNarrowSearchPostgres supports entryType="all" (typed) + conditionalLiveDoc and bails on untyped "all"', async () => {
  let { tryExecuteNarrowSearchPostgres } =
    await import('../packages/runtime-common/query-engine/narrow-search-plan.ts');
  let capturedSql = [];
  let mockDb = {
    kind: 'pg',
    async execute(sql) {
      capturedSql.push(sql);
      if (sql.includes('FROM boxel_index_value_realms')) return [{ id: 10 }];
      if (sql.includes('FROM boxel_index_value_paths')) {
        return [
          { path: 'inStock', id: 1 },
          { path: 'totalInventory', id: 2 },
        ];
      }
      if (sql.includes('SELECT DISTINCT primary_type')) {
        return [{ primary_type: 'https://r/product/Product' }];
      }
      if (sql.includes('FROM boxel_index_value_types')) {
        return [{ type: 'https://r/product/Product', id: 99 }];
      }
      if (sql.includes('SELECT COUNT(*)::int AS cnt FROM')) {
        return [{ cnt: 501 }];
      }
      return [{ url: 'https://r/Product/1.json', _total_count: 100 }];
    },
  };

  // Untyped entryType="all" must bail out so file rows are never dropped.
  let untypedRes = await tryExecuteNarrowSearchPostgres({
    dbAdapter: mockDb,
    coerceTypes: {},
    selectSql: 'SELECT i.url',
    fromAndWhereSql:
      'FROM boxel_index AS i WHERE i.realm_url = $1 AND i.search_doc @> $2::jsonb',
    baseValues: ['https://r/', '{"inStock":true}'],
    sort: undefined,
    filter: { eq: { inStock: true } },
    entryType: 'all',
    includeErrors: false,
    conditionalLiveDoc: false,
    pageSize: 20,
    pageNumber: 0,
    realmUrl: 'https://r/',
    sourceTable: 'boxel_index',
    prerenderedTable: 'prerendered_html',
    isCappedRequest: false,
    cappedTotalLimit: 10_000,
  });
  assert.equal(untypedRes, null, 'untyped entryType="all" must bail out');

  // Typed entryType="all" + conditionalLiveDoc must route via BIV and wrap pristine_doc.
  let typedRes = await tryExecuteNarrowSearchPostgres({
    dbAdapter: mockDb,
    coerceTypes: {},
    selectSql:
      'SELECT i.url, ANY_VALUE(ph.embedded_html) AS html, ANY_VALUE(i.pristine_doc) AS pristine_doc_fallback',
    fromAndWhereSql:
      'FROM boxel_index AS i WHERE i.realm_url = $1 AND i.search_doc @> $2::jsonb',
    baseValues: ['https://r/', '{"inStock":true}'],
    sort: undefined,
    filter: {
      every: [
        { type: { module: 'https://r/product', name: 'Product' } },
        { eq: { inStock: true } },
        { range: { totalInventory: { gte: 5 } } },
      ],
    },
    entryType: 'all',
    includeErrors: false,
    conditionalLiveDoc: true,
    pageSize: 20,
    pageNumber: 0,
    realmUrl: 'https://r/',
    sourceTable: 'boxel_index',
    prerenderedTable: 'prerendered_html',
    isCappedRequest: false,
    cappedTotalLimit: 10_000,
  });
  assert.ok(typedRes, 'typed entryType="all" must route via BIV');
  let wrappedSql = capturedSql.find((s) =>
    s.includes('CASE WHEN sub.html IS NULL THEN sub.pristine_doc_fallback END'),
  );
  assert.ok(wrappedSql, 'must emit conditionalLiveDoc outer wrapper');
  assertValidPgSql(wrappedSql, 'narrow-search-plan conditionalLiveDoc BIV');
  assert.match(
    wrappedSql,
    /ORDER BY sub\._win_ord ASC/,
    'conditionalLiveDoc must preserve outer ORDER BY',
  );
});

await test('security: nested IF() score expression compiles in linear time (no 2^30 backtracking DoS)', async () => {
  let { compileScoreExpressionSql } =
    await import('../packages/runtime-common/query-engine/score-expression-sql.ts');
  let expr = 'IF('.repeat(28) + '1' + ',1,0)'.repeat(28);
  let values = [];
  let t0 = globalThis.performance.now();
  let sql = compileScoreExpressionSql(expr, 'm', values);
  let dt = globalThis.performance.now() - t0;
  assert.ok(dt < 100, `nested IF() took ${dt.toFixed(1)}ms (expected < 100ms)`);
  assert.ok(
    values.length <= 100,
    `expected bounded bind params, got ${values.length}`,
  );
  assertValidPgSql(
    `SELECT ${sql} FROM boxel_index AS m`,
    'nested IF() linear-time score expression',
  );
});

await test('security: BIV link-facet label lookup scopes card_meta to cm.realm_url and discrete numeric facets project COALESCE(v.txt, v.num::text)', async () => {
  let { executeFacetsPostgres } =
    await import('../packages/runtime-common/query-engine/facets-card-meta.ts');
  let capturedSql = [];
  let mockDb = {
    kind: 'pg',
    async execute(sql) {
      capturedSql.push(sql);
      if (sql.includes('FROM boxel_index_value_paths')) {
        return [
          { path: 'brand.id', id: 10 },
          { path: 'rating', id: 11 },
        ];
      }
      return [];
    },
  };
  await executeFacetsPostgres(
    mockDb,
    [{ by: 'brand' }, { by: 'rating' }],
    "FROM boxel_index AS i WHERE i.realm_url = $1 AND i.type = 'instance' AND (i.is_deleted = FALSE OR i.is_deleted IS NULL)",
    ['https://r/'],
    'https://r/',
  );
  let bivSql = capturedSql.find((s) => s.includes('LEFT JOIN LATERAL'));
  assert.ok(bivSql, 'must emit BIV facet SQL');
  assert.match(
    bivSql,
    /FROM card_meta AS cm WHERE cm\.realm_url = \$\d+::text/,
    'link-facet label lookup must scope cm.realm_url to prevent cross-tenant title disclosure',
  );
  assert.match(
    bivSql,
    /COALESCE\(v\.txt, v\.num::text\)/,
    'discrete BIV facets must project numeric values via COALESCE(v.txt, v.num::text)',
  );
  assertValidPgSql(bivSql, 'hardened BIV link & numeric facets');
});

// ---------------------------------------------------------------------------
// 11. Independent Pre-PR Review Regression Guards
// ---------------------------------------------------------------------------
await test('review-guard: title_sort B-tree index is prefix-bounded and narrow-search breaks ties with full LOWER(i.title)', async () => {
  let fs = await import('node:fs');
  let cardMetaMig = fs.readFileSync(
    'packages/postgres/migrations/1796834260484_create-card-meta-narrow-index.js',
    'utf8',
  );
  assert.match(
    cardMetaMig,
    /LEFT\(LOWER\(search_doc ->> '_title'\), 256\)/,
    'backfill must bound title_sort to 256 chars for B-tree safety',
  );
  assert.match(
    cardMetaMig,
    /LEFT\(LOWER\(NEW\.search_doc ->> '_title'\), 256\)/,
    'sync_card_meta trigger must bound title_sort to 256 chars for B-tree safety',
  );
  let searchIdxMig = fs.readFileSync(
    'packages/postgres/migrations/1797047603669_query-search-indexes.js',
    'utf8',
  );
  assert.doesNotMatch(
    searchIdxMig,
    /INCLUDE\s*\([^)]*\btitle\b(?!_sort)/,
    'B-tree INCLUDE must not carry unbounded title column',
  );

  let { tryExecuteNarrowSearchPostgres } =
    await import('../packages/runtime-common/query-engine/narrow-search-plan.ts');
  let capturedSql = [];
  let mockDb = {
    kind: 'pg',
    async execute(sql) {
      capturedSql.push(sql);
      return [];
    },
  };
  await tryExecuteNarrowSearchPostgres({
    dbAdapter: mockDb,
    coerceTypes: {},
    selectSql: 'SELECT i.url',
    fromAndWhereSql:
      "FROM boxel_index AS i WHERE i.realm_url = $1 AND i.type = 'instance' AND (i.is_deleted = FALSE OR i.is_deleted IS NULL)",
    baseValues: ['https://r/'],
    sort: [{ by: 'cardTitle', direction: 'asc' }],
    entryType: 'instance',
    pageSize: 10,
    pageNumber: 0,
    realmUrl: 'https://r/',
    sourceTable: 'boxel_index',
    prerenderedTable: 'prerendered_html',
    isCappedRequest: false,
    cappedTotalLimit: 10_000,
  });
  let sortSql = capturedSql.find((s) => s.includes('i.title_sort'));
  assert.ok(sortSql, 'title sort must route via card_meta');
  assert.match(
    sortSql,
    /ORDER BY i\.title_sort ASC NULLS LAST, LOWER\(i\.title\) ASC NULLS LAST/,
    'title sort must break 256-char prefix ties with full LOWER(i.title)',
  );
  assertValidPgSql(sortSql, 'narrow-search-plan title_sort tiebreaker');
});

await test('review-guard: log-query-pg keeps WHERE bind values isolated from custom sort, handles grouped size=0, and maps 42P01 to InvalidQueryError', async () => {
  let { executeLogQueryPostgres } =
    await import('../packages/runtime-common/query-engine/log-query-pg.ts');
  let calls = [];
  let mockDb = {
    kind: 'pg',
    async execute(sql, opts) {
      calls.push({ sql, bind: opts?.bind ?? [] });
      if (sql.includes('SELECT COUNT(*)::int AS total')) {
        return [{ total: 2 }];
      }
      return [];
    },
  };
  await executeLogQueryPostgres(mockDb, 'https://r/', {
    from: { log: 'events.jsonl' },
    sort: [{ by: 'customMetric', direction: 'desc' }],
    facets: [{ by: 'level' }],
    page: { size: 10, number: 0 },
  });
  let selectCall = calls.find((c) => c.sql.includes('SELECT line_no'));
  let countCall = calls.find((c) => c.sql.includes('SELECT COUNT(*)'));
  let facetCall = calls.find((c) => c.sql.includes('AS val, COUNT(*)'));
  assert.ok(
    selectCall && countCall && facetCall,
    'must execute select, count, and facet',
  );
  assert.equal(
    selectCall.bind.length,
    countCall.bind.length + 1,
    'custom sort param must appear only in SELECT bind array, not COUNT(*)',
  );
  assert.equal(
    facetCall.bind.length,
    countCall.bind.length + 1,
    'facet bind array must clone clean WHERE values without leaked sort params',
  );

  // Grouped size === 0 must return [] without querying LIMIT 1
  let groupedCalls = 0;
  let groupedZeroRes = await executeLogQueryPostgres(
    {
      kind: 'pg',
      async execute() {
        groupedCalls++;
        return [{ _g0: 'x', _a0: 1 }];
      },
    },
    'https://r/',
    {
      from: { log: 'events.jsonl' },
      group: { by: 'level', aggregates: { n: { count: true } } },
      page: { size: 0 },
    },
  );
  assert.equal(groupedCalls, 0);
  assert.deepEqual(groupedZeroRes.data, []);
  assert.equal(groupedZeroRes.meta.page.hasMore, false);

  // Missing table 42P01 must throw InvalidQueryError
  await assert.rejects(
    () =>
      executeLogQueryPostgres(
        {
          kind: 'pg',
          async execute() {
            let e = new Error('relation "boxel_log_lines" does not exist');
            e.code = '42P01';
            throw e;
          },
        },
        'https://r/',
        { from: { log: 'events.jsonl' } },
      ),
    /boxel_log_lines.*not provisioned/,
  );
});

await test('review-guard: field-specific graph navigation requires exact cl.field_path without blank fallback', async () => {
  let { compileLinksCondition } =
    await import('../packages/runtime-common/query-engine/object-navigation-sql.ts');
  let flatten = (expr) =>
    expr.map((p) => (typeof p === 'string' ? p : '$P')).join(' ');

  let outbound = flatten(compileLinksCondition({ links: { via: 'author' } }));
  assert.match(outbound, /cl\.field_path = \$P/);
  assert.doesNotMatch(outbound, /cl\.field_path = ''/);

  let inbound = flatten(
    compileLinksCondition({
      links: {
        direction: 'inbound',
        target: 'https://r/List/1',
        field: 'items',
      },
    }),
  );
  assert.match(inbound, /cl\.field_path = \$P/);
  assert.doesNotMatch(inbound, /cl\.field_path = ''/);

  let multiHop = flatten(
    compileLinksCondition({
      links: { via: 'parent', hops: { min: 1, max: 3 } },
    }),
  );
  assert.match(multiHop, /cl\.field_path = \$P/);
  assert.match(multiHop, /cl2\.field_path = \$P/);
  assert.doesNotMatch(multiHop, /field_path = ''/);
});

await test('review-guard: BIV filter plan bails out on >=512-char text literals and >6-segment deep paths', async () => {
  let { extractBivFilterPredicates } =
    await import('../packages/runtime-common/query-engine/biv-filter-plan.ts');

  // Exact < 512 chars and <= 6 segments still lower to BIV
  assert.ok(
    extractBivFilterPredicates({
      eq: { 'a.b.c.d.e.f': 'x'.repeat(511) },
    }),
    '6-segment path with 511-char literal must remain eligible for BIV',
  );

  // Depth > 6 must bail out
  assert.equal(
    extractBivFilterPredicates({
      eq: { 'a.b.c.d.e.f.g': 'ok' },
    }),
    null,
    '7-segment path must bail out to exact boxel_index',
  );

  // Truncation boundary (>= 512 chars) must bail out for eq, in, range, not.eq
  let long512 = 'x'.repeat(512);
  assert.equal(
    extractBivFilterPredicates({ eq: { bio: long512 } }),
    null,
    'eq with 512-char literal must bail out',
  );
  assert.equal(
    extractBivFilterPredicates({ in: { bio: ['short', long512] } }),
    null,
    'in with 512-char literal must bail out',
  );
  assert.equal(
    extractBivFilterPredicates({ range: { bio: { gte: long512 } } }),
    null,
    'range with 512-char bound must bail out',
  );
  assert.equal(
    extractBivFilterPredicates({ not: { eq: { bio: long512 } } }),
    null,
    'not.eq with 512-char literal must bail out',
  );
});

await test('review-guard: embedding sync trigger preserves sidecar-only rows and nearDistanceSql isolates explicit model', async () => {
  let fs = await import('node:fs');
  let embMig = fs.readFileSync(
    'packages/postgres/migrations/1797047603579_query-embedding-sync.js',
    'utf8',
  );
  assert.match(
    embMig,
    /OLD\.has_error IS NOT DISTINCT FROM NEW\.has_error/,
    'embedding sync trigger must check has_error in its early-return guard',
  );
  assert.match(
    embMig,
    /boxel_extract_search_doc_vectors\(OLD\.search_doc\)/,
    'embedding sync trigger must diff OLD vs NEW inline vector paths instead of wiping sidecar rows',
  );

  let { executeAlgebraicPlanPostgres } =
    await import('../packages/runtime-common/query-engine/plan-operators.ts');
  let capturedSql = [];
  let capturedBinds = [];
  let mockDb = {
    kind: 'pg',
    async execute(sql, opts) {
      capturedSql.push(sql);
      capturedBinds.push(opts?.bind ?? []);
      return [];
    },
  };
  await executeAlgebraicPlanPostgres(
    mockDb,
    'm.url',
    "FROM boxel_index AS i WHERE i.realm_url = $1 AND i.type = 'instance'",
    ['https://r/'],
    {
      sort: [
        {
          by: 'embedding',
          near: { vector: [0.1, 0.2, 0.3], model: 'qwen3-8b@2026-11-05' },
        },
      ],
      page: { size: 5, number: 0 },
    },
    'prerendered_html',
    'https://r/',
  );
  let idx = capturedSql.findIndex((s) => s.includes('card_embeddings'));
  assert.ok(idx >= 0, 'near sort must query card_embeddings');
  assert.ok(
    capturedBinds[idx].includes('qwen3-8b@2026-11-05'),
    'near sort must bind explicit model instead of hardcoding default',
  );
  assertValidPgSql(capturedSql[idx], 'near sort with explicit model');
});

console.log(`\nQuery 2.2 Regressions: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  process.exit(1);
}
