import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename, join } from 'path';
import supertest from 'supertest';
import type { SuperTest, Test } from 'supertest';
import { dirSync } from 'tmp';
import jsonwebtoken from 'jsonwebtoken';
import {
  commandSessionSecret,
  SupportedMimeType,
  type QueuePublisher,
  type QueueRunner,
  type Realm,
} from '@cardstack/runtime-common';
import type { PgAdapter } from '@cardstack/postgres';
import type { RealmHttpServer as Server } from '../server.ts';
import {
  closeServer,
  createVirtualNetwork,
  matrixURL,
  realmSecretSeed,
  runTestRealmServerWithRealms,
  setupDB,
  setupTestDatabaseTemplate,
} from './helpers/index.ts';
import { buildCreatePrerenderAuth } from '../prerender/auth.ts';

// The command session: what the tab of a command a user runs holds for each
// realm the command was given. The tab runs whatever code the command loads,
// so a session it holds reaches the realms the command was given and no
// others the user may reach.

const SERVER_ORIGIN = 'http://127.0.0.1:4444';
const GIVEN = `${SERVER_ORIGIN}/command-session-given/`;
const OTHER = `${SERVER_ORIGIN}/command-session-other/`;
const PUBLIC = `${SERVER_ORIGIN}/command-session-public/`;
const USER = '@runner:localhost';
const OWNER_PERMISSIONS = ['read', 'write', 'realm-owner'] as const;

const createPrerenderAuth = buildCreatePrerenderAuth(
  realmSecretSeed,
  SERVER_ORIGIN,
);

// The session a command given `GIVEN` holds for it, or with `ordinary` the
// ordinary session a capture holds, which the refusals below are checked
// against.
function sessionFor(
  realm: string,
  { ordinary = false }: { ordinary?: boolean } = {},
): string {
  return JSON.parse(
    createPrerenderAuth(
      USER,
      { [realm]: [...OWNER_PERMISSIONS] },
      ordinary ? undefined : { commandSession: true },
    ),
  )[realm];
}

const CARD = JSON.stringify({
  data: {
    type: 'card',
    attributes: { cardInfo: { name: 'A card' } },
    meta: {
      adoptsFrom: { module: '@cardstack/base/card-api', name: 'CardDef' },
    },
  },
});

