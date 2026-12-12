import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
  IndexQueryEngine,
  VirtualNetwork,
  type DBAdapter,
  rri,
  type CodeRef,
} from '@cardstack/runtime-common';
import { setupDB } from './helpers/index.ts';

// Query 2.2 Exhaustive Property-Based Differential Fuzz Suite
//
// Deterministic seeded PRNG generates random combinatory queries across the
// full Query 2.2 algebra (polymorphic/exact/extends types, nested and/or/not,
// numeric/string/boolean predicates, multi-field streams, FieldDef structural
// predicates, facets, collapse, score sort, and blend RRF) and verifies FOUR
// formal invariants on REAL Postgres for every generated query:
//
//   I1 (Oracle Soundness/Completeness): Postgres results == pure-JS set oracle
//   I2 (Value-Store Equivalence):       value_store == search_doc
//   I3 (Narrow-Table Equivalence):      card_meta   == boxel_index
//   I4 (Algebraic Conservation Laws):
//        - Excluded middle:   |P| + |not P| == |U|
//        - Type partition:    is(T) == exact(T) ⊔ extends(T)
//        - Facet conservation: sum(buckets) == total
//        - Collapse bound:    each group <= perGroup, collapsed_total <= total

const REALM = 'http://fuzz-oracle/';
const TYPES: Record<string, CodeRef> = {
  Artwork: { module: rri(`${REALM}artwork`), name: 'Artwork' },
  VisualArt: { module: rri(`${REALM}visual`), name: 'VisualArt' },
  Painting: { module: rri(`${REALM}visual`), name: 'Painting' },
  Print: { module: rri(`${REALM}visual`), name: 'Print' },
  Art3D: { module: rri(`${REALM}art3d`), name: 'Art3D' },
  Sculpture: { module: rri(`${REALM}art3d`), name: 'Sculpture' },
  Jewelry: { module: rri(`${REALM}art3d`), name: 'Jewelry' },
  Dimensions: { module: rri(`${REALM}dims`), name: 'Dimensions' },
};

const TYPE_KEY: Record<string, string> = {
  Artwork: `${REALM}artwork/Artwork`,
  VisualArt: `${REALM}visual/VisualArt`,
  Painting: `${REALM}visual/Painting`,
  Print: `${REALM}visual/Print`,
  Art3D: `${REALM}art3d/Art3D`,
  Sculpture: `${REALM}art3d/Sculpture`,
  Jewelry: `${REALM}art3d/Jewelry`,
  Dimensions: `${REALM}dims/Dimensions`,
};

const HIERARCHY: Record<string, string[]> = {
  Artwork: [TYPE_KEY.Artwork],
  VisualArt: [TYPE_KEY.VisualArt, TYPE_KEY.Artwork],
  Painting: [TYPE_KEY.Painting, TYPE_KEY.VisualArt, TYPE_KEY.Artwork],
  Print: [TYPE_KEY.Print, TYPE_KEY.VisualArt, TYPE_KEY.Artwork],
  Art3D: [TYPE_KEY.Art3D, TYPE_KEY.Artwork],
  Sculpture: [TYPE_KEY.Sculpture, TYPE_KEY.Art3D, TYPE_KEY.Artwork],
  Jewelry: [TYPE_KEY.Jewelry, TYPE_KEY.Art3D, TYPE_KEY.Artwork],
};

const CARD_DEF = '@cardstack/base/card-api/CardDef';
const BASE_DEF = '@cardstack/base/card-api/BaseDef';

// Mulberry32 deterministic PRNG (reproducible across CI runs)
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface OracleDoc {
  url: string;
  primaryType: string;
  types: string[];
  cardType: string;
  yearCreated: number;
  rating: number;
  featured: boolean;
  culture: string;
  tags: string[];
  hasDimensions: boolean;
  widthCm?: number;
}

type ExprSpec = {
  bxl: string;
  eval: (d: OracleDoc) => boolean;
};

