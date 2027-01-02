import QUnit from 'qunit';
const { module, test } = QUnit;
import { copyFileSync, readFileSync, statSync, utimesSync } from 'fs';
import { createRequire } from 'module';
import { basename, dirname, join } from 'path';

import {
  baseRealm,
  DiskTimeoutError,
  IndexWriter,
  insertPermissions,
  logger,
  param,
  rri,
  shadowIndexPriority,
  Worker,
  type NodeIndexVisitTimings,
  type Prerenderer,
  type QueuePublisher,
  type Realm,
  type VirtualNetwork,
} from '@cardstack/runtime-common';
import {
  enableShadowIndex,
  shadowIndexConcurrencyGroup,
} from '@cardstack/runtime-common/jobs/shadow-index';
import { NODE_INDEX_CHANNEL } from '@cardstack/runtime-common/node-index-log';
import { NodeDefinitions } from '@cardstack/runtime-common/node-definitions/node-definitions';
import {
  readRowHistory,
  type RowHistory,
} from '@cardstack/runtime-common/node-definitions/row-history';
import { batchesToCheck } from '@cardstack/runtime-common/shadow-index/check-rows';
import { PgQueueRunner, type PgAdapter } from '@cardstack/postgres';
import sinon from 'sinon';
import { removeRealmDatabaseArtifacts } from '../handlers/realm-destruction-utils.ts';
import { readFromDisk } from '../lib/disk-reader.ts';
import { lookupPlatformIconModuleIR } from '../lib/platform-icon-modules.ts';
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
const pair = `${testRealm}pair.json`;
const slow = `${testRealm}slow.json`;
const oversized = `${testRealm}oversized.json`;
const owner = '@node-test_realm:localhost';
const VERSION = 'test-version';
const Person = `${testRealm}person/Person`;

const require = createRequire(import.meta.url);
const BACKFILL = join(
  dirname(require.resolve('@cardstack/postgres/package.json')),
  'migrations-removal',
  '1798647829573_backfill-shadow-row-history.js',
);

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

