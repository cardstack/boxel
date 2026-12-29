// `scripts/reset-sha1-history.ts` as an operator runs it: a process against
// the database and a history root that starts SHA-1 histories over.

import QUnit from 'qunit';
const { module, test } = QUnit;
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initRepo, repoPath } from '../src/repo-format.ts';
import { insertRealm, setupTestDatabase, type TestRealm } from './helpers.ts';

const RESET = join(
  import.meta.dirname,
  '..',
  'scripts',
  'reset-sha1-history.ts',
);
const SHA1_HEAD = 'a'.repeat(40);
const SHA256_HEAD = 'b'.repeat(64);

interface Run {
  code: number | null;
  log: string;
}

module('reset-sha1-history', (hooks) => {
  let database = setupTestDatabase(hooks);
  let historyRoot: string;

  hooks.beforeEach(async () => {
    historyRoot = await mkdtemp(join(tmpdir(), 'realm-history-reset-'));
  });
  hooks.afterEach(async () => {
    await rm(historyRoot, { recursive: true, force: true });
  });

  async function reset(...args: string[]): Promise<Run> {
    let child = spawn(process.execPath, [RESET, ...args], {
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    child.stdout.on('data', (chunk) => (log += chunk));
    child.stderr.on('data', (chunk) => (log += chunk));
    let code = await new Promise<number | null>((resolve) =>
      child.once('exit', resolve),
    );
    return { code, log };
  }

  function sha1Repo(realmId: string): void {
    execFileSync('git', [
      'init',
      '--quiet',
      '--bare',
      '--object-format=sha1',
      repoPath(historyRoot, realmId),
    ]);
  }

  async function exists(path: string): Promise<boolean> {
    try {
      await stat(path);
      return true;
    } catch {
      return false;
    }
  }

  async function recorded(
    realm: TestRealm,
    { head, objectId }: { head: string; objectId: string },
  ): Promise<void> {
    await database.db.execute(
      `UPDATE realm_history_state
       SET head = $2, cursor_seq = 42, status = 'stalled',
           stalled_reason = 'is not a SHA-256 repo'
       WHERE realm_id = $1`,
      { bind: [realm.id, head] },
    );
    await database.db.execute(
      `INSERT INTO realm_history_path_state
         (realm_id, path, content_hash, size, object_id)
       VALUES ($1, 'card.json', 'hash', 2, $2)`,
      { bind: [realm.id, objectId] },
    );
  }

  async function stateOf(realmId: string) {
    let [row] = await database.db.execute(
      `SELECT enabled, cursor_seq::text AS cursor_seq, head, status,
              (SELECT count(*)::int FROM realm_history_path_state
               WHERE realm_id = $1) AS paths
       FROM realm_history_state WHERE realm_id = $1`,
      { bind: [realmId] },
    );
    return row;
  }

  test('lists SHA-1 histories without --apply, and resets exactly those with it', async (assert) => {
    let enabled = await insertRealm(database.db, {
      url: 'http://localhost:4201/user/enabled/',
      diskId: 'user/enabled',
    });
    sha1Repo(enabled.id);
    await recorded(enabled, { head: SHA1_HEAD, objectId: 'c'.repeat(40) });

    let disabled = await insertRealm(database.db, {
      url: 'http://localhost:4201/user/disabled/',
      diskId: 'user/disabled',
      enabled: false,
    });
    sha1Repo(disabled.id);

    // SHA-1 ids in the rows but no repo, as when a repo was lost.
    let rowsOnly = await insertRealm(database.db, {
      url: 'http://localhost:4201/user/rows-only/',
      diskId: 'user/rows-only',
    });
    await recorded(rowsOnly, { head: SHA1_HEAD, objectId: 'd'.repeat(40) });

    let current = await insertRealm(database.db, {
      url: 'http://localhost:4201/user/current/',
      diskId: 'user/current',
    });
    await initRepo(repoPath(historyRoot, current.id));
    await recorded(current, { head: SHA256_HEAD, objectId: 'e'.repeat(64) });

    // Started over by hand into a SHA-256 repo, with stale SHA-1 path state.
    let staleRows = await insertRealm(database.db, {
      url: 'http://localhost:4201/user/stale-rows/',
      diskId: 'user/stale-rows',
    });
    await initRepo(repoPath(historyRoot, staleRows.id));
    await recorded(staleRows, { head: SHA256_HEAD, objectId: 'f'.repeat(40) });

    let unregistered = await insertRealm(database.db, {
      url: 'http://localhost:4201/user/unregistered/',
      diskId: 'user/unregistered',
    });
    sha1Repo(unregistered.id);
    await database.db.execute(`DELETE FROM realm_registry WHERE id = $1`, {
      bind: [unregistered.id],
    });

    let orphan = '00000000-0000-4000-8000-000000000001';
    sha1Repo(orphan);

    let dryRun = await reset(`--historyRoot=${historyRoot}`);
    assert.strictEqual(dryRun.code, 0, `the dry run succeeds (${dryRun.log})`);
    assert.true(
      dryRun.log.includes('6 realm(s) have SHA-1 history'),
      `it counts the SHA-1 histories (${dryRun.log})`,
    );
    assert.false(
      dryRun.log.includes(current.id),
      'it leaves the SHA-256 realm out',
    );
    assert.true(
      dryRun.log.includes(
        `${staleRows.url} (${staleRows.id}): path state holds SHA-1 ids, its repo is SHA-256, and the revisions it holds will be lost`,
      ),
      `it warns that a SHA-256 repo's revisions will be lost (${dryRun.log})`,
    );
    assert.true(
      await exists(repoPath(historyRoot, enabled.id)),
      'the dry run deletes nothing',
    );
    assert.strictEqual(
      (await stateOf(enabled.id))?.head,
      SHA1_HEAD,
      'the dry run changes no row',
    );

    let run = await reset(`--historyRoot=${historyRoot}`, '--apply');
    assert.strictEqual(run.code, 0, `the reset succeeds (${run.log})`);
    assert.true(
      run.log.includes('reset 6 of 6 realm(s)'),
      `it reports the count (${run.log})`,
    );
    assert.true(
      run.log.includes('Start realm-historian again'),
      `it asks for realm-historian to be started (${run.log})`,
    );

    for (let id of [enabled.id, disabled.id, unregistered.id, orphan]) {
      assert.false(
        await exists(repoPath(historyRoot, id)),
        `the SHA-1 repo of ${id} is gone`,
      );
    }
    for (let realm of [enabled, rowsOnly, staleRows]) {
      assert.deepEqual(
        { ...(await stateOf(realm.id)) },
        {
          enabled: true,
          cursor_seq: '0',
          head: null,
          status: 'ok',
          paths: 0,
        },
        `${realm.url} records again from a fresh state row`,
      );
    }
    assert.strictEqual(
      await stateOf(disabled.id),
      undefined,
      'a realm whose recording was off gets no state row',
    );
    assert.strictEqual(
      await stateOf(unregistered.id),
      undefined,
      'a realm that is no longer registered gets no state row',
    );
    assert.true(
      await exists(repoPath(historyRoot, current.id)),
      'the SHA-256 repo is kept',
    );
    assert.deepEqual(
      { ...(await stateOf(current.id)) },
      {
        enabled: true,
        cursor_seq: '42',
        head: SHA256_HEAD,
        status: 'stalled',
        paths: 1,
      },
      "the SHA-256 realm's rows are untouched",
    );

    let again = await reset(`--historyRoot=${historyRoot}`, '--apply');
    assert.strictEqual(again.code, 0, 'running it again succeeds');
    assert.true(
      again.log.includes('no SHA-1 history'),
      `and finds nothing left (${again.log})`,
    );
  });

  test('--apply refuses while a realm-historian task holds a lease', async (assert) => {
    let realm = await insertRealm(database.db, {
      url: 'http://localhost:4201/user/enabled/',
      diskId: 'user/enabled',
    });
    sha1Repo(realm.id);
    await recorded(realm, { head: SHA1_HEAD, objectId: 'c'.repeat(40) });
    await database.db.execute(
      `INSERT INTO realm_historian_leases (shard, holder, expires_at)
       VALUES ('0', 'task-1', now() + interval '30 seconds')`,
    );

    let run = await reset(`--historyRoot=${historyRoot}`, '--apply');
    assert.strictEqual(run.code, 1, `the script fails (${run.log})`);
    assert.true(
      run.log.includes('holds a shard lease'),
      `it says why (${run.log})`,
    );
    assert.true(
      await exists(repoPath(historyRoot, realm.id)),
      'the repo is kept',
    );
    assert.strictEqual(
      (await stateOf(realm.id))?.head,
      SHA1_HEAD,
      'the rows are kept',
    );

    await database.db.execute(
      `UPDATE realm_historian_leases SET expires_at = now() - interval '1 second'`,
    );
    let afterExpiry = await reset(`--historyRoot=${historyRoot}`, '--apply');
    assert.strictEqual(
      afterExpiry.code,
      0,
      `an expired lease doesn't hold it up (${afterExpiry.log})`,
    );
  });

  test('a reset that stopped after deleting the repo is found and finished', async (assert) => {
    let realm = await insertRealm(database.db, {
      url: 'http://localhost:4201/user/interrupted/',
      diskId: 'user/interrupted',
    });
    await database.db.execute(
      `UPDATE realm_history_state
       SET status = 'stalled', stalled_reason = 'resetting its SHA-1 history repo'
       WHERE realm_id = $1`,
      { bind: [realm.id] },
    );

    let run = await reset(`--historyRoot=${historyRoot}`, '--apply');
    assert.strictEqual(run.code, 0, `the reset succeeds (${run.log})`);
    assert.true(
      run.log.includes('an earlier reset did not finish'),
      `it says why the realm counts (${run.log})`,
    );
    assert.deepEqual(
      { ...(await stateOf(realm.id)) },
      { enabled: true, cursor_seq: '0', head: null, status: 'ok', paths: 0 },
      'the realm gets a fresh state row',
    );
  });

  test('a history root that is not there fails rather than finding nothing', async (assert) => {
    let run = await reset(`--historyRoot=${join(historyRoot, 'missing')}`);
    assert.strictEqual(run.code, 1, `the script fails (${run.log})`);
    assert.true(
      run.log.includes('is not a history root'),
      `it says why (${run.log})`,
    );
  });
});
