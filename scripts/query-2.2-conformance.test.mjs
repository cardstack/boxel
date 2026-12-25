/* global console, process */
// Query 2.2 Surface-Driven Wire, Grammar, BXL & Refusal Conformance Suite
// (Modeled on packages/bxl/tests/unit/function-coverage-cli.ts)
//
// Reads the live `FILTER_OPERATORS` and `SEARCH_ENTRY_QUERY_MEMBERS` registries
// directly from runtime-common: adding any filter operator or top-level wire
// member without a passing conformance case FAILS the suite automatically.
//
// Run: node --experimental-strip-types scripts/query-2.2-conformance.test.mjs

import assert from 'node:assert/strict';
import { FILTER_OPERATORS } from '../packages/runtime-common/query.ts';
import {
  parseSearchEntryQueryFromPayload,
  policyScopedQuery,
  SEARCH_ENTRY_QUERY_MEMBERS,
} from '../packages/runtime-common/search-entry.ts';
import { desugarWireQuery } from '../packages/runtime-common/query-engine/wire-desugar.ts';
import { tryRewriteSqlToCardMeta } from '../packages/runtime-common/query-engine/narrow-meta-rewrite.ts';
import { compilePatternCondition } from '../packages/runtime-common/query-engine/retrieval-operators.ts';
import {
  compileBxlObjectFilter,
  compileBxlObjectFilterWithMeta,
} from '../packages/runtime-common/query-engine/bxl-object-filter.ts';
import { compileBxl } from '../packages/bxl/src/index.ts';

const REALM = 'https://example.test/sample-user/museum/';
const MEDIA = 'https://example.test/sample-user/media/';
const VM = { module: `${MEDIA}video-moment`, name: 'VideoMoment' };
const ARTWORK = { module: `${REALM}artwork`, name: 'Artwork' };
const PRODUCT = {
  module: 'https://example.test/shop/product',
  name: 'Product',
};

const coveredWireMembers = new Set();
const coveredFilterOps = new Set();

function recordFilterOps(node) {
  if (!node || typeof node !== 'object') return;
  for (let key of Object.keys(node)) {
    if (FILTER_OPERATORS.includes(key)) {
      coveredFilterOps.add(key);
    }
    if (key === 'every' || key === 'any') {
      if (Array.isArray(node[key])) node[key].forEach(recordFilterOps);
    } else if (key === 'not') {
      recordFilterOps(node[key]);
    } else if (
      key === 'hasField' &&
      node[key] &&
      typeof node[key] === 'object' &&
      'where' in node[key]
    ) {
      recordFilterOps(node[key].where);
    } else if (
      key === 'links' &&
      node[key] &&
      typeof node[key] === 'object' &&
      'where' in node[key]
    ) {
      recordFilterOps(node[key].where);
    }
  }
}

let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    fn();
    passed++;
  } catch (err) {
    failed++;
    console.error(`  FAIL ${name}:\n    ${err?.message ?? err}`);
  }
}

function parseAndTrack(payload) {
  for (let key of Object.keys(payload)) {
    if (SEARCH_ENTRY_QUERY_MEMBERS.includes(key)) {
      coveredWireMembers.add(key);
    }
  }
  let d1 = desugarWireQuery(payload);
  let d2 = desugarWireQuery(d1);
  assert.deepEqual(d2, d1, 'desugarWireQuery must be idempotent');
  let parsed = parseSearchEntryQueryFromPayload(payload);
  if (parsed.itemQuery.filter) {
    recordFilterOps(parsed.itemQuery.filter);
  }
  return parsed;
}

console.log('Query 2.2 Surface-Driven Conformance Suite\n');

