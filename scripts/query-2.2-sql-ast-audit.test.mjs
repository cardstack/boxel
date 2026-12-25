/* global console, process */
// Pillar 2: Independent PostgreSQL SQL AST & Tenant-Isolation Static Audit Gate
//
// Parses every SQL statement emitted by Query 2.2's compilers independently
// using `sql-parser-cst` (PostgreSQL dialect) and enforces 4 structural
// invariants on the parsed Concrete Syntax Tree (CST):
//
//   1. Dialect Validity: every emitted query parses cleanly as PostgreSQL.
//   2. Parameterization & Injection Immunity: hostile sentinel payloads
//      (`'; DROP TABLE card_meta; --`, `1 OR 1=1`, etc.) MUST appear ONLY in
//      bound `$N` parameters — NEVER as raw SQL literals, identifiers, or
//      extra statements (`cst.statements.length === 1`).
//   3. Mandatory Tenant/Realm Isolation: every table alias referencing any
//      tenant-scoped table (`card_meta`, `card_field_types`, `card_links`,
//      `boxel_index`, `boxel_index_values`, `card_passages`, `card_embeddings`)
//      in any FROM/JOIN/CTE/subquery MUST be bound by a `realm_url` predicate.
//   4. Determinism: compiling the same input twice produces byte-identical SQL
//      and identical parameter arrays.
//
// Run: node --experimental-strip-types scripts/query-2.2-sql-ast-audit.test.mjs

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { compileBxlObjectFilter } from '../packages/runtime-common/query-engine/bxl-object-filter.ts';
import {
  compileHasFieldCondition,
  compileLinksCondition,
} from '../packages/runtime-common/query-engine/object-navigation-sql.ts';
import {
  compileTextCondition,
  compilePatternCondition,
  compileWithinCondition,
  compileNearCondition,
  compileLogLinesCondition,
} from '../packages/runtime-common/query-engine/retrieval-operators.ts';
import {
  compileScoreExpressionSql,
  executeAlgebraicPlanPostgres,
} from '../packages/runtime-common/query-engine/plan-operators.ts';
import { tryRewriteSqlToCardMeta } from '../packages/runtime-common/query-engine/narrow-meta-rewrite.ts';

const require = createRequire(import.meta.url);
const {
  parse,
} = require('../packages/postgres/node_modules/sql-parser-cst/lib/main.js');

const REALM = 'https://example.test/museum/';
const TYPES = {
  Artwork: { module: `${REALM}artwork`, name: 'Artwork' },
  Painting: { module: `${REALM}artwork`, name: 'Painting' },
  Jewelry: { module: `${REALM}artwork`, name: 'Jewelry' },
  Dimensions3D: { module: `${REALM}fields`, name: 'Dimensions3D' },
  Artist: { module: `${REALM}artist`, name: 'Artist' },
};

const TENANT_TABLES = new Set([
  'card_meta',
  'card_field_types',
  'card_links',
  'boxel_index',
  'boxel_index_values',
  'card_passages',
  'card_embeddings',
]);

const HOSTILE_SQLI = "x'; DROP TABLE card_meta; --";
const HOSTILE_OR = '1 OR 1=1';

// Flatten a CardExpression (strings + { param } objects) into PG `$1..$N` SQL + params[]
function renderPgExpression(expr, startIndex = 1) {
  let sqlParts = [];
  let params = [];
  let idx = startIndex;
  for (let piece of expr) {
    if (typeof piece === 'string') {
      sqlParts.push(piece);
    } else if (piece && typeof piece === 'object' && 'param' in piece) {
      sqlParts.push(`$${idx++}`);
      params.push(piece.param);
    } else if (Array.isArray(piece)) {
      let sub = renderPgExpression(piece, idx);
      sqlParts.push(sub.sql);
      params.push(...sub.params);
      idx += sub.params.length;
    }
  }
  return { sql: sqlParts.join(' '), params };
}

// Generic CST walker
function walkCst(node, fn) {
  if (!node || typeof node !== 'object') return;
  fn(node);
  for (let key of Object.keys(node)) {
    let val = node[key];
    if (Array.isArray(val)) {
      for (let item of val) walkCst(item, fn);
    } else if (val && typeof val === 'object') {
      walkCst(val, fn);
    }
  }
}

