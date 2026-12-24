import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';

import {
  IndexWriter,
  VirtualNetwork,
  type DefinitionLookup,
  type Prerenderer,
  type Reader,
  type RenderVisitResponse,
} from '@cardstack/runtime-common';
import { IndexRunner } from '@cardstack/runtime-common/index-runner';
import {
  WrittenFileRereads,
  type VisitedFileRead,
} from '@cardstack/runtime-common/index-runner/written-file-rereads';
import type { PgAdapter } from '@cardstack/postgres';
import {
  closeTestPgAdapter,
  createTestPgAdapter,
  prepareTestDB,
  testRealm,
} from './helpers/index.ts';

module(basename(import.meta.filename), function () {
  module('an incremental pass', function (hooks) {
    let adapter: PgAdapter;

    hooks.beforeEach(async function () {
      prepareTestDB();
      adapter = await createTestPgAdapter();
    });

    hooks.afterEach(async function () {
      await closeTestPgAdapter(adapter);
    });

    const url = (name: string) => `${testRealm}${name}`;

    // A realm whose reads of a file come back missing (a 404) a set number of
    // times before the file is served, the way a realm-server instance with a
    // stale view of the directory answers until its view catches up. A file
    // given a `status` is answered with that status on every read instead.
    function realmReader(
      files: Record<string, { missFor?: number; status?: number }>,
    ) {
      let reads = new Map<string, number>();
      let reader: Reader = {
        async readFile(fileURL: URL, opts) {
          let count = (reads.get(fileURL.href) ?? 0) + 1;
          reads.set(fileURL.href, count);
          let name = fileURL.href.slice(testRealm.length);
          let file = files[name];
          if (file?.status !== undefined) {
            opts?.onNoFile?.(file.status);
            return undefined;
          }
          if (!file || count <= (file.missFor ?? 0)) {
            opts?.onNoFile?.(404);
            return undefined;
          }
          return {
            content: `the contents of ${name}`,
            lastModified: 1,
            path: name,
          };
        },
        async readStream() {
          return undefined;
        },
        async mtimes() {
          return {};
        },
      };
      return { reader, readsOf: (name: string) => reads.get(url(name)) ?? 0 };
    }

    // Renders every visit as a plain text file.
    const prerenderer = {
      async prerenderVisit(): Promise<RenderVisitResponse> {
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

    // Job ids for passes with no `jobs` row, well clear of the ids the table
    // hands out, and one per pass so no pass reads another's staged rows as
    // its own earlier attempt.
    let jobCounter = 2_000_000;

    async function runIncremental(
      reader: Reader,
      changes: { name: string; operation: 'update' | 'delete' }[],
      writtenFileRereadDelaysMs: readonly number[],
    ) {
      let virtualNetwork = new VirtualNetwork();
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
        definitionLookup: {} as DefinitionLookup,
        virtualNetwork,
        prerenderer,
        auth: () => 'auth',
        fetch: (async () => {
          throw new Error('this pass fetches nothing');
        }) as unknown as typeof globalThis.fetch,
        realmOwnerUserId: 'test_realm',
        writtenFileRereadDelaysMs,
      });
      return await IndexRunner.incremental(runner, {
        changes: changes.map(({ name, operation }) => ({
          url: new URL(url(name)),
          operation,
        })),
      });
    }

    async function fileRow(name: string) {
      let [row] = (await adapter.execute(
        `SELECT is_deleted, diagnostics FROM boxel_index WHERE url = $1 AND type = 'file'`,
        { bind: [url(name)] },
      )) as { is_deleted: boolean | null; diagnostics: Record<string, any> }[];
      return row;
    }

    // The record the realm keeps of a file it created, which it removes when
    // it removes the file.
    async function realmCreatedFile(name: string, { secondsAgo = 0 } = {}) {
      await adapter.execute(
        `INSERT INTO realm_file_meta (realm_url, file_path, created_at) VALUES ($1, $2, $3)`,
        {
          bind: [testRealm, name, Math.floor(Date.now() / 1000) - secondsAgo],
        },
      );
    }

    test('indexes a written file that reads as missing at first', async function (assert) {
      await realmCreatedFile('notes.txt');
      // Each attempt reads the file under both of its URL forms, so two
      // misses are one failed attempt. The pass reads the file ahead of its
      // visit, and the visit reads it again before it waits on a re-read, so
      // four misses take the file to its first re-read.
      let { reader, readsOf } = realmReader({ 'notes.txt': { missFor: 4 } });

      await runIncremental(
        reader,
        [{ name: 'notes.txt', operation: 'update' }],
        [5, 5, 5],
      );

      let row = await fileRow('notes.txt');
      assert.ok(row, 'the file has an index row');
      assert.false(Boolean(row?.is_deleted), 'and the row is live');
      assert.strictEqual(
        readsOf('notes.txt'),
        5,
        'the visit read the file again once it read as missing',
      );
      let read = row?.diagnostics?.indexVisitClientMs?.read;
      let readSteps = row?.diagnostics?.indexVisitReadMs ?? {};
      // The delay runs on the monotonic clock and the span is read off the
      // wall clock in whole milliseconds. Their milliseconds don't start
      // together, so a full 5 ms wait can measure as 4.
      assert.ok(
        readSteps.reread >= 4,
        `the re-read span covers the re-read and its delay, got ${JSON.stringify(readSteps)}`,
      );
      let serialReadSpans =
        readSteps.fileRead +
        readSteps.reread +
        readSteps.createdAt +
        readSteps.parse +
        (readSteps.contentMeta ?? 0);
      assert.ok(
        serialReadSpans <= readSteps.readStage,
        `the read's serial spans (${serialReadSpans}) fit inside readStage (${readSteps.readStage})`,
      );
      assert.ok(
        readSteps.readWait + readSteps.prep <= read,
        `the wait on the read and the prep (${JSON.stringify(readSteps)}) fit inside read (${read})`,
      );
    });

    test('takes a written file that stays missing as removed once the window closes', async function (assert) {
      await realmCreatedFile('notes.txt');
      let { reader, readsOf } = realmReader({});

      await runIncremental(
        reader,
        [{ name: 'notes.txt', operation: 'update' }],
        [20, 20],
      );

      assert.strictEqual(
        await fileRow('notes.txt'),
        undefined,
        'the pass writes no row for a file it never read',
      );
      // Each attempt reads both URL forms: the read ahead of the visit, the
      // visit's own read, then one per delay that still fits in the window.
      let reads = readsOf('notes.txt');
      let rereadWithinWindow = reads >= 6 && reads <= 8;
      assert.true(
        rereadWithinWindow,
        `the file was re-read within the window and then given up on (${reads} reads)`,
      );
    });

    test('re-reads a dependent the realm records, not only the files the job names', async function (assert) {
      // A first pass indexes both files, which records them in the realm's
      // file metadata the way a write does.
      let { reader: first } = realmReader({ 'notes.txt': {}, 'dep.txt': {} });
      await runIncremental(
        first,
        [
          { name: 'notes.txt', operation: 'update' },
          { name: 'dep.txt', operation: 'update' },
        ],
        [],
      );
      await adapter.execute(
        `UPDATE boxel_index SET deps = $1::jsonb WHERE url = $2 AND type = 'file'`,
        { bind: [JSON.stringify([url('notes.txt')]), url('dep.txt')] },
      );

      let { reader, readsOf } = realmReader({
        'notes.txt': {},
        'dep.txt': { missFor: 2 },
      });
      await runIncremental(
        reader,
        [{ name: 'notes.txt', operation: 'update' }],
        [5, 5, 5],
      );

      assert.strictEqual(
        readsOf('dep.txt'),
        3,
        'the dependent the pass fanned out to was read again once it read as missing',
      );
      let row = await fileRow('dep.txt');
      assert.ok(row, 'the dependent keeps its index row');
      assert.false(Boolean(row?.is_deleted), 'and the row is live');
    });

    test('does not wait on a written file the realm has since removed', async function (assert) {
      // The write's pass runs after a later delete removed the file and the
      // realm's record of it.
      let { reader, readsOf } = realmReader({});
      let start = Date.now();

      // Any re-read would hold the pass for a minute.
      await runIncremental(
        reader,
        [{ name: 'notes.txt', operation: 'update' }],
        [60_000],
      );

      assert.true(
        Date.now() - start < 30_000,
        'the pass finishes without sleeping through a re-read delay',
      );
      assert.strictEqual(
        readsOf('notes.txt'),
        4,
        "the read ahead of the visit and the visit's own read, each under both URL forms, and no re-read",
      );
      assert.strictEqual(await fileRow('notes.txt'), undefined);
    });

    test('does not wait on a file the realm created long ago', async function (assert) {
      // A record the file outlived, such as one a removal outside the realm's
      // own delete left behind. A stale view only hides a file created
      // moments ago.
      await realmCreatedFile('notes.txt', { secondsAgo: 60 * 60 });
      let { reader, readsOf } = realmReader({});
      let start = Date.now();

      // Any re-read would hold the pass for a minute.
      await runIncremental(
        reader,
        [{ name: 'notes.txt', operation: 'update' }],
        [60_000],
      );

      assert.true(
        Date.now() - start < 30_000,
        'the pass finishes without sleeping through a re-read delay',
      );
      assert.strictEqual(
        readsOf('notes.txt'),
        4,
        "the read ahead of the visit and the visit's own read, each under both URL forms, and no re-read",
      );
      assert.strictEqual(await fileRow('notes.txt'), undefined);
    });

    test('does not wait on a written file the realm answers with a status other than 404', async function (assert) {
      // An archived realm answers every read with a 403, however often it is
      // asked, whatever its record of the file says.
      await realmCreatedFile('notes.txt');
      let { reader, readsOf } = realmReader({ 'notes.txt': { status: 403 } });
      let start = Date.now();

      // Any re-read would hold the pass for a minute.
      await runIncremental(
        reader,
        [{ name: 'notes.txt', operation: 'update' }],
        [60_000],
      );

      assert.true(
        Date.now() - start < 30_000,
        'the pass finishes without sleeping through a re-read delay',
      );
      assert.strictEqual(
        readsOf('notes.txt'),
        2,
        'one attempt, under both URL forms',
      );
      assert.strictEqual(await fileRow('notes.txt'), undefined);
    });

    test('removes a deleted file without waiting on the re-read window', async function (assert) {
      let { reader: writing } = realmReader({ 'notes.txt': {} });
      await runIncremental(
        writing,
        [{ name: 'notes.txt', operation: 'update' }],
        [],
      );
      let indexed = await fileRow('notes.txt');
      assert.ok(indexed, 'the file is indexed before it is deleted');
      assert.false(Boolean(indexed?.is_deleted), 'and its row is live');

      let { reader: deleted, readsOf } = realmReader({});
      let start = Date.now();
      // Any re-read would hold the pass for a minute.
      await runIncremental(
        deleted,
        [{ name: 'notes.txt', operation: 'delete' }],
        [60_000],
      );

      assert.true(
        Date.now() - start < 30_000,
        'the pass finishes without sleeping through a re-read delay',
      );
      assert.strictEqual(
        readsOf('notes.txt'),
        1,
        'the removal is checked against the realm once',
      );
      let row = await fileRow('notes.txt');
      let live = Boolean(row) && !row?.is_deleted;
      assert.false(live, 'the deleted file no longer has a live index row');
    });
  });

  module('the re-read budget', function () {
    // A sleep that returns at once and records how long each re-read asked
    // to wait, so the test reads how much of the budget each one spent.
    function fakeSleep() {
      let slept: number[] = [];
      return {
        sleep: async (ms: number) => {
          slept.push(ms);
        },
        slept,
      };
    }

    // A read that serves the file, and one the realm answers with a 404.
    const found = (): VisitedFileRead<string> => ({ file: 'file' });
    const notFound = (): VisitedFileRead<string> => ({ missingStatus: 404 });

    // The clock records are aged on, and a record of a file created on it
    // just now.
    const NOW_MS = 1_800_000_000_000;
    const now = () => NOW_MS;
    const recorded = async () => NOW_MS / 1000;

    test('re-reads after each delay until the file is read', async function (assert) {
      let clock = fakeSleep();
      let rereads = new WrittenFileRereads({
        delaysMs: [10, 20, 40],
        sleep: clock.sleep,
        now,
      });
      let reads = 0;
      let result = await rereads.reread(
        async () => (++reads === 2 ? found() : notFound()),
        recorded,
      );
      assert.deepEqual(result, {
        value: 'file',
        rereads: 2,
        waitedMs: 30,
        removed: false,
      });
      assert.deepEqual(clock.slept, [10, 20]);
    });

    test('stops as soon as the realm no longer records the file', async function (assert) {
      let clock = fakeSleep();
      let rereads = new WrittenFileRereads({
        delaysMs: [10, 20, 40],
        sleep: clock.sleep,
        now,
      });
      let checks = 0;
      let result = await rereads.reread(
        async () => notFound(),
        async () => (++checks === 1 ? NOW_MS / 1000 : undefined),
      );
      assert.deepEqual(
        result,
        { value: undefined, rereads: 1, waitedMs: 10, removed: true },
        'the file is re-read once, then reported removed when the record is gone',
      );
      assert.deepEqual(clock.slept, [10]);
    });

    test('is shared by every re-read of the pass', async function (assert) {
      let clock = fakeSleep();
      let rereads = new WrittenFileRereads({
        delaysMs: [10, 20, 40],
        sleep: clock.sleep,
        now,
      });
      let first = await rereads.reread(async () => notFound(), recorded);
      assert.deepEqual(
        first,
        { value: undefined, rereads: 3, waitedMs: 70, removed: false },
        'the first missing file spends the whole budget',
      );
      let second = await rereads.reread(async () => notFound(), recorded);
      assert.deepEqual(
        second,
        { value: undefined, rereads: 0, waitedMs: 0, removed: false },
        'a later file in the pass is not re-read once the budget is spent',
      );
      let third = await rereads.reread(
        async () => notFound(),
        async () => undefined,
      );
      assert.true(
        third.removed,
        'a file the realm removed reads as a removal after the budget is spent too',
      );
      assert.deepEqual(clock.slept, [10, 20, 40]);
    });

    test('a later file re-reads only for what is left of the budget', async function (assert) {
      let clock = fakeSleep();
      let rereads = new WrittenFileRereads({
        delaysMs: [10, 20, 40],
        sleep: clock.sleep,
        now,
      });
      await rereads.reread(async () => found(), recorded);
      let second = await rereads.reread(async () => notFound(), recorded);
      assert.deepEqual(
        clock.slept,
        [10, 10, 20, 30],
        'the second file waits out the rest of the budget and stops when it is spent',
      );
      assert.deepEqual(second, {
        value: undefined,
        rereads: 3,
        waitedMs: 60,
        removed: false,
      });
    });

    test('time the pass spends between re-reads does not count against the budget', async function (assert) {
      // Real timers: a budget measured from the first re-read would have run
      // out during the pause below.
      let rereads = new WrittenFileRereads({ delaysMs: [5, 10], now });
      await rereads.reread(async () => found(), recorded);
      await new Promise((r) => setTimeout(r, 50));
      let reads = 0;
      let later = await rereads.reread(
        async () => (++reads === 2 ? found() : notFound()),
        recorded,
      );
      assert.strictEqual(
        later.value,
        'file',
        'a miss long after the first one is still re-read',
      );
      assert.strictEqual(later.rereads, 2);
    });

    test('takes a miss as a removal when the realm created the file long ago', async function (assert) {
      let clock = fakeSleep();
      let rereads = new WrittenFileRereads({
        delaysMs: [10, 20, 40],
        sleep: clock.sleep,
        now,
      });
      let longAgo = await rereads.reread(
        async () => notFound(),
        async () => NOW_MS / 1000 - 60 * 60,
      );
      assert.deepEqual(
        longAgo,
        { value: undefined, rereads: 0, waitedMs: 0, removed: true },
        'a file created an hour ago is not re-read',
      );
      let reads = 0;
      let recently = await rereads.reread(
        async () => (++reads === 1 ? found() : notFound()),
        async () => NOW_MS / 1000 - 60,
      );
      assert.strictEqual(
        recently.value,
        'file',
        'a file created a minute ago is re-read',
      );
      assert.deepEqual(clock.slept, [10]);
    });

    test('stops at a re-read the realm answers with a status other than 404', async function (assert) {
      let clock = fakeSleep();
      let rereads = new WrittenFileRereads({
        delaysMs: [10, 20, 40],
        sleep: clock.sleep,
        now,
      });
      let reads = 0;
      let result = await rereads.reread(
        async () => (++reads === 2 ? { missingStatus: 403 } : notFound()),
        recorded,
      );
      assert.deepEqual(
        result,
        {
          value: undefined,
          rereads: 2,
          waitedMs: 30,
          removed: false,
          refusedStatus: 403,
        },
        'the re-reads stop at the first answer other than a 404',
      );
      assert.deepEqual(clock.slept, [10, 20]);
    });

    test('does not re-read a file the realm first answers with a status other than 404', async function (assert) {
      let clock = fakeSleep();
      let rereads = new WrittenFileRereads({
        delaysMs: [10, 20, 40],
        sleep: clock.sleep,
        now,
      });
      let logged: string[] = [];
      let reads = 0;
      let value = await rereads.readVisitedFile(
        async (): Promise<VisitedFileRead<string>> => {
          reads++;
          return { missingStatus: 403 };
        },
        {
          recordedCreatedAt: recorded,
          label: 'notes.txt',
          ifMissing: 'indexing it as removed',
          log: {
            info: (m) => logged.push(m),
            warn: (m) => logged.push(m),
          },
        },
      );
      assert.strictEqual(value, undefined);
      assert.strictEqual(reads, 1, 'the file is read once');
      assert.deepEqual(clock.slept, [], 'and nothing is waited on');
      assert.deepEqual(logged, [], 'and nothing is logged');
    });
  });
});
