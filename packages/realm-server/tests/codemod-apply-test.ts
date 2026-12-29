import QUnit from 'qunit';
const { module, test } = QUnit;
import { mkdtempSync } from 'fs';
import { readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { basename, join } from 'path';
import jsonwebtoken from 'jsonwebtoken';
import supertest, { type SuperTest, type Test } from 'supertest';
import { dirSync } from 'tmp';

import {
  cancelRunningJobsInLaneFamily,
  Deferred,
  param,
  query,
  SupportedMimeType,
  type QueuePublisher,
  type QueueRunner,
  type Realm,
} from '@cardstack/runtime-common';
import type { RealmReport } from '@cardstack/runtime-common/codemod/realm-report';
import { setCodemodVersion } from '@cardstack/runtime-common/indexer-version';
import {
  CODEMOD_APPLY_CONCURRENCY_GROUP,
  enqueueCodemodBatchAdvance,
} from '@cardstack/runtime-common/jobs/codemod-batch';
import { enqueueCodemodDryRuns } from '@cardstack/runtime-common/jobs/codemod-dry-run';
import type { CodemodBatchResult } from '@cardstack/runtime-common/tasks/codemod-apply';
import type { AppliedCodemod } from '@cardstack/runtime-common/tasks/codemod-dry-run';
import type { RewriteRealmFiles } from '@cardstack/runtime-common/tasks/index';
import { PostgresChangeJournal, type PgAdapter } from '@cardstack/postgres';
import { DEFAULT_GROUPING_LIMITS } from '@cardstack/realm-historian/src/grouper';
import { Heartbeat } from '@cardstack/realm-historian/src/health';
import { Historian } from '@cardstack/realm-historian/src/historian';
import { GitRealmHistoryReader } from '@cardstack/realm-historian/src/reader';
import { insertSourceRealmInRegistry } from '../lib/realm-registry-writes.ts';
import { requestRealmRewrite } from '../lib/worker-request-forwarder.ts';
import type { RealmHttpServer } from '../server.ts';
import {
  closeServer,
  createJWT,
  createVirtualNetwork,
  matrixURL,
  realmSecretSeed,
  runTestRealmServerWithRealms,
  setupDB,
  setupTestDatabaseTemplate,
  testPort,
  waitUntil,
} from './helpers/index.ts';

// Batches of the BXL codemod, run by a worker against realms on one realm
// server, with realm-historian recording them in-process.

const ORIGIN = `http://127.0.0.1:${testPort(4446)}`;
const GARDEN = `${ORIGIN}/garden/`;
const ORCHARD = `${ORIGIN}/orchard/`;
const SHARED = `${ORIGIN}/shared/`;
const OWNER = '@node-test_realm:localhost';
const DAY_MS = 24 * 60 * 60 * 1000;
const WAIT = { timeout: 60_000, interval: 100 };

const IMPORTS = `import { CardDef, contains, field } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
`;
const LABEL = `export const label = (s: string) => s ?? 'no label';
`;
const POT = `${IMPORTS}
export class Pot extends CardDef {
  @field name = contains(StringField);
  @field copy = contains(StringField, { computeVia() { return this.name; } });
}
`;

const FILES: Record<string, Record<string, string>> = {
  [GARDEN]: {
    // `title` needs a helper in text.ts, and `age` can't be converted.
    'plant.gts': `${IMPORTS}import { label } from './text';

export class Plant extends CardDef {
  @field name = contains(StringField);
  @field title = contains(StringField, { computeVia() { return label(this.name); } });
  @field age = contains(StringField, { computeVia() { return String(Date.now() * 0); } });
}
`,
    'text.ts': LABEL,
    'pot.gts': POT,
    'fern.json': JSON.stringify({
      data: {
        type: 'card',
        attributes: { name: 'Fern' },
        meta: { adoptsFrom: { module: './plant', name: 'Plant' } },
      },
    }),
  },
  // Its one field needs a helper in the shared realm.
  [ORCHARD]: {
    'tree.gts': `${IMPORTS}import { label } from '${SHARED}text';

export class Tree extends CardDef {
  @field name = contains(StringField);
  @field title = contains(StringField, { computeVia() { return label(this.name); } });
}
`,
  },
  [SHARED]: { 'text.ts': LABEL },
};
const REALMS = Object.keys(FILES);

interface CodemodRow {
  state: string;
  skip_reason: string | null;
  report: RealmReport | null;
  applied: AppliedCodemod[];
  applying: unknown;
  reverted: string[];
}

interface Batch {
  finished: boolean;
  paused_reason: string | null;
  waiting: string[];
  in_flight: { realmURL: string }[];
  results: CodemodBatchResult[];
}

module(basename(import.meta.filename), function (hooks) {
  let historyRoot = mkdtempSync(join(tmpdir(), 'codemod-apply-'));
  let realmsRoot: string;
  let realms: Map<string, Realm>;
  let dbAdapter: PgAdapter;
  let publisher: QueuePublisher;
  let server: RealmHttpServer;
  let request: SuperTest<Test>;
  let historian: Historian | undefined;
  // Every rewrite the worker asks for goes through this. A test replaces it to
  // act around one.
  let rewrite: RewriteRealmFiles;

  let sendRewrite: RewriteRealmFiles = (realmURL, files, opts) =>
    requestRealmRewrite({
      realmURL,
      files,
      ...opts,
      urlMappings: [[ORIGIN, new URL(ORIGIN)]],
      secret: realmSecretSeed,
    });

  async function start(args: {
    dbAdapter: PgAdapter;
    publisher: QueuePublisher;
    runner: QueueRunner;
  }) {
    let root = dirSync().name;
    let started = await runTestRealmServerWithRealms({
      ...args,
      realmsRootPath: root,
      virtualNetwork: createVirtualNetwork(),
      matrixURL,
      rewriteRealmFiles: (...rewriteArgs) => rewrite(...rewriteArgs),
      realms: REALMS.map((url) => ({
        realmURL: new URL(url),
        fileSystem: FILES[url],
        permissions: {
          '*': ['read'],
          [OWNER]: ['read', 'write', 'realm-owner'],
        },
        history: {
          journal: new PostgresChangeJournal(),
          reader: new GitRealmHistoryReader({ historyRoot }),
        },
      })),
    });
    return { root, ...started };
  }

  let templateDatabase = setupTestDatabaseTemplate(hooks, {
    key: [import.meta.filename, FILES],
    build: async (args) => {
      let { testRealmHttpServer } = await start(args);
      return () => closeServer(testRealmHttpServer);
    },
  });

  // Each test brings up three realms, and runs up to four batches.
  hooks.beforeEach(function (assert) {
    assert.timeout(180_000);
  });

  setupDB(hooks, {
    templateDatabase,
    beforeEach: async (_dbAdapter, _publisher, runner) => {
      dbAdapter = _dbAdapter;
      publisher = _publisher;
      rewrite = sendRewrite;
      setCodemodVersion('test-version');
      await rm(historyRoot, { recursive: true, force: true });
      let started = await start({ dbAdapter, publisher, runner });
      realmsRoot = started.root;
      realms = new Map(started.realms.map((realm) => [realm.url, realm]));
      server = started.testRealmHttpServer;
      request = supertest(server);
      for (let [index, url] of REALMS.entries()) {
        await insertSourceRealmInRegistry(dbAdapter, {
          url,
          diskId: `realm_${index}`,
          ownerUsername: 'node-test_realm',
        });
        await query(dbAdapter, [
          `INSERT INTO realm_history_state (realm_id, enabled)
             SELECT id, true FROM realm_registry WHERE url =`,
          param(url),
          'ON CONFLICT (realm_id) DO UPDATE SET enabled = true',
        ]);
      }
      startHistorian();
      // A realm's first write makes its snapshot, which gives it a HEAD.
      for (let url of REALMS) {
        await realms.get(url)!.write('notes.txt', 'first\n');
        await recorded(url);
      }
      await enqueueCodemodDryRuns(publisher, REALMS);
      await jobsDone('codemod-dry-run');
    },
    afterEach: async () => {
      await historian?.stop();
      historian = undefined;
      await closeServer(server);
    },
  });

  hooks.after(async function () {
    await rm(historyRoot, { recursive: true, force: true });
  });

  function startHistorian() {
    historian = new Historian({
      db: dbAdapter,
      historyRoot,
      realmsRoot,
      heartbeat: new Heartbeat(),
      pollMs: 50,
      lease: {
        shardCount: 1,
        taskCount: 1,
        renewMs: 200,
        expiryMs: 5000,
        holder: 'codemod-apply-test',
      },
      recording: {
        limits: {
          ...DEFAULT_GROUPING_LIMITS,
          quietPeriodMs: 50,
          maxAgeMs: 200,
        },
        clockGraceMs: 0,
      },
      background: { kinds: [] },
    });
    historian.run().catch(() => {});
  }

  // Waits until realm-historian has recorded every write to a realm.
  async function recorded(url: string) {
    await waitUntil(
      async () => {
        let [row] = await query(dbAdapter, [
          `SELECT h.head IS NOT NULL AND h.cursor_seq >=
              (SELECT max(seq) FROM realm_change_events e WHERE e.realm_id = r.id)
              AS recorded
            FROM realm_registry r JOIN realm_history_state h ON h.realm_id = r.id
           WHERE r.url =`,
          param(url),
        ]);
        return row?.recorded === true;
      },
      { ...WAIT, timeoutMessage: `${url} was never recorded` },
    );
  }

  async function jobsDone(jobType: string) {
    await waitUntil(
      async () =>
        (
          await query(dbAdapter, [
            `SELECT 1 FROM jobs WHERE status = 'unfulfilled' AND job_type =`,
            param(jobType),
          ])
        ).length === 0,
      { ...WAIT, timeoutMessage: `expected every ${jobType} job to end` },
    );
  }

  async function row(url: string): Promise<CodemodRow> {
    let [found] = await query(dbAdapter, [
      'SELECT * FROM realm_codemods WHERE realm_url =',
      param(url),
    ]);
    return found as unknown as CodemodRow;
  }

  function operator(
    method: 'post' | 'patch',
    path: string,
    body: unknown,
    scope = 'codemod',
  ) {
    let token = jsonwebtoken.sign({ operator: scope }, realmSecretSeed, {
      audience: ORIGIN,
      expiresIn: '5m',
    });
    return request[method](path)
      .set('Accept', 'application/json')
      .set('Content-Type', 'application/json')
      .set('Authorization', `Bearer ${token}`)
      .send(JSON.stringify(body));
  }

  async function startBatch(body: Record<string, unknown>): Promise<string[]> {
    let response = await operator('post', '/_codemod/batches', {
      waiveNotice: true,
      ...body,
    });
    if (response.status !== 202) {
      throw new Error(`answered ${response.status}: ${response.text}`);
    }
    return response.body.realmURLs;
  }

  async function changeBatch(action: string) {
    let response = await operator('patch', '/_codemod/batches/open', {
      action,
    });
    if (response.status !== 200) {
      throw new Error(`answered ${response.status}: ${response.text}`);
    }
  }

  async function lastBatch(): Promise<Batch> {
    let [batch] = await query(dbAdapter, [
      `SELECT *, finished_at IS NOT NULL AS finished FROM codemod_batches
        ORDER BY id DESC LIMIT 1`,
    ]);
    return batch as unknown as Batch;
  }

  // Advances the open batch, as the cron does, until nothing is under way and
  // it has finished or paused.
  async function settled(): Promise<Batch> {
    let batch: Batch;
    await waitUntil(
      async () => {
        await enqueueCodemodBatchAdvance(publisher);
        await jobsDone('codemod-batch-advance');
        batch = await lastBatch();
        return (
          batch.finished ||
          (batch.paused_reason !== null && batch.in_flight.length === 0)
        );
      },
      {
        ...WAIT,
        timeoutMessage: () => `the batch stayed at ${JSON.stringify(batch)}`,
      },
    );
    return batch!;
  }

  async function runBatch(body: Record<string, unknown>): Promise<Batch> {
    await startBatch(body);
    return await settled();
  }

  function onDisk(url: string, path: string): Promise<string> {
    return readFile(
      join(realmsRoot, `realm_${REALMS.indexOf(url)}`, path),
      'utf8',
    );
  }

  async function events(url: string): Promise<number> {
    let [{ count }] = (await query(dbAdapter, [
      `SELECT count(*)::int AS count FROM realm_change_events e
         JOIN realm_registry r ON r.id = e.realm_id WHERE r.url =`,
      param(url),
    ])) as { count: number }[];
    return count;
  }

  async function fern() {
    let [{ search_doc }] = (await query(dbAdapter, [
      `SELECT search_doc FROM boxel_index WHERE type = 'instance' AND url =`,
      param(`${GARDEN}fern.json`),
    ])) as { search_doc: Record<string, unknown> }[];
    return { name: search_doc.name, title: search_doc.title };
  }

  async function invoke(
    url: string,
    name: string,
    data: Record<string, unknown>,
  ): Promise<Record<string, any>> {
    let realm = realms.get(url)!;
    let response = await request
      .post(`${new URL(url).pathname}_operations`)
      .set('Accept', SupportedMimeType.BoxelOperations)
      .set('Content-Type', SupportedMimeType.BoxelOperations)
      .set(
        'Authorization',
        `Bearer ${createJWT(realm, OWNER, ['read', 'write', 'realm-owner'])}`,
      )
      .send(
        JSON.stringify({
          'boxel:operations': [
            { op: 'invoke', 'boxel:name': name, href: url, data },
          ],
        }),
      );
    if (response.status !== 200) {
      throw new Error(`${name} answered ${response.status}: ${response.text}`);
    }
    return response.body['atomic:results'][0];
  }

  // Restores a realm to a revision, as `boxel realm revert` does.
  async function revertTo(url: string, revision: string) {
    let { previewToken } = await invoke(url, 'dryRunRevert', { revision });
    await invoke(url, 'revertHistory', { revision, previewToken });
    await recorded(url);
  }

  // Writes a file as its owner, without waiting for it to be indexed: the one
  // worker can be busy with the conversion the edit is made during.
  async function editGarden(path: string, content: string) {
    await realms.get(GARDEN)!.write(path, content, { waitForIndex: false });
  }

  // Replaces the next rewrites with ones that call `before` first.
  function beforeRewrites(
    before: (realmURL: string, attempt: number) => Promise<void>,
  ) {
    let attempt = 0;
    rewrite = async (realmURL, files, opts) => {
      await before(realmURL, ++attempt);
      return await sendRewrite(realmURL, files, opts);
    };
  }

  test('converts a realm as one revision, a second batch changes nothing, and what its owner undoes stays undone', async function (assert) {
    let before = await fern();
    assert.deepEqual(before, { name: 'Fern', title: 'Fern' });

    let batch = await runBatch({ realmURLs: [GARDEN] });

    assert.true(batch.finished);
    assert.strictEqual(batch.paused_reason, null);
    assert.deepEqual(batch.results, [
      { realmURL: GARDEN, outcome: 'converted' },
    ]);
    let converted = await row(GARDEN);
    assert.strictEqual(converted.state, 'partly-converted');
    assert.strictEqual(converted.applying, null);
    assert.strictEqual(converted.applied.length, 1);
    let [applied] = converted.applied;
    assert.deepEqual(applied.files.map(({ path }) => path).sort(), [
      'plant.gts',
      'pot.gts',
      'text.ts',
    ]);
    assert.deepEqual(
      applied.fields.map(
        ({ module, definition, field }) => `${module} ${definition}.${field}`,
      ),
      ['plant.gts Plant.title', 'pot.gts Pot.copy'],
    );
    assert.true(applied.noticeWaived);
    let { revisions } = await invoke(GARDEN, 'readHistory', {});
    assert.strictEqual(revisions[0].id, applied.revision);
    assert.strictEqual(revisions[1].id, applied.previousRevision);
    assert.false(
      (await onDisk(GARDEN, 'plant.gts')).includes('return label(this.name)'),
    );
    assert.deepEqual(await fern(), before, 'the card indexes as it did');

    let count = await events(GARDEN);
    let again = await runBatch({ realmURLs: [GARDEN] });
    assert.deepEqual(again.results, [
      { realmURL: GARDEN, outcome: 'nothing-to-convert' },
    ]);
    assert.strictEqual(await events(GARDEN), count, 'nothing was written');

    await revertTo(GARDEN, applied.previousRevision!);
    for (let path of ['plant.gts', 'pot.gts', 'text.ts']) {
      assert.strictEqual(await onDisk(GARDEN, path), FILES[GARDEN][path]);
    }
    count = await events(GARDEN);
    let afterRevert = await runBatch({ realmURLs: [GARDEN] });
    assert.strictEqual(afterRevert.results[0].outcome, 'nothing-to-convert');
    assert.strictEqual(await events(GARDEN), count, 'nothing was written');
    assert.deepEqual((await row(GARDEN)).reverted, [
      'plant.gts',
      'pot.gts',
      'text.ts',
    ]);

    let asked = await runBatch({ realmURLs: [GARDEN], includeReverted: true });
    assert.strictEqual(asked.results[0].outcome, 'converted');
    let last = await row(GARDEN);
    assert.deepEqual(last.reverted, []);
    assert.strictEqual(last.applied.length, 2);
  });

  test('converts a file as its owner left it, whether edited after the dry run or as the commit is made', async function (assert) {
    await editGarden('pot.gts', `// after the dry run\n${POT}`);
    beforeRewrites(async (_realmURL, attempt) => {
      if (attempt === 1) {
        await editGarden('text.ts', `// during the commit\n${LABEL}`);
      }
    });

    let batch = await runBatch({ realmURLs: [GARDEN] });

    assert.deepEqual(batch.results, [
      { realmURL: GARDEN, outcome: 'converted' },
    ]);
    let pot = await onDisk(GARDEN, 'pot.gts');
    assert.true(pot.startsWith('// after the dry run\n'), pot);
    assert.false(pot.includes('return this.name'), pot);
    let text = await onDisk(GARDEN, 'text.ts');
    assert.true(text.includes('// during the commit\n'), text);
    assert.notStrictEqual(text, `// during the commit\n${LABEL}`);
    assert.strictEqual((await row(GARDEN)).applied.length, 1);
  });

  test('a field whose helper goes in a file that keeps changing is left, and the rest are converted', async function (assert) {
    beforeRewrites(async (_realmURL, attempt) => {
      await editGarden('text.ts', `// edit ${attempt}\n${LABEL}`);
    });

    let batch = await runBatch({ realmURLs: [GARDEN] });

    assert.deepEqual(batch.results, [
      {
        realmURL: GARDEN,
        outcome: 'converted',
        leftOut: { [GARDEN]: ['text.ts'] },
      },
    ]);
    assert.true(
      (await onDisk(GARDEN, 'plant.gts')).includes('return label(this.name)'),
    );
    assert.strictEqual(await onDisk(GARDEN, 'text.ts'), `// edit 3\n${LABEL}`);
    let { applied, state } = await row(GARDEN);
    assert.deepEqual(
      applied[0].fields.map(({ module }) => module),
      ['pot.gts'],
    );
    assert.strictEqual(state, 'reported', 'there is more to convert');
  });

  test('a helper another realm needs is committed there first', async function (assert) {
    let commits: string[] = [];
    beforeRewrites(async (realmURL) => {
      commits.push(realmURL);
    });

    let batch = await runBatch({ realmURLs: [ORCHARD] });

    assert.deepEqual(batch.results, [
      { realmURL: ORCHARD, outcome: 'converted' },
    ]);
    assert.deepEqual(commits, [SHARED, ORCHARD]);
    let [helper] = (await row(SHARED)).applied;
    assert.strictEqual(helper.forRealm, ORCHARD);
    assert.ok(helper.revision);
    assert.deepEqual(helper.fields, []);
    let [own] = (await row(ORCHARD)).applied;
    assert.strictEqual(own.forRealm, undefined);
    assert.ok(own.revision);
    assert.strictEqual((await row(ORCHARD)).state, 'converted');
  });

  test('a helper another realm put back is not given to it again', async function (assert) {
    await runBatch({ realmURLs: [ORCHARD] });
    let [helper] = (await row(SHARED)).applied;
    let [own] = (await row(ORCHARD)).applied;
    await revertTo(ORCHARD, own.previousRevision!);
    await revertTo(SHARED, helper.previousRevision!);
    let count = await events(SHARED);

    let batch = await runBatch({
      realmURLs: [ORCHARD],
      includeReverted: true,
    });

    assert.strictEqual(batch.results[0].outcome, 'nothing-to-convert');
    assert.strictEqual(await events(SHARED), count);
    assert.strictEqual(
      await onDisk(ORCHARD, 'tree.gts'),
      FILES[ORCHARD]['tree.gts'],
    );
  });

  test('a realm is left alone in its notice period, when archived, and when nothing records its history', async function (assert) {
    let refused = async (body: Record<string, unknown> = {}) => {
      let count = await events(GARDEN);
      let batch = await runBatch({ realmURLs: [GARDEN], ...body });
      assert.strictEqual(await events(GARDEN), count, 'nothing was written');
      assert.strictEqual(batch.paused_reason, null, 'the batch goes on');
      return batch.results[0].refusal;
    };
    let release = (at: number) =>
      query(dbAdapter, [
        'UPDATE realm_codemods SET notice_released_at =',
        param(at),
        'WHERE realm_url =',
        param(GARDEN),
      ]);

    assert.strictEqual(
      await refused({ waiveNotice: false }),
      'in-notice-period',
      'with no notice given',
    );
    await release(Date.now() - 13 * DAY_MS);
    assert.strictEqual(
      await refused({ waiveNotice: false }),
      'in-notice-period',
      'a day short of it',
    );
    assert.deepEqual(
      await startBatch({ next: 10, waiveNotice: false }),
      [],
      'no realm is ready',
    );

    await query(dbAdapter, [
      'INSERT INTO realm_metadata (url, archived_at) VALUES (',
      param(GARDEN),
      `, now()) ON CONFLICT (url) DO UPDATE SET archived_at = now()`,
    ]);
    assert.strictEqual(await refused(), 'archived');
    await query(dbAdapter, [
      'UPDATE realm_metadata SET archived_at = NULL WHERE url =',
      param(GARDEN),
    ]);

    let record = (enabled: boolean) =>
      query(dbAdapter, [
        `UPDATE realm_history_state SET enabled = ${enabled}
          WHERE realm_id = (SELECT id FROM realm_registry WHERE url =`,
        param(GARDEN),
        ')',
      ]);
    await record(false);
    assert.strictEqual(await refused(), 'no-history');
    await record(true);

    await release(Date.now() - 15 * DAY_MS);
    assert.deepEqual(await startBatch({ next: 10, waiveNotice: false }), [
      GARDEN,
    ]);
    assert.strictEqual((await settled()).results[0].outcome, 'converted');
    assert.strictEqual((await row(GARDEN)).applied[0].noticeWaived, undefined);
  });

  test('a paused batch finishes the realm under way, and starts the next once resumed', async function (assert) {
    let asked = new Deferred<void>();
    let release = new Deferred<void>();
    beforeRewrites(async (_realmURL, attempt) => {
      if (attempt === 1) {
        asked.fulfill();
        await release.promise;
      }
    });
    await startBatch({ realmURLs: [GARDEN, ORCHARD] });
    await asked.promise;
    let second = await operator('post', '/_codemod/batches', {
      realmURLs: [ORCHARD],
    });
    assert.strictEqual(second.status, 409, 'one batch is open at a time');

    await changeBatch('pause');
    release.fulfill();
    let paused = await settled();

    assert.false(paused.finished);
    assert.strictEqual(paused.paused_reason, 'operator');
    assert.deepEqual(
      paused.results.map(({ realmURL, outcome }) => [realmURL, outcome]),
      [[GARDEN, 'converted']],
    );
    assert.deepEqual(paused.waiting, [ORCHARD]);
    assert.deepEqual((await row(ORCHARD)).applied, []);

    await changeBatch('resume');
    let done = await settled();
    assert.true(done.finished);
    assert.deepEqual(
      done.results.map(({ realmURL, outcome }) => [realmURL, outcome]),
      [
        [GARDEN, 'converted'],
        [ORCHARD, 'converted'],
      ],
    );
  });

  test('a batch pauses when a card that indexed cleanly has an error row after the commit', async function (assert) {
    rewrite = async (realmURL, files, opts) => {
      let answer = await sendRewrite(realmURL, files, opts);
      await editGarden('plant.gts', 'export const plant = ;\n');
      return answer;
    };

    let batch = await runBatch({ realmURLs: [GARDEN, ORCHARD] });

    assert.false(batch.finished);
    assert.strictEqual(batch.paused_reason, 'new-error-rows');
    assert.deepEqual(batch.results, [
      {
        realmURL: GARDEN,
        outcome: 'converted',
        newErrors: [`${GARDEN}fern.json`],
      },
    ]);
    assert.deepEqual(batch.waiting, [ORCHARD]);

    await changeBatch('cancel');
    let canceled = await settled();
    assert.true(canceled.finished);
    assert.deepEqual((await row(ORCHARD)).applied, []);
  });

  test('a commit whose answer is lost is sent again and recorded once', async function (assert) {
    let sent = 0;
    rewrite = async (...args) => {
      let answer = await sendRewrite(...args);
      if (++sent === 1) {
        throw new Error('the connection closed');
      }
      return answer;
    };

    let batch = await runBatch({ realmURLs: [GARDEN] });

    assert.strictEqual(sent, 2);
    assert.strictEqual(batch.results[0].outcome, 'converted');
    let { applied } = await row(GARDEN);
    assert.strictEqual(applied.length, 1);
    assert.ok(applied[0].revision);
  });

  test('a commit whose job died before recording it is recorded by the next one', async function (assert) {
    let landed = new Deferred<void>();
    let release = new Deferred<void>();
    rewrite = async (...args) => {
      let answer = await sendRewrite(...args);
      landed.fulfill();
      await release.promise;
      throw new Error(`the worker died after ${answer.kind}`);
    };
    await startBatch({ realmURLs: [GARDEN] });
    await landed.promise;
    await cancelRunningJobsInLaneFamily(
      dbAdapter,
      CODEMOD_APPLY_CONCURRENCY_GROUP,
    );
    let died = await settled();
    assert.true(died.finished, 'no realm is left to resume with');
    assert.strictEqual(died.paused_reason, 'failed');
    assert.deepEqual((await row(GARDEN)).applied, []);
    release.fulfill();
    rewrite = sendRewrite;

    let batch = await runBatch({ realmURLs: [GARDEN] });

    assert.strictEqual(batch.results[0].outcome, 'nothing-to-convert');
    let { applied, applying } = await row(GARDEN);
    assert.strictEqual(applying, null);
    assert.strictEqual(applied.length, 1);
    assert.strictEqual(applied[0].files.length, 3);
    assert.ok(applied[0].revision, 'with its revision');
  });

  test('only an operator token for the codemod starts or changes a batch, of realms that exist', async function (assert) {
    let body = { realmURLs: [GARDEN] };
    let refused = await operator('post', '/_codemod/batches', body, 'boxes');
    assert.strictEqual(refused.status, 401);
    for (let malformed of [
      {},
      { realmURLs: [] },
      { realmURLs: GARDEN },
      { next: 0 },
      { ...body, next: 1 },
      { ...body, atOnce: 0 },
      { ...body, waiveNotice: 'yes' },
      { next: 1, includeReverted: true },
    ]) {
      let response = await operator('post', '/_codemod/batches', malformed);
      assert.strictEqual(response.status, 400, JSON.stringify(malformed));
    }
    let unknown = await operator('post', '/_codemod/batches', {
      realmURLs: [GARDEN, `${ORIGIN}/nowhere/`],
    });
    assert.strictEqual(unknown.status, 404);
    assert.strictEqual(await lastBatch(), undefined);

    let path = '/_codemod/batches/open';
    let bad = await operator('patch', path, { action: 'stop' });
    assert.strictEqual(bad.status, 400);
    let none = await operator('patch', path, { action: 'pause' });
    assert.strictEqual(none.status, 404, 'no batch is open');
  });
});
