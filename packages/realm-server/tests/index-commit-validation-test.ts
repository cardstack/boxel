import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';

import {
  COMMIT_VALIDATION_MAX_ROUNDS,
  IndexWriter,
  REALM_INDEX_UPDATED_CHANNEL,
  VirtualNetwork,
  incrementalIndex,
  logger,
  mintRealmLoaderEpoch,
  rri,
  type Batch,
  type CommitValidation,
  type CommitValidationRound,
  type DBAdapter,
  type DefinitionLookup,
  type IncrementalArgs,
  type JobInfo,
  type Prerenderer,
  type QueuePublisher,
  type Reader,
} from '@cardstack/runtime-common';
import { validationRoundAnnouncement } from '@cardstack/runtime-common/index-runner';
import type { RealmEventContent } from '@cardstack/base/matrix-event';
import type { PgAdapter } from '@cardstack/postgres';
import {
  closeTestPgAdapter,
  createTestPgAdapter,
  prepareTestDB,
  testRealm,
} from './helpers/index.ts';

const cardDefKey = 'https://cardstack.com/base/card-api/CardDef';
const personKey = `${testRealm}person/Person`;

module(basename(import.meta.filename), function (hooks) {
  let adapter: PgAdapter;
  let indexWriter: IndexWriter;
  let virtualNetwork: VirtualNetwork;
  // Job ids for passes with no `jobs` row, well clear of the ids the table
  // hands out, so no such pass shares a staging id with a real job's.
  let jobCounter = 1_000_000;

  hooks.beforeEach(async function () {
    prepareTestDB();
    adapter = await createTestPgAdapter();
    indexWriter = new IndexWriter(adapter);
    virtualNetwork = new VirtualNetwork();
  });

  hooks.afterEach(async function () {
    await closeTestPgAdapter(adapter);
  });

  const url = (name: string) => `${testRealm}${name}.json`;
  const nameOf = (href: string) =>
    href.slice(testRealm.length).replace(/\.json$/, '');

  async function createBatch(jobId = jobCounter++): Promise<Batch> {
    let jobInfo: JobInfo = {
      jobId,
      reservationId: 1,
      priority: 0,
      queueWaitMs: null,
      concurrencyGroup: null,
      laneFamily: null,
    };
    return await indexWriter.createBatch(
      new URL(testRealm),
      virtualNetwork,
      jobInfo,
    );
  }

  // The write an index visit makes for one card. `deps` are the URLs its
  // render read, `relationshipDeps` the cards it links, and `label` records
  // which visit wrote the row.
  async function writeCard(
    batch: Batch,
    name: string,
    {
      deps = [],
      relationshipDeps,
      label = name,
    }: { deps?: string[]; relationshipDeps?: string[]; label?: string } = {},
  ) {
    let cardURL = new URL(url(name));
    await batch.updateEntry(cardURL, {
      type: 'instance',
      resource: {
        id: rri(cardURL.href),
        type: 'card',
        attributes: { name, label },
        meta: {
          adoptsFrom: { module: rri(`${testRealm}person`), name: 'Person' },
        },
      },
      lastModified: Date.now(),
      resourceCreatedAt: Date.now(),
      searchData: { name, label },
      deps: new Set(deps),
      ...(relationshipDeps
        ? { relationshipDeps: new Set(relationshipDeps) }
        : {}),
      displayNames: [name],
      types: [personKey, cardDefKey],
      isolatedHtml: `<div>${label}</div>`,
    });
  }

  // A card the pass itself changed: invalidated, then visited.
  async function stageCard(
    batch: Batch,
    name: string,
    opts?: { deps?: string[]; relationshipDeps?: string[]; label?: string },
  ) {
    await batch.invalidate([new URL(url(name))]);
    await writeCard(batch, name, opts);
  }

  // A validation whose re-visits rewrite every URL of the round, labelled
  // with the round and carrying the deps `deps` names for it, and which
  // records each round it is handed. A URL named in `missing` reads as a file
  // that is gone, so its re-visit writes nothing. `beforeRevisit` runs at the
  // start of a round, while the pass holds no commit lock.
  function recordingValidation(
    batch: Batch,
    opts: {
      deps?: Record<string, string[]>;
      missing?: string[];
      beforeRevisit?(round: CommitValidationRound): Promise<void>;
      followUp?: true;
    } = {},
  ): { validation: CommitValidation; rounds: CommitValidationRound[] } {
    let rounds: CommitValidationRound[] = [];
    let validation: CommitValidation = {
      revisit: async (round) => {
        rounds.push(round);
        await opts.beforeRevisit?.(round);
        for (let href of round.urls) {
          let name = nameOf(href);
          if (opts.missing?.includes(name)) {
            continue;
          }
          await writeCard(batch, name, {
            deps: opts.deps?.[name],
            label: `${name} (round ${round.round})`,
          });
        }
      },
      ...(opts.followUp
        ? {
            followUpJobArgs: (urls: string[]) => ({
              realmURL: testRealm,
              changes: urls.map((href) => ({ url: href, operation: 'update' })),
            }),
          }
        : {}),
    };
    return { validation, rounds };
  }

  async function production(name: string) {
    let [row] = (await adapter.execute(
      `SELECT pristine_doc, diagnostics, generation, is_deleted FROM boxel_index
        WHERE url = $1 AND type = 'instance'`,
      { bind: [url(name)] },
    )) as {
      pristine_doc: { attributes?: { label?: string } } | null;
      diagnostics: Record<string, unknown> | null;
      generation: number;
      is_deleted: boolean | null;
    }[];
    if (!row) {
      return undefined;
    }
    return {
      label: row.pristine_doc?.attributes?.label,
      passId: row.diagnostics?.passId,
      validationRound: row.diagnostics?.validationRound,
      generation: Number(row.generation),
      isDeleted: Boolean(row.is_deleted),
    };
  }

  async function ledgerURLs(passId: string): Promise<string[] | null> {
    let [row] = (await adapter.execute(
      `SELECT urls FROM realm_index_commits WHERE realm_url = $1 AND pass_id = $2`,
      { bind: [testRealm, passId] },
    )) as { urls: string[] | null }[];
    return row?.urls ?? null;
  }

  test('a commit no peer overlapped runs no check and re-visits nothing', async function (assert) {
    let a = await createBatch();
    await stageCard(a, 'a');
    let { validation, rounds } = recordingValidation(a);
    let result = await a.done({ validation });

    assert.deepEqual(rounds, [], 'the commit did not roll back');
    assert.deepEqual(
      [
        result.validationMs,
        result.validationRounds,
        result.revisitCount,
        result.extendCount,
        result.followUpJobId,
      ],
      [undefined, undefined, undefined, undefined, undefined],
      'the result reports no validation, because no peer committed',
    );
    assert.strictEqual(
      (await production('a'))?.validationRound,
      undefined,
      'the row carries no validation round',
    );
    assert.strictEqual(a.committedGeneration, 1, 'the pass commits');
  });

  test('a peer commit that touched nothing the pass read is checked and changes nothing', async function (assert) {
    let a = await createBatch();
    let b = await createBatch();
    await stageCard(a, 'a');
    await stageCard(b, 'b');
    await b.done();

    let { validation, rounds } = recordingValidation(a);
    let result = await a.done({ validation });

    assert.deepEqual(rounds, [], 'the commit did not roll back');
    assert.deepEqual(
      {
        validationRounds: result.validationRounds,
        revisitCount: result.revisitCount,
        extendCount: result.extendCount,
        followUpJobId: result.followUpJobId,
      },
      {
        validationRounds: 0,
        revisitCount: 0,
        extendCount: 0,
        followUpJobId: undefined,
      },
      'the check ran and found nothing to re-visit',
    );
    assert.strictEqual(
      typeof result.validationMs,
      'number',
      'the check is timed',
    );
    assert.strictEqual(a.committedGeneration, 2, 'the pass commits after B');
  });

  test('a URL both passes visited is re-visited once the peer has committed it', async function (assert) {
    let a = await createBatch();
    let b = await createBatch();
    await stageCard(a, 'x', { label: 'x (a)' });
    await stageCard(a, 'y', { label: 'y (a)' });
    await stageCard(b, 'x', { label: 'x (b)' });
    await b.done();
    // A module write after A was set up, the way a save mints one.
    let minted = await mintRealmLoaderEpoch(adapter, testRealm);

    let { validation, rounds } = recordingValidation(a);
    let result = await a.done({ validation });

    assert.deepEqual(
      rounds.map(({ round, urls, addedURLs }) => ({ round, urls, addedURLs })),
      [{ round: 1, urls: [url('x')], addedURLs: [] }],
      'the commit rolled back once and re-visited only the URL B committed',
    );
    assert.true(
      rounds[0].loaderEpochChanged,
      'the round reports that the loader epoch moved',
    );
    assert.strictEqual(
      a.loaderEpoch,
      minted,
      'the re-visit renders under the epoch minted since the pass began',
    );
    assert.deepEqual(
      {
        validationRounds: result.validationRounds,
        revisitCount: result.revisitCount,
        extendCount: result.extendCount,
      },
      { validationRounds: 1, revisitCount: 1, extendCount: 0 },
      'the result counts the round and its re-visit',
    );
    assert.deepEqual(
      await production('x'),
      {
        label: 'x (round 1)',
        passId: a.passId,
        validationRound: 1,
        generation: 2,
        isDeleted: false,
      },
      "production holds A's re-visited row, marked with its round",
    );
    assert.deepEqual(
      await production('y'),
      {
        label: 'y (a)',
        passId: a.passId,
        validationRound: undefined,
        generation: 2,
        isDeleted: false,
      },
      'a row B did not touch keeps the visit A made before validating',
    );
  });

  test('a row that depends on a card the peer created is re-visited', async function (assert) {
    let a = await createBatch();
    let b = await createBatch();
    // A's report links a student that does not exist yet when A visits it.
    await stageCard(a, 'report', {
      deps: [url('student')],
      label: 'report (a)',
    });
    await stageCard(a, 'other', { label: 'other (a)' });
    await stageCard(b, 'student', { label: 'student (b)' });
    await b.done();

    let { validation, rounds } = recordingValidation(a, {
      deps: { report: [url('student')] },
    });
    let result = await a.done({ validation });

    assert.deepEqual(
      rounds.map(({ round, urls }) => ({ round, urls })),
      [{ round: 1, urls: [url('report')] }],
      'only the row whose deps name the card B committed is re-visited',
    );
    assert.strictEqual(result.revisitCount, 1, 'one re-visit is counted');
    assert.strictEqual(
      (await production('report'))?.label,
      'report (round 1)',
      'the report is published as the round re-visited it',
    );
    assert.strictEqual(
      (await production('report'))?.validationRound,
      1,
      'the report row carries its round',
    );
    assert.strictEqual(
      (await production('other'))?.label,
      'other (a)',
      'a row that does not depend on the student keeps its first visit',
    );
    assert.strictEqual(
      (await production('student'))?.label,
      'student (b)',
      "the student stays as B published it, since A's pass never touched it",
    );
  });

  // A row that only links a card reads nothing from it, so a peer-committed
  // one is a render-only dependent, like those the fan-out finds through
  // `relationship_deps`: the commit stamps it and its HTML job re-renders it,
  // and nothing re-visits it.
  test('a peer-committed row that only links the pass is added as render-only, not extended to', async function (assert) {
    let a = await createBatch();
    let b = await createBatch();
    await stageCard(a, 'student', { label: 'student (a)' });
    await stageCard(b, 'roster', {
      relationshipDeps: [url('student')],
      label: 'roster (b)',
    });
    await b.done();

    let { validation, rounds } = recordingValidation(a);
    let result = await a.done({ validation });

    assert.deepEqual(
      rounds.map(({ round, urls, addedURLs, addedRenderOnlyURLs }) => ({
        round,
        urls,
        addedURLs,
        addedRenderOnlyURLs,
      })),
      [
        {
          round: 1,
          urls: [],
          addedURLs: [],
          addedRenderOnlyURLs: [url('roster')],
        },
      ],
      "A adds B's roster as render-only and re-visits nothing",
    );
    assert.deepEqual(
      { revisitCount: result.revisitCount, extendCount: result.extendCount },
      { revisitCount: 0, extendCount: 0 },
      'nothing was extended to or re-visited',
    );
    let roster = await production('roster');
    assert.strictEqual(
      roster?.label,
      'roster (b)',
      'the roster keeps the row B published',
    );
    assert.strictEqual(
      roster?.generation,
      a.committedGeneration,
      "A's commit stamped the roster with its generation, which moves its validator",
    );
  });

  test('a peer-committed row that depends on the pass is extended to, with its dependents', async function (assert) {
    // Committed before either pass begins: a digest of a report that does
    // not exist yet.
    let seed = await createBatch();
    await stageCard(seed, 'digest', {
      deps: [url('report')],
      label: 'digest (seed)',
    });
    await seed.done();

    let a = await createBatch();
    let b = await createBatch();
    await stageCard(a, 'student', { label: 'student (a)' });
    // B introduces a report that reads A's student, and re-visits the digest
    // that reads the report, as its fan-out requires.
    await stageCard(b, 'report', {
      deps: [url('student')],
      label: 'report (b)',
    });
    await writeCard(b, 'digest', {
      deps: [url('report')],
      label: 'digest (b)',
    });
    await b.done();

    let { validation, rounds } = recordingValidation(a, {
      deps: { report: [url('student')], digest: [url('report')] },
    });
    let result = await a.done({ validation });

    assert.deepEqual(
      rounds.map(({ round, urls, addedURLs }) => ({
        round,
        urls,
        addedURLs: [...addedURLs].sort(),
      })),
      [
        {
          round: 1,
          urls: [url('digest'), url('report')],
          addedURLs: [url('digest'), url('report')],
        },
      ],
      "A extends to B's report, which depends on A's student, and to the digest that depends on the report",
    );
    assert.deepEqual(
      {
        revisitCount: result.revisitCount,
        extendCount: result.extendCount,
      },
      { revisitCount: 2, extendCount: 1 },
      'one peer-committed URL was extended to, and two URLs were re-visited',
    );
    assert.deepEqual(
      [
        (await production('report'))?.label,
        (await production('digest'))?.label,
      ],
      ['report (round 1)', 'digest (round 1)'],
      'both are published as A re-visited them',
    );
    assert.strictEqual(
      (await production('report'))?.passId,
      a.passId,
      "the report's published row is A's",
    );
    assert.deepEqual(
      await ledgerURLs(a.passId),
      [url('digest'), url('report'), url('student')],
      "A's ledger row lists what the extension added",
    );
    assert.true(
      a.invalidations.includes(url('report')),
      "the report is in A's invalidation set",
    );
  });

  test('a card a peer deleted stays deleted when the re-visit finds nothing to read', async function (assert) {
    let seed = await createBatch();
    await stageCard(seed, 'x', { label: 'x (seed)' });
    await seed.done();

    let a = await createBatch();
    let b = await createBatch();
    await stageCard(a, 'x', { label: 'x (a)' });
    // B's change deletes x: the invalidation stages a tombstone and no visit
    // writes a row over it.
    await b.invalidate([new URL(url('x'))]);
    await b.done();
    assert.true(
      (await production('x'))?.isDeleted,
      'precondition: B published the deletion',
    );

    let { validation, rounds } = recordingValidation(a, { missing: ['x'] });
    await a.done({ validation });

    assert.deepEqual(
      rounds.map(({ round, urls }) => ({ round, urls })),
      [{ round: 1, urls: [url('x')] }],
      'A re-visits the card B deleted',
    );
    let x = await production('x');
    assert.deepEqual(
      {
        isDeleted: x?.isDeleted,
        passId: x?.passId,
        validationRound: x?.validationRound,
        generation: x?.generation,
      },
      {
        isDeleted: true,
        passId: a.passId,
        validationRound: 1,
        generation: 3,
      },
      "A publishes a tombstone, not the row it visited before B's deletion",
    );
  });

  test('a peer commit that lists no URLs reads as touching every URL of the pass', async function (assert) {
    let a = await createBatch();
    let b = await createBatch();
    await stageCard(a, 'p', { label: 'p (a)' });
    await stageCard(a, 'q', { label: 'q (a)' });
    await stageCard(b, 'r', { label: 'r (b)' });
    // A full-realm commit's ledger row lists no URLs.
    await b.done({ fullRealm: true });

    let { validation, rounds } = recordingValidation(a);
    let result = await a.done({ validation });

    assert.deepEqual(
      rounds.map(({ round, urls }) => ({ round, urls })),
      [{ round: 1, urls: [url('p'), url('q')] }],
      'every URL of the pass is re-visited, though B wrote neither',
    );
    assert.deepEqual(
      { revisitCount: result.revisitCount, extendCount: result.extendCount },
      { revisitCount: 2, extendCount: 0 },
      'nothing in production depends on the pass, so nothing is extended to',
    );
  });

  test('a row that depends on a module the peer changed is re-visited', async function (assert) {
    let moduleURL = new URL(`${testRealm}person.gts`);
    // A module dependency is stored without its executable extension.
    let moduleDep = `${testRealm}person`;
    let a = await createBatch();
    let b = await createBatch();
    await stageCard(a, 'report', { deps: [moduleDep], label: 'report (a)' });
    await stageCard(a, 'other', { label: 'other (a)' });
    await b.invalidate([moduleURL]);
    await b.updateEntry(moduleURL, {
      type: 'file',
      lastModified: Date.now(),
      resourceCreatedAt: Date.now(),
      deps: new Set(),
    });
    await b.done();

    let { validation, rounds } = recordingValidation(a, {
      deps: { report: [moduleDep] },
    });
    await a.done({ validation });

    assert.deepEqual(
      rounds.map(({ round, urls }) => ({ round, urls })),
      [{ round: 1, urls: [url('report')] }],
      'the card whose deps name the module in its stored form is re-visited, and only it',
    );
  });

  test('a commit whose peers keep committing over it stops after its rounds and enqueues a follow-up in its own lane', async function (assert) {
    let laneFamily = `indexing:${testRealm}`;
    let lane = `${laneFamily}#user:@writer:localhost`;
    let [{ id: jobId }] = (await adapter.execute(
      `INSERT INTO jobs (job_type, concurrency_group, lane_family, args, status, timeout, priority, initiated_by)
       VALUES ('incremental-index', $1, $2, '{}'::jsonb, 'unfulfilled', 600, 7, '["@writer:localhost"]'::jsonb)
       RETURNING id`,
      { bind: [lane, laneFamily] },
    )) as { id: number }[];
    let a = await createBatch(Number(jobId));
    await stageCard(a, 'x', { label: 'x (a)' });

    // Every peer commits over the same card, one before A's first check and
    // one during each of its rounds, so every check finds a fresh one.
    let peerCommits = 0;
    let peerCommit = async () => {
      let peer = await createBatch();
      await stageCard(peer, 'x', { label: `x (peer ${peerCommits++})` });
      await peer.done();
    };
    await peerCommit();

    let { validation, rounds } = recordingValidation(a, {
      beforeRevisit: async () => await peerCommit(),
      followUp: true,
    });
    let result = await a.done({ validation });

    assert.deepEqual(
      rounds.map(({ round, urls }) => ({ round, urls })),
      Array.from({ length: COMMIT_VALIDATION_MAX_ROUNDS }, (_, i) => ({
        round: i + 1,
        urls: [url('x')],
      })),
      'the commit rolled back once per round, and no further',
    );
    assert.strictEqual(
      result.validationRounds,
      COMMIT_VALIDATION_MAX_ROUNDS,
      'the result counts every round',
    );
    assert.strictEqual(
      a.committedGeneration,
      COMMIT_VALIDATION_MAX_ROUNDS + 2,
      'A committed anyway, after every peer',
    );
    assert.deepEqual(
      await production('x'),
      {
        label: `x (round ${COMMIT_VALIDATION_MAX_ROUNDS})`,
        passId: a.passId,
        validationRound: COMMIT_VALIDATION_MAX_ROUNDS,
        generation: COMMIT_VALIDATION_MAX_ROUNDS + 2,
        isDeleted: false,
      },
      "production holds A's last re-visit",
    );

    assert.strictEqual(
      typeof result.followUpJobId,
      'number',
      'the result names the follow-up job',
    );
    let [followUp] = (await adapter.execute(
      `SELECT job_type, concurrency_group, lane_family, priority, timeout, initiated_by, status, args
         FROM jobs WHERE id = $1`,
      { bind: [result.followUpJobId ?? null] },
    )) as {
      job_type: string;
      concurrency_group: string;
      lane_family: string | null;
      priority: number;
      timeout: number;
      initiated_by: string[];
      status: string;
      args: { changes: { url: string; operation: string }[] };
    }[];
    assert.deepEqual(
      {
        jobType: followUp?.job_type,
        concurrencyGroup: followUp?.concurrency_group,
        laneFamily: followUp?.lane_family,
        priority: Number(followUp?.priority),
        initiatedBy: followUp?.initiated_by,
        status: followUp?.status,
        changes: followUp?.args.changes,
      },
      {
        jobType: 'incremental-index',
        concurrencyGroup: lane,
        laneFamily,
        priority: 7,
        initiatedBy: ['@writer:localhost'],
        status: 'unfulfilled',
        changes: [{ url: url('x'), operation: 'update' }],
      },
      "the follow-up re-indexes the card still stale, in A's lane, at its priority, for its writer",
    );
  });

  module('what a round re-announces to the HTML job', function () {
    test('a URL the pass deleted and a round re-visited is re-announced as an update', function (assert) {
      let [urls, deletes] = validationRoundAnnouncement({
        round: {
          urls: [url('x')],
          addedRenderOnlyURLs: [],
          loaderEpochChanged: false,
        },
        invalidations: [url('x'), url('y'), url('z')],
        renderOnlyInvalidations: [],
        deletes: new Set([url('x'), url('z')]),
      });
      assert.deepEqual(urls, [url('x')], 'the re-visited URL is re-announced');
      assert.deepEqual(
        [...deletes],
        [url('z')],
        'it is no longer a deletion, while a deletion the round did not touch still is',
      );
    });

    test('the URLs a round re-visited and the render-only dependents it added are re-announced', function (assert) {
      let [urls] = validationRoundAnnouncement({
        round: {
          urls: [url('report'), url('student')],
          addedRenderOnlyURLs: [url('card')],
          loaderEpochChanged: false,
        },
        invalidations: [url('report'), url('student'), url('other')],
        renderOnlyInvalidations: [url('card'), url('older')],
        deletes: new Set(),
      });
      assert.deepEqual(
        urls,
        [url('report'), url('student'), url('card')],
        'nothing the round left alone is re-announced',
      );
    });

    test('when the loader epoch moved, every URL of the pass is re-announced', function (assert) {
      let [urls, deletes] = validationRoundAnnouncement({
        round: {
          urls: [url('x')],
          addedRenderOnlyURLs: [],
          loaderEpochChanged: true,
        },
        invalidations: [url('x'), url('y'), url('gone')],
        renderOnlyInvalidations: [url('card')],
        deletes: new Set([url('x'), url('gone')]),
      });
      assert.deepEqual(
        urls,
        [url('x'), url('y'), url('gone'), url('card')],
        'the whole pass and its render-only dependents are re-announced',
      );
      assert.deepEqual(
        [...deletes],
        [url('gone')],
        'the re-visited URL is re-announced as an update, the untouched deletion as a deletion',
      );
    });
  });

  module('a follow-up job', function () {
    // Runs the `incremental-index` task over `args` with every collaborator
    // but the database stubbed, and returns what it announced. The reader
    // holds no files, so the pass visits nothing and commits what it
    // invalidated, unless the test hands it a reader of its own.
    async function runIncrementalTask(
      args: IncrementalArgs,
      reader: Reader = {
        readFile: async () => undefined,
        readStream: async () => undefined,
        mtimes: async () => ({}),
      },
    ) {
      let realmEvents: RealmEventContent[] = [];
      let notified: { channel: string; payload: string }[] = [];
      let dbAdapter = new Proxy(adapter, {
        get(target, property) {
          if (property === 'notify') {
            return async (channel: string, payload: string) => {
              notified.push({ channel, payload });
            };
          }
          let value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as unknown as DBAdapter;
      let task = incrementalIndex({
        dbAdapter,
        queuePublisher: {
          publish: async () => {
            throw new Error('this pass enqueues nothing');
          },
          destroy: async () => {},
        } as unknown as QueuePublisher,
        indexWriter: new IndexWriter(dbAdapter),
        prerenderer: {
          releaseBatch: async () => {},
        } as unknown as Prerenderer,
        definitionLookup: {} as DefinitionLookup,
        virtualNetwork,
        log: logger('index-commit-validation-test'),
        matrixURL: 'http://localhost:8008',
        matrixServerName: 'localhost',
        getReader: () => reader,
        getAuthedFetch: async () => {
          return (async () => {
            throw new Error('this pass fetches nothing');
          }) as unknown as typeof globalThis.fetch;
        },
        createPrerenderAuth: () => 'auth',
        reportStatus: () => {},
        reportRealmEvent: (event) => {
          realmEvents.push(event);
        },
      });
      let result = await task({
        ...args,
        jobInfo: {
          jobId: jobCounter++,
          reservationId: 1,
          priority: 0,
          queueWaitMs: null,
          concurrencyGroup: null,
          laneFamily: null,
        },
      });
      // A job with no lane has no queued pass to hand its work to.
      if ('handedOffTo' in result) {
        throw new Error(
          `the pass handed its work to job ${result.handedOffTo}`,
        );
      }
      return {
        result,
        realmEvents,
        indexUpdates: notified.filter(
          ({ channel }) => channel === REALM_INDEX_UPDATED_CHANNEL,
        ),
      };
    }

    function incrementalArgs(
      coalescedCallers: IncrementalArgs['coalescedCallers'],
      realmEvents = true,
    ): IncrementalArgs {
      return {
        realmURL: testRealm,
        realmUsername: 'test_realm',
        changes: [{ url: url('x'), operation: 'update' }],
        dependents: [],
        ignoreData: {},
        coalescedCallers,
        deferPrerenderHtml: false,
        carriedPrerenderHtmlChanges: [],
        readsOwnWrite: false,
        announcesOwnWrite: false,
        receivedHandOff: false,
        realmEvents,
        runIndexing: null,
      };
    }

    test('which no write waits on, announces its own pass', async function (assert) {
      let { result, realmEvents, indexUpdates } = await runIncrementalTask(
        incrementalArgs([]),
      );
      assert.deepEqual(
        realmEvents,
        [
          {
            eventName: 'index',
            indexType: 'incremental',
            invalidations: [`${testRealm}x`],
            generation: result.generation,
            realmURL: testRealm,
          },
        ],
        'hosts hear which cards the pass moved, at the generation it committed',
      );
      assert.deepEqual(
        indexUpdates,
        [{ channel: REALM_INDEX_UPDATED_CHANNEL, payload: testRealm }],
        "every replica is told to drop the realm's index-derived caches",
      );
    });

    test('which follows writes that asked for no realm events, tells the replicas but not the hosts', async function (assert) {
      let { realmEvents, indexUpdates } = await runIncrementalTask(
        incrementalArgs([], false),
      );
      assert.deepEqual(realmEvents, [], 'hosts hear nothing');
      assert.deepEqual(
        indexUpdates,
        [{ channel: REALM_INDEX_UPDATED_CHANNEL, payload: testRealm }],
        "every replica is still told to drop the realm's index-derived caches",
      );
    });

    test('a pass a write waits on leaves the announcement to that write', async function (assert) {
      let { realmEvents, indexUpdates } = await runIncrementalTask(
        incrementalArgs([
          {
            waiterId: 'waiter',
            clientRequestId: null,
            urls: [`${testRealm}x`],
            clientAuthored: null,
            initiatedBy: null,
            announcesPass: true,
          },
        ]),
      );
      assert.deepEqual(realmEvents, [], 'the task broadcasts nothing');
      assert.deepEqual(indexUpdates, [], 'and notifies nothing');
    });

    test('a removal whose file cannot be read stays a removal, and the rest of the pass commits', async function (assert) {
      // A folder's worth of removals, so the reads queue behind each other,
      // and one of them fails the way a stalled realm read does.
      let removed = Array.from({ length: 40 }, (_, i) => url(`gone-${i}`));
      let unreadable = removed[7];
      let inFlight = 0;
      let mostInFlight = 0;
      let removalReads = 0;
      let reader: Reader = {
        readFile: async (fileURL: URL) => {
          if (removed.includes(fileURL.href)) {
            removalReads++;
          }
          inFlight++;
          mostInFlight = Math.max(mostInFlight, inFlight);
          try {
            await new Promise((resolve) => setTimeout(resolve, 5));
            if (fileURL.href === unreadable) {
              throw new Error('no progress while awaiting the headers');
            }
            return undefined;
          } finally {
            inFlight--;
          }
        },
        readStream: async () => undefined,
        mtimes: async () => ({}),
      };

      let { realmEvents } = await runIncrementalTask(
        {
          ...incrementalArgs([]),
          changes: [
            { url: url('x'), operation: 'update' },
            ...removed.map((href) => ({
              url: href,
              operation: 'delete' as const,
            })),
          ],
        },
        reader,
      );

      let [event] = realmEvents as { invalidations?: string[] }[];
      assert.true(
        event?.invalidations?.includes(`${testRealm}x`),
        'the pass commits and announces the update it carried',
      );
      assert.strictEqual(
        removalReads,
        removed.length,
        'every removal was checked against the realm',
      );
      assert.true(
        mostInFlight > 1,
        `the removals are read side by side (${mostInFlight} at once)`,
      );
      assert.true(
        mostInFlight <= 8,
        `but only a few at a time (${mostInFlight} at once)`,
      );
    });
  });
});
