import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';

import {
  IndexWriter,
  param,
  rri,
  VirtualNetwork,
  type DefinitionLookup,
  type Diagnostics,
  type LooseSingleCardDocument,
  type Prerenderer,
  type Reader,
  type SerializedError,
  type SingleCardDocument,
} from '@cardstack/runtime-common';
import { IndexRunner } from '@cardstack/runtime-common/index-runner';
import type { IndexVisitProducer } from '@cardstack/runtime-common/index-runner/index-visit-producer';
import type { PgAdapter } from '@cardstack/postgres';
import { markFailedIndexEntry } from '../lib/mark-failed-index-entry.ts';
import {
  closeTestPgAdapter,
  createTestPgAdapter,
  prepareTestDB,
  testRealm,
} from './helpers/index.ts';

const HOST_GENERATION = 4;
const FAILURE: SerializedError = {
  message: 'the visit failed',
  status: 500,
  additionalErrors: null,
};

// Which indexer visits a pass's files: the browser, or a version of the Node
// indexer.
type Indexer = { browser: number } | { node: string };

// What a visit comes to. `withheld` is a failure the visit marks as the
// environment's rather than the file's, so the rows keep what they had.
// `throws` is a producer that gives no result at all, and `unusable` one whose
// result can't be turned into rows.
type Outcome = 'indexed' | 'failed' | 'withheld' | 'throws' | 'unusable';

type Stamp = {
  host_shell_generation: number | null;
  indexer_version: string | null;
};

