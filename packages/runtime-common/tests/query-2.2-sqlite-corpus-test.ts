// Query 2.2 Small-Cardinality Synthetic Corpus — SQLite Parity Suite
//
// Mirrors `packages/realm-server/tests/query-2.2-synthetic-realm-corpus-test.ts`
// (the 11-card + 1-file human-auditable PG corpus: Creators with alice<->bob
// mentor cycle, PaintingItem/PrintItem/SculptureItem/JewelryItem hierarchy,
// Vehicles sharing Dimensions3D under `.dims`, plus passages, embeddings, and
// structured log lines) against real `node:sqlite` + `IndexQueryEngine`.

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

const REALM_URL = new URL('http://127.0.0.1:4449/synthetic/');
const REALM = REALM_URL.href;
const BASE_CARD = '@cardstack/base/card-api/CardDef';
const T = {
  Creator: `${REALM}catalog/Creator`,
  Item: `${REALM}catalog/Item`,
  VisualItem: `${REALM}catalog/VisualItem`,
  PaintingItem: `${REALM}catalog/PaintingItem`,
  PrintItem: `${REALM}catalog/PrintItem`,
  SolidItem: `${REALM}catalog/SolidItem`,
  SculptureItem: `${REALM}catalog/SculptureItem`,
  JewelryItem: `${REALM}catalog/JewelryItem`,
  Vehicle: `${REALM}catalog/Vehicle`,
  Measurement: `${REALM}fields/Measurement`,
  Dimensions3D: `${REALM}fields/Dimensions3D`,
  Origin: `${REALM}fields/Origin`,
};

const REF = {
  Creator: { module: rri(`${REALM}catalog`), name: 'Creator' },
  Item: { module: rri(`${REALM}catalog`), name: 'Item' },
  VisualItem: { module: rri(`${REALM}catalog`), name: 'VisualItem' },
  PaintingItem: { module: rri(`${REALM}catalog`), name: 'PaintingItem' },
  PrintItem: { module: rri(`${REALM}catalog`), name: 'PrintItem' },
  SolidItem: { module: rri(`${REALM}catalog`), name: 'SolidItem' },
  SculptureItem: { module: rri(`${REALM}catalog`), name: 'SculptureItem' },
  Vehicle: { module: rri(`${REALM}catalog`), name: 'Vehicle' },
  Dimensions3D: { module: rri(`${REALM}fields`), name: 'Dimensions3D' },
  Origin: { module: rri(`${REALM}fields`), name: 'Origin' },
};

class CorpusSqliteAdapter implements DBAdapter {
  kind = 'sqlite' as const;
  #db: DatabaseSync;
  isClosed = false;

