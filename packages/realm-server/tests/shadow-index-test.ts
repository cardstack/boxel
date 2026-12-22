import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';

import {
  IndexWriter,
  rri,
  shadowIndexPriority,
  Worker,
  type Prerenderer,
  type QueuePublisher,
  type Realm,
  type VirtualNetwork,
} from '@cardstack/runtime-common';
import {
  enableShadowIndex,
  shadowIndexConcurrencyGroup,
} from '@cardstack/runtime-common/jobs/shadow-index';
import { PgQueueRunner, type PgAdapter } from '@cardstack/postgres';
import {
  realmSecretSeed,
  realmServerTestMatrix,
  setupPermissionedRealmCached,
  testCreatePrerenderAuth,
  testRealmServerMatrixUsername,
  waitUntil,
} from './helpers/index.ts';

const testRealm = new URL('http://127.0.0.1:4445/test/');
const mango = `${testRealm}mango.json`;
const vangogh = `${testRealm}vangogh.json`;

function personDoc(firstName: string) {
  return {
    data: {
      attributes: { firstName },
      meta: {
        adoptsFrom: { module: rri('./person'), name: 'Person' },
      },
    },
  };
}

interface ShadowJobRow {
  id: number;
  status: string;
  priority: number;
  concurrency_group: string;
  args: {
    urls: string[];
    spawningIndexPasses: { jobId: number; passId: string }[];
    coalescedPublishes: number | null;
  };
}

interface ShadowIndexRow {
  url: string;
  verdict: string;
  reason: string | null;
  node_row: unknown;
  browser_generation: number | null;
  browser_cost_ms: number | null;
  pass_id: string | null;
  pass_committed_at: string | null;
  checked_at: string;
}

