import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { SuperTest, Test } from 'supertest';
import {
  Batch,
  CachingDefinitionLookup,
  Deferred,
  IndexWriter,
  Worker,
  rri,
  SupportedMimeType,
  type LooseSingleCardDocument,
  type QueuePublisher,
  type Realm,
  type VirtualNetwork,
} from '@cardstack/runtime-common';
import { indexingFanOutLane } from '@cardstack/runtime-common/jobs/indexing';
import { PgQueueRunner, type PgAdapter } from '@cardstack/postgres';
import {
  createJWT,
  getTestPrerenderer,
  realmSecretSeed,
  realmServerTestMatrix,
  setupPermissionedRealmCached,
  testCreatePrerenderAuth,
  testRealmServerMatrixUsername,
  withRealmPath,
  type RealmRequest,
} from './helpers/index.ts';

// A module edit re-indexes every card that depends on the module, which in a
// large realm runs for many minutes. A card save waits for what can move the
// definitions it serializes against, and no longer: the pass's definition
// phase, which runs before the pass is enqueued. The re-indexing of the
// dependents runs in the editing writer's fan-out lane, so neither another
// writer's save nor the editing writer's own next save waits for it.
//
// Each test holds the module's pass in the editing writer's fan-out lane after
// its visits and before its commit, so its dependents' rows are not yet
// re-indexed for as long as the test makes its saves. The held pass keeps a
// worker, and so can the render job it spawns, which waits on its commit, so
// the suite runs two workers beside its own for the saves' passes.

const AUTHOR = '@author:localhost';
const OTHER_WRITER = '@other-writer:localhost';

// How long a save may take while the module's pass is held. A cold card save
// costs a few seconds; a save still pending at this point is waiting on the
// held pass.
const SAVE_BUDGET_MS = 60_000;

// The realm's read-your-writes budget, shortened so a module pass outlives it
// within a test.
const READ_DRAIN_BUDGET_MS = 3_000;

// A request that does not wait on the held pass answers well inside this; one
// that waits out the read budget does not.
const NO_WAIT_CEILING_MS = 2_000;

const studentGts = `
  import { contains, field, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  import { operation } from "@cardstack/base/operations";

  export class Student extends CardDef {
    @field name = contains(StringField);

    @operation static rename = {
      base: 'transform',
      set: { name: 'Renamed' },
    };
  }
`;

// The same card with a field the first version does not declare.
const studentWithGradeGts = `
  import { contains, field, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  import { operation } from "@cardstack/base/operations";

  export class Student extends CardDef {
    @field name = contains(StringField);
    @field grade = contains(StringField);

    @operation static rename = {
      base: 'transform',
      set: { name: 'Renamed' },
    };
  }
`;

// A card type built on Student in a module of its own, which the edit to
// student.gts never touches.
const honorsGts = `
  import { Student } from "./student";

  export class Honors extends Student {}
`;

// A card type with nothing to do with Student, carrying a transform.
const noteGts = `
  import { contains, field, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  import { operation } from "@cardstack/base/operations";

  export class Note extends CardDef {
    @field status = contains(StringField);

    @operation static archive = {
      base: 'transform',
      set: { status: 'archived' },
    };
  }
`;

function honorsDoc(
  attributes: Record<string, string>,
  base = './',
): LooseSingleCardDocument {
  return {
    data: {
      type: 'card',
      attributes,
      meta: { adoptsFrom: { module: rri(`${base}honors`), name: 'Honors' } },
    },
  };
}

function studentDoc(
  attributes: Record<string, string>,
  base = './',
): LooseSingleCardDocument {
  return {
    data: {
      type: 'card',
      attributes,
      meta: { adoptsFrom: { module: rri(`${base}student`), name: 'Student' } },
    },
  };
}