// ---------------------------------------------------------------------------
// 1. Example queries: Media (shell.gts + moment-finder.gts)
// ---------------------------------------------------------------------------
check(
  'Media: Lately on HN (blend RRF + item. signals + page.total=none)',
  () => {
    let p = parseAndTrack({
      realms: [MEDIA],
      filter: {
        every: [
          { 'item.on': VM },
          { not: { 'item.on': VM, eq: { 'item.isDuplicate': true } } },
        ],
      },
      sort: [
        {
          blend: [
            { by: 'item.hnScore', 'item.on': VM, weight: 1, direction: 'desc' },
            {
              by: 'item.lastDiscussed',
              'item.on': VM,
              weight: 2,
              direction: 'desc',
            },
          ],
          k: 60,
        },
      ],
      fields: { entry: ['item.vid', 'item.title', 'item.hnScore'] },
      page: { size: 24, total: 'none' },
    });
    assert.equal(p.itemQuery.page.total, 'none');
    assert.equal(p.itemQuery.sort[0].blend[0].by, 'hnScore');
    assert.equal(p.itemQuery.sort[0].blend[1].by, 'lastDiscussed');
  },
);

check('Media: outshine shelf (rerank top + compare + expression)', () => {
  let p = parseAndTrack({
    realms: [MEDIA],
    filter: { 'item.on': VM },
    sort: [
      {
        top: 300,
        expression:
          'IF(stats.hnScore.count >= 3, hnScore - stats.hnScore.median, NA())',
        compare: { by: 'channel' },
      },
      { by: 'item.hnScore', 'item.on': VM, direction: 'desc' },
    ],
    page: { size: 24, total: 'none' },
  });
  assert.equal(p.itemQuery.sort.length, 2);
});

check('Media: relative date math shelves (now/y, now-6M/M, now-10y/y)', () => {
  let p = parseAndTrack({
    realms: [MEDIA],
    filter: {
      every: [
        {
          'item.on': VM,
          range: { 'item.firstDiscussedOn': { lte: 'now-10y/y' } },
        },
        {
          'item.on': VM,
          range: { 'item.lastRecommendedOn': { gte: 'now/y' } },
        },
        { 'item.on': VM, range: { 'item.recentOn': { gte: 'now-6M/M' } } },
      ],
    },
    page: { size: 10 },
  });
  let f = p.itemQuery.filter.every;
  assert.match(f[0].range.firstDiscussedOn.lte, /^\d{4}-01-01$/);
  assert.match(f[1].range.lastRecommendedOn.gte, /^\d{4}-01-01$/);
  assert.match(f[2].range.recentOn.gte, /^\d{4}-\d{2}-01$/);
});

check(
  'Media: moment-finder collapse + facets page.size=0 + within string modifier',
  () => {
    let p = parseAndTrack({
      realms: [MEDIA],
      filter: {
        every: [
          {
            'item.on': VM,
            matches: 'rust borrow checker',
            within: 'item.segments',
          },
          { not: { 'item.on': VM, eq: { 'item.isDuplicate': true } } },
        ],
      },
      collapse: { by: 'item.vid', 'item.on': VM },
      facets: [{ by: 'item.category', size: 25 }],
      page: { size: 0 },
    });
    assert.equal(p.itemQuery.collapse.by, 'vid');
    assert.equal(p.itemQuery.facets[0].by, 'category');
    assert.equal(p.itemQuery.facets[0].limit, 25);
  },
);

// ---------------------------------------------------------------------------
// 2. Example queries: Search (finder.gts)
// ---------------------------------------------------------------------------
check(
  'Media: typed(vm, [NOT_DUPLICATE]) bare fields + Search bare sort lastModified',
  () => {
    let p1 = parseAndTrack({
      realms: [MEDIA],
      type: VM,
      filter: { not: { eq: { isDuplicate: true } } },
      sort: [{ by: 'hnScore', direction: 'desc' }],
      page: { size: 24, total: 'none' },
    });
    assert.equal(p1.itemQuery.filter.on.name, 'VideoMoment');
    assert.equal(p1.itemQuery.sort[0].by, 'hnScore');
    assert.equal(p1.itemQuery.sort[0].on.name, 'VideoMoment');

    let p2 = parseAndTrack({
      realms: [REALM],
      federation: { results: 'merged' },
      scope: 'cards',
      sort: [{ by: 'lastModified', direction: 'desc' }],
      page: { size: 24, total: 'capped' },
    });
    assert.equal(p2.itemQuery.sort[0].by, 'lastModified');
  },
);

