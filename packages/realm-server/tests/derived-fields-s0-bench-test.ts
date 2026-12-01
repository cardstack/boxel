import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { performance } from 'perf_hooks';

import {
  IndexQueryEngine,
  IndexWriter,
  VirtualNetwork,
  expressionToSql,
  internalKeyFor,
  rri,
  type Batch,
  type Definition,
  type DefinitionLookup,
  type Expression,
  type Query,
  type ResolvedCodeRef,
} from '@cardstack/runtime-common';
import type { PgAdapter } from '@cardstack/postgres';
import { dirSync } from 'tmp';
import {
  SKIP_INDEX_WAIT_HEADER,
  SupportedMimeType,
  type Prerenderer,
  type PrerenderVisitArgs,
  type Realm,
  type RenderVisitResponse,
} from '@cardstack/runtime-common';
import {
  closeTestPgAdapter,
  createRealm,
  createTestPgAdapter,
  prepareTestDB,
  setupDB,
} from './helpers/index.ts';

// Derived fields S0: measurements, not assertions. Each test prints a table to stdout
// (lines prefixed `# S0`) and asserts only that it ran. Nothing here is product
// code; the numbers decide the shape of the row patch (a small index commit)
// and the refresh query.
//
// Off by default: a normal suite run skips the module. Set DERIVED_FIELD_S0_BENCH=1
// to run it, against a private Postgres (see the module's commit message).

const ENABLED = process.env.DERIVED_FIELD_S0_BENCH === '1';
const SIZES = (process.env.DERIVED_FIELD_S0_SIZES ?? '1000,10000,50000')
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((n) => n > 0);
const COMMITS = 30;
const QUERY_RUNS = 30;
const ROWS_PER_KEY = 20;

const realmURL = 'http://derived-fields-s0-bench/';
const stringRef = ref('@cardstack/base/card-api', 'StringField');
const numberRef = ref('@cardstack/base/number', 'default');
const orderRef = ref(`${realmURL}order`, 'Order');
const cardDefKey = 'https://cardstack.com/base/card-api/CardDef';

function ref(module: string, name: string): ResolvedCodeRef {
  return { module: module as ResolvedCodeRef['module'], name };
}

function primitive(fieldOrCard: ResolvedCodeRef, serializerName?: string) {
  return {
    type: 'contains' as const,
    isPrimitive: true,
    isComputed: false,
    fieldOrCard,
    ...(serializerName ? { serializerName } : {}),
  };
}

const orderDef: Definition = {
  type: 'card-def',
  codeRef: orderRef,
  displayName: 'Order',
  fields: {
    customerKey: 'f0',
    amount: 'f1',
    title: 'f2',
    status: 'f3',
    notes: 'f4',
  },
  fieldDefs: {
    f0: primitive(stringRef),
    f1: primitive(numberRef, 'number'),
    f2: primitive(stringRef),
    f3: primitive(stringRef),
    f4: primitive(stringRef),
  },
} as Definition;

// The definitions a search resolves its filter fields against. In the realm
// they come from the `modules` table, filled by a module prerender; here the
// one type the bench queries is handed over directly, so no rendering stack is
// needed and the SQL the engine builds is the SQL the realm would build.
function definitionLookup(): DefinitionLookup {
  const lookup = {
    async lookupDefinition(codeRef: ResolvedCodeRef) {
      if (codeRef.module === orderRef.module && codeRef.name === 'Order') {
        return orderDef;
      }
      throw new Error(
        `unexpected definition lookup: ${JSON.stringify(codeRef)}`,
      );
    },
    async lookupCachedDefinition() {
      return undefined;
    },
    async lookupCachedDefinitionEntry() {
      return { status: 'not-cached' as const };
    },
    async invalidate() {
      return [];
    },
    async clearRealmDefinitions() {},
    async clearAllDefinitions() {},
    registerRealm() {},
    forRealm() {
      return lookup;
    },
  } as unknown as DefinitionLookup;
  return lookup;
}

// ---- statement capture ---------------------------------------------------

interface Statement {
  sql: string;
  ms: number;
  bind?: unknown[];
}