// Extract all table references + aliases from a CST and verify each tenant table
// has a `realm_url` predicate on its alias somewhere in the query.
function collectTenantAliases(cst) {
  let aliases = [];
  walkCst(cst, (node) => {
    if (node.type === 'alias' && node.expr?.type === 'identifier') {
      let tableName = node.expr.name?.toLowerCase();
      let aliasName = node.alias?.name;
      if (TENANT_TABLES.has(tableName) && aliasName) {
        aliases.push({ table: tableName, alias: aliasName });
      }
    }
  });
  return aliases;
}

function assertSqlInvariants(name, sql, params, forbiddenSubstrings = []) {
  // 1. Independent PostgreSQL CST parse
  let cst;
  try {
    cst = parse(sql, { dialect: 'postgresql', paramTypes: ['$nr'] });
  } catch (err) {
    throw new Error(
      `PostgreSQL CST parse failed for "${name}":\n${err.message}\nSQL:\n${sql}`,
    );
  }

  // 2. Must be exactly ONE SQL statement (no stacked statements)
  assert.strictEqual(
    cst.statements.length,
    1,
    `[${name}] expected 1 statement, got ${cst.statements.length}`,
  );
  assert.ok(
    cst.statements[0].type === 'select_stmt' ||
      cst.statements[0].type === 'compound_select_stmt',
    `[${name}] top-level statement must be SELECT, got ${cst.statements[0].type}`,
  );

  // 3. No hostile SQLi strings leaked into raw SQL text or CST string literals
  for (let bad of forbiddenSubstrings) {
    assert.ok(
      !sql.includes(bad),
      `[${name}] hostile payload "${bad}" leaked into raw SQL:\n${sql}`,
    );
  }
  walkCst(cst, (node) => {
    if (node.type === 'keyword') {
      let kw = String(node.name ?? '').toUpperCase();
      assert.ok(
        ![
          'DROP',
          'DELETE',
          'UPDATE',
          'INSERT',
          'TRUNCATE',
          'ALTER',
          'GRANT',
        ].includes(kw),
        `[${name}] forbidden DDL/DML keyword "${kw}" found in CST`,
      );
    }
  });

  // 4. Tenant/realm isolation: every tenant-scoped table alias MUST be scoped
  //    to a realm (`<alias>.realm_url`, or for dictionary-encoded
  //    `boxel_index_values`: `<alias>.realm_id =` joined to `boxel_index_value_realms`
  //    carrying `.realm_url`).
  let tenantAliases = collectTenantAliases(cst);
  for (let { table, alias } of tenantAliases) {
    let hasRealmPredicate =
      table === 'boxel_index_values'
        ? sql.includes(`${alias}.realm_id =`) &&
          sql.includes('boxel_index_value_realms') &&
          sql.includes('.realm_url')
        : sql.includes(`${alias}.realm_url`);
    assert.ok(
      hasRealmPredicate,
      `[${name}] TENANT ISOLATION VIOLATION: table "${table}" aliased as "${alias}" has no realm isolation predicate!\nSQL:\n${sql}`,
    );
  }

  // 5. All `$N` parameter indices in SQL must be within 1..params.length
  let maxParam = 0;
  walkCst(cst, (node) => {
    if (node.type === 'parameter' && typeof node.text === 'string') {
      let n = Number(node.text.slice(1));
      if (n > maxParam) maxParam = n;
    }
  });
  assert.ok(
    maxParam <= params.length,
    `[${name}] SQL references $${maxParam} but only ${params.length} params bound`,
  );
}

let passed = 0;
let failed = 0;

function audit(name, fn) {
  try {
    fn();
    passed++;
  } catch (err) {
    failed++;
    console.error(`  FAIL ${name}:\n    ${err?.message ?? err}`);
  }
}

console.log(
  'Pillar 2: Independent PostgreSQL SQL AST & Tenant-Isolation Audit\n',
);

// ---------------------------------------------------------------------------
// 1. BXL Object Filter (both value_store AND search_doc modes) + Determinism
// ---------------------------------------------------------------------------
const bxlCases = [
  ['polymorphic is + not', 'is($Artwork) and (is($Jewelry) | not)'],
  ['exact + extends', 'exact($Painting) or extends($Artwork)'],
  ['fields($Dimensions3D) exists', 'fields($Dimensions3D)'],
  [
    'fields($Dimensions3D)[] | select(...)',
    'fields($Dimensions3D)[] | select(.depthCm >= 30)',
  ],
  ['multi-field stream', '(.title, .medium)[] | select(. == "Bronze")'],
  [
    'link hop with target predicate',
    'is($Artwork) and .artist.country == "Japan"',
  ],
  ['3-valued inequality', 'is($Artwork) and .year != 1800'],
  [
    'SQLi in string equality',
    `is($Artwork) and .title == "${HOSTILE_SQLI.replace(/"/g, '\\"')}"`,
  ],
  [
    'SQLi in contains/test',
    `(.title | contains("${HOSTILE_SQLI.replace(/"/g, '\\"')}")) or (.medium | contains("${HOSTILE_OR}"))`,
  ],
  [
    'nested boolean precedence',
    '(is($Painting) and .year >= 1600 and .year <= 1900) or (is($Artwork) and (.featured == true))',
  ],
];