module(basename(import.meta.filename), function (hooks) {
  let server: Server;
  let realms: Realm[] = [];
  let request: SuperTest<Test>;

  async function start({
    dbAdapter,
    publisher,
    runner,
  }: {
    dbAdapter: PgAdapter;
    publisher: QueuePublisher;
    runner: QueueRunner;
  }) {
    let result = await runTestRealmServerWithRealms({
      virtualNetwork: createVirtualNetwork(),
      realmsRootPath: join(dirSync().name, 'realm_server_1'),
      realms: [
        {
          realmURL: new URL(GIVEN),
          fileSystem: { 'card.json': CARD },
          permissions: { [USER]: [...OWNER_PERMISSIONS] },
        },
        {
          realmURL: new URL(OTHER),
          fileSystem: { 'card.json': CARD },
          permissions: { [USER]: [...OWNER_PERMISSIONS] },
        },
        {
          realmURL: new URL(PUBLIC),
          fileSystem: { 'card.json': CARD },
          permissions: {
            '*': ['read'],
            '@someone-else:localhost': [...OWNER_PERMISSIONS],
          },
        },
      ],
      dbAdapter,
      publisher,
      runner,
      matrixURL,
    });
    server = result.testRealmHttpServer;
    realms = result.realms;
    request = supertest(server);
  }

  async function stop() {
    for (let realm of realms) {
      realm.__testOnlyClearCaches();
      realm.unsubscribe();
    }
    await closeServer(server);
  }

  let templateDatabase = setupTestDatabaseTemplate(hooks, {
    key: import.meta.filename,
    build: async (args) => {
      await start(args);
      return stop;
    },
  });

  setupDB(hooks, {
    templateDatabase,
    beforeEach: async (dbAdapter, publisher, runner) => {
      await start({ dbAdapter, publisher, runner });
    },
    afterEach: stop,
  });

  function readCard(realm: string, session: string) {
    return request
      .get(`${new URL(realm).pathname}card`)
      .set('Accept', SupportedMimeType.CardJson)
      .set('Authorization', `Bearer ${session}`);
  }

  function writeSource(realm: string, session: string) {
    return request
      .post(`${new URL(realm).pathname}written.gts`)
      .set('Accept', 'application/vnd.card+source')
      .set('Authorization', `Bearer ${session}`)
      .send('export const written = true;');
  }

  function federatedInfo(session: string, realmURLs: string[]) {
    return request
      .post('/_federated-info')
      .set('Accept', SupportedMimeType.JSONAPI)
      .set('Content-Type', 'application/json')
      .set('X-HTTP-Method-Override', 'QUERY')
      .set('Authorization', `Bearer ${session}`)
      .send({ realms: realmURLs });
  }

  test('it is signed under its own key and names every realm its command was given', function (assert) {
    let sessions = JSON.parse(
      createPrerenderAuth(
        USER,
        {
          [GIVEN]: [...OWNER_PERMISSIONS],
          [OTHER]: ['read'],
        },
        { commandSession: true },
      ),
    ) as Record<string, string>;
    for (let realm of [GIVEN, OTHER]) {
      assert.throws(
        () => jsonwebtoken.verify(sessions[realm]!, realmSecretSeed),
        `the bare realm seed does not verify the session for ${realm}`,
      );
      let claims = jsonwebtoken.verify(
        sessions[realm]!,
        commandSessionSecret(realmSecretSeed),
      ) as jsonwebtoken.JwtPayload;
      assert.strictEqual(claims.realm, realm, 'it names its own realm');
      assert.deepEqual(
        claims.commandSession,
        { realms: [GIVEN, OTHER] },
        'it names every realm the command was given',
      );
    }
  });

  test('it reads and writes the realm it names, as its user', async function (assert) {
    let session = sessionFor(GIVEN);
    assert.strictEqual(
      (await readCard(GIVEN, session)).status,
      200,
      'it reads a card',
    );
    let write = await writeSource(GIVEN, session);
    let wrote = write.status >= 200 && write.status < 300;
    assert.true(wrote, `it writes a module (status ${write.status})`);
  });

  test('it is refused at another realm its user may reach with the same permissions', async function (assert) {
    assert.strictEqual(
      (await readCard(OTHER, sessionFor(GIVEN, { ordinary: true }))).status,
      200,
      'an ordinary session for the given realm reads the other realm',
    );
    let session = sessionFor(GIVEN);
    assert.strictEqual(
      (await readCard(OTHER, session)).status,
      401,
      'a command session for the given realm does not read it',
    );
    assert.strictEqual(
      (await writeSource(OTHER, session)).status,
      401,
      'nor write it',
    );
  });

  test('it is good at no realm-server route that acts as its user', async function (assert) {
    let ordinary = await request
      .post('/_realm-auth')
      .set('Accept', SupportedMimeType.JSON)
      .set('Authorization', `Bearer ${sessionFor(GIVEN, { ordinary: true })}`);
    assert.strictEqual(
      ordinary.status,
      200,
      'an ordinary session is exchanged at _realm-auth',
    );
    let session = sessionFor(GIVEN);
    let realmAuth = await request
      .post('/_realm-auth')
      .set('Accept', SupportedMimeType.JSON)
      .set('Authorization', `Bearer ${session}`);
    assert.strictEqual(
      realmAuth.status,
      401,
      'a command session is not exchanged for sessions at _realm-auth',
    );
    let user = await request
      .get('/_user')
      .set('Accept', SupportedMimeType.JSON)
      .set('Authorization', `Bearer ${session}`);
    assert.strictEqual(user.status, 401, '_user refuses it');
  });

  test('on the federated endpoints it reads its own realms as its user, and others only as anyone may', async function (assert) {
    let session = sessionFor(GIVEN);
    assert.strictEqual(
      (await federatedInfo(session, [GIVEN])).status,
      200,
      'it reads the realm it was given',
    );
    assert.strictEqual(
      (await federatedInfo(session, [GIVEN, PUBLIC])).status,
      200,
      'and a realm anyone may read',
    );
    assert.strictEqual(
      (
        await federatedInfo(sessionFor(GIVEN, { ordinary: true }), [
          GIVEN,
          OTHER,
        ])
      ).status,
      200,
      'an ordinary session reads another realm of its user',
    );
    assert.strictEqual(
      (await federatedInfo(session, [GIVEN, OTHER])).status,
      403,
      'a command session does not',
    );
  });

  test('a token claiming to be a command session under the bare realm seed is refused', async function (assert) {
    let forged = jsonwebtoken.sign(
      {
        user: USER,
        realm: GIVEN,
        permissions: [...OWNER_PERMISSIONS],
        sessionRoom: '',
        realmServerURL: `${SERVER_ORIGIN}/`,
        commandSession: { realms: [GIVEN] },
      },
      realmSecretSeed,
      { expiresIn: '1h' },
    );
    assert.strictEqual(
      (await readCard(GIVEN, forged)).status,
      401,
      'a realm refuses it',
    );
    assert.strictEqual(
      (await federatedInfo(forged, [GIVEN])).status,
      401,
      'the federated endpoints refuse it',
    );
  });

  test('a command session whose realms leave out its own realm is refused', async function (assert) {
    let malformed = jsonwebtoken.sign(
      {
        user: USER,
        realm: GIVEN,
        permissions: [...OWNER_PERMISSIONS],
        sessionRoom: '',
        realmServerURL: `${SERVER_ORIGIN}/`,
        commandSession: { realms: [OTHER] },
      },
      commandSessionSecret(realmSecretSeed),
      { expiresIn: '1h' },
    );
    assert.strictEqual(
      (await readCard(GIVEN, malformed)).status,
      401,
      'its own realm refuses it',
    );
    assert.strictEqual(
      (await federatedInfo(malformed, [OTHER])).status,
      401,
      'the federated endpoints refuse it',
    );
  });
});
