import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { SuperTest, Test } from 'supertest';
import {
  Deferred,
  IndexWriter,
  Worker,
  type ModulePrerenderArgs,
  type ModuleRenderResponse,
  type Prerenderer,
  type PrerenderVisitArgs,
  type QueuePublisher,
  type Realm,
  type ReleaseBatchArgs,
  type RenderVisitResponse,
  type RunCommandArgs,
  type RunCommandResponse,
  type VirtualNetwork,
} from '@cardstack/runtime-common';
import {
  enableIndexPassHandoff,
  observeIndexPassHandoffs,
  shouldHandOff,
  type HandoffComparison,
} from '@cardstack/runtime-common/index-runner/pass-handoff';
import { PgQueueRunner, type PgAdapter } from '@cardstack/postgres';
import {
  createJWT,
  getTestPrerenderer,
  realmSecretSeed,
  realmServerTestMatrix,
  setupPermissionedRealmCached,
  testCreatePrerenderAuth,
  testRealmServerMatrixUsername,
  waitUntil,
  withRealmPath,
  type RealmRequest,
} from './helpers/index.ts';
import { testRowParity } from './helpers/row-parity.ts';

// One writer saves a module while the index pass for their earlier save — of
// that module, or of another module the same cards read — is running. The running pass hands its
// work to the pass queued behind it and stops, rather than finishing against
// code that is already out of date for the queued pass to redo.

const WRITER = '@writer:localhost';
const PERSON_COUNT = 6;

function personGts(version: string) {
  return `
    import { contains, field, CardDef, Component } from "@cardstack/base/card-api";
    import StringField from "@cardstack/base/string";
    import { bxl, jq } from "@cardstack/bxl";
    import { versionLabel } from "./label";

    export class Person extends CardDef {
      @field name = contains(StringField);
      @field version = contains(StringField, {
        computeVia: bxl.with({ versionLabel })(jq\`versionLabel + " ${version}"\`),
      });
      static isolated = class Isolated extends Component<typeof this> {
        <template><p class="person">{{@model.name}} {{@model.version}}</p></template>
      };
    }
  `;
}

// A module every person's computed field reads, so a change to it re-indexes
// the same cards a change to the person module does.
function labelTs(label: string) {
  return `import { jq } from "@cardstack/bxl";
export const versionLabel = jq\`def versionLabel: "${label}";\`;
`;
}

const petGts = `
  import { contains, field, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";

  export class Pet extends CardDef {
    @field name = contains(StringField);
  }
`;

// The same card with a field the first version does not declare.
const petWithBreedGts = `
  import { contains, field, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";

  export class Pet extends CardDef {
    @field name = contains(StringField);
    @field breed = contains(StringField);
  }
`;

function cardDoc(module: string, name: string, attributes: object) {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes,
      meta: { adoptsFrom: { module, name } },
    },
  });
}

// The test prerenderer, able to hold one index pass partway through its
// visits. Once armed, the first queue job to make an index visit is the held
// job, or the job `armFor` names: its first visit runs, and its second waits
// until the test releases it.
class HoldingPrerenderer implements Prerenderer {
  #inner: Promise<Prerenderer> | undefined;
  #armed = false;
  #heldJob: string | undefined;
  #holding = new Deferred<number>();
  #gate = new Deferred<void>();
  indexVisits = new Map<string, number>();

  #prerenderer(): Promise<Prerenderer> {
    return (this.#inner ??= getTestPrerenderer());
  }

  arm(): Promise<number> {
    this.#armed = true;
    this.#heldJob = undefined;
    this.#holding = new Deferred<number>();
    this.#gate = new Deferred<void>();
    this.indexVisits.clear();
    return this.#holding.promise;
  }

  // Releases the job held now, and holds the job `jobId` next, keeping the
  // visit counts so far.
  armFor(jobId: number): Promise<number> {
    this.#gate.fulfill();
    this.#armed = true;
    this.#heldJob = String(jobId);
    this.#holding = new Deferred<number>();
    this.#gate = new Deferred<void>();
    return this.#holding.promise;
  }

  release() {
    this.#gate.fulfill();
  }

  // Index visits the queue job `jobId` made.
  visitsOf(jobId: number): number {
    return this.indexVisits.get(String(jobId)) ?? 0;
  }

