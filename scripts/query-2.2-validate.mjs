/* global console, process, performance, URL */
// Query 2.2 Fast Zero-DB Query Validator & Executable Language Reference
//
// Runs in < 200ms with ZERO database or browser dependencies.
//
// Usage:
//   # Validate the entire executable Language Reference + enforce 100% surface coverage:
//   node --experimental-strip-types scripts/query-2.2-validate.mjs
//
//   # Validate a single JSON query string:
//   node --experimental-strip-types scripts/query-2.2-validate.mjs --query '{"filter":{"expression":"is($Artwork)"}}'
//
//   # Validate a .json query file or any .md doc containing ```json query blocks:
//   node --experimental-strip-types scripts/query-2.2-validate.mjs path/to/file.json

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { FILTER_OPERATORS } from '../packages/runtime-common/query.ts';
import {
  parseSearchEntryQueryFromPayload,
  SEARCH_ENTRY_QUERY_MEMBERS,
} from '../packages/runtime-common/search-entry.ts';
import { desugarWireQuery } from '../packages/runtime-common/query-engine/wire-desugar.ts';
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
import { compileScoreExpressionSql } from '../packages/runtime-common/query-engine/plan-operators.ts';

const require = createRequire(import.meta.url);
const {
  parse: parsePgSql,
} = require('../packages/postgres/node_modules/sql-parser-cst/lib/main.js');

function renderPg(expr, startIdx = 2) {
  let parts = [];
  let params = [];
  let idx = startIdx;
  for (let p of expr) {
    if (typeof p === 'string') parts.push(p);
    else if (p && typeof p === 'object' && 'param' in p) {
      parts.push(`$${idx++}`);
      params.push(p.param);
    } else if (Array.isArray(p)) {
      let sub = renderPg(p, idx);
      parts.push(sub.sql);
      params.push(...sub.params);
      idx += sub.params.length;
    }
  }
  return { sql: parts.join(' '), params };
}

function assertValidPgWhere(fragmentExpr, label) {
  let { sql } = renderPg(fragmentExpr, 2);
  let fullSql = `SELECT i.url FROM boxel_index AS i WHERE i.realm_url = $1 AND (${sql})`;
  let cst = parsePgSql(fullSql, { dialect: 'postgresql', paramTypes: ['$nr'] });
  assert.strictEqual(
    cst.statements.length,
    1,
    `[${label}] must emit a single SELECT statement`,
  );
}

function compileAndCheckFilter(filter, label, coveredOps) {
  if (!filter || typeof filter !== 'object') return;
  for (let key of Object.keys(filter)) {
    if (FILTER_OPERATORS.includes(key)) coveredOps?.add(key);
  }
  if ('every' in filter && Array.isArray(filter.every)) {
    for (let c of filter.every) compileAndCheckFilter(c, label, coveredOps);
  } else if ('any' in filter && Array.isArray(filter.any)) {
    for (let c of filter.any) compileAndCheckFilter(c, label, coveredOps);
  } else if ('not' in filter) {
    compileAndCheckFilter(filter.not, label, coveredOps);
  } else if ('expression' in filter || '$bxl' in filter) {
    let src = '$bxl' in filter ? { $bxl: filter.$bxl } : filter.expression;
    for (let storage of ['value_store', 'search_doc']) {
      let expr = compileBxlObjectFilter(src, {
        types: filter.types,
        includePrerelease: filter.includePrerelease,
        attributeStorage: storage,
      });
      assertValidPgWhere(expr, `${label} [${storage}]`);
    }
  } else if ('hasField' in filter) {
    assertValidPgWhere(compileHasFieldCondition(filter), label);
  } else if ('links' in filter) {
    assertValidPgWhere(compileLinksCondition(filter), label);
  } else if ('text' in filter) {
    assertValidPgWhere(compileTextCondition(filter), label);
  } else if ('pattern' in filter) {
    assertValidPgWhere(compilePatternCondition(filter), label);
  } else if ('within' in filter) {
    assertValidPgWhere(compileWithinCondition(filter), label);
  } else if ('near' in filter) {
    assertValidPgWhere(compileNearCondition(filter), label);
  } else if ('logLines' in filter) {
    assertValidPgWhere(compileLogLinesCondition(filter), label);
  }
}