check('Search: federation + scope + bare _cardType + stats facet', () => {
  let p = parseAndTrack({
    realms: [REALM, MEDIA],
    federation: { results: 'merged' },
    scope: 'cards',
    filter: { eq: { _cardType: 'Artwork' } },
    facets: [
      { by: '_cardType', size: 25 },
      { by: 'yearCreated', stats: true, size: 1 },
    ],
    page: { size: 24, number: 0, total: 'capped' },
  });
  assert.equal(p.scope, 'cards');
  assert.equal(p.itemQuery.filter.eq._cardType, 'Artwork');
  assert.equal(p.itemQuery.facets[0].limit, 25);
});

// ---------------------------------------------------------------------------
// 3. Example queries: Art Museum (museum-explorer.gts)
// ---------------------------------------------------------------------------
check(
  'Art Museum: $REALM top-level type + prefix/typo text + _type facet',
  () => {
    let p = parseAndTrack({
      realms: [REALM],
      type: '$REALM/artwork#Artwork',
      filter: { text: { query: 'rif', prefix: true, typos: true } },
      facets: [{ by: '_type', size: 15 }],
      page: { size: 24, number: 0, total: 'exact' },
    });
    assert.equal(p.itemQuery.filter.every[0].type.module, `${REALM}artwork`);
    assert.equal(p.itemQuery.filter.every[1].text.prefix, true);
  },
);

check('Art Museum: BXL expression + $bxl template tag + types map', () => {
  const bxl = (strings) => ({ $bxl: strings.raw.join('') });
  let types = {
    Art3D: { module: `${REALM}three-d-art`, name: 'ThreeDimensionalArt' },
    Jewelry: { module: `${REALM}three-d-art`, name: 'Jewelry' },
  };
  let expr = 'is($Art3D) and (is($Jewelry) | not) and .yearCreated < 1800';
  // Verify pure valid jq through real compileBxl
  let compiled = compileBxl(expr, { mode: 'expression' });
  assert.deepEqual(compiled.warnings, []);
  assert.equal(compiled.changed, false);

  parseAndTrack({
    realms: [REALM],
    types,
    filter: { expression: expr },
    page: { size: 10 },
  });
  parseAndTrack({
    realms: [REALM],
    types,
    filter: bxl`is($Art3D) and (is($Jewelry) | not)`,
    page: { size: 10 },
  });
});

// ---------------------------------------------------------------------------
// 4. Complete Operator & Wire-Member Matrix (covers every remaining op)
// ---------------------------------------------------------------------------
check('Matrix: in, contains, any, paths, cardUrls, hasField, links', () => {
  parseAndTrack({
    realms: [REALM],
    cardUrls: [`${REALM}Artwork/1`],
    filter: {
      any: [
        { 'item.on': PRODUCT, in: { 'item.brand': ['Acme', 'Beta'] } },
        { 'item.on': PRODUCT, contains: { 'item.title': 'Pro' } },
        { paths: ['Artwork/'] },
        { hasField: { type: ARTWORK, path: 'dimensions' } },
        { links: { via: 'artist', type: ARTWORK } },
      ],
    },
  });
});

check('Matrix: let bindings + pattern, within (object), near, logLines', () => {
  parseAndTrack({
    realms: [REALM],
    let: {
      $featured: {
        from: { filter: { expression: 'is($CardDef)' } },
        select: 'brand',
      },
    },
    filter: {
      every: [
        {
          pattern: {
            field: 'code',
            regex: '^ENG-[0-9]+$',
            caseInsensitive: true,
          },
        },
        { within: { query: 'optimizer', heading: 'Planner' } },
        { near: { vector: [1, 0, 0], maxDistance: 0.2 } },
        { logLines: { level: 'error', contains: 'timeout' } },
      ],
    },
  });
});

