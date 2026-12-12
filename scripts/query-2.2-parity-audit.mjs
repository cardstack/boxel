#!/usr/bin/env node
/* global process, console, URL, Buffer, performance */
/**
 * Query 2.2 Live Differential Parity & Semantic-Neighbor Audit
 *
 * Runs against a live realm-server + Postgres instance and asserts:
 *   1. Exact `meta.page.total` parity between `_search` fast paths (BIV,
 *      card_meta, gin_path_ops) and `boxel_index` SQL ground truth.
 *   2. Distinct semantic neighbors for two concept slugs.
 *
 * Set PRODUCT_REALM_URL and PRODUCT_AUTHORIZATION for product checks.
 * Set MEDIA_REALM_URL, MEDIA_AUTHORIZATION, CONCEPT_MODULE and two comma-separated
 * CONCEPT_SLUGS for semantic checks. Supply the full Authorization header values.
 * Run beside the local realm server with its Postgres connection settings.
 */

import http from 'node:http';
import { createRequire } from 'node:module';

const pgPkg = createRequire(
  new URL('../packages/postgres/package.json', import.meta.url),
);

const { Client } = pgPkg('pg');

const port = Number(process.env.PORT || 3000);
const productRealm = process.env.PRODUCT_REALM_URL;
const mediaRealm = process.env.MEDIA_REALM_URL;
const productToken = process.env.PRODUCT_AUTHORIZATION;
const mediaToken = process.env.MEDIA_AUTHORIZATION;
const slugs = process.env.CONCEPT_SLUGS?.split(',').map((s) => s.trim()) ?? [];
if (
  (!productRealm && !mediaRealm) ||
  (productRealm && !productToken) ||
  (mediaRealm &&
    (!mediaToken ||
      !process.env.CONCEPT_MODULE ||
      slugs.length !== 2 ||
      !slugs.every(Boolean)))
) {
  throw new Error('Provide a realm URL and the corresponding audit settings');
}