export function validateQueryPayload(payload, label, trackers) {
  if (trackers) {
    for (let k of Object.keys(payload)) {
      if (SEARCH_ENTRY_QUERY_MEMBERS.includes(k)) trackers.wireMembers.add(k);
    }
  }
  let d1 = desugarWireQuery(payload);
  let d2 = desugarWireQuery(d1);
  assert.deepEqual(d2, d1, `${label}: desugarWireQuery must be idempotent`);
  let parsed = parseSearchEntryQueryFromPayload(payload);
  if (parsed.itemQuery.filter) {
    compileAndCheckFilter(parsed.itemQuery.filter, label, trackers?.filterOps);
  }
  if (Array.isArray(parsed.itemQuery.sort)) {
    for (let s of parsed.itemQuery.sort) {
      if ('expression' in s) {
        let vals = [];
        let sqlExpr = compileScoreExpressionSql(s.expression, 'm', vals);
        parsePgSql(`SELECT m.url FROM boxel_index AS m ORDER BY (${sqlExpr})`, {
          dialect: 'postgresql',
          paramTypes: ['$nr'],
        });
      }
    }
  }
  return parsed;
}

function extractMarkdownQueryBlocks(mdPath) {
  let text = fs.readFileSync(mdPath, 'utf8');
  let re = /```json\s+(query(?:-error)?)\s*\n([\s\S]*?)```/g;
  let blocks = [];
  let m;
  let idx = 0;
  while ((m = re.exec(text)) !== null) {
    idx++;
    let before = text.slice(0, m.index);
    let headings = before.match(/^#{1,4}\s+.+$/gm) ?? [];
    let heading =
      headings[headings.length - 1]?.replace(/^#+\s+/, '') ?? `block #${idx}`;
    blocks.push({
      label: `#${idx} ${heading}`,
      expectError: m[1] === 'query-error',
      raw: m[2].trim(),
    });
  }
  return blocks;
}

// CLI entry point
const args = process.argv.slice(2);
const t0 = performance.now();

if (args[0] === '--query' && args[1]) {
  let payload = JSON.parse(args[1]);
  validateQueryPayload(payload, 'CLI --query');
  console.log(`VALID (${(performance.now() - t0).toFixed(1)}ms)`);
  process.exit(0);
}

const targetPath =
  args[0] ??
  path.resolve(
    path.dirname(new URL(import.meta.url).pathname),
    '../docs/query-2.2-language-reference.md',
  );

if (targetPath.endsWith('.json')) {
  let payload = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
  validateQueryPayload(payload, path.basename(targetPath));
  console.log(`VALID ${targetPath} (${(performance.now() - t0).toFixed(1)}ms)`);
  process.exit(0);
}

const blocks = extractMarkdownQueryBlocks(targetPath);
const trackers = { wireMembers: new Set(), filterOps: new Set() };
let passed = 0;
let failed = 0;

for (let b of blocks) {
  let payload = JSON.parse(b.raw);
  if (b.expectError) {
    try {
      validateQueryPayload(payload, b.label);
      failed++;
      console.error(
        `  FAIL ${b.label}: expected refusal error, but query was accepted`,
      );
    } catch {
      passed++;
    }
  } else {
    try {
      validateQueryPayload(payload, b.label, trackers);
      passed++;
    } catch (err) {
      failed++;
      console.error(`  FAIL ${b.label}:\n    ${err?.message ?? err}`);
    }
  }
}

// Enforce 100% live surface coverage on the canonical Language Reference doc
if (!args[0]) {
  let missingWire = SEARCH_ENTRY_QUERY_MEMBERS.filter(
    (m) => !trackers.wireMembers.has(m),
  );
  let missingOps = FILTER_OPERATORS.filter((o) => !trackers.filterOps.has(o));
  if (missingWire.length > 0) {
    failed++;
    console.error(
      `  FAIL Coverage: missing wire members in language reference: ${missingWire.join(', ')}`,
    );
  }
  if (missingOps.length > 0) {
    failed++;
    console.error(
      `  FAIL Coverage: missing filter operators in language reference: ${missingOps.join(', ')}`,
    );
  }
}

const elapsed = (performance.now() - t0).toFixed(1);
console.log(
  `Query 2.2 Language Reference Validator: ${passed} passed, ${failed} failed in ${elapsed}ms ` +
    `(wire: ${trackers.wireMembers.size}/${SEARCH_ENTRY_QUERY_MEMBERS.length}, ` +
    `ops: ${trackers.filterOps.size}/${FILTER_OPERATORS.length})`,
);
if (failed > 0) process.exit(1);