// ---------------------------------------------------------------------------
// 5. Refusal / Negative Conformance Matrix
// ---------------------------------------------------------------------------
const REFUSALS = [
  [
    'unknown top-level member',
    { bogusMember: 1 },
    /unknown member "bogusMember"/,
  ],
  [
    'unknown filter member',
    { filter: { bogusOp: 1 } },
    /unknown filter member "bogusOp"/,
  ],
  [
    'unknown sort member',
    { sort: [{ bogusSort: 1 }] },
    /unknown sort member "bogusSort"/,
  ],
  [
    'invalid page.total',
    { page: { size: 10, total: 'bogus' } },
    /total must be/,
  ],
  ['empty text.query', { filter: { text: { query: '   ' } } }, /text\.query/],
  ['empty near.vector', { filter: { near: { vector: [] } } }, /near\.vector/],
  [
    'missing pattern.regex',
    { filter: { pattern: { field: 'title', regex: '' } } },
    /pattern\.regex/,
  ],
  [
    'invalid bare non-synthetic field',
    { filter: { eq: { title: 'foo' } } },
    /must be addressed through item\./,
  ],
  // Input validation regressions
  [
    'SQLi in expression sort direction',
    {
      sort: [
        { expression: '.rating', direction: 'DESC; SELECT pg_sleep(5) --' },
      ],
    },
    /direction must be/,
  ],
  [
    'SQLi in blend signal direction',
    {
      sort: [{ blend: [{ expression: '.rating', direction: 'ASC) --' }] }],
    },
    /direction must be/,
  ],
  [
    'DoS > 20 facets per query',
    { facets: Array.from({ length: 21 }, (_, i) => ({ by: `f${i}` })) },
    /at most 20/,
  ],
  [
    'DoS > 8 blend signals',
    {
      sort: [
        { blend: Array.from({ length: 9 }, () => ({ expression: '.rating' })) },
      ],
    },
    /at most 8/,
  ],
];

for (let [label, payload, pattern] of REFUSALS) {
  check(`Refusal: ${label}`, () => {
    assert.throws(() => parseSearchEntryQueryFromPayload(payload), pattern);
  });
}

check('Refusal: BXL expression > 4096 chars', () => {
  assert.throws(
    () =>
      compileBxlObjectFilter('is($Artwork) ' + 'and .x == 1 '.repeat(400), {
        types: { Artwork: ARTWORK },
      }),
    /maximum length/,
  );
});

check('Refusal: BXL nesting depth > 32', () => {
  let deep = '('.repeat(40) + 'is($Artwork)' + ') | not'.repeat(40);
  assert.throws(
    () => compileBxlObjectFilter(deep, { types: { Artwork: ARTWORK } }),
    /maximum nesting depth/,
  );
});

check('Security: card_links target join enforces same-realm isolation', () => {
  let expr = compileBxlObjectFilter('.artist.name == "Secret"', {
    types: {},
  });
  let sql = expr.map((p) => (typeof p === 'string' ? p : '$P')).join(' ');
  assert.match(sql, /tgt\d+\.realm_url = i\.realm_url/);
});

