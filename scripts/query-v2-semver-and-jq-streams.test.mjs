/* global console */
// Query 2.2 Semver Expansion, $Alias jq Variables, and Multi-Field Streams Test
//
// Run: node --experimental-strip-types scripts/query-v2-semver-and-jq-streams.test.mjs

import assert from 'node:assert/strict';
import {
  compileBxlObjectFilter,
  compileBxlObjectFilterWithMeta,
} from '../packages/runtime-common/query-engine/bxl-object-filter.ts';
import { parseSearchEntryQueryFromPayload } from '../packages/runtime-common/search-entry.ts';
import {
  expandSemverTypes,
  satisfiesSemver,
} from '../packages/runtime-common/query-engine/semver-type-expansion.ts';
import { compileBxl, jq } from '../packages/bxl/src/index.ts';

function flattenSql(expr) {
  return expr
    .map((p) =>
      typeof p === 'string' ? p : `$PARAM(${JSON.stringify(p.param)})`,
    )
    .join(' ');
}

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

console.log('Query 2.2 Semver, $Alias, and Multi-Field Streams Tests:\n');

// 1. Semver comparator & range semantics
test('satisfiesSemver: ^, ~, wildcards, comma-AND, ||, prerelease gating', () => {
  assert.equal(satisfiesSemver('2.3.1', '^2.0.0'), true);
  assert.equal(satisfiesSemver('3.0.0', '^2.0.0'), false);
  assert.equal(satisfiesSemver('1.4.9', '~1.4.0'), true);
  assert.equal(satisfiesSemver('1.5.0', '~1.4.0'), false);
  assert.equal(satisfiesSemver('2.9.4', '2.x'), true);
  assert.equal(satisfiesSemver('1.9.9', '2.x'), false);
  assert.equal(satisfiesSemver('2.1.0', '>=1.0.0,<3.0.0'), true);
  assert.equal(satisfiesSemver('3.0.0', '>=1.0.0,<3.0.0'), false);
  assert.equal(satisfiesSemver('1.0.0', '1.x || 3.x'), true);
  assert.equal(satisfiesSemver('2.0.0', '1.x || 3.x'), false);
  // Prerelease excluded by default under `*` and `^2.0.0`
  assert.equal(satisfiesSemver('2.0.0-rc.1', '*'), false);
  assert.equal(
    satisfiesSemver('2.0.0-rc.1', '*', { includePrerelease: true }),
    true,
  );
  assert.equal(satisfiesSemver('2.0.0-rc.1', '^2.0.0'), false);
  assert.equal(satisfiesSemver('2.0.0-rc.1', '>=2.0.0-alpha.1'), true);
});

const KNOWN_TYPES = [
  '@acme/billing/invoice/Invoice',
  '@acme/billing@1.0.0/invoice/Invoice',
  '@acme/billing@1.4.2/invoice/Invoice',
  '@acme/billing@2.0.0-rc.1/invoice/Invoice',
  '@acme/billing@2.0.0/invoice/Invoice',
  '@acme/billing@2.1.0-rc.1/invoice/Invoice',
  '@acme/billing@2.3.1/invoice/Invoice',
  '@acme/billing@3.0.0/invoice/Invoice',
  '@acme/other@1.0.0/invoice/Invoice',
];

// 2. Unversioned default `*`
test('expandSemverTypes: unversioned RRI defaults to * (all non-prerelease + unversioned)', () => {
  let res = expandSemverTypes(
    { Invoice: { module: '@acme/billing/invoice', name: 'Invoice' } },
    { knownTypes: KNOWN_TYPES },
  );
  assert.deepEqual(res.warnings, []);
  assert.deepEqual(res.expandedTypes.Invoice, [
    '@acme/billing/invoice/Invoice',
    '@acme/billing@1.0.0/invoice/Invoice',
    '@acme/billing@1.4.2/invoice/Invoice',
    '@acme/billing@2.0.0/invoice/Invoice',
    '@acme/billing@2.3.1/invoice/Invoice',
    '@acme/billing@3.0.0/invoice/Invoice',
  ]);
});