module(basename(import.meta.filename), function (hooks) {
  let adapter: PgAdapter;
  let files: Map<string, LooseSingleCardDocument>;
  let unreadable: Set<string>;
  // The cards whose content a card's own content is computed from.
  let reads: Map<string, string[]>;
  let reported: { status: string; indexerVersion: unknown }[];
  // Job ids for passes with no `jobs` row, well clear of the ids the table
  // hands out, and one per pass so no pass reads another's staged rows as its
  // own earlier attempt.
  let jobCounter = 3_500_000;

  hooks.beforeEach(async function () {
    prepareTestDB();
    adapter = await createTestPgAdapter();
    files = new Map();
    unreadable = new Set();
    reads = new Map();
    reported = [];
  });

  hooks.afterEach(async function () {
    await closeTestPgAdapter(adapter);
  });

  function writeCard(name: string, title: string, friend?: string) {
    files.set(name, {
      data: {
        type: 'card',
        attributes: { title },
        ...(friend
          ? { relationships: { friend: { links: { self: `./${friend}` } } } }
          : {}),
        meta: {
          adoptsFrom: {
            module: rri('@cardstack/base/card-api'),
            name: 'CardDef',
          },
        },
      },
    } as LooseSingleCardDocument);
  }

  const reader: Reader = {
    async readFile(url: URL) {
      let name = url.href.slice(testRealm.length);
      if (unreadable.has(name)) {
        throw new Error(`the realm failed to read ${name}`);
      }
      let doc = files.get(name);
      return doc
        ? { content: JSON.stringify(doc), lastModified: 1, path: name }
        : undefined;
    },
    async readStream() {
      return undefined;
    },
    async mtimes() {
      return {};
    },
  };

  function producer(indexer: Indexer, outcome: Outcome): IndexVisitProducer {
    // The Node visits report a host generation too, as they do in a pass that
    // renders a file's HTML in a tab beside its Node visit.
    let diagnostics: Diagnostics = {
      warmedHostShellGeneration:
        'browser' in indexer ? indexer.browser : HOST_GENERATION,
      ...(outcome === 'withheld'
        ? { gatewayFailure: ['instance', 'file'] }
        : {}),
    };
    return {
      ...('browser' in indexer
        ? { kind: 'browser', version: null }
        : { kind: 'node', version: indexer.node }),
      async produce({ url, fileRead }) {
        if (outcome === 'throws') {
          throw new Error('the producer gave no result');
        }
        let noHTML = {
          isolatedHTML: null,
          headHTML: null,
          atomHTML: null,
          embeddedHTML: null,
          fittedHTML: null,
          iconHTML: null,
          markdown: null,
        };
        let extract = { id: url.href, nonce: '', deps: [] };
        if (outcome !== 'indexed') {
          return {
            card: {
              ...noHTML,
              serialized: null,
              searchDoc: null,
              displayNames: null,
              deps: [],
              types: null,
              error: {
                type: 'instance-error',
                error:
                  outcome === 'unusable'
                    ? (undefined as unknown as SerializedError)
                    : { ...FAILURE },
              },
            },
            fileExtract: {
              ...extract,
              status: 'error',
              searchDoc: null,
              error: { type: 'file-error', error: { ...FAILURE } },
            },
            fileRender: undefined,
            pageUnusableError: undefined,
            diagnostics,
          };
        }
        let resource = fileRead.parsedCardResource!;
        let title = resource.attributes?.title;
        return {
          card: {
            ...noHTML,
            serialized: {
              data: { ...structuredClone(resource), id: url.href },
            } as SingleCardDocument,
            searchDoc: { title },
            displayNames: ['Card'],
            deps: reads.get(url.href.slice(testRealm.length)) ?? [],
            types: ['@cardstack/base/card-api/CardDef'],
          },
          fileExtract: {
            ...extract,
            status: 'ready',
            searchDoc: { title },
            resource: {
              id: rri(url.href),
              type: 'file-meta',
              attributes: { title },
              meta: {
                adoptsFrom: {
                  module: rri('@cardstack/base/file-api'),
                  name: 'FileDef',
                },
              },
            },
            types: ['@cardstack/base/file-api/FileDef'],
          },
          fileRender: undefined,
          pageUnusableError: undefined,
          diagnostics,
        } as Awaited<ReturnType<IndexVisitProducer['produce']>>;
      },
    };
  }

  async function index(
    names: string[],
    indexer: Indexer,
    outcome: Outcome = 'indexed',
  ) {
    let runner = new IndexRunner({
      realmURL: new URL(testRealm),
      jobInfo: {
        jobId: jobCounter++,
        reservationId: 1,
        priority: 0,
        queueWaitMs: null,
        concurrencyGroup: null,
        laneFamily: null,
      },
      reader,
      indexWriter: new IndexWriter(adapter),
      definitionLookup: {
        getCachedDefinitionsBatch: async () => ({}),
      } as unknown as DefinitionLookup,
      virtualNetwork: new VirtualNetwork(),
      prerenderer: { async releaseBatch() {} } as unknown as Prerenderer,
      auth: () => 'auth',
      // A failed visit reads the realm's visibility, to look its modules up in
      // the definition cache.
      fetch: (async () =>
        Response.json({
          data: { attributes: { visibility: 'public' } },
        })) as unknown as typeof globalThis.fetch,
      realmOwnerUserId: 'test_realm',
      writtenFileRereadDelaysMs: [],
      createIndexVisitProducer: () => producer(indexer, outcome),
      reportStatus: (args, status) => {
        reported.push({ status, indexerVersion: args?.indexerVersion });
      },
    });
    await IndexRunner.incremental(runner, {
      changes: names.map((name) => ({
        url: new URL(`${testRealm}${name}`),
        operation: 'update',
      })),
    });
  }

  async function rowsOf(name: string) {
    let rows = (await adapter.execute(
      `SELECT type, host_shell_generation, indexer_version, has_error,
              error_doc->>'message' AS message, search_doc->>'title' AS title,
              generation
       FROM boxel_index WHERE url = $1 ORDER BY type`,
      { bind: [`${testRealm}${name}`] },
    )) as {
      type: 'file' | 'instance';
      host_shell_generation: number | null;
      indexer_version: string | null;
      has_error: boolean;
      message: string | null;
      title: string | null;
      generation: number;
    }[];
    return rows;
  }

  // Both rows of a card's file: a card is indexed as a card and as a file.
  async function assertRows(
    assert: Assert,
    name: string,
    expected: {
      host_shell_generation: number | null;
      indexer_version: string | null;
      has_error: boolean;
      title: string | null;
    },
    message: string,
  ) {
    assert.deepEqual(
      (await rowsOf(name)).map(
        ({ generation: _generation, message: _message, ...row }) => row,
      ),
      [
        { type: 'file', ...expected },
        { type: 'instance', ...expected },
      ],
      message,
    );
  }

  // Both rows publish the error `FAILURE`. The message shows that the visit's own
  // error was recorded, not one the pass hit while handling it.
  async function assertErrorRows(
    assert: Assert,
    name: string,
    stamp: Stamp,
    message: string,
  ) {
    assert.deepEqual(
      (await rowsOf(name)).map(
        ({
          type,
          has_error,
          message,
          host_shell_generation,
          indexer_version,
        }) => ({
          type,
          has_error,
          message,
          host_shell_generation,
          indexer_version,
        }),
      ),
      (['file', 'instance'] as const).map((type) => ({
        type,
        has_error: true,
        message: FAILURE.message,
        ...stamp,
      })),
      message,
    );
  }

  const byBrowser = {
    host_shell_generation: HOST_GENERATION,
    indexer_version: null,
  };
  const byNode = (version: string) => ({
    host_shell_generation: null,
    indexer_version: version,
  });

  for (let { by, indexer, stamp } of [
    {
      by: 'the browser',
      indexer: { browser: HOST_GENERATION },
      stamp: byBrowser,
    },
    { by: 'Node', indexer: { node: 'v1' }, stamp: byNode('v1') },
  ] as const) {
    test(`the rows ${by} makes say so`, async function (assert) {
      writeCard('mango.json', 'Mango');
      await index(['mango.json'], indexer);
      await assertRows(
        assert,
        'mango.json',
        { ...stamp, has_error: false, title: 'Mango' },
        'the card row and the file row carry the same stamp',
      );
    });

    test(`an error row says ${by} made it`, async function (assert) {
      writeCard('mango.json', 'Mango');
      await index(['mango.json'], indexer, 'failed');
      await assertErrorRows(
        assert,
        'mango.json',
        stamp,
        'the card row and the file row carry the same stamp',
      );
    });
  }

  for (let { from, to, first, second, before, after } of [
    {
      from: 'Node',
      to: 'the browser',
      first: { node: 'v1' },
      second: { browser: HOST_GENERATION },
      before: byNode('v1'),
      after: byBrowser,
    },
    {
      from: 'the browser',
      to: 'Node',
      first: { browser: HOST_GENERATION },
      second: { node: 'v1' },
      before: byBrowser,
      after: byNode('v1'),
    },
    {
      from: 'one version of Node',
      to: 'another',
      first: { node: 'v2' },
      second: { node: 'v1' },
      before: byNode('v2'),
      after: byNode('v1'),
    },
  ] as {
    from: string;
    to: string;
    first: Indexer;
    second: Indexer;
    before: Stamp;
    after: Stamp;
  }[]) {
    module(`a row ${from} made, visited by ${to}`, function (hooks) {
      hooks.beforeEach(async function () {
        writeCard('mango.json', 'Mango');
        await index(['mango.json'], first);
        writeCard('mango.json', 'Mango II');
      });

      test('takes the stamp of the visit that replaced it', async function (assert) {
        await index(['mango.json'], second);
        await assertRows(
          assert,
          'mango.json',
          { ...after, has_error: false, title: 'Mango II' },
          'the rows hold the new content and its stamp',
        );
      });

      test('takes the stamp of a visit whose error it publishes', async function (assert) {
        await index(['mango.json'], second, 'failed');
        await assertErrorRows(
          assert,
          'mango.json',
          after,
          'the error is that visit’s work, though the rest of the row is carried forward',
        );
      });

      test('keeps its stamp when the visit’s failure is withheld', async function (assert) {
        await index(['mango.json'], second, 'withheld');
        await assertRows(
          assert,
          'mango.json',
          { ...before, has_error: false, title: 'Mango' },
          'the rows still hold the earlier content, so they keep its stamp',
        );
      });
    });
  }

  test('a visit that threw is recorded under the version that threw', async function (assert) {
    writeCard('mango.json', 'Mango');
    await index(['mango.json'], { node: 'v1' });
    await index(['mango.json'], { node: 'v2' }, 'throws');
    assert.deepEqual(
      (await rowsOf('mango.json')).map(({ has_error, indexer_version }) => ({
        has_error,
        indexer_version,
      })),
      [
        { has_error: true, indexer_version: 'v2' },
        { has_error: true, indexer_version: 'v2' },
      ],
    );
  });

  test('a visit whose result can’t be turned into rows is recorded under the version that made it', async function (assert) {
    writeCard('mango.json', 'Mango');
    await index(['mango.json'], { node: 'v1' });
    await index(['mango.json'], { node: 'v2' }, 'unusable');
    assert.deepEqual(
      (await rowsOf('mango.json')).map(
        ({ has_error, message, indexer_version }) => ({
          has_error,
          message,
          indexer_version,
        }),
      ),
      ['file', 'instance'].map(() => ({
        has_error: true,
        message: 'ErrorEntry missing error payload',
        indexer_version: 'v2',
      })),
    );
  });

  test('a pass that fails before its first visit records its files under no version', async function (assert) {
    writeCard('mango.json', 'Mango');
    writeCard('van-gogh.json', 'Van Gogh');
    await index(['mango.json', 'van-gogh.json'], { node: 'v1' });

    // The scan that orders a pass's visits, which only this phase runs.
    let execute = adapter.execute.bind(adapter);
    adapter.execute = async (sql, opts) => {
      if (sql.includes('PARTITION BY url, type ORDER BY source_priority')) {
        throw new Error('the visits could not be ordered');
      }
      return await execute(sql, opts);
    };
    try {
      await assert.rejects(
        index(['mango.json', 'van-gogh.json'], { node: 'v2' }),
        /the visits could not be ordered/,
      );
    } finally {
      adapter.execute = execute;
    }

    for (let name of ['mango.json', 'van-gogh.json']) {
      assert.deepEqual(
        (await rowsOf(name)).map(({ has_error, message, indexer_version }) => ({
          has_error,
          message,
          indexer_version,
        })),
        ['file', 'instance'].map(() => ({
          has_error: true,
          message: 'the visits could not be ordered',
          indexer_version: null,
        })),
        name,
      );
    }
  });

  test('a worker reports the version behind the card whose rows it is writing', async function (assert) {
    writeCard('mango.json', 'Mango');
    await index(['mango.json'], { node: 'v1' });
    await index(['mango.json'], { browser: HOST_GENERATION });
    assert.deepEqual(
      reported,
      [
        { status: 'start', indexerVersion: 'v1' },
        { status: 'finish', indexerVersion: 'v1' },
        { status: 'start', indexerVersion: null },
        { status: 'finish', indexerVersion: null },
      ],
      'so an error recorded for a worker that died there can carry it',
    );
  });

  for (let version of ['v2', null]) {
    test(`the error of a worker that died on a card visited by ${version ? 'Node' : 'the browser'} names ${version ? 'its version' : 'no version'}`, async function (assert) {
      writeCard('mango.json', 'Mango');
      writeCard('van-gogh.json', 'Van Gogh');
      reads.set('van-gogh.json', [`${testRealm}mango.json`]);
      await index(['mango.json', 'van-gogh.json'], { node: 'v1' });

      await markFailedIndexEntry(adapter, {
        url: `${testRealm}mango.json`,
        realm: testRealm,
        message: 'the worker died',
        deps: [],
        indexerVersion: version,
      });

      let card = async (name: string) => {
        let row = (await rowsOf(name)).find(({ type }) => type === 'instance')!;
        return { message: row.message, indexer_version: row.indexer_version };
      };
      assert.deepEqual(await card('mango.json'), {
        message: 'the worker died',
        indexer_version: version,
      });
      assert.deepEqual(
        await card('van-gogh.json'),
        { message: 'the worker died', indexer_version: null },
        'a card that depends on it got no visit of its own',
      );
    });
  }

  test('a file that could not be read is recorded under no version, since nothing visited it', async function (assert) {
    writeCard('mango.json', 'Mango');
    await index(['mango.json'], { node: 'v1' });
    unreadable.add('mango.json');
    await index(['mango.json'], { node: 'v2' });
    assert.deepEqual(
      (await rowsOf('mango.json')).map(({ has_error, indexer_version }) => ({
        has_error,
        indexer_version,
      })),
      [
        { has_error: true, indexer_version: null },
        { has_error: true, indexer_version: null },
      ],
    );
  });

  test('a row stamped only to render its HTML again keeps its version', async function (assert) {
    writeCard('mango.json', 'Mango');
    writeCard('van-gogh.json', 'Van Gogh', 'mango');
    await index(['mango.json', 'van-gogh.json'], { node: 'v1' });
    let [, before] = await rowsOf('van-gogh.json');

    await index(['mango.json'], { node: 'v2' });

    let [, linked] = await rowsOf('mango.json');
    assert.strictEqual(linked.indexer_version, 'v2');
    let [, linking] = await rowsOf('van-gogh.json');
    assert.ok(
      linking.generation > before.generation,
      'the linking card was stamped by the second pass',
    );
    assert.strictEqual(
      linking.indexer_version,
      'v1',
      'and still names the version that computed it',
    );
  });

  module('finding the rows another version computed', function (hooks) {
    // The one spelling of "differs" the index can serve: a btree can't walk
    // `<>`.
    const staleRows = (version: string) => [
      `SELECT url FROM boxel_index WHERE realm_url = `,
      param(testRealm),
      ` AND (indexer_version < `,
      param(version),
      ` OR indexer_version > `,
      param(version),
      `) AND is_deleted IS NOT TRUE ORDER BY url`,
    ];

    hooks.beforeEach(async function () {
      for (let [name, version, isDeleted] of [
        ['lower', 'aaaa', false],
        ['current', 'bbbb', false],
        ['higher', 'cccc', null],
        ['deleted', 'aaaa', true],
        ['browser', null, false],
      ] as const) {
        await adapter.execute(
          `INSERT INTO boxel_index (url, file_alias, type, generation, realm_url, indexer_version, is_deleted)
           VALUES ($1, $2, 'instance', 1, $3, $4, $5)`,
          {
            bind: [
              `${testRealm}${name}.json`,
              `${testRealm}${name}`,
              testRealm,
              version,
              isDeleted,
            ],
          },
        );
      }
    });

    test('returns every live Node row of another version, and no browser row', async function (assert) {
      let rows = await adapter.withConnection(
        async (query) => await query(staleRows('bbbb')),
      );
      assert.deepEqual(
        rows.map(({ url }) => url),
        [`${testRealm}higher.json`, `${testRealm}lower.json`],
      );
    });

    // Among enough current rows that reading them all costs more than walking
    // the index, as in any realm worth repairing.
    test('walks the index to the rows it returns', async function (assert) {
      await adapter.execute(
        `INSERT INTO boxel_index (url, file_alias, type, generation, realm_url, indexer_version)
         SELECT $1 || n || '.json', $1 || n, 'instance', 1, $1, 'bbbb'
         FROM generate_series(1, 5000) AS n`,
        { bind: [testRealm] },
      );
      await adapter.execute('ANALYZE boxel_index');
      let plan = await adapter.withConnection(async (query) =>
        JSON.stringify(
          await query(['EXPLAIN (FORMAT JSON) ', ...staleRows('bbbb')]),
        ),
      );
      assert.ok(
        plan.includes('boxel_index_indexer_version_index'),
        `the plan uses the index; got: ${plan}`,
      );
      for (let range of ['<', '>']) {
        assert.ok(
          new RegExp(
            `"Index Cond":"[^"]*indexer_version\\)::text ${range} `,
          ).test(plan),
          `the index bounds "${range}" rather than filtering on it; got: ${plan}`,
        );
      }
    });
  });
});
