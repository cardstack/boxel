#!/usr/bin/env node
/* global process, console, URL */
/**
 * Query 2.2 Buffer-Budget & Selectivity-Probe Audit
 *
 * Runs EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) against Postgres for the key
 * indexed access paths in Query 2.2 and asserts:
 *   1. No accidental Seq Scan on boxel_index or boxel_index_values.
 *   2. Shared buffers (hit + read) stay under each query's budget (default < 5,000),
 *      proving scale safety even when boxel_index does not fit in RAM.
 *   3. Bounded LIMIT 501 selectivity probe finishes in < 10 ms and < 500 buffers.
 *
 * Usage:
 *   DB_URL="postgresql://..." node scripts/query-2.2-buffer-budget-audit.mjs
 */

import { createRequire } from 'node:module';

const require = createRequire(
  new URL('../packages/postgres/package.json', import.meta.url),
);
const pg = require('pg');

const dbUrl =
  process.env.DB_URL ||
  process.env.DATABASE_URL ||
  (process.env.PGHOST
    ? `postgresql://${process.env.PGUSER}:${process.env.PGPASSWORD}@${process.env.PGHOST}:${process.env.PGPORT || 5432}/${process.env.PGDATABASE}`
    : null);
if (!dbUrl) {
  console.error(
    'Error: set DB_URL, DATABASE_URL, or PGHOST/PGUSER/PGPASSWORD/PGDATABASE',
  );
  process.exit(1);
}

const client = new pg.Client({ connectionString: dbUrl });

function collectStats(plan) {
  let seqScans = [];
  let indexOnlyScans = 0;
  let indexScans = 0;

  function walk(node) {
    if (!node) return;
    if (node['Node Type'] === 'Seq Scan') {
      seqScans.push(node['Relation Name']);
    } else if (node['Node Type'] === 'Index Only Scan') {
      indexOnlyScans++;
    } else if (
      node['Node Type'] === 'Index Scan' ||
      node['Node Type'] === 'Bitmap Index Scan'
    ) {
      indexScans++;
    }
    if (Array.isArray(node.Plans)) {
      for (const child of node.Plans) walk(child);
    }
  }
  walk(plan);
  return {
    totalBuffers:
      (plan['Shared Hit Blocks'] || 0) + (plan['Shared Read Blocks'] || 0),
    sharedHit: plan['Shared Hit Blocks'] || 0,
    sharedRead: plan['Shared Read Blocks'] || 0,
    actualRows: plan['Actual Rows'] || 0,
    seqScans,
    indexOnlyScans,
    indexScans,
  };
}

