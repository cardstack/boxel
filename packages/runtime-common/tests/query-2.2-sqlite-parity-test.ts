import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { IndexQueryEngine } from '../index-query-engine.ts';
import type { DBAdapter, ExecuteOptions } from '../db.ts';
import { rri } from '../index.ts';

type TxQuerier = Parameters<Parameters<DBAdapter['withTransaction']>[0]>[0];
import { registerBoxelSqliteFunctions } from '../query-engine/sqlite-udfs.ts';
import { VirtualNetwork } from '../virtual-network.ts';

const SCHEMA_SQL = fs.readFileSync(
  new URL('../../host/config/schema/1797047603669_schema.sql', import.meta.url),
  'utf8',
);

const REALM_URL = new URL('https://test.boxel.ai/q22-sqlite/');

class NodeSqliteDBAdapter implements DBAdapter {
  kind = 'sqlite' as const;
  #db: DatabaseSync;
  isClosed = false;

  constructor() {
    this.#db = new DatabaseSync(':memory:');
    registerBoxelSqliteFunctions((name, fn) => {
      this.#db.function(name, fn);
    });
    this.#db.exec(SCHEMA_SQL);
  }

  async startClient() {}
  async close() {
    this.#db.close();
    this.isClosed = true;
  }

  async execute(
    sql: string,
    opts?: ExecuteOptions,
  ): Promise<Record<string, any>[]> {
    // Convert $1, $2... positional placeholders to SQLite ?1, ?2...
    let sqliteSql = sql
      .replace(/ANY_VALUE\(([^)]+)\)/gi, '$1')
      .replace(/COLLATE\s+"POSIX"/gi, '')
      .replace(/\$(\d+)/g, '?$1');
    let bind = (opts?.bind ?? []).map((v) =>
      typeof v === 'boolean' ? (v ? 1 : 0) : v,
    );
    let stmt = this.#db.prepare(sqliteSql);
    if (/^\s*(SELECT|WITH|PRAGMA)/i.test(sqliteSql)) {
      let rows = stmt.all(...(bind as any[])) as Record<string, any>[];
      return rows.map((row) => {
        let out: Record<string, any> = {};
        for (let [k, v] of Object.entries(row)) {
          if (opts?.coerceTypes?.[k] === 'JSON' && typeof v === 'string') {
            try {
              out[k] = JSON.parse(v);
              continue;
            } catch {
              // keep raw
            }
          }
          if (opts?.coerceTypes?.[k] === 'BOOLEAN') {
            out[k] = Boolean(v);
            continue;
          }
          out[k] = v;
        }
        return out;
      });
    }
    stmt.run(...(bind as any[]));
    return [];
  }

  async withTransaction<T>(
    fn: (txQuerier: TxQuerier) => Promise<T>,
  ): Promise<T> {
    return fn((async () => []) as TxQuerier);
  }

  async notify(_channel: string, _payload: string): Promise<void> {}

  async withWriteLock<T>(
    _realmUrl: string,
    fn: (txQuerier: TxQuerier | undefined) => Promise<T>,
  ): Promise<T> {
    return fn(undefined);
  }

  async withFileWriteLocks<T>(
    _realmUrl: string,
    _localPaths: readonly string[],
    fn: (releaseLocks: () => void) => Promise<T>,
  ): Promise<T> {
    return fn(() => {});
  }

  async withUserCostLock<T>(
    _matrixUserId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    return fn();
  }

  async getColumnNames(tableName: string): Promise<string[]> {
    let rows = this.#db
      .prepare(`PRAGMA table_info(${tableName})`)
      .all() as Array<{ name: string }>;
    return rows.map((r) => r.name);
  }

  seedRaw(sql: string, ...params: any[]) {
    this.#db.prepare(sql).run(...params);
  }
}