// Wraps both ways the adapter runs SQL: `execute` (the pooled one-shot path
// `query()` uses) and `withConnection` (the pinned connection a transaction
// runs every statement on, which never goes through `execute`).
function captureStatements(adapter: PgAdapter) {
  let recording: Statement[] | undefined;
  let execute = adapter.execute;
  adapter.execute = async function (this: PgAdapter, sql, opts) {
    let start = performance.now();
    try {
      return await execute.call(this, sql, opts);
    } finally {
      recording?.push({
        sql,
        ms: performance.now() - start,
        bind: opts?.bind as unknown[] | undefined,
      });
    }
  } as PgAdapter['execute'];
  let withConnection = adapter.withConnection;
  adapter.withConnection = async function (this: PgAdapter, fn) {
    return await withConnection.call(this, async (queryFn) =>
      fn(async (expression: Expression) => {
        let start = performance.now();
        try {
          return await queryFn(expression);
        } finally {
          if (recording) {
            let { text, values } = expressionToSql('pg', expression);
            recording.push({
              sql: text,
              ms: performance.now() - start,
              bind: values,
            });
          }
        }
      }),
    );
  } as PgAdapter['withConnection'];
  return {
    async during<T>(fn: () => Promise<T>) {
      let statements: Statement[] = [];
      recording = statements;
      try {
        return { result: await fn(), statements };
      } finally {
        recording = undefined;
      }
    },
  };
}

function oneLine(sql: string) {
  return sql.replace(/\s+/g, ' ').trim();
}

function kindOf(sql: string) {
  let s = oneLine(sql).toUpperCase();
  if (s.startsWith('SELECT PG_ADVISORY')) return 'LOCK';
  for (let k of ['BEGIN', 'COMMIT', 'SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
    if (s.startsWith(k)) return k;
  }
  if (s.startsWith('WITH')) {
    return /\b(INSERT|UPDATE|DELETE)\b/.test(s) ? 'WITH-WRITE' : 'WITH-SELECT';
  }
  return s.split(' ')[0];
}

// A statement's identity across runs: the text with literals and parameter
// numbers stripped, cut to its head.
function shapeOf(sql: string, width = 110) {
  return oneLine(sql)
    .replace(/\$\d+/g, '$')
    .replace(/'[^']*'/g, "'…'")
    .slice(0, width);
}

// ---- stats and output ----------------------------------------------------

function pct(values: number[], p: number) {
  let sorted = [...values].sort((a, b) => a - b);
  let idx = Math.min(
    sorted.length - 1,
    Math.ceil((p / 100) * sorted.length) - 1,
  );
  return sorted[Math.max(0, idx)];
}
const median = (v: number[]) => pct(v, 50);
const p95 = (v: number[]) => pct(v, 95);
const f = (n: number) => n.toFixed(2);

function out(line = '') {
  // A plain console line, prefixed so the bench output greps out of the TAP.
  console.log(`# S0 ${line}`);
}

function table(header: string[], rows: (string | number)[][]) {
  let widths = header.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => String(r[i]).length)),
  );
  let fmt = (cells: (string | number)[]) =>
    '| ' + cells.map((c, i) => String(c).padEnd(widths[i])).join(' | ') + ' |';
  out(fmt(header));
  out('|' + widths.map((w) => '-'.repeat(w + 2)).join('|') + '|');
  for (let r of rows) out(fmt(r));
}

// ---- seeding -------------------------------------------------------------

const orderURL = (n: number) => `${realmURL}Order/${n}.json`;
const keyOf = (n: number, keys: number) =>
  `k${String(n % keys).padStart(6, '0')}`;

// Bulk rows straight into `boxel_index`: one instance row per card, the width
// of a real card row (a ~2 KB search doc and a ~2 KB pristine doc of
// incompressible text), on one type. A real realm also holds a `file` row per
// card `.json`; these do not.
async function seed(
  adapter: PgAdapter,
  n: number,
  typeKey: string,
  notesWords = 48,
) {
  let keys = Math.max(1, Math.floor(n / ROWS_PER_KEY));
  await adapter.execute(`DELETE FROM boxel_index WHERE realm_url = $1`, {
    bind: [realmURL],
  });
  await adapter.execute(
    `INSERT INTO boxel_index
       (url, file_alias, realm_url, generation, type, pristine_doc, search_doc,
        deps, types, is_deleted, has_error, indexed_at, last_modified,
        resource_created_at, display_names, source_content_hash, diagnostics)
     SELECT url, url, $1::text, 1, 'instance',
            jsonb_build_object(
              'id', url, 'type', 'card',
              'attributes', attrs,
              'relationships', '{}'::jsonb,
              'meta', jsonb_build_object(
                'adoptsFrom', jsonb_build_object('module', $2::text, 'name', 'Order'),
                'lastModified', 1700000000, 'resourceCreatedAt', 1700000000,
                'realmURL', $1::text)),
            attrs || jsonb_build_object('id', url, '_cardType', 'Order'),
            '[]'::jsonb, $3::jsonb, false, false, 1700000000000, 1700000000,
            1700000000, '["Order"]'::jsonb, md5(url),
            jsonb_build_object('invalidationId', md5(url))
       FROM (
         SELECT $4::text || 'Order/' || g || '.json' AS url,
                jsonb_build_object(
                  'customerKey', 'k' || lpad((g % $5::int)::text, 6, '0'),
                  'amount', (g * 7919) % 100000,
                  'title', 'Order ' || g,
                  'status', (ARRAY['open','paid','shipped','void'])[1 + g % 4],
                  'notes', (SELECT string_agg(md5(g::text || ':' || i), ' ')
                              FROM generate_series(1, $7::int) i)
                ) AS attrs
           FROM generate_series(0, $6::int - 1) g
       ) s`,
    {
      bind: [
        realmURL,
        orderRef.module,
        JSON.stringify([typeKey, cardDefKey]),
        realmURL,
        keys,
        n,
        notesWords,
      ],
    },
  );
  await adapter.execute(`VACUUM ANALYZE boxel_index`);
  let [size] = (await adapter.execute(
    `SELECT count(*)::int AS rows,
            avg(pg_column_size(search_doc))::int AS search_doc_bytes,
            avg(pg_column_size(pristine_doc))::int AS pristine_doc_bytes,
            avg(length(search_doc::text))::int AS search_doc_text,
            avg(length(pristine_doc::text))::int AS pristine_doc_text,
            pg_size_pretty(pg_total_relation_size('boxel_index')) AS table_size
       FROM boxel_index WHERE realm_url = $1`,
    { bind: [realmURL] },
  )) as Record<string, unknown>[];
  return { keys, size };
}

