import QUnit from 'qunit';
const { module, test } = QUnit;
import type { Test, SuperTest } from 'supertest';
import { basename } from 'path';
import { randomBytes } from 'crypto';
import jsonwebtoken from 'jsonwebtoken';
import type { Realm } from '@cardstack/runtime-common';
import {
  getOrCreateUser,
  insertPermissions,
  upsertSessionRoom,
} from '@cardstack/runtime-common';
import { AuthenticationErrorMessages } from '@cardstack/runtime-common/router';
import { createJWT as createRealmServerJWT } from '../../utils/jwt.ts';
import { MatrixClient } from '@cardstack/runtime-common/matrix-client';
import type { PgAdapter } from '@cardstack/postgres';
import {
  setupPermissionedRealmCached,
  matrixRegistrationSecret,
  matrixURL,
  realmServerTestMatrix,
  realmSecretSeed,
  realmConfigCardJSON,
  testRealmHref,
} from '../helpers/index.ts';
import { registerUser } from '../../synapse.ts';

async function registerPerson(suffix = '') {
  let username = `session-account-${randomBytes(6).toString('hex')}${suffix}`;
  let password = `pw-${randomBytes(12).toString('hex')}`;
  let { userId } = await registerUser({
    matrixURL,
    displayname: username,
    username,
    password,
    registrationSecret: matrixRegistrationSecret,
  });
  return { username, password, userId };
}

async function openIdToken(client: MatrixClient) {
  await client.login();
  return await client.getOpenIdToken();
}

function postSession(request: SuperTest<Test>, token: unknown) {
  return request
    .post('/_session')
    .set('Accept', 'application/json')
    .set('Content-Type', 'application/json')
    .send(JSON.stringify(token));
}

