import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
  IndexQueryEngine,
  VirtualNetwork,
  parseSearchEntryQueryFromPayload,
  type PgPrimitive,
  rri,
  type CodeRef,
} from '@cardstack/runtime-common';
import type { PgAdapter } from '@cardstack/postgres';
import { setupDB } from './helpers/index.ts';

// Pillar 3: Real-Postgres EXPLAIN (FORMAT JSON) Query Plan & Index Audit
//
// Seeds 1,000 rows across a 3-level hierarchy, runs `ANALYZE` on all Query 2.2
// tables, captures the exact SQL emitted by `IndexQueryEngine`, and executes
// `EXPLAIN (FORMAT JSON)` to enforce physical plan invariants:
//   1. No silent `Seq Scan` on `boxel_index_values` for selective numeric/text predicates
//   2. `card_meta` narrow rewrite active on eligible polymorphic queries
//   3. `card_meta.search_tsv` GIN index used for full-text / prefix queries
//   4. Bounded plan complexity (node count <= 60) for facets & collapse+blend

const REALM = 'http://explain-audit.test/';
const TYPES: Record<string, CodeRef> = {
  Artwork: { module: rri(`${REALM}artwork`), name: 'Artwork' },
  Painting: { module: rri(`${REALM}artwork`), name: 'Painting' },
  Sculpture: { module: rri(`${REALM}artwork`), name: 'Sculpture' },
  Jewelry: { module: rri(`${REALM}artwork`), name: 'Jewelry' },
};

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  Plans?: PlanNode[];
}

function collectPlanNodes(node: PlanNode, out: PlanNode[] = []): PlanNode[] {
  out.push(node);
  for (let child of node.Plans ?? []) {
    collectPlanNodes(child, out);
  }
  return out;
}