// Holds the commit of every incremental pass published to `lane`, after its
// visits and before `Batch.done` takes the realm's commit lock, until the test
// releases it. Identified from the job row, so it holds the fan-out and
// nothing the writer publishes to their own lane.
function holdPassesBeforeCommit(
  dbAdapter: PgAdapter,
  lane: string,
): { reached: Promise<void>; release: () => void; restore: () => void } {
  let original = Batch.prototype.done;
  let reached = new Deferred<void>();
  let gate = new Deferred<void>();
  Batch.prototype.done = async function (
    this: Batch,
    ...args: Parameters<Batch['done']>
  ) {
    let jobId = (this as unknown as { jobInfo?: { jobId: number } }).jobInfo
      ?.jobId;
    if (jobId !== undefined && jobId > 0) {
      let [row] = (await dbAdapter.execute(
        `SELECT job_type, concurrency_group FROM jobs WHERE id = $1`,
        { bind: [jobId] },
      )) as { job_type: string; concurrency_group: string | null }[];
      if (
        row?.job_type === 'incremental-index' &&
        row.concurrency_group === lane
      ) {
        reached.fulfill();
        await gate.promise;
      }
    }
    return await original.apply(this, args);
  };
  return {
    reached: reached.promise,
    release: () => gate.fulfill(),
    restore: () => {
      Batch.prototype.done = original;
    },
  };
}

async function fanOutJobsIn(
  dbAdapter: PgAdapter,
  lane: string,
): Promise<{ id: number; status: string }[]> {
  return (await dbAdapter.execute(
    `SELECT id, status FROM jobs
      WHERE job_type = 'incremental-index' AND concurrency_group = $1
      ORDER BY id`,
    { bind: [lane] },
  )) as { id: number; status: string }[];
}