// A realm's `_session` mints a session carrying the room the realm messages
// its holder in, which exists once the holder has a Boxel account. The realm's
// own Matrix account, which the realm server reads realms as, is given none.
// A realm that names a policy says so on each session it mints, since its
// policy judges the holder wherever their permissions fall short.
module(`realm-endpoints/${basename(import.meta.filename)}`, function () {
  module('realm session for a Matrix account', function (hooks) {
    let testRealm: Realm;
    let request: SuperTest<Test>;
    let dbAdapter: PgAdapter;

    setupPermissionedRealmCached(hooks, {
      fixture: 'blank',
      permissions: { '*': ['read'] },
      onRealmSetup(args: {
        testRealm: Realm;
        request: SuperTest<Test>;
        dbAdapter: PgAdapter;
      }) {
        testRealm = args.testRealm;
        request = args.request;
        dbAdapter = args.dbAdapter;
      },
    });

    test('a person with no Boxel account is refused a session, naming them', async function (assert) {
      let { username, password, userId } = await registerPerson();
      let response = await postSession(
        request,
        await openIdToken(
          new MatrixClient({
            serverName: 'localhost',
            matrixURL: new URL(matrixURL),
            username,
            password,
          }),
        ),
      );

      assert.strictEqual(response.status, 403, 'the session is refused');
      assert.notOk(response.get('Authorization'), 'no session token is issued');
      assert.ok(
        JSON.stringify(response.body).includes(userId),
        `the refusal names the account (${JSON.stringify(response.body)})`,
      );
    });

    test('a person whose name reads like a service account is refused a session too', async function (assert) {
      // Matrix registration reserves none of the localparts the platform's own
      // accounts use, so the name says nothing about who is asking.
      let { username, password } = await registerPerson('_realm');
      let response = await postSession(
        request,
        await openIdToken(
          new MatrixClient({
            serverName: 'localhost',
            matrixURL: new URL(matrixURL),
            username,
            password,
          }),
        ),
      );

      assert.strictEqual(response.status, 403, 'the session is refused');
    });

    test('a person with a Boxel account gets a session carrying their session room', async function (assert) {
      let { username, password, userId } = await registerPerson();
      await getOrCreateUser(dbAdapter, userId);
      let response = await postSession(
        request,
        await openIdToken(
          new MatrixClient({
            serverName: 'localhost',
            matrixURL: new URL(matrixURL),
            username,
            password,
          }),
        ),
      );

      assert.strictEqual(response.status, 201, 'the session is created');
      let claims = jsonwebtoken.decode(response.get('Authorization')!) as {
        user: string;
        sessionRoom?: string;
        realm: string;
        policy?: true;
      };
      assert.strictEqual(claims.user, userId, 'the session is the person’s');
      assert.strictEqual(claims.realm, testRealm.url, 'for this realm');
      assert.ok(claims.sessionRoom, 'the session carries a session room');
      assert.strictEqual(
        claims.policy,
        undefined,
        'and does not say a policy judges them, since the realm names none',
      );
    });

    test('the realm’s own Matrix account gets a session without a session room', async function (assert) {
      let response = await postSession(
        request,
        await openIdToken(
          new MatrixClient({
            serverName: 'localhost',
            matrixURL: realmServerTestMatrix.url,
            username: realmServerTestMatrix.username,
            seed: realmSecretSeed,
          }),
        ),
      );

      assert.strictEqual(response.status, 201, 'the session is created');
      let claims = jsonwebtoken.decode(response.get('Authorization')!) as {
        sessionRoom?: string;
      };
      assert.notOk(claims.sessionRoom, 'no session room is made for it');
    });
  });

  module('realm session from a realm that names a policy', function (hooks) {
    let request: SuperTest<Test>;
    let dbAdapter: PgAdapter;

    setupPermissionedRealmCached(hooks, {
      // Only the pointer decides the claim; the card it names needn't exist.
      fileSystem: {
        'realm.json': realmConfigCardJSON({
          name: 'Named policy',
          policy: `${testRealmHref}policies/policy`,
        }),
      },
      permissions: {},
      onRealmSetup(args: { request: SuperTest<Test>; dbAdapter: PgAdapter }) {
        request = args.request;
        dbAdapter = args.dbAdapter;
      },
    });

    test('a person its permissions give nothing gets a session saying its policy judges them', async function (assert) {
      let { username, password, userId } = await registerPerson();
      await getOrCreateUser(dbAdapter, userId);
      let response = await postSession(
        request,
        await openIdToken(
          new MatrixClient({
            serverName: 'localhost',
            matrixURL: new URL(matrixURL),
            username,
            password,
          }),
        ),
      );

      assert.strictEqual(response.status, 201, 'the session is created');
      let claims = jsonwebtoken.decode(response.get('Authorization')!) as {
        permissions: string[];
        policy?: true;
      };
      assert.deepEqual(claims.permissions, [], 'with no permissions');
      assert.true(claims.policy, 'saying the realm’s policy judges them');
    });

    test('the realm server’s sign-in says so too, for a realm whose permissions give its holder neither read nor write', async function (assert) {
      let userId = `@realm-auth-${randomBytes(6).toString('hex')}:localhost`;
      await getOrCreateUser(dbAdapter, userId);
      await upsertSessionRoom(dbAdapter, userId, '!realm-auth-room:localhost');
      await insertPermissions(dbAdapter, new URL(testRealmHref), {
        [userId]: ['realm-owner'],
      });

      let response = await request
        .post('/_realm-auth')
        .set('Accept', 'application/json')
        .set('Content-Type', 'application/json')
        .set(
          'Authorization',
          `Bearer ${createRealmServerJWT(
            { user: userId, sessionRoom: '!realm-auth-room:localhost' },
            realmSecretSeed,
          )}`,
        )
        .send('{}');

      assert.strictEqual(response.status, 200, 'the sessions are minted');
      let claims = jsonwebtoken.decode(response.body[testRealmHref]) as {
        permissions: string[];
        policy?: true;
      };
      assert.deepEqual(claims.permissions, ['realm-owner'], 'from its row');
      assert.true(claims.policy, 'saying the realm’s policy judges them');
    });
  });

  // A session keeps its claims for its whole life, so one that says a policy
  // judges its holder must stop working once the realm names none, or the
  // host would keep offering the user what only the dropped policy granted.
  module('realm session from a realm that names no policy', function (hooks) {
    let testRealm: Realm;
    let request: SuperTest<Test>;

    setupPermissionedRealmCached(hooks, {
      fixture: 'blank',
      permissions: {},
      onRealmSetup(args: { testRealm: Realm; request: SuperTest<Test> }) {
        testRealm = args.testRealm;
        request = args.request;
      },
    });

    function sessionFor(user: string, claims: { policy?: true }) {
      return testRealm.createJWT(
        {
          user,
          realm: testRealm.url,
          permissions: [],
          sessionRoom: `test-session-room-for-${user}`,
          realmServerURL: testRealm.realmServerURL,
          ...claims,
        },
        '1h',
      );
    }

    test('refuses a session saying a policy judges its holder, as a stale session', async function (assert) {
      let response = await request
        .get('/_permissions')
        .set('Accept', 'application/vnd.api+json')
        .set(
          'Authorization',
          `Bearer ${sessionFor('@stale-policy:localhost', { policy: true })}`,
        );

      assert.strictEqual(response.status, 401, 'the session is refused');
      assert.true(
        response.text.includes(AuthenticationErrorMessages.PermissionMismatch),
        'as a session that no longer matches the realm',
      );
    });

    test('judges the same session without the claim by its permissions alone', async function (assert) {
      let response = await request
        .get('/_permissions')
        .set('Accept', 'application/vnd.api+json')
        .set(
          'Authorization',
          `Bearer ${sessionFor('@stale-policy:localhost', {})}`,
        );

      assert.false(
        response.text.includes(AuthenticationErrorMessages.PermissionMismatch),
        `the session matches the realm (status ${response.status})`,
      );
    });
  });
});
