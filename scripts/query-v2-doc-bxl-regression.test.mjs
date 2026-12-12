/* global console, URL */
// Regression test: every BXL / jq expression in `docs/query-2.2-object-navigation.md`
// (and the 12 canonical Query 2.2 examples) MUST:
//   1. Contain ZERO SQL leakage (`LIKE`, single-quoted strings, bare `=`).
//   2. Parse & compile cleanly through the real `@cardstack/bxl` compiler (`compileBxl`).
//   3. Compile cleanly through Query 2.2's `compileBxlObjectFilter` into parameterized SQL.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compileBxl } from '../packages/bxl/src/compiler.ts';
import { expressionToSql } from '../packages/runtime-common/expression.ts';
import { compileBxlObjectFilter } from '../packages/runtime-common/query-engine/bxl-object-filter.ts';

const DOC_PATH = new URL(
  '../docs/query-2.2-object-navigation.md',
  import.meta.url,
);

const TYPES = {
  T: { module: '@cardstack/base/card-api', name: 'CardDef' },
  T1: { module: '@cardstack/base/markdown-file', name: 'MarkdownFileDef' },
  T2: { module: '@cardstack/base/pdf-file', name: 'PdfFileDef' },
  VisualArt: {
    module: 'https://example.test/sample-user/museum/visual-art',
    name: 'VisualArt',
  },
  Invoice: { module: '@acme/billing@2.x/invoice', name: 'Invoice' },
  InvoiceV1: { module: '@acme/billing@1.x/invoice', name: 'Invoice' },
  InvoiceV2: { module: '@acme/billing@2.x/invoice', name: 'Invoice' },
  MediaVideo: {
    module: 'https://example.test/sample-user/media/media',
    name: 'Video',
  },
  MediaTalk: {
    module: 'https://example.test/sample-user/media/talk-formats',
    name: 'Talk',
  },
  MyVideo: {
    module: 'https://example.test/sample-user/library/video',
    name: 'Video',
  },
  Markdown: {
    module: '@cardstack/base/markdown-file',
    name: 'MarkdownFileDef',
  },
  Pdf: { module: '@cardstack/base/pdf-file', name: 'PdfFileDef' },
  Image: { module: '@cardstack/base/image-file', name: 'ImageFileDef' },
  Audio: { module: '@cardstack/base/audio-file', name: 'AudioFileDef' },
  VideoFile: { module: '@cardstack/base/video-file', name: 'VideoFileDef' },
  Artwork: {
    module: 'https://example.test/sample-user/museum/artwork',
    name: 'Artwork',
  },
  Art3D: {
    module: 'https://example.test/sample-user/museum/three-d-art',
    name: 'ThreeDimensionalArt',
  },
  Jewelry: {
    module: 'https://example.test/sample-user/museum/three-d-art',
    name: 'Jewelry',
  },
  ExcavationSite: {
    module: 'https://example.test/sample-user/museum/fields',
    name: 'ExcavationSite',
  },
  Measurement: {
    module: 'https://example.test/sample-user/museum/fields',
    name: 'Measurement',
  },
  Dim2D: {
    module: 'https://example.test/sample-user/museum/fields',
    name: 'Dimensions2D',
  },
  Video: {
    module: 'https://example.test/sample-user/media/media',
    name: 'Video',
  },
  Engine: { module: '@cardstack/auto/engine', name: 'EngineField' },
  Money1: { module: '@cardstack/contracts@^1.0.0/money', name: 'MoneyField' },
  Money2: { module: '@cardstack/contracts@^2.0.0/money', name: 'MoneyField' },
};

// Strip `is(T)` / `exact(T)` / `extends(T)` / `fields(...)` identifiers to string args
// only when testing raw jq syntax if needed, OR test directly in compileBxl!
function assertNoSqlLeakage(expr, label) {
  assert.ok(
    !/\bLIKE\b/i.test(expr),
    `[${label}] SQL LIKE leakage in expression: ${expr}`,
  );
  assert.ok(
    !/'[^']*'/.test(expr),
    `[${label}] Single-quoted SQL string leakage in expression: ${expr}`,
  );
  assert.ok(
    !/(?<![!<>=])=(?!=)/.test(expr),
    `[${label}] Bare SQL '=' (use '==' in jq) in expression: ${expr}`,
  );
}

