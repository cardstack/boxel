import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename, join } from 'path';
import supertest from 'supertest';
import type { SuperTest, Test } from 'supertest';
import { dirSync } from 'tmp';
import fsExtra from 'fs-extra';
const { copySync, ensureDirSync } = fsExtra;
import jsonwebtoken from 'jsonwebtoken';
import {
  insertPermissions,
  narrowToRenderReadScope,
  renderSessionSecret,
  SupportedMimeType,
  type RealmPermissions,
} from '@cardstack/runtime-common';
import type { RealmHttpServer as Server } from '../server.ts';
import {
  closeServer,
  createVirtualNetwork,
  fixtureDir,
  matrixURL,
  realmSecretSeed,
  runTestRealmServer,
  setupDB,
  setupTestDatabaseTemplate,
  testRealmServerMatrixUserId,
} from './helpers/index.ts';
import {
  buildCreatePrerenderAuth,
  renderSessionLifetimeSeconds,
} from '../prerender/auth.ts';
import { revokeUserSessions } from '@cardstack/runtime-common/db-queries/user-queries';
import type { PgAdapter } from '@cardstack/postgres';

// The render session: what a render tab holds when a realm renders its own
// cards, whose output is kept and served to others. The tab runs code anyone
// who may write the realm can put there, an OAuth app among them, so the
// session only reads, and is good nowhere but a realm's reads and the
// federated read endpoints.

const SERVER_ORIGIN = 'http://127.0.0.1:4445';
const REALM_URL = `${SERVER_ORIGIN}/test/`;
const OWNER = '@owner:localhost';

const createPrerenderAuth = buildCreatePrerenderAuth(
  realmSecretSeed,
  SERVER_ORIGIN,
);

// The session the indexer's render of this realm holds for it.
function renderSession(user = OWNER): string {
  return JSON.parse(
    createPrerenderAuth(
      user,
      { [REALM_URL]: ['read', 'write', 'realm-owner'] },
      { realmAuthority: true, renders: REALM_URL },
    ),
  )[REALM_URL];
}

