import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { Readable } from 'stream';
import type { PgAdapter } from '@cardstack/postgres';
import { readAutomationRunReport } from '@cardstack/runtime-common/automation-manual-runs';
import {
  Deferred,
  finishAutomationRun,
  getAutomationRun,
  insertPermissions,
  REALM_FILE_CHANGES_CHANNEL,
  startAutomationRunAttempt,
} from '@cardstack/runtime-common';
import type { Realm } from '@cardstack/runtime-common';
import {
  RUN_COMMIT_CHECK_PATH,
  RUN_COMMIT_PATH,
  claimRunOverlayCommit,
  runOverlayFiles,
  stageRunOverlayFile,
} from '@cardstack/runtime-common/run-overlay';
import { getAutomationStorage } from '@cardstack/runtime-common/automation-files';
import {
  runCommitTokenFor,
  createAutomationRunToken,
  createJWT,
  createVirtualNetwork,
  realmSecretSeed,
  setupPermissionedRealmCached,
} from './helpers/index.ts';
import { recordFileTraffic } from '../lib/file-traffic.ts';
import { mintRunToken } from '../lib/run-token.ts';
import { nodeStreamToBuffer } from '../stream.ts';

// ============================================================================
// Committing a run's overlay: when the script finishes, every file the
// attempt staged lands in the realm as one all-or-nothing batch, or none
// does. The commit is the run's own call, as its identity, who must still be
// a direct writer. It is claimed on the run's row, so a run commits at most
// once, and the overlay is discarded once the batch lands. A file identical
// to the stored one causes no indexing.
// ============================================================================

const realmURL = new URL('http://127.0.0.1:4444/run-commit-test/');
const OWNER = '@owner:localhost';
const SOURCE = 'application/vnd.card+source';
const JSONAPI = 'application/vnd.api+json';

