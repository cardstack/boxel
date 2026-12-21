import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename, join } from 'path';
import { mkdtemp, rm, stat } from 'fs/promises';
import { tmpdir } from 'os';
import type { Test, SuperTest } from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import type { PgAdapter } from '@cardstack/postgres';
import { param, query, SupportedMimeType } from '@cardstack/runtime-common';
import {
  setChangeJournalSink,
  type ChangeJournalEvent,
} from '@cardstack/runtime-common/card-operations/telemetry';
import { Historian } from '@cardstack/realm-historian/src/historian';
import { Heartbeat } from '@cardstack/realm-historian/src/health';
import { DEFAULT_GROUPING_LIMITS } from '@cardstack/realm-historian/src/grouper';
import { GitRealmHistoryReader } from '@cardstack/realm-historian/src/reader';
import { repoPath } from '@cardstack/realm-historian/src/repo-format';
import {
  createJWTForRealmURL,
  realmSecretSeed,
  setupPermissionedRealmCached,
  testRealmURLFor,
  waitUntil,
} from './helpers/index.ts';
import { FailableChangeJournal } from './helpers/failable-change-journal.ts';
import { recordNewRealms } from './helpers/realm-history.ts';
import { createJWT as createRealmServerJWT } from '../utils/jwt.ts';

// Deleting a realm removes its history at once, archiving it keeps its
// history, and a realm created again at the same URL starts a history of its
// own. realm-historian runs in-process against the test database, as it runs
// beside the realm server.

const WAIT = { timeout: 20_000, interval: 50 };

interface Revision {
  author: string;
  subject: string;
  parents: string[];
}

