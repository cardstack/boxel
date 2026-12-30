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
import { WRITER_PASS_DEPENDENTS_LIMIT } from '@cardstack/runtime-common/index-runner';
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

// A writer saves a card that many other cards read. The save's pass indexes
// the card and leaves the cards that read it to a pass in the writer's
// fan-out lane, so the writer's next save runs while that fan-out does.

const WRITER = '@writer:localhost';
// One more than a pass in the writer's own lane re-indexes itself.
const PET_COUNT = WRITER_PASS_DEPENDENTS_LIMIT + 5;
const FRIEND_COUNT = 2;

const personGts = `
  import { contains, field, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";

  export class Person extends CardDef {
    @field name = contains(StringField);
  }
`;

// A card whose index row reads the person it links to.
const petGts = `
  import { contains, field, linksTo, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  import { Person } from "./person";
  import { bxl, jq } from "@cardstack/bxl";

  export class Pet extends CardDef {
    @field name = contains(StringField);
    @field owner = linksTo(Person);
    @field ownerName = contains(StringField, {
      computeVia: bxl(jq\`.owner.name\`),
    });
  }
`;

function personDoc(name: string) {
  return {
    data: {
      type: 'card',
      attributes: { name },
      meta: { adoptsFrom: { module: './person', name: 'Person' } },
    },
  };
}

function petDoc(name: string, owner: string) {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes: { name },
      relationships: { owner: { links: { self: `./${owner}` } } },
      meta: { adoptsFrom: { module: './pet', name: 'Pet' } },
    },
  });
}

// The test prerenderer, able to hold the index visits of pet cards until the
// test releases them: every one past the first `passing`, except a pet it
// already let render, which a later save of that pet visits again.
class HoldingPrerenderer implements Prerenderer {
  #inner: Promise<Prerenderer> | undefined;
  #holding: Deferred<void> | undefined;
  #passing = 0;
  #started = 0;
  held = new Deferred<void>();
  // The pets whose index visits the test let through and that have rendered.
  visitedPets: string[] = [];

  #prerenderer(): Promise<Prerenderer> {
    return (this.#inner ??= getTestPrerenderer());
  }

  holdPets(passing = 0) {
    this.#holding = new Deferred<void>();
    this.#passing = passing;
    this.#started = 0;
    this.held = new Deferred<void>();
    this.visitedPets = [];
  }

  release() {
    this.#holding?.fulfill();
    this.#holding = undefined;
  }

