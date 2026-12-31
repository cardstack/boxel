import QUnit from 'qunit';
const { module, test } = QUnit;
import type { Test, SuperTest } from 'supertest';
import { basename } from 'path';
import type { Realm, RealmPermissions } from '@cardstack/runtime-common';
import {
  fetchRealmPermissions,
  insertPermissions,
  REALM_INDEX_UPDATED_CHANNEL,
} from '@cardstack/runtime-common';
import {
  setupPermissionedRealmCached,
  testRealmHref,
  testRealmURL,
  createJWT,
  waitUntil,
  realmServerTestMatrix,
  realmSecretSeed,
  grafanaSecret,
} from '../helpers/index.ts';
import '@cardstack/runtime-common/helpers/code-equality-assertion';
import type { PgAdapter } from '@cardstack/postgres';
import { MatrixClient } from '@cardstack/runtime-common/matrix-client';
import {
  createRealmServerSession,
  receivedRealmsListUpdated,
} from '../server-endpoints/helpers.ts';

module(`realm-endpoints/${basename(import.meta.filename)}`, function () {
  module('Realm-specific Endpoints | _permissions', function () {
    let testRealm: Realm;
    let request: SuperTest<Test>;
    let dbAdapter: PgAdapter;

    function onRealmSetup(args: {
      testRealm: Realm;
      request: SuperTest<Test>;
      dbAdapter: PgAdapter;
    }) {
      testRealm = args.testRealm;
      request = args.request;
      dbAdapter = args.dbAdapter;
    }

    // A permission grant must reach a signed-in user's running session without
    // a reload. A permissions PATCH pushes `realms-list-updated` into each
    // affected user's session DM room; the host re-runs `_realm-auth` on it.
    // Grant a user who has an established session room and assert the push
    // lands there.
    module('permission grant notifies the grantee', function (hooks) {
      setupPermissionedRealmCached(hooks, {
        fixture: 'blank',
        permissions: {
          '@mary:localhost': ['read', 'write', 'realm-owner'],
        },
        onRealmSetup,
      });

      let matrixClient: MatrixClient;
      let sessionRoom: string;
      // The notifier is the realm's own matrix client. In production that is
      // the single realm-server account that also owns every session room
      // (`_server-session` / `_realm-auth` mint them), so the notifier is
      // always a member of the grantee's room. This test harness deliberately
      // splits those accounts — each realm gets its own bot (`test_realm`)
      // distinct from the realm-server account (`node-test_realm-server`) that
      // creates session rooms — so an ordinary grantee's room would not have
      // the realm bot in it, and delivery would (correctly) fall to the
      // stale-room self-heal. Granting the realm's own bot reproduces the
      // production invariant that matters: the notifier is a member of the
      // grantee's session room. The stale-room path is covered as a unit in
      // send-event-test.ts.
      let granteeUserId = '@test_realm:localhost';

      hooks.beforeEach(async function () {
        matrixClient = new MatrixClient({
          serverName: 'localhost',
          matrixURL: realmServerTestMatrix.url,
          username: 'test_realm',
          seed: realmSecretSeed,
        });
        await matrixClient.login();
        ({ sessionRoom } = await createRealmServerSession(
          matrixClient,
          request,
        ));
        let { joined_rooms: rooms } = await matrixClient.getJoinedRooms();
        if (!rooms.includes(sessionRoom)) {
          await matrixClient.joinRoom(sessionRoom);
        }
      });

      test('PATCH /_permissions pushes realms-list-updated to the granted user', async function (assert) {
        let response = await request
          .patch('/_permissions')
          .set('Accept', 'application/vnd.api+json')
          .set(
            'Authorization',
            `Bearer ${createJWT(testRealm, '@mary:localhost', [
              'read',
              'write',
              'realm-owner',
            ])}`,
          )
          .send({
            data: {
              id: testRealmHref,
              type: 'permissions',
              attributes: {
                permissions: { [granteeUserId]: ['read', 'write'] },
              },
            },
          });

        assert.strictEqual(response.status, 200, 'the grant succeeds');

        let permissions = await fetchRealmPermissions(dbAdapter, testRealmURL);
        assert.deepEqual(
          permissions[granteeUserId],
          ['read', 'write'],
          'the grant is written to realm_user_permissions',
        );

        assert.ok(
          await receivedRealmsListUpdated(matrixClient, sessionRoom),
          'a realms-list-updated event reached the grantee’s session room',
        );
      });

      test("PATCH /_permissions of the '*' grant pushes realms-list-updated to every user the realm names", async function (assert) {
        // Making a realm world-readable moves its events out of its event
        // room and into session rooms, so a host that has it open must ask
        // again where to listen.
        await insertPermissions(dbAdapter, testRealmURL, {
          [granteeUserId]: ['read'],
        });
        let response = await request
          .patch('/_permissions')
          .set('Accept', 'application/vnd.api+json')
          .set(
            'Authorization',
            `Bearer ${createJWT(testRealm, '@mary:localhost', [
              'read',
              'write',
              'realm-owner',
            ])}`,
          )
          .send({
            data: {
              id: testRealmHref,
              type: 'permissions',
              attributes: { permissions: { '*': ['read'] } },
            },
          });
        assert.strictEqual(response.status, 200, 'the grant succeeds');

        assert.ok(
          await receivedRealmsListUpdated(matrixClient, sessionRoom),
          'a realms-list-updated event reached the session room of a user the realm already named',
        );
      });

      test('PATCH /_permissions still succeeds when the grantee has no session room', async function (assert) {
        // A user who never established a session room (e.g. a fresh
        // Synapse-registered account) has nowhere to deliver to. The push is a
        // best-effort no-op and must not fail the grant.
        let response = await request
          .patch('/_permissions')
          .set('Accept', 'application/vnd.api+json')
          .set(
            'Authorization',
            `Bearer ${createJWT(testRealm, '@mary:localhost', [
              'read',
              'write',
              'realm-owner',
            ])}`,
          )
          .send({
            data: {
              id: testRealmHref,
              type: 'permissions',
              attributes: {
                permissions: { '@no-session-user:localhost': ['read'] },
              },
            },
          });

        assert.strictEqual(response.status, 200, 'the grant still succeeds');
        let permissions = await fetchRealmPermissions(dbAdapter, testRealmURL);
        assert.deepEqual(
          permissions['@no-session-user:localhost'],
          ['read'],
          'the grant is written despite no session room to notify',
        );
      });
    });

    module('permissions requests', function (hooks) {
      setupPermissionedRealmCached(hooks, {
        fixture: 'blank',
        permissions: {
          '@mary:localhost': ['read', 'write', 'realm-owner'],
          '@bob:localhost': ['read', 'write'],
        },
        onRealmSetup,
      });

      test('realm-owner GET /_permissions', async function (assert) {
        let response = await request
          .get('/_permissions')
          .set('Accept', 'application/vnd.api+json')
          .set(
            'Authorization',
            `Bearer ${createJWT(testRealm, '@mary:localhost', [
              'read',
              'write',
              'realm-owner',
            ])}`,
          );

        assert.strictEqual(response.status, 200, 'HTTP 200 status');
        let json = response.body;
        assert.deepEqual(
          json,
          {
            data: {
              type: 'permissions',
              id: testRealmHref,
              attributes: {
                permissions: {
                  '@mary:localhost': ['read', 'write', 'realm-owner'],
                  '@bob:localhost': ['read', 'write'],
                },
              },
            },
          },
          'permissions response is correct',
        );
      });

      test('realm-owner PATCH /_permissions', async function (assert) {
        let response = await request
          .patch('/_permissions')
          .set('Accept', 'application/vnd.api+json')
          .set(
            'Authorization',
            `Bearer ${createJWT(testRealm, '@mary:localhost', [
              'read',
              'write',
              'realm-owner',
            ])}`,
          )
          .send({
            data: {
              id: testRealmHref,
              type: 'permissions',
              attributes: {
                permissions: {
                  '@mango:localhost': ['read'],
                },
              },
            },
          });

        assert.strictEqual(response.status, 200, 'HTTP 200 status');
        let json = response.body;
        assert.deepEqual(
          json,
          {
            data: {
              type: 'permissions',
              id: testRealmHref,
              attributes: {
                permissions: {
                  '@mary:localhost': ['read', 'write', 'realm-owner'],
                  '@bob:localhost': ['read', 'write'],
                  '@mango:localhost': ['read'],
                },
              },
            },
          },
          'permissions response is correct',
        );
        let permissions = await fetchRealmPermissions(dbAdapter, testRealmURL);
        assert.deepEqual(
          permissions,
          {
            '@mary:localhost': ['read', 'write', 'realm-owner'],
            '@bob:localhost': ['read', 'write'],
            '@mango:localhost': ['read'],
          },
          'permissions are correct',
        );
      });

      test('remove permissions from PATCH /_permissions using empty array', async function (assert) {
        let response = await request
          .patch('/_permissions')
          .set('Accept', 'application/vnd.api+json')
          .set(
            'Authorization',
            `Bearer ${createJWT(testRealm, '@mary:localhost', [
              'read',
              'write',
              'realm-owner',
            ])}`,
          )
          .send({
            data: {
              id: testRealmHref,
              type: 'permissions',
              attributes: {
                permissions: {
                  '@bob:localhost': [],
                },
              },
            },
          });

        assert.strictEqual(response.status, 200, 'HTTP 200 status');
        let json = response.body;
        assert.deepEqual(
          json,
          {
            data: {
              type: 'permissions',
              id: testRealmHref,
              attributes: {
                permissions: {
                  '@mary:localhost': ['read', 'write', 'realm-owner'],
                },
              },
            },
          },
          'permissions response is correct',
        );
        let permissions = await fetchRealmPermissions(dbAdapter, testRealmURL);
        assert.deepEqual(
          permissions,
          {
            '@mary:localhost': ['read', 'write', 'realm-owner'],
          },
          'permissions are correct',
        );
      });

      test('remove permissions from PATCH /_permissions using null', async function (assert) {
        let response = await request
          .patch('/_permissions')
          .set('Accept', 'application/vnd.api+json')
          .set(
            'Authorization',
            `Bearer ${createJWT(testRealm, '@mary:localhost', [
              'read',
              'write',
              'realm-owner',
            ])}`,
          )
          .send({
            data: {
              id: testRealmHref,
              type: 'permissions',
              attributes: {
                permissions: {
                  '@bob:localhost': null,
                },
              },
            },
          });

        assert.strictEqual(response.status, 200, 'HTTP 200 status');
        let json = response.body;
        assert.deepEqual(
          json,
          {
            data: {
              type: 'permissions',
              id: testRealmHref,
              attributes: {
                permissions: {
                  '@mary:localhost': ['read', 'write', 'realm-owner'],
                },
              },
            },
          },
          'permissions response is correct',
        );
        let permissions = await fetchRealmPermissions(dbAdapter, testRealmURL);
        assert.deepEqual(
          permissions,
          {
            '@mary:localhost': ['read', 'write', 'realm-owner'],
          },
          'permissions are correct',
        );
      });

      test('cannot remove read from the user the realm is indexed as from PATCH /_permissions', async function (assert) {
        let response = await request
          .patch('/_permissions')
          .set('Accept', 'application/vnd.api+json')
          .set(
            'Authorization',
            `Bearer ${createJWT(testRealm, '@mary:localhost', [
              'read',
              'write',
              'realm-owner',
            ])}`,
          )
          .send({
            data: {
              id: testRealmHref,
              type: 'permissions',
              attributes: {
                permissions: {
                  '@mary:localhost': [],
                },
              },
            },
          });

        assert.strictEqual(response.status, 400, 'HTTP 400 status');
        let permissions = await fetchRealmPermissions(dbAdapter, testRealmURL);
        assert.deepEqual(
          permissions,
          {
            '@mary:localhost': ['read', 'write', 'realm-owner'],
            '@bob:localhost': ['read', 'write'],
          },
          'permissions are correct',
        );
      });

      test('cannot add realm-owner permissions from PATCH /_permissions', async function (assert) {
        let response = await request
          .patch('/_permissions')
          .set('Accept', 'application/vnd.api+json')
          .set(
            'Authorization',
            `Bearer ${createJWT(testRealm, '@mary:localhost', [
              'read',
              'write',
              'realm-owner',
            ])}`,
          )
          .send({
            data: {
              id: testRealmHref,
              type: 'permissions',
              attributes: {
                permissions: {
                  '@mango:localhost': ['realm-owner', 'write', 'read'],
                },
              },
            },
          });

        assert.strictEqual(response.status, 400, 'HTTP 400 status');
        let permissions = await fetchRealmPermissions(dbAdapter, testRealmURL);
        assert.deepEqual(
          permissions,
          {
            '@mary:localhost': ['read', 'write', 'realm-owner'],
            '@bob:localhost': ['read', 'write'],
          },
          'permissions are correct',
        );
      });

      test('cannot grant write without read from PATCH /_permissions', async function (assert) {
        let response = await request
          .patch('/_permissions')
          .set('Accept', 'application/vnd.api+json')
          .set(
            'Authorization',
            `Bearer ${createJWT(testRealm, '@mary:localhost', [
              'read',
              'write',
              'realm-owner',
            ])}`,
          )
          .send({
            data: {
              id: testRealmHref,
              type: 'permissions',
              attributes: {
                permissions: {
                  '@mango:localhost': ['write'],
                },
              },
            },
          });

        assert.strictEqual(response.status, 400, 'HTTP 400 status');
        let permissions = await fetchRealmPermissions(dbAdapter, testRealmURL);
        assert.deepEqual(
          permissions,
          {
            '@mary:localhost': ['read', 'write', 'realm-owner'],
            '@bob:localhost': ['read', 'write'],
          },
          'permissions are correct',
        );
      });

      // CS-11126: realm visibility / world-readable used to be memoized
      // per Realm instance, so a `*: read` grant or revoke on replica A
      // would be silently ignored by every other replica until restart.
      // With the caches dropped, every visibility() call re-reads
      // realm_permissions, so an out-of-band DB write (which is what a
      // peer's commit looks like from this replica's vantage) is
      // observed on the next call. Simulating "peer write" via direct
      // insertPermissions/DELETE keeps the test single-process.
      test('visibility() reflects out-of-band realm_permissions changes without restart', async function (assert) {
        assert.strictEqual(
          await testRealm.visibility(),
          'shared',
          'baseline: realm with mary+bob (no `*`) is shared',
        );

        // peer-side grant: *: read directly in the DB
        await insertPermissions(dbAdapter, testRealmURL, { '*': ['read'] });
        assert.strictEqual(
          await testRealm.visibility(),
          'public',
          'after out-of-band *: read grant, visibility is public on next call',
        );

        // peer-side revoke: drop *: read
        await insertPermissions(dbAdapter, testRealmURL, { '*': [] });
        assert.strictEqual(
          await testRealm.visibility(),
          'shared',
          'after out-of-band *: read revoke, visibility flips back without restart',
        );
      });

      // CS-11178: `RealmInfo.visibility` is permissions-derived but
      // memoized into `Realm#cachedRealmInfo` and consumed by every
      // card-document response via `attachRealmInfo()` and by the
      // card-JSON ETag hash. A `_permissions` PATCH must therefore
      // invalidate that cache locally AND broadcast the same wipe on
      // `realm_index_updated` so peer replicas drop their copies too.
      // Two assertions:
      //   1. `getRealmInfo()` after the PATCH reflects the new
      //      visibility (proves the local `#cachedRealmInfo` clear ran).
      //   2. A NOTIFY on `realm_index_updated` lands with this realm's
      //      URL (proves the broadcast half ran). If a future refactor
      //      replaces `clearRealmIndexCachesAndBroadcast()` with the
      //      bare `clearRealmIndexCaches()`, the second assertion is
      //      what catches it — peer replicas would silently keep
      //      serving stale `meta.realmInfo.visibility` from their own
      //      cached RealmInfo.
      // Dispatch on the receiver side is covered separately in
      // `realm-index-updated-listener-test.ts`.
      test('PATCH /_permissions invalidates cached RealmInfo and broadcasts to peers', async function (assert) {
        // Only count NOTIFYs whose payload matches this realm — the
        // `realm_index_updated` channel is shared across every realm
        // mounted in this process, and the test fixture's own boot
        // sequence (or any racing index swap) can fan out unrelated
        // payloads on the same listener. Filtering by `testRealm.url`
        // keeps the assertion specific to the PATCH under test.
        let sawNotifyForThisRealm = false;
        let subscription = await dbAdapter.subscribe(
          REALM_INDEX_UPDATED_CHANNEL,
          (notification) => {
            if (notification.payload === testRealm.url) {
              sawNotifyForThisRealm = true;
            }
          },
        );
        try {
          let beforeInfo = await testRealm.getRealmInfo();
          assert.strictEqual(
            beforeInfo.visibility,
            'shared',
            'baseline: cached RealmInfo reflects mary+bob (shared)',
          );

          let response = await request
            .patch('/_permissions')
            .set('Accept', 'application/vnd.api+json')
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, '@mary:localhost', [
                'read',
                'write',
                'realm-owner',
              ])}`,
            )
            .send({
              data: {
                id: testRealmHref,
                type: 'permissions',
                attributes: {
                  permissions: {
                    '*': ['read'],
                  },
                },
              },
            });
          assert.strictEqual(response.status, 200, 'HTTP 200 status');

          let afterInfo = await testRealm.getRealmInfo();
          assert.strictEqual(
            afterInfo.visibility,
            'public',
            'after PATCH, next getRealmInfo() reflects the new *: read grant (local cache invalidated)',
          );

          // The NOTIFY is delivered over a separate libpq connection,
          // so it may arrive slightly after the HTTP response.
          await waitUntil(async () => sawNotifyForThisRealm, {
            timeout: 3000,
            timeoutMessage: `expected NOTIFY ${REALM_INDEX_UPDATED_CHANNEL} for ${testRealm.url} after PATCH /_permissions`,
          });
          assert.ok(
            sawNotifyForThisRealm,
            'realm_index_updated NOTIFY emitted with this realm URL (peer replicas drop their #cachedRealmInfo on receipt)',
          );
        } finally {
          await subscription.unsubscribe();
        }
      });

      test('receive 400 error on invalid JSON API', async function (assert) {
        let response = await request
          .patch('/_permissions')
          .set('Accept', 'application/vnd.api+json')
          .set(
            'Authorization',
            `Bearer ${createJWT(testRealm, '@mary:localhost', [
              'read',
              'write',
              'realm-owner',
            ])}`,
          )
          .send({
            data: { nothing: null },
          });

        assert.strictEqual(response.status, 400, 'HTTP 400 status');
        let permissions = await fetchRealmPermissions(dbAdapter, testRealmURL);
        assert.deepEqual(
          permissions,
          {
            '@mary:localhost': ['read', 'write', 'realm-owner'],
            '@bob:localhost': ['read', 'write'],
          },
          'permissions are correct',
        );
      });

      test('receive 400 error on a JSON null body', async function (assert) {
        let response = await request
          .patch('/_permissions')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/vnd.api+json')
          .set(
            'Authorization',
            `Bearer ${createJWT(testRealm, '@mary:localhost', [
              'read',
              'write',
              'realm-owner',
            ])}`,
          )
          .send('null');

        assert.strictEqual(
          response.status,
          400,
          `HTTP 400 status: ${response.text}`,
        );
        assert.strictEqual(
          response.body.errors[0].message,
          'The request body was missing permissions',
        );
        let permissions = await fetchRealmPermissions(dbAdapter, testRealmURL);
        assert.deepEqual(
          permissions,
          {
            '@mary:localhost': ['read', 'write', 'realm-owner'],
            '@bob:localhost': ['read', 'write'],
          },
          'permissions are unchanged',
        );
      });

      test('receive 400 error on invalid permissions shape', async function (assert) {
        let response = await request
          .patch('/_permissions')
          .set('Accept', 'application/vnd.api+json')
          .set(
            'Authorization',
            `Bearer ${createJWT(testRealm, '@mary:localhost', [
              'read',
              'write',
              'realm-owner',
            ])}`,
          )
          .send({
            data: {
              id: testRealmHref,
              type: 'permissions',
              attributes: {
                permissions: {
                  larry: { read: true },
                },
              },
            },
          });

        assert.strictEqual(response.status, 400, 'HTTP 400 status');
        let permissions = await fetchRealmPermissions(dbAdapter, testRealmURL);
        assert.deepEqual(
          permissions,
          {
            '@mary:localhost': ['read', 'write', 'realm-owner'],
            '@bob:localhost': ['read', 'write'],
          },
          'permissions are correct',
        );
      });
    });

    // Administration is direct write through the caller's own permission row.
    // Owning the realm confers nothing on its own: the owner is the user the
    // realm is indexed as.
    module(
      'permissions requests from administrators and readers',
      function (hooks) {
        setupPermissionedRealmCached(hooks, {
          fixture: 'blank',
          permissions: {
            '@mary:localhost': ['read', 'write', 'realm-owner'],
            '@bob:localhost': ['read', 'write'],
            '@carol:localhost': ['read'],
          },
          onRealmSetup,
        });

        test('a reader is refused GET /_permissions', async function (assert) {
          let response = await request
            .get('/_permissions')
            .set('Accept', 'application/vnd.api+json')
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, '@carol:localhost', ['read'])}`,
            );

          assert.strictEqual(response.status, 403, 'HTTP 403 status');
        });

        test('a reader is refused PATCH /_permissions', async function (assert) {
          let response = await request
            .patch('/_permissions')
            .set('Accept', 'application/vnd.api+json')
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, '@carol:localhost', ['read'])}`,
            )
            .send({
              data: {
                id: testRealmHref,
                type: 'permissions',
                attributes: { permissions: { '@mango:localhost': ['read'] } },
              },
            });

          assert.strictEqual(response.status, 403, 'HTTP 403 status');
          let permissions = await fetchRealmPermissions(
            dbAdapter,
            testRealmURL,
          );
          assert.deepEqual(
            permissions,
            {
              '@mary:localhost': ['read', 'write', 'realm-owner'],
              '@bob:localhost': ['read', 'write'],
              '@carol:localhost': ['read'],
            },
            'permissions did not change',
          );
        });

        test('an administrator who does not own the realm may GET /_permissions', async function (assert) {
          let response = await request
            .get('/_permissions')
            .set('Accept', 'application/vnd.api+json')
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, '@bob:localhost', ['read', 'write'])}`,
            );

          assert.strictEqual(response.status, 200, 'HTTP 200 status');
          assert.deepEqual(response.body.data.attributes.permissions, {
            '@mary:localhost': ['read', 'write', 'realm-owner'],
            '@bob:localhost': ['read', 'write'],
            '@carol:localhost': ['read'],
          });
        });

        test('an administrator who does not own the realm may PATCH /_permissions', async function (assert) {
          let response = await request
            .patch('/_permissions')
            .set('Accept', 'application/vnd.api+json')
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, '@bob:localhost', ['read', 'write'])}`,
            )
            .send({
              data: {
                id: testRealmHref,
                type: 'permissions',
                attributes: {
                  permissions: { '@carol:localhost': ['read', 'write'] },
                },
              },
            });

          assert.strictEqual(response.status, 200, 'HTTP 200 status');
          let permissions = await fetchRealmPermissions(
            dbAdapter,
            testRealmURL,
          );
          assert.deepEqual(permissions, {
            '@mary:localhost': ['read', 'write', 'realm-owner'],
            '@bob:localhost': ['read', 'write'],
            '@carol:localhost': ['read', 'write'],
          });
        });

        test("an administrator may remove the owner's write, and the owner keeps read and stays the owner", async function (assert) {
          let response = await request
            .patch('/_permissions')
            .set('Accept', 'application/vnd.api+json')
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, '@bob:localhost', ['read', 'write'])}`,
            )
            .send({
              data: {
                id: testRealmHref,
                type: 'permissions',
                attributes: { permissions: { '@mary:localhost': ['read'] } },
              },
            });

          assert.strictEqual(response.status, 200, 'HTTP 200 status');
          let permissions = await fetchRealmPermissions(
            dbAdapter,
            testRealmURL,
          );
          assert.deepEqual(permissions, {
            '@mary:localhost': ['read', 'realm-owner'],
            '@bob:localhost': ['read', 'write'],
            '@carol:localhost': ['read'],
          });
        });

        test('refuses a PATCH that would leave the realm with no administrator', async function (assert) {
          let response = await request
            .patch('/_permissions')
            .set('Accept', 'application/vnd.api+json')
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, '@bob:localhost', ['read', 'write'])}`,
            )
            .send({
              data: {
                id: testRealmHref,
                type: 'permissions',
                attributes: {
                  permissions: {
                    '@mary:localhost': ['read'],
                    '@bob:localhost': ['read'],
                  },
                },
              },
            });

          assert.strictEqual(response.status, 400, 'HTTP 400 status');
          let permissions = await fetchRealmPermissions(
            dbAdapter,
            testRealmURL,
          );
          assert.deepEqual(
            permissions,
            {
              '@mary:localhost': ['read', 'write', 'realm-owner'],
              '@bob:localhost': ['read', 'write'],
              '@carol:localhost': ['read'],
            },
            'permissions did not change',
          );
        });

        test('refuses a PATCH that grants a name that is no Matrix id', async function (assert) {
          let response = await request
            .patch('/_permissions')
            .set('Accept', 'application/vnd.api+json')
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, '@bob:localhost', ['read', 'write'])}`,
            )
            .send({
              data: {
                id: testRealmHref,
                type: 'permissions',
                attributes: { permissions: { '0': ['read', 'write'] } },
              },
            });

          assert.strictEqual(response.status, 400, 'HTTP 400 status');
          assert.deepEqual(
            await fetchRealmPermissions(dbAdapter, testRealmURL),
            {
              '@mary:localhost': ['read', 'write', 'realm-owner'],
              '@bob:localhost': ['read', 'write'],
              '@carol:localhost': ['read'],
            },
            'permissions did not change',
          );
        });

        test('a stored write row under a name that is no Matrix id does not count as an administrator', async function (assert) {
          await insertPermissions(dbAdapter, testRealmURL, {
            mary: ['read', 'write'],
          });
          let response = await request
            .patch('/_permissions')
            .set('Accept', 'application/vnd.api+json')
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, '@bob:localhost', ['read', 'write'])}`,
            )
            .send({
              data: {
                id: testRealmHref,
                type: 'permissions',
                attributes: {
                  permissions: {
                    '@mary:localhost': ['read'],
                    '@bob:localhost': ['read'],
                  },
                },
              },
            });

          assert.strictEqual(response.status, 400, 'HTTP 400 status');
          assert.deepEqual(
            (await fetchRealmPermissions(dbAdapter, testRealmURL))[
              '@bob:localhost'
            ],
            ['read', 'write'],
            'the last administrator keeps write',
          );
        });

        test("two administrators who remove each other's write at once leave the realm an administrator", async function (assert) {
          let rows: RealmPermissions = {
            '@mary:localhost': ['read', 'write', 'realm-owner'],
            '@bob:localhost': ['read', 'write'],
          };
          let patchAs = (user: string, other: string) =>
            request
              .patch('/_permissions')
              .set('Accept', 'application/vnd.api+json')
              .set(
                'Authorization',
                `Bearer ${createJWT(testRealm, user, rows[user])}`,
              )
              .send({
                data: {
                  id: testRealmHref,
                  type: 'permissions',
                  attributes: { permissions: { [other]: ['read'] } },
                },
              });
          // One crossed pair can happen to run one after the other, so the
          // test runs several.
          for (let round = 0; round < 10; round++) {
            await insertPermissions(dbAdapter, testRealmURL, rows);
            let responses = await Promise.all([
              patchAs('@mary:localhost', '@bob:localhost'),
              patchAs('@bob:localhost', '@mary:localhost'),
            ]);
            let permissions = await fetchRealmPermissions(
              dbAdapter,
              testRealmURL,
            );
            assert.strictEqual(
              responses.filter((r) => r.status === 200).length,
              1,
              `round ${round}: one PATCH succeeds`,
            );
            assert.true(
              Boolean(
                permissions['@mary:localhost']?.includes('write') ||
                permissions['@bob:localhost']?.includes('write'),
              ),
              `round ${round}: an administrator remains`,
            );
          }
        });

        test('an administrator who drops their own write while an operator removes the other administrator leaves the realm an administrator', async function (assert) {
          let rows: RealmPermissions = {
            '@mary:localhost': ['read', 'write', 'realm-owner'],
            '@bob:localhost': ['read', 'write'],
          };
          // One pair can happen to run one after the other, so the test runs
          // several.
          for (let round = 0; round < 10; round++) {
            await insertPermissions(dbAdapter, testRealmURL, rows);
            let [maryResponse, operatorResponse] = await Promise.all([
              request
                .patch('/_permissions')
                .set('Accept', 'application/vnd.api+json')
                .set(
                  'Authorization',
                  `Bearer ${createJWT(testRealm, '@mary:localhost', rows['@mary:localhost'])}`,
                )
                .send({
                  data: {
                    id: testRealmHref,
                    type: 'permissions',
                    attributes: {
                      permissions: { '@mary:localhost': ['read'] },
                    },
                  },
                }),
              request
                .post(
                  `/_grafana-remove-realm-user-permission` +
                    `?realm=${encodeURIComponent(testRealmHref)}` +
                    `&user=${encodeURIComponent('@bob:localhost')}`,
                )
                .set('Authorization', `Bearer ${grafanaSecret}`)
                .set('Content-Type', 'application/json'),
            ]);
            let permissions = await fetchRealmPermissions(
              dbAdapter,
              testRealmURL,
            );
            assert.strictEqual(
              operatorResponse.status,
              200,
              `round ${round}: the operator's removal succeeds`,
            );
            assert.true(
              Boolean(permissions['@mary:localhost']?.includes('write')),
              `round ${round}: mary stays an administrator (her PATCH answered ${maryResponse.status})`,
            );
          }
        });

        test("an owner whose write was removed can't manage permissions", async function (assert) {
          await insertPermissions(dbAdapter, testRealmURL, {
            '@mary:localhost': ['read', 'realm-owner'],
          });
          let response = await request
            .get('/_permissions')
            .set('Accept', 'application/vnd.api+json')
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, '@mary:localhost', ['read', 'realm-owner'])}`,
            );

          assert.strictEqual(response.status, 403, 'HTTP 403 status');
        });
      },
    );

    module('permissions requests on a world-writable realm', function (hooks) {
      setupPermissionedRealmCached(hooks, {
        fixture: 'blank',
        permissions: {
          '*': ['read', 'write'],
          '@mary:localhost': ['read', 'write', 'realm-owner'],
        },
        onRealmSetup,
      });

      // A `*` row names no one, so the `write` it grants makes no one an
      // administrator.
      test('an anonymous caller is refused GET /_permissions', async function (assert) {
        let response = await request
          .get('/_permissions')
          .set('Accept', 'application/vnd.api+json');

        assert.strictEqual(response.status, 401, 'HTTP 401 status');
      });

      test('a signed-in user who writes only through the public row is refused GET /_permissions', async function (assert) {
        let response = await request
          .get('/_permissions')
          .set('Accept', 'application/vnd.api+json')
          .set(
            'Authorization',
            `Bearer ${createJWT(testRealm, '@dave:localhost', ['read', 'write'])}`,
          );

        assert.strictEqual(response.status, 403, 'HTTP 403 status');
      });

      test('a direct writer may GET /_permissions', async function (assert) {
        let response = await request
          .get('/_permissions')
          .set('Accept', 'application/vnd.api+json')
          .set(
            'Authorization',
            `Bearer ${createJWT(testRealm, '@mary:localhost', [
              'read',
              'write',
              'realm-owner',
            ])}`,
          );

        assert.strictEqual(response.status, 200, 'HTTP 200 status');
      });
    });
  });
});