module(basename(import.meta.filename), function () {
  module('card saves during a module fan-out', function (hooks) {
    let realmURL = new URL('http://127.0.0.1:4453/module-fan-out/');
    let realm: Realm;
    let request: RealmRequest;
    let dbAdapter: PgAdapter;
    let publisher: QueuePublisher;
    let virtualNetwork: VirtualNetwork;
    let hold: ReturnType<typeof holdPassesBeforeCommit> | undefined;
    let runners: PgQueueRunner[] = [];

    setupPermissionedRealmCached(hooks, {
      mode: 'beforeEach',
      realmURL,
      permissions: {
        '*': ['read'],
        [AUTHOR]: ['read', 'write'],
        [OTHER_WRITER]: ['read', 'write'],
        '@node-test_realm:localhost': ['read', 'realm-owner'],
      },
      fileSystem: {
        'student.gts': studentGts,
        'student-1.json': studentDoc({ name: 'Mango' }),
        'student-2.json': studentDoc({ name: 'Van Gogh' }),
        'student-3.json': studentDoc({ name: 'Ringo' }),
        'honors.gts': honorsGts,
        'honors-1.json': honorsDoc({ name: 'Hassan' }),
        'note.gts': noteGts,
        'note-1.json': {
          data: {
            type: 'card',
            attributes: { status: 'open' },
            meta: { adoptsFrom: { module: rri('./note'), name: 'Note' } },
          },
        },
      },
      readIndexDrainBudgetMs: READ_DRAIN_BUDGET_MS,
      onRealmSetup(args: {
        testRealm: Realm;
        request: SuperTest<Test>;
        dbAdapter: PgAdapter;
        publisher: QueuePublisher;
        virtualNetwork: VirtualNetwork;
      }) {
        realm = args.testRealm;
        request = withRealmPath(args.request, realmURL);
        dbAdapter = args.dbAdapter;
        publisher = args.publisher;
        virtualNetwork = args.virtualNetwork;
      },
    });

    hooks.beforeEach(async function () {
      for (let n of [2, 3]) {
        let runner = new PgQueueRunner({
          adapter: dbAdapter,
          workerId: `module-fan-out-worker-${n}`,
        });
        runners.push(runner);
        let worker = new Worker({
          indexWriter: new IndexWriter(dbAdapter),
          queue: runner,
          dbAdapter,
          queuePublisher: publisher,
          virtualNetwork,
          matrixURL: realmServerTestMatrix.url,
          matrixServerName: 'localhost',
          secretSeed: realmSecretSeed,
          realmServerMatrixUsername: testRealmServerMatrixUsername,
          prerenderer: await getTestPrerenderer(),
          createPrerenderAuth: testCreatePrerenderAuth,
        });
        await worker.run();
      }
    });

    hooks.afterEach(async function () {
      hold?.release();
      hold?.restore();
      hold = undefined;
      // Lets the released pass land before the realm is torn down.
      await realm.incrementalIndexing();
      for (let runner of runners) {
        await runner.destroy();
      }
      runners = [];
    });

    function auth(writer: string) {
      return `Bearer ${createJWT(realm, writer, ['read', 'write'])}`;
    }

    function saveAs(
      writer: string,
      method: 'patch' | 'post',
      path: string,
      doc: LooseSingleCardDocument,
    ): Promise<{ status: number; text: string }> {
      return request[method](path)
        .send(doc as object)
        .set('Accept', 'application/vnd.card+json')
        .set('Authorization', auth(writer))
        .then((response) => response);
    }

    // Resolves with the response, or with `undefined` once the budget
    // passes while the module's pass is still held.
    async function withinBudget<T>(save: Promise<T>): Promise<T | undefined> {
      let timer: NodeJS.Timeout | undefined;
      let outOfBudget = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), SAVE_BUDGET_MS);
      });
      try {
        return await Promise.race([save, outOfBudget]);
      } finally {
        clearTimeout(timer);
      }
    }

    // Makes the module change and waits for its pass in the author's
    // fan-out lane to reach the hold before its commit. The change's own
    // response comes back wrapped, unawaited: whether a source write waits
    // for its pass is not what these tests are about, and one that did would
    // wait out the hold.
    async function startHeldModuleChange(
      change: () => Promise<{ status: number; text: string }>,
    ): Promise<{
      lane: string;
      changed: Promise<{ status: number; text: string }>;
    }> {
      let lane = indexingFanOutLane(realmURL.href, AUTHOR).concurrencyGroup;
      hold = holdPassesBeforeCommit(dbAdapter, lane);
      let changed = change();
      await hold.reached;
      return { lane, changed };
    }

    function writeModule(source: string) {
      return () =>
        request
          .post('/student.gts')
          .set('Accept', 'application/vnd.card+source')
          .set('Authorization', auth(AUTHOR))
          .send(source)
          .then((response) => response);
    }

    // The name and grade the card's stored document holds.
    async function storedFields(
      path: string,
    ): Promise<{ name?: unknown; grade?: unknown }> {
      let response = await request
        .get(path)
        .set('Accept', 'application/vnd.card+source');
      let { name, grade } = JSON.parse(response.text).data.attributes ?? {};
      return { name, grade };
    }

    test("the author's next save neither waits for the fan-out nor misses the module's new field", async function (assert) {
      assert.timeout(240_000);
      let { lane, changed } = await startHeldModuleChange(
        writeModule(studentWithGradeGts),
      );

      let saved = await withinBudget(
        saveAs(
          AUTHOR,
          'patch',
          '/student-1',
          studentDoc({ name: 'Mango', grade: 'A' }, realmURL.href),
        ),
      );
      assert.ok(
        saved,
        `the author's save completed while the module's pass was held (budget ${SAVE_BUDGET_MS} ms)`,
      );
      assert.strictEqual(
        saved?.status,
        200,
        `the author's save succeeded: ${saved?.text}`,
      );
      assert.deepEqual(
        await storedFields('/student-1.json'),
        { name: 'Mango', grade: 'A' },
        'the card was serialized against the new definition, so the new field was stored',
      );
      assert.deepEqual(
        (await fanOutJobsIn(dbAdapter, lane)).map(({ status }) => status),
        ['unfulfilled'],
        "the module's dependents were still waiting to be re-indexed",
      );

      hold!.release();
      assert.strictEqual(
        (await changed).status,
        204,
        'the module write succeeded',
      );
    });

    test("a save after the write path failed to drop the module's definitions still stores the module's new field", async function (assert) {
      assert.timeout(240_000);
      let moduleHref = new URL('student.gts', realmURL).href;
      let originalInvalidate = CachingDefinitionLookup.prototype.invalidate;
      let failedOnce = false;
      CachingDefinitionLookup.prototype.invalidate = async function (
        this: CachingDefinitionLookup,
        moduleURL: string,
      ) {
        if (!failedOnce && moduleURL === moduleHref) {
          failedOnce = true;
          throw new Error('the definition cache could not be reached');
        }
        return await originalInvalidate.call(this, moduleURL);
      };
      try {
        let { lane, changed } = await startHeldModuleChange(
          writeModule(studentWithGradeGts),
        );
        assert.true(
          failedOnce,
          "the write path's drop of the module's definitions failed",
        );

        let saved = await withinBudget(
          saveAs(
            AUTHOR,
            'patch',
            '/student-1',
            studentDoc({ name: 'Mango', grade: 'A' }, realmURL.href),
          ),
        );
        assert.strictEqual(
          saved?.status,
          200,
          `the author's save succeeded while the module's pass was held: ${saved?.text}`,
        );
        assert.deepEqual(
          await storedFields('/student-1.json'),
          { name: 'Mango', grade: 'A' },
          "the pass's definition phase dropped the stale definition, so the new field was stored",
        );
        assert.deepEqual(
          (await fanOutJobsIn(dbAdapter, lane)).map(({ status }) => status),
          ['unfulfilled'],
          "the module's dependents were still waiting to be re-indexed",
        );

        hold!.release();
        assert.strictEqual(
          (await changed).status,
          204,
          'the module write succeeded',
        );
      } finally {
        CachingDefinitionLookup.prototype.invalidate = originalInvalidate;
      }
    });

    test("a save of a card whose type extends the edited one stores the module's new field", async function (assert) {
      assert.timeout(240_000);
      // Caches the subclass's definition under the old Student, so an edit
      // that dropped only student.gts's own definition would leave this one
      // to serialize the save below without the new field.
      let warmed = await saveAs(
        AUTHOR,
        'patch',
        '/honors-1',
        honorsDoc({ name: 'Hassan' }, realmURL.href),
      );
      assert.strictEqual(warmed.status, 200, `warmed: ${warmed.text}`);

      let { lane, changed } = await startHeldModuleChange(
        writeModule(studentWithGradeGts),
      );

      let saved = await withinBudget(
        saveAs(
          AUTHOR,
          'patch',
          '/honors-1',
          honorsDoc({ name: 'Hassan', grade: 'A' }, realmURL.href),
        ),
      );
      assert.ok(
        saved,
        `the save completed while the module's pass was held (budget ${SAVE_BUDGET_MS} ms)`,
      );
      assert.strictEqual(
        saved?.status,
        200,
        `the save succeeded: ${saved?.text}`,
      );
      assert.deepEqual(
        await storedFields('/honors-1.json'),
        { name: 'Hassan', grade: 'A' },
        "the subclass was serialized against its parent's new definition, so the new field was stored",
      );
      assert.deepEqual(
        (await fanOutJobsIn(dbAdapter, lane)).map(({ status }) => status),
        ['unfulfilled'],
        "the module's dependents were still waiting to be re-indexed",
      );

      hold!.release();
      assert.strictEqual(
        (await changed).status,
        204,
        'the module write succeeded',
      );
    });

    test("another writer's save does not wait for the fan-out either", async function (assert) {
      assert.timeout(240_000);
      let { lane, changed } = await startHeldModuleChange(
        writeModule(studentWithGradeGts),
      );

      let saved = await withinBudget(
        saveAs(
          OTHER_WRITER,
          'post',
          '/',
          studentDoc({ name: 'Paper', grade: 'B' }, realmURL.href),
        ),
      );
      assert.ok(
        saved,
        `the other writer's save completed while the module's pass was held (budget ${SAVE_BUDGET_MS} ms)`,
      );
      assert.strictEqual(
        saved?.status,
        201,
        `the other writer's save succeeded: ${saved?.text}`,
      );
      let id: string = JSON.parse(saved!.text).data.id;
      assert.deepEqual(
        await storedFields(`/${id.slice(realmURL.href.length)}.json`),
        { name: 'Paper', grade: 'B' },
        'the card was serialized against the new definition',
      );
      assert.deepEqual(
        (await fanOutJobsIn(dbAdapter, lane)).map(({ status }) => status),
        ['unfulfilled'],
        "the module's dependents were still waiting to be re-indexed",
      );

      hold!.release();
      assert.strictEqual(
        (await changed).status,
        204,
        'the module write succeeded',
      );
    });

    test('a save after a module removal does not stage against the removed definition', async function (assert) {
      assert.timeout(240_000);
      // Caches the module's definition, so a removal that left it in place
      // would let the save below serialize against it.
      let warmed = await saveAs(
        AUTHOR,
        'patch',
        '/student-2',
        studentDoc({ name: 'Van Gogh the second' }, realmURL.href),
      );
      assert.strictEqual(warmed.status, 200, `warmed: ${warmed.text}`);

      let { lane, changed } = await startHeldModuleChange(() =>
        request
          .delete('/student.gts')
          .set('Accept', 'application/vnd.card+source')
          .set('Authorization', auth(AUTHOR))
          .then((response) => response),
      );

      let saved = await withinBudget(
        saveAs(
          AUTHOR,
          'patch',
          '/student-1',
          studentDoc({ name: 'Mango the second' }, realmURL.href),
        ),
      );
      assert.ok(
        saved,
        `the save was answered while the removal's pass was held (budget ${SAVE_BUDGET_MS} ms)`,
      );
      assert.ok(
        saved!.status >= 400,
        `the save was refused, since the type it adopts from is gone: ${saved?.status} ${saved?.text}`,
      );
      assert.deepEqual(
        await storedFields('/student-1.json'),
        { name: 'Mango', grade: undefined },
        'the stored card is untouched',
      );
      assert.deepEqual(
        (await fanOutJobsIn(dbAdapter, lane)).map(({ status }) => status),
        ['unfulfilled'],
        "the module's dependents were still waiting to be re-indexed",
      );

      hold!.release();
      assert.strictEqual(
        (await changed).status,
        204,
        'the module removal succeeded',
      );
    });

    // One `/_atomic` that changes the module and adds a card built on the
    // module's new field, as a deploy pushes them.
    function mixedAtomic(): Promise<{
      status: number;
      text: string;
      body: { errors?: { status: number }[] };
    }> {
      return request
        .post('/_atomic')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Authorization', auth(AUTHOR))
        .send(
          JSON.stringify({
            'atomic:operations': [
              {
                op: 'update',
                href: './student.gts',
                data: {
                  type: 'source',
                  attributes: { content: studentWithGradeGts },
                  meta: {},
                },
              },
              {
                op: 'add',
                href: './student-4.json',
                data: studentDoc({ name: 'Paloma', grade: 'B' }, realmURL.href)
                  .data,
              },
            ],
          }),
        )
        .then((response) => response);
    }

    test("a batch writing a module and a card of its new definition lands whole and answers before the module's fan-out", async function (assert) {
      assert.timeout(240_000);
      let { lane, changed } = await startHeldModuleChange(mixedAtomic);

      let answered = await withinBudget(changed);
      assert.ok(
        answered,
        `the batch answered while its module's pass was held (budget ${SAVE_BUDGET_MS} ms)`,
      );
      assert.strictEqual(
        answered?.status,
        201,
        `the batch succeeded: ${answered?.text}`,
      );
      assert.deepEqual(
        await storedFields('/student-4.json'),
        { name: 'Paloma', grade: 'B' },
        "the batch's card was written with the module, serialized against its new definition",
      );
      assert.deepEqual(
        (await fanOutJobsIn(dbAdapter, lane)).map(({ status }) => status),
        ['unfulfilled'],
        "the batch's one index pass was still held",
      );

      let retried = await withinBudget(mixedAtomic());
      assert.strictEqual(
        retried?.status,
        201,
        `a retry of the same batch succeeds rather than refusing its add of a card that now exists: ${retried?.text}`,
      );

      let conflicting = await request
        .post('/_atomic')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Authorization', auth(OTHER_WRITER))
        .send(
          JSON.stringify({
            'atomic:operations': [
              {
                op: 'add',
                href: './student-4.json',
                data: studentDoc(
                  { name: 'Somebody else', grade: 'C' },
                  realmURL.href,
                ).data,
              },
            ],
          }),
        );
      assert.strictEqual(
        conflicting.status,
        409,
        'an add of different content to a card that exists is still refused',
      );
      assert.deepEqual(
        await storedFields('/student-4.json'),
        { name: 'Paloma', grade: 'B' },
        'and leaves the card as it was',
      );
    });

    test('an add of a stored card is refused when the batch changes the module the card would serialize against', async function (assert) {
      assert.timeout(240_000);
      let response = await request
        .post('/_atomic')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Authorization', auth(AUTHOR))
        .send(
          JSON.stringify({
            'atomic:operations': [
              {
                op: 'update',
                href: './student.gts',
                data: {
                  type: 'source',
                  attributes: { content: studentWithGradeGts },
                  meta: {},
                },
              },
              {
                op: 'add',
                href: './student-1.json',
                data: studentDoc({ name: 'Mango', grade: 'A' }, realmURL.href)
                  .data,
              },
            ],
          }),
        );
      assert.strictEqual(
        response.status,
        409,
        `the add of a card whose new definition keeps a field the stored card lacks is refused: ${response.text}`,
      );
      assert.deepEqual(
        await storedFields('/student-1.json'),
        { name: 'Mango', grade: undefined },
        'the stored card is untouched',
      );
    });

    test('a batch refused for a card it cannot serialize still indexes the module it wrote', async function (assert) {
      assert.timeout(240_000);
      let [{ max: baseline }] = (await dbAdapter.execute(
        `SELECT COALESCE(MAX(id), 0) AS max FROM jobs`,
      )) as { max: number }[];
      let response = await request
        .post('/_atomic')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Authorization', auth(AUTHOR))
        .send(
          JSON.stringify({
            'atomic:operations': [
              {
                op: 'update',
                href: './student.gts',
                data: {
                  type: 'source',
                  attributes: { content: studentWithGradeGts },
                  meta: {},
                },
              },
              {
                op: 'add',
                href: './nobody.json',
                data: {
                  type: 'card',
                  attributes: {},
                  meta: {
                    adoptsFrom: {
                      module: `${realmURL.href}missing`,
                      name: 'Missing',
                    },
                  },
                },
              },
            ],
          }),
        );
      assert.strictEqual(
        Math.floor(response.status / 100),
        4,
        `the batch is refused for the card whose type can't load: ${response.status} ${response.text}`,
      );
      await realm.incrementalIndexing();
      let passes = (await dbAdapter.execute(
        `SELECT status FROM jobs
          WHERE job_type = 'incremental-index' AND id > $1
            AND args::text LIKE '%student.gts%'`,
        { bind: [baseline] },
      )) as { status: string }[];
      assert.deepEqual(
        passes.map(({ status }) => status),
        ['resolved'],
        'the module the batch wrote before the refusal was indexed',
      );
    });

    test("a batch whose write path failed to drop its module's definitions still stores the card's new field", async function (assert) {
      assert.timeout(240_000);
      let moduleHref = new URL('student.gts', realmURL).href;
      let originalInvalidate = CachingDefinitionLookup.prototype.invalidate;
      let failedOnce = false;
      CachingDefinitionLookup.prototype.invalidate = async function (
        this: CachingDefinitionLookup,
        moduleURL: string,
      ) {
        if (!failedOnce && moduleURL === moduleHref) {
          failedOnce = true;
          throw new Error('the definition cache could not be reached');
        }
        return await originalInvalidate.call(this, moduleURL);
      };
      try {
        // Caches Student's definition, so a batch that serialized against
        // the cached one would store the card without the new field.
        let warmed = await saveAs(
          AUTHOR,
          'patch',
          '/student-2',
          studentDoc({ name: 'Van Gogh' }, realmURL.href),
        );
        assert.strictEqual(warmed.status, 200, `warmed: ${warmed.text}`);

        let response = await mixedAtomic();
        assert.true(
          failedOnce,
          "the write path's drop of the module's definitions failed",
        );
        assert.strictEqual(
          response.status,
          201,
          `the batch succeeded: ${response.text}`,
        );
        assert.deepEqual(
          await storedFields('/student-4.json'),
          { name: 'Paloma', grade: 'B' },
          'the card was serialized against the new definition',
        );
      } finally {
        CachingDefinitionLookup.prototype.invalidate = originalInvalidate;
      }
    });

    async function timed<T>(
      work: Promise<T>,
    ): Promise<{ result: T; elapsedMs: number }> {
      let startedAt = Date.now();
      let result = await work;
      return { result, elapsedMs: Date.now() - startedAt };
    }

    test("the author's card reads stop waiting for the fan-out once it has outlived the read budget", async function (assert) {
      assert.timeout(240_000);
      let { changed } = await startHeldModuleChange(
        writeModule(studentWithGradeGts),
      );
      // Past the budget from when the pass started.
      await new Promise((resolve) =>
        setTimeout(resolve, READ_DRAIN_BUDGET_MS + 500),
      );

      for (let attempt of [1, 2]) {
        let { result, elapsedMs } = await timed(
          request
            .get('/student-1')
            .set('Accept', 'application/vnd.card+json')
            .set('Authorization', auth(AUTHOR))
            .then((response) => response),
        );
        assert.strictEqual(result.status, 200, `read ${attempt} succeeded`);
        assert.ok(
          elapsedMs < NO_WAIT_CEILING_MS,
          `read ${attempt} answered without waiting on the held pass (${elapsedMs} ms)`,
        );
      }

      hold!.release();
      assert.strictEqual(
        (await changed).status,
        204,
        'the module write succeeded',
      );
    });

    test('a conditional write of a card the fan-out re-renders is not refused while the fan-out runs', async function (assert) {
      assert.timeout(240_000);
      let read = await request
        .get('/student-2')
        .set('Accept', 'application/vnd.card+json')
        .set('Authorization', auth(OTHER_WRITER));
      let etag = read.get('etag') ?? '';
      assert.ok(etag, 'the read hands out a validator');

      let { lane, changed } = await startHeldModuleChange(
        writeModule(studentWithGradeGts),
      );

      let saved = await withinBudget(
        request
          .patch('/student-2')
          .send(studentDoc({ name: 'Van Gogh the third' }, realmURL.href))
          .set('Accept', 'application/vnd.card+json')
          .set('Authorization', auth(OTHER_WRITER))
          .set('If-Match', etag)
          .then((response) => response),
      );
      assert.strictEqual(
        saved?.status,
        200,
        `the conditional write succeeded: ${saved?.text}`,
      );
      assert.deepEqual(
        (await fanOutJobsIn(dbAdapter, lane)).map(({ status }) => status),
        ['unfulfilled'],
        "the module's dependents were still waiting to be re-indexed",
      );

      hold!.release();
      assert.strictEqual(
        (await changed).status,
        204,
        'the module write succeeded',
      );
    });

    test('a transform of a card built on another module does not wait for the fan-out', async function (assert) {
      assert.timeout(240_000);
      let { lane, changed } = await startHeldModuleChange(
        writeModule(studentWithGradeGts),
      );

      let transformed = await withinBudget(
        request
          .post('/_operations')
          .set('Accept', SupportedMimeType.BoxelOperations)
          .set('Content-Type', SupportedMimeType.BoxelOperations)
          .set('Authorization', auth(OTHER_WRITER))
          .send(
            JSON.stringify({
              'boxel:operations': [
                { op: 'invoke', 'boxel:name': 'archive', href: '/note-1' },
              ],
            }),
          )
          .then((response) => response),
      );
      assert.ok(
        transformed,
        `the transform answered while the module's pass was held (budget ${SAVE_BUDGET_MS} ms)`,
      );
      assert.strictEqual(
        transformed?.status,
        200,
        `the transform succeeded: ${transformed?.text}`,
      );
      let stored = JSON.parse(
        (
          await request
            .get('/note-1.json')
            .set('Accept', 'application/vnd.card+source')
        ).text,
      );
      assert.strictEqual(
        stored.data.attributes.status,
        'archived',
        'the transform landed',
      );
      assert.deepEqual(
        (await fanOutJobsIn(dbAdapter, lane)).map(({ status }) => status),
        ['unfulfilled'],
        "the module's dependents were still waiting to be re-indexed",
      );

      hold!.release();
      assert.strictEqual(
        (await changed).status,
        204,
        'the module write succeeded',
      );
    });

    test("a transform of a card built on the module being re-indexed waits for the module's pass", async function (assert) {
      assert.timeout(240_000);
      let { changed } = await startHeldModuleChange(
        writeModule(studentWithGradeGts),
      );

      let transformed = request
        .post('/_operations')
        .set('Accept', SupportedMimeType.BoxelOperations)
        .set('Content-Type', SupportedMimeType.BoxelOperations)
        .set('Authorization', auth(OTHER_WRITER))
        .send(
          JSON.stringify({
            'boxel:operations': [
              { op: 'invoke', 'boxel:name': 'rename', href: '/student-1' },
            ],
          }),
        )
        .then((response) => response);
      // Longer than the read budget, so a transform that waited only as long
      // as a read does would have answered by now.
      let waitedMs = READ_DRAIN_BUDGET_MS + NO_WAIT_CEILING_MS;
      let early = await Promise.race([
        transformed,
        new Promise<undefined>((resolve) =>
          setTimeout(() => resolve(undefined), waitedMs),
        ),
      ]);
      assert.strictEqual(
        early,
        undefined,
        `the transform had not answered after ${waitedMs} ms with the pass over its card's module held`,
      );

      hold!.release();
      let response = await transformed;
      assert.strictEqual(
        response.status,
        200,
        `the transform succeeded once the pass landed: ${response.text}`,
      );
      assert.strictEqual(
        (await storedFields('/student-1.json')).name,
        'Renamed',
        'the transform landed',
      );
      assert.strictEqual(
        (await changed).status,
        204,
        'the module write succeeded',
      );
    });

    test("the index reports answer within the read budget during the author's fan-out and say indexing is pending", async function (assert) {
      assert.timeout(240_000);
      let { changed } = await startHeldModuleChange(
        writeModule(studentWithGradeGts),
      );

      for (let path of [
        '/_indexing-errors',
        '/_publishability',
        `/_dependencies?url=${encodeURIComponent(`${realmURL.href}student-1`)}`,
      ]) {
        let { result, elapsedMs } = await timed(
          request
            .get(path)
            .set('Accept', SupportedMimeType.JSONAPI)
            .set('Authorization', auth(AUTHOR))
            .then((response) => response),
        );
        assert.strictEqual(
          result.status,
          200,
          `${path} answered: ${result.text}`,
        );
        assert.ok(
          elapsedMs < READ_DRAIN_BUDGET_MS + NO_WAIT_CEILING_MS,
          `${path} answered within the read budget (${elapsedMs} ms)`,
        );
        assert.true(
          JSON.parse(result.text).meta?.indexPending,
          `${path} says indexing is still pending`,
        );
        if (path === '/_publishability') {
          let { publishable, warningTypes } = JSON.parse(result.text).data
            .attributes;
          assert.false(
            publishable,
            'a publishability report answered mid-pass is not publishable',
          );
          assert.deepEqual(warningTypes, ['index-pending'], 'and says why');
        }
      }

      hold!.release();
      assert.strictEqual(
        (await changed).status,
        204,
        'the module write succeeded',
      );
      await realm.incrementalIndexing();
      let settled = await request
        .get('/_indexing-errors')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Authorization', auth(AUTHOR));
      assert.strictEqual(
        JSON.parse(settled.text).meta?.indexPending,
        undefined,
        'once the pass lands, the report no longer says indexing is pending',
      );
    });
  });
});