  async prerenderVisit(args: PrerenderVisitArgs): Promise<RenderVisitResponse> {
    let url = args.url.replace(/\.json$/, '');
    if (
      !this.#holding ||
      args.visitType !== 'index' ||
      !/\/pet-\d+$/.test(url) ||
      this.visitedPets.includes(url)
    ) {
      return await (await this.#prerenderer()).prerenderVisit(args);
    }
    if (++this.#started > this.#passing) {
      this.held.fulfill();
      await this.#holding.promise;
      return await (await this.#prerenderer()).prerenderVisit(args);
    }
    let response = await (await this.#prerenderer()).prerenderVisit(args);
    this.visitedPets.push(url);
    return response;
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
  initiated_by: string[] | null;
  args: { changes: { url: string }[]; dependents?: string[] };
  result: {
    invalidations?: string[];
    phaseTimings?: { dependentsJobId?: number; leftDependents?: number };
  } | null;
}

async function indexJobsIn(
  dbAdapter: PgAdapter,
  concurrencyGroup: string,
): Promise<JobRow[]> {
  let rows = (await dbAdapter.execute(
    `SELECT id, status, concurrency_group, initiated_by, args, result FROM jobs
      WHERE job_type = 'incremental-index' AND concurrency_group = $1
      ORDER BY id`,
    { bind: [concurrencyGroup] },
  )) as unknown as JobRow[];
  return rows.map((row) => ({ ...row, id: Number(row.id) }));
}

async function ownerNames(
  dbAdapter: PgAdapter,
  realmURL: URL,
  prefix: string,
): Promise<string[]> {
  let rows = (await dbAdapter.execute(
    `SELECT search_doc->>'ownerName' AS owner FROM boxel_index
      WHERE realm_url = $1 AND type = 'instance' AND url LIKE $2
      ORDER BY url`,
    { bind: [realmURL.href, `${realmURL.href}${prefix}-%`] },
  )) as { owner: string | null }[];
  return rows.map(({ owner }) => owner ?? '');
}

module(basename(import.meta.filename), function (hooks) {
  let realmURL = new URL('http://127.0.0.1:4452/writer-pass-dependents/');
  let prerenderer = new HoldingPrerenderer();
  let realm: Realm;
  let request: RealmRequest;
  let dbAdapter: PgAdapter;
  let publisher: QueuePublisher;
  let virtualNetwork: VirtualNetwork;
  let runners: PgQueueRunner[] = [];

  let fileSystem: Record<string, string> = {
    'person.gts': personGts,
    'pet.gts': petGts,
    'person-1.json': JSON.stringify(personDoc('Ada')),
    'person-2.json': JSON.stringify(personDoc('Grace')),
  };
  for (let n = 1; n <= PET_COUNT; n++) {
    fileSystem[`pet-${n}.json`] = petDoc(`Pet ${n}`, 'person-1');
  }
  // Pets of the second person, few enough for its save's pass to keep.
  for (let n = 1; n <= FRIEND_COUNT; n++) {
    fileSystem[`friend-${n}.json`] = petDoc(`Friend ${n}`, 'person-2');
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

  // Two more workers: the held fan-out takes one, the render job it spawns
  // takes another while it waits for the fan-out to commit, and the writer's
  // next save needs a third.
  hooks.beforeEach(async function () {
    runners = [];
    for (let n = 2; n <= 3; n++) {
      let runner = new PgQueueRunner({
        adapter: dbAdapter,
        workerId: `writer-pass-dependents-worker-${n}`,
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
        prerenderer,
        createPrerenderAuth: testCreatePrerenderAuth,
      });
      await worker.run();
    }
  });

  hooks.afterEach(async function () {
    prerenderer.release();
    for (let runner of runners) {
      await runner.destroy();
    }
    runners = [];
  });

  function save(path: string, name: string) {
    return request
      .patch(path)
      .set('Accept', 'application/vnd.card+json')
      .set(
        'Authorization',
        `Bearer ${createJWT(realm, WRITER, ['read', 'write'])}`,
      )
      .send(personDoc(name));
  }

  test("a save whose fan-out is wide leaves it to the writer's fan-out lane, and the writer's next save runs beside it", async function (assert) {
    assert.timeout(240_000);
    let ownLane = `indexing:${realmURL.href}#user:${WRITER}`;
    let fanOutLane = `${ownLane}#fan-out`;
    prerenderer.holdPets();

    let first = await save('/person-1', 'Ada Lovelace');
    assert.strictEqual(first.status, 200, `the first save: ${first.text}`);

    let [firstPass] = await indexJobsIn(dbAdapter, ownLane);
    assert.strictEqual(firstPass?.status, 'resolved', "the save's pass ran");
    let pets = Array.from(
      { length: PET_COUNT },
      (_, i) => `${realmURL.href}pet-${i + 1}.json`,
    ).sort();
    assert.deepEqual(
      firstPass.result?.invalidations,
      [`${realmURL.href}person-1.json`],
      "the save's pass indexed the saved card alone",
    );

    let [fanOut] = await indexJobsIn(dbAdapter, fanOutLane);
    assert.ok(fanOut, "the save's commit enqueued a pass in the fan-out lane");
    assert.strictEqual(
      firstPass.result?.phaseTimings?.dependentsJobId,
      fanOut.id,
      "the save's pass names the job it left its dependents to",
    );
    assert.strictEqual(
      firstPass.result?.phaseTimings?.leftDependents,
      PET_COUNT,
      "the save's pass counts the dependents it left",
    );
    assert.deepEqual(
      fanOut.args.changes,
      [],
      "the fan-out names no file whose bytes moved, so a conditional write to a pet doesn't wait for it",
    );
    assert.deepEqual(
      [...(fanOut.args.dependents ?? [])].sort(),
      pets,
      'the fan-out re-indexes every pet',
    );
    assert.deepEqual(
      fanOut.initiated_by,
      [WRITER],
      'the fan-out runs on behalf of the writer',
    );

    // The writer saves the same card again while its fan-out is running, as
    // an autosave does.
    await prerenderer.held.promise;
    let second = await save('/person-1', 'Ada King');
    assert.strictEqual(second.status, 200, `the second save: ${second.text}`);
    let [, secondPass] = await indexJobsIn(dbAdapter, ownLane);
    assert.strictEqual(
      secondPass?.status,
      'resolved',
      "the second save's pass ran while the first save's fan-out was held",
    );
    assert.deepEqual(
      secondPass.result?.invalidations,
      [`${realmURL.href}person-1.json`],
      "the second save's pass indexed the saved card alone",
    );
    let fanOuts = await indexJobsIn(dbAdapter, fanOutLane);
    assert.strictEqual(
      fanOuts[0].status,
      'unfulfilled',
      "the first save's fan-out was still running",
    );
    assert.strictEqual(
      secondPass.result?.phaseTimings?.dependentsJobId,
      fanOuts[1]?.id,
      'the second save left the pets to a fan-out of its own',
    );

    // A third save while the second save's fan-out still waits its turn joins
    // that pending pass rather than queueing a third.
    let third = await save('/person-1', 'Countess of Lovelace');
    assert.strictEqual(third.status, 200, `the third save: ${third.text}`);
    let [, , thirdPass] = await indexJobsIn(dbAdapter, ownLane);
    assert.strictEqual(
      thirdPass?.result?.phaseTimings?.dependentsJobId,
      fanOuts[1]?.id,
      "the third save left the pets to the second save's pending fan-out",
    );
    assert.strictEqual(
      (await indexJobsIn(dbAdapter, fanOutLane)).length,
      2,
      'the fan-out lane holds no third pass',
    );

    prerenderer.release();
    await waitUntil(
      async () =>
        (await indexJobsIn(dbAdapter, fanOutLane)).every(
          ({ status }) => status === 'resolved',
        ),
      { timeout: 120_000, timeoutMessage: 'both fan-outs landed' },
    );
    assert.deepEqual(
      await ownerNames(dbAdapter, realmURL, 'pet'),
      Array.from({ length: PET_COUNT }, () => 'Countess of Lovelace'),
      'every pet reads the card as the last save left it',
    );
  });

  test("a save that commits ahead of the writer's running fan-out is re-visited by the fan-out's commit", async function (assert) {
    assert.timeout(240_000);
    let fanOutLane = `indexing:${realmURL.href}#user:${WRITER}#fan-out`;
    // The fan-out renders one pet, then is held.
    prerenderer.holdPets(1);
    let first = await save('/person-1', 'Ada Lovelace');
    assert.strictEqual(first.status, 200, `the person's save: ${first.text}`);
    await prerenderer.held.promise;
    await waitUntil(async () => prerenderer.visitedPets.length === 1, {
      timeout: 30_000,
      timeoutMessage: 'the fan-out rendered its first pet',
    });
    let [rendered] = prerenderer.visitedPets;

    // The writer saves the pet the fan-out already rendered from its old
    // bytes, and that save's pass commits first.
    let petSave = await request
      .patch(`/${rendered.slice(realmURL.href.length)}`)
      .set('Accept', 'application/vnd.card+json')
      .set(
        'Authorization',
        `Bearer ${createJWT(realm, WRITER, ['read', 'write'])}`,
      )
      .send(JSON.parse(petDoc('Renamed pet', 'person-1')));
    assert.strictEqual(petSave.status, 200, `the pet's save: ${petSave.text}`);
    let [fanOut] = await indexJobsIn(dbAdapter, fanOutLane);
    assert.strictEqual(
      fanOut.status,
      'unfulfilled',
      "the pet's save committed while the fan-out was running",
    );

    prerenderer.release();
    await waitUntil(
      async () =>
        (await indexJobsIn(dbAdapter, fanOutLane))[0].status === 'resolved',
      { timeout: 120_000, timeoutMessage: 'the fan-out landed' },
    );
    let [row] = (await dbAdapter.execute(
      `SELECT search_doc->>'name' AS name, search_doc->>'ownerName' AS owner
        FROM boxel_index WHERE url = $1 AND type = 'instance'`,
      { bind: [`${rendered}.json`] },
    )) as { name: string; owner: string }[];
    assert.deepEqual(
      row,
      { name: 'Renamed pet', owner: 'Ada Lovelace' },
      "the fan-out's commit left the pet as the writer last saved it",
    );
  });

  test('a save whose fan-out is narrow re-indexes it in its own pass', async function (assert) {
    let ownLane = `indexing:${realmURL.href}#user:${WRITER}`;
    let saved = await save('/person-2', 'Grace Hopper');
    assert.strictEqual(saved.status, 200, `the save: ${saved.text}`);
    let [pass] = await indexJobsIn(dbAdapter, ownLane);
    assert.deepEqual(
      [...(pass?.result?.invalidations ?? [])].sort(),
      [
        `${realmURL.href}friend-1.json`,
        `${realmURL.href}friend-2.json`,
        `${realmURL.href}person-2.json`,
      ],
      "the save's pass re-indexed the saved card's dependents",
    );
    assert.strictEqual(
      pass?.result?.phaseTimings?.dependentsJobId,
      undefined,
      'the save left nothing to another pass',
    );
    assert.deepEqual(
      await ownerNames(dbAdapter, realmURL, 'friend'),
      ['Grace Hopper', 'Grace Hopper'],
      'the dependents read the saved card',
    );
  });
});