module(basename(import.meta.filename), function (hooks) {
  let realm: Realm;
  let dbAdapter: PgAdapter;

  setupPermissionedRealmCached(hooks, {
    realmURL,
    permissions: {
      [OWNER]: ['read', 'write'],
    },
    fileSystem: {
      'notes.txt': 'in the realm',
    },
    onRealmSetup(args) {
      realm = args.testRealm;
      dbAdapter = args.dbAdapter;
    },
  });

  function session() {
    return createJWT(realm, OWNER, ['read', 'write']);
  }

  async function body(response: Response & { nodeStream?: Readable }) {
    return response.nodeStream
      ? (await nodeStreamToBuffer(response.nodeStream)).toString()
      : await response.text();
  }

  async function read(token: string, path: string) {
    let response = (await realm.handle(
      new Request(`${realmURL.href}${path}`, {
        headers: { Accept: SOURCE, Authorization: `Bearer ${token}` },
      }),
    ))!;
    return {
      status: response.status,
      text: response.status === 200 ? await body(response) : undefined,
    };
  }

  async function stage(token: string, path: string, content: string) {
    let response = (await realm.handle(
      new Request(`${realmURL.href}${path}`, {
        method: 'POST',
        headers: { Accept: SOURCE, Authorization: `Bearer ${token}` },
        body: content,
      }),
    ))!;
    return response.status;
  }

  async function commit(token: string) {
    let response = (await realm.handle(
      new Request(`${realmURL.href}${RUN_COMMIT_PATH.slice(1)}`, {
        method: 'POST',
        headers: {
          Accept: JSONAPI,
          Authorization: `Bearer ${runCommitTokenFor(token)}`,
        },
      }),
    ))!;
    let text = await response.text();
    let json: any = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { text };
    }
    return { status: response.status, json };
  }

  async function overlayCount(runId: string) {
    let [{ n }] = (await dbAdapter.execute(
      `SELECT count(*)::int AS n FROM run_overlay_files WHERE run_id = $1`,
      { bind: [runId] },
    )) as { n: number }[];
    return n;
  }

  async function latestIndexJobId(): Promise<number> {
    let [row] = (await dbAdapter.execute(
      `SELECT coalesce(max(id), 0)::int AS id FROM jobs
         WHERE job_type = 'incremental-index'
           AND (concurrency_group = $1 OR lane_family = $1)`,
      { bind: [`indexing:${realm.url}`] },
    )) as { id: number }[];
    return row?.id ?? 0;
  }

  test('a commit lands every staged file, records the commit and discards the overlay', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    assert.strictEqual(await stage(token, 'logs/run.jsonl', '{"n":1}\n'), 204);
    assert.strictEqual(
      await stage(token, 'notes.txt', 'updated by the run'),
      204,
    );
    assert.strictEqual(await stage(token, 'deep/nested/file.md', '# hi'), 204);

    let committed = await commit(token);
    assert.strictEqual(committed.status, 200, JSON.stringify(committed.json));
    assert.deepEqual(committed.json.data.attributes.files, [
      'deep/nested/file.md',
      'logs/run.jsonl',
      'notes.txt',
    ]);

    assert.deepEqual(await read(session(), 'logs/run.jsonl'), {
      status: 200,
      text: '{"n":1}\n',
    });
    assert.deepEqual(await read(session(), 'notes.txt'), {
      status: 200,
      text: 'updated by the run',
    });
    assert.deepEqual(await read(session(), 'deep/nested/file.md'), {
      status: 200,
      text: '# hi',
    });
    let row = await getAutomationRun(dbAdapter, run.id);
    assert.ok(row?.commitStartedAt, 'the commit was claimed');
    assert.ok(row?.committedAt, 'the commit was recorded as landed');
    assert.strictEqual(row?.writes, 3, 'the run counts the files it wrote');
    assert.strictEqual(await overlayCount(run.id), 0, 'the overlay is gone');
    assert.ok(
      await finishAutomationRun(dbAdapter, run.id, 1, { state: 'complete' }),
      'the run finishes complete',
    );
  });

  async function removeFile(token: string, path: string) {
    let response = (await realm.handle(
      new Request(`${realmURL.href}${path}`, {
        method: 'DELETE',
        headers: { Accept: SOURCE, Authorization: `Bearer ${token}` },
      }),
    ))!;
    return response.status;
  }

  test('the files a run’s calls read and its commit writes count as its automation’s file traffic, and a person’s don’t', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    await dbAdapter.execute(
      `INSERT INTO automations (automation_id, realm, payer, caps_snapshot, scheduled_since)
       VALUES ($1, $2, $3, '{}'::jsonb, now())`,
      { bind: [run.automationId, run.realm, OWNER] },
    );
    let traffic = async () => {
      await recordFileTraffic(dbAdapter);
      let [row] = (await dbAdapter.execute(
        `SELECT COALESCE(SUM(read_bytes), 0)::float AS read,
           COALESCE(SUM(written_bytes), 0)::float AS written
         FROM automation_file_traffic_days WHERE automation_id = $1`,
        { bind: [run.automationId] },
      )) as { read: number; written: number }[];
      return row;
    };

    await read(session(), 'notes.txt');
    assert.deepEqual(await traffic(), { read: 0, written: 0 });

    assert.strictEqual((await read(token, 'notes.txt')).status, 200);
    let afterRead = await traffic();
    assert.true(
      afterRead.read >= 32 * 1024,
      `the run's read of a file's contents counts: ${afterRead.read}`,
    );
    assert.strictEqual(afterRead.written, 0);

    assert.strictEqual(await stage(token, 'new.txt', 'from the run'), 204);
    let committed = await commit(token);
    assert.strictEqual(committed.status, 200, JSON.stringify(committed.json));
    let afterCommit = await traffic();
    assert.true(
      afterCommit.written >= 32 * 1024,
      `the commit's write of a file's contents counts: ${afterCommit.written}`,
    );
  });

  test('a commit names its run to the other instances, which count their refreshes for it', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    let heard: string[] = [];
    let named = new Deferred<void>();
    let subscription = await dbAdapter.subscribe(
      REALM_FILE_CHANGES_CHANNEL,
      ({ payload }) => {
        heard.push(payload ?? '');
        if (payload === `${realm.url}:new.txt`) {
          named.fulfill();
        }
      },
    );
    try {
      assert.strictEqual(await stage(token, 'new.txt', 'from the run'), 204);
      assert.strictEqual((await commit(token)).status, 200);
      await named.promise;
      assert.true(
        heard.includes(`${run.id} ${realm.url}:new.txt`),
        heard.join('\n'),
      );
    } finally {
      await subscription.unsubscribe();
    }
  });

  test('a commit removes each file the run staged the removal of, in the same batch as its writes', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    assert.strictEqual(await stage(token, 'kept.txt', 'written'), 204);
    assert.strictEqual(await removeFile(token, 'notes.txt'), 204);
    assert.strictEqual(await stage(token, 'scratch.txt', 'only staged'), 204);
    assert.strictEqual(
      await removeFile(token, 'scratch.txt'),
      204,
      'a run removes a file only it staged',
    );
    let before = await latestIndexJobId();

    let committed = await commit(token);
    assert.strictEqual(committed.status, 200, JSON.stringify(committed.json));
    assert.deepEqual(
      committed.json.data.attributes,
      { files: ['kept.txt'], removed: ['notes.txt', 'scratch.txt'] },
      'the commit answers what it saved apart from what it removed',
    );
    assert.strictEqual(
      (await read(session(), 'notes.txt')).status,
      404,
      'the realm’s file is removed',
    );
    assert.strictEqual(
      (await read(session(), 'scratch.txt')).status,
      404,
      'a removal of a file the realm never held removes nothing',
    );
    assert.deepEqual(await read(session(), 'kept.txt'), {
      status: 200,
      text: 'written',
    });
    let [{ n: passes }] = (await dbAdapter.execute(
      `SELECT count(*)::int AS n FROM jobs
         WHERE job_type = 'incremental-index' AND id > $1
           AND (concurrency_group = $2 OR lane_family = $2)`,
      { bind: [before, `indexing:${realm.url}`] },
    )) as { n: number }[];
    assert.strictEqual(
      passes,
      1,
      'the writes and the removal land in one index pass',
    );
    assert.strictEqual(await overlayCount(run.id), 0, 'the overlay is gone');

    let reported = await readAutomationRunReport(
      dbAdapter,
      { runId: run.id, user: OWNER },
      { matrixServerName: 'localhost', virtualNetwork: createVirtualNetwork() },
    );
    assert.true(reported.ok, 'the run reports');
    if (reported.ok) {
      assert.deepEqual(reported.report.committedPaths, ['kept.txt']);
      assert.deepEqual(reported.report.removedPaths, [
        'notes.txt',
        'scratch.txt',
      ]);
      let line = reported.report.log.lines.find(
        (l) => l.source === 'platform' && l.kind === 'commit',
      );
      assert.strictEqual(
        line?.message,
        'The commit saved 1 file: kept.txt, and removed 2 files: notes.txt, scratch.txt',
      );
    }
  });

  test('a removal and an empty file are told apart when a commit is claimed', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    let key = { runId: run.id, attempt: 1, grantedRealm: '' };
    assert.strictEqual(await stage(token, 'empty.txt', ''), 204);
    let read1 = await runOverlayFiles(dbAdapter, key);
    assert.strictEqual(await removeFile(token, 'empty.txt'), 204);
    let read2 = await runOverlayFiles(dbAdapter, key);
    assert.deepEqual(
      read2.map(({ path, removed }) => ({ path, removed })),
      [{ path: 'empty.txt', removed: true }],
    );
    assert.deepEqual(
      await claimRunOverlayCommit(dbAdapter, key, realm.url, read1),
      { kind: 'overlay-changed' },
      'the removal staged after the read refuses the claim',
    );
    assert.deepEqual(
      await claimRunOverlayCommit(dbAdapter, key, realm.url, read2),
      { kind: 'claimed', decided: false },
    );
  });

  test('the files a commit creates are recorded as its run’s automation’s, and a file it only changes is not', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    assert.strictEqual(await stage(token, 'logs/run.jsonl', '{"n":1}\n'), 204);
    assert.strictEqual(await stage(token, 'deep/nested/file.md', '# hi'), 204);
    assert.strictEqual(
      await stage(token, 'notes.txt', 'updated by the run'),
      204,
    );

    let committed = await commit(token);
    assert.strictEqual(committed.status, 200, JSON.stringify(committed.json));

    let rows = (await dbAdapter.execute(
      `SELECT file_path, automation_id, run_id FROM automation_files
         WHERE realm_url = $1 ORDER BY file_path`,
      { bind: [realm.url] },
    )) as { file_path: string; automation_id: string; run_id: string }[];
    assert.deepEqual(
      rows,
      [
        {
          file_path: 'deep/nested/file.md',
          automation_id: run.automationId,
          run_id: run.id,
        },
        {
          file_path: 'logs/run.jsonl',
          automation_id: run.automationId,
          run_id: run.id,
        },
      ],
      'the created files are the automation’s, from this run; notes.txt, which the realm already held, is not',
    );

    // The storage the automation's payer is charged for counts the same two
    // files, at their stored sizes.
    let storage = await getAutomationStorage(dbAdapter, run.automationId);
    assert.deepEqual(
      storage.files.map(({ realmURL, path, runId }) => ({
        realmURL,
        path,
        runId,
      })),
      [
        { realmURL: realm.url, path: 'deep/nested/file.md', runId: run.id },
        { realmURL: realm.url, path: 'logs/run.jsonl', runId: run.id },
      ],
    );
    assert.strictEqual(
      storage.fileBytes,
      Buffer.byteLength('# hi') + Buffer.byteLength('{"n":1}\n'),
      'the charged file bytes are the two created files’ sizes',
    );
  });

  test('a run whose paths mix cases commits', async function (assert) {
    let { token } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    assert.strictEqual(await stage(token, 'index.json', '{"a":1}'), 204);
    assert.strictEqual(await stage(token, 'Invoice/1.json', '{"b":2}'), 204);
    assert.strictEqual(await stage(token, 'apple.txt', 'a'), 204);
    assert.strictEqual(await stage(token, 'Zebra.txt', 'z'), 204);
    let committed = await commit(token);
    assert.strictEqual(committed.status, 200, JSON.stringify(committed.json));
    assert.deepEqual((await read(session(), 'Invoice/1.json')).text, '{"b":2}');
    assert.deepEqual((await read(session(), 'Zebra.txt')).text, 'z');
  });

  test('a file in the way of the realm’s own files is refused before anything is claimed', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    assert.strictEqual(await stage(token, 'aaa-first.txt', 'first'), 204);
    // Staged beneath `notes.txt`, which the realm holds as a file. Staging
    // through a route refuses it, so this is put in the overlay directly, as
    // a realm that changed since staging would leave it.
    await stageRunOverlayFile(
      dbAdapter,
      { runId: run.id, attempt: 1, grantedRealm: '' },
      'notes.txt/inside.txt',
      new TextEncoder().encode('under a file'),
      10,
    );

    let committed = await commit(token);
    assert.strictEqual(committed.status, 409, JSON.stringify(committed.json));
    assert.strictEqual(committed.json.errors[0].code, 'path-clash');
    assert.strictEqual(
      (await read(session(), 'aaa-first.txt')).status,
      404,
      'no file of the batch landed',
    );
    assert.deepEqual(await read(session(), 'notes.txt'), {
      status: 200,
      text: 'in the realm',
    });
    let row = await getAutomationRun(dbAdapter, run.id);
    assert.strictEqual(row?.commitStartedAt, null, 'no commit was claimed');
    assert.ok(
      await finishAutomationRun(dbAdapter, run.id, 1, {
        state: 'error',
        reason: 'commit-refused',
      }),
      'the run finishes as an error',
    );
    assert.strictEqual(await overlayCount(run.id), 0);
  });

  test('a person who lost direct write can’t commit, even when they can still write', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    assert.strictEqual(await stage(token, 'from-run.txt', 'staged'), 204);
    // The person keeps write only through a wildcard grant, which writes but
    // makes no one a direct writer.
    await dbAdapter.execute(
      `DELETE FROM realm_user_permissions WHERE realm_url = $1 AND username = $2`,
      { bind: [realm.url, OWNER] },
    );
    await insertPermissions(dbAdapter, new URL(realm.url), {
      '*': ['read', 'write'],
    });

    let committed = await commit(token);
    assert.strictEqual(committed.status, 403);
    assert.strictEqual(committed.json.errors[0].code, 'not-a-direct-writer');
    assert.strictEqual((await read(session(), 'from-run.txt')).status, 404);
    let row = await getAutomationRun(dbAdapter, run.id);
    assert.strictEqual(row?.commitStartedAt, null, 'no commit was claimed');
  });

  test('a replaced attempt can’t commit, and the newer attempt commits only its own files', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    assert.strictEqual(await stage(token, 'from-first.txt', 'attempt 1'), 204);
    await startAutomationRunAttempt(dbAdapter, run.id, 2);
    assert.strictEqual((await commit(token)).status, 401);

    let retry = mintRunToken({
      realmSecretSeed,
      run: { ...run, attempt: 2 },
      realmURL: realmURL.href,
      readRealms: [],
      writesCap: 10,
      realmServerURL: realm.realmServerURL,
      timeLimitSeconds: 600,
    });
    assert.strictEqual(await stage(retry, 'from-second.txt', 'attempt 2'), 204);
    assert.strictEqual((await commit(retry)).status, 200);
    assert.strictEqual((await read(session(), 'from-first.txt')).status, 404);
    assert.strictEqual(
      (await read(session(), 'from-second.txt')).text,
      'attempt 2',
    );
  });

  test('a later attempt that takes over the overlay keeps a staged removal as one, and its commit removes the file', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    assert.strictEqual(await removeFile(token, 'notes.txt'), 204);
    assert.strictEqual(await stage(token, 'kept.txt', 'written'), 204);
    // A run that waited on a batch: its next attempt starts from this
    // attempt's overlay.
    await dbAdapter.execute(
      'UPDATE automation_runs SET overlay_base_attempt = 1 WHERE id = $1',
      { bind: [run.id] },
    );
    let start = await startAutomationRunAttempt(dbAdapter, run.id, 2);
    assert.strictEqual(start.kind, 'run');
    assert.deepEqual(
      await dbAdapter.execute(
        'SELECT path, size, removed FROM run_overlay_files WHERE run_id = $1 AND attempt = 2 ORDER BY path',
        { bind: [run.id] },
      ),
      [
        { path: 'kept.txt', size: 'written'.length, removed: false },
        { path: 'notes.txt', size: 0, removed: true },
      ],
      'the copy keeps the removal as a removal',
    );
    let retry = mintRunToken({
      realmSecretSeed,
      run: { ...run, attempt: 2 },
      realmURL: realmURL.href,
      readRealms: [],
      writesCap: 10,
      realmServerURL: realm.realmServerURL,
      timeLimitSeconds: 600,
    });
    assert.strictEqual(
      (await read(retry, 'notes.txt')).status,
      404,
      'the later attempt reads the path as removed',
    );
    let committed = await commit(retry);
    assert.strictEqual(committed.status, 200, JSON.stringify(committed.json));
    assert.deepEqual(committed.json.data.attributes, {
      files: ['kept.txt'],
      removed: ['notes.txt'],
    });
    assert.strictEqual(
      (await read(session(), 'notes.txt')).status,
      404,
      'the commit removed the file rather than writing an empty one',
    );
    assert.strictEqual((await read(session(), 'kept.txt')).text, 'written');
  });

  test('a run commits at most once, and asking again after it landed answers the same success', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    assert.strictEqual(await stage(token, 'once.txt', 'once'), 204);
    assert.strictEqual((await commit(token)).status, 200);
    let committedAt = (await getAutomationRun(dbAdapter, run.id))?.committedAt;
    let again = await commit(token);
    assert.strictEqual(again.status, 200, JSON.stringify(again.json));
    assert.strictEqual(
      (await getAutomationRun(dbAdapter, run.id))?.committedAt,
      committedAt,
      'nothing was committed a second time',
    );
  });

  test('a batch that refuses an entry writes nothing and releases its claim', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    assert.strictEqual(await stage(token, 'aaa-first.txt', 'first'), 204);
    // A file past the realm's file limit, put in the overlay directly as a
    // staging the realm's limits have since moved under would leave it. The
    // batch's own entry checks refuse it before writing anything.
    await stageRunOverlayFile(
      dbAdapter,
      { runId: run.id, attempt: 1, grantedRealm: '' },
      'data/huge.bin',
      new Uint8Array(5 * 1024 * 1024 + 1),
      10,
    );
    let refused = await commit(token);
    let clientError = refused.status >= 400 && refused.status < 500;
    assert.true(
      clientError,
      `refused with a client error: ${JSON.stringify(refused.json)}`,
    );
    assert.strictEqual((await read(session(), 'aaa-first.txt')).status, 404);
    let row = await getAutomationRun(dbAdapter, run.id);
    assert.strictEqual(row?.commitStartedAt, null, 'the claim was released');
    assert.strictEqual(row?.committedAt, null);
  });

  test('a run’s staging is refused once its commit is claimed, and a changed overlay refuses the claim', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    let key = { runId: run.id, attempt: 1, grantedRealm: '' };
    assert.strictEqual(await stage(token, 'a.txt', 'a'), 204);
    let read1 = await runOverlayFiles(dbAdapter, key);
    assert.strictEqual(await stage(token, 'b.txt', 'b'), 204);
    assert.deepEqual(
      await claimRunOverlayCommit(dbAdapter, key, realm.url, read1),
      { kind: 'overlay-changed' },
      'files staged after the read refuse the claim',
    );
    assert.deepEqual(
      await claimRunOverlayCommit(
        dbAdapter,
        key,
        realm.url,
        await runOverlayFiles(dbAdapter, key),
      ),
      { kind: 'claimed', decided: false },
    );
    assert.strictEqual(
      await stage(token, 'c.txt', 'c'),
      401,
      'a write after the claim is refused, not acknowledged and lost',
    );
  });

  test('the writes cap is checked again at commit', async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
      {
        writesCap: 1,
      },
    );
    assert.strictEqual(await stage(token, 'one.txt', '1'), 204);
    await stageRunOverlayFile(
      dbAdapter,
      { runId: run.id, attempt: 1, grantedRealm: '' },
      'two.txt',
      new TextEncoder().encode('2'),
      10,
    );
    let refused = await commit(token);
    assert.strictEqual(refused.status, 403);
    assert.strictEqual(refused.json.errors[0].code, 'writes-cap');
    assert.strictEqual((await read(session(), 'one.txt')).status, 404);
  });

  test('an unchanged file causes no index pass, and a changed one does', async function (assert) {
    let { token } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    assert.strictEqual(await stage(token, 'notes.txt', 'in the realm'), 204);
    await realm.indexing();
    let before = await latestIndexJobId();
    assert.strictEqual((await commit(token)).status, 200);
    assert.strictEqual(
      await latestIndexJobId(),
      before,
      'committing bytes identical to the stored file enqueued no index job',
    );

    let { token: second } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    assert.strictEqual(await stage(second, 'notes.txt', 'changed'), 204);
    assert.strictEqual((await commit(second)).status, 200);
    assert.true(
      (await latestIndexJobId()) > before,
      'a changed file enqueues an index job, so the count above is live',
    );
  });

  test("the token the run's tab holds commits nothing, and the commit token reaches only the commit routes", async function (assert) {
    let { token, run } = await createAutomationRunToken(
      dbAdapter,
      realm,
      OWNER,
    );
    assert.strictEqual(await stage(token, 'out/early.txt', 'early'), 204);
    for (let path of [RUN_COMMIT_PATH, RUN_COMMIT_CHECK_PATH]) {
      let response = (await realm.handle(
        new Request(`${realmURL.href}${path.slice(1)}`, {
          method: 'POST',
          headers: { Accept: JSONAPI, Authorization: `Bearer ${token}` },
        }),
      ))!;
      assert.strictEqual(
        response.status,
        403,
        `the token the tab holds is refused at ${path}`,
      );
    }
    let after = await getAutomationRun(dbAdapter, run.id);
    assert.strictEqual(after?.commitStartedAt, null, 'nothing claimed it');
    assert.strictEqual(after?.committedAt, null);
    assert.strictEqual(
      await overlayCount(run.id),
      1,
      'the staged file waits in the overlay',
    );
    assert.strictEqual(
      (await read(session(), 'out/early.txt')).status,
      404,
      'and the realm does not have it',
    );

    let commitToken = runCommitTokenFor(token);
    assert.strictEqual(
      (await read(commitToken, 'notes.txt')).status,
      401,
      'the commit token reads nothing',
    );
    assert.strictEqual(
      await stage(commitToken, 'out/late.txt', 'late'),
      401,
      'and stages nothing',
    );
    let committed = await commit(token);
    assert.strictEqual(committed.status, 200, JSON.stringify(committed.json));
    assert.deepEqual(committed.json.data.attributes.files, ['out/early.txt']);
  });

  test('only a run commits, and only in its own realm', async function (assert) {
    let response = (await realm.handle(
      new Request(`${realmURL.href}${RUN_COMMIT_PATH.slice(1)}`, {
        method: 'POST',
        headers: { Accept: JSONAPI, Authorization: `Bearer ${session()}` },
      }),
    ))!;
    assert.strictEqual(response.status, 403, 'an ordinary session is refused');

    // A run of an automation in another realm, which may read this one.
    let { run } = await createAutomationRunToken(dbAdapter, realm, OWNER);
    let elsewhere = 'http://127.0.0.1:4444/run-commit-elsewhere/';
    await dbAdapter.execute(
      `UPDATE automation_runs SET realm = $1 WHERE id = $2`,
      {
        bind: [elsewhere, run.id],
      },
    );
    let reader = mintRunToken({
      realmSecretSeed,
      run: { ...run, realm: elsewhere as never },
      realmURL: elsewhere,
      readRealms: [realmURL.href],
      writesCap: 10,
      realmServerURL: realm.realmServerURL,
      timeLimitSeconds: 600,
    });
    assert.strictEqual(
      (await commit(reader)).status,
      403,
      'a run that may only read this realm is refused',
    );
    let foreign = mintRunToken({
      realmSecretSeed,
      run: { ...run, realm: elsewhere as never },
      realmURL: elsewhere,
      readRealms: [],
      writesCap: 10,
      realmServerURL: realm.realmServerURL,
      timeLimitSeconds: 600,
    });
    assert.strictEqual(
      (await commit(foreign)).status,
      401,
      'a run of another realm is refused',
    );
  });
});
