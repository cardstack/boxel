import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';

import {
  IndexWriter,
  VirtualNetwork,
  type DefinitionLookup,
  type Prerenderer,
  type PrerenderVisitArgs,
  type Reader,
  type RenderVisitResponse,
} from '@cardstack/runtime-common';
import { IndexRunner } from '@cardstack/runtime-common/index-runner';
import type {
  CreateIndexVisitProducer,
  IndexVisitInput,
} from '@cardstack/runtime-common/index-runner/index-visit-producer';
import type { PgAdapter } from '@cardstack/postgres';
import {
  closeTestPgAdapter,
  createTestPgAdapter,
  prepareTestDB,
  testRealm,
} from './helpers/index.ts';

module(basename(import.meta.filename), function (hooks) {
  let adapter: PgAdapter;

  hooks.beforeEach(async function () {
    prepareTestDB();
    adapter = await createTestPgAdapter();
  });

  hooks.afterEach(async function () {
    await closeTestPgAdapter(adapter);
  });

  const url = (name: string) => `${testRealm}${name}`;
  const nameOf = (href: string) => href.slice(testRealm.length);

  // A realm whose files can change or disappear while a pass runs. Each file
  // carries a version, served as its last-modified time, so a row says which
  // bytes its visit read. `readOrder` lists every file read, in the order the
  // reads began. A read of a file named in `failing` throws.
  function realm(
    files: Record<string, { version: number; size?: number; content?: string }>,
    { failing = [] }: { failing?: string[] } = {},
  ) {
    let current = new Map(Object.entries(files));
    let readOrder: string[] = [];
    let reader: Reader = {
      async readFile(fileURL: URL, opts) {
        let name = nameOf(fileURL.href);
        readOrder.push(name);
        if (failing.includes(name)) {
          throw new Error(`the realm failed to read ${name}`);
        }
        let file = current.get(name);
        if (!file) {
          opts?.onNoFile?.(404);
          return undefined;
        }
        return {
          content: file.content ?? 'x'.repeat(file.size ?? 10),
          lastModified: file.version,
          path: name,
        };
      },
      async mtimes() {
        return {};
      },
    };
    return {
      reader,
      readOrder,
      write(name: string, version: number) {
        current.set(name, { version });
      },
      remove(name: string) {
        current.delete(name);
      },
    };
  }

  // The record the realm keeps of each file it holds, which it removes when
  // it removes the file.
  async function realmRecords(...names: string[]) {
    await realmRecordsOfSize(undefined, ...names);
  }

  // The same records, each with the content size the realm recorded when it
  // wrote the file.
  async function realmRecordsOfSize(
    size: number | undefined,
    ...names: string[]
  ) {
    for (let name of names) {
      await adapter.execute(
        `INSERT INTO realm_file_meta (realm_url, file_path, created_at, content_size) VALUES ($1, $2, $3, $4)`,
        {
          bind: [testRealm, name, Math.floor(Date.now() / 1000), size ?? null],
        },
      );
    }
  }

  interface Visit {
    jobId: string | undefined;
    name: string;
    version: number | undefined;
    // The name in the realm info the visit was handed.
    realmName: string | undefined;
  }

  // Renders every visit as a plain text file, recording the visit and which
  // version of the file it was handed. `duringVisit` runs inside each visit's
  // render, before it answers.
  function recordingPrerenderer(duringVisit?: (visit: Visit) => Promise<void>) {
    let visits: Visit[] = [];
    let prerenderer = {
      async prerenderVisit(
        args: PrerenderVisitArgs,
      ): Promise<RenderVisitResponse> {
        let visit = {
          jobId: args.jobId,
          name: nameOf(args.url),
          version: args.renderOptions?.fileLastModified,
          realmName: args.cardSource?.realmInfo?.info.name,
        };
        visits.push(visit);
        await duringVisit?.(visit);
        return {
          fileExtract: {
            id: 'extract',
            nonce: 'nonce',
            status: 'ready',
            searchDoc: {},
            resource: null,
            deps: [],
            types: ['https://cardstack.com/base/file-api/FileDef'],
          },
        };
      },
      async releaseBatch() {},
      async prerenderModule() {
        throw new Error('this pass renders no modules');
      },
      async runCommand() {
        throw new Error('this pass runs no commands');
      },
    } as unknown as Prerenderer;
    return { prerenderer, visits };
  }

  // Job ids for passes with no `jobs` row, well clear of the ids the table
  // hands out, and one per pass so no pass reads another's staged rows as its
  // own earlier attempt.
  let jobCounter = 3_000_000;

  function runner(
    reader: Reader,
    prerenderer: Prerenderer,
    opts: {
      visitReadAhead?: number;
      visitReadAheadChars?: number;
      writtenFileRereadDelaysMs?: readonly number[];
      createIndexVisitProducer?: CreateIndexVisitProducer;
      fetch?: typeof globalThis.fetch;
    } = {},
  ) {
    return new IndexRunner({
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
      definitionLookup: {} as DefinitionLookup,
      virtualNetwork: new VirtualNetwork(),
      prerenderer,
      auth: () => 'auth',
      fetch: (async () => {
        throw new Error('this pass fetches nothing');
      }) as unknown as typeof globalThis.fetch,
      realmOwnerUserId: 'test_realm',
      writtenFileRereadDelaysMs: [],
      ...opts,
    });
  }

  async function incremental(
    indexRunner: IndexRunner,
    changes: { name: string; operation?: 'update' | 'delete' }[],
  ) {
    return await IndexRunner.incremental(indexRunner, {
      changes: changes.map(({ name, operation }) => ({
        url: new URL(url(name)),
        operation: operation ?? 'update',
      })),
    });
  }

  async function fileRow(name: string) {
    let [row] = (await adapter.execute(
      `SELECT is_deleted, has_error, last_modified, diagnostics, search_doc FROM boxel_index WHERE url = $1 AND type = 'file'`,
      { bind: [url(name)] },
    )) as {
      is_deleted: boolean | null;
      has_error: boolean | null;
      last_modified: string | null;
      diagnostics: Record<string, any> | null;
      search_doc: Record<string, any> | null;
    }[];
    return row;
  }

  // The furthest file in `names` whose read had begun when each visit
  // rendered, as an index into `names`.
  function furthestReadAtEachVisit(
    names: string[],
    readOrder: string[],
    readsAtVisit: number[],
  ) {
    return readsAtVisit.map((count) =>
      Math.max(...readOrder.slice(0, count).map((name) => names.indexOf(name))),
    );
  }

  // A visit hook that runs `fn` during the first visit of `name` only, so a
  // peer pass the hook starts, which renders through the same prerenderer,
  // does not start another.
  function onceDuringVisitOf(name: string, fn: () => Promise<void>) {
    let ran = false;
    return async (visit: Visit) => {
      if (!ran && visit.name === name) {
        ran = true;
        await fn();
      }
    };
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

  test('reads the next visits while a visit renders', async function (assert) {
    let names = ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt', 'f.txt'];
    await realmRecords(...names);
    let files = realm(
      Object.fromEntries(names.map((n) => [n, { version: 1 }])),
    );
    let readsAtVisit: number[] = [];
    let { prerenderer, visits } = recordingPrerenderer(async () => {
      readsAtVisit.push(files.readOrder.length);
      await settle();
    });

    await incremental(
      runner(files.reader, prerenderer, { visitReadAhead: 2 }),
      names.map((name) => ({ name })),
    );

    assert.deepEqual(
      visits.map(({ name }) => name),
      names,
      'the visits run in the pass order',
    );
    assert.deepEqual(
      furthestReadAtEachVisit(names, files.readOrder, readsAtVisit),
      [2, 3, 4, 5, 5, 5],
      'each visit renders with the next two files already being read',
    );
    assert.deepEqual(
      [...new Set(files.readOrder)],
      names,
      'the reads run in the pass order',
    );
    assert.strictEqual(
      files.readOrder.length,
      names.length,
      'each file is read once',
    );
    let diagnostics = (await fileRow('c.txt'))?.diagnostics;
    let readSteps = diagnostics?.indexVisitReadMs ?? {};
    assert.ok(
      readSteps.readAhead > 0,
      `a file read ahead started its read before its visit asked for it, got ${JSON.stringify(readSteps)}`,
    );
    assert.strictEqual(
      readSteps.readWait,
      0,
      'and its visit did not wait on it',
    );
  });

  test('with read-ahead off, each visit reads its own file', async function (assert) {
    let names = ['a.txt', 'b.txt', 'c.txt', 'd.txt'];
    await realmRecords(...names);
    let files = realm(
      Object.fromEntries(names.map((n) => [n, { version: 1 }])),
    );
    let readsAtVisit: number[] = [];
    let { prerenderer } = recordingPrerenderer(async () => {
      readsAtVisit.push(files.readOrder.length);
      await settle();
    });

    await incremental(
      runner(files.reader, prerenderer, { visitReadAhead: 0 }),
      names.map((name) => ({ name })),
    );

    assert.deepEqual(
      furthestReadAtEachVisit(names, files.readOrder, readsAtVisit),
      [0, 1, 2, 3],
      'no visit reads past the file it renders',
    );
  });

  test('stops reading ahead while the reads it holds reach the content cap, for files with no recorded size', async function (assert) {
    let names = ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt', 'f.txt'];
    await realmRecords(...names);
    let files = realm(
      Object.fromEntries(names.map((n) => [n, { version: 1, size: 100 }])),
    );
    let readsAtVisit: number[] = [];
    let { prerenderer } = recordingPrerenderer(async () => {
      readsAtVisit.push(files.readOrder.length);
      await settle();
    });

    await incremental(
      runner(files.reader, prerenderer, {
        visitReadAhead: 4,
        visitReadAheadChars: 250,
      }),
      names.map((name) => ({ name })),
    );

    let furthest = furthestReadAtEachVisit(
      names,
      files.readOrder,
      readsAtVisit,
    );
    assert.true(
      furthest[1] < 1 + 4,
      `once its finished reads hold the cap, the window stops growing (furthest read at each visit: ${furthest})`,
    );
    assert.strictEqual(
      new Set(files.readOrder).size,
      names.length,
      'every file is still read',
    );
  });

  test('counts the recorded size of a read still in flight against the content cap', async function (assert) {
    let names = ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt', 'f.txt'];
    await realmRecordsOfSize(100, ...names);
    let files = realm(
      Object.fromEntries(names.map((n) => [n, { version: 1, size: 100 }])),
    );
    let readsAtVisit: number[] = [];
    let { prerenderer } = recordingPrerenderer(async () => {
      readsAtVisit.push(files.readOrder.length);
      await settle();
    });

    await incremental(
      runner(files.reader, prerenderer, {
        visitReadAhead: 4,
        visitReadAheadChars: 250,
      }),
      names.map((name) => ({ name })),
    );

    // The window opens with every read in flight. Counting each one's
    // recorded size, the reads for a.txt, b.txt and c.txt reach the cap, and
    // a.txt's visit claiming its read makes room for d.txt. Counting only
    // finished reads, the window would open four wide and reach e.txt.
    assert.strictEqual(
      furthestReadAtEachVisit(names, files.readOrder, readsAtVisit)[0],
      3,
      'the first visit renders with reads begun only up to d.txt',
    );
    assert.strictEqual(
      new Set(files.readOrder).size,
      names.length,
      'every file is still read',
    );
  });

  test('a file whose read ahead throws gets a file-error row, and the rest of the pass indexes', async function (assert) {
    let names = ['a.txt', 'b.txt', 'c.txt', 'd.txt'];
    await realmRecords(...names);
    let files = realm(
      Object.fromEntries(names.map((n) => [n, { version: 1 }])),
      { failing: ['c.txt'] },
    );
    let readsAtVisit: number[] = [];
    let { prerenderer, visits } = recordingPrerenderer(async () => {
      readsAtVisit.push(files.readOrder.length);
    });

    await incremental(
      runner(files.reader, prerenderer, { visitReadAhead: 4 }),
      names.map((name) => ({ name })),
    );

    assert.true(
      furthestReadAtEachVisit(names, files.readOrder, readsAtVisit)[0] >=
        names.indexOf('c.txt'),
      'precondition: c.txt was read ahead of the first visit',
    );
    assert.deepEqual(
      visits.map(({ name }) => name),
      ['a.txt', 'b.txt', 'd.txt'],
      'the files that read render, and the one whose read threw does not',
    );
    let c = await fileRow('c.txt');
    assert.true(Boolean(c?.has_error), 'c.txt has a file-error row');
    for (let name of ['a.txt', 'b.txt', 'd.txt']) {
      let row = await fileRow(name);
      assert.ok(row, `${name} has an index row`);
      assert.false(Boolean(row?.has_error), `${name} has no error`);
      assert.false(Boolean(row?.is_deleted), `${name} is not removed`);
    }
  });

  test('a file a peer changes after it was read ahead is indexed with its new bytes', async function (assert) {
    let names = ['a.txt', 'b.txt', 'c.txt', 'd.txt'];
    await realmRecords(...names);
    let files = realm(
      Object.fromEntries(names.map((n) => [n, { version: 1 }])),
    );
    let peer: IndexRunner | undefined;
    let { prerenderer, visits } = recordingPrerenderer(
      onceDuringVisitOf('a.txt', async () => {
        // By the time the first visit renders, c.txt has been read ahead.
        assert.true(
          files.readOrder.includes('c.txt'),
          'precondition: the pass read c.txt ahead of its visit',
        );
        // A peer writes c.txt, and the write's own pass commits while this
        // pass is still visiting.
        files.write('c.txt', 2);
        await incremental(peer!, [{ name: 'c.txt' }]);
      }),
    );
    peer = runner(files.reader, prerenderer);
    let pass = runner(files.reader, prerenderer, { visitReadAhead: 4 });

    let result = await incremental(
      pass,
      names.map((name) => ({ name })),
    );

    let passVisitsOfC = visits
      .filter(({ name }) => name === 'c.txt')
      .map(({ version }) => version);
    assert.deepEqual(
      passVisitsOfC,
      [2, 1, 2],
      "the peer's pass renders the new bytes; this pass first renders the bytes it read ahead, then re-visits",
    );
    assert.strictEqual(
      result.phaseTimings?.revisitCount,
      1,
      "the commit's validation re-visited the file the peer committed",
    );
    let row = await fileRow('c.txt');
    assert.strictEqual(
      Number(row?.last_modified),
      2,
      'the index holds the new bytes',
    );
    assert.false(Boolean(row?.is_deleted), 'and the row is live');
    assert.strictEqual(
      row?.diagnostics?.validationRound,
      1,
      'written by the validation round',
    );
  });

  test('a file a peer deletes after it was read ahead is indexed as removed', async function (assert) {
    let names = ['a.txt', 'b.txt', 'c.txt', 'd.txt'];
    await realmRecords(...names);
    let files = realm(
      Object.fromEntries(names.map((n) => [n, { version: 1 }])),
    );
    // The file is indexed before the pass that reads it ahead.
    await incremental(
      runner(files.reader, recordingPrerenderer().prerenderer),
      [{ name: 'c.txt' }],
    );

    let peer: IndexRunner | undefined;
    let { prerenderer, visits } = recordingPrerenderer(
      onceDuringVisitOf('a.txt', async () => {
        assert.true(
          files.readOrder.filter((name) => name === 'c.txt').length >= 2,
          'precondition: the pass read c.txt ahead of its visit',
        );
        // A peer removes c.txt and its record, and the removal's own pass
        // commits while this pass is still visiting.
        files.remove('c.txt');
        await adapter.execute(
          `DELETE FROM realm_file_meta WHERE realm_url = $1 AND file_path = $2`,
          { bind: [testRealm, 'c.txt'] },
        );
        await incremental(peer!, [{ name: 'c.txt', operation: 'delete' }]);
      }),
    );
    peer = runner(files.reader, prerenderer);
    let pass = runner(files.reader, prerenderer, { visitReadAhead: 4 });

    let result = await incremental(
      pass,
      names.map((name) => ({ name })),
    );

    assert.deepEqual(
      visits
        .filter(({ name }) => name === 'c.txt')
        .map(({ version }) => version),
      [1],
      'this pass renders the bytes it read ahead, and its re-visit finds no file to render',
    );
    assert.strictEqual(
      result.phaseTimings?.revisitCount,
      1,
      "the commit's validation re-visited the file the peer removed",
    );
    let row = await fileRow('c.txt');
    assert.true(
      Boolean(row?.is_deleted),
      'the index holds the file as removed, not the bytes read before the removal',
    );
  });

  const card = JSON.stringify({
    data: {
      type: 'card',
      attributes: {},
      meta: { adoptsFrom: { module: './pet', name: 'Pet' } },
    },
  });

  test('a pass hands its card visits the realm info it read, and reads it again for the visits a peer’s commit causes', async function (assert) {
    let names = ['a.json', 'b.json'];
    await realmRecords(...names);
    let files = realm(
      Object.fromEntries(names.map((n) => [n, { version: 1, content: card }])),
    );
    let realmName = 'Harbor';
    let fetch = (async () =>
      new Response(
        JSON.stringify({ data: { attributes: { name: realmName } } }),
      )) as unknown as typeof globalThis.fetch;
    let peer: IndexRunner | undefined;
    let { prerenderer, visits } = recordingPrerenderer(
      onceDuringVisitOf('a.json', async () => {
        realmName = 'Airport';
        await incremental(peer!, [{ name: 'b.json' }]);
      }),
    );
    peer = runner(files.reader, prerenderer, { fetch });
    let pass = runner(files.reader, prerenderer, { fetch });

    await incremental(
      pass,
      names.map((name) => ({ name })),
    );

    assert.deepEqual(
      visits.map(({ name, realmName }) => [name, realmName]),
      [
        ['a.json', 'Harbor'],
        ['b.json', 'Airport'],
        ['b.json', 'Harbor'],
        ['b.json', 'Airport'],
      ],
      'the pass’s first visits share one reading, and its re-visit has the current name',
    );
  });

  test('a pass that can’t read the realm info visits its cards without it', async function (assert) {
    await realmRecords('a.json');
    let files = realm({ 'a.json': { version: 1, content: card } });
    let { prerenderer, visits } = recordingPrerenderer();

    await incremental(
      runner(files.reader, prerenderer, {
        fetch: (async () =>
          new Response('unavailable', {
            status: 503,
          })) as unknown as typeof globalThis.fetch,
      }),
      [{ name: 'a.json' }],
    );

    assert.deepEqual(
      visits.map(({ name, realmName }) => [name, realmName]),
      [['a.json', undefined]],
    );
  });

  test('a file read ahead as missing is read afresh at its visit, before the re-read budget decides', async function (assert) {
    // b.txt and c.txt are both written but read as missing when the pass
    // reads them ahead. a.txt's render outlasts the pass's whole re-read
    // budget, and c.txt becomes readable meanwhile. b.txt stays missing, so
    // its visit spends the whole budget before c.txt's visit comes up.
    let names = ['a.txt', 'b.txt', 'c.txt'];
    await realmRecords(...names);
    let files = realm({ 'a.txt': { version: 1 } });
    let { prerenderer, visits } = recordingPrerenderer(
      onceDuringVisitOf('a.txt', async () => {
        assert.deepEqual(
          files.readOrder.filter((name) => name !== 'a.txt').sort(),
          ['b.txt', 'b.txt', 'c.txt', 'c.txt'],
          'precondition: b.txt and c.txt were read ahead, under both URL forms, and found missing, with no re-read yet',
        );
        await new Promise((resolve) => setTimeout(resolve, 50));
        files.write('c.txt', 1);
      }),
    );

    await incremental(
      runner(files.reader, prerenderer, {
        visitReadAhead: 4,
        writtenFileRereadDelaysMs: [5, 5, 5],
      }),
      names.map((name) => ({ name })),
    );

    assert.deepEqual(
      visits.map(({ name }) => name),
      ['a.txt', 'c.txt'],
      'the file readable by its visit is rendered, and the one still missing is not',
    );
    let c = await fileRow('c.txt');
    assert.ok(c, 'c.txt has an index row');
    assert.false(
      Boolean(c?.is_deleted),
      'and it is live, though its read ahead missed and the budget was spent before its visit',
    );
    assert.strictEqual(
      await fileRow('b.txt'),
      undefined,
      'b.txt, still missing once its visit spent the budget, is not indexed',
    );
  });

  test('a pass visits every file with the producer it was made with, and writes what that producer returns', async function (assert) {
    let names = ['a.txt', 'b.txt'];
    await realmRecords(...names);
    let files = realm({ 'a.txt': { version: 7 }, 'b.txt': { version: 9 } });
    // A prerenderer the pass must never reach: every visit goes through the
    // producer below.
    let { prerenderer, visits } = recordingPrerenderer(async ({ name }) => {
      throw new Error(`the prerender server was asked to visit ${name}`);
    });
    let inputs: IndexVisitInput[] = [];
    let createIndexVisitProducer: CreateIndexVisitProducer = (pass) => ({
      kind: 'node',
      version: 'test-producer',
      async produce(input) {
        inputs.push(input);
        assert.ok(pass.batch(), 'the producer can read the pass batch');
        return {
          card: undefined,
          fileExtract: {
            id: input.url.href,
            nonce: 'nonce',
            status: 'ready',
            searchDoc: { producedFrom: input.fileRead.lastModified },
            resource: null,
            deps: [],
            types: ['https://cardstack.com/base/file-api/FileDef'],
          },
          fileRender: undefined,
          pageUnusableError: undefined,
          diagnostics: undefined,
        };
      },
    });

    await incremental(
      runner(files.reader, prerenderer, { createIndexVisitProducer }),
      names.map((name) => ({ name })),
    );

    assert.deepEqual(visits, [], 'no visit reached the prerender server');
    assert.deepEqual(
      inputs.map(({ url: visited, fileRead }) => [
        nameOf(visited.href),
        fileRead.lastModified,
      ]),
      [
        ['a.txt', 7],
        ['b.txt', 9],
      ],
      'the producer visited each file, handed the bytes the pass read',
    );
    assert.strictEqual(
      (await fileRow('a.txt'))?.search_doc?.producedFrom,
      7,
      'a.txt row holds what the producer returned',
    );
    assert.strictEqual(
      (await fileRow('b.txt'))?.search_doc?.producedFrom,
      9,
      'b.txt row holds what the producer returned',
    );
  });
});
