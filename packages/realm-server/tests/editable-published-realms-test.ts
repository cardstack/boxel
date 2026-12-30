import QUnit from 'qunit';
const { module, test } = QUnit;
import type { SuperTest, Test } from 'supertest';
import supertest from 'supertest';
import fsExtra from 'fs-extra';
const { ensureDirSync, copySync, unlinkSync, utimesSync } = fsExtra;
import { basename, join } from 'path';
import { dirSync } from 'tmp';
import {
  admitPublishedRealmEditor,
  archiveRealm,
  DEFAULT_PERMISSIONS,
  insertPermissions,
  PUBLISHED_COPY_EDITED,
  type DBAdapter,
  type QueuePublisher,
  type QueueRunner,
  type RealmPermissions,
} from '@cardstack/runtime-common';
import { upsertSessionRoom } from '@cardstack/runtime-common/db-queries/session-room-queries';
import type { PgAdapter } from '@cardstack/postgres';
import type { RealmHttpServer as Server } from '../server.ts';
import {
  closeServer,
  createVirtualNetwork,
  ensureTestUser,
  fixtureDir,
  insertUser,
  matrixURL,
  realmSecretSeed,
  runTestRealmServer,
  setupDB,
  setupTestDatabaseTemplate,
} from './helpers/index.ts';
import { createJWT as createRealmServerJWT } from '../utils/jwt.ts';

const sourceRealmURL = 'http://127.0.0.1:4445/test/';
const copyURL = 'http://publisher.localhost:4445/test/';
const publisher = '@publisher:localhost';
const administrator = '@administrator:localhost';
const reader = '@reader:localhost';
const stranger = '@stranger:localhost';

const NOTE = {
  data: {
    type: 'card',
    attributes: { cardInfo: { name: 'Note' } },
    meta: {
      adoptsFrom: { module: '@cardstack/base/card-api', name: 'CardDef' },
    },
  },
};

interface EditableCopy {
  type: string;
  id: string;
  attributes: { sourceRealmURL: string; session: string };
}