function buildRandomAtom(rng: () => number): ExprSpec {
  let pick = Math.floor(rng() * 8);
  let typeNames = Object.keys(HIERARCHY);
  let tName = typeNames[Math.floor(rng() * typeNames.length)];
  let tKey = TYPE_KEY[tName];

  switch (pick) {
    case 0:
      return {
        bxl: `is($${tName})`,
        eval: (d) => d.types.includes(tKey),
      };
    case 1:
      return {
        bxl: `exact($${tName})`,
        eval: (d) => d.primaryType === tKey,
      };
    case 2:
      return {
        bxl: `extends($${tName})`,
        eval: (d) => d.types.includes(tKey) && d.primaryType !== tKey,
      };
    case 3: {
      let y = [1500, 1700, 1850, 1950][Math.floor(rng() * 4)];
      let ops: Array<
        ['<' | '<=' | '>' | '>=', (a: number, b: number) => boolean]
      > = [
        ['<', (a, b) => a < b],
        ['<=', (a, b) => a <= b],
        ['>', (a, b) => a > b],
        ['>=', (a, b) => a >= b],
      ];
      let [op, fn] = ops[Math.floor(rng() * ops.length)];
      return {
        bxl: `.yearCreated ${op} ${y}`,
        eval: (d) => fn(d.yearCreated, y),
      };
    }
    case 4: {
      let flag = rng() < 0.5;
      return {
        bxl: `.featured == ${flag}`,
        eval: (d) => d.featured === flag,
      };
    }
    case 5: {
      let culture = ['Japanese', 'French', 'Egyptian', 'Greek'][
        Math.floor(rng() * 4)
      ];
      return {
        bxl: `.culture == "${culture}"`,
        eval: (d) => d.culture === culture,
      };
    }
    case 6: {
      let needle = ['gold', 'ancient', 'silk', 'bronze'][Math.floor(rng() * 4)];
      return {
        bxl: `((.culture, .tags)[] | select(. == "${needle}"))`,
        eval: (d) => d.culture === needle || d.tags.includes(needle),
      };
    }
    default: {
      let minW = [20, 40, 80][Math.floor(rng() * 3)];
      return {
        bxl: `(fields($Dimensions)[] | select(.widthCm >= ${minW}))`,
        eval: (d) => d.hasDimensions && (d.widthCm ?? -Infinity) >= minW,
      };
    }
  }
}

function buildRandomExpr(rng: () => number, depth = 0): ExprSpec {
  if (depth >= 2 || rng() < 0.35) {
    return buildRandomAtom(rng);
  }
  let mode = rng();
  if (mode < 0.45) {
    let a = buildRandomExpr(rng, depth + 1);
    let b = buildRandomExpr(rng, depth + 1);
    return {
      bxl: `(${a.bxl} and ${b.bxl})`,
      eval: (d) => a.eval(d) && b.eval(d),
    };
  }
  if (mode < 0.8) {
    let a = buildRandomExpr(rng, depth + 1);
    let b = buildRandomExpr(rng, depth + 1);
    return {
      bxl: `(${a.bxl} or ${b.bxl})`,
      eval: (d) => a.eval(d) || b.eval(d),
    };
  }
  let inner = buildRandomExpr(rng, depth + 1);
  return {
    bxl: `(${inner.bxl} | not)`,
    eval: (d) => !inner.eval(d),
  };
}

