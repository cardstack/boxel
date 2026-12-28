import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import jsonwebtoken from 'jsonwebtoken';
import sinon from 'sinon';
import supertest, { type SuperTest, type Test } from 'supertest';

import {
  insertPermissions,
  logger,
  rri,
  type QueuePublisher,
  type Realm,
} from '@cardstack/runtime-common';
import { convertRealm } from '@cardstack/runtime-common/codemod/convert-realm';
import type { RealmReport } from '@cardstack/runtime-common/codemod/realm-report';
import { computeContentHash } from '@cardstack/runtime-common/content-hash';
import { setIndexerVersion } from '@cardstack/runtime-common/indexer-version';
import {
  CODEMOD_DRY_RUN_SLOTS,
  codemodDryRunConcurrencyGroup,
  enqueueCodemodDryRuns,
} from '@cardstack/runtime-common/jobs/codemod-dry-run';
import { NODE_INDEX_CHANNEL } from '@cardstack/runtime-common/node-index-log';
import type { PgAdapter } from '@cardstack/postgres';
import {
  deleteRegistryRowByUrl,
  insertSourceRealmInRegistry,
} from '../lib/realm-registry-writes.ts';
import {
  realmSecretSeed,
  setupPermissionedRealmCached,
  waitUntil,
} from './helpers/index.ts';

const ORIGIN = 'http://127.0.0.1:4445';
const garden = `${ORIGIN}/garden/`;
const OWNER = '@node-test_realm:localhost';
const VERSION = 'test-version';

const IMPORTS = `import { CardDef, contains, field } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
`;
// One field converts and one can't. `SECRET` marks text no report or log line
// may hold.
const PLANT = `${IMPORTS}import { label } from './text';

export class Plant extends CardDef {
  static displayName = 'SECRET plant';
  @field name = contains(StringField);
  @field title = contains(StringField, { computeVia() { return label(this.name); } });
  @field age = contains(StringField, { computeVia() { return Date.now(); } });
}
`;
const TEXT = `export const label = (s: string) => s ?? 'SECRET label';
`;
const NOTHING_TO_CONVERT = `${IMPORTS}
export class Plant extends CardDef {
  static displayName = 'Plant';
  @field name = contains(StringField);
}
`;

interface CodemodRow {
  realm_url: string;
  state: string;
  skip_reason: string | null;
  report: RealmReport | null;
  translator_version: string;
  job_id: number;
  dry_run_at: string;
  applied: unknown[];
}

interface DryRunJob {
  id: number;
  status: string;
  concurrency_group: string;
  priority: number;
  result: unknown;
}