module(basename(import.meta.filename), function () {
  module('editing a published copy', function (hooks) {
    let server: Server;
    let request: SuperTest<Test>;
    let dbAdapter: PgAdapter;
    let realmsRootPath: string;

    async function start(args: {
      dbAdapter: PgAdapter;
      publisher: QueuePublisher;
      runner: QueueRunner;
    }) {
      realmsRootPath = join(dirSync().name, 'realm_server');
      let testRealmDir = join(realmsRootPath, 'test');
      ensureDirSync(testRealmDir);
      copySync(fixtureDir('blank'), testRealmDir);
      ({ testRealmHttpServer: server } = await runTestRealmServer({
        ...args,
        virtualNetwork: createVirtualNetwork(),
        testRealmDir,
        realmsRootPath,
        realmURL: new URL(sourceRealmURL),
        matrixURL,
        permissions: {
          [publisher]: DEFAULT_PERMISSIONS,
          [administrator]: ['read', 'write'],
          [reader]: ['read'],
        },
        domainsForPublishedRealms: {
          boxelSpace: 'localhost',
          boxelSite: 'localhost:4445',
        },
      }));
      request = supertest(server);
    }

    let stop = async () => {
      await closeServer(server);
    };

    let templateDatabase = setupTestDatabaseTemplate(hooks, {
      key: import.meta.filename,
      build: async (args) => {
        await start(args);
        return stop;
      },
    });

    setupDB(hooks, {
      templateDatabase,
      beforeEach: async (_dbAdapter, publisher, runner) => {
        dbAdapter = _dbAdapter;
        await start({ dbAdapter, publisher, runner });
      },
      afterEach: stop,
    });

    hooks.beforeEach(async function () {
      await dbAdapter.execute(
        `INSERT INTO realm_metadata (url, publishable) VALUES ($1, true)
         ON CONFLICT (url) DO UPDATE SET publishable = true`,
        { bind: [sourceRealmURL] },
      );
      for (let user of [publisher, administrator, reader, stranger]) {
        await ensureTestUser(dbAdapter, user);
        await upsertSessionRoom(dbAdapter, user, `!room-of-${user}`);
      }
    });

    function post(path: string, user: string) {
      return request
        .post(path)
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/json')
        .set(
          'Authorization',
          `Bearer ${createRealmServerJWT(
            { user, sessionRoom: `!room-of-${user}` },
            realmSecretSeed,
          )}`,
        );
    }

    async function publish(body: Record<string, unknown> = {}) {
      return await post('/_publish-realm', publisher).send(
        JSON.stringify({
          sourceRealmURL,
          publishedRealmURL: copyURL,
          ...body,
        }),
      );
    }

    async function editableCopies(user: string): Promise<EditableCopy[]> {
      let response = await post('/_editable-published-realms', user).send();
      if (response.status !== 200) {
        throw new Error(`HTTP ${response.status}: ${response.text}`);
      }
      return response.body.data;
    }

    async function saveNote(session: string | undefined) {
      let save = request
        .post(new URL(copyURL).pathname)
        .set('Host', new URL(copyURL).host)
        .set('Accept', 'application/vnd.card+json');
      if (session) {
        save = save.set('Authorization', `Bearer ${session}`);
      }
      return await save.send(JSON.stringify(NOTE));
    }

    async function copyFileRecords() {
      let rows = (await dbAdapter.execute(
        `SELECT file_path FROM realm_file_meta WHERE realm_url = $1`,
        { bind: [copyURL] },
      )) as { file_path: string }[];
      return rows.map(({ file_path }) => file_path);
    }

    async function copyPermissions() {
      return (await dbAdapter.execute(
        `SELECT username, read, write, realm_owner FROM realm_user_permissions
         WHERE realm_url = $1 ORDER BY username`,
        { bind: [copyURL] },
      )) as {
        username: string;
        read: boolean;
        write: boolean;
        realm_owner: boolean;
      }[];
    }

    async function copyWriters() {
      return (await copyPermissions())
        .filter(({ write }) => write)
        .map(({ username }) => username);
    }

    async function setSourcePermissions(permissions: RealmPermissions) {
      await insertPermissions(dbAdapter, new URL(sourceRealmURL), permissions);
    }

    test('the first publisher is listed the copy and saves a card to it', async function (assert) {
      let published = await publish();
      assert.strictEqual(published.status, 202, published.text);
      assert.deepEqual(await copyWriters(), [], 'a publish grants no write');

      // Who published the copy decides, not who administers its source now.
      await setSourcePermissions({ [publisher]: ['read'] });
      let copies = await editableCopies(publisher);
      assert.deepEqual(
        copies.map(({ type, id, attributes }) => [
          type,
          id,
          attributes.sourceRealmURL,
        ]),
        [['editable-published-realm', copyURL, sourceRealmURL]],
      );

      let saved = await saveNote(copies[0].attributes.session);
      assert.strictEqual(saved.status, 201, saved.text);
      let row = (await copyPermissions()).find(
        ({ username }) => username === publisher,
      );
      assert.true(row?.realm_owner, 'the publisher keeps the owner flag');
    });

    test('an administrator of the source is listed the copy and saves a card to it, one added after the publish included', async function (assert) {
      let published = await publish();
      assert.strictEqual(published.status, 202, published.text);

      let [copy] = await editableCopies(administrator);
      assert.strictEqual(copy?.id, copyURL);
      let saved = await saveNote(copy.attributes.session);
      assert.strictEqual(saved.status, 201, saved.text);

      assert.deepEqual(await editableCopies(stranger), []);
      await setSourcePermissions({ [stranger]: ['read', 'write'] });
      let [added] = await editableCopies(stranger);
      assert.strictEqual(added?.id, copyURL);
      let savedByAdded = await saveNote(added.attributes.session);
      assert.strictEqual(savedByAdded.status, 201, savedByAdded.text);
    });

    test('someone who stops administering the source can no longer save to the copy, and its first publisher still can', async function (assert) {
      let published = await publish();
      assert.strictEqual(published.status, 202, published.text);
      await setSourcePermissions({ [stranger]: ['read', 'write'] });
      for (let user of [administrator, stranger, publisher]) {
        assert.strictEqual((await editableCopies(user)).length, 1, user);
      }

      await setSourcePermissions({
        [administrator]: ['read'],
        [stranger]: [],
        [publisher]: ['read'],
      });
      assert.deepEqual(await copyWriters(), [publisher]);
      for (let user of [administrator, stranger]) {
        assert.deepEqual(await editableCopies(user), [], user);
      }
      assert.strictEqual((await editableCopies(publisher)).length, 1);
    });

    test('someone who stops administering the source while the copy is being listed to them gets no write', async function (assert) {
      let published = await publish();
      assert.strictEqual(published.status, 202, published.text);

      // Removes them once the listing has read who administers the source.
      let removed = false;
      let adapter = new Proxy<DBAdapter>(dbAdapter, {
        get(target, property) {
          let value = Reflect.get(target, property, target);
          if (property !== 'execute') {
            return typeof value === 'function' ? value.bind(target) : value;
          }
          return async (...args: Parameters<DBAdapter['execute']>) => {
            let result = await target.execute(...args);
            if (!removed) {
              removed = true;
              await setSourcePermissions({ [administrator]: [] });
            }
            return result;
          };
        },
      });
      let listed = await admitPublishedRealmEditor(
        adapter,
        administrator,
        'localhost',
      );

      assert.true(removed, 'they were removed during the listing');
      assert.deepEqual(listed, []);
      assert.deepEqual(await copyWriters(), []);
    });

    test('a publish to an address where the realm itself is served is refused, and makes no copy', async function (assert) {
      await dbAdapter.execute(
        `WITH realm AS (
           INSERT INTO realm_registry (url, kind, disk_id, owner_username)
           VALUES ($1, 'source', 'test', 'publisher') RETURNING id
         )
         INSERT INTO realm_host_urls (realm_id, kind, host, path_prefix, is_canonical, created_by)
         SELECT id, 'boxel-space', 'publisher.localhost:4445', '/test/', true, $2
         FROM realm`,
        { bind: [sourceRealmURL, publisher] },
      );
      let refused = await publish();
      assert.strictEqual(refused.status, 422, refused.text);
      assert.true(refused.text.includes(copyURL), refused.text);
      assert.deepEqual(await copyPermissions(), []);
    });

    test('someone who only reads the source, and someone with no access to it, are listed nothing and can’t save to the copy', async function (assert) {
      let published = await publish();
      assert.strictEqual(published.status, 202, published.text);

      for (let user of [reader, stranger]) {
        assert.deepEqual(await editableCopies(user), [], user);
        let session = createRealmServerJWT(
          {
            user,
            sessionRoom: `!room-of-${user}`,
            realm: copyURL,
            permissions: ['read'],
            realmServerURL: new URL('/', sourceRealmURL).href,
          } as Parameters<typeof createRealmServerJWT>[0],
          realmSecretSeed,
        );
        let saved = await saveNote(session);
        assert.strictEqual(saved.status, 403, `${user}: ${saved.text}`);
      }
      assert.deepEqual(await copyWriters(), []);
    });

    test('the copy’s bot and everyone never get write', async function (assert) {
      let published = await publish();
      assert.strictEqual(published.status, 202, published.text);
      let bot = (await copyPermissions())
        .map(({ username }) => username)
        .find((username) => username.startsWith('@realm/_published_'));
      assert.ok(bot, 'the copy has a bot');
      await insertUser(dbAdapter, bot!, 'cus_bot', null);

      // The bot holds the same owner row as the publisher, and the source
      // may be writable by everyone.
      await setSourcePermissions({ '*': ['read', 'write'] });
      assert.deepEqual(await editableCopies(bot!), []);
      assert.deepEqual(await editableCopies(reader), []);
      await editableCopies(publisher);
      await editableCopies(administrator);
      assert.deepEqual(await copyWriters(), [administrator, publisher]);

      let anonymous = await saveNote(undefined);
      assert.strictEqual(anonymous.status, 401, anonymous.text);
    });

    test('a caller who isn’t signed in is refused', async function (assert) {
      let response = await request
        .post('/_editable-published-realms')
        .set('Accept', 'application/vnd.api+json');
      assert.strictEqual(response.status, 401, response.text);
    });

    test('an archived copy is not listed', async function (assert) {
      let published = await publish();
      assert.strictEqual(published.status, 202, published.text);
      await archiveRealm(dbAdapter, new URL(copyURL));
      assert.deepEqual(await editableCopies(publisher), []);
    });

    test('republishing keeps the editors', async function (assert) {
      await publish();
      await editableCopies(administrator);
      let republished = await publish();
      assert.strictEqual(republished.status, 202, republished.text);
      assert.deepEqual(await copyWriters(), [administrator]);
    });

    test('a publish that asks is refused over a copy edited since its last publish, and one that doesn’t ask isn’t', async function (assert) {
      let published = await publish({ refuseIfEdited: true });
      assert.strictEqual(published.status, 202, published.text);
      let copyPath = join(realmsRootPath, '_published', published.body.data.id);

      let unedited = await publish({ refuseIfEdited: true });
      assert.strictEqual(
        unedited.status,
        202,
        `a republish doesn't count as an edit: ${unedited.text}`,
      );

      let [copy] = await editableCopies(publisher);
      let saved = await saveNote(copy.attributes.session);
      assert.strictEqual(saved.status, 201, saved.text);
      // As if saved a while after the publish.
      let later = new Date(Date.now() + 60_000);
      let savedFile = `${(saved.body.data.id as string).slice(copyURL.length)}.json`;
      utimesSync(join(copyPath, savedFile), later, later);
      assert.true((await copyFileRecords()).includes(savedFile));

      let refused = await publish({ refuseIfEdited: true });
      assert.strictEqual(refused.status, 409, refused.text);
      assert.strictEqual(refused.body.errors[0].code, PUBLISHED_COPY_EDITED);

      let replaced = await publish();
      assert.strictEqual(replaced.status, 202, replaced.text);
      assert.false(
        (await copyFileRecords()).includes(savedFile),
        'the replaced card leaves no record that would have indexing wait for its file',
      );
      let afterwards = await publish({ refuseIfEdited: true });
      assert.strictEqual(
        afterwards.status,
        202,
        `the publish replaced the edits: ${afterwards.text}`,
      );

      // Not a file the realm indexes, so no pass waits for it to come back.
      unlinkSync(join(copyPath, '.gitkeep'));
      utimesSync(copyPath, later, later);
      let afterDelete = await publish({ refuseIfEdited: true });
      assert.strictEqual(
        afterDelete.status,
        409,
        `a deleted file is an edit: ${afterDelete.text}`,
      );
    });
  });
});
