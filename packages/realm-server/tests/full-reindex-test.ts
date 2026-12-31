import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { PgAdapter } from '@cardstack/postgres';
import type {
  IndexWriter,
  DefinitionLookup,
  Prerenderer,
  QueuePublisher,
  TaskArgs,
  VirtualNetwork,
} from '@cardstack/runtime-common';
import {
  archiveRealm,
  baseRealm,
  fullReindex,
  fullReindexAdvance,
  insertPermissions,
  logger,
  systemInitiatedPriority,
  unarchiveRealm,
  userInitiatedPriority,
  uuidv4,
} from '@cardstack/runtime-common';
import {
  prerenderSpawnedPriority,
  systemInitiatedIndexPriority,
} from '@cardstack/runtime-common/jobs/indexing';

import { advancesFullReindexSweep } from '@cardstack/runtime-common/jobs/full-reindex-advance';
import { enqueuePrerenderHtmlJob } from '@cardstack/runtime-common/jobs/prerender-html';

import { getFullReindexRealmUrls } from '../lib/full-reindex-realm-urls.ts';
import {
  insertSourceRealmInRegistry,
  upsertPublishedRealmInRegistry,
} from '../lib/realm-registry-writes.ts';
import { setupDB } from './helpers/index.ts';

module(basename(import.meta.filename), function (hooks) {
  let dbAdapter: PgAdapter;
  let queuePublisher: QueuePublisher;

  setupDB(hooks, {
    beforeEach: async (
      _dbAdapter: PgAdapter,
      _publisher: QueuePublisher,
    ): Promise<void> => {
      dbAdapter = _dbAdapter;
      queuePublisher = _publisher;
    },
  });

  function buildFullReindexTask() {
    return fullReindex(taskArgs());
  }

  function taskArgs(): TaskArgs {
    return {
      reportStatus: () => {},
      log: logger('full-reindex-test'),
      dbAdapter,
      queuePublisher,
      indexWriter: null as unknown as IndexWriter,
      prerenderer: null as unknown as Prerenderer,
      definitionLookup: null as unknown as DefinitionLookup,
      virtualNetwork: null as unknown as VirtualNetwork,
      matrixURL: 'http://localhost:8008',
      matrixServerName: 'localhost',
      getReader: () => {
        throw new Error('getReader is not used by full-reindex');
      },
      getAuthedFetch: async () => globalThis.fetch,
      createPrerenderAuth: () => '',
    };
  }

  async function insertPublishedRealm({
    sourceRealmURL,
    publishedRealmURL,
    ownerUsername,
  }: {
    sourceRealmURL: string;
    publishedRealmURL: string;
    ownerUsername: string;
  }) {
    await upsertPublishedRealmInRegistry(dbAdapter, {
      publishedRealmURL,
      publishedRealmId: uuidv4(),
      ownerUsername,
      sourceRealmURL,
      lastPublishedAt: Date.now(),
    });
  }

  test('enqueues jobs for source and published realms using the source owner', async function (assert) {
    const ownerUserId = '@owner:localhost';
    const sourceRealmURL = 'http://example.com/source/';
    const publishedRealmURL = 'http://example.com/published/';

    await insertPermissions(dbAdapter, new URL(sourceRealmURL), {
      [ownerUserId]: ['read', 'realm-owner'],
    });

    await insertPublishedRealm({
      sourceRealmURL,
      publishedRealmURL,
      ownerUsername: '@realm/published-owner',
    });

    let reindex = buildFullReindexTask();
    await reindex({
      realmUrls: [sourceRealmURL, publishedRealmURL],
    });

    type JobArgs = {
      realmURL: string;
      realmUsername: string;
      clearLastModified: boolean;
      fullReindexSweepId: number;
    };
    type JobRow = {
      job_type: string;
      concurrency_group: string | null;
      args: JobArgs;
    };

    let jobs = (await dbAdapter.execute('select * from jobs')) as JobRow[];
    assert.strictEqual(jobs.length, 2, 'from-scratch jobs were enqueued');
    let [{ id: sweepId }] = (await dbAdapter.execute(
      'select id from full_reindex_sweeps',
    )) as { id: number }[];

    let jobsByRealm = new Map(jobs.map((job) => [job.args.realmURL, job]));

    let sourceJob = jobsByRealm.get(sourceRealmURL);
    assert.ok(sourceJob, 'source realm job exists');
    assert.strictEqual(
      sourceJob?.job_type,
      'from-scratch-index',
      'source job type is correct',
    );
    assert.strictEqual(
      sourceJob?.concurrency_group,
      `indexing:${sourceRealmURL}`,
      'source job concurrency group is correct',
    );
    assert.deepEqual(
      sourceJob?.args,
      {
        realmURL: sourceRealmURL,
        realmUsername: 'owner',
        // full-reindex enqueues with clearLastModified: true so every
        // file re-renders even when its mtime is unchanged. Surfaced in
        // args so the from-scratch coalesce can refuse to attach a
        // clearing publish to an already-running same-realm
        // from-scratch.
        clearLastModified: true,
        // Names the sweep, so the pass advances it as it ends.
        fullReindexSweepId: sweepId,
      },
      'source job args are correct',
    );

    let publishedJob = jobsByRealm.get(publishedRealmURL);
    assert.ok(publishedJob, 'published realm job exists');
    assert.strictEqual(
      publishedJob?.job_type,
      'from-scratch-index',
      'published job type is correct',
    );
    assert.strictEqual(
      publishedJob?.concurrency_group,
      `indexing:${publishedRealmURL}`,
      'published job concurrency group is correct',
    );
    assert.deepEqual(
      publishedJob?.args,
      {
        realmURL: publishedRealmURL,
        realmUsername: 'owner',
        clearLastModified: true,
        fullReindexSweepId: sweepId,
      },
      'published job args use the source owner',
    );
  });

  test('skips bot-owned realms', async function (assert) {
    const botUserId = '@realm/bot:localhost';
    const botRealmURL = 'http://example.com/bot/';

    await insertPermissions(dbAdapter, new URL(botRealmURL), {
      [botUserId]: ['read', 'realm-owner'],
    });

    let reindex = buildFullReindexTask();
    await reindex({ realmUrls: [botRealmURL] });

    let jobs = await dbAdapter.execute('select * from jobs');
    assert.strictEqual(
      jobs.length,
      0,
      'no jobs are enqueued for bot-owned realms',
    );
  });

  test('skips a realm whose owner is on another homeserver', async function (assert) {
    const foreignRealmURL = 'http://example.com/foreign/';
    const pairedRealmURL = 'http://example.com/paired/';

    await insertPermissions(dbAdapter, new URL(foreignRealmURL), {
      '@owner:other.example': ['read', 'realm-owner'],
    });
    await insertPermissions(dbAdapter, new URL(pairedRealmURL), {
      '@owner:localhost': ['read', 'realm-owner'],
    });

    let reindex = buildFullReindexTask();
    await reindex({ realmUrls: [foreignRealmURL, pairedRealmURL] });

    let jobs = (await dbAdapter.execute('select * from jobs')) as {
      args: { realmURL: string; realmUsername: string };
    }[];
    assert.deepEqual(
      jobs.map((job) => [job.args.realmURL, job.args.realmUsername]),
      [[pairedRealmURL, 'owner']],
      'only the realm owned on the paired homeserver is reindexed, not one that would run as @owner:localhost in its place',
    );
  });

  test('a sweep that announces nothing enqueues passes that announce nothing', async function (assert) {
    const sourceRealmURL = 'http://example.com/source/';
    await insertPermissions(dbAdapter, new URL(sourceRealmURL), {
      '@owner:localhost': ['read', 'realm-owner'],
    });

    let reindex = buildFullReindexTask();
    await reindex({ realmUrls: [sourceRealmURL], realmEvents: false });

    let jobs = (await dbAdapter.execute('select * from jobs')) as {
      args: { realmURL: string; realmEvents?: boolean };
    }[];
    assert.strictEqual(jobs.length, 1, 'a from-scratch job was enqueued');
    assert.false(
      jobs[0].args.realmEvents,
      "the realm's pass announces nothing to its subscribers",
    );
  });

  test('enqueues the base realm above the system tier, every other realm at it', async function (assert) {
    const sourceRealmURL = 'http://example.com/source/';

    await insertPermissions(dbAdapter, new URL(sourceRealmURL), {
      '@owner:localhost': ['read', 'realm-owner'],
    });
    await insertPermissions(dbAdapter, new URL(baseRealm.url), {
      '@base_realm:localhost': ['read', 'realm-owner'],
    });

    let reindex = buildFullReindexTask();
    await reindex({ realmUrls: [baseRealm.url, sourceRealmURL] });

    type JobRow = { priority: number; args: { realmURL: string } };
    let jobs = (await dbAdapter.execute('select * from jobs')) as JobRow[];
    let priorityByRealm = new Map(
      jobs.map((job) => [job.args.realmURL, job.priority]),
    );

    // The sweep's own jobs are the backlog base would otherwise queue behind,
    // so base has to be reachable by a pool the backlog can't reach.
    assert.strictEqual(
      priorityByRealm.get(baseRealm.url),
      userInitiatedPriority,
      'the base realm is enqueued at the tier the high-priority pool serves',
    );
    assert.strictEqual(
      priorityByRealm.get(sourceRealmURL),
      systemInitiatedPriority,
      'other realms stay at the system tier',
    );
  });

  module('a bounded sweep', function (hooks) {
    let previousConcurrency: string | undefined;

    hooks.beforeEach(function () {
      previousConcurrency = process.env.FULL_REINDEX_SWEEP_CONCURRENCY;
    });

    hooks.afterEach(function () {
      if (previousConcurrency === undefined) {
        delete process.env.FULL_REINDEX_SWEEP_CONCURRENCY;
      } else {
        process.env.FULL_REINDEX_SWEEP_CONCURRENCY = previousConcurrency;
      }
    });

    type FromScratchRow = { id: number; args: { realmURL: string } };

    async function ownedRealms(...names: string[]) {
      let urls = names.map((name) => `http://example.com/${name}/`);
      for (let url of urls) {
        await insertPermissions(dbAdapter, new URL(url), {
          '@owner:localhost': ['read', 'realm-owner'],
        });
      }
      return urls;
    }

    // The from-scratch passes queued so far, in the order they were queued.
    async function passes(): Promise<FromScratchRow[]> {
      return (await dbAdapter.execute(
        `select id, args from jobs where job_type = 'from-scratch-index' order by id`,
      )) as FromScratchRow[];
    }

    async function realmsQueued() {
      return (await passes()).map((job) => job.args.realmURL);
    }

    async function end(jobId: number, status = 'resolved') {
      await dbAdapter.execute(`update jobs set status = $1 where id = $2`, {
        bind: [status, jobId],
      });
    }

    async function advance(finishedJobIds: number[] = []) {
      return await fullReindexAdvance(taskArgs())({ finishedJobIds });
    }

    // A pass ending as a worker sees it: the row is finalized, then the
    // advance the pass enqueued runs.
    async function endPass(realmURL: string) {
      let jobId = await passFor(realmURL);
      await end(jobId);
      return await advance([jobId]);
    }

    async function passFor(realmURL: string) {
      let job = (await passes())
        .reverse()
        .find((row) => row.args.realmURL === realmURL);
      if (!job) {
        throw new Error(`no pass was queued for ${realmURL}`);
      }
      return job.id;
    }

    test('queues only its concurrency of realms, and the next one when one ends', async function (assert) {
      process.env.FULL_REINDEX_SWEEP_CONCURRENCY = '2';
      let [a, b, c] = await ownedRealms('a', 'b', 'c');

      await buildFullReindexTask()({ realmUrls: [a, b, c] });
      assert.deepEqual(
        await realmsQueued(),
        [a, b],
        'the sweep queues its first two realms and holds the third back',
      );

      await advance();
      assert.deepEqual(
        await realmsQueued(),
        [a, b],
        'an advance with both realms still running queues nothing',
      );

      // The pass enqueues the advance from its own handler, before its row
      // stops reading unfulfilled.
      await advance([await passFor(a)]);
      assert.deepEqual(
        await realmsQueued(),
        [a, b, c],
        "a pass's own end makes room for the next realm",
      );
    });

    test("a pass's render job holds its realm's slot until it ends", async function (assert) {
      process.env.FULL_REINDEX_SWEEP_CONCURRENCY = '1';
      let [a, b] = await ownedRealms('a', 'b');

      await buildFullReindexTask()({ realmUrls: [a, b] });
      let passA = await passFor(a);
      let render = await enqueuePrerenderHtmlJob(queuePublisher, {
        realmURL: a,
        realmUsername: 'owner',
        changes: [{ url: `${a}card.json`, operation: 'update' }],
        spawningIndexPasses: [
          { jobId: passA, passId: uuidv4(), reservationId: null },
        ],
        generation: 1,
        loaderEpoch: 'epoch',
        spawningJobId: passA,
        spawningPriority: systemInitiatedPriority,
        timeoutSec: 60,
        preWarm: true,
      });

      await end(passA);
      await advance();
      assert.deepEqual(
        await realmsQueued(),
        [a],
        "the realm stays in flight while its pass's render job runs",
      );

      await advance([render.id]);
      assert.deepEqual(
        await realmsQueued(),
        [a, b],
        'the render job ending makes room for the next realm',
      );
    });

    test('a sweep started during another merges into it, its realms ahead of the ones the open sweep has yet to queue', async function (assert) {
      process.env.FULL_REINDEX_SWEEP_CONCURRENCY = '1';
      let [a, b, c] = await ownedRealms('a', 'b', 'c');

      await buildFullReindexTask()({ realmUrls: [a, b, c] });
      // A second deploy while the first sweep has reached only `a`. It asks
      // for `c` first, as `getFullReindexRealmUrls` puts a dependency root
      // such as base first, and for `a` again, whose pass ran with the first
      // deploy's code.
      await buildFullReindexTask()({ realmUrls: [c, a] });

      let sweeps = (await dbAdapter.execute(
        'select realm_urls from full_reindex_sweeps',
      )) as { realm_urls: string[] }[];
      assert.deepEqual(
        sweeps.map((sweep) => sweep.realm_urls),
        [[a, c, a, b]],
        "one sweep: a already queued, then the second sweep's c and a, then b, which the first sweep had yet to queue",
      );

      for (let realm of [a, c, a]) {
        await endPass(realm);
      }
      assert.deepEqual(
        await realmsQueued(),
        [a, c, a, b],
        'the passes are queued in the merged order',
      );
    });

    test('an advance with nothing announced clears a failed pass and goes on', async function (assert) {
      process.env.FULL_REINDEX_SWEEP_CONCURRENCY = '1';
      let [a, b] = await ownedRealms('a', 'b');

      await buildFullReindexTask()({ realmUrls: [a, b] });
      await end(await passFor(a), 'rejected');
      // What the cron enqueues: no job announced its end.
      await advance();
      assert.deepEqual(await realmsQueued(), [a, b]);
    });

    test('finishes once every realm has been queued and has ended', async function (assert) {
      process.env.FULL_REINDEX_SWEEP_CONCURRENCY = '1';
      let [a, b] = await ownedRealms('a', 'b');
      async function finishedAt() {
        let [sweep] = (await dbAdapter.execute(
          'select finished_at from full_reindex_sweeps',
        )) as { finished_at: string | null }[];
        return sweep.finished_at;
      }

      await buildFullReindexTask()({ realmUrls: [a, b] });
      await endPass(a);
      assert.strictEqual(
        await finishedAt(),
        null,
        'the sweep is open while its last realm runs',
      );

      let result = await endPass(b);
      assert.notStrictEqual(await finishedAt(), null, 'the sweep is finished');
      assert.deepEqual(result, {
        sweeps: [
          {
            sweepId: result.sweeps[0].sweepId,
            queued: 0,
            inFlight: 0,
            remaining: 0,
            finished: true,
          },
        ],
      });

      await buildFullReindexTask()({ realmUrls: [a] });
      assert.strictEqual(
        ((await dbAdapter.execute('select id from full_reindex_sweeps')) as [])
          .length,
        2,
        'a later full reindex starts a new sweep',
      );
    });

    test('a job naming a sweep enqueues an advance when it ends, even when it throws', async function (assert) {
      let failing = advancesFullReindexSweep<
        { fullReindexSweepId: number },
        void
      >(() => async () => {
        throw new Error('boom');
      });
      await assert.rejects(
        failing(taskArgs())({
          fullReindexSweepId: 1,
          jobInfo: {
            jobId: 42,
            reservationId: 1,
            priority: systemInitiatedPriority,
            queueWaitMs: null,
            concurrencyGroup: null,
            laneFamily: null,
          },
        }),
        /boom/,
      );
      let jobs = (await dbAdapter.execute(
        `select args, priority, concurrency_group from jobs where job_type = 'full-reindex-advance'`,
      )) as {
        args: { finishedJobIds: number[] };
        priority: number;
        concurrency_group: string;
      }[];
      assert.deepEqual(jobs, [
        {
          args: { finishedJobIds: [42] },
          priority: userInitiatedPriority,
          // Not full-reindex-group, whose job's lease would hold the advance.
          concurrency_group: 'full-reindex-advance',
        },
      ]);
    });
  });

  module('getFullReindexRealmUrls', function () {
    async function seedSourceRealm(realmURL: string) {
      await insertSourceRealmInRegistry(dbAdapter, {
        url: realmURL,
        diskId: uuidv4(),
        ownerUsername: '@owner:localhost',
      });
    }

    // Bootstrap rows are written by the boot-time registry backfill, not by
    // any of the mutation helpers (which all refuse to touch kind='bootstrap'
    // rows), so seed one directly.
    async function seedBootstrapRealm(realmURL: string) {
      await dbAdapter.execute(
        `INSERT INTO realm_registry (url, kind, disk_id, owner_username, pinned)
         VALUES ($1, 'bootstrap', $2, 'system', true)`,
        { bind: [realmURL, `/persistent/${uuidv4()}`] },
      );
    }

    test('returns only active realms from realm_registry', async function (assert) {
      const activeA = 'http://example.com/active-a/';
      const activeB = 'http://example.com/active-b/';
      const archived = 'http://example.com/archived/';

      await seedSourceRealm(activeA);
      await seedSourceRealm(activeB);
      await seedSourceRealm(archived);
      await archiveRealm(dbAdapter, new URL(archived));

      let urls = await getFullReindexRealmUrls(dbAdapter);
      assert.deepEqual(
        [...urls].sort(),
        [activeA, activeB].sort(),
        'archived realms are excluded from the sweep source',
      );
    });

    test('an unarchived realm returns to the sweep source', async function (assert) {
      const realmURL = 'http://example.com/restored/';

      await seedSourceRealm(realmURL);
      await archiveRealm(dbAdapter, new URL(realmURL));
      assert.notOk(
        (await getFullReindexRealmUrls(dbAdapter)).includes(realmURL),
        'archived realm is absent',
      );

      await unarchiveRealm(dbAdapter, new URL(realmURL));
      assert.ok(
        (await getFullReindexRealmUrls(dbAdapter)).includes(realmURL),
        'unarchived realm reappears',
      );
    });

    test('base sorts first, then the other bootstrap realms, then the rest', async function (assert) {
      // Every other url here sorts before the base realm's, which is the
      // shape url ordering alone gets wrong twice over: a bootstrap realm
      // registered under the server's own host (catalog) precedes
      // `cardstack.com/base/`, and so does every user realm.
      const userRealm = 'https://app.boxel.ai/alice/notes/';
      const publishedRealm = 'https://boxel.site/zeta/';
      const catalogRealm = 'https://app.boxel.ai/catalog/';

      await seedSourceRealm(userRealm);
      await seedSourceRealm(publishedRealm);
      await seedBootstrapRealm(catalogRealm);
      await seedBootstrapRealm(baseRealm.url);

      assert.deepEqual(
        await getFullReindexRealmUrls(dbAdapter),
        [baseRealm.url, catalogRealm, userRealm, publishedRealm],
        'base first, then bootstrap, then each group ordered by url',
      );
    });
  });

  module('prerenderSpawnedPriority', function () {
    // The elevation buys the index a pool the system-tier backlog can't
    // reach. Letting it reach the realm's HTML job too would put a second,
    // long-running job (a from-scratch pass pre-warms every module in the
    // realm) into that same pool on every deploy.
    test('an elevated base index does not lift its HTML work with it', function (assert) {
      assert.strictEqual(
        prerenderSpawnedPriority({
          realmURL: baseRealm.url,
          indexPriority: userInitiatedPriority,
        }),
        systemInitiatedPriority,
        'base HTML stays where the rest of the system-initiated work is',
      );
    });

    test('every other realm spawns from the tier that indexed it', function (assert) {
      assert.strictEqual(
        prerenderSpawnedPriority({
          realmURL: 'https://app.boxel.ai/alice/notes/',
          indexPriority: userInitiatedPriority,
        }),
        userInitiatedPriority,
        'a user realm indexed for a user keeps its HTML alongside it',
      );
      assert.strictEqual(
        prerenderSpawnedPriority({
          realmURL: baseRealm.url,
          indexPriority: systemInitiatedPriority,
        }),
        systemInitiatedPriority,
        'a base index that was never elevated has nothing to strip',
      );
    });

    test('a publish keeps the tier, since it is waiting on the render', function (assert) {
      assert.strictEqual(
        prerenderSpawnedPriority({
          realmURL: baseRealm.url,
          indexPriority: userInitiatedPriority,
          awaitedByPublish: true,
        }),
        userInitiatedPriority,
      );
    });
  });

  module('systemInitiatedIndexPriority', function () {
    test('the base realm is elevated above the system tier', function (assert) {
      assert.strictEqual(
        systemInitiatedIndexPriority(baseRealm.url),
        userInitiatedPriority,
        'the url form every deployment configures base with',
      );
      assert.strictEqual(
        systemInitiatedIndexPriority('@cardstack/base/'),
        userInitiatedPriority,
        'the alias form main.ts registers as the same realm',
      );
    });

    test('every other realm stays at the system tier', function (assert) {
      for (let realmURL of [
        'https://app.boxel.ai/catalog/',
        'https://app.boxel.ai/skills/',
        'https://boxel.site/zeta/',
        'http://example.com/source/',
        // Containing the base realm's path is not being the base realm: the
        // comparison is against the whole realm url, not a path segment.
        'https://app.boxel.ai/alice/base/',
      ]) {
        assert.strictEqual(
          systemInitiatedIndexPriority(realmURL),
          systemInitiatedPriority,
          `${realmURL} stays at the system tier`,
        );
      }
    });
  });
});
