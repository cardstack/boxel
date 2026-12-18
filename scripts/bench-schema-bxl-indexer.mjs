#!/usr/bin/env node
/* global console, process, performance */
// End-to-end benchmark of the `<schema>` + BXL Zero-Chromium Indexer on real
// OrbStack PostgreSQL (`boxel-pg`, isolated DB `boxel_schema_bxl_bench`, with
// ALL Query 2.2 migrations + LOGGED `boxel_index` + `card_meta` +
// `boxel_index_values` + `card_links` triggers active).

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import pg from '../packages/postgres/node_modules/pg/esm/index.mjs';
import { SchemaBxlIndexer } from '../packages/realm-server/lib/schema-bxl-indexer.ts';
import { lowerSchemaBlocksToTs } from '../packages/runtime-common/schema-compiler/index.ts';

const DB_NAME = 'boxel_schema_bxl_bench';
const REALM_URL = 'https://orbstack.local/bench/store/';

const PRICING_GTS = `
import NumberField from '@cardstack/base/number';

<schema>
  fn roundCurrency(amount: NumberField): NumberField =>
    ROUND(amount, 2);

  export fn netDiscount(price: NumberField, discountPct: NumberField): NumberField =>
    roundCurrency(IF(ISBLANK(price), 0, price) * (1 - IF(ISBLANK(discountPct), 0, discountPct) / 100));
</schema>
`;

const SELLER_GTS = `
import { CardDef } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';

export class Seller extends CardDef {
  static displayName = 'Seller';
  <schema>
    cardTitle: contains<StringField> searchable;
    region:    contains<StringField> searchable = "US";
  </schema>
}
`;

const PRODUCT_GTS = (
  formulaExpr = 'netDiscount(price, discountPct)',
  templateBadge = 'New',
) => `
import { CardDef, Component } from '@cardstack/base/card-api';
import BooleanField from '@cardstack/base/boolean';
import DateTimeField from '@cardstack/base/datetime';
import NumberField from '@cardstack/base/number';
import StringField from '@cardstack/base/string';
import { Seller } from './seller';
import { netDiscount } from './pricing';

export class Product extends CardDef {
  static displayName = 'Product';

  <schema>
    sku:         contains<StringField> searchable;
    title:       contains<StringField> searchable;
    category:    contains<StringField> searchable = "General";
    price:       contains<NumberField>;
    stock:       contains<NumberField> = 0;
    discountPct: contains<NumberField> = 0;
    saleEndsAt:  contains<DateTimeField>;
    seller:      linksTo<Seller> searchable;

    finalPrice:  contains<NumberField> computeVia ${formulaExpr};
    sellerName:  contains<StringField> computeVia
      IF(ISBLANK(seller.cardTitle), "Unknown Seller", seller.cardTitle);
    inStock:     contains<BooleanField> computeVia stock > 0;
    isOnSale:    contains<BooleanField> computeVia(asOf: DateTimeField) => asOf < saleEndsAt;
  </schema>

  // Client-only TS (never imported or run by indexer)
  formatPrice(): string {
    return '$' + (this.finalPrice ?? 0).toFixed(2);
  }

  static isolated = class Isolated extends Component<typeof this> {
    <template>
      <article class="product">
        <span class="badge">${templateBadge}</span>
        <h1>{{@model.sku}} — {{@model.sellerName}}</h1>
      </article>
    </template>
  };
}
`;