check('Soundness: != compiles as NOT (==) uniformly', () => {
  let expr = compileBxlObjectFilter('.culture != "Egypt"', { types: {} });
  let sql = expr.map((p) => (typeof p === 'string' ? p : '$P')).join(' ');
  assert.match(sql, /^NOT \(/);
});

check('Refusal: unknown BXL type alias', () => {
  assert.throws(
    () => compileBxlObjectFilter('is($DoesNotExist)', { types: {} }),
    /Unknown type alias/,
  );
});

check('Semver: empty range compiles to FALSE with warning', () => {
  let res = compileBxlObjectFilterWithMeta('is($Inv)', {
    types: { Inv: { module: '@acme/billing@^9.0.0/invoice', name: 'Invoice' } },
    knownTypes: ['@acme/billing@1.0.0/invoice/Invoice'],
  });
  assert.equal(res.warnings.length, 1);
  assert.equal(res.warnings[0].code, 'empty-version-range');
});

check(
  'Notes wire shape: select, explain, collapse.keep, field-keyed near + sort.near',
  () => {
    let q = parseAndTrack({
      type: {
        module: 'https://example.test/notes/stance',
        name: 'PostStance',
      },
      filter: {
        every: [
          { in: { dimension: ['entity', 'genre'] } },
          { near: { keywordVector: { to: [0.1, 0.2, 0.3, 0.4] } } },
        ],
      },
      sort: [{ by: 'keywordVector', near: [0.1, 0.2, 0.3, 0.4] }],
      collapse: { by: 'authorHandle', keep: 1 },
      select: ['postUri', 'topic'],
      explain: true,
      page: { size: 50 },
    });
    assert.deepEqual(q.select, ['postUri', 'topic']);
    assert.equal(q.explain, true);
    assert.equal(q.itemQuery.collapse?.perGroup, 1);
  },
);

check(
  'Desugarer: rerank, timeZone, typeahead, regex, linkedFrom, string collapse',
  () => {
    let q = parseAndTrack({
      type: 'https://example.test/media/models#Talk',
      filter: {
        every: [
          { typeahead: 'kleppm', typos: true },
          { regex: { title: '^Design' } },
          {
            linkedFrom: {
              card: 'https://example.test/media/Channel/example-channel',
              field: 'talks',
            },
          },
        ],
      },
      collapse: 'channel',
      rerank: { expression: 'hnScore * 2', direction: 'desc', top: 100 },
      timeZone: 'America/New_York',
      page: { size: 24 },
    });
    assert.equal(q.timeZone, 'America/New_York');
    assert.equal(q.itemQuery.collapse?.perGroup, 1);
    assert.equal(q.itemQuery.sort?.length, 1);
  },
);

check('Plain matches stays canonical matches (no flags)', () => {
  let q = parseAndTrack({ filter: { matches: 'bronze' } });
  assert.equal(q.itemQuery.filter?.matches, 'bronze');
});

// ---------------------------------------------------------------------------
// 6. Surface Coverage Gate (BXL-style: every registered op/member MUST run)
// ---------------------------------------------------------------------------
check('Coverage gate: 100% of SEARCH_ENTRY_QUERY_MEMBERS exercised', () => {
  let missing = SEARCH_ENTRY_QUERY_MEMBERS.filter(
    (m) => !coveredWireMembers.has(m),
  );
  assert.deepEqual(
    missing,
    [],
    `Uncovered wire members: ${missing.join(', ')}`,
  );
});

check('Coverage gate: 100% of FILTER_OPERATORS exercised', () => {
  let missing = FILTER_OPERATORS.filter((op) => !coveredFilterOps.has(op));
  assert.deepEqual(
    missing,
    [],
    `Uncovered filter operators: ${missing.join(', ')}`,
  );
});

check('blend[].weight and blend.k SQLi rejected', () => {
  assert.throws(
    () =>
      parseSearchEntryQueryFromPayload({
        sort: [
          {
            blend: [
              {
                by: 'item.lastModified',
                weight: '1::double precision + (SELECT 1)',
              },
            ],
          },
        ],
      }),
    /weight must be a finite number/,
  );
  assert.throws(
    () =>
      parseSearchEntryQueryFromPayload({
        sort: [{ blend: [{ by: 'item.lastModified' }], k: -1 }],
      }),
    /blend\.k must be a finite positive number/,
  );
});

check('policyScopedQuery scopes query.let subqueries', () => {
  let parsed = parseSearchEntryQueryFromPayload({
    let: {
      $victim: {
        from: { filter: { eq: { 'item.title': 'Secret' } } },
        one: true,
      },
    },
    filter: { eq: { 'item.title': 'Public' } },
  });
  let grant = [{ eq: { status: 'public' } }];
  let scoped = policyScopedQuery(parsed, grant);
  let letFilter = scoped.itemQuery.let?.$victim?.from?.filter;
  assert.ok(
    JSON.stringify(letFilter).includes('"status":"public"'),
    'let binding subquery MUST carry policy grant filter',
  );
});

check('root ._title / ._cardType probes card_meta, never bare i.title', () => {
  let expr = compileBxlObjectFilter(
    '._title == "Hello" and ._cardType == "Painting"',
    {
      types: { Artwork: ARTWORK },
      attributeStorage: 'value_store',
    },
  );
  let sql = expr.filter((x) => typeof x === 'string').join(' ');
  assert.ok(!/\bi\.title\b/.test(sql), `must not emit bare i.title: ${sql}`);
  assert.ok(
    !/\bi\.card_type\b/.test(sql),
    `must not emit bare i.card_type: ${sql}`,
  );
});

check('exponential multiFieldStream DoS capped by subquery budget', () => {
  let nested = '.a == "x"';
  for (let i = 0; i < 6; i++) {
    nested = `(.a, .b, .c, .d)[] | select(${nested})`;
  }
  assert.throws(
    () =>
      compileBxlObjectFilter(nested, {
        types: { Artwork: ARTWORK },
        attributeStorage: 'value_store',
      }),
    /budget|depth/i,
  );
});

check('UNREWRITTEN_TYPES_RE is stateless across repeated calls', () => {
  let badSql =
    'SELECT i.url, i.types FROM boxel_index AS i WHERE i.realm_url = $1';
  assert.strictEqual(tryRewriteSqlToCardMeta(badSql), null);
  assert.strictEqual(tryRewriteSqlToCardMeta(badSql), null);
  assert.strictEqual(tryRewriteSqlToCardMeta(badSql), null);
});

check(
  'ReDoS bypasses (((a+))+, backreferences, malformed regex) rejected',
  () => {
    for (let bad of ['((a+))+', '(a+){1,100}', '(.*a.*)\\1\\1', '[']) {
      assert.throws(
        () =>
          compilePatternCondition({ pattern: { field: 'title', regex: bad } }),
        /rejected|unsupported|valid regular expression/i,
        `should reject regex: ${bad}`,
      );
    }
  },
);

check('extreme relative date offset rejected cleanly (no RangeError)', () => {
  assert.throws(
    () =>
      parseSearchEntryQueryFromPayload({
        type: `${REALM}artwork#Artwork`,
        filter: { range: { 'item.createdAt': { gte: 'now+999999999y' } } },
      }),
    /relative date offset out of range/i,
  );
});

check(
  'Object.prototype keys, linear ReDoS scanner & page.number rejected',
  () => {
    assert.throws(
      () => compileBxlObjectFilter('is(toString)', { types: {} }),
      /Unknown type alias/i,
    );
    for (let bad of [
      '((a)+)+',
      '((a){1,50}){1,50}',
      '(a|a)+',
      '(?<=a)b',
      '(?<x>a)',
    ]) {
      assert.throws(
        () =>
          compilePatternCondition({ pattern: { field: 'title', regex: bad } }),
        /rejected|unsupported|valid regular expression/i,
        `should reject regex: ${bad}`,
      );
    }
    assert.throws(
      () =>
        parseSearchEntryQueryFromPayload({
          page: { size: 10, number: 'foo' },
        }),
      /number must be a finite non-negative number/i,
    );
  },
);

console.log(
  `\nQuery 2.2 Conformance: ${passed} passed, ${failed} failed ` +
    `(wire members: ${coveredWireMembers.size}/${SEARCH_ENTRY_QUERY_MEMBERS.length}, ` +
    `filter operators: ${coveredFilterOps.size}/${FILTER_OPERATORS.length})`,
);
if (failed > 0) {
  process.exit(1);
}