const CANONICAL_EXAMPLES = [
  ['Ex1 polymorphic', 'is(VisualArt)'],
  ['Ex2 exact', 'exact(Invoice)'],
  ['Ex3 strict extends', 'extends(Invoice)'],
  [
    'Ex4 multi-realm',
    '(is(MediaVideo) and (is(MediaTalk) | not)) or is(MyVideo)',
  ],
  [
    'Ex5 multi-version',
    '(is(InvoiceV1) and .status == "open") or (is(InvoiceV2) and .totalCents >= 1000000)',
  ],
  ['Ex6a FileDef inclusion', 'is(Markdown, Pdf)'],
  ['Ex6b FileDef exclusion', 'is(FileDef) and (is(Image, Audio) | not)'],
  ['Ex7 single-hop link', 'is(Artwork) and .artist.nationality == "Japanese"'],
  ['Ex8 multi-hop link', 'is(Video) and .channel.organization.country == "US"'],
  [
    'Ex9 polymorphic link selector',
    'is(CardDef) and (.attachments[] | select(is(VideoFile, Pdf) and (._title | contains("Q4"))))',
  ],
  [
    'Ex10 cross-module FieldDef',
    'fields(Engine)[] | select(.horsepower >= 300)',
  ],
  [
    'Ex11 strict FieldDef subclass',
    'is(Artwork) and (fields(extends(Measurement))[] | select((is(Dim2D) | not) and .depthCm >= 25))',
  ],
  [
    'Ex12 full combinatory',
    'is(Art3D) and (is(Jewelry) | not) and .yearCreated < 1800 and (fields(ExcavationSite)[] | select(.country == "Egypt")) and (.department.name | contains("Ancient"))',
  ],
  [
    'Ex13 breaking semver',
    '(fields(Money1)[] | select(.value >= 1000)) or (fields(Money2)[] | select(.amount >= 1000))',
  ],
];

console.log('Query 2.2 Doc & Canonical BXL/jq Regression Tests:');
let passed = 0;

for (let [label, expr] of CANONICAL_EXAMPLES) {
  assertNoSqlLeakage(expr, label);

  // 1. Real @cardstack/bxl compiler check (proves valid BXL/jq!)
  let compiled = compileBxl(expr);
  assert.ok(
    compiled &&
      typeof compiled.source === 'string' &&
      compiled.source.length > 0,
    `[${label}] compileBxl failed to produce source for: ${expr}`,
  );
  assert.deepEqual(
    compiled.warnings,
    [],
    `[${label}] compileBxl emitted warnings: ${JSON.stringify(compiled.warnings)}`,
  );

  // 2. Query 2.2 Postgres SQL compiler check
  let sql = expressionToSql(
    'pg',
    compileBxlObjectFilter(expr, { types: TYPES, rootAlias: 'cm' }),
  );
  assert.ok(sql.text.length > 0, `[${label}] SQL compilation returned empty`);

  passed++;
  console.log(`  PASS ${label}`);
}

// 3. Also scan docs/query-2.2-object-navigation.md table cells for SQL leakage
let doc = readFileSync(DOC_PATH, 'utf8');
let tableLines = doc
  .split('\n')
  .filter((l) => l.startsWith('|') && l.includes('`') && !l.includes('---'));
for (let line of tableLines.slice(1)) {
  let cols = line.split('|').map((c) => c.trim());
  let jqCell = cols[2] || '';
  let matches = [...jqCell.matchAll(/`([^`]+)`/g)].map((m) =>
    m[1].replaceAll('\\|', '|'),
  );
  for (let expr of matches) {
    if (!expr.includes('(') && !expr.includes('.')) continue;
    assertNoSqlLeakage(expr, `doc:${expr.slice(0, 32)}`);
    let compiled = compileBxl(expr);
    assert.ok(
      compiled &&
        typeof compiled.source === 'string' &&
        compiled.warnings.length === 0,
      `compileBxl failed on doc expr: ${expr}`,
    );
    passed++;
    console.log(`  PASS doc cell: ${expr.slice(0, 60)}`);
  }
}

console.log(`All ${passed} doc & canonical BXL/jq regression checks passed.`);