// 3. Explicit caret range + prerelease flag
test('expandSemverTypes: explicit ^2.0.0 excludes 2.1.0-rc.1 unless includePrerelease=true (and always excludes 2.0.0-rc.1 < 2.0.0)', () => {
  let r1 = expandSemverTypes(
    { InvoiceV2: { module: '@acme/billing@^2.0.0/invoice', name: 'Invoice' } },
    { knownTypes: KNOWN_TYPES },
  );
  assert.deepEqual(r1.expandedTypes.InvoiceV2, [
    '@acme/billing@2.0.0/invoice/Invoice',
    '@acme/billing@2.3.1/invoice/Invoice',
  ]);
  let r2 = expandSemverTypes(
    { InvoiceV2: { module: '@acme/billing@^2.0.0/invoice', name: 'Invoice' } },
    { knownTypes: KNOWN_TYPES, includePrerelease: true },
  );
  assert.deepEqual(r2.expandedTypes.InvoiceV2, [
    '@acme/billing@2.0.0/invoice/Invoice',
    '@acme/billing@2.1.0-rc.1/invoice/Invoice',
    '@acme/billing@2.3.1/invoice/Invoice',
  ]);
});

// 4. Empty range -> FALSE + warning
test('compileBxlObjectFilterWithMeta: empty version range compiles to FALSE with warning', () => {
  let compiled = compileBxlObjectFilterWithMeta('is($InvoiceV9)', {
    types: {
      InvoiceV9: { module: '@acme/billing@^9.0.0/invoice', name: 'Invoice' },
    },
    knownTypes: KNOWN_TYPES,
  });
  assert.equal(compiled.warnings.length, 1);
  assert.equal(compiled.warnings[0].code, 'empty-version-range');
  assert.match(flattenSql(compiled.expression), /FALSE/);
});

