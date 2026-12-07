import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { SuperTest, Test } from 'supertest';
import {
  rri,
  type LooseSingleCardDocument,
  type Realm,
} from '@cardstack/runtime-common';
import { indexingFanOutLane } from '@cardstack/runtime-common/jobs/indexing';
import { JobClaimHold } from '@cardstack/runtime-common/jobs/claim-hold';
import type { PgAdapter } from '@cardstack/postgres';
import {
  createJWT,
  setupPermissionedRealmCached,
  waitUntil,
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
// Each test holds the editing writer's fan-out lane with a claim hold taken
// before the edit, so the module's pass is still queued — its dependents not
// yet re-indexed — for as long as the test makes its saves. A held pass keeps
// no worker, so the suite's own worker is free for the saves' passes.

const AUTHOR = '@author:localhost';
const OTHER_WRITER = '@other-writer:localhost';

// How long a save may take while the module's pass is held. A cold card save
// costs a few seconds; a save still pending at this point is waiting on the
// held pass.
const SAVE_BUDGET_MS = 60_000;

const studentGts = `
  import { contains, field, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";

  export class Student extends CardDef {
    @field name = contains(StringField);
  }
`;

// The same card with a field the first version does not declare.
const studentWithGradeGts = `
  import { contains, field, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";

  export class Student extends CardDef {
    @field name = contains(StringField);
    @field grade = contains(StringField);
  }
`;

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
    let hold: JobClaimHold | undefined;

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
      },
      onRealmSetup(args: {
        testRealm: Realm;
        request: SuperTest<Test>;
        dbAdapter: PgAdapter;
      }) {
        realm = args.testRealm;
        request = withRealmPath(args.request, realmURL);
        dbAdapter = args.dbAdapter;
      },
    });

    hooks.afterEach(async function () {
      await hold?.release();
      hold = undefined;
      // Lets the released pass land before the realm is torn down.
      await realm.incrementalIndexing();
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

    // Holds the author's fan-out lane, then makes the module change and
    // waits for its pass to be queued there. The change's own response
    // comes back wrapped, unawaited: whether a source write waits for its
    // pass is not what these tests are about, and one that did would wait
    // out the hold.
    async function startHeldModuleChange(
      change: (lane: string) => Promise<{ status: number; text: string }>,
    ): Promise<{
      lane: string;
      changed: Promise<{ status: number; text: string }>;
    }> {
      let lane = indexingFanOutLane(realmURL.href, AUTHOR).concurrencyGroup;
      hold = await JobClaimHold.acquire(dbAdapter, lane, 10 * 60_000);
      let changed = change(lane);
      await waitUntil(
        async () => (await fanOutJobsIn(dbAdapter, lane)).length > 0,
        { timeout: 30_000, timeoutMessage: `no pass was queued in ${lane}` },
      );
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

      await hold!.release();
      hold = undefined;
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

      await hold!.release();
      hold = undefined;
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

      await hold!.release();
      hold = undefined;
      assert.strictEqual(
        (await changed).status,
        204,
        'the module removal succeeded',
      );
    });
  });
});