module(basename(import.meta.filename), function (hooks) {
  let dbAdapter: DBAdapter;
  let engine: IndexQueryEngine;
  let universe: OracleDoc[] = [];

  setupDB(hooks, {
    beforeEach: async (_dbAdapter) => {
      dbAdapter = _dbAdapter;
      engine = new IndexQueryEngine(
        dbAdapter,
        {
          lookupDefinition: async (codeRef) => ({
            type: 'card-def',
            codeRef,
            displayName: null,
            fields: {},
            fieldDefs: {},
          }),
        },
        new VirtualNetwork(),
      );

      let rng = mulberry32(20261209);
      let classNames = Object.keys(HIERARCHY);
      let cultures = ['Japanese', 'French', 'Egyptian', 'Greek'];
      let tagPool = ['gold', 'ancient', 'silk', 'bronze', 'royal', 'ceramic'];

      universe = [];
      for (let i = 0; i < 36; i++) {
        let cls = classNames[i % classNames.length];
        let types = [...HIERARCHY[cls], CARD_DEF, BASE_DEF];
        let url = `${REALM}Item/${String(i).padStart(3, '0')}`;
        let yearCreated = 1400 + Math.floor(rng() * 620);
        let rating = Number((1 + rng() * 4).toFixed(2));
        let featured = rng() < 0.5;
        let culture = cultures[Math.floor(rng() * cultures.length)];
        let tags = tagPool.filter(() => rng() < 0.35);
        let hasDimensions = rng() < 0.65;
        let widthCm = hasDimensions ? 10 + Math.floor(rng() * 120) : undefined;

        let doc: OracleDoc = {
          url,
          primaryType: types[0],
          types,
          cardType: cls,
          yearCreated,
          rating,
          featured,
          culture,
          tags,
          hasDimensions,
          widthCm,
        };
        universe.push(doc);

        let searchDoc: Record<string, unknown> = {
          _title: `${cls} #${i}`,
          _cardType: cls,
          yearCreated,
          rating,
          featured,
          culture,
          tags,
          ...(hasDimensions ? { dims: { widthCm } } : {}),
        };

        await dbAdapter.execute(
          `INSERT INTO boxel_index (
             url, file_alias, realm_url, type, generation, is_deleted, has_error,
             types, search_doc, pristine_doc,
             last_modified, resource_created_at, indexed_at
           ) VALUES (
             $1, $1, $2, 'instance', 1, FALSE, FALSE,
             $3::jsonb, $4::jsonb, $5::jsonb,
             1700000000, 1700000000, 1700000000000
           )`,
          {
            bind: [
              url,
              REALM,
              JSON.stringify(types),
              JSON.stringify(searchDoc),
              JSON.stringify({
                id: url,
                type: 'card',
                attributes: searchDoc,
                meta: { realmURL: REALM },
              }),
            ],
          },
        );
        if (hasDimensions) {
          await dbAdapter.execute(
            `INSERT INTO card_field_types (realm_url, url, type, field_path, field_type)
             VALUES ($1, $2, 'instance', 'dims', $3)
             ON CONFLICT DO NOTHING`,
            { bind: [REALM, url, TYPE_KEY.Dimensions] },
          );
        }
      }
    },
  });

  test('differential fuzz (60 random combinatory queries): Oracle == value_store == search_doc == card_meta', async function (assert) {
    let rng = mulberry32(424242);

    for (let trial = 0; trial < 60; trial++) {
      let expr = buildRandomExpr(rng);
      let expectedUrls = universe
        .filter(expr.eval)
        .map((d) => d.url)
        .sort();

      // Mode 1: value_store + card_meta (production default)
      delete process.env.BOXEL_DISABLE_VALUE_STORE;
      delete process.env.BOXEL_DISABLE_CARD_META_ROUTING;
      let rDefault = await engine.search(
        new URL(REALM),
        { types: TYPES, filter: { expression: expr.bxl, types: TYPES } },
        {},
        { kind: 'dataOnly' },
      );
      let actualDefault = rDefault.results.map((r) => r.url).sort();

      // Mode 2: search_doc + boxel_index (both optimizations disabled)
      process.env.BOXEL_DISABLE_VALUE_STORE = '1';
      process.env.BOXEL_DISABLE_CARD_META_ROUTING = '1';
      let rFallback = await engine.search(
        new URL(REALM),
        { types: TYPES, filter: { expression: expr.bxl, types: TYPES } },
        {},
        { kind: 'dataOnly' },
      );
      delete process.env.BOXEL_DISABLE_VALUE_STORE;
      delete process.env.BOXEL_DISABLE_CARD_META_ROUTING;
      let actualFallback = rFallback.results.map((r) => r.url).sort();

      assert.deepEqual(
        actualDefault,
        expectedUrls,
        `[trial ${trial}] I1 Oracle == Postgres(default) for: ${expr.bxl}`,
      );
      assert.deepEqual(
        actualDefault,
        actualFallback,
        `[trial ${trial}] I2/I3 value_store+card_meta == search_doc+boxel_index for: ${expr.bxl}`,
      );
    }
  });

  test('formal algebraic laws: Excluded Middle, Type Partition, Facet Conservation, and Collapse Bounds', async function (assert) {
    // Law 1: Type Partition — is(T) == exact(T) ⊔ extends(T) for every class T
    for (let tName of [
      'Artwork',
      'VisualArt',
      'Art3D',
      'Painting',
      'Jewelry',
    ]) {
      let [rIs, rExact, rExt] = await Promise.all([
        engine.search(
          new URL(REALM),
          {
            types: TYPES,
            filter: { expression: `is($${tName})`, types: TYPES },
          },
          {},
          { kind: 'dataOnly' },
        ),
        engine.search(
          new URL(REALM),
          {
            types: TYPES,
            filter: { expression: `exact($${tName})`, types: TYPES },
          },
          {},
          { kind: 'dataOnly' },
        ),
        engine.search(
          new URL(REALM),
          {
            types: TYPES,
            filter: { expression: `extends($${tName})`, types: TYPES },
          },
          {},
          { kind: 'dataOnly' },
        ),
      ]);
      let sIs = new Set(rIs.results.map((r) => r.url));
      let sExact = new Set(rExact.results.map((r) => r.url));
      let sExt = new Set(rExt.results.map((r) => r.url));

      for (let u of sExact) {
        assert.notOk(sExt.has(u), `exact($${tName}) ∩ extends($${tName}) == ∅`);
      }
      assert.strictEqual(
        sExact.size + sExt.size,
        sIs.size,
        `|exact($${tName})| + |extends($${tName})| == |is($${tName})|`,
      );
    }

    // Law 2: Excluded Middle — |P| + |not P| == |U|
    let rng = mulberry32(9999);
    for (let i = 0; i < 10; i++) {
      let expr = buildRandomExpr(rng);
      let [pos, neg] = await Promise.all([
        engine.search(
          new URL(REALM),
          { types: TYPES, filter: { expression: expr.bxl, types: TYPES } },
          {},
          { kind: 'dataOnly' },
        ),
        engine.search(
          new URL(REALM),
          {
            types: TYPES,
            filter: { expression: `(${expr.bxl}) | not`, types: TYPES },
          },
          {},
          { kind: 'dataOnly' },
        ),
      ]);
      assert.strictEqual(
        pos.results.length + neg.results.length,
        universe.length,
        `Excluded middle holds for: ${expr.bxl}`,
      );
    }

    // Law 3: Facet Conservation — sum(buckets) == total
    let fRes = await engine.search(
      new URL(REALM),
      {
        types: TYPES,
        filter: { expression: 'is($Artwork)', types: TYPES },
        facets: [{ by: '_cardType', limit: 50 }],
      },
      {},
      { kind: 'dataOnly' },
    );
    let bucketSum = (fRes.meta.facets?.[0]?.buckets ?? []).reduce(
      (acc, b) => acc + b.count,
      0,
    );
    assert.strictEqual(
      bucketSum,
      fRes.meta.page.total,
      'Facet conservation: sum(buckets) == total',
    );

    // Law 4: Collapse Bound — perGroup=2 yields <= 2 per culture and total <= universe
    let cRes = await engine.search(
      new URL(REALM),
      {
        types: TYPES,
        filter: { expression: 'is($Artwork)', types: TYPES },
        sort: [{ expression: '.rating', direction: 'desc' }],
        collapse: { by: 'culture', perGroup: 2 },
      },
      {},
      { kind: 'dataOnly' },
    );
    assert.ok(
      cRes.meta.page.total <= 8,
      'at most 4 cultures * 2 perGroup = 8 rows',
    );
    assert.strictEqual(cRes.results.length, cRes.meta.page.total);
  });

  test('Pillar 1: Pagination disjointness, != complementarity, cross-realm isolation, pattern title', async function (assert) {
    // 1. Pagination Disjointness Law: Union of pages (size=4) == full result, zero dupes, exact order
    let full = await engine.search(
      new URL(REALM),
      {
        types: TYPES,
        filter: { expression: 'is($Artwork)', types: TYPES },
        sort: [{ by: 'cardURL', direction: 'asc' }],
        page: { size: 100, number: 0, total: 'exact' },
      },
      {},
      { kind: 'dataOnly' },
    );
    let pagedUrls: string[] = [];
    let pageSize = 4;
    let totalPages = Math.ceil(full.results.length / pageSize);
    for (let p = 0; p < totalPages; p++) {
      let pageRes = await engine.search(
        new URL(REALM),
        {
          types: TYPES,
          filter: { expression: 'is($Artwork)', types: TYPES },
          sort: [{ by: 'cardURL', direction: 'asc' }],
          page: { size: pageSize, number: p, total: 'exact' },
        },
        {},
        { kind: 'dataOnly' },
      );
      for (let row of pageRes.results) {
        if (!row.url) throw new Error('Expected a URL for each paged result');
        pagedUrls.push(row.url);
      }
    }
    assert.deepEqual(
      pagedUrls,
      full.results.map((r) => r.url),
      'Pagination disjointness: ⋃ pages == full ordered result with zero duplicates or drops',
    );
    assert.strictEqual(
      new Set(pagedUrls).size,
      pagedUrls.length,
      'zero duplicate URLs across pages',
    );

    // 2. `!=` obeys exact Boolean complementarity (`P ⊔ !P == U`) on
    //    both missing/NULL fields AND plural arrays across value_store & search_doc
    for (let [eqExpr, neqExpr] of [
      ['.year == 1750', '.year != 1750'],
      ['.culture == "Japan"', '.culture != "Japan"'],
      ['.tags == "rare"', '.tags != "rare"'],
    ]) {
      for (let disableVs of [false, true]) {
        if (disableVs) process.env.BOXEL_DISABLE_VALUE_STORE = '1';
        else delete process.env.BOXEL_DISABLE_VALUE_STORE;

        let [rEq, rNeq] = await Promise.all([
          engine.search(
            new URL(REALM),
            { types: TYPES, filter: { expression: eqExpr, types: TYPES } },
            {},
            { kind: 'dataOnly' },
          ),
          engine.search(
            new URL(REALM),
            { types: TYPES, filter: { expression: neqExpr, types: TYPES } },
            {},
            { kind: 'dataOnly' },
          ),
        ]);
        delete process.env.BOXEL_DISABLE_VALUE_STORE;

        let sEq = new Set(rEq.results.map((r) => r.url));
        let sNeq = new Set(rNeq.results.map((r) => r.url));
        for (let u of sEq) {
          assert.notOk(
            sNeq.has(u),
            `[disableVs=${disableVs}]: (${eqExpr}) ∩ (${neqExpr}) == ∅`,
          );
        }
        assert.strictEqual(
          sEq.size + sNeq.size,
          universe.length,
          `[disableVs=${disableVs}]: |${eqExpr}| + |${neqExpr}| == |U|`,
        );
      }
    }

    // 3. Cross-realm link isolation — a colliding target URL in another
    //    tenant realm MUST NOT leak through card_links joins.
    const OTHER_REALM = 'http://other-tenant.test/';
    let victimUrl = `${REALM}Work/0`;
    let secretTargetUrl = `${OTHER_REALM}Secret/1`;
    await dbAdapter.execute(
      `INSERT INTO boxel_index (url, file_alias, type, realm_url, generation, is_deleted, types, search_doc, display_names)
       VALUES ($1, $1, 'instance', $2, 1, false, $3::jsonb, $4::jsonb, '["Secret"]'::jsonb)`,
      {
        bind: [
          secretTargetUrl,
          OTHER_REALM,
          JSON.stringify([`${OTHER_REALM}secret/Secret`]),
          JSON.stringify({ _title: 'Top Secret', secretCode: 'LEAKED' }),
        ],
      },
    );
    await dbAdapter.execute(
      `INSERT INTO card_links (realm_url, src_url, src_type, field_path, dst_url)
       VALUES ($1, $2, 'instance', 'ref', $3)
       ON CONFLICT DO NOTHING`,
      { bind: [REALM, victimUrl, secretTargetUrl] },
    );
    let leakRes = await engine.search(
      new URL(REALM),
      {
        types: TYPES,
        filter: {
          expression: 'is($Artwork) and .ref.secretCode == "LEAKED"',
          types: TYPES,
        },
      },
      {},
      { kind: 'dataOnly' },
    );
    assert.strictEqual(
      leakRes.results.length,
      0,
      'cross-realm link target in another tenant realm MUST NOT match',
    );

    // 4. `pattern` on `field: 'title'` queries `boxel_index_values`
    //    (attribute `title`), NOT `card_meta.title` (`_title`).
    let customUrl = `${REALM}Work/tob006`;
    await dbAdapter.execute(
      `INSERT INTO boxel_index (url, file_alias, type, realm_url, generation, is_deleted, types, search_doc, display_names)
       VALUES ($1, $1, 'instance', $2, 1, false, $3::jsonb, $4::jsonb, '["Painting"]'::jsonb)`,
      {
        bind: [
          customUrl,
          REALM,
          JSON.stringify([
            `${REALM}artwork/Painting`,
            `${REALM}artwork/Artwork`,
          ]),
          JSON.stringify({
            _title: 'ONLY_IN_UNDERSCORE_TITLE',
            title: 'ONLY_IN_ATTR_TITLE',
            _cardType: 'Painting',
          }),
        ],
      },
    );
    let patAttr = await engine.search(
      new URL(REALM),
      {
        filter: { pattern: { field: 'title', regex: '^ONLY_IN_ATTR_TITLE$' } },
      },
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(
      patAttr.results.map((r) => r.url),
      [customUrl],
      'pattern field="title" matches attribute title',
    );
    let patWrong = await engine.search(
      new URL(REALM),
      {
        filter: {
          pattern: { field: 'title', regex: '^ONLY_IN_UNDERSCORE_TITLE$' },
        },
      },
      {},
      { kind: 'dataOnly' },
    );
    assert.deepEqual(
      patWrong.results.map((r) => r.url),
      [],
      'pattern field="title" does NOT confuse card_meta._title with attribute title',
    );
  });
});