module(basename(import.meta.filename), function (hooks) {
  let realm: Realm;
  let dbAdapter: PgAdapter;
  let publisher: QueuePublisher;
  let request: SuperTest<Test>;

  setupPermissionedRealmCached(hooks, {
    mode: 'beforeEach',
    realmURL: new URL(garden),
    permissions: {
      '*': ['read'],
      [OWNER]: ['read', 'write', 'realm-owner'],
    },
    fileSystem: {
      'plant.gts': PLANT,
      'text.ts': TEXT,
      'fern.json': {
        data: {
          attributes: { name: 'SECRET fern' },
          meta: { adoptsFrom: { module: rri('./plant'), name: 'Plant' } },
        },
      },
    },
    onRealmSetup(args) {
      realm = args.testRealm;
      dbAdapter = args.dbAdapter;
      publisher = args.publisher;
      request = supertest(args.testRealmHttpServer);
    },
  });

  hooks.beforeEach(async function () {
    setIndexerVersion(VERSION);
    await insertSourceRealmInRegistry(dbAdapter, {
      url: garden,
      diskId: 'garden',
      ownerUsername: 'node-test_realm',
    });
  });

  hooks.afterEach(function () {
    sinon.restore();
  });

  async function rows(): Promise<CodemodRow[]> {
    return (await dbAdapter.execute(
      'SELECT * FROM realm_codemods ORDER BY realm_url',
    )) as unknown as CodemodRow[];
  }

  async function row(realmURL = garden): Promise<CodemodRow | undefined> {
    return (await rows()).find(({ realm_url }) => realm_url === realmURL);
  }

  async function dryRunJobs(): Promise<DryRunJob[]> {
    return (await dbAdapter.execute(
      `SELECT id, status, concurrency_group, priority, result FROM jobs
        WHERE job_type = 'codemod-dry-run' ORDER BY id`,
    )) as unknown as DryRunJob[];
  }

  function requestDryRuns(
    body: unknown,
    claims: Record<string, unknown> = { operator: 'codemod' },
  ) {
    let token = jsonwebtoken.sign(claims, realmSecretSeed, {
      audience: ORIGIN,
      expiresIn: '5m',
    });
    return request
      .post('/_codemod/dry-runs')
      .set('Accept', 'application/json')
      .set('Content-Type', 'application/json')
      .set('Authorization', `Bearer ${token}`)
      .send(JSON.stringify(body));
  }

  async function dryRunsDone(): Promise<DryRunJob[]> {
    let jobs: DryRunJob[] = [];
    await waitUntil(
      async () => {
        jobs = await dryRunJobs();
        return (
          jobs.length > 0 &&
          jobs.every(({ status }) => status !== 'unfulfilled')
        );
      },
      {
        timeout: 30000,
        interval: 50,
        timeoutMessage: 'expected every codemod dry run to end',
      },
    );
    return jobs;
  }

  async function run(body: unknown = { realmURL: garden }) {
    let response = await requestDryRuns(body);
    if (response.status !== 202) {
      throw new Error(`answered ${response.status}: ${response.text}`);
    }
    return await dryRunsDone();
  }

  async function markApplied() {
    await dbAdapter.execute(
      `UPDATE realm_codemods SET applied = '[{"revision":"abc123"}]'
        WHERE realm_url = $1`,
      { bind: [garden] },
    );
  }

  async function sourceOf(path: string): Promise<string> {
    let response = await request
      .get(`/garden/${path}`)
      .set('Accept', 'application/vnd.card+source');
    return response.text;
  }

  async function indexFingerprint() {
    let [index] = (await dbAdapter.execute(
      `SELECT count(*)::integer AS rows,
              md5(string_agg(b::text, '|' ORDER BY url, type)) AS fingerprint
         FROM boxel_index b`,
    )) as { rows: number; fingerprint: string }[];
    return index;
  }

  test('stores the report of a realm with something to convert, and changes neither its files nor its index', async function (assert) {
    let before = await indexFingerprint();
    assert.true(before.rows > 0, 'the realm is indexed');

    let [job] = await run();

    assert.strictEqual(job.status, 'resolved');
    assert.strictEqual(job.priority, 1, 'at the system priority');
    let stored = (await row())!;
    assert.strictEqual(stored.state, 'reported');
    assert.strictEqual(stored.skip_reason, null);
    assert.strictEqual(stored.translator_version, VERSION);
    assert.strictEqual(stored.job_id, job.id);
    assert.deepEqual(stored.applied, []);
    let report = stored.report!;
    assert.strictEqual(report.realm, garden);
    assert.deepEqual(report.summary, {
      definitions: {
        converted: 0,
        'partly-converted': 1,
        commented: 0,
        'not-converted': 0,
      },
      fields: { converted: 1, left: 1 },
      reasons: { 'reads-clock': 1 },
    });
    assert.deepEqual(
      report.files
        .filter(({ changed }) => changed)
        .map(({ module, contentHash, needs }) => [module, contentHash, needs]),
      [
        [`${garden}plant.gts`, computeContentHash(PLANT), [`${garden}text.ts`]],
        [`${garden}text.ts`, computeContentHash(TEXT), []],
      ],
      'with the hash of the authored source of each file it would change',
    );
    assert.notOk(JSON.stringify(stored).includes('SECRET'));

    assert.strictEqual(await sourceOf('plant.gts'), PLANT);
    assert.strictEqual(await sourceOf('text.ts'), TEXT);
    assert.deepEqual(await indexFingerprint(), before);
  });

  test('logs what it found as codes and counts', async function (assert) {
    // Emits an event, so the channel's logger is there to listen to.
    await run();
    let info = sinon.stub(logger(NODE_INDEX_CHANNEL), 'info');

    let job = (await run()).at(-1)!;

    let events = info.args
      .map(([line]) => JSON.parse(line as string))
      .filter(({ event }) => event === 'codemod-dry-run');
    assert.strictEqual(events.length, 1);
    let [{ dryRunMs, ...event }] = events;
    assert.strictEqual(typeof dryRunMs, 'number');
    assert.deepEqual(event, {
      channel: NODE_INDEX_CHANNEL,
      event: 'codemod-dry-run',
      realmURL: garden,
      jobId: job.id,
      state: 'reported',
      definitionsConverted: 0,
      definitionsPartlyConverted: 1,
      definitionsCommented: 0,
      definitionsNotConverted: 0,
      fieldsConverted: 1,
      fieldsLeft: 1,
      reasons: { 'reads-clock': 1 },
      filesToChange: 2,
      filesUnread: 0,
      translatorVersion: VERSION,
    });
  });

  test('a rerun after an edit replaces the report', async function (assert) {
    await run();
    let first = (await row())!;
    await realm.write('plant.gts', NOTHING_TO_CONVERT);

    await run();

    let second = (await row())!;
    assert.strictEqual(second.state, 'nothing-to-do');
    assert.deepEqual(second.report!.definitions, []);
    assert.true(second.job_id > first.job_id);
    assert.true(Number(second.dry_run_at) > Number(first.dry_run_at));
    assert.strictEqual((await rows()).length, 1);
  });

  test('a realm the codemod was applied to is converted or partly converted, and keeps the history of it', async function (assert) {
    let sources: Record<string, string> = {
      [`${garden}plant.gts`]: PLANT,
      [`${garden}text.ts`]: TEXT,
    };
    let { files } = await convertRealm({
      realm: garden,
      modules: Object.keys(sources),
      lookupModule: async (identifier) => {
        let moduleURL = Object.keys(sources).find((url) =>
          url.startsWith(identifier),
        );
        return moduleURL
          ? { moduleURL, realm: garden, source: sources[moduleURL] }
          : 'non-realm';
      },
    });
    await run();
    await markApplied();
    for (let { moduleURL, source } of files) {
      await realm.write(moduleURL.slice(garden.length), source);
    }

    await run();
    let partly = (await row())!;
    assert.strictEqual(partly.state, 'partly-converted');
    assert.deepEqual(partly.report!.summary.reasons, { 'reads-clock': 1 });
    assert.deepEqual(partly.applied, [{ revision: 'abc123' }]);

    await realm.write('plant.gts', NOTHING_TO_CONVERT);
    await run();
    let converted = (await row())!;
    assert.strictEqual(converted.state, 'converted');
    assert.deepEqual(converted.applied, [{ revision: 'abc123' }]);

    await realm.write('plant.gts', PLANT);
    await run();
    let edited = (await row())!;
    assert.strictEqual(edited.state, 'reported', 'there is more to convert');
    assert.deepEqual(edited.applied, [{ revision: 'abc123' }]);
  });

  test('a realm whose files come from a repo is skipped, with no report', async function (assert) {
    await run();
    await dbAdapter.execute(
      `UPDATE realm_registry SET kind = 'bootstrap' WHERE url = $1`,
      { bind: [garden] },
    );

    await run();

    let stored = (await row())!;
    assert.strictEqual(stored.state, 'skipped');
    assert.strictEqual(stored.skip_reason, 'repo-backed');
    assert.strictEqual(stored.report, null);
  });

  test('a realm that is archived, or that no account here owns, is skipped', async function (assert) {
    await dbAdapter.execute(
      `INSERT INTO realm_metadata (url, archived_at) VALUES ($1, now())
       ON CONFLICT (url) DO UPDATE SET archived_at = EXCLUDED.archived_at`,
      { bind: [garden] },
    );
    await run();
    assert.strictEqual((await row())!.skip_reason, 'archived');

    await dbAdapter.execute(
      `UPDATE realm_metadata SET archived_at = NULL WHERE url = $1`,
      { bind: [garden] },
    );
    await dbAdapter.execute(
      `DELETE FROM realm_user_permissions WHERE realm_url = $1`,
      { bind: [garden] },
    );
    await run();
    assert.strictEqual((await row())!.skip_reason, 'no-local-owner');
  });

  test('deleting a realm deletes its row, and a dry run already queued for it stores nothing', async function (assert) {
    await run();
    assert.ok(await row());

    await deleteRegistryRowByUrl(dbAdapter, garden);
    assert.deepEqual(await rows(), []);

    await enqueueCodemodDryRuns(publisher, [garden]);
    let jobs = await dryRunsDone();
    assert.deepEqual(jobs.at(-1)!.result, { realmURL: garden, state: null });
    assert.deepEqual(await rows(), []);
  });

  test('a run of every realm runs one job per realm in a fixed number of slots, past a realm that fails', async function (assert) {
    // A realm whose server can't be reached, which goes first in its slot.
    let unreachable = 'http://127.0.0.1:1/aaa/';
    await insertSourceRealmInRegistry(dbAdapter, {
      url: unreachable,
      diskId: 'aaa',
      ownerUsername: 'node-test_realm',
    });
    await insertPermissions(dbAdapter, new URL(unreachable), {
      [OWNER]: ['read', 'write', 'realm-owner'],
    });
    let repoBacked = Array.from(
      { length: 8 },
      (_, i) => `http://127.0.0.1:1/repo-${i}/`,
    );
    for (let url of repoBacked) {
      await dbAdapter.execute(
        `INSERT INTO realm_registry (url, kind, disk_id, owner_username)
         VALUES ($1, 'bootstrap', $1, 'system')`,
        { bind: [url] },
      );
    }
    assert.true(
      repoBacked.some(
        (url) =>
          codemodDryRunConcurrencyGroup(url) ===
          codemodDryRunConcurrencyGroup(unreachable),
      ),
      'a realm waits behind the one that fails',
    );
    let registered = (await dbAdapter.execute(
      'SELECT url FROM realm_registry',
    )) as { url: string }[];

    let jobs = await run({ all: true });

    assert.strictEqual(jobs.length, registered.length, 'one job per realm');
    assert.strictEqual(
      new Set(jobs.map((job) => job.concurrency_group)).size,
      CODEMOD_DRY_RUN_SLOTS,
    );
    assert.strictEqual(
      jobs.filter(({ status }) => status === 'rejected').length,
      1,
    );
    assert.strictEqual(await row(unreachable), undefined);
    for (let url of repoBacked) {
      assert.strictEqual((await row(url))?.skip_reason, 'repo-backed', url);
    }
    assert.strictEqual((await row())!.state, 'reported');
  });

  test('only an operator token for the codemod starts a dry run, of a realm that exists', async function (assert) {
    let refused = await requestDryRuns(
      { realmURL: garden },
      { operator: 'system-keys' },
    );
    assert.strictEqual(refused.status, 401);
    for (let body of [
      {},
      { realmURL: garden, all: true },
      { all: false },
      { realmURL: 1 },
    ]) {
      let malformed = await requestDryRuns(body);
      assert.strictEqual(malformed.status, 400, JSON.stringify(body));
    }
    let unknown = await requestDryRuns({ realmURL: `${ORIGIN}/nowhere/` });
    assert.strictEqual(unknown.status, 404);
    assert.deepEqual(await dryRunJobs(), []);
  });
});