function instanceEntry(
  n: number,
  keys: number,
  typeKey: string,
  stamp: number,
) {
  let url = orderURL(n);
  let attrs = {
    customerKey: keyOf(n, keys),
    amount: (n * 7919 + stamp) % 100000,
    title: `Order ${n}`,
    status: 'paid',
    notes: Array.from({ length: 48 }, (_, i) =>
      ((n * 2654435761 + i * 40503 + stamp) >>> 0)
        .toString(16)
        .padStart(8, '0')
        .repeat(4),
    ).join(' '),
  };
  let now = Date.now();
  return {
    url: new URL(url),
    entry: {
      type: 'instance' as const,
      resource: {
        id: rri(url.replace(/\.json$/, '')),
        type: 'card' as const,
        attributes: attrs,
        meta: { adoptsFrom: { module: rri(orderRef.module), name: 'Order' } },
      },
      lastModified: Math.floor(now / 1000),
      resourceCreatedAt: 1700000000,
      searchData: { ...attrs, _cardType: 'Order' },
      deps: new Set<string>(),
      displayNames: ['Order'],
      types: [typeKey, cardDefKey],
    },
  };
}

// ---- the module ------------------------------------------------------------

module(basename(import.meta.filename), function () {
  module('S0', function (hooks) {
    if (!ENABLED) {
      test('skipped (set DERIVED_FIELD_S0_BENCH=1 to run the derived-field S0 benchmark)', function (assert) {
        assert.ok(true);
      });
      return;
    }

    let adapter: PgAdapter;
    let capture: ReturnType<typeof captureStatements>;
    let vn: VirtualNetwork;
    let typeKey: string;
    let stamp = 1;

    hooks.before(async function () {
      prepareTestDB();
      adapter = await createTestPgAdapter();
      capture = captureStatements(adapter);
      vn = new VirtualNetwork();
      typeKey = internalKeyFor(orderRef, undefined, vn);
    });

    hooks.after(async function () {
      await closeTestPgAdapter(adapter);
    });

    async function oneCommit(
      rows: number[],
      keys: number,
      variant: 'patch' | 'pass',
    ) {
      let writer = new IndexWriter(adapter);
      let t0 = performance.now();
      let batch: Batch = await writer.createBatch(new URL(realmURL), vn);
      let t1 = performance.now();
      let entries = rows.map((n) => instanceEntry(n, keys, typeKey, stamp++));
      if (variant === 'pass') {
        await batch.invalidate(entries.map((e) => e.url));
      }
      for (let { url, entry } of entries) {
        await batch.updateEntry(url, entry);
      }
      let t2 = performance.now();
      await batch.done();
      let t3 = performance.now();
      return { setup: t1 - t0, stage: t2 - t1, done: t3 - t2, total: t3 - t0 };
    }

    for (let size of SIZES) {
      test(`S0.1 + S0.2 at ${size} rows`, async function (assert) {
        assert.timeout(15 * 60 * 1000);
        let seedStart = performance.now();
        let { keys, size: shape } = await seed(adapter, size, typeKey);
        out();
        out(
          `==== ${size} rows of one type (${keys} keys, ~${ROWS_PER_KEY} rows per key); seeded in ${f((performance.now() - seedStart) / 1000)} s`,
        );
        out(`row width: ${JSON.stringify(shape)}`);
        let settings = (await adapter.execute(
          `SELECT name, setting FROM pg_settings
          WHERE name IN ('jit', 'fsync', 'synchronous_commit', 'shared_buffers', 'work_mem', 'max_parallel_workers_per_gather', 'server_version')`,
        )) as { name: string; setting: string }[];
        out(
          `postgres: ${settings.map((r) => `${r.name}=${r.setting}`).join(' ')}`,
        );

        // Two warm-up commits: the first builds the realm's generation row and
        // its whole realm_meta summary; after it commits take the scoped path.
        let pick = (i: number) => (i * 104729) % size;
        for (let i = 0; i < 2; i++) {
          await oneCommit([pick(900 + i)], keys, 'patch');
          await oneCommit([pick(950 + i)], keys, 'pass');
        }

        // ---- S0.1: one small commit -----------------------------------------
        out();
        out(
          `S0.1 index commit, ${size} rows (ms over ${COMMITS} commits; each commit a different row)`,
        );
        let rows: (string | number)[][] = [];
        let profiles: Record<string, Statement[][]> = {};
        for (let variant of ['patch', 'pass'] as const) {
          let samples: Awaited<ReturnType<typeof oneCommit>>[] = [];
          profiles[variant] = [];
          for (let i = 0; i < COMMITS; i++) {
            let { result, statements } = await capture.during(() =>
              oneCommit(
                [pick(i + (variant === 'pass' ? 500 : 0))],
                keys,
                variant,
              ),
            );
            samples.push(result);
            profiles[variant].push(statements);
          }
          let col = (k: keyof (typeof samples)[number]) =>
            samples.map((s) => s[k]);
          let stmtCounts = profiles[variant].map((s) => s.length);
          rows.push([
            variant === 'patch'
              ? 'updateEntry+done'
              : 'invalidate+updateEntry+done',
            f(median(col('total'))),
            f(p95(col('total'))),
            f(median(col('setup'))),
            f(median(col('stage'))),
            f(median(col('done'))),
            `${Math.min(...stmtCounts)}-${Math.max(...stmtCounts)}`,
          ]);
        }
        table(
          [
            'one-row commit',
            'median',
            'p95',
            'createBatch',
            'stage',
            'done()',
            'statements',
          ],
          rows,
        );

        for (let variant of ['patch', 'pass'] as const) {
          let runs = profiles[variant];
          let byShape = new Map<
            string,
            { kind: string; n: number; ms: number[] }
          >();
          for (let run of runs) {
            let perRun = new Map<string, number>();
            for (let s of run) {
              let k = shapeOf(s.sql);
              perRun.set(k, (perRun.get(k) ?? 0) + s.ms);
              let e = byShape.get(k) ?? { kind: kindOf(s.sql), n: 0, ms: [] };
              e.n++;
              byShape.set(k, e);
            }
            for (let [k, ms] of perRun) byShape.get(k)!.ms.push(ms);
          }
          let kinds = new Map<string, number>();
          for (let s of runs[0])
            kinds.set(kindOf(s.sql), (kinds.get(kindOf(s.sql)) ?? 0) + 1);
          out();
          out(
            `S0.1 statements of one ${variant} commit, ${size} rows: ${runs[0].length} total, by kind ${JSON.stringify(Object.fromEntries(kinds))}`,
          );
          let ranked = [...byShape.entries()]
            .map(([shape, e]) => ({
              shape,
              kind: e.kind,
              perCommit: e.n / runs.length,
              medianMs: median(e.ms),
              sumMs: e.ms.reduce((a, b) => a + b, 0) / runs.length,
            }))
            .sort((a, b) => b.sumMs - a.sumMs);
          table(
            [
              'statement (head)',
              'kind',
              'per commit',
              'median ms',
              'mean ms/commit',
            ],
            ranked.map((r) => [
              r.shape,
              r.kind,
              f(r.perCommit),
              f(r.medianMs),
              f(r.sumMs),
            ]),
          );
          // The costliest statement in full, with its plan, when it is a read
          // that can be explained outside its transaction.
          let slowest = [...runs[runs.length - 1]].sort(
            (a, b) => b.ms - a.ms,
          )[0];
          if (slowest && size === SIZES[SIZES.length - 1]) {
            out(
              `  costliest statement [${f(slowest.ms)} ms]: ${oneLine(slowest.sql).slice(0, 3000)}`,
            );
            if (
              /^(SELECT|WITH)/i.test(oneLine(slowest.sql)) &&
              !/pg_advisory/i.test(slowest.sql)
            ) {
              let plan = (await adapter.execute(
                `EXPLAIN (ANALYZE, BUFFERS) ${slowest.sql}`,
                { bind: slowest.bind as any },
              )) as { 'QUERY PLAN': string }[];
              for (let line of plan) out(`  plan: ${line['QUERY PLAN']}`);
            }
          }
        }

        // 20 commits back to back, and the same 20 rows in one batch.
        let twenty = Array.from({ length: 20 }, (_, i) => pick(2000 + i));
        let burst: number[] = [];
        let one: number[] = [];
        for (let rep = 0; rep < 5; rep++) {
          let s = performance.now();
          for (let n of twenty) await oneCommit([n], keys, 'patch');
          burst.push(performance.now() - s);
          s = performance.now();
          await oneCommit(twenty, keys, 'patch');
          one.push(performance.now() - s);
        }
        let { statements: batchStatements } = await capture.during(() =>
          oneCommit(twenty, keys, 'patch'),
        );
        out();
        out(`S0.1 twenty rows, ${size} rows (ms, 5 repetitions)`);
        table(
          ['shape', 'median', 'p95', 'per row'],
          [
            [
              '20 commits back to back',
              f(median(burst)),
              f(p95(burst)),
              f(median(burst) / 20),
            ],
            [
              `20 rows in one batch (${batchStatements.length} statements)`,
              f(median(one)),
              f(p95(one)),
              f(median(one) / 20),
            ],
          ],
        );

        // ---- S0.2: the refresh query ---------------------------------------
        let engine = new IndexQueryEngine(adapter, definitionLookup(), vn);
        let key = (i: number) => `k${String(i).padStart(6, '0')}`;
        let fiftyKeys = Array.from({ length: 50 }, (_, i) =>
          key((i * 7) % keys),
        );
        let queries: { name: string; query: Query }[] = [
          {
            name: 'a  eq one key (~20 rows)',
            query: { filter: { on: orderRef, eq: { customerKey: key(7) } } },
          },
          {
            name: 'a  in [1 key]',
            query: { filter: { on: orderRef, in: { customerKey: [key(7)] } } },
          },
          {
            name: 'b  in [50 keys] (~1000 rows)',
            query: { filter: { on: orderRef, in: { customerKey: fiftyKeys } } },
          },
          {
            name: 'b  any of 50 eq',
            query: {
              filter: {
                on: orderRef,
                any: fiftyKeys.map((k) => ({ eq: { customerKey: k } })),
              },
            },
          },
          {
            name: 'c  count of a (page size 1)',
            query: {
              filter: { on: orderRef, in: { customerKey: [key(7)] } },
              page: { size: 1 },
            },
          },
          {
            name: 'c  count of b (page size 1)',
            query: {
              filter: { on: orderRef, in: { customerKey: fiftyKeys } },
              page: { size: 1 },
            },
          },
          {
            name: 'c  count of b (page size 0)',
            query: {
              filter: { on: orderRef, in: { customerKey: fiftyKeys } },
              page: { size: 0 },
            },
          },
          {
            name: 'd  range+sort desc, limit 10',
            query: {
              filter: { on: orderRef, range: { amount: { gte: 1000 } } },
              sort: [{ by: 'amount', on: orderRef, direction: 'desc' }],
              page: { size: 10 },
            },
          },
        ];
        let qrows: (string | number)[][] = [];
        let sqlSeen: { name: string; statements: Statement[] }[] = [];
        for (let { name, query } of queries) {
          for (let w = 0; w < 3; w++)
            await engine.searchCards(new URL(realmURL), query);
          let ms: number[] = [];
          let last: Awaited<ReturnType<typeof engine.searchCards>> | undefined;
          for (let r = 0; r < QUERY_RUNS; r++) {
            let s = performance.now();
            last = await engine.searchCards(new URL(realmURL), query);
            ms.push(performance.now() - s);
          }
          let { statements } = await capture.during(() =>
            engine.searchCards(new URL(realmURL), query),
          );
          sqlSeen.push({ name, statements });
          let bytes = JSON.stringify(last!.cards).length;
          qrows.push([
            name,
            last!.cards.length,
            last!.meta.page.total ?? '',
            f(median(ms)),
            f(p95(ms)),
            statements.length,
            bytes,
            last!.cards.length ? Math.round(bytes / last!.cards.length) : 0,
          ]);
        }
        out();
        out(
          `S0.2 IndexQueryEngine.searchCards, ${size} rows (ms over ${QUERY_RUNS} runs after 3 warm-ups)`,
        );
        table(
          [
            'query',
            'rows',
            'total',
            'median',
            'p95',
            'statements',
            'bytes returned',
            'bytes/row',
          ],
          qrows,
        );

        // The SQL each query issued, once, with the plan Postgres chose for
        // the data statement, at the largest size only.
        if (size === SIZES[SIZES.length - 1]) {
          for (let { name, statements } of sqlSeen) {
            out();
            out(`S0.2 SQL for "${name}":`);
            for (let s of statements) {
              let text = oneLine(s.sql);
              let where = text.indexOf(' WHERE ');
              out(`  [${f(s.ms)} ms] ${text.slice(0, 160)} …`);
              out(`      ${text.slice(where, where + 2400)}`);
            }
            let data = statements.find(
              (s) => !/COUNT\(\*\) AS total/i.test(s.sql),
            );
            if (data) {
              let plan = (await adapter.execute(
                `EXPLAIN (ANALYZE, BUFFERS) ${data.sql}`,
                { bind: data.bind as any },
              )) as { 'QUERY PLAN': string }[];
              for (let line of plan) out(`  plan: ${line['QUERY PLAN']}`);
            }
          }
        }
        assert.ok(true, 'measured');
      });
    }
  });

  // ---- S0.3: what a save costs locally --------------------------------------
  //
  // No rendering stack runs here (no host app, no Chrome prerenderer, no
  // Synapse), so the realm is the real `Realm` with the real worker, queue,
  // index runner and index writer, and two stand-ins: a prerenderer that answers
  // every visit at once with the card's stored attributes as its search doc,
  // and a definition lookup that knows the one card type. The request goes to
  // `realm.handle`, the realm's own request handler, so the realm-server's koa
  // stack, its auth middleware and the network are not in the number.

  const saveRealmURL = 'http://127.0.0.1:4459/s0-save/';
  const personRef = ref(`${saveRealmURL}person`, 'Person');
  const personKey = `${saveRealmURL}person/Person`;
  const fileDefKey = 'https://cardstack.com/base/file-api/FileDef';

  const personDef: Definition = {
    type: 'card-def',
    codeRef: personRef,
    displayName: 'Person',
    fields: { firstName: 'f0', lastName: 'f1' },
    fieldDefs: { f0: primitive(stringRef), f1: primitive(stringRef) },
  } as Definition;

  function personLookup(): DefinitionLookup {
    const lookup = {
      async lookupDefinition(codeRef: ResolvedCodeRef) {
        if (codeRef.name === 'Person') return personDef;
        throw new Error(
          `unexpected definition lookup: ${JSON.stringify(codeRef)}`,
        );
      },
      async lookupDefinitionEntry(codeRef: ResolvedCodeRef) {
        if (codeRef.name === 'Person') {
          return {
            type: 'definition',
            definition: personDef,
            types: [personKey, cardDefKey],
          };
        }
        throw new Error(
          `unexpected definition lookup: ${JSON.stringify(codeRef)}`,
        );
      },
      async lookupCachedDefinition(codeRef: ResolvedCodeRef) {
        return codeRef.name === 'Person' ? personDef : undefined;
      },
      async lookupCachedDefinitionEntry() {
        return { status: 'not-cached' as const };
      },
      async invalidate() {
        return [];
      },
      async clearRealmDefinitions() {},
      async clearAllDefinitions() {},
      registerRealm() {},
      async getCachedDefinitions() {
        return undefined;
      },
      async populateDefinitionCacheEntry() {
        return undefined;
      },
      async getCachedDefinitionsBatch() {
        return {};
      },
      forRealm() {
        return lookup;
      },
    } as unknown as DefinitionLookup;
    return lookup;
  }

  // Answers every visit at once: a card visit gets its stored document back as
  // the serialization and its attributes as the search doc, a file visit gets a
  // plain file extract, and every HTML slot is empty. No template runs, no
  // computed is evaluated, no link is loaded.
  function instantPrerenderer(visits: { count: number }): Prerenderer {
    return {
      async prerenderVisit(
        args: PrerenderVisitArgs,
      ): Promise<RenderVisitResponse> {
        visits.count++;
        let response: RenderVisitResponse = {
          fileExtract: {
            id: args.url,
            nonce: 'n',
            status: 'ready',
            searchDoc: {},
            resource: null,
            deps: [],
            types: [fileDefKey],
          } as any,
          fileRender: {
            isolatedHTML: null,
            headHTML: null,
            atomHTML: null,
            embeddedHTML: null,
            fittedHTML: null,
            iconHTML: null,
            markdown: null,
          },
        };
        let source = args.cardSource?.source;
        if (source) {
          let { data } = JSON.parse(source);
          let id = args.url.replace(/\.json$/, '');
          response.card = {
            serialized: { data: { ...data, id } },
            searchDoc: { ...(data.attributes ?? {}), id },
            displayNames: ['Person'],
            deps: [personRef.module],
            types: [personKey, cardDefKey],
            isolatedHTML: '<div></div>',
            headHTML: null,
            atomHTML: null,
            embeddedHTML: null,
            fittedHTML: null,
            iconHTML: null,
            markdown: null,
          } as any;
        }
        return response;
      },
      async prerenderModule() {
        throw new Error('the save bench renders no modules');
      },
      async runCommand() {
        throw new Error('the save bench runs no commands');
      },
      async releaseBatch() {},
    } as unknown as Prerenderer;
  }

  const SAVES = 10;

  module('S0.3', function (hooks) {
    if (!ENABLED) {
      return;
    }
    let realm: Realm;
    let dbAdapter: PgAdapter;
    let visits = { count: 0 };

    setupDB(hooks, {
      before: async (adapter, publisher, runner) => {
        dbAdapter = adapter;
        let dir = dirSync().name;
        ({ realm } = await createRealm({
          dir,
          realmURL: saveRealmURL,
          permissions: { '*': ['read', 'write'] },
          virtualNetwork: new VirtualNetwork(),
          publisher,
          runner,
          dbAdapter: adapter,
          withWorker: true,
          prerenderer: instantPrerenderer(visits),
          definitionLookup: personLookup(),
          fileSystem: {
            'person.gts': `export class Person {}`,
            'Person/1.json': {
              data: {
                type: 'card',
                attributes: { firstName: 'Mango', lastName: 'Start' },
                meta: {
                  adoptsFrom: { module: rri('../person'), name: 'Person' },
                },
              },
            },
          },
        }));
        await withTimeout(realm.start(), 'the realm to start');
      },
    });

    async function indexedLastName(): Promise<string | undefined> {
      let [row] = (await dbAdapter.execute(
        `SELECT pristine_doc->'attributes'->>'lastName' AS v FROM boxel_index
        WHERE url = $1 AND type = 'instance'`,
        { bind: [`${saveRealmURL}Person/1.json`] },
      )) as { v: string | null }[];
      return row?.v ?? undefined;
    }

    async function waitForIndexed(value: string, since: number) {
      let deadline = since + 120_000;
      while (performance.now() < deadline) {
        if ((await indexedLastName()) === value) {
          return performance.now();
        }
        await new Promise((r) => setTimeout(r, 2));
      }
      throw new Error(`the index did not show ${value} within 2 minutes`);
    }

    test('S0.3 PATCH of a small card', async function (assert) {
      assert.timeout(10 * 60 * 1000);
      let n = 0;
      let rows: (string | number)[][] = [];
      for (let skip of [false, true]) {
        let answered: number[] = [];
        let jobTimes = new Map<string, { wait: number[]; run: number[] }>();
        let indexed: number[] = [];
        for (let i = 0; i < SAVES + 2; i++) {
          let value = `v${++n}`;
          let [{ maxId }] = (await dbAdapter.execute(
            `SELECT COALESCE(MAX(id), 0)::int AS "maxId" FROM jobs`,
          )) as { maxId: number }[];
          let start = performance.now();
          let response = await withTimeout(
            realm.handle(
              new Request(`${saveRealmURL}Person/1`, {
                method: 'PATCH',
                headers: {
                  Accept: SupportedMimeType.CardJson,
                  'Content-Type': SupportedMimeType.CardJson,
                  ...(skip ? { [SKIP_INDEX_WAIT_HEADER]: 'true' } : {}),
                },
                body: JSON.stringify({
                  data: {
                    type: 'card',
                    attributes: { lastName: value },
                    meta: {
                      adoptsFrom: { module: rri('../person'), name: 'Person' },
                    },
                  },
                }),
              }),
            ),
            'the PATCH to answer',
          );
          let answeredAt = performance.now();
          if (!response || response.status !== 200) {
            let body = response ? await response.text() : '(no response)';
            throw new Error(
              `PATCH answered ${response?.status}: ${body.slice(0, 2000)}`,
            );
          }
          await response.text();
          let indexedAt = await waitForIndexed(value, start);
          // Let the pass's tail (its HTML job, the event) finish before the
          // next save, so each save starts from a quiet realm.
          await withTimeout(
            realm.incrementalIndexing() ?? Promise.resolve(),
            'indexing to settle',
          );
          if (i >= 2) {
            answered.push(answeredAt - start);
            indexed.push(indexedAt - start);
            // Where the time between the answer and the index went: each job
            // the save enqueued, from enqueue to claim and from claim to done.
            let jobs = (await dbAdapter.execute(
              `SELECT j.job_type,
                    EXTRACT(EPOCH FROM (r.created_at - j.created_at)) * 1000 AS wait,
                    EXTRACT(EPOCH FROM (COALESCE(r.completed_at, j.finished_at) - r.created_at)) * 1000 AS run
               FROM jobs j JOIN job_reservations r ON r.job_id = j.id
              WHERE j.id > $1`,
              { bind: [maxId] },
            )) as { job_type: string; wait: number; run: number | null }[];
            for (let job of jobs) {
              let t = jobTimes.get(job.job_type) ?? { wait: [], run: [] };
              t.wait.push(Number(job.wait));
              if (job.run != null) t.run.push(Number(job.run));
              jobTimes.set(job.job_type, t);
            }
          }
        }
        rows.push(
          [
            skip ? `with ${SKIP_INDEX_WAIT_HEADER}` : 'without the header',
            'answered',
            f(median(answered)),
            f(p95(answered)),
            f(Math.min(...answered)),
            f(Math.max(...answered)),
          ],
          [
            '',
            'index shows the value',
            f(median(indexed)),
            f(p95(indexed)),
            f(Math.min(...indexed)),
            f(Math.max(...indexed)),
          ],
          ...[...jobTimes].flatMap(([type, t]) => [
            [
              '',
              `${type} job (${t.wait.length}): enqueue to claim`,
              f(median(t.wait)),
              f(p95(t.wait)),
              f(Math.min(...t.wait)),
              f(Math.max(...t.wait)),
            ],
            [
              '',
              `${type} job: claim to done`,
              t.run.length ? f(median(t.run)) : '-',
              t.run.length ? f(p95(t.run)) : '-',
              t.run.length ? f(Math.min(...t.run)) : '-',
              t.run.length ? f(Math.max(...t.run)) : '-',
            ],
          ]),
        );
      }
      out();
      out(
        `S0.3 PATCH of one small card through realm.handle, instant prerenderer (ms over ${SAVES} saves after 2 warm-ups; ${visits.count} prerender visits in all)`,
      );
      table(['request', 'until', 'median', 'p95', 'min', 'max'], rows);
      assert.ok(true, 'measured');
    });
  });

  async function withTimeout<T>(work: Promise<T>, what: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(`timed out after 2 minutes waiting for ${what}`),
              ),
            120_000,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  // How long one refresh search of a rule with no key takes against the number
  // of rows of the type it queries. Such a rule reads the whole type at every
  // refresh, so this decides below what size it may run at the lag it
  // declares. The four shapes are the ones `refreshQuery` builds: a count (no
  // transform, page size 0), every row that matches a filter for a transform,
  // every row of the type, and a sorted page. Rows are seeded at two widths:
  // about 0.3 KB of notes, the size of the demo apps' cards, and about 1.5 KB.
  // Off by default; DERIVED_FIELD_KEYLESS_BENCH=1 runs it.
  module('keyless', function (hooks) {
    const KEYLESS = process.env.DERIVED_FIELD_KEYLESS_BENCH === '1';
    if (!KEYLESS) {
      test('skipped (set DERIVED_FIELD_KEYLESS_BENCH=1 to run the keyless refresh measurement)', function (assert) {
        assert.ok(true);
      });
      return;
    }
    const sizes = (
      process.env.DERIVED_FIELD_KEYLESS_SIZES ?? '100,500,2000,5000,10000'
    )
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => n > 0);
    let adapter: PgAdapter;
    let vn: VirtualNetwork;
    let typeKey: string;

    hooks.before(async function () {
      prepareTestDB();
      adapter = await createTestPgAdapter();
      vn = new VirtualNetwork();
      typeKey = internalKeyFor(orderRef, undefined, vn);
    });

    hooks.after(async function () {
      await adapter.execute(`DELETE FROM boxel_index WHERE realm_url = $1`, {
        bind: [realmURL],
      });
      await closeTestPgAdapter(adapter);
    });

    test('keyless refresh search against rows of the queried type', async function (assert) {
      let engine = new IndexQueryEngine(adapter, definitionLookup(), vn);
      let shapes: { name: string; query: Query }[] = [
        {
          name: 'count, filter',
          query: {
            filter: { on: orderRef, eq: { status: 'open' } },
            page: { size: 0 },
          },
        },
        {
          name: 'rows, filter (1 in 4)',
          query: { filter: { on: orderRef, eq: { status: 'open' } } },
        },
        { name: 'rows, whole type', query: { filter: { type: orderRef } } },
        {
          name: 'sorted page of 20',
          query: {
            filter: { type: orderRef },
            sort: [{ by: 'amount', on: orderRef, direction: 'desc' }],
            page: { size: 20 },
          },
        },
      ];
      let rows: (string | number)[][] = [];
      for (let [width, words] of [
        ['0.3 KB', 8],
        ['1.5 KB', 48],
      ] as const) {
        for (let size of sizes) {
          await seed(adapter, size, typeKey, words);
          let cells: (string | number)[] = [width, size];
          for (let { query } of shapes) {
            for (let w = 0; w < 3; w++) {
              await engine.searchCards(new URL(realmURL), query);
            }
            let ms: number[] = [];
            for (let r = 0; r < QUERY_RUNS; r++) {
              let s = performance.now();
              await engine.searchCards(new URL(realmURL), query);
              ms.push(performance.now() - s);
            }
            cells.push(`${f(median(ms))} / ${f(p95(ms))}`);
          }
          rows.push(cells);
        }
      }
      out();
      out(
        `Keyless refresh: IndexQueryEngine.searchCards, median / p95 ms over ${QUERY_RUNS} runs after 3 warm-ups`,
      );
      table(['row width', 'rows', ...shapes.map((s) => s.name)], rows);
      assert.ok(true, 'measured');
    });
  });
});