function httpQuery(realm, bodyObj, token) {
  const {
    host: hostHeader,
    pathname: urlPath,
    protocol,
  } = new URL('_search', realm);
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(bodyObj);
    const t0 = performance.now();
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: urlPath,
        method: 'QUERY',
        headers: {
          Host: hostHeader,
          'X-Forwarded-Proto': protocol.slice(0, -1),
          'X-Forwarded-Host': hostHeader,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          Accept: 'application/vnd.card+json',
          Authorization: token,
        },
      },
      (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            dt: performance.now() - t0,
            plan: res.headers['x-boxel-query-plan'] || 'none',
            body: b,
          }),
        );
      },
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function run() {
  const client = new Client();
  await client.connect();

  let failed = 0;

  if (productRealm) {
    const prodType = { module: productRealm + 'product', name: 'Product' };
    const prodTypeJson = JSON.stringify([productRealm + 'product/Product']);

    const parityCases = [
      {
        name: 'Broad inStock=true + totalInventory>=5 + reviewCount>=10 (narrow BIV)',
        q: {
          type: prodType,
          filter: {
            every: [
              { eq: { inStock: true } },
              { range: { totalInventory: { gte: 5 } } },
              { range: { reviewCount: { gte: 10 } } },
            ],
          },
          facets: [{ by: 'brand' }],
          page: { size: 20 },
        },
        sql: 'SELECT COUNT(*)::int AS cnt FROM boxel_index WHERE realm_url = $1 AND type = $3 AND is_deleted = FALSE AND types @> $2::jsonb AND search_doc @> $4::jsonb AND (search_doc->>$5)::numeric >= 5 AND (search_doc->>$6)::numeric >= 10',
        params: [
          productRealm,
          prodTypeJson,
          'instance',
          JSON.stringify({ inStock: true }),
          'totalInventory',
          'reviewCount',
        ],
      },
      {
        name: 'Broad totalInventory [5..200] + rating >= 4 (narrow BIV BOOL_OR)',
        q: {
          type: prodType,
          filter: {
            every: [
              { range: { totalInventory: { gte: 5, lte: 200 } } },
              { range: { rating: { gte: 4 } } },
            ],
          },
          page: { size: 20 },
        },
        sql: 'SELECT COUNT(*)::int AS cnt FROM boxel_index WHERE realm_url = $1 AND type = $3 AND is_deleted = FALSE AND types @> $2::jsonb AND (search_doc->>$4)::numeric >= 5 AND (search_doc->>$4)::numeric <= 200 AND (search_doc->>$5)::numeric >= 4',
        params: [
          productRealm,
          prodTypeJson,
          'instance',
          'totalInventory',
          'rating',
        ],
      },
      {
        name: 'Selective productType=SOFA (probe -> gin_path_ops)',
        q: {
          type: prodType,
          filter: { eq: { productType: 'SOFA' } },
          page: { size: 20 },
        },
        sql: 'SELECT COUNT(*)::int AS cnt FROM boxel_index WHERE realm_url = $1 AND type = $3 AND is_deleted = FALSE AND types @> $2::jsonb AND search_doc @> $4::jsonb',
        params: [
          productRealm,
          prodTypeJson,
          'instance',
          JSON.stringify({ productType: 'SOFA' }),
        ],
      },
      {
        name: 'Broad inStock=true + rating>=4 + blend sort (algebraic BIV)',
        q: {
          type: prodType,
          filter: {
            every: [
              { eq: { inStock: true } },
              { range: { rating: { gte: 4 } } },
            ],
          },
          sort: [
            {
              blend: [
                { by: 'rating', weight: 1 },
                { by: 'reviewCount', weight: 0.5 },
              ],
            },
          ],
          facets: [{ by: 'productType' }],
          page: { size: 20 },
        },
        sql: 'SELECT COUNT(*)::int AS cnt FROM boxel_index WHERE realm_url = $1 AND type = $3 AND is_deleted = FALSE AND types @> $2::jsonb AND search_doc @> $4::jsonb AND (search_doc->>$5)::numeric >= 4',
        params: [
          productRealm,
          prodTypeJson,
          'instance',
          JSON.stringify({ inStock: true }),
          'rating',
        ],
      },
    ];

    console.log('\n1. Differential Parity vs boxel_index\n');
    for (const c of parityCases) {
      await httpQuery(productRealm, c.q, productToken);
      const resp = await httpQuery(productRealm, c.q, productToken);
      const parsed = resp.status === 200 ? JSON.parse(resp.body) : null;
      const apiTotal = parsed?.meta?.page?.total ?? null;
      const gt = await client.query(c.sql, c.params);
      const sqlTotal = gt.rows[0].cnt;
      const ok = resp.status === 200 && apiTotal === sqlTotal;
      if (!ok) failed++;
      console.log(
        `${ok ? 'PASS' : 'FAIL'} | ${c.name}\n     http=${resp.status} ${resp.dt.toFixed(1)}ms  apiTotal=${apiTotal}  sqlTotal=${sqlTotal}  plan=${resp.plan}`,
      );
    }
  }

  if (mediaRealm) {
    console.log('\n2. Media Concepts Semantic Neighbors (LetVectorRef)\n');
    const on = {
      module: new URL(process.env.CONCEPT_MODULE, mediaRealm).href,
      name: 'Concept',
    };
    const neighborSets = [];
    for (const slug of slugs) {
      const q = {
        let: {
          $me: {
            from: { filter: { 'item.on': on, eq: { 'item.slug': slug } } },
            one: true,
          },
        },
        filter: {
          every: [
            { 'item.on': on },
            { not: { 'item.on': on, eq: { 'item.slug': slug } } },
          ],
        },
        sort: [{ 'item.on': on, by: 'item.embedding', near: '$me.embedding' }],
        page: { size: 8 },
      };
      await httpQuery(mediaRealm, q, mediaToken);
      const resp = await httpQuery(mediaRealm, q, mediaToken);
      const ids =
        resp.status === 200 ? JSON.parse(resp.body).data.map((d) => d.id) : [];
      neighborSets.push(ids);
      console.log(
        `INFO | query ${neighborSets.length}: http=${resp.status} ${resp.dt.toFixed(1)}ms  count=${ids.length}  plan=${resp.plan}`,
      );
    }
    const distinct =
      neighborSets[0].length === 8 &&
      neighborSets[1].length === 8 &&
      neighborSets[0].join(',') !== neighborSets[1].join(',');
    if (!distinct) failed++;
    console.log(
      `${distinct ? 'PASS' : 'FAIL'} | Semantic neighbor sets are distinct`,
    );
  }

  await client.end();
  if (failed > 0) {
    console.error(`\n${failed} parity check(s) failed.`);
    process.exit(1);
  }
  console.log('\nAll parity checks passed.');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