async function generateRealmDataset(dir, productCount) {
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(path.join(dir, 'Seller'), { recursive: true });
  await fs.mkdir(path.join(dir, 'Product'), { recursive: true });

  await fs.writeFile(path.join(dir, 'pricing.gts'), PRICING_GTS);
  await fs.writeFile(path.join(dir, 'seller.gts'), SELLER_GTS);
  await fs.writeFile(path.join(dir, 'product.gts'), PRODUCT_GTS());

  const sellerCount = Math.min(
    200,
    Math.max(20, Math.floor(productCount / 50)),
  );
  const regions = ['US', 'EU', 'JP', 'UK', 'CA'];
  const categories = [
    'Lighting',
    'Kitchen',
    'Audio',
    'Desk',
    'Outdoor',
    'Storage',
  ];

  const writePromises = [];
  for (let s = 0; s < sellerCount; s++) {
    const doc = {
      data: {
        type: 'card',
        attributes: {
          cardTitle: `Atelier Maker #${s + 1}`,
          region: regions[s % regions.length],
        },
        meta: { adoptsFrom: { module: '../seller', name: 'Seller' } },
      },
    };
    writePromises.push(
      fs.writeFile(
        path.join(dir, 'Seller', `seller-${s}.json`),
        JSON.stringify(doc),
      ),
    );
  }
  await Promise.all(writePromises);

  // Write products in chunks of 500 to avoid EMFILE
  for (let start = 0; start < productCount; start += 500) {
    const end = Math.min(productCount, start + 500);
    const batch = [];
    for (let i = start; i < end; i++) {
      const sellerIdx = i % sellerCount;
      const doc = {
        data: {
          type: 'card',
          attributes: {
            sku: `SKU-${String(i + 1).padStart(6, '0')}`,
            title: `Objectiv Item ${i + 1}`,
            category: categories[i % categories.length],
            price: 15 + (i % 485),
            stock: i % 7 === 0 ? 0 : 1 + (i % 50),
            discountPct: (i % 5) * 5,
          },
          relationships: {
            seller: { links: { self: `../Seller/seller-${sellerIdx}.json` } },
          },
          meta: { adoptsFrom: { module: '../product', name: 'Product' } },
        },
      };
      batch.push(
        fs.writeFile(
          path.join(dir, 'Product', `prod-${i}.json`),
          JSON.stringify(doc),
        ),
      );
    }
    await Promise.all(batch);
  }
  return sellerCount + productCount;
}

async function setupIsolatedBenchDb() {
  execSync(
    `docker exec boxel-pg dropdb --if-exists -U postgres -w ${DB_NAME}`,
    { stdio: 'ignore' },
  );
  execSync(`docker exec boxel-pg createdb -U postgres -w ${DB_NAME}`, {
    stdio: 'inherit',
  });
  execSync(
    `PGHOST=localhost PGPORT=5435 PGDATABASE=${DB_NAME} PGUSER=postgres PGPASSWORD=postgres ./scripts/migrate-local.sh`,
    {
      cwd: path.resolve('packages/postgres'),
      stdio: 'ignore',
    },
  );
}