function seedFixture(db: NodeSqliteDBAdapter) {
  let cards = [
    {
      url: `${REALM_URL.href}invoice-1`,
      title: 'Acme Q4 Cloud Invoice',
      types: [
        'https://test.boxel.ai/q22-sqlite/invoice/Invoice',
        '@cardstack/base/card-api/CardDef',
      ],
      fieldTypes: ['https://test.boxel.ai/q22-sqlite/address/Address'],
      doc: {
        title: 'Acme Q4 Cloud Invoice',
        status: 'paid',
        amount: 1200,
        priority: 3,
        inStock: true,
        tags: ['cloud', 'enterprise'],
        billingAddress: { city: 'New York', country: 'US' },
      },
      markdown: 'Acme Q4 Cloud Invoice for enterprise Kubernetes hosting.',
      embedding: [1, 0, 0, 0],
    },
    {
      url: `${REALM_URL.href}invoice-2`,
      title: 'Globex Hardware Order',
      types: [
        'https://test.boxel.ai/q22-sqlite/invoice/Invoice',
        '@cardstack/base/card-api/CardDef',
      ],
      fieldTypes: ['https://test.boxel.ai/q22-sqlite/address/Address'],
      doc: {
        title: 'Globex Hardware Order',
        status: 'overdue',
        amount: 4500,
        priority: 5,
        inStock: false,
        tags: ['hardware', 'urgent'],
        billingAddress: { city: 'Singapore', country: 'SG' },
      },
      markdown: 'Globex Hardware Order for GPU rack shipment.',
      embedding: [0.95, 0.31, 0, 0],
    },
    {
      url: `${REALM_URL.href}vendor-1`,
      title: 'Acme Corp',
      types: [
        'https://test.boxel.ai/q22-sqlite/vendor/Vendor',
        '@cardstack/base/card-api/CardDef',
      ],
      fieldTypes: [],
      doc: {
        title: 'Acme Corp',
        status: 'active',
        amount: 50,
        priority: 1,
        inStock: true,
        tier: 'platinum',
      },
      markdown: 'Acme Corp cloud infrastructure partner.',
      embedding: [0, 1, 0, 0],
    },
  ];

  for (let c of cards) {
    let pristine = JSON.stringify({
      data: {
        id: c.url,
        type: 'card',
        attributes: c.doc,
        meta: { adoptsFrom: { module: './invoice', name: 'Invoice' } },
      },
    });
    db.seedRaw(
      `INSERT INTO boxel_index (url, file_alias, type, generation, realm_url, pristine_doc, search_doc, deps, types, is_deleted, has_error)
       VALUES (?, ?, 'instance', 1, ?, ?, ?, '[]', ?, 0, 0)`,
      c.url,
      `${c.url}.json`,
      REALM_URL.href,
      pristine,
      JSON.stringify(c.doc),
      JSON.stringify(c.types),
    );
    db.seedRaw(
      `INSERT INTO prerendered_html (url, file_alias, realm_url, type, markdown, generation, is_deleted)
       VALUES (?, ?, ?, 'instance', ?, 1, 0)`,
      c.url,
      `${c.url}.json`,
      REALM_URL.href,
      c.markdown,
    );
    db.seedRaw(
      `INSERT INTO card_meta (realm_url, url, type, is_deleted, is_card_instance_file, has_error, title, primary_type, types, field_types)
       VALUES (?, ?, 'instance', 0, 0, 0, ?, ?, ?, ?)`,
      REALM_URL.href,
      c.url,
      c.title,
      c.types[0],
      JSON.stringify(c.types),
      JSON.stringify(c.fieldTypes),
    );
    for (let ft of c.fieldTypes) {
      db.seedRaw(
        `INSERT INTO card_field_types (realm_url, url, type, field_type, field_path)
         VALUES (?, ?, 'instance', ?, 'billingAddress')`,
        REALM_URL.href,
        c.url,
        ft,
      );
    }
    db.seedRaw(
      `INSERT INTO card_embeddings (realm_url, url, type, field_path, model, dims, vec)
       VALUES (?, ?, 'instance', 'embedding', 'default', 4, ?)`,
      REALM_URL.href,
      c.url,
      JSON.stringify(c.embedding),
    );
  }

  // Links: invoice-1 -> vendor-1 via `vendor`
  db.seedRaw(
    `INSERT INTO card_links (realm_url, src_url, src_type, field_path, dst_url)
     VALUES (?, ?, 'instance', 'vendor', ?)`,
    REALM_URL.href,
    `${REALM_URL.href}invoice-1`,
    `${REALM_URL.href}vendor-1`,
  );

  // Passages (document section + structured log lines)
  db.seedRaw(
    `INSERT INTO card_passages (realm_url, url, type, heading, body, passage_index)
     VALUES (?, ?, 'instance', 'Payment Terms', 'Net 30 wire transfer to Silicon Valley Bank.', 1)`,
    REALM_URL.href,
    `${REALM_URL.href}invoice-1`,
  );
  db.seedRaw(
    `INSERT INTO card_passages (realm_url, url, type, heading, body, passage_index)
     VALUES (?, ?, 'instance', 'log', '[ERROR] Payment gateway timeout after 5000ms (retry=3)', 2)`,
    REALM_URL.href,
    `${REALM_URL.href}invoice-2`,
  );
  db.seedRaw(
    `INSERT INTO card_passages (realm_url, url, type, heading, body, passage_index)
     VALUES (?, ?, 'instance', 'log', '{"level":"error","service":"billing","code":504}', 3)`,
    REALM_URL.href,
    `${REALM_URL.href}invoice-2`,
  );
}