// 5. Native jq `$Alias` compiles through BOTH real compileBxl (changed: false) AND SQL compiler
test('native jq $Alias variables compile cleanly through compileBxl AND SQL compiler', () => {
  let expr = 'is($Invoice) and .status == "open" and .totalCents >= 1000000';
  let bxl = compileBxl(expr, { mode: 'expression' });
  assert.deepEqual(bxl.warnings, []);
  assert.equal(bxl.changed, false);

  let compiled = compileBxlObjectFilterWithMeta(expr, {
    types: {
      Invoice: { module: '@acme/billing/invoice', name: 'Invoice' },
    },
    knownTypes: KNOWN_TYPES,
  });
  let sql = flattenSql(compiled.expression);
  assert.match(sql, /types && ARRAY\[/);
  assert.match(sql, /@acme\/billing@2\.3\.1\/invoice\/Invoice/);
  assert.match(sql, /v\d+\.txt = \$PARAM\("open"\)/);
  assert.match(sql, /v\d+\.num >= \$PARAM\(1000000\)/);
});

// 6. Pure-jq multi-field comma stream compiles through BOTH compileBxl AND SQL compiler
test('pure-jq multi-field comma stream (.tags, .labels, .categories)[] | select(. == "urgent")', () => {
  let expr = '(.tags, .labels, .categories)[] | select(. == "urgent")';
  let bxl = compileBxl(expr, { mode: 'expression' });
  assert.deepEqual(bxl.warnings, []);
  assert.equal(bxl.changed, false);

  let sql = flattenSql(compileBxlObjectFilter(expr));
  assert.match(sql, /vp\d+\.path = ANY\(ARRAY\[/);
  assert.match(sql, /\$PARAM\("tags"\)/);
  assert.match(sql, /\$PARAM\("labels"\)/);
  assert.match(sql, /\$PARAM\("categories"\)/);
  assert.match(sql, /v\d+\.txt = \$PARAM\("urgent"\)/);
});

// 7. Single-field scalar array stream `.tags[] | select(. | contains("urg"))`
test('single-field scalar array stream .tags[] | select(. | contains("urg"))', () => {
  let expr = '.tags[] | select(. | contains("urg"))';
  let bxl = compileBxl(expr, { mode: 'expression' });
  assert.deepEqual(bxl.warnings, []);

  let sql = flattenSql(compileBxlObjectFilter(expr));
  assert.match(sql, /vp\d+\.path = \$PARAM\("tags"\)/);
  assert.match(sql, /v\d+\.txt ILIKE \$PARAM\("%urg%"\)/);
});

// 8. extends($Invoice) across multiple semver versions
test('extends($Invoice) across multiple semver versions excludes all base versions', () => {
  let compiled = compileBxlObjectFilterWithMeta('extends($Invoice)', {
    types: {
      Invoice: { module: '@acme/billing@^2.0.0/invoice', name: 'Invoice' },
    },
    knownTypes: KNOWN_TYPES,
  });
  let sql = flattenSql(compiled.expression);
  assert.match(sql, /types && ARRAY\[/);
  assert.match(sql, /NOT \(cm\d+\.primary_type = ANY\(ARRAY\[/);
});

// 9. bxl`...` ({ $bxl }) and jq`...` ({ source }) template tags + search_doc backend on main
test('bxl`...` and jq`...` template tags work directly with search-entry and search_doc backend', () => {
  const bxl = (strings) => ({ $bxl: strings.raw.join('') });
  const types = {
    Art3D: { module: 'https://app.example/art-3d', name: 'Art3D' },
    Jewelry: { module: 'https://app.example/jewelry', name: 'Jewelry' },
    ExcavationSite: {
      module: 'https://app.example/site',
      name: 'ExcavationSite',
    },
  };

  // Entry wire parse with direct filter: bxl`...`
  const parsed = parseSearchEntryQueryFromPayload({
    types,
    filter: bxl`is($Art3D) and (is($Jewelry) | not) and .yearCreated < 1800 and (fields($ExcavationSite)[] | select(.country == "Egypt")) and (.department.name | contains("Ancient"))`,
  });
  assert.equal(parsed.itemQuery.types.Art3D.name, 'Art3D');

  // Compile using `search_doc` backend (for main without boxel_index_values)
  const sql1 = flattenSql(
    compileBxlObjectFilter(
      bxl`is($Art3D) and (is($Jewelry) | not) and .yearCreated < 1800 and (fields($ExcavationSite)[] | select(.country == "Egypt")) and (.department.name | contains("Ancient"))`,
      { types, attributeStorage: 'search_doc' },
    ),
  );
  assert.match(
    sql1,
    /i\.search_doc #>> ARRAY\[ \$PARAM\("yearCreated"\) \]::text\[\]\s*\)::numeric < \$PARAM\(1800\)/,
  );
  assert.match(sql1, /\$PARAM\("Egypt"\)/);
  assert.match(sql1, /\$PARAM\("%Ancient%"\)/);

  // Nested inside filter: { expression: jq`...` }
  const sql2 = flattenSql(
    compileBxlObjectFilter(
      jq`is($Art3D) and (.department.name | contains("Ancient"))`,
      { types, attributeStorage: 'search_doc' },
    ),
  );
  assert.match(sql2, /\$PARAM\("%Ancient%"\)/);

  // Multi-field comma stream under search_doc backend
  const sql3 = flattenSql(
    compileBxlObjectFilter(bxl`(.tags, .labels)[] | select(. == "urgent")`, {
      attributeStorage: 'search_doc',
    }),
  );
  assert.match(sql3, /jsonb_array_elements_text/);
  assert.match(sql3, /\$PARAM\("urgent"\)/);
});

console.log(`\n${passed} passed, 0 failed.`);