for (let storage of ['value_store', 'search_doc']) {
  for (let [label, expr] of bxlCases) {
    audit(`BXL [${storage}]: ${label}`, () => {
      let e1 = compileBxlObjectFilter(expr, {
        types: TYPES,
        attributeStorage: storage,
      });
      let e2 = compileBxlObjectFilter(expr, {
        types: TYPES,
        attributeStorage: storage,
      });
      let r1 = renderPgExpression(e1, 2);
      let r2 = renderPgExpression(e2, 2);
      assert.strictEqual(r1.sql, r2.sql, 'SQL must be deterministic');
      assert.deepEqual(r1.params, r2.params, 'params must be deterministic');

      let fullSql = `SELECT i.url FROM boxel_index AS i WHERE i.realm_url = $1 AND (${r1.sql})`;
      assertSqlInvariants(
        `BXL [${storage}]: ${label}`,
        fullSql,
        [REALM, ...r1.params],
        [HOSTILE_SQLI, 'DROP TABLE', '1 OR 1=1'],
      );
    });
  }
}

// ---------------------------------------------------------------------------
// 2. Object Navigation (`hasField` + `links` 1-hop & recursive multi-hop)
// ---------------------------------------------------------------------------
audit('hasField: simple + path', () => {
  let e = compileHasFieldCondition(
    { hasField: { type: TYPES.Dimensions3D, path: 'size' } },
    undefined,
  );
  let r = renderPgExpression(e, 2);
  let fullSql = `SELECT i.url FROM boxel_index AS i WHERE i.realm_url = $1 AND (${r.sql})`;
  assertSqlInvariants('hasField', fullSql, [REALM, ...r.params]);
});

audit('links: 1-hop with target + targetType', () => {
  let e = compileLinksCondition(
    {
      links: {
        via: 'artist',
        target: `${REALM}Artist/${HOSTILE_SQLI}`,
        targetType: TYPES.Artist,
      },
    },
    undefined,
  );
  let r = renderPgExpression(e, 2);
  let fullSql = `SELECT i.url FROM boxel_index AS i WHERE i.realm_url = $1 AND (${r.sql})`;
  assertSqlInvariants(
    'links 1-hop',
    fullSql,
    [REALM, ...r.params],
    [HOSTILE_SQLI, 'DROP TABLE'],
  );
});

audit('links: bounded recursive 1..3 hops with targetType', () => {
  let e = compileLinksCondition(
    {
      links: {
        via: 'mentor',
        hops: { min: 1, max: 3 },
        targetType: TYPES.Artist,
      },
    },
    undefined,
  );
  let r = renderPgExpression(e, 2);
  let fullSql = `SELECT i.url FROM boxel_index AS i WHERE i.realm_url = $1 AND (${r.sql})`;
  assertSqlInvariants('links recursive', fullSql, [REALM, ...r.params]);
});

// ---------------------------------------------------------------------------
// 3. Retrieval Operators (`text`, `pattern`, `within`, `near`, `logLines`)
// ---------------------------------------------------------------------------
audit('text: prefix + typos + SQLi query', () => {
  let e = compileTextCondition({
    text: { query: HOSTILE_SQLI, prefix: true, typos: true, scope: 'title' },
  });
  let r = renderPgExpression(e, 2);
  let fullSql = `SELECT i.url FROM boxel_index AS i WHERE i.realm_url = $1 AND (${r.sql})`;
  assertSqlInvariants(
    'text',
    fullSql,
    [REALM, ...r.params],
    [HOSTILE_SQLI, 'DROP TABLE'],
  );
});

audit('pattern: field=title routes to value_store', () => {
  let e = compilePatternCondition({
    pattern: { field: 'title', regex: '^Silver' },
  });
  let r = renderPgExpression(e, 2);
  let fullSql = `SELECT i.url FROM boxel_index AS i WHERE i.realm_url = $1 AND (${r.sql})`;
  assert.ok(
    r.sql.includes('boxel_index_values'),
    'field="title" must query boxel_index_values, not card_meta.title',
  );
  assertSqlInvariants('pattern title', fullSql, [REALM, ...r.params]);
});