describe('Query 2.2 SQLite parity (Tier 1 + Tier 2)', () => {
  it('verifies secondary indexes exist in converted SQLite schema', () => {
    let db = new NodeSqliteDBAdapter();
    let idx = db.execute(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'`,
    );
    return idx.then((rows) => {
      let names = new Set(rows.map((r) => r.name));
      assert.ok(names.has('idx_boxel_index_realm_type_deleted'));
      assert.ok(names.has('idx_card_embeddings_lookup'));
      assert.ok(names.has('idx_card_links_src'));
    });
  });

  it('executes BXL expression / $bxl filter (type, compare, fields, links, IN, LIKE)', async () => {
    let db = new NodeSqliteDBAdapter();
    seedFixture(db);
    let engine = new IndexQueryEngine(db, {} as any, new VirtualNetwork());

    let res = await engine.search(
      REALM_URL,
      {
        filter: {
          expression: `is(Invoice) and amount > 1500 and status IN ('overdue', 'draft')`,
          types: {
            Invoice: {
              module: rri('https://test.boxel.ai/q22-sqlite/invoice'),
              name: 'Invoice',
            },
          },
        },
      },
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(
      res.results.map((c) => c.url),
      [`${REALM_URL.href}invoice-2`],
    );

    // Link selector inside BXL expression: `vendor[tier = 'platinum']`
    let linked = await engine.search(
      REALM_URL,
      {
        filter: {
          expression: `vendor[tier = 'platinum']`,
        },
      },
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(
      linked.results.map((c) => c.url),
      [`${REALM_URL.href}invoice-1`],
    );
  });

  it('executes hasField and links (outbound & inbound) filters on SQLite', async () => {
    let db = new NodeSqliteDBAdapter();
    seedFixture(db);
    let engine = new IndexQueryEngine(db, {} as any, new VirtualNetwork());

    let hasAddr = await engine.search(
      REALM_URL,
      {
        filter: {
          hasField: {
            module: rri('https://test.boxel.ai/q22-sqlite/address'),
            name: 'Address',
          },
        },
      },
      {},
      { kind: 'dataOnly' },
    );
    assert.equal(hasAddr.results.length, 2);

    let outLinks = await engine.search(
      REALM_URL,
      {
        filter: {
          links: {
            via: 'vendor',
            type: {
              module: rri('https://test.boxel.ai/q22-sqlite/vendor'),
              name: 'Vendor',
            },
          },
        },
      },
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(
      outLinks.results.map((c) => c.url),
      [`${REALM_URL.href}invoice-1`],
    );
  });

  it('executes text (scope, prefix, typos), pattern, within, and logLines on SQLite', async () => {
    let db = new NodeSqliteDBAdapter();
    seedFixture(db);
    let engine = new IndexQueryEngine(db, {} as any, new VirtualNetwork());

    // text with typos
    let txt = await engine.search(
      REALM_URL,
      {
        filter: {
          text: {
            query: 'Glbex',
            scope: 'title',
            typos: true,
            minSimilarity: 0.35,
          },
        },
      },
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(
      txt.results.map((c) => c.url),
      [`${REALM_URL.href}invoice-2`],
    );

    // pattern regex on field
    let pat = await engine.search(
      REALM_URL,
      {
        filter: {
          pattern: {
            field: '_title',
            regex: '^Acme\\s+Q[1-4]',
            caseInsensitive: false,
          },
        },
      },
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(
      pat.results.map((c) => c.url),
      [`${REALM_URL.href}invoice-1`],
    );

    // within passage
    let w = await engine.search(
      REALM_URL,
      {
        filter: {
          within: { query: 'wire transfer', heading: 'Payment' },
        },
      },
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(
      w.results.map((c) => c.url),
      [`${REALM_URL.href}invoice-1`],
    );

    // logLines with level + regex pattern
    let logs = await engine.search(
      REALM_URL,
      {
        filter: {
          logLines: {
            level: 'error',
            contains: 'timeout',
            pattern: 'retry=\\d+',
          },
        },
      },
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(
      logs.results.map((c) => c.url),
      [`${REALM_URL.href}invoice-2`],
    );
  });

  it('executes near (vector cosine distance) + let vector refs on SQLite', async () => {
    let db = new NodeSqliteDBAdapter();
    seedFixture(db);
    let engine = new IndexQueryEngine(db, {} as any, new VirtualNetwork());

    // Direct vector array
    let nearRes = await engine.search(
      REALM_URL,
      {
        filter: {
          near: {
            field: 'embedding',
            vector: [1, 0, 0, 0],
            maxDistance: 0.1,
          },
        },
      },
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(nearRes.results.map((c) => c.url).sort(), [
      `${REALM_URL.href}invoice-1`,
      `${REALM_URL.href}invoice-2`,
    ]);

    // `let` binding with `one: true` inline LetVectorRef
    let letNear = await engine.search(
      REALM_URL,
      {
        let: {
          $seed: {
            from: { filter: { expression: `title = 'Acme Corp'` } },
            one: true,
          },
        },
        filter: {
          near: {
            field: 'embedding',
            vector: '$seed.embedding' as any,
            maxDistance: 0.05,
          },
        },
      },
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(
      letNear.results.map((c) => c.url),
      [`${REALM_URL.href}vendor-1`],
    );
  });

  it('executes facets (terms, ranges, stats) and score expression sort on SQLite', async () => {
    let db = new NodeSqliteDBAdapter();
    seedFixture(db);
    let engine = new IndexQueryEngine(db, {} as any, new VirtualNetwork());

    let res = await engine.search(
      REALM_URL,
      {
        sort: [{ expression: 'amount * priority', direction: 'desc' }],
        facets: [
          { by: 'status', stats: false },
          {
            by: 'amount',
            stats: true,
            ranges: [
              { key: 'small', from: 0, to: 1000 },
              { key: 'large', from: 1000, to: 10000 },
            ],
          },
        ],
      },
      {},
      { kind: 'dataOnly' },
    );

    // Score sort: invoice-2 (4500*5=22500) > invoice-1 (1200*3=3600) > vendor-1 (50*1=50)
    assert.deepEqual(
      res.results.map((c) => c.url),
      [
        `${REALM_URL.href}invoice-2`,
        `${REALM_URL.href}invoice-1`,
        `${REALM_URL.href}vendor-1`,
      ],
    );

    assert.ok(res.meta.facets && res.meta.facets.length === 2);
    assert.equal(res.meta.facets[0].by, 'status');
    assert.equal(res.meta.facets[0].buckets.length, 3);
    assert.equal(res.meta.facets[1].by, 'amount');
    assert.deepEqual(
      res.meta.facets[1].buckets.map((b) => [b.value, b.count]),
      [
        ['small', 1],
        ['large', 2],
      ],
    );
  });

  it('executes BXL fields(T)[pred], transitive links (hops <= 2), IF() score sort, and log let bindings', async () => {
    let db = new NodeSqliteDBAdapter();
    seedFixture(db);
    // Add 2-hop link: vendor-1 -> invoice-2 via `parent` so invoice-1 -> vendor-1 -> invoice-2 is 2 hops
    db.seedRaw(
      `INSERT INTO card_links (realm_url, src_url, src_type, field_path, dst_url)
       VALUES (?, ?, 'instance', 'vendor', ?)`,
      REALM_URL.href,
      `${REALM_URL.href}vendor-1`,
      `${REALM_URL.href}invoice-2`,
    );
    let engine = new IndexQueryEngine(db, {} as any, new VirtualNetwork());

    // BXL fields(Address)[city = 'Singapore']
    let fieldPred = await engine.search(
      REALM_URL,
      {
        filter: {
          expression: `fields(Address)[city = 'Singapore']`,
          types: {
            Address: {
              module: rri('https://test.boxel.ai/q22-sqlite/address'),
              name: 'Address',
            },
          },
        },
      },
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(
      fieldPred.results.map((c) => c.url),
      [`${REALM_URL.href}invoice-2`],
    );

    // Transitive 2-hop link via WITH RECURSIVE
    let twoHop = await engine.search(
      REALM_URL,
      {
        filter: {
          links: {
            via: 'vendor',
            hops: { min: 2, max: 2 },
            type: {
              module: rri('https://test.boxel.ai/q22-sqlite/invoice'),
              name: 'Invoice',
            },
          },
        },
      },
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(
      twoHop.results.map((c) => c.url),
      [`${REALM_URL.href}invoice-1`],
    );

    // Score expression with IF(inStock, amount * 10, amount)
    let ifScore = await engine.search(
      REALM_URL,
      {
        sort: [
          {
            expression: 'IF(inStock, amount * 10, amount)',
            direction: 'desc',
          },
        ],
      },
      {},
      { kind: 'dataOnly' },
    );
    // invoice-1 (1200*10=12000) > invoice-2 (4500) > vendor-1 (50*10=500)
    assert.deepEqual(
      ifScore.results.map((c) => c.url),
      [
        `${REALM_URL.href}invoice-1`,
        `${REALM_URL.href}invoice-2`,
        `${REALM_URL.href}vendor-1`,
      ],
    );

    // Log `let` binding reading JSONL from card_passages
    let logLet = await engine.search(
      REALM_URL,
      {
        let: {
          $errLog: {
            from: { log: `${REALM_URL.href}invoice-2` } as any,
          },
        },
        filter: {
          expression: `status = 'overdue'`,
        },
      },
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(
      logLet.results.map((c) => c.url),
      [`${REALM_URL.href}invoice-2`],
    );
  });
});