function cardOf(
  name: string,
  attributes: Record<string, unknown> = {},
  links: Record<string, string> = {},
) {
  return {
    data: {
      attributes,
      relationships: Object.fromEntries(
        Object.entries(links).map(([field, self]) => [
          field,
          { links: { self } },
        ]),
      ),
      meta: { adoptsFrom: { module: rri('./formulas'), name } },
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

interface RowCheckRow extends ShadowIndexRow {
  indexer_version: string | null;
  definition: string | null;
  differences:
    | { column: string; path: string; url?: string; code?: string }[]
    | null;
  node_cost_ms: number | null;
  node_visit: NodeIndexVisitTimings | null;
  failed_fields: { field: string; limit?: string }[] | null;
}

module(basename(import.meta.filename), function (hooks) {
  let realm: Realm;
  let dbAdapter: PgAdapter;
  let publisher: QueuePublisher;
  let virtualNetwork: VirtualNetwork;
  let realmPath: string;

  setupPermissionedRealmCached(hooks, {
    mode: 'beforeEach',
    realmURL: testRealm,
    permissions: {
      '*': ['read'],
      [owner]: ['read', 'write', 'realm-owner'],
    },
    fileSystem: {
      'person.gts': `
        import { contains, field, CardDef } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";
        export class Person extends CardDef {
          @field firstName = contains(StringField);
        }
      `,
      'formulas.gts': `
        import { contains, field, linksTo, CardDef } from "@cardstack/base/card-api";
        import NumberField from "@cardstack/base/number";
        import StringField from "@cardstack/base/string";
        import { bxl, jq } from "@cardstack/bxl";
        import { Person } from "./person";
        export const loadThree = () => import("https://packages.example/three@0.160.0");
        export class Pair extends CardDef {
          @field friend = linksTo(() => Person);
          @field friendName = contains(StringField, { computeVia: bxl(jq\`.friend.firstName\`) });
          @field greeting = contains(StringField, { computeVia: bxl(jq\`"Hi " + .friendName\`) });
        }
        export class Slow extends CardDef {
          @field slow = contains(NumberField, { computeVia: bxl(jq\`[range(30000)] | length\`) });
        }
        export class Oversized extends CardDef {
          @field memory = contains(NumberField, { computeVia: bxl(jq\`("a" * 100000000) | length\`) });
          @field regex = contains(StringField, { computeVia: bxl(jq\`"aa" | sub("(?:a{0,1000}){0,1000}"; "b")\`) });
        }
      `,
      // A file with the name of a module.
      'person.json': '{"about": "people"}',
      'mango.json': personDoc('Mango'),
      'vangogh.json': personDoc('Van Gogh'),
      'frida.json': personDoc('Frida'),
      'pair.json': cardOf('Pair', {}, { friend: './frida.json' }),
      'slow.json': cardOf('Slow'),
      'oversized.json': cardOf('Oversized'),
      // Its module has no such export.
      'gone.json': cardOf('Gone', {}, { friend: './frida.json' }),
    },
    onRealmSetup(args) {
      realm = args.testRealm;
      dbAdapter = args.dbAdapter;
      publisher = args.publisher;
      virtualNetwork = args.virtualNetwork;
      realmPath = args.testRealmPath;
    },
  });

  hooks.afterEach(function () {
    sinon.restore();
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

  async function historyOf(definition: string): Promise<RowHistory> {
    return (await readRowHistory(dbAdapter, [definition])).get(definition)!;
  }

  // A worker on the shadow-index lane, as `--shadowIndexCount` starts one:
  // claiming at the shadow tier and registering only `shadow_index`.
  async function startShadowWorker(
    options: Partial<ConstructorParameters<typeof Worker>[0]> = {},
  ): Promise<PgQueueRunner> {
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
      ...options,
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
        'each URL with a committed row is rejected in a process that runs no Node indexer; a URL with no row is skipped',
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

  module('with the Node indexer', function (hooks) {
    // Called before each read the Node indexer makes of a module.
    let onFetch: ((url: string) => Promise<void>) | undefined;
    // The display name a tab gives each definition it builds, when set.
    let displayNameInTab: string | undefined;
    // Whether each job in a test runs in the same process, which keeps the
    // modules it has parsed.
    let isSameProcess: boolean;
    let nodeDefinitions: NodeDefinitions | undefined;

    hooks.beforeEach(async function () {
      isSameProcess = false;
      nodeDefinitions = undefined;
      onFetch = undefined;
      displayNameInTab = undefined;
      realmsRootPath = undefined;
      onDiskReader = undefined;
      onDiskRead = undefined;
      // A deployed realm server's database lists the base realm. The test
      // stack's base realm is in another database.
      await insertPermissions(dbAdapter, new URL(baseRealm.url), {
        '*': ['read'],
        '@base_realm:localhost': ['read', 'realm-owner'],
      });
      // As it lists every realm it serves.
      await dbAdapter.execute(
        `insert into realm_registry (url, kind, disk_id, owner_username)
         values ($1, 'source', 'test', 'node-test_realm')`,
        { bind: [realm.url] },
      );
      // Each test writes the realm's files again beside an index built from an
      // earlier copy. A check takes a file whose modified time isn't its row's
      // as one that changed.
      let files = (await dbAdapter.execute(
        `select url, last_modified from boxel_index
          where type = 'file' and realm_url = $1`,
        { bind: [realm.url] },
      )) as { url: string; last_modified: string }[];
      for (let { url, last_modified } of files) {
        utimesSync(
          join(realmPath, url.slice(realm.url.length)),
          Number(last_modified),
          Number(last_modified),
        );
      }
    });

    function makeNodeDefinitions(
      getAuthedFetch: ConstructorParameters<
        typeof NodeDefinitions
      >[0]['getAuthedFetch'],
    ) {
      return new NodeDefinitions({
        dbAdapter,
        virtualNetwork,
        matrixServerName: 'localhost',
        indexerVersion: VERSION,
        lookupIconModuleIR: lookupPlatformIconModuleIR,
        getAuthedFetch,
      });
    }

    // A tab that builds the definitions the Node indexer does. The realm's own
    // modules have the entries a real tab built when the realm was indexed, and
    // rendering the base realm's dozens is what `node-definitions-test` leaves
    // out too.
    function agreeingTab(): Prerenderer {
      let definitions = makeNodeDefinitions(async () => virtualNetwork.fetch);
      return {
        async prerenderModule({ url }) {
          let found = await definitions.entryOf(url);
          let entry = structuredClone(found!.entry);
          for (let definition of Object.values(entry.definitions)) {
            if (displayNameInTab && definition.type === 'definition') {
              definition.definition.displayName = displayNameInTab;
            }
          }
          return {
            id: url,
            status: 'ready',
            nonce: '1',
            isShimmed: false,
            lastModified: 0,
            createdAt: 0,
            deps: entry.deps,
            definitions: entry.definitions,
          };
        },
      } as Partial<Prerenderer> as Prerenderer;
    }

    // Set for a worker that has the volume the realms' files sit on.
    let realmsRootPath: string | undefined;
    // Called each time a job has made a reader of that volume.
    let onDiskReader: (() => Promise<void>) | undefined;
    // Called before each read such a reader makes.
    let onDiskRead: (() => Promise<void>) | undefined;

    async function checkRowsOf(...urls: string[]): Promise<RowCheckRow[]> {
      await publisher.publish<unknown>({
        jobType: 'shadow_index',
        concurrencyGroup: shadowIndexConcurrencyGroup(realm.url),
        priority: shadowIndexPriority,
        timeout: 120,
        args: {
          realmURL: realm.url,
          urls,
          spawningIndexPasses: [],
          coalescedPublishes: null,
          droppedUrls: null,
        },
      });
      let runner = await startShadowWorker({
        prerenderer: agreeingTab(),
        nodeVisitSettings: {
          iconsURL: process.env.ICONS_URL ?? 'http://localhost:4206',
        },
        readFromDisk: realmsRootPath
          ? async (realmURL, overHTTP) => {
              let reader = await readFromDisk({
                dbAdapter,
                realmsRootPath: realmsRootPath!,
              })(realmURL, overHTTP);
              await onDiskReader?.();
              if (reader === overHTTP) {
                return overHTTP;
              }
              return {
                ...reader,
                readFile: async (url, opts) => {
                  await onDiskRead?.();
                  return await reader.readFile(url, opts);
                },
              };
            }
          : undefined,
        createNodeDefinitions: ({ getAuthedFetch }) => {
          if (!isSameProcess || !nodeDefinitions) {
            nodeDefinitions = makeNodeDefinitions(async (args) => {
              let authedFetch = await getAuthedFetch(args);
              return (async (input: URL, init?: RequestInit) => {
                await onFetch?.(input.href);
                return await authedFetch(input, init);
              }) as typeof globalThis.fetch;
            });
          }
          return nodeDefinitions;
        },
      });
      try {
        await waitUntil(
          async () =>
            (await shadowJobs()).every(
              ({ status }) => status !== 'unfulfilled',
            ),
          { timeout: 60000, timeoutMessage: 'the shadow job did not finish' },
        );
      } finally {
        await runner.destroy();
      }
      return (await dbAdapter.execute(
        `select * from shadow_index order by url`,
      )) as unknown as RowCheckRow[];
    }

    // Adds to the `deps` the browser gave a card's row.
    async function addDeps(card: string, ...deps: string[]) {
      await dbAdapter.execute(
        `update boxel_index set deps = deps || $2::jsonb
          where url = $1 and type = 'instance'`,
        { bind: [card, JSON.stringify(deps)] },
      );
    }

    // The events a job emits on the Node indexer's channel.
    function listen(): () => Record<string, unknown>[] {
      let info = sinon.stub(logger(NODE_INDEX_CHANNEL), 'info');
      return () => info.args.map(([line]) => JSON.parse(line));
    }

    function routesIn(events: Record<string, unknown>[]) {
      return events.filter(({ event }) => event === 'definition-route');
    }

    function jobIdIn(events: Record<string, unknown>[]) {
      return events.find(({ event }) => event === 'shadow-job')!.jobId;
    }

    test('a row both indexers agree on is a match, with what each cost, and boxel_index is unchanged', async function (assert) {
      let before = await boxelIndexFingerprint();
      let events = listen();
      let rows = await checkRowsOf(
        mango,
        pair,
        `${testRealm}person.gts`,
        `${testRealm}missing.json`,
      );
      assert.deepEqual(
        rows.map(({ url, verdict, reason }) => [url, verdict, reason]),
        [
          [mango, 'match', null],
          [pair, 'match', null],
          [`${testRealm}person.gts`, 'match', null],
        ],
        `each file with a committed row matches: ${JSON.stringify(rows.map((row) => row.differences))}`,
      );
      let [, pairRow] = rows;
      assert.strictEqual(pairRow.definition, `${testRealm}formulas/Pair`);
      assert.strictEqual(pairRow.indexer_version, VERSION);
      assert.strictEqual(pairRow.node_row, null, 'a match keeps no row');
      assert.deepEqual(pairRow.failed_fields, []);
      assert.true(pairRow.browser_cost_ms! > 0, 'the browser visit’s cost');
      assert.strictEqual(pairRow.node_cost_ms, pairRow.node_visit!.totalMs);
      assert.true(pairRow.node_visit!.totalMs > 0, 'the Node visit’s cost');
      assert.true(pairRow.node_visit!.evaluations >= 2);
      assert.strictEqual(
        pairRow.node_visit!.linkLoads,
        1,
        'the friend it reads',
      );

      assert.strictEqual(await boxelIndexFingerprint(), before);
      let job = events().find(({ event }) => event === 'shadow-job')!;
      assert.deepEqual(
        [job.matches, job.mismatches, job.rejected, job.failedChecks],
        [3, 0, 0, 0],
      );
      assert.deepEqual(
        routesIn(events()).map(({ definition, route, blocker }) => [
          definition,
          route,
          blocker,
        ]),
        [
          [Person, 'node', undefined],
          [`${testRealm}formulas/Pair`, 'node', undefined],
          ['@cardstack/base/gts-file-def/GtsFileDef', 'node', undefined],
        ],
        'the type of each card, and of a file that is no card, is reported once with its route',
      );
      assert.notOk(
        events().some(({ event }) => event === 'row-verdict'),
        'a match has no event of its own',
      );
    });

    test('a row that differs is a mismatch that names where, and no event holds a field value', async function (assert) {
      await dbAdapter.execute(
        `update boxel_index
            set search_doc = jsonb_set(search_doc, '{firstName}', '"Secret Painter"')
          where url = $1 and type = 'instance'`,
        { bind: [vangogh] },
      );
      let before = await boxelIndexFingerprint();
      let events = listen();
      let [row] = await checkRowsOf(vangogh);
      assert.strictEqual(row.verdict, 'mismatch');
      assert.strictEqual(row.reason, 'search_doc');
      assert.deepEqual(row.differences, [
        { column: 'search_doc', path: 'firstName' },
      ]);
      assert.strictEqual(
        (row.node_row as { instance: { search_doc: { firstName: string } } })
          .instance.search_doc.firstName,
        'Van Gogh',
        'the Node row is kept to look at',
      );
      let event = events().find(({ event }) => event === 'row-verdict')!;
      assert.strictEqual(event.url, vangogh);
      assert.strictEqual(event.verdict, 'mismatch');
      assert.deepEqual(event.differences, ['search_doc firstName']);
      assert.notOk(/Secret|Van Gogh/.test(JSON.stringify(events())));
      assert.strictEqual(await boxelIndexFingerprint(), before);
    });

    // The requests for a file made while `run` runs.
    async function requestsFor(
      url: string,
      run: () => Promise<void>,
    ): Promise<number> {
      let requests = 0;
      let count = async (request: Request) => {
        if (request.url === url) {
          requests++;
        }
        return null;
      };
      virtualNetwork.mount(count, { prepend: true });
      try {
        await run();
      } finally {
        virtualNetwork.unmount(count);
      }
      return requests;
    }

    test('a visit reads its file once, whether or not the realm recorded a hash of it', async function (assert) {
      for (let recorded of [true, false]) {
        if (!recorded) {
          await dbAdapter.execute(
            `update realm_file_meta set content_hash = null, content_size = null
              where realm_url = $1`,
            { bind: [realm.url] },
          );
        }
        let requests = await requestsFor(mango, async () => {
          let [row] = await checkRowsOf(mango);
          assert.strictEqual(row.verdict, 'match');
          assert.strictEqual(row.node_visit!.diskReadMs, undefined);
        });
        assert.strictEqual(requests, 1, `with a recorded hash: ${recorded}`);
      }
    });

    async function giveWorkerTheVolume() {
      await dbAdapter.execute(
        `insert into realm_registry (url, kind, disk_id, owner_username)
         values ($1, 'bootstrap', $2, 'node-test_realm')
         on conflict (url) do update set kind = 'bootstrap', disk_id = $2`,
        { bind: [realm.url, realmPath] },
      );
      realmsRootPath = realmPath;
    }

    test('a realm archived while a job runs stops being read from disk', async function (assert) {
      await giveWorkerTheVolume();
      onDiskReader = async () => {
        await dbAdapter.execute(
          `insert into realm_metadata (url, archived_at) values ($1, now())
           on conflict (url) do update set archived_at = now()`,
          { bind: [realm.url] },
        );
      };
      // Enough files without a row to put the card in the job's second chunk.
      let missing = Array.from(
        { length: 50 },
        (_, i) => `${testRealm}missing-${i}.json`,
      );
      let requests = await requestsFor(mango, async () => {
        await checkRowsOf(...missing, mango);
      });
      assert.true(requests > 0, 'the realm server is asked for the card');
    });

    test('a job fails when the realms’ volume doesn’t answer', async function (assert) {
      await giveWorkerTheVolume();
      onDiskRead = async () => {
        throw new DiskTimeoutError('the disk did not answer');
      };
      let requests = await requestsFor(mango, async () => {
        assert.deepEqual(await checkRowsOf(mango, pair), []);
      });
      let [{ status }] = await shadowJobs();
      assert.strictEqual(status, 'rejected');
      assert.strictEqual(requests, 0, 'the realm server isn’t asked');
    });

    test('a worker with the realms’ volume reads the files it visits there', async function (assert) {
      await giveWorkerTheVolume();
      let requests = await requestsFor(mango, async () => {
        let [row] = await checkRowsOf(mango);
        assert.strictEqual(row.verdict, 'match');
        assert.true(row.node_visit!.diskReadMs! >= 0);
      });
      assert.strictEqual(requests, 0);
    });

    // Makes copies of a card, with its rows, and gives their URLs.
    async function copyMango(count: number): Promise<string[]> {
      let source = join(realmPath, 'mango.json');
      let { mtime } = statSync(source);
      let urls: string[] = [];
      for (let i = 0; i < count; i++) {
        let copy = join(realmPath, `mango-${i}.json`);
        copyFileSync(source, copy);
        utimesSync(copy, mtime, mtime);
        urls.push(`${testRealm}mango-${i}.json`);
      }
      // Every column that names the file names the copy.
      await dbAdapter.execute(
        `insert into boxel_index
         select (jsonb_populate_record(
                  null::boxel_index,
                  replace(to_jsonb(b)::text, 'mango', 'mango-' || i)::jsonb)).*
           from boxel_index b, generate_series(0, $2::int - 1) as i
          where b.url = $1`,
        { bind: [mango, count] },
      );
      return urls;
    }

    test('no file is read once the realms’ volume has stalled', async function (assert) {
      await giveWorkerTheVolume();
      let started = 0;
      onDiskRead = async () => {
        let read = ++started;
        // The first visit waits until the stall is known.
        if (read === 1) {
          await new Promise((resolve) => setTimeout(resolve, 200));
        } else if (read === 6) {
          throw new DiskTimeoutError('the disk did not answer');
        }
      };
      assert.deepEqual(await checkRowsOf(...(await copyMango(20))), []);
      let [{ status }] = await shadowJobs();
      assert.strictEqual(status, 'rejected');
      assert.strictEqual(started, 12, 'only those already under way');
    });

    test('files are read ahead of their visits, whose cost has only the wait', async function (assert) {
      await giveWorkerTheVolume();
      let readMs = 200;
      let started = 0;
      let startedBeforeFirstEnded: number | undefined;
      onDiskRead = async () => {
        started++;
        await new Promise((resolve) => setTimeout(resolve, readMs));
        startedBeforeFirstEnded ??= started;
      };
      let files = await copyMango(20);
      let rows = await checkRowsOf(...files);
      assert.deepEqual(
        rows.map(({ url }) => url).sort(),
        [...files].sort(),
        'every file is checked',
      );
      assert.strictEqual(startedBeforeFirstEnded, 12);
      let visits = rows.flatMap(({ node_visit }) => node_visit ?? []);
      let sum = (key: 'fileReadMs' | 'readWaitMs') =>
        visits.reduce((sum, visit) => sum + visit[key], 0);
      // A timer can end a millisecond early.
      assert.true(sum('fileReadMs') >= visits.length * (readMs - 1));
      assert.true(sum('readWaitMs') >= readMs - 1, 'the first has to wait');
      assert.true(
        sum('readWaitMs') < sum('fileReadMs') / 2,
        `${sum('readWaitMs')} of ${sum('fileReadMs')} ms was waited for`,
      );
      for (let visit of visits) {
        assert.true(visit.totalMs >= visit.readWaitMs);
      }
    });

    test('a job reads a module once for its visits, and once a batch to see whether it has moved', async function (assert) {
      let reads: string[] = [];
      onFetch = async (url) => {
        if (url.startsWith(`${testRealm}person.`)) {
          reads.push(url.slice(testRealm.href.length));
        }
      };
      let rows = await checkRowsOf(...(await copyMango(120)));
      assert.strictEqual(rows.length, 120);
      assert.deepEqual(
        [...new Set(rows.map(({ verdict }) => verdict))],
        ['match'],
      );
      assert.deepEqual(reads, Array(4).fill('person.gts'));
    });

    test('a batch’s first files are read before the batch ahead of it is recorded', async function (assert) {
      await giveWorkerTheVolume();
      let startedBeforeRecording = 0;
      let started = 0;
      onDiskRead = async () => {
        started++;
        let [{ count }] = (await dbAdapter.execute(
          `select count(*)::int as count from shadow_index`,
        )) as { count: number }[];
        if (count === 0) {
          startedBeforeRecording++;
        }
      };
      let rows = await checkRowsOf(...(await copyMango(70)));
      assert.strictEqual(rows.length, 70);
      assert.true(rows.every(({ node_visit }) => node_visit!.diskReadMs! >= 0));
      assert.strictEqual(started, 70, 'each file is read once');
      assert.strictEqual(startedBeforeRecording, 62);
    });

    // Makes a change once a job has read the first files of its second batch,
    // while the first is compared. Gives how many files it has read.
    function onceSecondBatchIsRead(change: () => Promise<void>): () => number {
      let reads = 0;
      onDiskRead = async () => {
        reads++;
      };
      let moduleReads = 0;
      onFetch = async (url) => {
        // The second is made while the first batch is compared.
        if (url !== `${testRealm}person.gts` || ++moduleReads !== 2) {
          return;
        }
        let deadline = Date.now() + 5_000;
        while (reads < 62 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
        await change();
      };
      return () => reads;
    }

    test('a file with an error row is read again after its batch begins', async function (assert) {
      await giveWorkerTheVolume();
      let files = await copyMango(70);
      let edited = files[50];
      // An edit that breaks the card, and the rows its index pass writes.
      let reads = onceSecondBatchIsRead(async () => {
        let source = join(realmPath, 'gone.json');
        let { mtime } = statSync(source);
        let path = join(realmPath, 'mango-50.json');
        copyFileSync(source, path);
        utimesSync(path, mtime, mtime);
        await dbAdapter.execute(`delete from boxel_index where url = $1`, {
          bind: [edited],
        });
        await dbAdapter.execute(
          `insert into boxel_index
           select (jsonb_populate_record(
                    null::boxel_index,
                    replace(to_jsonb(b)::text, 'gone', 'mango-50')::jsonb)).*
             from boxel_index b where b.url = $1`,
          { bind: [`${testRealm}gone.json`] },
        );
      });
      let rows = await checkRowsOf(...files);
      let row = rows.find(({ url }) => url === edited)!;
      assert.deepEqual(
        [row.verdict, row.reason],
        ['match', null],
        JSON.stringify(row.differences),
      );
      assert.strictEqual(
        reads(),
        72,
        'no other file is read twice, and the card the edit links to is read once',
      );
    });

    test('a file read before its batch isn’t taken for a newer one of its size and time', async function (assert) {
      await giveWorkerTheVolume();
      let files = await copyMango(70);
      let edited = files[50];
      // What an index pass records of an edit that keeps both.
      let reads = onceSecondBatchIsRead(async () => {
        let { size } = statSync(join(realmPath, 'mango-50.json'));
        await dbAdapter.execute(
          `insert into realm_file_meta
             (realm_url, file_path, created_at, content_hash, content_size)
           values ($1, 'mango-50.json', 0, 'newer', $2)`,
          { bind: [realm.url, size] },
        );
        await dbAdapter.execute(
          `update boxel_index
              set search_doc = search_doc || '{"contentHash": "newer"}'::jsonb
            where url = $1 and type = 'file'`,
          { bind: [edited] },
        );
      });
      let rows = await checkRowsOf(...files);
      let row = rows.find(({ url }) => url === edited)!;
      assert.deepEqual([row.verdict, row.reason], ['superseded', 'file-moved']);
      assert.strictEqual(reads(), 70, 'it was read before its batch');
    });

    test('what was read from disk for a batch isn’t used once the realm is archived', async function (assert) {
      await giveWorkerTheVolume();
      let files = await copyMango(70);
      let reads = onceSecondBatchIsRead(async () => {
        await dbAdapter.execute(
          `insert into realm_metadata (url, archived_at) values ($1, now())
           on conflict (url) do update set archived_at = now()`,
          { bind: [realm.url] },
        );
      });
      let requests = await requestsFor(files[50], async () => {
        await checkRowsOf(...files);
      });
      assert.true(requests > 0, 'the realm server is asked for the card');
      assert.strictEqual(reads(), 62, 'nothing more is read from disk');
    });

    test('a job fails when the volume doesn’t answer for a file it has no visit for', async function (assert) {
      await giveWorkerTheVolume();
      let reads = 0;
      onDiskRead = async () => {
        if (++reads === 51) {
          throw new DiskTimeoutError('the disk did not answer');
        }
      };
      let files = await copyMango(70);
      // The first of the second batch, and so the 51st read.
      files.splice(50, 0, `${testRealm}missing.json`);
      await checkRowsOf(...files);
      let [{ status }] = await shadowJobs();
      assert.strictEqual(status, 'rejected');
    });

    test('a module edited since it was indexed supersedes the rows that differ for it', async function (assert) {
      isSameProcess = true;
      let [before] = await checkRowsOf(mango);
      assert.strictEqual(before.verdict, 'match');

      let edited = readFileSync(join(realmPath, 'person.gts'), 'utf8').replace(
        'firstName',
        'nickname',
      );
      let serveEdited = async ({ url }: Request) =>
        url === `${testRealm}person.gts`
          ? new Response(edited, {
              headers: { 'content-type': 'application/vnd.card+source' },
            })
          : null;
      await dbAdapter.execute(
        `delete from modules where builder = 'node' and url = $1`,
        { bind: [`${testRealm}person.gts`] },
      );
      await dbAdapter.execute(`delete from shadow_index`);
      virtualNetwork.mount(serveEdited, { prepend: true });
      try {
        let [after] = await checkRowsOf(mango);
        assert.deepEqual(
          [after.verdict, after.reason],
          ['superseded', 'module-moved'],
          JSON.stringify(after.differences),
        );
      } finally {
        virtualNetwork.unmount(serveEdited);
      }
    });

    test('a module edited or deleted since it was indexed supersedes the rows that match without the change', async function (assert) {
      isSameProcess = true;
      let [before] = await checkRowsOf(mango);
      assert.strictEqual(before.verdict, 'match');

      let source = readFileSync(join(realmPath, 'person.gts'), 'utf8');
      let changes: [string, () => Response][] = [
        [
          'edited',
          () =>
            new Response(`${source}\n// Edited.\n`, {
              headers: { 'content-type': 'application/vnd.card+source' },
            }),
        ],
        ['deleted', () => new Response(null, { status: 404 })],
      ];
      for (let [change, respond] of changes) {
        let serveChanged = async ({ url }: Request) =>
          url === `${testRealm}person.gts` ? respond() : null;
        await dbAdapter.execute(`delete from shadow_index`);
        virtualNetwork.mount(serveChanged, { prepend: true });
        try {
          let [after] = await checkRowsOf(mango);
          assert.deepEqual(
            [after.verdict, after.reason],
            ['superseded', 'module-moved'],
            change,
          );
        } finally {
          virtualNetwork.unmount(serveChanged);
        }
      }
    });

    test('a card both indexers fail on is a match, whatever the cards it links to are made of', async function (assert) {
      let [row] = await checkRowsOf(`${testRealm}gone.json`);
      assert.strictEqual(row.verdict, 'match', JSON.stringify(row.differences));
    });

    test('a card with a link that names no URL doesn’t stop the others from being checked', async function (assert) {
      await dbAdapter.execute(
        `update boxel_index
            set pristine_doc = jsonb_set(pristine_doc, '{relationships}',
              coalesce(pristine_doc->'relationships', '{}') || $2::jsonb)
          where url = $1 and type = 'instance'`,
        {
          bind: [
            pair,
            JSON.stringify({ malformed: { links: { self: 'http://' } } }),
          ],
        },
      );
      let rows = await checkRowsOf(mango, pair);
      assert.strictEqual(
        rows.find(({ url }) => url === mango)?.verdict,
        'match',
      );
    });

    test('a module of a package on another server is a dep the Node indexer may leave out', async function (assert) {
      let imported = 'https://packages.example/three@0.160.0/core';
      await addDeps(pair, imported);
      // Not a module of this card's own, but one the tab had loaded.
      await addDeps(mango, `${testRealm}formulas`, imported);
      for (let row of await checkRowsOf(mango, pair)) {
        assert.strictEqual(
          row.verdict,
          'match',
          `${row.url}: ${JSON.stringify(row.differences)}`,
        );
      }
    });

    test('a file on a server that no module comes from is a dep the Node indexer must have', async function (assert) {
      let photo = 'https://files.example/photo.png';
      await addDeps(pair, photo);
      let [row] = await checkRowsOf(pair);
      assert.deepEqual([row.verdict, row.reason], ['mismatch', 'deps']);
      assert.deepEqual(
        row.differences!.filter(({ code }) => !code),
        [{ column: 'deps', path: '', url: photo }],
      );
    });

    // Makes the search doc of a card's row this many characters longer.
    async function growRow(
      card: string,
      chars: number,
      type: 'instance' | 'file' = 'instance',
    ) {
      await dbAdapter.execute(
        `update boxel_index
            set search_doc = search_doc || jsonb_build_object('big', repeat('x', $2::int))
          where url = $1 and type = $3`,
        { bind: [card, chars, type] },
      );
    }

    test('a file whose rows are too large to check is rejected without stopping the job', async function (assert) {
      await growRow(mango, 9_000_000, 'instance');
      await growRow(mango, 9_000_000, 'file');
      let rows = await checkRowsOf(mango, pair);
      assert.deepEqual(
        rows.map(({ url, verdict, reason }) => [url, verdict, reason]),
        [
          [mango, 'rejected', 'row-too-large'],
          [pair, 'match', null],
        ],
      );
    });

    test('files whose rows are large are checked in smaller batches', async function (assert) {
      let batches = async () => {
        let found: string[][] = [];
        for await (let batch of batchesToCheck(
          [mango, pair, `${testRealm}person.gts`],
          { dbAdapter, realmURL: realm.url },
        )) {
          found.push(batch);
        }
        return found;
      };
      assert.deepEqual(await batches(), [
        [mango, pair, `${testRealm}person.gts`],
      ]);
      await growRow(mango, 3_000_000);
      await growRow(pair, 3_000_000);
      assert.deepEqual(await batches(), [
        [mango],
        [pair, `${testRealm}person.gts`],
      ]);
    });

    test('a job whose files all have no row completes', async function (assert) {
      assert.deepEqual(await checkRowsOf(`${testRealm}missing.json`), []);
      let [{ status }] = await shadowJobs();
      assert.strictEqual(status, 'resolved');
    });

    test('a file that changed but kept its modified time is superseded', async function (assert) {
      await dbAdapter.execute(
        `update boxel_index
            set search_doc = jsonb_set(search_doc, '{contentHash}', '"other"')
          where url = $1 and type = 'file'`,
        { bind: [`${testRealm}person.gts`] },
      );
      let [row] = await checkRowsOf(`${testRealm}person.gts`);
      assert.deepEqual([row.verdict, row.reason], ['superseded', 'file-moved']);
    });

    test('an error row whose file changed while the row waited to be written is superseded', async function (assert) {
      await dbAdapter.execute(
        `update boxel_index i
            set diagnostics = jsonb_set(
              i.diagnostics, '{visitStartedAt}',
              to_jsonb((f.last_modified::bigint - 1) * 1000))
           from boxel_index f
          where i.url = $1 and i.type = 'instance'
            and f.url = i.url and f.type = 'file'`,
        { bind: [oversized] },
      );
      let [row] = await checkRowsOf(oversized);
      assert.deepEqual([row.verdict, row.reason], ['superseded', 'file-moved']);
    });

    test('a superseded row has the reason that superseded it, not one of an allowed difference', async function (assert) {
      await dbAdapter.execute(
        `update boxel_index
            set search_doc = jsonb_set(search_doc, '{greeting}', '"Hi Diego"')
          where url = $1 and type = 'instance'`,
        { bind: [pair] },
      );
      await dbAdapter.execute(
        `update boxel_index set generation = generation + 1 where url = $1`,
        { bind: [`${testRealm}frida.json`] },
      );
      let [row] = await checkRowsOf(pair);
      assert.strictEqual(
        row.differences![0].code,
        'loaded-link-spelling',
        'an allowed difference comes first',
      );
      assert.deepEqual(
        [row.verdict, row.reason],
        ['superseded', 'stale-same-realm-read'],
      );
    });

    test('a row written again during the check is superseded', async function (assert) {
      onFetch = async (url) => {
        if (url.startsWith(`${testRealm}person`)) {
          await dbAdapter.execute(
            `update boxel_index set generation = generation + 1 where url = $1`,
            { bind: [mango] },
          );
        }
      };
      let [mangoRow, vangoghRow] = await checkRowsOf(mango, vangogh);
      assert.deepEqual(
        [mangoRow.verdict, mangoRow.reason],
        ['superseded', 'row-moved'],
      );
      assert.strictEqual(mangoRow.node_row, null);
      assert.strictEqual(vangoghRow.verdict, 'match', 'the other row stands');
    });

    test('a formula that runs out of time is a timeout that names the field', async function (assert) {
      // The clock a formula's time limit reads, as a stalled process sees it.
      let { now } = Date;
      let ahead = 0;
      Date.now = () => {
        if (new Error().stack!.includes('runtimeState')) {
          ahead += 100;
        }
        return now() + ahead;
      };
      let rows: RowCheckRow[];
      try {
        rows = await checkRowsOf(slow);
      } finally {
        Date.now = now;
      }
      assert.deepEqual(
        rows.map(({ verdict, reason, failed_fields }) => [
          verdict,
          reason,
          failed_fields,
        ]),
        [
          [
            'timeout',
            'evaluation-time',
            [{ field: 'slow', limit: 'maxMillis' }],
          ],
        ],
      );
      let { lastMatchedAt, lastFailure } = await historyOf(
        `${testRealm}formulas/Slow`,
      );
      assert.strictEqual(lastMatchedAt, null);
      assert.strictEqual(lastFailure?.url, slow, 'it counts as a failure');
    });

    test('a formula over its memory or regex limit is recorded as over budget', async function (assert) {
      let events = listen();
      let [row] = await checkRowsOf(oversized);
      assert.strictEqual(row.verdict, 'mismatch');
      assert.strictEqual(
        row.reason,
        'failed-formula',
        'the browser fails the card, and Node the field',
      );
      assert.deepEqual(row.failed_fields, [
        { field: 'memory', limit: 'maxAllocation' },
        { field: 'regex', limit: 'regexSize' },
      ]);
      let job = events().find(({ event }) => event === 'shadow-job')!;
      assert.strictEqual(job.overBudgetFormulas, 2);
      let { lastFailure, failingCard } = await historyOf(
        `${testRealm}formulas/Oversized`,
      );
      assert.strictEqual(
        lastFailure?.url,
        oversized,
        'it counts, though the browser’s row has no type',
      );
      assert.strictEqual(failingCard?.url, oversized);
    });

    test('a card whose definition fails definition parity is recorded against the definition', async function (assert) {
      await dbAdapter.execute(
        `delete from modules where builder = 'tab' and url = $1`,
        { bind: [`${testRealm}person.gts`] },
      );
      displayNameInTab = 'Someone';
      let [row] = await checkRowsOf(mango);
      assert.strictEqual(row.verdict, 'rejected');
      assert.strictEqual(row.reason, 'definition-mismatch');
      assert.deepEqual(row.differences, []);
      assert.strictEqual(row.definition, Person);
      assert.strictEqual(
        (await readRowHistory(dbAdapter, [Person])).size,
        0,
        'and is no part of how its rows compared',
      );
    });

    test('a definition that isn’t trusted is reported as what holds back each type that reaches it', async function (assert) {
      await checkRowsOf(mango, pair);
      await dbAdapter.execute(
        `update shadow_definitions set verdict = 'mismatch' where name = 'Person'`,
      );
      let events = listen();
      await checkRowsOf(mango, pair);
      let held = {
        channel: NODE_INDEX_CHANNEL,
        event: 'definition-route',
        realmURL: realm.url,
        jobId: jobIdIn(events()),
        route: 'browser',
        blocker: Person,
        cause: 'mismatch',
        reasons: [],
        indexerVersion: VERSION,
      };
      assert.deepEqual(
        routesIn(events()),
        [
          { ...held, definition: Person, path: [] },
          {
            ...held,
            definition: `${testRealm}formulas/Pair`,
            path: ['formula friendName', 'link friend'],
          },
        ],
        'with what leads to it',
      );
    });

    // Changes a value of a committed row's search doc, so that it differs from
    // the one Node computes, or puts it back.
    async function setInSearchDoc(
      url: string,
      type: 'instance' | 'file',
      key: string,
      value: string,
    ) {
      await dbAdapter.execute(
        `update boxel_index
            set search_doc = jsonb_set(search_doc, array[$3], to_jsonb($4::text))
          where url = $1 and type = $2`,
        { bind: [url, type, key, value] },
      );
    }

    test('a definition keeps when its rows matched and failed after shadow_index has forgotten, and a later match mends the card', async function (assert) {
      await setInSearchDoc(vangogh, 'instance', 'firstName', 'Someone');
      let [{ checked_at }] = await checkRowsOf(mango, vangogh);
      let checkedAt = Number(checked_at);
      let failure = { url: vangogh, at: checkedAt, indexerVersion: VERSION };
      let expected: RowHistory = {
        firstCheckedAt: checkedAt,
        lastMatchedAt: checkedAt,
        lastFailure: failure,
        failingCard: failure,
      };
      await dbAdapter.execute(`delete from shadow_index`);
      assert.deepEqual(await historyOf(Person), expected, 'it outlives them');

      let [{ hash }] = (await dbAdapter.execute(
        `select search_doc->>'contentHash' as hash from boxel_index
          where url = $1 and type = 'file'`,
        { bind: [vangogh] },
      )) as { hash: string }[];
      await setInSearchDoc(vangogh, 'file', 'contentHash', 'other');
      let [superseded] = await checkRowsOf(vangogh);
      assert.strictEqual(superseded.verdict, 'superseded');
      assert.deepEqual(
        await historyOf(Person),
        expected,
        'a superseded check changes nothing',
      );
      await setInSearchDoc(vangogh, 'file', 'contentHash', hash);
      await setInSearchDoc(vangogh, 'instance', 'firstName', 'Van Gogh');
      await dbAdapter.execute(`delete from shadow_index`);
      let [matched] = await checkRowsOf(vangogh);
      assert.strictEqual(matched.verdict, 'match');
      assert.deepEqual(await historyOf(Person), {
        ...expected,
        lastMatchedAt: Number(matched.checked_at),
        failingCard: null,
      });
    });

    test('a check recorded after a newer one of another realm leaves the newer one in the history', async function (assert) {
      let newer = Date.now() + 60_000;
      let theirs = 'http://127.0.0.1:4445/other/mango.json';
      await dbAdapter.execute(
        `insert into shadow_row_history
           (definition, first_checked_at, last_matched_at, last_failed_at,
            last_failed_url, last_failed_version)
         values ($1, $2, $2, $2, $3, 'new-version')`,
        { bind: [Person, newer, theirs] },
      );
      await setInSearchDoc(vangogh, 'instance', 'firstName', 'Someone');
      let [{ checked_at }] = await checkRowsOf(mango, vangogh);
      let { firstCheckedAt, lastMatchedAt, lastFailure } =
        await historyOf(Person);
      assert.deepEqual(
        { firstCheckedAt, lastMatchedAt, lastFailure },
        {
          firstCheckedAt: Number(checked_at),
          lastMatchedAt: newer,
          lastFailure: {
            url: theirs,
            at: newer,
            indexerVersion: 'new-version',
          },
        },
      );
    });

    test('two error rows that match are no match of the definition, and mend no card', async function (assert) {
      let unloadable = `${testRealm}unloadable.json`;
      let doc = personDoc('Nobody');
      doc.data.meta.adoptsFrom.name = 'Missing';
      await realm.write('unloadable.json', JSON.stringify(doc));
      let [check] = await checkRowsOf(unloadable);
      assert.strictEqual(check.verdict, 'match');
      assert.strictEqual(check.definition, null);
      assert.strictEqual(
        (await readRowHistory(dbAdapter, [`${testRealm}person/Missing`])).size,
        0,
        'a type neither indexer can load has no history',
      );

      await setInSearchDoc(mango, 'instance', 'firstName', 'Someone');
      await checkRowsOf(mango);
      let failed = await historyOf(Person);
      assert.strictEqual(failed.failingCard?.url, mango);
      await realm.delete('person.gts');
      await dbAdapter.execute(`delete from shadow_index`);
      [check] = await checkRowsOf(mango);
      assert.strictEqual(check.verdict, 'match');
      assert.deepEqual(await historyOf(Person), failed);
    });

    test('a card that fails once it is of another type is a failure of the new type', async function (assert) {
      await realm.write('mango.json', JSON.stringify(cardOf('Oversized')));
      let [check] = await checkRowsOf(mango);
      assert.strictEqual(check.verdict, 'mismatch');
      let Oversized = `${testRealm}formulas/Oversized`;
      assert.strictEqual((await historyOf(Oversized)).failingCard?.url, mango);
      assert.strictEqual(
        (await readRowHistory(dbAdapter, [Person])).size,
        0,
        'and none of the old one',
      );
    });

    test('a job still running while its realm is deleted waits for the deletion, and records nothing', async function (assert) {
      await setInSearchDoc(mango, 'instance', 'firstName', 'Someone');
      await checkRowsOf(mango);
      assert.strictEqual((await historyOf(Person)).failingCard?.url, mango);

      let job: Promise<RowCheckRow[]> | undefined;
      await dbAdapter.withTransaction(
        async (querier) => {
          await querier([
            `DELETE FROM realm_registry WHERE url =`,
            param(realm.url),
          ]);
          job = checkRowsOf(mango, vangogh);
          await waitUntil(
            async () =>
              (
                await dbAdapter.execute(
                  `select 1 from pg_stat_activity
                    where datname = current_database()
                      and wait_event_type = 'Lock'`,
                )
              ).length > 0,
            {
              timeout: 60000,
              timeoutMessage: 'the job did not wait for the deletion',
            },
          );
          await removeRealmDatabaseArtifacts({
            dbAdapter,
            realmURL: realm.url,
            querier,
            virtualNetwork,
          });
        },
        { maxAttempts: 1 },
      );
      assert.deepEqual(await job, [], 'no checks');
      assert.strictEqual(
        (await readRowHistory(dbAdapter, [Person])).size,
        0,
        'no history',
      );
      assert.deepEqual(
        await dbAdapter.execute(`select * from shadow_failing_cards`),
        [],
        'no failing card',
      );
    });

    test('a failing card that is deleted, or given another type, no longer counts against the definition', async function (assert) {
      await setInSearchDoc(mango, 'instance', 'firstName', 'Someone');
      await setInSearchDoc(vangogh, 'instance', 'firstName', 'Someone');
      await checkRowsOf(mango, vangogh);
      assert.strictEqual((await historyOf(Person)).failingCard?.url, mango);

      await realm.write('mango.json', JSON.stringify(cardOf('Pair')));
      assert.strictEqual((await historyOf(Person)).failingCard?.url, vangogh);

      await realm.delete('vangogh.json');
      let { failingCard, lastFailure } = await historyOf(Person);
      assert.strictEqual(failingCard, null);
      assert.strictEqual(lastFailure?.url, mango, 'the failure is still known');

      await checkRowsOf(pair);
      assert.deepEqual(
        await dbAdapter.execute(
          `select url from shadow_failing_cards where url = $1`,
          { bind: [vangogh] },
        ),
        [],
        'the next job forgets a deleted card',
      );
    });

    test('a history covers every realm that holds the definition’s cards, from before it was kept', async function (assert) {
      let otherRealm = 'http://127.0.0.1:4445/other/';
      let theirs = `${otherRealm}mango.json`;
      await dbAdapter.execute(
        `insert into realm_registry (url, kind, disk_id, owner_username)
         values ($1, 'source', 'other', 'node-test_realm')`,
        { bind: [otherRealm] },
      );
      await dbAdapter.execute(
        `insert into boxel_index (url, file_alias, realm_url, type, generation, types)
         select $1, $1, $2, type, generation, types from boxel_index
          where url = $3 and type = 'instance'`,
        { bind: [theirs, otherRealm, mango] },
      );
      await dbAdapter.execute(
        `insert into shadow_index
           (realm_url, url, verdict, definition, indexer_version, checked_at)
         values ($1, $2, 'mismatch', $3, 'old-version', 1000)`,
        { bind: [otherRealm, theirs, Person] },
      );
      let backfill: string[] = [];
      require(BACKFILL).up({ sql: (sql: string) => backfill.push(sql) });
      await dbAdapter.withTransaction(async (query) => {
        for (let sql of backfill) {
          await query([sql]);
        }
      });

      let rows = await checkRowsOf(mango);
      let ours = rows.find(({ url }) => url === mango)!;
      assert.strictEqual(ours.verdict, 'match');
      let failure = { url: theirs, at: 1000, indexerVersion: 'old-version' };
      assert.deepEqual(await historyOf(Person), {
        firstCheckedAt: 1000,
        lastMatchedAt: Number(ours.checked_at),
        lastFailure: failure,
        failingCard: failure,
      });
    });
  });
});