  async prerenderVisit(args: PrerenderVisitArgs): Promise<RenderVisitResponse> {
    let jobId = args.jobId?.split('.')[0];
    if (jobId && args.visitType === 'index') {
      let count = (this.indexVisits.get(jobId) ?? 0) + 1;
      this.indexVisits.set(jobId, count);
      if (this.#armed && this.#heldJob === undefined) {
        this.#heldJob = jobId;
      }
      if (this.#armed && this.#heldJob === jobId && count === 2) {
        this.#holding.fulfill(Number(jobId));
        await this.#gate.promise;
      }
    }
    return await (await this.#prerenderer()).prerenderVisit(args);
  }

  async prerenderModule(
    args: ModulePrerenderArgs,
  ): Promise<ModuleRenderResponse> {
    return await (await this.#prerenderer()).prerenderModule(args);
  }

  async runCommand(args: RunCommandArgs): Promise<RunCommandResponse> {
    return await (await this.#prerenderer()).runCommand(args);
  }

  async releaseBatch(args: ReleaseBatchArgs): Promise<void> {
    await (await this.#prerenderer()).releaseBatch?.(args);
  }
}

interface JobRow {
  id: number;
  status: string;
  concurrency_group: string;
  args: {
    changes: { url: string }[];
    coalescedCallers: unknown[];
    receivedHandOff?: boolean;
  };
  result: Record<string, unknown> | null;
}

async function jobRow(dbAdapter: PgAdapter, id: number): Promise<JobRow> {
  let [row] = (await dbAdapter.execute(
    `SELECT id, status, concurrency_group, args, result FROM jobs WHERE id = $1`,
    { bind: [id] },
  )) as unknown as JobRow[];
  return { ...row, id: Number(row.id) };
}

// The pending incremental pass queued behind `runningJobId` in its lane.
async function queuedBehind(
  dbAdapter: PgAdapter,
  runningJobId: number,
): Promise<JobRow | undefined> {
  let running = await jobRow(dbAdapter, runningJobId);
  let [row] = (await dbAdapter.execute(
    `SELECT id, status, concurrency_group, args, result FROM jobs
      WHERE job_type = 'incremental-index' AND status = 'unfulfilled'
        AND concurrency_group = $1 AND id > $2
      ORDER BY id LIMIT 1`,
    { bind: [running.concurrency_group, runningJobId] },
  )) as unknown as JobRow[];
  return row ? { ...row, id: Number(row.id) } : undefined;
}

async function currentGeneration(
  dbAdapter: PgAdapter,
  realmURL: URL,
): Promise<number> {
  let [row] = (await dbAdapter.execute(
    `SELECT current_generation FROM realm_generations WHERE realm_url = $1`,
    { bind: [realmURL.href] },
  )) as { current_generation: number | string }[];
  return Number(row?.current_generation ?? 0);
}

async function commitsAfter(
  dbAdapter: PgAdapter,
  realmURL: URL,
  generation: number,
): Promise<number> {
  let [row] = (await dbAdapter.execute(
    `SELECT count(*)::int AS n FROM realm_index_commits
      WHERE realm_url = $1 AND generation > $2`,
    { bind: [realmURL.href, generation] },
  )) as { n: number }[];
  return row?.n ?? 0;
}

function succeeded(status: number): boolean {
  return status >= 200 ? status < 300 : false;
}

async function personVersions(
  dbAdapter: PgAdapter,
  realmURL: URL,
): Promise<Record<string, unknown>> {
  let rows = (await dbAdapter.execute(
    `SELECT url, search_doc->>'version' AS version FROM boxel_index
      WHERE realm_url = $1 AND type = 'instance' AND url LIKE $2
      ORDER BY url`,
    { bind: [realmURL.href, `${realmURL.href}person-%`] },
  )) as { url: string; version: string | null }[];
  return Object.fromEntries(
    rows.map(({ url, version }) => [url.replace(realmURL.href, ''), version]),
  );
}

module(basename(import.meta.filename), function () {
  module('shouldHandOff', function () {
    test('hands off when the queued pass covers everything the running pass visits', function (assert) {
      assert.true(
        shouldHandOff({
          visits: ['a', 'b', 'c', 'd'],
          remaining: 2,
          reach: new Set(['a', 'b', 'c', 'd', 'e']),
        }),
      );
    });

    test('hands off when what the queued pass would add is less than what the running pass has left', function (assert) {
      assert.true(
        shouldHandOff({
          visits: ['a', 'b', 'c', 'd'],
          remaining: 2,
          reach: new Set(['b', 'c', 'd']),
        }),
        'one uncovered visit costs less than the two it saves',
      );
      assert.false(
        shouldHandOff({
          visits: ['a', 'b', 'c', 'd'],
          remaining: 2,
          reach: new Set(['c', 'd']),
        }),
        'two uncovered visits cost as much as the two it saves',
      );
    });

    test('does not hand off a pass with nothing left to visit', function (assert) {
      assert.false(
        shouldHandOff({
          visits: ['a'],
          remaining: 0,
          reach: new Set(['a']),
        }),
      );
    });

    test('does not hand off to a queued pass unrelated to the running one', function (assert) {
      assert.false(
        shouldHandOff({
          visits: ['a', 'b', 'c'],
          remaining: 3,
          reach: new Set(['x']),
        }),
      );
    });

    test("does not hand off to a queued pass more than twice the running pass's size", function (assert) {
      assert.false(
        shouldHandOff({
          visits: ['card'],
          remaining: 1,
          reach: new Set(['card', 'module', 'other-1', 'other-2']),
        }),
        'a one-card save is not made to wait for every card built on the module it adopts from',
      );
      assert.true(
        shouldHandOff({
          visits: ['a', 'b'],
          remaining: 1,
          reach: new Set(['a', 'b', 'c', 'd']),
        }),
        'a queued pass that adds as many visits as the running pass has is taken',
      );
    });
  });

  module('a running pass and the pass queued behind it', function (hooks) {
    let realmURL = new URL('http://127.0.0.1:4452/index-pass-handoff/');
    let prerenderer = new HoldingPrerenderer();
    let realm: Realm;
    let request: RealmRequest;
    let dbAdapter: PgAdapter;
    let publisher: QueuePublisher;
    let virtualNetwork: VirtualNetwork;

    let fileSystem: Record<string, string> = {
      'person.gts': personGts('v1'),
      'label.ts': labelTs('L1'),
      'pet.gts': petGts,
      'pet-1.json': cardDoc('./pet', 'Pet', { name: 'Biscuit' }),
    };
    for (let n = 1; n <= PERSON_COUNT; n++) {
      fileSystem[`person-${n}.json`] = cardDoc('./person', 'Person', {
        name: `Person ${n}`,
      });
    }

    setupPermissionedRealmCached(hooks, {
      mode: 'beforeEach',
      realmURL,
      permissions: {
        '*': ['read'],
        [WRITER]: ['read', 'write'],
        '@node-test_realm:localhost': ['read', 'realm-owner'],
      },
      prerenderer,
      fileSystem,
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

    testRowParity(() => ({ realm, dbAdapter }));

    // A second worker, so the render job the held pass spawns and the queued
    // pass don't wait on each other for a worker.
    module('with two workers', function (hooks) {
      let runner: PgQueueRunner | undefined;
      let comparisons: HandoffComparison[] = [];
      // The jobs whose passes watched their lane for a pass to hand off to.
      let watching: number[] = [];

      hooks.beforeEach(async function () {
        enableIndexPassHandoff(true);
        comparisons = [];
        watching = [];
        observeIndexPassHandoffs({
          watching: (jobId) => watching.push(jobId),
          compared: (comparison) => comparisons.push(comparison),
        });
        runner = new PgQueueRunner({
          adapter: dbAdapter,
          workerId: 'index-pass-handoff-worker-2',
        });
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
          prerenderer,
          createPrerenderAuth: testCreatePrerenderAuth,
        });
        await worker.run();
      });

      hooks.afterEach(async function () {
        prerenderer.release();
        await runner?.destroy();
        runner = undefined;
        observeIndexPassHandoffs(undefined);
        enableIndexPassHandoff(false);
      });

      function write(path: string, source: string) {
        return request
          .post(path)
          .set('Accept', 'application/vnd.card+source')
          .set('Content-Type', 'text/plain;charset=UTF-8')
          .set(
            'Authorization',
            `Bearer ${createJWT(realm, WRITER, ['read', 'write'])}`,
          )
          .send(source)
          .then((response) => response);
      }

      // Holds the pass of a save of person.gts at its second visit, makes the
      // second save `save` while it is held, and checks that the held pass
      // handed its work to the pass that save queued: it stopped within one
      // visit without committing, the queued pass re-indexed every person
      // against the newest code (`expectedVersion`), both saves' callers
      // settled with it, and the realm moved by that one commit.
      async function assertSecondSaveTakesOver(
        assert: Assert,
        save: () => ReturnType<typeof write>,
        expectedVersion: string,
      ) {
        assert.timeout(240_000);
        let generationBefore = await currentGeneration(dbAdapter, realmURL);
        let holding = prerenderer.arm();
        let firstWrite = write('/person.gts', personGts('v2'));
        let runningJobId = await holding;

        let secondWrite = save();
        let queued = await waitUntil(
          async () => await queuedBehind(dbAdapter, runningJobId),
          {
            timeout: 30_000,
            timeoutMessage: 'the second write queued a pass behind the first',
          },
        );
        let queuedJobId = queued!.id;

        // The handoff may already have happened by the time the queued pass is
        // first read, so wait for the mark it leaves rather than for a change.
        await waitUntil(
          async () =>
            (await jobRow(dbAdapter, queuedJobId)).args.receivedHandOff ===
            true,
          {
            timeout: 30_000,
            timeoutMessage:
              'the running pass handed its work to the queued pass',
          },
        );
        prerenderer.release();

        let [first, second] = await Promise.all([firstWrite, secondWrite]);
        assert.true(
          succeeded(first.status),
          `the first write succeeded: ${first.status} ${first.text}`,
        );
        assert.true(
          succeeded(second.status),
          `the second write succeeded: ${second.status} ${second.text}`,
        );
        // Settles once every write's pass has landed, the handed-off one's
        // through the pass it was handed to.
        await realm.incrementalIndexing();

        let running = await jobRow(dbAdapter, runningJobId);
        assert.strictEqual(
          running.status,
          'resolved',
          'the running pass ended',
        );
        assert.deepEqual(
          running.result,
          { handedOffTo: queuedJobId },
          'the running pass ended by handing its work to the queued pass',
        );
        // The held visit is the second. The visit loop starts the render after
        // a visit before finishing it, so the pass stops having started at
        // most that one more.
        assert.true(
          prerenderer.visitsOf(runningJobId) <= 3,
          `the running pass stopped at the visit boundary after the handoff (${prerenderer.visitsOf(runningJobId)} index visits)`,
        );

        let taken = await jobRow(dbAdapter, queuedJobId);
        assert.strictEqual(taken.status, 'resolved', 'the queued pass ran');
        let invalidations = (taken.result?.invalidations ?? []) as string[];
        for (let n = 1; n <= PERSON_COUNT; n++) {
          assert.true(
            invalidations.includes(`${realmURL.href}person-${n}.json`),
            `the queued pass visited person-${n}`,
          );
        }
        assert.strictEqual(
          taken.args.coalescedCallers.length,
          2,
          "the queued pass carries both writes' callers",
        );

        let versions = await personVersions(dbAdapter, realmURL);
        for (let n = 1; n <= PERSON_COUNT; n++) {
          assert.strictEqual(
            versions[`person-${n}.json`],
            expectedVersion,
            `person-${n} is indexed against the newest code`,
          );
        }

        assert.strictEqual(
          await currentGeneration(dbAdapter, realmURL),
          generationBefore + 1,
          'only the queued pass committed a generation',
        );
        assert.strictEqual(
          await commitsAfter(dbAdapter, realmURL, generationBefore),
          1,
          'the commit ledger records only the queued pass',
        );
      }

      test('a second save of the module a running pass indexes stops that pass and re-indexes against the new code', async function (assert) {
        // The running pass was given person.gts already. The second save
        // wrote new bytes to it, so it queues a pass of its own rather than
        // being settled by a pass that read the old ones.
        await assertSecondSaveTakesOver(
          assert,
          () => write('/person.gts', personGts('v3')),
          'L1 v3',
        );
      });

      test("a save of another module the running pass's cards read stops that pass and re-indexes against the new code", async function (assert) {
        // label.ts is a file the running pass was not given, and its fan-out
        // covers every card that pass visits.
        await assertSecondSaveTakesOver(
          assert,
          () => write('/label.ts', labelTs('L2')),
          'L2 v2',
        );
      });

      test('a pass queued behind a running pass over unrelated cards does not stop it', async function (assert) {
        assert.timeout(240_000);
        let holding = prerenderer.arm();
        let moduleWrite = write('/person.gts', personGts('v2'));
        let runningJobId = await holding;

        // A pass queues behind a module pass only when it is the same
        // writer's pass over changed modules too: a save of a card runs in the
        // writer's own lane, beside the module pass rather than behind it. So
        // the unrelated pass here is a save of pet.gts, whose dependents
        // share no card with person.gts's.
        let petWrite = write('/pet.gts', petWithBreedGts);
        let queued = await waitUntil(
          async () => await queuedBehind(dbAdapter, runningJobId),
          {
            timeout: 30_000,
            timeoutMessage:
              'the pet module write queued a pass behind the person module pass',
          },
        );
        let queuedJobId = queued!.id;
        let ownCallers = queued!.args.coalescedCallers.length;

        // The held pass compares itself with the queued pass more than once
        // while it is held, and keeps its work each time.
        await waitUntil(
          async () =>
            comparisons.filter(
              ({ fromJobId, toJobId }) =>
                fromJobId === runningJobId && toJobId === queuedJobId,
            ).length >= 2,
          {
            timeout: 30_000,
            timeoutMessage:
              'the module pass compared itself with the queued pass',
          },
        );
        assert.false(
          comparisons.some(({ handedOff }) => handedOff),
          'the module pass kept its work at every comparison',
        );
        assert.strictEqual(
          (await jobRow(dbAdapter, queuedJobId)).args.coalescedCallers.length,
          ownCallers,
          'nothing was handed to the queued pass',
        );
        prerenderer.release();

        let [moduleResponse, petResponse] = await Promise.all([
          moduleWrite,
          petWrite,
        ]);
        assert.true(
          succeeded(moduleResponse.status),
          `the module write succeeded: ${moduleResponse.status} ${moduleResponse.text}`,
        );
        assert.true(
          succeeded(petResponse.status),
          `the pet module write succeeded: ${petResponse.status} ${petResponse.text}`,
        );
        await realm.incrementalIndexing();
        assert.strictEqual(
          (await jobRow(dbAdapter, queuedJobId)).status,
          'resolved',
          "the pet module write's pass ran after the person module pass",
        );

        let running = await jobRow(dbAdapter, runningJobId);
        assert.strictEqual(running.status, 'resolved', 'the module pass ended');
        assert.strictEqual(
          running.result?.handedOffTo,
          undefined,
          'the module pass ran to its commit',
        );
        assert.strictEqual(
          typeof running.result?.generation,
          'number',
          'the module pass committed a generation',
        );
        assert.true(
          prerenderer.visitsOf(runningJobId) >= PERSON_COUNT,
          `the module pass visited every card built on the module (${prerenderer.visitsOf(runningJobId)} index visits)`,
        );
        let versions = await personVersions(dbAdapter, realmURL);
        for (let n = 1; n <= PERSON_COUNT; n++) {
          assert.strictEqual(
            versions[`person-${n}.json`],
            'L1 v2',
            `person-${n} is indexed against the written module`,
          );
        }
      });

      test('a pass that received a handoff runs to its commit when another save queues behind it', async function (assert) {
        assert.timeout(240_000);
        let holding = prerenderer.arm();
        let firstWrite = write('/person.gts', personGts('v2'));
        let firstJobId = await holding;

        let secondWrite = write('/person.gts', personGts('v3'));
        let second = await waitUntil(
          async () => await queuedBehind(dbAdapter, firstJobId),
          {
            timeout: 30_000,
            timeoutMessage: 'the second save queued a pass behind the first',
          },
        );
        let secondJobId = second!.id;
        await waitUntil(
          async () =>
            (await jobRow(dbAdapter, secondJobId)).args.receivedHandOff ===
            true,
          {
            timeout: 30_000,
            timeoutMessage: 'the first pass handed its work to the second',
          },
        );

        // The second pass can't start until the first ends, so it is held
        // once the first is released.
        await prerenderer.armFor(secondJobId);

        let thirdWrite = write('/person.gts', personGts('v4'));
        let third = await waitUntil(
          async () => await queuedBehind(dbAdapter, secondJobId),
          {
            timeout: 30_000,
            timeoutMessage: 'the third save queued a pass behind the second',
          },
        );
        let thirdJobId = third!.id;

        // A pass starts watching before its first visit, and the second pass
        // has made two.
        assert.true(
          watching.includes(firstJobId),
          'the first pass watched its lane',
        );
        assert.false(
          watching.includes(secondJobId),
          'the pass that received the handoff does not watch for another',
        );
        prerenderer.release();

        let responses = await Promise.all([
          firstWrite,
          secondWrite,
          thirdWrite,
        ]);
        for (let [n, response] of responses.entries()) {
          assert.true(
            succeeded(response.status),
            `save ${n + 1} succeeded: ${response.status} ${response.text}`,
          );
        }
        await realm.incrementalIndexing();

        let secondRow = await jobRow(dbAdapter, secondJobId);
        assert.strictEqual(
          secondRow.result?.handedOffTo,
          undefined,
          'the pass that received the handoff did not hand off again',
        );
        assert.strictEqual(
          typeof secondRow.result?.generation,
          'number',
          'it ran to its commit',
        );
        assert.false(
          comparisons.some(({ fromJobId }) => fromJobId === secondJobId),
          'it never compared itself with the pass behind it',
        );
        let thirdRow = await jobRow(dbAdapter, thirdJobId);
        assert.strictEqual(
          typeof thirdRow.result?.generation,
          'number',
          'the third pass ran to its commit after it',
        );
        let versions = await personVersions(dbAdapter, realmURL);
        for (let n = 1; n <= PERSON_COUNT; n++) {
          assert.strictEqual(
            versions[`person-${n}.json`],
            'L1 v4',
            `person-${n} is indexed against the newest code`,
          );
        }
      });

      test('with handoffs switched off, a running pass runs to its commit and the queued pass runs after it', async function (assert) {
        assert.timeout(240_000);
        enableIndexPassHandoff(false);
        let generationBefore = await currentGeneration(dbAdapter, realmURL);
        let holding = prerenderer.arm();
        let firstWrite = write('/person.gts', personGts('v2'));
        let runningJobId = await holding;

        let secondWrite = write('/person.gts', personGts('v3'));
        let queued = await waitUntil(
          async () => await queuedBehind(dbAdapter, runningJobId),
          {
            timeout: 30_000,
            timeoutMessage: 'the second save queued a pass behind the first',
          },
        );
        let queuedJobId = queued!.id;
        let ownCallers = queued!.args.coalescedCallers.length;

        // A pass starts watching before its first visit, and the held pass
        // has made two.
        assert.deepEqual(watching, [], 'no pass watches its lane');
        prerenderer.release();

        let [first, second] = await Promise.all([firstWrite, secondWrite]);
        assert.true(
          succeeded(first.status),
          `the first save succeeded: ${first.status} ${first.text}`,
        );
        assert.true(
          succeeded(second.status),
          `the second save succeeded: ${second.status} ${second.text}`,
        );
        await realm.incrementalIndexing();

        let running = await jobRow(dbAdapter, runningJobId);
        assert.strictEqual(
          running.result?.handedOffTo,
          undefined,
          'the running pass did not hand off',
        );
        assert.strictEqual(
          typeof running.result?.generation,
          'number',
          'the running pass ran to its commit',
        );
        let taken = await jobRow(dbAdapter, queuedJobId);
        assert.strictEqual(
          typeof taken.result?.generation,
          'number',
          'the queued pass ran to its commit after it',
        );
        assert.strictEqual(
          taken.args.coalescedCallers.length,
          ownCallers,
          'the queued pass carries only its own callers',
        );
        assert.strictEqual(
          await commitsAfter(dbAdapter, realmURL, generationBefore),
          2,
          'both passes committed',
        );
        let versions = await personVersions(dbAdapter, realmURL);
        for (let n = 1; n <= PERSON_COUNT; n++) {
          assert.strictEqual(
            versions[`person-${n}.json`],
            'L1 v3',
            `person-${n} is indexed against the newest code`,
          );
        }
      });
    });
  });
});