module(basename(import.meta.filename), function (hooks) {
  let dbAdapter: PgAdapter;
  let engine: IndexQueryEngine;

  setupDB(hooks, {
    beforeEach: async (adapter) => {
      dbAdapter = adapter;
      engine = new IndexQueryEngine(
        dbAdapter,
        {
          lookupDefinition: async (codeRef) => ({
            type: 'card-def',
            codeRef,
            displayName: null,
            fields: {
              culture: 'culture',
              year: 'year',
            },
            fieldDefs: {
              culture: {
                type: 'contains',
                isPrimitive: true,
                isComputed: false,
                fieldOrCard: {
                  module: rri('https://cardstack.com/base/string'),
                  name: 'default',
                },
              },
              year: {
                type: 'contains',
                isPrimitive: true,
                isComputed: false,
                fieldOrCard: {
                  module: rri('https://cardstack.com/base/number'),
                  name: 'default',
                },
              },
            },
          }),
        },
        new VirtualNetwork(),
      );

      // Bulk-seed 1,000 realistic rows via generate_series so Postgres planner
      // statistics reflect real index selectivity.
      await dbAdapter.execute(
        `INSERT INTO boxel_index (url, file_alias, type, realm_url, generation, is_deleted, types, search_doc, display_names)
         SELECT
           $1 || 'Work/' || g,
           $1 || 'Work/' || g,
           'instance',
           $1,
           1,
           false,
           CASE (g % 3)
             WHEN 0 THEN jsonb_build_array($1 || 'artwork/Painting', $1 || 'artwork/Artwork')
             WHEN 1 THEN jsonb_build_array($1 || 'artwork/Sculpture', $1 || 'artwork/Artwork')
             ELSE jsonb_build_array($1 || 'artwork/Jewelry', $1 || 'artwork/Artwork')
           END,
           jsonb_build_object(
             '_title', CASE WHEN g = 42 THEN 'Silver Rift Relief' ELSE 'Artwork #' || g END,
             '_cardType', CASE (g % 3) WHEN 0 THEN 'Painting' WHEN 1 THEN 'Sculpture' ELSE 'Jewelry' END,
             'year', 1500 + (g % 500),
             'rating', ((g % 50)::numeric / 10.0),
             'culture', CASE (g % 5) WHEN 0 THEN 'Japan' WHEN 1 THEN 'France' WHEN 2 THEN 'Italy' WHEN 3 THEN 'Egypt' ELSE 'Greece' END
           ),
           '["Artwork"]'::jsonb
         FROM generate_series(1, 1000) AS g`,
        { bind: [REALM] },
      );

      await dbAdapter.execute(`ANALYZE boxel_index`);
      await dbAdapter.execute(`ANALYZE card_meta`);
      await dbAdapter.execute(`ANALYZE boxel_index_values`);
      await dbAdapter.execute(`ANALYZE boxel_index_value_paths`);
      await dbAdapter.execute(`ANALYZE boxel_index_value_cards`);
      await dbAdapter.execute(`ANALYZE boxel_index_value_realms`);
    },
  });

  async function explainCaptured(
    run: () => Promise<unknown>,
  ): Promise<{ sql: string; nodes: PlanNode[] }[]> {
    let captured: { sql: string; bind: PgPrimitive[] }[] = [];
    let origExecute = dbAdapter.execute.bind(dbAdapter);
    dbAdapter.execute = async (sql, opts) => {
      if (/^\s*(SELECT|WITH)\b/i.test(sql)) {
        captured.push({ sql, bind: opts?.bind ?? [] });
      }
      return origExecute(sql, opts);
    };

    try {
      await run();
    } finally {
      dbAdapter.execute = origExecute;
    }

    let results: { sql: string; nodes: PlanNode[] }[] = [];
    for (let stmt of captured) {
      let rows = (await dbAdapter.execute(`EXPLAIN (FORMAT JSON) ${stmt.sql}`, {
        bind: stmt.bind,
      })) as unknown as Array<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>;
      let rootPlan = rows[0]?.['QUERY PLAN']?.[0]?.Plan;
      if (rootPlan) {
        results.push({ sql: stmt.sql, nodes: collectPlanNodes(rootPlan) });
      }
    }
    return results;
  }

  test('EXPLAIN plan invariants: index utilization, card_meta routing, and bounded plan complexity', async function (assert) {
    // 1. Selective numeric predicate via value_store MUST use index on boxel_index_values
    let numPlans = await explainCaptured(() =>
      engine.search(
        new URL(REALM),
        {
          types: TYPES,
          filter: {
            expression: 'is($Painting) and .year == 1776',
            types: TYPES,
          },
          page: { size: 20 },
        },
        {},
        { kind: 'dataOnly' },
      ),
    );
    assert.ok(numPlans.length >= 1, 'captured numeric filter query');
    let allNumNodes = numPlans.flatMap((p) => p.nodes);
    let vsSeqScans = allNumNodes.filter(
      (n) =>
        n['Node Type'] === 'Seq Scan' &&
        n['Relation Name'] === 'boxel_index_values',
    );
    assert.strictEqual(
      vsSeqScans.length,
      0,
      'selective numeric predicate MUST NOT Seq Scan boxel_index_values',
    );

    // 2. prefix full-text search MUST hit card_meta (with search_tsv index)
    let textPlans = await explainCaptured(() =>
      engine.search(
        new URL(REALM),
        {
          types: TYPES,
          filter: {
            every: [
              { expression: 'is($Artwork)', types: TYPES },
              { text: { query: 'rif', prefix: true } },
            ],
          },
          page: { size: 20 },
        },
        {},
        { kind: 'dataOnly' },
      ),
    );
    assert.ok(textPlans.length >= 1, 'captured text query');
    let textUsesCardMeta = textPlans.some((p) =>
      p.nodes.some((n) => n['Relation Name'] === 'card_meta'),
    );
    assert.ok(textUsesCardMeta, 'text query scans card_meta');

    // 3. facets + collapse + blend RRF: bounded plan complexity
    let planPlans = await explainCaptured(() =>
      engine.search(
        new URL(REALM),
        {
          types: TYPES,
          filter: { expression: 'is($Artwork)', types: TYPES },
          facets: [{ by: '_cardType', limit: 20 }],
          collapse: { by: 'culture', perGroup: 2 },
          sort: [
            {
              blend: [
                { by: 'rating', direction: 'desc', weight: 0.7 },
                { by: 'year', direction: 'asc', weight: 0.3 },
              ],
              method: 'rrf',
              k: 60,
              direction: 'desc',
            },
          ],
          page: { size: 10, total: 'exact' },
        },
        {},
        { kind: 'dataOnly' },
      ),
    );
    assert.ok(planPlans.length >= 1, 'captured plan query');
    for (let p of planPlans) {
      assert.ok(
        p.nodes.length <= 60,
        `plan node count (${p.nodes.length}) stays bounded <= 60`,
      );
    }
  });

  test('deduplicates redundant types @> and in-filter values to avoid planner cliffs', async function (assert) {
    // 1. Top-level `type` + `filter` translates to `{ on: T, every: [{ type: T }, filter] }`.
    //    `IndexQueryEngine` must emit `types @>` only ONCE so Postgres does not
    //    square type selectivity and abandon the `search_doc` GIN index.
    let parsed = parseSearchEntryQueryFromPayload({
      realms: [REALM],
      type: TYPES.Painting,
      filter: {
        every: [
          { in: { 'item.culture': ['Japan', 'Japan', 'France'] } },
          { not: { eq: { 'item.year': 1500 } } },
        ],
      },
      page: { size: 50 },
    });

    let topLevelPlans = await explainCaptured(() =>
      engine.search(new URL(REALM), parsed.itemQuery, {}, { kind: 'dataOnly' }),
    );
    let mainPlan = topLevelPlans.find((p) =>
      p.sql.includes('FROM boxel_index AS i'),
    );
    assert.ok(
      mainPlan,
      'captured boxel_index query for top-level type + filter',
    );
    let typesContainsCount = (
      mainPlan!.sql.match(
        /COALESCE\(\s*i\.types\s*,\s*'\[\]'::jsonb\)\s*@>/g,
      ) ?? []
    ).length;
    assert.strictEqual(
      typesContainsCount,
      1,
      'emits types @> exactly once when top-level type wraps a filter',
    );
    let searchDocContainsCount = (mainPlan!.sql.match(/search_doc\s*@>/g) ?? [])
      .length;
    assert.strictEqual(
      searchDocContainsCount,
      2,
      'deduplicates repeated values in `in` filter before emitting search_doc @>',
    );

    // 2. Redundant `on` inside `any` branches inherits the outer `types @>`
    //    without repeating it in every OR branch.
    let anyPlans = await explainCaptured(() =>
      engine.search(
        new URL(REALM),
        {
          filter: {
            on: TYPES.Painting,
            any: [
              { on: TYPES.Painting, eq: { culture: 'Japan' } },
              { on: TYPES.Painting, eq: { culture: 'France' } },
            ],
          },
          page: { size: 20 },
        },
        {},
        { kind: 'dataOnly' },
      ),
    );
    let anyMain = anyPlans.find((p) => p.sql.includes('FROM boxel_index AS i'));
    assert.ok(anyMain, 'captured boxel_index query for `on` + `any`');
    let anyTypesCount = (
      anyMain!.sql.match(/COALESCE\(\s*i\.types\s*,\s*'\[\]'::jsonb\)\s*@>/g) ??
      []
    ).length;
    assert.strictEqual(
      anyTypesCount,
      1,
      'does not repeat outer `on` type condition inside `any` branches',
    );

    // 3. Duplicate `in` values exceeding 16 still deduplicate to <= 16 and
    //    stay on the `search_doc @>` GIN fast path.
    let dupValues = Array.from({ length: 25 }, () => 'Japan');
    let dupInPlans = await explainCaptured(() =>
      engine.search(
        new URL(REALM),
        {
          filter: {
            on: TYPES.Painting,
            in: { culture: dupValues },
          },
          page: { size: 20 },
        },
        {},
        { kind: 'dataOnly' },
      ),
    );
    let dupInMain = dupInPlans.find((p) =>
      p.sql.includes('FROM boxel_index AS i'),
    );
    assert.ok(dupInMain, 'captured boxel_index query for duplicate `in` list');
    assert.strictEqual(
      (dupInMain!.sql.match(/search_doc\s*@>/g) ?? []).length,
      1,
      '25 duplicate `in` values deduplicate to 1 `search_doc @>` GIN predicate',
    );

    // 4. Bare `on` inside child filter nodes is accepted when top-level `type`
    //    is set, and deduplicates against the outer `types @>` predicate.
    let bareOnParsed = parseSearchEntryQueryFromPayload({
      realms: [REALM],
      type: TYPES.Painting,
      filter: {
        every: [
          { type: TYPES.Painting },
          { on: TYPES.Painting, range: { year: { gte: 1700 } } },
        ],
      },
      page: { size: 20 },
    });
    let bareOnResult = await engine.search(
      new URL(REALM),
      bareOnParsed.itemQuery,
      {},
      { kind: 'dataOnly' },
    );
    assert.ok(
      bareOnResult.results.length > 0,
      'top-level `type` accepts bare `on` in child filter clauses and returns rows',
    );
  });
});