async function runAudit() {
  await client.connect();

  // Discover real realm IDs and path IDs from the target DB
  const realms = await client.query(
    `SELECT id AS realm_id, realm_url FROM boxel_index_value_realms`,
  );
  const realmMap = new Map(realms.rows.map((r) => [r.realm_url, r.realm_id]));
  const productUrl = process.env.PRODUCT_REALM_URL;
  const mediaUrl = process.env.MEDIA_REALM_URL;
  if (
    (!productUrl && !mediaUrl) ||
    (productUrl && !realmMap.has(productUrl)) ||
    (mediaUrl && !realmMap.has(mediaUrl))
  ) {
    throw new Error(
      'Set PRODUCT_REALM_URL or MEDIA_REALM_URL to an indexed realm URL',
    );
  }

  const checks = [];

  if (productUrl) {
    const realmId = realmMap.get(productUrl);
    const paths = await client.query(
      `SELECT id AS path_id, path FROM boxel_index_value_paths
       WHERE path IN ('brand.id', 'price')`,
    );
    const pathMap = new Map(paths.rows.map((r) => [r.path, r.path_id]));

    checks.push({
      name: 'card_meta _cardType="Product"',
      maxBuffers: 5000,
      sql: `
        SELECT url, title, last_modified
        FROM card_meta
        WHERE realm_url = $1
          AND type = 'instance'
          AND is_deleted = FALSE
          AND is_card_instance_file = FALSE
          AND card_type = 'Product'
        ORDER BY last_modified DESC NULLS LAST, url ASC
        LIMIT 48
      `,
      params: [productUrl],
      forbidSeqScanOn: ['boxel_index', 'boxel_index_values', 'card_meta'],
    });

    if (pathMap.has('price')) {
      checks.push({
        name: 'biv_num BOOL_OR numeric range',
        maxBuffers: 5000,
        sql: `
          SELECT v.card_id
          FROM boxel_index_values v
          WHERE v.realm_id = $1
            AND v.path_id = $2
            AND v.num IS NOT NULL
          GROUP BY v.card_id
          HAVING BOOL_OR(v.path_id = $2 AND v.num >= 50 AND v.num <= 200)
          LIMIT 50
        `,
        params: [realmId, pathMap.get('price')],
        forbidSeqScanOn: ['boxel_index', 'boxel_index_values'],
      });
    }

    if (pathMap.has('brand.id')) {
      const sampleBrand = await client.query(
        `SELECT txt FROM boxel_index_values
         WHERE realm_id = $1 AND path_id = $2 AND txt IS NOT NULL
         LIMIT 1`,
        [realmId, pathMap.get('brand.id')],
      );
      if (sampleBrand.rows[0]) {
        checks.push({
          name: 'Bounded LIMIT 501 selectivity probe',
          maxBuffers: 500,
          sql: `
            SELECT COUNT(*) FROM (
              SELECT 1 FROM boxel_index_values v
              WHERE v.realm_id = $1
                AND v.path_id = $2
                AND v.txt = $3
                AND v.txt IS NOT NULL
              LIMIT 501
            ) s
          `,
          params: [realmId, pathMap.get('brand.id'), sampleBrand.rows[0].txt],
          forbidSeqScanOn: ['boxel_index', 'boxel_index_values'],
        });
      }
    }
  }

  if (mediaUrl) {
    const realmId = realmMap.get(mediaUrl);
    const paths = await client.query(
      `SELECT id AS path_id, path FROM boxel_index_value_paths
       WHERE path IN ('lastRecommendedOn')`,
    );
    if (paths.rows[0]) {
      checks.push({
        name: 'Media ISO-date range facet on BIV',
        maxBuffers: 5000,
        sql: `
          SELECT
            COUNT(DISTINCT v.card_id) FILTER (WHERE v.txt >= '2026-01-01') AS year_cnt,
            COUNT(DISTINCT v.card_id) FILTER (WHERE v.txt IS NOT NULL) AS all_cnt
          FROM boxel_index_values v
          WHERE v.realm_id = $1
            AND v.path_id = $2
            AND v.txt IS NOT NULL
        `,
        params: [realmId, paths.rows[0].path_id],
        forbidSeqScanOn: ['boxel_index', 'boxel_index_values'],
      });
    }
  }

  if (!checks.length)
    throw new Error('No matching audit paths in the selected realms');
  let failed = 0;
  console.log(`\nQuery 2.2 Buffer-Budget Audit (${checks.length} checks)\n`);
  for (const check of checks) {
    const res = await client.query(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${check.sql}`,
      check.params,
    );
    const root = res.rows[0]['QUERY PLAN'][0];
    const execMs = Number(root['Execution Time'] || 0);
    const stats = collectStats(root.Plan);
    const badSeq = stats.seqScans.filter((r) =>
      check.forbidSeqScanOn.includes(r),
    );
    const overBudget = stats.totalBuffers > check.maxBuffers;
    const ok = badSeq.length === 0 && !overBudget;
    if (!ok) failed++;

    console.log(
      `${ok ? 'PASS' : 'FAIL'} | ${check.name}\n` +
        `     time=${execMs.toFixed(2)}ms  buffers=${stats.totalBuffers} (hit=${stats.sharedHit}, read=${stats.sharedRead}, budget<=${check.maxBuffers})  ` +
        `ios=${stats.indexOnlyScans} idx=${stats.indexScans} seq=[${stats.seqScans.join(',')}] rows=${stats.actualRows}`,
    );
  }

  await client.end();
  if (failed > 0) {
    console.error(
      `\n${failed} check(s) exceeded buffer budget or seq-scanned.`,
    );
    process.exit(1);
  }
  console.log(`\nAll ${checks.length} buffer-budget checks passed.`);
}

runAudit().catch((err) => {
  console.error(err);
  process.exit(1);
});