async function main() {
  console.log(
    '=== Setting up isolated OrbStack Postgres DB (all Query 2.2 LOGGED migrations + triggers) ===',
  );
  await setupIsolatedBenchDb();

  // Quick sanity check of `<schema>` -> TypeScript lowering
  let loweredTs = lowerSchemaBlocksToTs('product', PRODUCT_GTS());
  assert.match(loweredTs, /declare readonly finalPrice:/);
  assert.match(loweredTs, /declare isOnSale: \(asOf:/);

  const pool = new pg.Pool({
    host: 'localhost',
    port: 5435,
    database: DB_NAME,
    user: 'postgres',
    password: 'postgres',
    max: 8,
  });

  const tmpRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), 'boxel-schema-bxl-bench-'),
  );
  const indexer = new SchemaBxlIndexer();

  try {
    const scales = [1_000, 10_000, 100_000];
    const results = [];

    for (const productCount of scales) {
      const realmDir = path.join(tmpRoot, `realm-${productCount}`);
      const tGen0 = performance.now();
      const totalExpected = await generateRealmDataset(realmDir, productCount);
      const genMs = performance.now() - tGen0;

      // Clean index tables between scale runs (`boxel_index` truncate triggers clear sidecars)
      await pool.query('TRUNCATE boxel_index');

      const stats = await indexer.indexRealmFromScratch(
        realmDir,
        REALM_URL,
        pool,
        {
          batchSize: 1000,
          readConcurrency: 128,
        },
      );

      results.push({ productCount, totalExpected, genMs, ...stats });
      console.log(
        `[${totalExpected.toLocaleString()} cards] total=${(stats.totalMs / 1000).toFixed(2)}s ` +
          `(${stats.cardsPerSec.toLocaleString()} cards/s) | ` +
          `schema=${stats.schemaCompileMs.toFixed(1)}ms disk=${(stats.diskReadMs / 1000).toFixed(2)}s ` +
          `bxl=${(stats.bxlEvalMs / 1000).toFixed(2)}s pg+triggers=${(stats.pgWriteMs / 1000).toFixed(2)}s`,
      );
    }

    // Verify exact computed values + Query 2.2 sidecar triggers on the 100k-card DB!
    const verify = await pool.query(
      `
      SELECT
        (SELECT COUNT(*)::int FROM boxel_index WHERE realm_url = $1 AND type = 'instance') AS bi_rows,
        (SELECT COUNT(*)::int FROM card_meta WHERE realm_url = $1 AND type = 'instance' AND is_deleted = FALSE) AS cm_rows,
        (SELECT COUNT(*)::int FROM boxel_index_values) AS biv_rows,
        (SELECT COUNT(*)::int FROM card_links WHERE realm_url = $1 AND field_path = 'seller') AS seller_links
    `,
      [REALM_URL],
    );
    console.log('\n=== 100k-Card OrbStack Postgres Sidecar Verification ===');
    console.table(verify.rows);
    assert.equal(verify.rows[0].bi_rows, 100_200);
    assert.equal(verify.rows[0].cm_rows, 100_200);
    assert.equal(verify.rows[0].seller_links, 100_000);

    // Spot-check exact computed fields (`finalPrice`, `sellerName`, `inStock`)
    const sample = await pool.query(
      `SELECT url, search_doc->>'price' AS price, search_doc->>'discountPct' AS disc,
              search_doc->>'finalPrice' AS final_price, search_doc->>'sellerName' AS seller_name,
              search_doc->>'inStock' AS in_stock
       FROM boxel_index
       WHERE realm_url = $1 AND url = $2`,
      [REALM_URL, `${REALM_URL}Product/prod-1`],
    );
    console.log('Spot-check Product/prod-1:', sample.rows[0]);
    assert.equal(Number(sample.rows[0].price), 16);
    assert.equal(Number(sample.rows[0].disc), 5);
    assert.equal(Number(sample.rows[0].final_price), 15.2); // netDiscount(16, 5) = 15.2
    assert.equal(sample.rows[0].seller_name, 'Atelier Maker #2');
    assert.equal(sample.rows[0].in_stock, 'true');

    // Incremental Test A: Edit ONLY <template> & client TS on 100k-card realm -> 0 cards reindexed!
    const realm100k = path.join(tmpRoot, 'realm-100000');
    await fs.writeFile(
      path.join(realm100k, 'product.gts'),
      PRODUCT_GTS('netDiscount(price, discountPct)', 'Featured Deal!'),
    );
    const tTpl0 = performance.now();
    const tplCheck = await indexer.compileRealmSchemas(realm100k, REALM_URL);
    const tplMs = performance.now() - tTpl0;
    assert.equal(
      tplCheck.changedModules.length,
      0,
      'Template/UI edit must not change schemaHash',
    );
    console.log(
      `\n[Incremental: <template>/UI-only edit on 100k cards] ${tplMs.toFixed(1)}ms -> 0 cards reindexed!`,
    );

    // Incremental Test B: Edit ONE computeVia formula (`finalPrice`) across all 100,000 Products!
    await fs.writeFile(
      path.join(realm100k, 'product.gts'),
      PRODUCT_GTS(
        'ROUND(netDiscount(price, discountPct) * 0.9, 2)',
        'Featured Deal!',
      ),
    );
    const { schemas: updatedSchemas } = await indexer.compileRealmSchemas(
      realm100k,
      REALM_URL,
    );
    const updatedProductSchema = updatedSchemas.get('product#Product');
    const incRes = await indexer.recomputeFieldForType(
      pool,
      REALM_URL,
      `${REALM_URL}product/Product`,
      updatedProductSchema,
      'finalPrice',
    );
    console.log(
      `[Incremental: single computeVia edit across ${incRes.updatedCards.toLocaleString()} cards] ` +
        `total=${(incRes.totalMs / 1000).toFixed(2)}s (bxl=${(incRes.evalMs / 1000).toFixed(2)}s, pg=${(incRes.pgMs / 1000).toFixed(2)}s)`,
    );

    const sampleAfter = await pool.query(
      `SELECT search_doc->>'finalPrice' AS final_price FROM boxel_index WHERE realm_url = $1 AND url = $2`,
      [REALM_URL, `${REALM_URL}Product/prod-1`],
    );
    assert.equal(Number(sampleAfter.rows[0].final_price), 13.68); // ROUND(15.2 * 0.9, 2) = 13.68
    console.log(
      'Spot-check Product/prod-1 after formula edit: finalPrice =',
      sampleAfter.rows[0].final_price,
    );
  } finally {
    await pool.end();
    await fs.rm(tmpRoot, { recursive: true, force: true });
    execSync(
      `docker exec boxel-pg dropdb --if-exists -U postgres -w ${DB_NAME}`,
      { stdio: 'ignore' },
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