audit('within: passages with SQLi text', () => {
  let e = compileWithinCondition({
    within: { query: HOSTILE_SQLI, field: 'body' },
  });
  let r = renderPgExpression(e, 2);
  let fullSql = `SELECT i.url FROM boxel_index AS i WHERE i.realm_url = $1 AND (${r.sql})`;
  assertSqlInvariants(
    'within',
    fullSql,
    [REALM, ...r.params],
    [HOSTILE_SQLI, 'DROP TABLE'],
  );
});

audit('near: vector cosine distance', () => {
  let e = compileNearCondition({
    near: { vector: [0.1, 0.2, 0.3, 0.4], maxDistance: 0.25 },
  });
  let r = renderPgExpression(e, 2);
  let fullSql = `SELECT i.url FROM boxel_index AS i WHERE i.realm_url = $1 AND (${r.sql})`;
  assertSqlInvariants('near', fullSql, [REALM, ...r.params]);
});

audit('logLines: pattern + level', () => {
  let e = compileLogLinesCondition({
    logLines: { pattern: 'ERROR.*timeout', level: 'error' },
  });
  let r = renderPgExpression(e, 2);
  let fullSql = `SELECT i.url FROM boxel_index AS i WHERE i.realm_url = $1 AND (${r.sql})`;
  assertSqlInvariants('logLines', fullSql, [REALM, ...r.params]);
});

// ---------------------------------------------------------------------------
// 4. Plan Operators (`collapse`, `blend`, BXL `expression` sort)
// ---------------------------------------------------------------------------
async function capturePlanSql(query) {
  let captured = [];
  let mockDb = {
    kind: 'pg',
    async execute(sql, opts) {
      captured.push({ sql, params: opts?.bind ?? [] });
      if (sql.includes('COUNT(*)')) return [{ total: 0 }];
      return [];
    },
  };
  await executeAlgebraicPlanPostgres(
    mockDb,
    'i.url, i.type, i.realm_url, i.search_doc',
    'FROM boxel_index AS i WHERE i.realm_url = $1 AND i.is_deleted IS NOT TRUE',
    [REALM],
    query,
  );
  return captured;
}

await (async () => {
  try {
    let stmts = await capturePlanSql({
      collapse: { by: '_cardType', perGroup: 2 },
      sort: [
        {
          blend: [
            { by: 'item.rating', direction: 'desc', weight: 0.7 },
            { by: 'item.year', direction: 'asc', weight: 0.3 },
          ],
          combine: 'rrf',
          k: 60,
          direction: 'desc',
        },
      ],
      page: { size: 10, number: 0, total: 'exact' },
    });
    assert.ok(stmts.length >= 1, 'plan must emit at least one SQL statement');
    for (let [idx, s] of stmts.entries()) {
      assertSqlInvariants(`plan collapse+blend #${idx}`, s.sql, s.params);
    }
    passed++;
  } catch (err) {
    failed++;
    console.error(`  FAIL plan collapse+blend:\n    ${err?.message ?? err}`);
  }
})();

audit('plan: BXL numeric expression sort', () => {
  let params = [REALM];
  let expr = compileScoreExpressionSql(
    '.rating * 10 - .year / 100',
    'm',
    params,
  );
  let fullSql = `SELECT m.url FROM boxel_index AS m WHERE m.realm_url = $1 ORDER BY (${expr}) DESC LIMIT 5`;
  assertSqlInvariants('BXL score sort', fullSql, params);
});

// ---------------------------------------------------------------------------
// 5. Narrow-Meta Rewriter (`card_meta` fast path)
// ---------------------------------------------------------------------------
audit('narrow-meta-rewrite: produces valid PostgreSQL CST', () => {
  let baseSql = `SELECT i.url, i.type, i.realm_url FROM boxel_index AS i WHERE i.realm_url = $1 AND i.is_deleted IS NOT TRUE AND i.types @> ARRAY[$2]::text[] ORDER BY i.title ASC LIMIT 20 OFFSET 0`;
  let rewritten = tryRewriteSqlToCardMeta(baseSql);
  assert.ok(rewritten, 'eligible narrow query must rewrite to card_meta');
  assertSqlInvariants('narrow-meta-rewrite', rewritten, [
    REALM,
    `${REALM}artwork/Artwork`,
  ]);
});

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
