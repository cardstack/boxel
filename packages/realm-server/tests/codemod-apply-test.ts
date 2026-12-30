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
import { codemodReport } from '@cardstack/runtime-common/codemod-notices';
import { setCodemodVersion } from '@cardstack/runtime-common/indexer-version';
import {
  CODEMOD_APPLY_CONCURRENCY_GROUP,
  enqueueCodemodBatchAdvance,
} from '@cardstack/runtime-common/jobs/codemod-batch';
import { enqueueCodemodDryRuns } from '@cardstack/runtime-common/jobs/codemod-dry-run';
import type { CodemodBatchResult } from '@cardstack/runtime-common/tasks/codemod-apply';
import {
  recordPutBacks,
  type AppliedCodemod,
} from '@cardstack/runtime-common/tasks/codemod-dry-run';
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

  // What the report on a realm says is in place of the codemod's conversions.
  async function inPlace(url: string) {
    let { report, applied, reverted } = await row(url);
    let { conversion } = codemodReport(
      {
        report: report!,
        applied,
        reverted,
        reportReleasedAt: 0,
        noticeReleasedAt: null,
        dryRunAt: 0,
      },
      () => true,
      0,
    );
    return {
      revertTo: conversion!.revertTo,
      files: conversion!.files.sort(),
      fields: conversion!.fields
        .map(({ definition, field }) => `${definition}.${field}`)
        .sort(),
    };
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
  async function edit(url: string, path: string, content: string) {
    await realms.get(url)!.write(path, content, { waitForIndex: false });
  }

  async function editGarden(path: string, content: string) {
    await edit(GARDEN, path, content);
  }

  // Waits until a realm's commit and the jobs it caused are done, with the
  // batch still waiting for the commit's revision.
  async function indexed(url: string) {
    await waitUntil(async () => (await row(url)).applied.length > 0, WAIT);
    await jobsDone('codemod-apply');
    await jobsDone('incremental-index');
    await jobsDone('prerender_html');
  }

  // Has the worker die once the next rewrite of `realmURL` has landed: the
  // rewrite's answer comes only when `release` is called, after the queue has
  // given up on the job.
  async function dieAfterRewriting(
    realmURL: string,
    body: Record<string, unknown>,
  ): Promise<{ release: () => void }> {
    let landed = new Deferred<void>();
    let released = new Deferred<void>();
    rewrite = async (...args) => {
      let answer = await sendRewrite(...args);
      if (args[0] === realmURL) {
        landed.fulfill();
        await released.promise;
      }
      return answer;
    };
    await startBatch(body);
    await landed.promise;
    await cancelRunningJobsInLaneFamily(
      dbAdapter,
      CODEMOD_APPLY_CONCURRENCY_GROUP,
    );
    rewrite = sendRewrite;
    return { release: () => released.fulfill() };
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
    assert.ok(last.applied[1].previousRevision);
    assert.strictEqual(
      (await inPlace(GARDEN)).revertTo,
      last.applied[1].previousRevision,
      'undoing it keeps what its owner did after undoing the first conversion',
    );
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
    assert.true(helper.noticeWaived, 'no one had notice of it');
    let [own] = (await row(ORCHARD)).applied;
    assert.strictEqual(own.forRealm, undefined);
    assert.ok(own.revision);
    assert.strictEqual((await row(ORCHARD)).state, 'converted');
  });

  test('a commit whose owner had had the notice does not say it was waived', async function (assert) {
    await query(dbAdapter, [
      'UPDATE realm_codemods SET notice_released_at = 0 WHERE realm_url =',
      param(ORCHARD),
    ]);

    await runBatch({ realmURLs: [ORCHARD] });

    for (let url of [ORCHARD, SHARED]) {
      let [{ noticeWaived }] = (await row(url)).applied;
      assert.strictEqual(noticeWaived, undefined, url);
    }
  });

  test('a file its owner put back and then edited stays theirs', async function (assert) {
    await runBatch({ realmURLs: [GARDEN] });
    let [{ previousRevision }] = (await row(GARDEN)).applied;
    await revertTo(GARDEN, previousRevision!);
    let edited = `// mine\n${POT}`;
    await editGarden('pot.gts', edited);

    await enqueueCodemodDryRuns(publisher, [GARDEN]);
    await jobsDone('codemod-dry-run');

    let { reverted, report } = await row(GARDEN);
    assert.deepEqual(reverted, ['plant.gts', 'pot.gts', 'text.ts']);
    assert.deepEqual(
      report!.files.filter(({ changed }) => changed),
      [],
    );
    let batch = await runBatch({ realmURLs: [GARDEN] });
    assert.strictEqual(batch.results[0].outcome, 'nothing-to-convert');
    assert.strictEqual(await onDisk(GARDEN, 'pot.gts'), edited);
  });

  test('putting a file back undoes only the conversions made since it held that', async function (assert) {
    await runBatch({ realmURLs: [GARDEN] });
    let edited = (await onDisk(GARDEN, 'pot.gts')).replace(
      /}\n$/,
      `  @field again = contains(StringField, { computeVia() { return this.name; } });\n}\n`,
    );
    await editGarden('pot.gts', edited);
    await runBatch({ realmURLs: [GARDEN] });
    await editGarden('pot.gts', edited);
    await enqueueCodemodBatchAdvance(publisher);
    await jobsDone('codemod-batch-advance');

    let { applied, reverted } = await row(GARDEN);
    assert.strictEqual(applied.length, 2);
    assert.deepEqual(reverted, ['pot.gts']);
    let firstStands = {
      revertTo: applied[0].previousRevision,
      files: ['plant.gts', 'pot.gts', 'text.ts'],
      fields: ['Plant.title', 'Pot.copy'],
    };
    assert.deepEqual(await inPlace(GARDEN), firstStands);

    await runBatch({ realmURLs: [GARDEN], includeReverted: true });
    assert.deepEqual((await row(GARDEN)).reverted, []);
    assert.deepEqual(await inPlace(GARDEN), {
      ...firstStands,
      fields: ['Plant.title', 'Pot.again', 'Pot.copy'],
    });

    await editGarden('pot.gts', POT);
    await enqueueCodemodBatchAdvance(publisher);
    await jobsDone('codemod-batch-advance');
    assert.deepEqual(
      await inPlace(GARDEN),
      {
        revertTo: applied[0].previousRevision,
        files: ['plant.gts', 'text.ts'],
        fields: ['Plant.title'],
      },
      'the file is back to before the first conversion',
    );

    await editGarden('pot.gts', `// mine\n${POT}`);
    await runBatch({ realmURLs: [GARDEN], includeReverted: true });
    assert.deepEqual((await row(GARDEN)).reverted, []);
    await editGarden('pot.gts', POT);
    await enqueueCodemodBatchAdvance(publisher);
    await jobsDone('codemod-batch-advance');
    assert.deepEqual((await row(GARDEN)).reverted, ['pot.gts']);
    assert.deepEqual((await inPlace(GARDEN)).fields, ['Plant.title']);
  });

  test('restoring what a conversion wrote brings that conversion back', async function (assert) {
    let advance = async () => {
      await enqueueCodemodBatchAdvance(publisher);
      await jobsDone('codemod-batch-advance');
    };
    await runBatch({ realmURLs: [GARDEN] });
    let first = await onDisk(GARDEN, 'pot.gts');
    await editGarden('pot.gts', POT);
    await advance();
    assert.deepEqual((await row(GARDEN)).reverted, ['pot.gts']);
    await editGarden('pot.gts', first);
    await advance();
    assert.deepEqual((await row(GARDEN)).reverted, []);

    let edited = first.replace(
      /}\n$/,
      `  @field again = contains(StringField, { computeVia() { return this.name; } });\n}\n`,
    );
    await editGarden('pot.gts', edited);
    await runBatch({ realmURLs: [GARDEN] });
    let { applied } = await row(GARDEN);
    assert.strictEqual(applied.length, 2);
    let bothStand = {
      revertTo: applied[0].previousRevision,
      files: ['plant.gts', 'pot.gts', 'text.ts'],
      fields: ['Plant.title', 'Pot.again', 'Pot.copy'],
    };
    assert.deepEqual(await inPlace(GARDEN), bothStand);

    let second = await onDisk(GARDEN, 'pot.gts');
    await editGarden('pot.gts', POT);
    await editGarden('pot.gts', first);
    await advance();
    assert.deepEqual((await row(GARDEN)).reverted, ['pot.gts']);
    assert.deepEqual(await inPlace(GARDEN), {
      ...bothStand,
      fields: ['Plant.title', 'Pot.copy'],
    });
    await editGarden('pot.gts', second);
    await advance();
    assert.deepEqual((await row(GARDEN)).reverted, []);
    assert.deepEqual(await inPlace(GARDEN), bothStand);
  });

  test('a conversion made after an undo stands alone again once restored', async function (assert) {
    let advance = async () => {
      await enqueueCodemodBatchAdvance(publisher);
      await jobsDone('codemod-batch-advance');
    };
    await runBatch({ realmURLs: [GARDEN] });
    let first = await onDisk(GARDEN, 'pot.gts');
    await editGarden('pot.gts', POT);
    await editGarden('pot.gts', `// mine\n${POT}`);
    await runBatch({ realmURLs: [GARDEN], includeReverted: true });
    let second = await onDisk(GARDEN, 'pot.gts');
    let potPutBack = async () =>
      (await row(GARDEN)).applied.map(
        ({ files }) =>
          files.find(({ path }) => path === 'pot.gts')!.putBack ?? false,
      );
    assert.deepEqual(await potPutBack(), [true, false]);

    await editGarden('pot.gts', first);
    await advance();
    assert.deepEqual(await potPutBack(), [false, true]);

    await editGarden('pot.gts', second);
    await advance();
    assert.deepEqual(await potPutBack(), [true, false]);
  });

  test('a file put back after a commit landed and before it was recorded stays put back', async function (assert) {
    await runBatch({ realmURLs: [GARDEN] });
    let first = await onDisk(GARDEN, 'pot.gts');
    await editGarden(
      'pot.gts',
      first.replace(
        /}\n$/,
        `  @field again = contains(StringField, { computeVia() { return this.name; } });\n}\n`,
      ),
    );
    rewrite = async (...args) => {
      let answer = await sendRewrite(...args);
      await editGarden('pot.gts', first);
      await editGarden('pot.gts', `// mine\n${first}`);
      await recordPutBacks(dbAdapter, GARDEN);
      return answer;
    };
    await runBatch({ realmURLs: [GARDEN] });
    await enqueueCodemodBatchAdvance(publisher);
    await jobsDone('codemod-batch-advance');

    let { applied, reverted } = await row(GARDEN);
    assert.strictEqual(applied.length, 2);
    assert.deepEqual(reverted, ['pot.gts']);
    assert.deepEqual(await inPlace(GARDEN), {
      revertTo: applied[0].previousRevision,
      files: ['plant.gts', 'pot.gts', 'text.ts'],
      fields: ['Plant.title', 'Pot.copy'],
    });
  });

  test('a restore the journal has no write for counts, and an older write does not undo it', async function (assert) {
    await runBatch({ realmURLs: [GARDEN] });
    let converted = await onDisk(GARDEN, 'pot.gts');
    await editGarden('pot.gts', POT);
    await enqueueCodemodBatchAdvance(publisher);
    await jobsDone('codemod-batch-advance');
    assert.deepEqual((await row(GARDEN)).reverted, ['pot.gts']);

    let [{ max }] = (await query(dbAdapter, [
      'SELECT MAX(seq) AS max FROM realm_change_events',
    ])) as { max: number }[];
    await editGarden('pot.gts', converted);
    await recorded(GARDEN);
    for (let table of ['realm_change_event_paths', 'realm_change_events']) {
      await query(dbAdapter, [`DELETE FROM ${table} WHERE seq >`, param(max)]);
    }
    await enqueueCodemodDryRuns(publisher, [GARDEN]);
    await jobsDone('codemod-dry-run');
    assert.deepEqual((await row(GARDEN)).reverted, []);

    await enqueueCodemodBatchAdvance(publisher);
    await jobsDone('codemod-batch-advance');
    assert.deepEqual((await row(GARDEN)).reverted, []);
  });

  test("files converted again by a job that died are the codemod's once more", async function (assert) {
    await runBatch({ realmURLs: [GARDEN] });
    await revertTo(GARDEN, (await row(GARDEN)).applied[0].previousRevision!);
    let { release } = await dieAfterRewriting(GARDEN, {
      realmURLs: [GARDEN],
      includeReverted: true,
    });
    await settled();
    release();

    let { applied, reverted } = await row(GARDEN);
    assert.strictEqual(applied.length, 2);
    assert.deepEqual(reverted, []);
    assert.strictEqual(
      (await inPlace(GARDEN)).revertTo,
      applied[1].previousRevision,
    );

    let pot = await onDisk(GARDEN, 'pot.gts');
    await editGarden(
      'pot.gts',
      pot.replace(
        /}\n$/,
        `  @field again = contains(StringField, { computeVia() { return this.name; } });\n}\n`,
      ),
    );
    await runBatch({ realmURLs: [GARDEN], includeReverted: true });
    assert.strictEqual((await row(GARDEN)).applied.length, 3);
    assert.deepEqual(await inPlace(GARDEN), {
      revertTo: applied[1].previousRevision,
      files: ['plant.gts', 'pot.gts', 'text.ts'],
      fields: ['Plant.title', 'Pot.again', 'Pot.copy'],
    });
  });

  test('an advance lists what owners put back before the journal forgets it', async function (assert) {
    await runBatch({ realmURLs: [GARDEN] });
    let edited = `// mine\n${POT}`;
    await editGarden('pot.gts', POT);
    await editGarden('pot.gts', edited);

    await enqueueCodemodBatchAdvance(publisher);
    await jobsDone('codemod-batch-advance');

    assert.deepEqual((await row(GARDEN)).reverted, ['pot.gts']);
    await recorded(GARDEN);
    await query(dbAdapter, ['DELETE FROM realm_change_event_paths']);
    await query(dbAdapter, ['DELETE FROM realm_change_events']);
    let batch = await runBatch({ realmURLs: [GARDEN] });
    assert.strictEqual(batch.results[0].outcome, 'nothing-to-convert');
    assert.strictEqual(await onDisk(GARDEN, 'pot.gts'), edited);
  });

  test("a realm's result names the fields whose value changes when an input is unset", async function (assert) {
    await editGarden(
      'pot.gts',
      POT.replace('return this.name', "return 'Copy of ' + this.name"),
    );

    let batch = await runBatch({ realmURLs: [GARDEN] });

    assert.deepEqual(batch.results, [
      {
        realmURL: GARDEN,
        outcome: 'converted',
        valuesChange: [
          {
            module: 'pot.gts',
            definition: 'Pot',
            field: 'copy',
            differsWhenEmpty: [{ kind: 'text' }],
          },
        ],
      },
    ]);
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

  test('a commit whose job died is recorded once, and stays undone when its owner undoes it', async function (assert) {
    let { release } = await dieAfterRewriting(GARDEN, { realmURLs: [GARDEN] });
    let died = await settled();
    assert.true(died.finished, 'no realm is left to resume with');
    assert.strictEqual(died.paused_reason, 'failed');
    let { applied, applying } = await row(GARDEN);
    assert.strictEqual(applying, null);
    assert.strictEqual(applied.length, 1);
    assert.strictEqual(applied[0].files.length, 3);
    assert.ok(applied[0].revision, 'with its revision');

    await revertTo(GARDEN, applied[0].previousRevision!);
    let count = await events(GARDEN);
    release();
    let batch = await runBatch({ realmURLs: [GARDEN] });

    assert.strictEqual(batch.results[0].outcome, 'nothing-to-convert');
    assert.strictEqual(await events(GARDEN), count, 'nothing was written');
    assert.deepEqual(
      (await row(GARDEN)).applied.map(({ id }) => id),
      [applied[0].id],
      'the late answer is not recorded again',
    );
  });

  test("a commit its owner undid before it was recorded isn't taken for one that never landed", async function (assert) {
    let { release } = await dieAfterRewriting(GARDEN, { realmURLs: [GARDEN] });
    await recorded(GARDEN);
    let { revisions } = await invoke(GARDEN, 'readHistory', {});
    await revertTo(GARDEN, revisions[1].id);
    await settled();
    release();

    assert.strictEqual((await row(GARDEN)).applied.length, 1);
    let batch = await runBatch({ realmURLs: [GARDEN] });
    assert.strictEqual(batch.results[0].outcome, 'nothing-to-convert');
    assert.strictEqual(await onDisk(GARDEN, 'pot.gts'), POT);
  });

  test('a helper committed to another realm by a job that died is recorded there', async function (assert) {
    let { release } = await dieAfterRewriting(SHARED, { realmURLs: [ORCHARD] });
    let died = await settled();
    release();

    assert.strictEqual(died.results[0].outcome, 'failed');
    let { applied, applying } = await row(SHARED);
    assert.strictEqual(applying, null);
    assert.deepEqual(
      applied.map(({ forRealm }) => forRealm),
      [ORCHARD],
    );
    assert.ok(applied[0].revision);
    let batch = await runBatch({ realmURLs: [ORCHARD] });
    assert.strictEqual(batch.results[0].outcome, 'converted');
    assert.strictEqual((await row(SHARED)).applied.length, 1);
  });

  test('a canceled batch keeps a realm its job had written to when that job runs again', async function (assert) {
    let { release } = await dieAfterRewriting(GARDEN, {
      realmURLs: [GARDEN, ORCHARD],
    });
    // Written to the row, since the route would queue an advance.
    await query(dbAdapter, [
      `UPDATE codemod_batches SET paused_reason = 'canceled', waiting = '[]'`,
    ]);
    // The worker takes another job once it has given up on this one.
    await enqueueCodemodDryRuns(publisher, [SHARED]);
    await jobsDone('codemod-dry-run');
    // The queue gives a job whose worker died to another worker.
    await query(dbAdapter, [
      `UPDATE jobs SET status = 'unfulfilled', finished_at = NULL, result = NULL
        WHERE job_type = 'codemod-apply'`,
    ]);
    for (let action of ['pause', 'resume']) {
      let refused = await operator('patch', '/_codemod/batches/open', {
        action,
      });
      assert.strictEqual(refused.status, 409, `can't ${action} it`);
    }
    let batch = await settled();
    release();

    assert.true(batch.finished);
    assert.deepEqual(batch.results, [
      { realmURL: GARDEN, outcome: 'converted' },
    ]);
    assert.strictEqual((await row(GARDEN)).applied.length, 1);
    assert.deepEqual((await row(ORCHARD)).applied, []);
  });

  test('an edit to a constant during the commit reaches the formula it goes in, in this realm or another', async function (assert) {
    let constants = (value: string) =>
      `export const PREFIX = '${value}';\nexport const TABLE = { entry: '${value}' };\n`;
    let tag = (
      from: string,
    ) => `${IMPORTS}import { PREFIX, TABLE } from '${from}';

export class Tag extends CardDef {
  @field text = contains(StringField, { computeVia() { return PREFIX; } });
  @field entry = contains(StringField, { computeVia() { return TABLE.entry; } });
}
`;
    await edit(GARDEN, 'prefix.ts', constants('old'));
    await edit(GARDEN, 'tag.gts', tag('./prefix'));
    await edit(SHARED, 'prefix.ts', constants('old'));
    await edit(ORCHARD, 'tag.gts', tag(`${SHARED}prefix`));
    beforeRewrites(async (realmURL, attempt) => {
      if (realmURL === GARDEN && attempt === 1) {
        await edit(GARDEN, 'prefix.ts', constants('new'));
      }
    });
    let garden = await runBatch({ realmURLs: [GARDEN] });
    // The orchard's helper goes in the shared realm first, which is when the
    // constant there changes.
    beforeRewrites(async (realmURL, attempt) => {
      if (realmURL === SHARED && attempt === 1) {
        await edit(SHARED, 'prefix.ts', constants('new'));
      }
    });
    let orchard = await runBatch({ realmURLs: [ORCHARD] });

    for (let [url, batch] of [
      [GARDEN, garden],
      [ORCHARD, orchard],
    ] as const) {
      assert.deepEqual(batch.results, [
        { realmURL: url, outcome: 'converted' },
      ]);
      let source = await onDisk(url, 'tag.gts');
      assert.false(source.includes('return '), source);
      assert.true(source.includes('new'), source);
      assert.false(source.includes('old'), source);
    }
  });

  test('a file that relies on one that keeps changing is left, and the rest are converted', async function (assert) {
    let tag = `${IMPORTS}import { PREFIX } from './prefix';

export class Tag extends CardDef {
  @field text = contains(StringField, { computeVia() { return PREFIX; } });
}
`;
    await editGarden('prefix.ts', `export const PREFIX = 'first';\n`);
    await editGarden('tag.gts', tag);
    beforeRewrites(async (_realmURL, attempt) => {
      await editGarden('prefix.ts', `export const PREFIX = 'v${attempt}';\n`);
    });

    let batch = await runBatch({ realmURLs: [GARDEN] });

    assert.deepEqual(batch.results, [
      {
        realmURL: GARDEN,
        outcome: 'converted',
        leftOut: { [GARDEN]: ['prefix.ts'] },
      },
    ]);
    assert.strictEqual(await onDisk(GARDEN, 'tag.gts'), tag);
    let [applied] = (await row(GARDEN)).applied;
    assert.deepEqual(applied.files.map(({ path }) => path).sort(), [
      'plant.gts',
      'pot.gts',
      'text.ts',
    ]);
  });

  test('a file its owner puts back during the conversion is left as they put it', async function (assert) {
    await runBatch({ realmURLs: [GARDEN] });
    let converted = await onDisk(GARDEN, 'pot.gts');
    await editGarden(
      'pot.gts',
      converted.replace(
        /}\n$/,
        `  @field again = contains(StringField, { computeVia() { return this.copy; } });\n}\n`,
      ),
    );
    beforeRewrites(async (_realmURL, attempt) => {
      if (attempt === 1) {
        await editGarden('pot.gts', POT);
      }
    });

    await runBatch({ realmURLs: [GARDEN] });

    assert.strictEqual(await onDisk(GARDEN, 'pot.gts'), POT);
    assert.deepEqual((await row(GARDEN)).reverted, ['pot.gts']);
  });

  test('a commit that wrote only some of its files wrote the ones the others need, and is finished', async function (assert) {
    let sent: string[] = [];
    beforeRewrites(async (_realmURL, attempt) => {
      if (attempt === 2) {
        await editGarden(
          'plant.gts',
          `// edited\n${FILES[GARDEN]['plant.gts']}`,
        );
      }
    });
    let send = rewrite;
    rewrite = async (realmURL, files, opts) => {
      if (sent.length > 0) {
        return await send(realmURL, files, opts);
      }
      sent = files.map(({ path }) => path);
      let helper = files.filter(({ path }) => path === 'text.ts');
      await send(realmURL, helper, opts);
      throw new Error('the disk is full');
    };

    let batch = await runBatch({ realmURLs: [GARDEN] });

    assert.true(
      sent.indexOf('text.ts') < sent.indexOf('plant.gts'),
      sent.join(', '),
    );
    assert.strictEqual(batch.results[0].outcome, 'converted');
    let { applied } = await row(GARDEN);
    assert.deepEqual(
      applied.map(({ files }) => files.map(({ path }) => path).sort()),
      [['text.ts'], ['plant.gts', 'pot.gts']],
    );
    let plant = await onDisk(GARDEN, 'plant.gts');
    assert.true(plant.startsWith('// edited\n'), plant);
    assert.false(plant.includes('return label(this.name)'), plant);
  });

  test('a file put back between two commits of one job is undone in the first', async function (assert) {
    let calls = 0;
    rewrite = async (realmURL, files, opts) => {
      if (++calls === 1) {
        let helper = files.filter(({ path }) => path === 'text.ts');
        await sendRewrite(realmURL, helper, opts);
        throw new Error('the disk is full');
      }
      if (calls === 2) {
        await editGarden('text.ts', LABEL);
        await editGarden(
          'plant.gts',
          `// edited\n${FILES[GARDEN]['plant.gts']}`,
        );
      }
      return await sendRewrite(realmURL, files, opts);
    };

    await runBatch({ realmURLs: [GARDEN], includeReverted: true });

    let { applied, reverted } = await row(GARDEN);
    assert.deepEqual(
      applied.map(({ files }) =>
        files.map(({ path, putBack }) => [path, putBack ?? false]).sort(),
      ),
      [
        [['text.ts', true]],
        [
          ['plant.gts', false],
          ['pot.gts', false],
          ['text.ts', false],
        ],
      ],
    );
    assert.deepEqual(reverted, []);
    assert.strictEqual(
      (await inPlace(GARDEN)).revertTo,
      applied[1].previousRevision,
    );
  });

  test('a batch pauses when a card no longer renders after the commit, and keeps that reason when paused', async function (assert) {
    await historian!.stop();
    await startBatch({ realmURLs: [GARDEN, ORCHARD] });
    await indexed(GARDEN);
    let failure = JSON.stringify({ message: 'it threw', status: 500 });
    await query(dbAdapter, [
      `INSERT INTO prerendered_html
         (url, file_alias, realm_url, type, generation, error_doc)
       SELECT url, file_alias, realm_url, type, generation,`,
      param(failure),
      `::jsonb FROM boxel_index WHERE type = 'instance' AND url =`,
      param(`${GARDEN}fern.json`),
      `ON CONFLICT (url, realm_url, type) DO UPDATE SET
         generation = EXCLUDED.generation, error_doc = EXCLUDED.error_doc`,
    ]);
    startHistorian();

    let batch = await settled();

    assert.strictEqual(batch.paused_reason, 'new-error-rows');
    assert.deepEqual(batch.results[0].newErrors, [`${GARDEN}fern.json`]);
    assert.deepEqual(batch.waiting, [ORCHARD]);
    await changeBatch('pause');
    assert.strictEqual((await lastBatch()).paused_reason, 'new-error-rows');
  });

  test('a batch pauses when a job an index pass left work to fails', async function (assert) {
    await historian!.stop();
    await startBatch({ realmURLs: [GARDEN] });
    await indexed(GARDEN);
    let [{ id }] = await query(dbAdapter, [
      `INSERT INTO jobs (job_type, args, status, result, finished_at)
       VALUES ('incremental-index', '{}', 'rejected', '{}', now()) RETURNING id`,
    ]);
    await query(dbAdapter, [
      'UPDATE jobs SET result = result ||',
      param(JSON.stringify({ phaseTimings: { followUpJobId: id } })),
      `::jsonb WHERE id =
         (SELECT (in_flight->0->'commits'->0->'passes'->>0)::int
            FROM codemod_batches)`,
    ]);
    startHistorian();

    assert.strictEqual((await settled()).paused_reason, 'index-failed');
  });

  test('a revision recorded after the batch gave up on it is found later', async function (assert) {
    await historian!.stop();
    await startBatch({ realmURLs: [GARDEN] });
    await indexed(GARDEN);
    await query(dbAdapter, [
      `UPDATE codemod_batches
          SET in_flight = jsonb_set(in_flight, '{0,commits,0,at}', '0')`,
    ]);
    assert.strictEqual((await settled()).paused_reason, 'revision-missing');
    assert.strictEqual((await row(GARDEN)).applied[0].revision, null);

    startHistorian();
    await recorded(GARDEN);
    await enqueueCodemodBatchAdvance(publisher);
    await jobsDone('codemod-batch-advance');

    let [applied] = (await row(GARDEN)).applied;
    assert.ok(applied.revision);
    assert.ok(applied.previousRevision);
  });

  test("the waiver covers the batch's realms, and not another owner's that one of them needs a helper in", async function (assert) {
    await query(dbAdapter, [
      `UPDATE realm_registry SET owner_username = 'someone-else' WHERE url =`,
      param(SHARED),
    ]);
    let count = await events(SHARED);

    let batch = await runBatch({ realmURLs: [ORCHARD] });

    assert.strictEqual(batch.results[0].outcome, 'nothing-to-convert');
    assert.strictEqual(await events(SHARED), count);

    batch = await runBatch({ realmURLs: [ORCHARD, SHARED] });
    assert.deepEqual(
      batch.results.map(({ realmURL, outcome }) => [realmURL, outcome]),
      [
        [SHARED, 'nothing-to-convert'],
        [ORCHARD, 'converted'],
      ],
    );
    assert.true((await row(SHARED)).applied[0].noticeWaived);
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