module(basename(import.meta.filename), function (hooks) {
  let journal = new FailableChangeJournal();
  let request: SuperTest<Test>;
  let dbAdapter: PgAdapter;
  let realmsRoot: string;
  let historyRoot: string;
  let historian: Historian | undefined;
  let failures: unknown[];
  let reported: ChangeJournalEvent[];

  // Below the server's root, which create-realm refuses to share with a realm.
  setupPermissionedRealmCached(hooks, {
    realmURL: testRealmURLFor('test/'),
    permissions: { '*': ['read'] },
    fileSystem: {},
    history: { journal },
    onRealmSetup(args) {
      request = args.request;
      dbAdapter = args.dbAdapter;
      realmsRoot = join(args.dir.name, 'realm_server_1');
      journal.reset();
    },
  });

  hooks.beforeEach(async function () {
    reported = [];
    setChangeJournalSink((record) => reported.push(record));
    failures = [];
    historyRoot = await mkdtemp(join(tmpdir(), 'realm-history-delete-'));
    await recordNewRealms(dbAdapter);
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
        holder: 'realm-history-delete-realm-test',
      },
      recording: {
        // Short enough that a sweep's revision, which waits out the maximum
        // age after its walk, lands within a test.
        limits: {
          ...DEFAULT_GROUPING_LIMITS,
          quietPeriodMs: 100,
          maxAgeMs: 500,
        },
        clockGraceMs: 0,
      },
    });
    historian.run().catch((error) => failures.push(error));
  });

  // Runs before the realm's own teardown, which closes the database.
  hooks.afterEach(async function () {
    await historian?.stop();
    historian = undefined;
    setChangeJournalSink(undefined);
    await rm(historyRoot, { recursive: true, force: true });
  });

  function serverAuth(user: string): string {
    return `Bearer ${createRealmServerJWT(
      { user, sessionRoom: 'session-room-test' },
      realmSecretSeed,
    )}`;
  }

  async function createRealm(owner: string, endpoint: string) {
    let response = await request
      .post('/_create-realm')
      .set('Accept', 'application/vnd.api+json')
      .set('Content-Type', 'application/json')
      .set('Authorization', serverAuth(owner))
      .send(
        JSON.stringify({
          data: { type: 'realm', attributes: { name: 'History', endpoint } },
        }),
      );
    if (response.status !== 202) {
      throw new Error(
        `creating a realm answered ${response.status}: ${response.text}`,
      );
    }
    let url = response.body.data.id as string;
    return { url, id: (await registryId(url))! };
  }

  async function realmRequest(
    action: 'delete' | 'archive' | 'unarchive',
    user: string,
    realmURL: string,
  ): Promise<number> {
    let body = JSON.stringify({ data: { type: 'realm', id: realmURL } });
    let pending =
      action === 'delete'
        ? request.delete('/_delete-realm')
        : request.post(`/_${action}-realm`);
    let response = await pending
      .set('Accept', 'application/vnd.api+json')
      .set('Content-Type', 'application/json')
      .set('Authorization', serverAuth(user))
      .send(body);
    return response.status;
  }

  async function writeFile(
    owner: string,
    realmURL: string,
    path: string,
    content: string,
  ): Promise<void> {
    let response = await request
      .post(`${new URL(realmURL).pathname}${path}`)
      .set('Accept', SupportedMimeType.CardSource)
      .set('Content-Type', 'text/plain;charset=UTF-8')
      .set(
        'Authorization',
        `Bearer ${createJWTForRealmURL({
          realmURL,
          realmServerURL: new URL(realmURL).origin + '/',
          user: owner,
          permissions: ['read', 'write', 'realm-owner'],
        })}`,
      )
      .send(content);
    if (response.status !== 204) {
      throw new Error(`writing ${path} answered ${response.status}`);
    }
  }

  async function registryId(realmURL: string): Promise<string | undefined> {
    let [row] = await query(dbAdapter, [
      'SELECT id::text AS id FROM realm_registry WHERE url =',
      param(realmURL),
    ]);
    return row?.id as string | undefined;
  }

  async function head(realmId: string): Promise<string | undefined> {
    let [row] = await query(dbAdapter, [
      'SELECT head FROM realm_history_state WHERE realm_id =',
      param(realmId),
    ]);
    return (row?.head as string | null) ?? undefined;
  }

  // What the realm's history holds: its repo, its state row and its path
  // state rows.
  async function history(realmId: string) {
    let [state] = await query(dbAdapter, [
      'SELECT count(*)::int AS count FROM realm_history_state WHERE realm_id =',
      param(realmId),
    ]);
    let [paths] = await query(dbAdapter, [
      'SELECT count(*)::int AS count FROM realm_history_path_state',
      'WHERE realm_id =',
      param(realmId),
    ]);
    return {
      repo: await exists(repoPath(historyRoot, realmId)),
      state: Number(state.count),
      paths: Number(paths.count),
    };
  }

  // The realm's revisions, newest first, read as the realm server reads them.
  async function revisions(realmId: string): Promise<Revision[]> {
    let result = await new GitRealmHistoryReader({ historyRoot }).readHistory(
      realmId,
      {},
    );
    if (result.kind !== 'history') {
      throw new Error(`no history for ${realmId}: ${result.kind}`);
    }
    return result.revisions.map(({ author, message, parent }) => ({
      author,
      subject: message.split('\n')[0],
      parents: parent ? [parent] : [],
    }));
  }

  async function waitForRevision(realmId: string, after?: string) {
    return await waitUntil(async () => {
      let current = await head(realmId);
      return current !== undefined && current !== after ? current : undefined;
    }, WAIT);
  }

  async function waitForRemoval(realmId: string) {
    await waitUntil(async () => {
      let { repo, state, paths } = await history(realmId);
      return !repo && state === 0 && paths === 0;
    }, WAIT);
  }

  async function deleteEvents(realmURL: string) {
    let rows = await query(dbAdapter, [
      "SELECT realm_id::text AS realm_id, author, channel FROM realm_change_events WHERE intent->>'kind' = 'delete-realm' AND realm_url =",
      param(realmURL),
    ]);
    return rows.map((row) => ({
      realmId: String(row.realm_id),
      author: String(row.author),
      channel: String(row.channel),
    }));
  }

  test('deleting a realm removes its repo and history rows at once', async function (assert) {
    let owner = `@user-${uuidv4()}:localhost`;
    let realm = await createRealm(owner, `realm-${uuidv4()}`);
    await waitForRevision(realm.id);
    let before = await history(realm.id);
    assert.true(before.repo, 'the realm has a repo');
    assert.strictEqual(before.state, 1, 'and a state row');
    assert.true(before.paths > 0, 'and the state of its paths');

    reported = [];
    assert.strictEqual(await realmRequest('delete', owner, realm.url), 204);

    assert.deepEqual(await deleteEvents(realm.url), [
      { realmId: realm.id, author: owner, channel: 'system' },
    ]);
    assert.deepEqual(
      reported.map(({ realm, outcome }) => ({ realm, outcome })),
      [{ realm: realm.url, outcome: 'written' }],
      'the deletion is reported written',
    );
    await waitForRemoval(realm.id);
    assert.deepEqual(failures, []);
  });

  test('deleting a realm whose recording was turned off still removes the history it kept', async function (assert) {
    let owner = `@user-${uuidv4()}:localhost`;
    let realm = await createRealm(owner, `realm-${uuidv4()}`);
    await waitForRevision(realm.id);
    // What `scripts/enable.ts off` does: the flag goes, the history stays.
    await query(dbAdapter, [
      'UPDATE realm_history_state SET enabled = false WHERE realm_id =',
      param(realm.id),
    ]);

    assert.strictEqual(await realmRequest('delete', owner, realm.url), 204);

    assert.deepEqual(await deleteEvents(realm.url), [
      { realmId: realm.id, author: owner, channel: 'system' },
    ]);
    await waitForRemoval(realm.id);
    assert.deepEqual(failures, []);
  });

  test("archiving and unarchiving a realm keeps its history, and the realm's next write is its next revision", async function (assert) {
    let owner = `@user-${uuidv4()}:localhost`;
    let realm = await createRealm(owner, `realm-${uuidv4()}`);
    let first = await waitForRevision(realm.id);
    let before = await history(realm.id);

    assert.strictEqual(await realmRequest('archive', owner, realm.url), 200);
    assert.deepEqual(await history(realm.id), before, 'archived, it is kept');
    assert.strictEqual(await head(realm.id), first);

    assert.strictEqual(await realmRequest('unarchive', owner, realm.url), 200);
    assert.deepEqual(await history(realm.id), before, 'unarchived, too');

    await writeFile(owner, realm.url, 'after-unarchive.txt', 'hello');
    let next = await waitForRevision(realm.id, first);
    let [latest] = await revisions(realm.id);
    assert.deepEqual(
      latest.parents,
      [first],
      `the write's revision ${next} follows the revision from before the archive`,
    );
    assert.strictEqual(latest.author, owner);
    assert.deepEqual(failures, []);
  });

  test('a realm created again at the same URL starts a history of its own', async function (assert) {
    let owner = `@user-${uuidv4()}:localhost`;
    let endpoint = `realm-${uuidv4()}`;
    let deleted = await createRealm(owner, endpoint);
    await waitForRevision(deleted.id);
    assert.strictEqual(await realmRequest('delete', owner, deleted.url), 204);
    await waitForRemoval(deleted.id);

    let recreated = await createRealm(owner, endpoint);
    assert.strictEqual(recreated.url, deleted.url, 'at the same URL');
    assert.notStrictEqual(recreated.id, deleted.id, 'with a new registry id');
    await waitForRevision(recreated.id);

    assert.deepEqual(
      (await revisions(recreated.id)).map(({ author, subject, parents }) => ({
        author,
        subject,
        parents,
      })),
      [{ author: owner, subject: 'Initial snapshot', parents: [] }],
      "the new realm's repo starts with its own initial snapshot",
    );
    assert.false(
      (await history(deleted.id)).repo,
      "the deleted realm's repo stays gone",
    );
    assert.deepEqual(failures, []);
  });

  test('a journal failure still deletes the realm, and its history is kept', async function (assert) {
    let owner = `@user-${uuidv4()}:localhost`;
    let realm = await createRealm(owner, `realm-${uuidv4()}`);
    await waitForRevision(realm.id);
    let before = await history(realm.id);
    reported = [];
    journal.failNext = true;

    assert.strictEqual(await realmRequest('delete', owner, realm.url), 204);

    assert.strictEqual(
      await registryId(realm.url),
      undefined,
      'the realm is deleted',
    );
    assert.deepEqual(await deleteEvents(realm.url), [], 'with no event');
    assert.deepEqual(
      reported.map(({ realm, outcome }) => ({ realm, outcome })),
      [{ realm: realm.url, outcome: 'failed' }],
    );
    // Another realm's first event makes the task load the realms again, and
    // that load finds the deleted realm's registry row gone. Nothing says
    // the realm was deleted, so its history waits for an operator rather
    // than go on a missing registry row alone.
    let other = await createRealm(owner, `realm-${uuidv4()}`);
    await waitForRevision(other.id);
    assert.deepEqual(await history(realm.id), before);
    assert.deepEqual(failures, []);
  });
});

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