module(basename(import.meta.filename), function () {
  module('a render session', function (hooks) {
    let testRealmHttpServer: Server;
    let testRealm: any;
    let request: SuperTest<Test>;
    let dbAdapter: PgAdapter;
    let virtualNetwork = createVirtualNetwork();

    async function startRealmServer(
      dbAdapter: any,
      publisher: any,
      runner: any,
    ) {
      if (testRealm) {
        virtualNetwork.unmount(testRealm.handle);
      }
      let dir = dirSync();
      let testRealmDir = join(dir.name, 'realm_server_1', 'test');
      ensureDirSync(testRealmDir);
      copySync(fixtureDir('simple'), testRealmDir);
      ({ testRealm, testRealmHttpServer } = await runTestRealmServer({
        virtualNetwork,
        testRealmDir,
        realmsRootPath: join(dir.name, 'realm_server_1'),
        realmURL: new URL(REALM_URL),
        permissions: { [OWNER]: ['read', 'write', 'realm-owner'] },
        dbAdapter,
        publisher,
        runner,
        matrixURL,
      }));
      request = supertest(testRealmHttpServer);
    }

    async function stopRealmServer() {
      await closeServer(testRealmHttpServer);
    }

    let templateDatabase = setupTestDatabaseTemplate(hooks, {
      key: import.meta.filename,
      build: async ({ dbAdapter, publisher, runner }) => {
        await startRealmServer(dbAdapter, publisher, runner);
        return stopRealmServer;
      },
    });

    setupDB(hooks, {
      templateDatabase,
      beforeEach: async (_dbAdapter, publisher, runner) => {
        dbAdapter = _dbAdapter;
        await startRealmServer(dbAdapter, publisher, runner);
      },
      afterEach: stopRealmServer,
    });

    function readCard(session: string) {
      return request
        .get('/test/person-1')
        .set('Accept', SupportedMimeType.CardJson)
        .set('Authorization', `Bearer ${session}`);
    }

    function searchRealm(session: string) {
      return request
        .post('/test/_search')
        .set('Accept', SupportedMimeType.CardJson)
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Authorization', `Bearer ${session}`)
        .send({});
    }

    function writeSource(session: string, assumeUser?: string) {
      let pending = request
        .post('/test/written.gts')
        .set('Accept', 'application/vnd.card+source')
        .set('Authorization', `Bearer ${session}`);
      if (assumeUser) {
        pending = pending.set('X-Boxel-Assume-User', assumeUser);
      }
      return pending.send('export const written = true;');
    }

    function federatedInfo(session: string) {
      return request
        .post('/_federated-info')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Content-Type', 'application/json')
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Authorization', `Bearer ${session}`)
        .send({ realms: [REALM_URL] });
    }

    test('it is signed under its own key and lasts as long as the longest job that renders under it', function (assert) {
      let session = renderSession();
      assert.throws(
        () => jsonwebtoken.verify(session, realmSecretSeed),
        'the bare realm seed does not verify it',
      );
      let claims = jsonwebtoken.verify(
        session,
        renderSessionSecret(realmSecretSeed),
      ) as jsonwebtoken.JwtPayload;
      assert.deepEqual(claims.renderSession, {
        scope: 'writers-read-set',
        realm: REALM_URL,
      });
      assert.true(claims.realmAuthority);
      assert.strictEqual(
        claims.exp! - claims.iat!,
        renderSessionLifetimeSeconds(),
      );
      assert.true(
        renderSessionLifetimeSeconds() < 24 * 60 * 60,
        'it lasts less than a day',
      );
    });

    test('it reads, as the user it names', async function (assert) {
      let session = renderSession();
      assert.strictEqual((await readCard(session)).status, 200, 'a card');
      assert.strictEqual(
        (await searchRealm(session)).status,
        200,
        'a search sent as a QUERY',
      );
      assert.strictEqual(
        (await federatedInfo(session)).status,
        200,
        'a federated read',
      );
    });

    test('it writes nothing, whatever the user it names may do, and assumes no other user', async function (assert) {
      let session = renderSession();
      assert.strictEqual(
        (await writeSource(session)).status,
        403,
        'a source write is refused',
      );
      assert.strictEqual(
        (await writeSource(session, OWNER)).status,
        403,
        'a source write naming a user to assume is refused',
      );
      let operations = await request
        .post('/test/_operations')
        .set('Accept', SupportedMimeType.BoxelOperations)
        .set('Content-Type', SupportedMimeType.BoxelOperations)
        .set('Authorization', `Bearer ${session}`)
        .send(
          JSON.stringify({
            'atomic:operations': [
              {
                op: 'remove',
                href: `${REALM_URL}person-1.json`,
              },
            ],
          }),
        );
      assert.strictEqual(operations.status, 403, 'a write batch is refused');
      let deletion = await request
        .delete('/test/person-1')
        .set('Accept', SupportedMimeType.CardJson)
        .set('Authorization', `Bearer ${session}`);
      assert.strictEqual(deletion.status, 403, 'a delete is refused');
      assert.strictEqual(
        (await readCard(session)).status,
        200,
        'the card is still there',
      );
      let written = await request
        .get('/test/written.gts')
        .set('Accept', 'application/vnd.card+source')
        .set('Authorization', `Bearer ${session}`);
      assert.strictEqual(written.status, 404, 'no module was written');
    });

    test('it is good at no realm-server route that acts as its user', async function (assert) {
      let session = renderSession();
      let realmAuth = await request
        .post('/_realm-auth')
        .set('Accept', SupportedMimeType.JSON)
        .set('Authorization', `Bearer ${session}`);
      assert.strictEqual(
        realmAuth.status,
        401,
        'it is not exchanged for sessions at _realm-auth',
      );
      for (let path of ['/_user', '/_user-keys']) {
        let response = await request
          .get(path)
          .set('Accept', SupportedMimeType.JSON)
          .set('Authorization', `Bearer ${session}`);
        assert.strictEqual(response.status, 401, `${path} refuses it`);
      }
      let forward = await request
        .post('/_request-forward')
        .set('Content-Type', 'application/json')
        .set('Authorization', `Bearer ${session}`)
        .send({ url: 'https://example.com/', method: 'GET' });
      assert.strictEqual(forward.status, 401, '_request-forward refuses it');
    });

    test('it reads only while the user it names may', async function (assert) {
      let stranger = renderSession('@stranger:localhost');
      assert.strictEqual(
        (await readCard(stranger)).status,
        403,
        'a realm refuses one for a user who may not read it',
      );
      assert.strictEqual(
        (await federatedInfo(stranger)).status,
        403,
        'the federated endpoints refuse it too',
      );
    });

    test("the realm's own Matrix account's session reads, as a realm with no human owner renders", async function (assert) {
      let session = renderSession(testRealmServerMatrixUserId);
      assert.strictEqual((await readCard(session)).status, 200);
      assert.strictEqual((await writeSource(session)).status, 403);
    });

    test("the realm's Matrix account reads only the realm its session was minted for", async function (assert) {
      // Every realm on a server shares one Matrix account, so a session
      // minted for it in another realm is judged by that account's
      // permissions here, which this realm grants none.
      let elsewhere = JSON.parse(
        createPrerenderAuth(
          testRealmServerMatrixUserId,
          { [`${SERVER_ORIGIN}/other/`]: ['read'] },
          { realmAuthority: true, renders: `${SERVER_ORIGIN}/other/` },
        ),
      )[`${SERVER_ORIGIN}/other/`];
      assert.strictEqual((await readCard(elsewhere)).status, 403);
    });

    test('capture URLs signed with it are not bound to its user', async function (assert) {
      // A capture renders as its reader on that reader's own sessions, so a
      // render's capture is drawn as no one.
      let url = `${REALM_URL}_capture/person-1`;
      let response = await request
        .post('/test/_sign-capture-urls')
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/json')
        .set('Content-Type', 'application/json')
        .set('Authorization', `Bearer ${renderSession()}`)
        .send(JSON.stringify({ urls: [url] }));
      assert.strictEqual(response.status, 200);
      assert.deepEqual(
        response.body.signed[0],
        { url, signedUrl: url, expiresAt: null },
        'the URL comes back unsigned, as for a caller who is no one',
      );
    });

    test('a token claiming to be a render session under the bare realm seed is refused', async function (assert) {
      let forged = jsonwebtoken.sign(
        {
          user: OWNER,
          realm: REALM_URL,
          permissions: ['read'],
          sessionRoom: '',
          realmServerURL: `${SERVER_ORIGIN}/`,
          realmAuthority: true,
          renderSession: { scope: 'writers-read-set', realm: REALM_URL },
        },
        realmSecretSeed,
        { expiresIn: '1h' },
      );
      assert.strictEqual((await readCard(forged)).status, 401, 'a realm');
      assert.strictEqual(
        (await federatedInfo(forged)).status,
        401,
        'the federated endpoints',
      );
    });

    test('an ordinary session carrying realm authority is refused everywhere', async function (assert) {
      // Only a render session or a diagnostic session may carry the claim, so
      // an ordinary session signed under the bare seed never acts as the realm.
      let ordinary = jsonwebtoken.sign(
        {
          user: OWNER,
          realm: REALM_URL,
          permissions: ['read', 'write', 'realm-owner'],
          sessionRoom: '',
          realmServerURL: `${SERVER_ORIGIN}/`,
          realmAuthority: true,
        },
        realmSecretSeed,
        { expiresIn: '1h' },
      );
      assert.strictEqual((await readCard(ordinary)).status, 401, 'a read');
      assert.strictEqual((await writeSource(ordinary)).status, 401, 'a write');
      assert.strictEqual(
        (await federatedInfo(ordinary)).status,
        401,
        'the federated endpoints',
      );
      let user = await request
        .get('/_user')
        .set('Accept', SupportedMimeType.JSON)
        .set('Authorization', `Bearer ${ordinary}`);
      assert.strictEqual(user.status, 401, 'a realm-server route');
      assert.strictEqual(
        (await readCard(renderSession())).status,
        200,
        'while a render session for the same user reads',
      );
    });

    test('an expired render session is refused', async function (assert) {
      let now = Math.floor(Date.now() / 1000);
      let expired = jsonwebtoken.sign(
        {
          user: OWNER,
          realm: REALM_URL,
          permissions: ['read'],
          sessionRoom: '',
          realmServerURL: `${SERVER_ORIGIN}/`,
          realmAuthority: true,
          renderSession: { scope: 'writers-read-set', realm: REALM_URL },
          iat: now - 120,
          exp: now - 60,
        },
        renderSessionSecret(realmSecretSeed),
      );
      assert.strictEqual((await readCard(expired)).status, 401);
    });

    test("revoking the user's sessions refuses a render session minted before it", async function (assert) {
      let now = Math.floor(Date.now() / 1000);
      let session = jsonwebtoken.sign(
        {
          user: OWNER,
          realm: REALM_URL,
          permissions: ['read'],
          sessionRoom: '',
          realmServerURL: `${SERVER_ORIGIN}/`,
          realmAuthority: true,
          renderSession: { scope: 'writers-read-set', realm: REALM_URL },
          iat: now - 60,
          exp: now + 600,
        },
        renderSessionSecret(realmSecretSeed),
      );
      assert.strictEqual((await readCard(session)).status, 200);
      await revokeUserSessions(dbAdapter, OWNER);
      assert.strictEqual((await readCard(session)).status, 401, 'a realm');
      assert.strictEqual(
        (await federatedInfo(session)).status,
        401,
        'the federated endpoints',
      );
    });

    // A render of another realm reads this one only where every writer of
    // the realm it renders could read this one too. A test that changes
    // permissions renders a fresh realm afterwards, since a realm's read scope
    // is cached for a few seconds.
    module('what a render of another realm reads here', function () {
      const OTHER = '@other:localhost';

      async function renderedRealm(
        name: string,
        permissions: RealmPermissions,
      ): Promise<string> {
        let realm = `${SERVER_ORIGIN}/${name}/`;
        await insertPermissions(dbAdapter, new URL(realm), permissions);
        return realm;
      }

      function sessionRendering(realm: string): string {
        return JSON.parse(
          createPrerenderAuth(
            OWNER,
            { [REALM_URL]: ['read', 'write', 'realm-owner'] },
            { realmAuthority: true, renders: realm },
          ),
        )[REALM_URL];
      }

      test('a realm the owner alone writes reads every realm the owner reads', async function (assert) {
        let session = sessionRendering(
          await renderedRealm('owner-only', {
            [OWNER]: ['read', 'write', 'realm-owner'],
            '@realm_server:localhost': ['read', 'write', 'realm-owner'],
          }),
        );
        assert.strictEqual((await readCard(session)).status, 200, 'a card');
        assert.strictEqual(
          (await federatedInfo(session)).status,
          200,
          'a federated read',
        );
      });

      test('a realm another person writes reads only what they could read', async function (assert) {
        let session = sessionRendering(
          await renderedRealm('shared', {
            [OWNER]: ['read', 'write', 'realm-owner'],
            [OTHER]: ['read', 'write'],
          }),
        );
        assert.strictEqual((await readCard(session)).status, 403, 'a card');
        assert.strictEqual(
          (await searchRealm(session)).status,
          403,
          'a search',
        );
        assert.notStrictEqual(
          (await federatedInfo(session)).status,
          200,
          'a federated read',
        );

        await insertPermissions(dbAdapter, new URL(REALM_URL), {
          [OTHER]: ['read'],
        });
        let sharedReadable = sessionRendering(
          await renderedRealm('shared-readable', {
            [OWNER]: ['read', 'write', 'realm-owner'],
            [OTHER]: ['read', 'write'],
          }),
        );
        assert.strictEqual(
          (await readCard(sharedReadable)).status,
          200,
          'until that person may read this realm too',
        );
      });

      test('a writer whose name looks like a service account still counts as a writer', async function (assert) {
        let session = sessionRendering(
          await renderedRealm('bot-named-writer', {
            [OWNER]: ['read', 'write', 'realm-owner'],
            '@mallory_writer:localhost': ['read', 'write'],
          }),
        );
        assert.strictEqual((await readCard(session)).status, 403);
      });

      test('a realm with no writer that can be named reads only what anyone may read', async function (assert) {
        assert.strictEqual(
          (await readCard(sessionRendering('https://remote.example/mods/')))
            .status,
          403,
          'a realm with no permission rows here',
        );
        assert.strictEqual(
          (
            await readCard(
              sessionRendering(
                await renderedRealm('service-only', {
                  '@realm/published_1:localhost': [
                    'read',
                    'write',
                    'realm-owner',
                  ],
                }),
              ),
            )
          ).status,
          403,
          'a realm only a service account writes',
        );
      });

      test("a published realm's writers include those of the realm it was published from", async function (assert) {
        let source = await renderedRealm('published-source', {
          [OWNER]: ['read', 'write', 'realm-owner'],
          [OTHER]: ['read', 'write'],
        });
        let published = `${SERVER_ORIGIN}/published-copy/`;
        await insertPermissions(dbAdapter, new URL(published), {
          '@realm/published_2:localhost': ['read', 'realm-owner'],
          [OWNER]: ['read', 'realm-owner'],
          '*': ['read'],
        });
        await dbAdapter.execute(
          `INSERT INTO realm_registry (url, kind, disk_id, owner_username, source_url)
           VALUES ($1, 'published', 'published-copy', $2, $3)`,
          { bind: [published, OWNER, source] },
        );
        assert.deepEqual(
          Object.keys(
            await narrowToRenderReadScope(
              dbAdapter,
              published,
              {
                [REALM_URL]: ['read', 'write', 'realm-owner'],
                [source]: ['read', 'write', 'realm-owner'],
                [published]: ['read'],
              },
              'localhost',
            ),
          ).sort(),
          [published, source].sort(),
        );
      });

      test('a realm every signed-in user may write reads only what every signed-in user may read', async function (assert) {
        let session = sessionRendering(
          await renderedRealm('users-write', {
            [OWNER]: ['read', 'write', 'realm-owner'],
            users: ['read', 'write'],
          }),
        );
        assert.strictEqual((await readCard(session)).status, 403);
      });

      test('a realm that names a policy reads only what anyone may read', async function (assert) {
        let realm = await renderedRealm('names-policy', {
          [OWNER]: ['read', 'write', 'realm-owner'],
        });
        await dbAdapter.execute(
          `INSERT INTO boxel_index (url, file_alias, type, generation, realm_url, pristine_doc)
           VALUES ($1, $2, 'instance', 1, $3, $4)`,
          {
            bind: [
              `${realm}realm.json`,
              `${realm}realm`,
              realm,
              JSON.stringify({
                attributes: { policy: `${realm}policy` },
              }),
            ],
          },
        );
        assert.strictEqual(
          (await readCard(sessionRendering(realm))).status,
          403,
        );
      });

      test('the sessions a render is handed cover only what it may read', async function (assert) {
        let realm = await renderedRealm('handed', {
          [OWNER]: ['read', 'write', 'realm-owner'],
          [OTHER]: ['read', 'write'],
        });
        assert.deepEqual(
          Object.keys(
            await narrowToRenderReadScope(
              dbAdapter,
              realm,
              {
                [REALM_URL]: ['read', 'write', 'realm-owner'],
                [realm]: ['read', 'write', 'realm-owner'],
              },
              'localhost',
            ),
          ),
          [realm],
        );
      });
    });

    module('on a realm anyone may read and write', function (hooks) {
      hooks.beforeEach(async function () {
        await dbAdapter.execute(
          `INSERT INTO realm_user_permissions (realm_url, username, read, write, realm_owner) VALUES ($1, '*', true, true, false)`,
          { bind: [REALM_URL] },
        );
      });

      test('a write presented with a render session is refused rather than taken as anonymous', async function (assert) {
        let session = renderSession();
        assert.strictEqual((await readCard(session)).status, 200);
        assert.strictEqual(
          (await writeSource(session)).status,
          403,
          'a source write is refused',
        );
        let now = Math.floor(Date.now() / 1000);
        let expired = jsonwebtoken.sign(
          {
            user: OWNER,
            realm: REALM_URL,
            permissions: ['read'],
            sessionRoom: '',
            realmServerURL: `${SERVER_ORIGIN}/`,
            realmAuthority: true,
            renderSession: { scope: 'writers-read-set', realm: REALM_URL },
            iat: now - 120,
            exp: now - 60,
          },
          renderSessionSecret(realmSecretSeed),
        );
        assert.strictEqual(
          (await writeSource(expired)).status,
          403,
          'one that has expired too',
        );
      });
    });
  });
});