  constructor() {
    this.#db = new DatabaseSync(':memory:');
    registerBoxelSqliteFunctions((name, fn) => this.#db.function(name, fn));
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
    let sqliteSql = sql
      .replace(/ANY_VALUE\(([^)]+)\)/gi, '$1')
      .replace(/COLLATE\s+"POSIX"/gi, '')
      .replace(/\$(\d+)/g, '?$1');
    let bind = (opts?.bind ?? []).map((v) =>
      typeof v === 'boolean' ? (v ? 1 : 0) : v,
    );
    let stmt = this.#db.prepare(sqliteSql);
    if (/^\s*(SELECT|WITH|PRAGMA|EXPLAIN)/i.test(sqliteSql)) {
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

  seed(sql: string, ...params: any[]) {
    this.#db.prepare(sql).run(...params);
  }
}

interface SeedCard {
  id: string;
  title: string;
  types: string[];
  fieldEntries: Array<{ type: string; path: string }>;
  doc: Record<string, unknown>;
  markdown: string;
  embedding: number[];
}

function seedSyntheticCorpus(db: CorpusSqliteAdapter) {
  let cards: SeedCard[] = [
    // 3 Creators (alice <-> bob mentor cycle, charlie -> alice)
    {
      id: `${REALM}creator-alice`,
      title: 'Alice Sato',
      types: [T.Creator, BASE_CARD],
      fieldEntries: [],
      doc: { title: 'Alice Sato', name: 'Alice Sato', country: 'JP' },
      markdown: 'Alice Sato, contemporary painter based in Kyoto.',
      embedding: [1, 0, 0, 0],
    },
    {
      id: `${REALM}creator-bob`,
      title: 'Bob Lindqvist',
      types: [T.Creator, BASE_CARD],
      fieldEntries: [],
      doc: { title: 'Bob Lindqvist', name: 'Bob Lindqvist', country: 'SE' },
      markdown: 'Bob Lindqvist, bronze sculptor in Stockholm.',
      embedding: [0, 1, 0, 0],
    },
    {
      id: `${REALM}creator-charlie`,
      title: 'Charlie Vance',
      types: [T.Creator, BASE_CARD],
      fieldEntries: [],
      doc: { title: 'Charlie Vance', name: 'Charlie Vance', country: 'US' },
      markdown: 'Charlie Vance, printmaker and industrial designer.',
      embedding: [0, 0, 1, 0],
    },
    // 2 PaintingItem (VisualItem -> Item -> CardDef)
    {
      id: `${REALM}painting-1`,
      title: 'Kyoto Rain Study',
      types: [T.PaintingItem, T.VisualItem, T.Item, BASE_CARD],
      fieldEntries: [
        { type: T.Measurement, path: 'size' },
        { type: T.Origin, path: 'origin' },
      ],
      doc: {
        title: 'Kyoto Rain Study',
        year: 2021,
        rating: 4.9,
        featured: true,
        tags: ['oil', 'landscape'],
        size: { widthCm: 120, heightCm: 90 },
        origin: { country: 'JP', city: 'Kyoto' },
      },
      markdown: 'Oil on linen depicting misty Kyoto temple gardens.',
      embedding: [0.98, 0.2, 0, 0],
    },
    {
      id: `${REALM}painting-2`,
      title: 'Nordic Dawn',
      types: [T.PaintingItem, T.VisualItem, T.Item, BASE_CARD],
      fieldEntries: [
        { type: T.Measurement, path: 'size' },
        { type: T.Origin, path: 'origin' },
      ],
      doc: {
        title: 'Nordic Dawn',
        year: 2018,
        rating: 4.2,
        featured: false,
        tags: ['acrylic', 'minimal'],
        size: { widthCm: 80, heightCm: 60 },
        origin: { country: 'SE', city: 'Stockholm' },
      },
      markdown: 'Minimalist winter horizon study.',
      embedding: [0.2, 0.98, 0, 0],
    },
    // 1 PrintItem
    {
      id: `${REALM}print-1`,
      title: 'Monolith Etching #4',
      types: [T.PrintItem, T.VisualItem, T.Item, BASE_CARD],
      fieldEntries: [
        { type: T.Measurement, path: 'size' },
        { type: T.Origin, path: 'origin' },
      ],
      doc: {
        title: 'Monolith Etching #4',
        year: 2023,
        rating: 4.5,
        featured: false,
        tags: ['etching', 'limited'],
        size: { widthCm: 45, heightCm: 60 },
        origin: { country: 'US', city: 'Portland' },
      },
      markdown: 'Copperplate etching edition of 25.',
      embedding: [0, 0.1, 0.99, 0],
    },
    // 2 SculptureItem (SolidItem -> Item -> CardDef, Dimensions3D under `.size`)
    {
      id: `${REALM}sculpture-1`,
      title: 'Obsidian Arch',
      types: [T.SculptureItem, T.SolidItem, T.Item, BASE_CARD],
      fieldEntries: [
        { type: T.Dimensions3D, path: 'size' },
        { type: T.Measurement, path: 'size' },
        { type: T.Origin, path: 'origin' },
      ],
      doc: {
        title: 'Obsidian Arch',
        year: 2022,
        rating: 4.8,
        featured: true,
        tags: ['bronze', 'monument'],
        size: { widthCm: 140, heightCm: 210, depthCm: 65 },
        origin: { country: 'SE', city: 'Gothenburg' },
      },
      markdown: 'Cast bronze arch with patinated dark obsidian finish.',
      embedding: [0.1, 0.96, 0.25, 0],
    },
    {
      id: `${REALM}sculpture-2`,
      title: 'Basalt Vessel',
      types: [T.SculptureItem, T.SolidItem, T.Item, BASE_CARD],
      fieldEntries: [
        { type: T.Dimensions3D, path: 'size' },
        { type: T.Measurement, path: 'size' },
        { type: T.Origin, path: 'origin' },
      ],
      doc: {
        title: 'Basalt Vessel',
        year: 2015,
        rating: 3.9,
        featured: false,
        tags: ['stone'],
        size: { widthCm: 30, heightCm: 40, depthCm: 22 },
        origin: { country: 'JP', city: 'Osaka' },
      },
      markdown: 'Carved volcanic basalt table vessel.',
      embedding: [0.92, 0.35, 0.15, 0],
    },
    // 1 JewelryItem (SolidItem -> Item -> CardDef)
    {
      id: `${REALM}jewelry-1`,
      title: 'Silver Torc',
      types: [T.JewelryItem, T.SolidItem, T.Item, BASE_CARD],
      fieldEntries: [
        { type: T.Dimensions3D, path: 'size' },
        { type: T.Origin, path: 'origin' },
      ],
      doc: {
        title: 'Silver Torc',
        year: 2024,
        rating: 4.7,
        featured: true,
        tags: ['silver', 'wearable'],
        size: { widthCm: 15, heightCm: 15, depthCm: 4 },
        origin: { country: 'SE', city: 'Stockholm' },
      },
      markdown: 'Hand-forged sterling silver collar.',
      embedding: [0.15, 0.9, 0.4, 0],
    },
    // 2 Vehicle cards (separate hierarchy sharing Dimensions3D under `.dims`)
    {
      id: `${REALM}vehicle-1`,
      title: 'Cargo Van Alpha',
      types: [T.Vehicle, BASE_CARD],
      fieldEntries: [{ type: T.Dimensions3D, path: 'dims' }],
      doc: {
        title: 'Cargo Van Alpha',
        year: 2020,
        rating: 4.1,
        featured: false,
        dims: { widthCm: 210, heightCm: 250, depthCm: 520 },
      },
      markdown: 'Climate-controlled art transport van.',
      embedding: [0, 0, 0.2, 0.98],
    },
    {
      id: `${REALM}vehicle-2`,
      title: 'Courier Bike Beta',
      types: [T.Vehicle, BASE_CARD],
      fieldEntries: [{ type: T.Dimensions3D, path: 'dims' }],
      doc: {
        title: 'Courier Bike Beta',
        year: 2024,
        rating: 4.6,
        featured: true,
        dims: { widthCm: 65, heightCm: 110, depthCm: 18 },
      },
      markdown: 'Electric city courier bicycle.',
      embedding: [0, 0, 0.1, 0.99],
    },
  ];

  for (let c of cards) {
    let fieldTypes = [...new Set(c.fieldEntries.map((e) => e.type))];
    let pristine = JSON.stringify({
      data: {
        id: c.id,
        type: 'card',
        attributes: c.doc,
        meta: { adoptsFrom: { module: `${REALM}catalog`, name: 'Item' } },
      },
    });
    db.seed(
      `INSERT INTO boxel_index (url, file_alias, type, generation, realm_url, pristine_doc, search_doc, deps, types, is_deleted, has_error)
       VALUES (?, ?, 'instance', 1, ?, ?, ?, '[]', ?, 0, 0)`,
      c.id,
      `${c.id}.json`,
      REALM,
      pristine,
      JSON.stringify(c.doc),
      JSON.stringify(c.types),
    );
    db.seed(
      `INSERT INTO prerendered_html (url, file_alias, realm_url, type, markdown, generation, is_deleted)
       VALUES (?, ?, ?, 'instance', ?, 1, 0)`,
      c.id,
      `${c.id}.json`,
      REALM,
      c.markdown,
    );
    db.seed(
      `INSERT INTO card_meta (realm_url, url, type, is_deleted, is_card_instance_file, has_error, title, primary_type, types, field_types)
       VALUES (?, ?, 'instance', 0, 0, 0, ?, ?, ?, ?)`,
      REALM,
      c.id,
      c.title,
      c.types[0],
      JSON.stringify(c.types),
      JSON.stringify(fieldTypes),
    );
    for (let fe of c.fieldEntries) {
      db.seed(
        `INSERT OR IGNORE INTO card_field_types (realm_url, url, type, field_type, field_path)
         VALUES (?, ?, 'instance', ?, ?)`,
        REALM,
        c.id,
        fe.type,
        fe.path,
      );
    }
    db.seed(
      `INSERT INTO card_embeddings (realm_url, url, type, field_path, model, dims, vec)
       VALUES (?, ?, 'instance', 'embedding', 'default', 4, ?)`,
      REALM,
      c.id,
      JSON.stringify(c.embedding),
    );
  }

  // Links: alice <-> bob mentor cycle; charlie -> alice; items -> creators
  let links: Array<[string, string, string]> = [
    [`${REALM}creator-alice`, 'mentor', `${REALM}creator-bob`],
    [`${REALM}creator-bob`, 'mentor', `${REALM}creator-alice`],
    [`${REALM}creator-charlie`, 'mentor', `${REALM}creator-alice`],
    [`${REALM}painting-1`, 'creator', `${REALM}creator-alice`],
    [`${REALM}painting-2`, 'creator', `${REALM}creator-bob`],
    [`${REALM}print-1`, 'creator', `${REALM}creator-charlie`],
    [`${REALM}sculpture-1`, 'creator', `${REALM}creator-bob`],
    [`${REALM}sculpture-2`, 'creator', `${REALM}creator-alice`],
    [`${REALM}jewelry-1`, 'creator', `${REALM}creator-bob`],
  ];
  for (let [src, path, dst] of links) {
    db.seed(
      `INSERT INTO card_links (realm_url, src_url, src_type, field_path, dst_url)
       VALUES (?, ?, 'instance', ?, ?)`,
      REALM,
      src,
      path,
      dst,
    );
  }

  // Passages + structured log lines
  db.seed(
    `INSERT INTO card_passages (realm_url, url, type, heading, body, passage_index)
     VALUES (?, ?, 'instance', 'Conservation', 'Store below 55% relative humidity away from UV.', 1)`,
    REALM,
    `${REALM}painting-1`,
  );
  db.seed(
    `INSERT INTO card_passages (realm_url, url, type, heading, body, passage_index)
     VALUES (?, ?, 'instance', 'log', '[WARN] Climate sensor drift +2.4C in bay-7', 1)`,
    REALM,
    `${REALM}vehicle-1`,
  );
}

describe('Query 2.2 Synthetic 11-Card Corpus — SQLite Parity', () => {
  it('polymorphic is(), exact(), extends(), and union type filters match PG semantics', async () => {
    let db = new CorpusSqliteAdapter();
    seedSyntheticCorpus(db);
    let engine = new IndexQueryEngine(db, {} as any, new VirtualNetwork());

    // is(Item) -> 6 items (2 Painting, 1 Print, 2 Sculpture, 1 Jewelry)
    let allItems = await engine.search(
      REALM_URL,
      { filter: { expression: 'is(Item)', types: { Item: REF.Item } } },
      {},
      { kind: 'dataOnly' },
    );
    assert.equal(allItems.results.length, 6);

    // exact(PaintingItem) -> 2 paintings
    let exactPaintings = await engine.search(
      REALM_URL,
      {
        filter: {
          expression: 'exact(PaintingItem)',
          types: { PaintingItem: REF.PaintingItem },
        },
      },
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(exactPaintings.results.map((r) => r.url).sort(), [
      `${REALM}painting-1`,
      `${REALM}painting-2`,
    ]);

    // is(VisualItem, Vehicle) union -> 3 visual items + 2 vehicles = 5
    let union = await engine.search(
      REALM_URL,
      {
        filter: {
          expression: 'is(VisualItem, Vehicle)',
          types: { VisualItem: REF.VisualItem, Vehicle: REF.Vehicle },
        },
      },
      {},
      { kind: 'dataOnly' },
    );
    assert.equal(union.results.length, 5);
  });

  it('cross-hierarchy fields(Dimensions3D)[depthCm > 30] matches SculptureItem (.size) AND Vehicle (.dims)', async () => {
    let db = new CorpusSqliteAdapter();
    seedSyntheticCorpus(db);
    let engine = new IndexQueryEngine(db, {} as any, new VirtualNetwork());

    let res = await engine.search(
      REALM_URL,
      {
        filter: {
          expression: 'fields(Dimensions3D)[depthCm > 30]',
          types: { Dimensions3D: REF.Dimensions3D },
        },
      },
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(res.results.map((r) => r.url).sort(), [
      `${REALM}sculpture-1`,
      `${REALM}vehicle-1`,
    ]);

    // Existence-only hasField(Dimensions3D) -> 2 Sculpture + 1 Jewelry + 2 Vehicle = 5
    let hasDims = await engine.search(
      REALM_URL,
      { filter: { hasField: REF.Dimensions3D } },
      {},
      { kind: 'dataOnly' },
    );
    assert.equal(hasDims.results.length, 5);
  });

  it('cycle-safe transitive mentor links (alice <-> bob) and link selectors work on SQLite', async () => {
    let db = new CorpusSqliteAdapter();
    seedSyntheticCorpus(db);
    let engine = new IndexQueryEngine(db, {} as any, new VirtualNetwork());

    // charlie -> alice -> bob (2 hops) + alice -> bob -> alice (cycle-safe!)
    let twoHopMentors = await engine.search(
      REALM_URL,
      {
        filter: {
          links: {
            via: 'mentor',
            hops: { min: 2, max: 2 },
            type: REF.Creator,
          },
        },
      },
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(twoHopMentors.results.map((r) => r.url).sort(), [
      `${REALM}creator-alice`,
      `${REALM}creator-bob`,
      `${REALM}creator-charlie`,
    ]);

    // BXL link selector: items whose creator is from Japan
    let jpItems = await engine.search(
      REALM_URL,
      {
        filter: {
          expression: `is(Item) and creator[country = 'JP']`,
          types: { Item: REF.Item },
        },
      },
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(jpItems.results.map((r) => r.url).sort(), [
      `${REALM}painting-1`,
      `${REALM}sculpture-2`,
    ]);

    // Inbound links: who is mentored by alice? (bob & charlie link to alice, so alice is linkedFrom charlie)
    let linkedFromCharlie = await engine.search(
      REALM_URL,
      {
        filter: {
          links: {
            direction: 'inbound',
            target: `${REALM}creator-charlie`,
            via: 'mentor',
          } as any,
        },
      },
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(
      linkedFromCharlie.results.map((r) => r.url),
      [`${REALM}creator-alice`],
    );
  });

  it('retrieval operators (text/typos, pattern, within, near, logLines) + facets + score sort', async () => {
    let db = new CorpusSqliteAdapter();
    seedSyntheticCorpus(db);
    let engine = new IndexQueryEngine(db, {} as any, new VirtualNetwork());

    // text with typo: "Obsidan" -> Obsidian Arch
    let typoHit = await engine.search(
      REALM_URL,
      {
        filter: {
          text: {
            query: 'Obsidan',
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
      typoHit.results.map((r) => r.url),
      [`${REALM}sculpture-1`],
    );

    // within passage
    let passageHit = await engine.search(
      REALM_URL,
      {
        filter: {
          within: { query: 'relative humidity', heading: 'Conservation' },
        },
      },
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(
      passageHit.results.map((r) => r.url),
      [`${REALM}painting-1`],
    );

    // logLines
    let logHit = await engine.search(
      REALM_URL,
      { filter: { logLines: { level: 'warn', pattern: 'bay-\\d+' } } },
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(
      logHit.results.map((r) => r.url),
      [`${REALM}vehicle-1`],
    );

    // near vector (closest to vehicle cluster [0, 0, 0.15, 0.99])
    let nearVehicles = await engine.search(
      REALM_URL,
      {
        filter: {
          near: {
            field: 'embedding',
            vector: [0, 0, 0.15, 0.99],
            maxDistance: 0.05,
          },
        },
      },
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(nearVehicles.results.map((r) => r.url).sort(), [
      `${REALM}vehicle-1`,
      `${REALM}vehicle-2`,
    ]);

    // Facets (origin.country terms + rating stats + year ranges) + score sort over all Items
    let agg = await engine.search(
      REALM_URL,
      {
        filter: { expression: 'is(Item)', types: { Item: REF.Item } },
        sort: [
          { expression: 'IF(featured, rating * 2, rating)', direction: 'desc' },
        ],
        facets: [
          { by: 'origin.country' },
          { by: 'rating', stats: true },
          {
            by: 'year',
            ranges: [
              { key: 'pre-2020', from: 2000, to: 2020 },
              { key: '2020+', from: 2020, to: 2030 },
            ],
          },
        ],
      },
      {},
      { kind: 'dataOnly' },
    );

    // Top 3 featured items: painting-1 (9.8) > sculpture-1 (9.6) > jewelry-1 (9.4)
    assert.deepEqual(
      agg.results.slice(0, 3).map((r) => r.url),
      [`${REALM}painting-1`, `${REALM}sculpture-1`, `${REALM}jewelry-1`],
    );
    assert.equal(agg.meta.facets?.length, 3);
    // origin.country: SE=3, JP=2, US=1
    assert.deepEqual(
      agg.meta.facets![0].buckets.map((b) => [b.value, b.count]),
      [
        ['SE', 3],
        ['JP', 2],
        ['US', 1],
      ],
    );
    // rating stats: count=6, min=3.9, max=4.9
    assert.equal(agg.meta.facets![1].stats?.count, 6);
    assert.equal(agg.meta.facets![1].stats?.min, 3.9);
    assert.equal(agg.meta.facets![1].stats?.max, 4.9);
    // year ranges: pre-2020=2 (2015, 2018), 2020+=4 (2021, 2022, 2023, 2024)
    assert.deepEqual(
      agg.meta.facets![2].buckets.map((b) => [b.value, b.count]),
      [
        ['pre-2020', 2],
        ['2020+', 4],
      ],
    );
  });
});
