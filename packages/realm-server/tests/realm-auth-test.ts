import QUnit from 'qunit';
const { module, test } = QUnit;
import type { SuperTest, Test as SupertestTest } from 'supertest';
import sinon from 'sinon';
import jsonwebtoken from 'jsonwebtoken';
import { basename } from 'path';

import type { PgAdapter } from '@cardstack/postgres';
import {
  archiveRealm,
  insertPermissions,
  unarchiveRealm,
} from '@cardstack/runtime-common';
import { MatrixClient } from '@cardstack/runtime-common/matrix-client';
import { fetchSessionRoom } from '@cardstack/runtime-common/db-queries/session-room-queries';

import {
  setupPermissionedRealmCached,
  realmSecretSeed,
  testRealmHref,
} from './helpers/index.ts';
import { createJWT as createRealmServerJWT } from '../utils/jwt.ts';
import { insertSourceRealmInRegistry } from '../lib/realm-registry-writes.ts';
import type { RealmServer } from '../server.ts';

module(basename(import.meta.filename), function () {
  module('realm auth handler', function (hooks) {
    let dbAdapter: PgAdapter;
    let request: SuperTest<SupertestTest>;
    let testRealmServer: RealmServer;
    const matrixUserId = '@firsttimer:localhost';

    setupPermissionedRealmCached(hooks, {
      fixture: 'blank',
      permissions: {
        '*': ['read'],
        [matrixUserId]: ['read', 'write'],
        '@node-test_realm:localhost': ['read', 'realm-owner'],
      },
      onRealmSetup: ({
        dbAdapter: adapter,
        request: req,
        testRealmServer: server,
      }) => {
        dbAdapter = adapter;
        request = req;
        testRealmServer = server.testRealmServer;
      },
    });

    hooks.afterEach(function () {
      sinon.restore();
    });

    test('POST /_realm-auth creates session rooms when missing', async function (assert) {
      let expectedRoomId = '!new-session-room:localhost';
      let createDMStub = sinon
        .stub(MatrixClient.prototype, 'createDM')
        .resolves(expectedRoomId);
      sinon.stub(MatrixClient.prototype, 'sendEvent').resolves();
      sinon.stub(MatrixClient.prototype, 'getJoinedRooms').resolves({
        joined_rooms: [],
      });
      sinon.stub(MatrixClient.prototype, 'joinRoom').resolves();

      let existingRoom = await fetchSessionRoom(dbAdapter, matrixUserId);
      assert.strictEqual(
        existingRoom,
        null,
        'no session room exists before requesting realm auth',
      );

      let response = await request
        .post('/_realm-auth')
        .set('Accept', 'application/json')
        .set('Content-Type', 'application/json')
        .set(
          'Authorization',
          `Bearer ${createRealmServerJWT(
            { user: matrixUserId, sessionRoom: 'server-session-room' },
            realmSecretSeed,
          )}`,
        )
        .send('{}');

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      assert.ok(
        response.body[testRealmHref],
        'response includes a JWT for the requested realm',
      );
      assert.true(createDMStub.called, 'realm attempted to create a DM room');
      assert.true(
        createDMStub.calledWith(matrixUserId),
        'realm created the DM room for the requesting user',
      );

      let sessionRoom = await fetchSessionRoom(dbAdapter, matrixUserId);
      assert.strictEqual(
        sessionRoom,
        expectedRoomId,
        'session room is persisted after the realm auth request',
      );
    });

    // CS-11264 regression: after a realm-server restart, a non-pinned
    // realm has a row in realm_registry but no active Realm instance
    // on this process until something triggers a lazy mount via the
    // request path. Pre-fix, _realm-auth iterated realms[] directly
    // and silently skipped any realm not yet mounted on this instance
    // — so an owner's first post-restart boxel-cli call
    // (push/publish/sync) failed with "No realm token available".
    // Post-fix, the handler validates against reconciler.knownByUrl
    // (with a registry probe fallback) and issues a JWT without
    // mounting; the mount happens later via the normal request path
    // when the holder of the JWT actually hits a realm endpoint.
    //
    // Mounting per row inside _realm-auth was rejected because with
    // public realms included it enumerates every '*'-readable realm, so a
    // single boxel realm list / host login would cold-mount the entire
    // accessible set after a restart.
    test('POST /_realm-auth issues a token for a realm absent from realms[] and reconciler.mounted (post-restart)', async function (assert) {
      sinon
        .stub(MatrixClient.prototype, 'createDM')
        .resolves('!post-restart-session-room:localhost');
      sinon.stub(MatrixClient.prototype, 'sendEvent').resolves();
      sinon.stub(MatrixClient.prototype, 'getJoinedRooms').resolves({
        joined_rooms: [],
      });
      sinon.stub(MatrixClient.prototype, 'joinRoom').resolves();

      // Bring the test fixture's realm into the realm_registry so the
      // post-restart state we're simulating is faithful: in production
      // every realm has a registry row, but runTestRealmServer
      // legacy-registers its testRealm into reconciler.mounted without
      // inserting (registerExistingMounts deliberately bypasses
      // knownByUrl to preserve legacy mounts across reconcile passes).
      // Insert + reconcile so reconciler.knownByUrl reflects the row,
      // matching what a real boot would have done.
      await insertSourceRealmInRegistry(dbAdapter, {
        url: testRealmHref,
        diskId: 'node-test_realm/test',
        ownerUsername: 'node-test_realm',
      });
      await testRealmServer.testingOnlyReconcile();

      // Simulate the post-restart state: registry row + knownByUrl
      // entry are present (reconciler boot has reflected the registry),
      // but neither realms[] nor reconciler.mounted holds an active
      // Realm. The handler must NOT attempt to cold-mount; it must
      // issue a JWT from the registry presence alone.
      testRealmServer.testingOnlyEvictRealmFromRealmsList(testRealmHref);
      assert.false(
        testRealmServer.testingOnlyRealms.some((r) => r.url === testRealmHref),
        'precondition: realm is absent from realms[]',
      );
      assert.false(
        testRealmServer.testingOnlyReconciler.mounted.has(testRealmHref),
        'precondition: realm is absent from reconciler.mounted',
      );
      assert.true(
        testRealmServer.testingOnlyReconciler.knownByUrl.has(testRealmHref),
        'precondition: registry row is still reflected in reconciler.knownByUrl',
      );

      let response = await request
        .post('/_realm-auth')
        .set('Accept', 'application/json')
        .set('Content-Type', 'application/json')
        .set(
          'Authorization',
          `Bearer ${createRealmServerJWT(
            { user: matrixUserId, sessionRoom: 'server-session-room' },
            realmSecretSeed,
          )}`,
        )
        .send('{}');

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      assert.ok(
        response.body[testRealmHref],
        'response includes a JWT for the realm even though it was absent from realms[] and reconciler.mounted',
      );
      assert.false(
        testRealmServer.testingOnlyReconciler.mounted.has(testRealmHref),
        'the handler did NOT cold-mount the realm — mount remains deferred to the next per-realm request',
      );
    });

    test('POST /_realm-auth omits archived realms; unarchive restores them', async function (assert) {
      sinon
        .stub(MatrixClient.prototype, 'createDM')
        .resolves('!archived-test-session-room:localhost');
      sinon.stub(MatrixClient.prototype, 'sendEvent').resolves();
      sinon.stub(MatrixClient.prototype, 'getJoinedRooms').resolves({
        joined_rooms: [],
      });
      sinon.stub(MatrixClient.prototype, 'joinRoom').resolves();

      let realmAuthRequest = () =>
        request
          .post('/_realm-auth')
          .set('Accept', 'application/json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: matrixUserId, sessionRoom: 'server-session-room' },
              realmSecretSeed,
            )}`,
          )
          .send('{}');

      let before = await realmAuthRequest();
      assert.strictEqual(before.status, 200);
      assert.ok(
        before.body[testRealmHref],
        'active realm appears in the response',
      );

      await archiveRealm(dbAdapter, new URL(testRealmHref));
      let archived = await realmAuthRequest();
      assert.strictEqual(archived.status, 200);
      assert.notOk(
        archived.body[testRealmHref],
        'archived realm is omitted from the response',
      );

      await unarchiveRealm(dbAdapter, new URL(testRealmHref));
      let restored = await realmAuthRequest();
      assert.strictEqual(restored.status, 200);
      assert.ok(
        restored.body[testRealmHref],
        'unarchived realm reappears in the response',
      );
    });

    test('POST /_realm-auth leaves out realms readable only through the public grant with include-public=false', async function (assert) {
      sinon
        .stub(MatrixClient.prototype, 'createDM')
        .resolves('!public-test-session-room:localhost');
      sinon.stub(MatrixClient.prototype, 'sendEvent').resolves();
      sinon.stub(MatrixClient.prototype, 'getJoinedRooms').resolves({
        joined_rooms: [],
      });
      sinon.stub(MatrixClient.prototype, 'joinRoom').resolves();

      const publicOnlyRealmURL = 'http://127.0.0.1:4444/someone-else/public/';
      await insertSourceRealmInRegistry(dbAdapter, {
        url: publicOnlyRealmURL,
        diskId: 'someone-else/public',
        ownerUsername: 'someone-else',
      });
      await insertPermissions(dbAdapter, new URL(publicOnlyRealmURL), {
        '*': ['read'],
        '@someone-else:localhost': ['read', 'write', 'realm-owner'],
      });

      let realmAuthRequest = (path: string) =>
        request
          .post(path)
          .set('Accept', 'application/json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: matrixUserId, sessionRoom: 'server-session-room' },
              realmSecretSeed,
            )}`,
          )
          .send('{}');

      let byDefault = await realmAuthRequest('/_realm-auth');
      assert.strictEqual(byDefault.status, 200, 'HTTP 200 status');
      assert.ok(
        byDefault.body[testRealmHref],
        'a realm the user has their own row for is listed by default',
      );
      assert.ok(
        byDefault.body[publicOnlyRealmURL],
        'the public-only realm is listed by default',
      );

      let ownOnly = await realmAuthRequest('/_realm-auth?include-public=false');
      assert.strictEqual(ownOnly.status, 200, 'HTTP 200 status');
      assert.ok(
        ownOnly.body[testRealmHref],
        'a public realm the user has their own row for is listed with include-public=false',
      );
      assert.notOk(
        ownOnly.body[publicOnlyRealmURL],
        'a realm readable only through the public grant is left out with include-public=false',
      );

      let withPublic = await realmAuthRequest(
        '/_realm-auth?include-public=true',
      );
      assert.strictEqual(withPublic.status, 200, 'HTTP 200 status');
      assert.ok(
        withPublic.body[testRealmHref],
        'a realm the user has their own row for is still listed with include-public=true',
      );
      assert.ok(
        withPublic.body[publicOnlyRealmURL],
        'the public-only realm is listed with include-public=true',
      );
    });

    test('POST /_realm-auth leaves a realm that hides from workspace lists out of the user’s own, and still gives its session', async function (assert) {
      sinon
        .stub(MatrixClient.prototype, 'createDM')
        .resolves('!hidden-test-session-room:localhost');
      sinon.stub(MatrixClient.prototype, 'sendEvent').resolves();
      sinon.stub(MatrixClient.prototype, 'getJoinedRooms').resolves({
        joined_rooms: [],
      });
      sinon.stub(MatrixClient.prototype, 'joinRoom').resolves();

      const hiddenRealmURL = 'http://127.0.0.1:4444/someone/system-made/';
      await insertSourceRealmInRegistry(dbAdapter, {
        url: hiddenRealmURL,
        diskId: 'someone/system-made',
        ownerUsername: 'someone',
      });
      await insertPermissions(dbAdapter, new URL(hiddenRealmURL), {
        [matrixUserId]: ['read', 'realm-owner'],
      });
      await dbAdapter.execute(
        `INSERT INTO boxel_index (url, file_alias, realm_url, type, generation, pristine_doc)
         VALUES ($1, $1, $2, 'instance', 1, $3)`,
        {
          bind: [
            `${hiddenRealmURL}realm.json`,
            hiddenRealmURL,
            JSON.stringify({
              type: 'card',
              attributes: { hiddenFromWorkspaceLists: true },
            }),
          ],
        },
      );

      let realmAuthRequest = (path: string) =>
        request
          .post(path)
          .set('Accept', 'application/json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: matrixUserId, sessionRoom: 'server-session-room' },
              realmSecretSeed,
            )}`,
          )
          .send('{}');

      let ownOnly = await realmAuthRequest('/_realm-auth?include-public=false');
      assert.strictEqual(ownOnly.status, 200, 'HTTP 200 status');
      assert.ok(ownOnly.body[testRealmHref], 'other realms are listed');
      assert.notOk(ownOnly.body[hiddenRealmURL], 'the hidden one is not');

      let all = await realmAuthRequest('/_realm-auth?include-public=true');
      assert.ok(
        all.body[hiddenRealmURL],
        'its session is given, so its cards open by their links',
      );
    });

    test("POST /_realm-auth mints a session whose permissions include the realm's users and public grants", async function (assert) {
      sinon
        .stub(MatrixClient.prototype, 'createDM')
        .resolves('!users-grant-session-room:localhost');
      sinon.stub(MatrixClient.prototype, 'sendEvent').resolves();
      sinon.stub(MatrixClient.prototype, 'getJoinedRooms').resolves({
        joined_rooms: [],
      });
      sinon.stub(MatrixClient.prototype, 'joinRoom').resolves();

      // The user's own row reads; the realm's `users` row also writes. The
      // realm enforces the union, so a session claiming only the own row
      // would be refused as a permission mismatch.
      await insertPermissions(dbAdapter, new URL(testRealmHref), {
        [matrixUserId]: ['read'],
        users: ['read', 'write'],
      });
      // A realm the user reaches only through its public row, which also
      // writes.
      const publicWritableRealmURL =
        'http://127.0.0.1:4444/someone-else/public-writable/';
      await insertSourceRealmInRegistry(dbAdapter, {
        url: publicWritableRealmURL,
        diskId: 'someone-else/public-writable',
        ownerUsername: 'someone-else',
      });
      await insertPermissions(dbAdapter, new URL(publicWritableRealmURL), {
        '*': ['read', 'write'],
        '@someone-else:localhost': ['read', 'write', 'realm-owner'],
      });

      let response = await request
        .post('/_realm-auth')
        .set('Accept', 'application/json')
        .set('Content-Type', 'application/json')
        .set(
          'Authorization',
          `Bearer ${createRealmServerJWT(
            { user: matrixUserId, sessionRoom: 'server-session-room' },
            realmSecretSeed,
          )}`,
        )
        .send('{}');
      assert.strictEqual(response.status, 200, 'HTTP 200 status');

      let session = response.body[testRealmHref];
      assert.deepEqual(
        (jsonwebtoken.decode(session) as { permissions: string[] }).permissions
          .slice()
          .sort(),
        ['read', 'write'],
        "the session claims the user's own row together with the users grant",
      );
      assert.deepEqual(
        (
          jsonwebtoken.decode(response.body[publicWritableRealmURL]) as {
            permissions: string[];
          }
        ).permissions
          .slice()
          .sort(),
        ['read', 'write'],
        'a public-only realm claims everything its public row grants',
      );

      let info = await request
        .post(new URL('_info', testRealmHref).pathname)
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/vnd.api+json')
        .set('Authorization', `Bearer ${session}`);
      assert.strictEqual(
        info.status,
        200,
        `the realm accepts the session (${JSON.stringify(info.body)})`,
      );
    });

    test('POST /_realm-auth enumerates realms newest-created-first', async function (assert) {
      sinon
        .stub(MatrixClient.prototype, 'createDM')
        .resolves('!ordering-test-session-room:localhost');
      sinon.stub(MatrixClient.prototype, 'sendEvent').resolves();
      sinon.stub(MatrixClient.prototype, 'getJoinedRooms').resolves({
        joined_rooms: [],
      });
      sinon.stub(MatrixClient.prototype, 'joinRoom').resolves();

      // Two registry-backed realms whose creation order is the reverse of
      // both their permission-row insertion order and their alphabetical
      // order, so the assertion can only pass via created_at ordering.
      const olderRealmURL = 'http://127.0.0.1:4444/ordering/zz-older/';
      const newerRealmURL = 'http://127.0.0.1:4444/ordering/aa-newer/';
      await insertSourceRealmInRegistry(dbAdapter, {
        url: newerRealmURL,
        diskId: 'ordering/aa-newer',
        ownerUsername: 'ordering',
      });
      await insertSourceRealmInRegistry(dbAdapter, {
        url: olderRealmURL,
        diskId: 'ordering/zz-older',
        ownerUsername: 'ordering',
      });
      await dbAdapter.execute(
        `UPDATE realm_registry SET created_at = '2020-01-01T00:00:00Z' WHERE url = '${olderRealmURL}'`,
      );
      await dbAdapter.execute(
        `UPDATE realm_registry SET created_at = '2021-01-01T00:00:00Z' WHERE url = '${newerRealmURL}'`,
      );
      await insertPermissions(dbAdapter, new URL(newerRealmURL), {
        [matrixUserId]: ['read', 'write'],
      });
      await insertPermissions(dbAdapter, new URL(olderRealmURL), {
        [matrixUserId]: ['read', 'write'],
      });

      let response = await request
        .post('/_realm-auth')
        .set('Accept', 'application/json')
        .set('Content-Type', 'application/json')
        .set(
          'Authorization',
          `Bearer ${createRealmServerJWT(
            { user: matrixUserId, sessionRoom: 'server-session-room' },
            realmSecretSeed,
          )}`,
        )
        .send('{}');

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      let urls = Object.keys(response.body);
      assert.deepEqual(
        urls.filter((url) => [olderRealmURL, newerRealmURL].includes(url)),
        [newerRealmURL, olderRealmURL],
        'registry-backed realms are enumerated newest-created-first',
      );
    });
  });
});