module(basename(import.meta.filename), function (hooks) {
  let realm: Realm;
  let dbAdapter: PgAdapter;
  let publisher: QueuePublisher;
  let virtualNetwork: VirtualNetwork;

  setupPermissionedRealmCached(hooks, {
    mode: 'beforeEach',
    realmURL: testRealm,
    permissions: { '*': ['read'] },
    fileSystem: {
      'person.gts': `
        import { contains, field, CardDef } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";
        export class Person extends CardDef {
          @field firstName = contains(StringField);
        }
      `,
      'mango.json': personDoc('Mango'),
      'vangogh.json': personDoc('Van Gogh'),
    },
    onRealmSetup(args) {
      realm = args.testRealm;
      dbAdapter = args.dbAdapter;
      publisher = args.publisher;
      virtualNetwork = args.virtualNetwork;
    },
  });

  hooks.afterEach(function () {
    enableShadowIndex(false);
  });

  async function shadowJobs(): Promise<ShadowJobRow[]> {
    return (await dbAdapter.execute(
      `select id, status, priority, concurrency_group, args from jobs
        where job_type = 'shadow_index' order by id`,
    )) as unknown as ShadowJobRow[];
  }

  async function shadowRows(): Promise<ShadowIndexRow[]> {
    return (await dbAdapter.execute(
      `select url, verdict, reason, node_row, browser_generation,
              browser_cost_ms, pass_id, pass_committed_at, checked_at
         from shadow_index order by url`,
    )) as unknown as ShadowIndexRow[];
  }

  // Everything the shadow must never change: every boxel_index row, whole.
  async function boxelIndexFingerprint(): Promise<string> {
    let [row] = (await dbAdapter.execute(
      `select md5(coalesce(string_agg(b::text, '|' order by url, type), '')) as fingerprint
         from boxel_index b`,
    )) as { fingerprint: string }[];
    return row.fingerprint;
  }

  async function writeCard(path: string, firstName: string) {
    await realm.write(path, JSON.stringify(personDoc(firstName)));
  }

  // A worker on the shadow-index lane, as `--shadowIndexCount` starts one:
  // claiming at the shadow tier and registering only `shadow_index`.
  async function startShadowWorker(): Promise<PgQueueRunner> {
    let runner = new PgQueueRunner({
      adapter: dbAdapter,
      workerId: 'shadow-index-test-worker',
      priority: shadowIndexPriority,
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
      // The shadow job renders nothing.
      prerenderer: {} as Prerenderer,
      createPrerenderAuth: testCreatePrerenderAuth,
      shadowIndexOnly: true,
    });
    await worker.run();
    return runner;
  }

  async function waitForShadowJobs(
    predicate: (jobs: ShadowJobRow[]) => boolean,
    timeoutMessage: string,
  ): Promise<ShadowJobRow[]> {
    let jobs: ShadowJobRow[] = [];
    await waitUntil(
      async () => {
        jobs = await shadowJobs();
        return predicate(jobs);
      },
      { timeout: 20000, interval: 50, timeoutMessage },
    );
    return jobs;
  }

  test('with the shadow off, an index pass enqueues no shadow_index job', async function (assert) {
    await writeCard('mango.json', 'Mango Off');
    // The enqueue is fire-and-forget; give one that shouldn't exist the time
    // one that should would take to land.
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.deepEqual(await shadowJobs(), [], 'no shadow_index job');
  });

  test('with the shadow on, a committed index pass enqueues a shadow_index job for the URLs it indexed on the shadow lane, and completes without it', async function (assert) {
    enableShadowIndex(true);
    await writeCard('mango.json', 'Mango On');
    // No worker in this test claims the shadow tier, so the pass completed
    // with its shadow job still unclaimed: the pass never waits on it.
    let [job] = await waitForShadowJobs(
      (jobs) => jobs.length > 0,
      'expected the index pass to enqueue a shadow_index job',
    );
    assert.strictEqual(job.status, 'unfulfilled', 'the job is still queued');
    assert.strictEqual(
      job.priority,
      shadowIndexPriority,
      'at the shadow tier, below every other lane',
    );
    assert.strictEqual(
      job.concurrency_group,
      shadowIndexConcurrencyGroup(realm.url),
      'in the realm’s own shadow group',
    );
    assert.deepEqual(job.args.urls, [mango], 'for the indexed URL');
    assert.notOk(
      'realmUsername' in job.args,
      'naming no realm user, which the job never reads',
    );
    assert.strictEqual(job.args.spawningIndexPasses.length, 1);
    let [pass] = job.args.spawningIndexPasses;
    let commits = (await dbAdapter.execute(
      `select job_id from realm_index_commits where realm_url = $1 and pass_id = $2`,
      { bind: [realm.url, pass.passId] },
    )) as { job_id: number }[];
    assert.deepEqual(
      commits.map((c) => Number(c.job_id)),
      [pass.jobId],
      'naming the pass that committed the write',
    );
  });

  test('pending shadow jobs of a realm coalesce into one, waiting on every spawning pass', async function (assert) {
    enableShadowIndex(true);
    await writeCard('mango.json', 'Mango One');
    await waitForShadowJobs(
      (jobs) => jobs.length === 1,
      'expected the first write to enqueue a shadow_index job',
    );
    await writeCard('vangogh.json', 'Van Gogh Two');
    let jobs = await waitForShadowJobs(
      (jobs) => jobs[0]?.args.urls.length === 2,
      'expected the second write to join the pending shadow_index job',
    );
    assert.strictEqual(jobs.length, 1, 'one job for the realm');
    let [job] = jobs;
    assert.deepEqual(
      [...job.args.urls].sort(),
      [mango, vangogh],
      'carrying both passes’ URLs',
    );
    assert.strictEqual(
      new Set(job.args.spawningIndexPasses.map((p) => p.passId)).size,
      2,
      'and waiting on both passes',
    );
    assert.strictEqual(job.args.coalescedPublishes, 1);
  });

  test('the shadow job waits for its spawning pass on the ledger, records each URL as rejected, and never writes boxel_index', async function (assert) {
    // A job that names a pass not yet on the ledger, spawned by a job that is
    // still queued, as a running index pass's job is.
    let spawner = await publisher.publish({
      jobType: 'shadow-index-test-spawner',
      concurrencyGroup: null,
      timeout: 60,
      args: {},
    });
    let passId = 'shadow-index-test-pass';
    await publisher.publish({
      jobType: 'shadow_index',
      concurrencyGroup: shadowIndexConcurrencyGroup(realm.url),
      priority: shadowIndexPriority,
      timeout: 60,
      args: {
        realmURL: realm.url,
        urls: [mango, vangogh, `${testRealm}missing.json`],
        spawningIndexPasses: [{ jobId: spawner.id, passId }],
        coalescedPublishes: null,
        droppedUrls: null,
      },
    });
    let before = await boxelIndexFingerprint();
    let runner = await startShadowWorker();
    try {
      await waitUntil(
        async () =>
          (await shadowJobs()).some((job) => job.status === 'unfulfilled') &&
          (
            (await dbAdapter.execute(
              `select 1 from job_reservations r join jobs j on j.id = r.job_id
                where j.job_type = 'shadow_index' and r.completed_at is null`,
            )) as unknown[]
          ).length > 0,
        { timeout: 20000, interval: 50 },
      );
      await new Promise((resolve) => setTimeout(resolve, 1000));
      assert.deepEqual(
        await shadowRows(),
        [],
        'the claimed job records nothing while its spawning pass has not committed',
      );

      let [{ generation }] = (await dbAdapter.execute(
        `select generation from boxel_index where url = $1 and type = 'instance'`,
        { bind: [mango] },
      )) as { generation: number }[];
      let committedAt = Date.now();
      await dbAdapter.execute(
        `insert into realm_index_commits
           (realm_url, generation, base_generation, pass_id, job_id, committed_at)
         values ($1, 1000000, 999999, $2, $3, $4)`,
        { bind: [realm.url, passId, spawner.id, committedAt] },
      );

      await waitUntil(
        async () => (await shadowJobs())[0]?.status === 'resolved',
        {
          timeout: 20000,
          interval: 50,
          timeoutMessage:
            'expected the shadow job to finish once its pass committed',
        },
      );
      let rows = await shadowRows();
      assert.deepEqual(
        rows.map((row) => [row.url, row.verdict, row.reason, row.node_row]),
        [
          [mango, 'rejected', 'node-producer-unavailable', null],
          [vangogh, 'rejected', 'node-producer-unavailable', null],
        ],
        'each URL with a committed row is rejected until the Node producer exists; a URL with no row is skipped',
      );
      let mangoRow = rows[0];
      assert.strictEqual(
        mangoRow.browser_generation,
        generation,
        'recording the generation of the committed row it read',
      );
      assert.strictEqual(
        typeof mangoRow.browser_cost_ms,
        'number',
        'and the browser index visit’s cost',
      );
      assert.ok(
        Number(mangoRow.checked_at) >= committedAt,
        'checked only after the spawning pass committed',
      );
      assert.strictEqual(
        await boxelIndexFingerprint(),
        before,
        'boxel_index is unchanged',
      );
    } finally {
      await runner.destroy();
    }
  });

  test('a shadow failure never fails or blocks an index pass', async function (assert) {
    enableShadowIndex(true);
    let runner = await startShadowWorker();
    try {
      // Every shadow job fails: the table it writes is gone.
      await dbAdapter.execute(
        `alter table shadow_index rename to shadow_index_unavailable`,
      );
      await writeCard('mango.json', 'Mango Failing Shadow');
      await waitUntil(
        async () => (await shadowJobs()).some((j) => j.status === 'rejected'),
        {
          timeout: 20000,
          interval: 50,
          timeoutMessage: 'expected the shadow job to fail',
        },
      );

      // And the enqueue itself fails.
      await dbAdapter.execute(`
        create function refuse_shadow_index_job() returns trigger as $$
        begin
          if new.job_type = 'shadow_index' then
            raise exception 'shadow_index enqueue refused for the test';
          end if;
          return new;
        end $$ language plpgsql;
        create trigger refuse_shadow_index_job before insert on jobs
          for each row execute function refuse_shadow_index_job();
      `);
      await writeCard('vangogh.json', 'Van Gogh Refused Shadow');
      // The enqueue is fire-and-forget; give the refused one time to land.
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.notOk(
        (await shadowJobs()).some((j) => j.args.urls.includes(vangogh)),
        'the refused enqueue left no shadow_index job',
      );

      let rows = (await dbAdapter.execute(
        `select url, pristine_doc->'attributes'->>'firstName' as first_name
           from boxel_index where type = 'instance' and url in ($1, $2)
          order by url`,
        { bind: [mango, vangogh] },
      )) as { url: string; first_name: string }[];
      assert.deepEqual(
        rows.map((r) => [r.url, r.first_name]),
        [
          [mango, 'Mango Failing Shadow'],
          [vangogh, 'Van Gogh Refused Shadow'],
        ],
        'both writes indexed while the shadow failed',
      );
    } finally {
      await runner.destroy();
      await dbAdapter.execute(`
        drop trigger if exists refuse_shadow_index_job on jobs;
        drop function if exists refuse_shadow_index_job();
      `);
    }
  });
});
