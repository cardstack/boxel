import QUnit from 'qunit';
const { module, test } = QUnit;
import supertest from 'supertest';
import type { Test, SuperTest } from 'supertest';
import { basename, join } from 'path';
import { dirSync } from 'tmp';
import type {
  QueuePublisher,
  QueueRunner,
  Realm,
  RealmHostURL,
} from '@cardstack/runtime-common';
import { param, query, SupportedMimeType } from '@cardstack/runtime-common';
import type { PgAdapter } from '@cardstack/postgres';
import { resetCatalogRealms } from '../../handlers/handle-fetch-catalog-realms.ts';
import {
  assertRealmInfoExtras,
  closeServer,
  createVirtualNetwork,
  setupDB,
  setupTestDatabaseTemplate,
  matrixURL,
  realmSecretSeed,
  runTestRealmServerWithRealms,
  realmConfigCardJSON,
} from '../helpers/index.ts';
import { createJWT as createRealmServerJWT } from '../../utils/jwt.ts';
import type { RealmHttpServer as Server } from '../../server.ts';

module(`server-endpoints/${basename(import.meta.filename)}`, function (_hooks) {
  module('Realm Server Endpoints | /_federated-info', function (hooks) {
    let testRealm: Realm;
    let secondaryRealm: Realm;
    let request: SuperTest<Test>;
    let dbAdapter: PgAdapter;
    let testRealmHttpServer: Server;

    let ownerUserId = '@mango:localhost';

    async function startInfoRealmServer({
      dbAdapter,
      publisher,
      runner,
    }: {
      dbAdapter: PgAdapter;
      publisher: QueuePublisher;
      runner: QueueRunner;
    }) {
      let virtualNetwork = createVirtualNetwork();
      let dir = dirSync();
      let testRealmURL = new URL('http://127.0.0.1:4444/test/');
      let secondaryRealmURL = new URL('http://127.0.0.1:4444/secondary/');
      let result = await runTestRealmServerWithRealms({
        virtualNetwork,
        realmsRootPath: join(dir.name, 'realm_server_1'),
        realms: [
          {
            realmURL: testRealmURL,
            fileSystem: {
              'realm.json': realmConfigCardJSON({ name: 'Primary Realm' }),
            },
            permissions: {
              '*': ['read'],
              [ownerUserId]: ['read', 'write', 'realm-owner'],
            },
          },
          {
            realmURL: secondaryRealmURL,
            fileSystem: {
              'realm.json': realmConfigCardJSON({ name: 'Secondary Realm' }),
            },
            permissions: {
              [ownerUserId]: ['read', 'write', 'realm-owner'],
            },
          },
        ],
        dbAdapter,
        publisher,
        runner,
        matrixURL,
      });

      testRealmHttpServer = result.testRealmHttpServer;
      request = supertest(result.testRealmHttpServer);
      testRealm = result.realms.find(
        (realm) => realm.url === testRealmURL.href,
      )!;
      secondaryRealm = result.realms.find(
        (realm) => realm.url === secondaryRealmURL.href,
      )!;
    }

    async function stopInfoRealmServer() {
      testRealm.unsubscribe();
      secondaryRealm.unsubscribe();
      await closeServer(testRealmHttpServer);
      resetCatalogRealms();
    }

    let templateDatabase = setupTestDatabaseTemplate(hooks, {
      key: import.meta.filename,
      build: async (args) => {
        await startInfoRealmServer(args);
        return stopInfoRealmServer;
      },
    });

    setupDB(hooks, {
      templateDatabase,
      beforeEach: async (_dbAdapter, publisher, runner) => {
        dbAdapter = _dbAdapter;
        await startInfoRealmServer({ dbAdapter, publisher, runner });
      },
      afterEach: async () => {
        await stopInfoRealmServer();
      },
    });

    test('QUERY /_federated-info federates info across realms and includes public list header', async function (assert) {
      let realmServerToken = createRealmServerJWT(
        { user: ownerUserId, sessionRoom: 'session-room-test' },
        realmSecretSeed,
      );

      let response = await request
        .post('/_federated-info')
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/vnd.api+json')
        .set('Authorization', `Bearer ${realmServerToken}`)
        .send({ realms: [testRealm.url, secondaryRealm.url] });

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      let { data } = response.body as {
        data: {
          id: string;
          type: string;
          attributes: { name: string } & Record<string, unknown>;
        }[];
      };
      assert.strictEqual(data.length, 2, 'returns info for both realms');
      let dataById = new Map(data.map((entry) => [entry.id, entry]));
      assert.strictEqual(
        dataById.get(testRealm.url)?.attributes.name,
        'Primary Realm',
        'primary realm info included',
      );
      assert.strictEqual(
        dataById.get(secondaryRealm.url)?.attributes.name,
        'Secondary Realm',
        'secondary realm info included',
      );

      // This endpoint — not each realm's own `/_info` — is what the host's
      // workspace chooser reads, so it has to carry the tile metadata too.
      for (let realmURL of [testRealm.url, secondaryRealm.url]) {
        assertRealmInfoExtras(
          assert,
          dataById.get(realmURL)!.attributes as Record<string, unknown>,
        );
      }

      let publicHeader =
        response.headers['x-boxel-realms-public-readable'] ?? '';
      assert.ok(publicHeader, 'includes public readable realms header');
      let publicRealms = publicHeader
        .split(',')
        .map((value: string) => value.trim());
      assert.ok(publicRealms.includes(testRealm.url), 'public realm is listed');
      assert.notOk(
        publicRealms.includes(secondaryRealm.url),
        'private realm is not listed',
      );
    });

    test('QUERY /_federated-info lists each realm’s host URLs, canonical first, as of each read', async function (assert) {
      // The test server doesn't register its realms, as a deployment does.
      let [{ id: realmId }] = (await query(dbAdapter, [
        `INSERT INTO realm_registry (url, kind, disk_id, owner_username) VALUES (`,
        param(testRealm.url),
        `, 'source', 'test', 'mango') ON CONFLICT (url) DO UPDATE SET url = EXCLUDED.url RETURNING id`,
      ])) as { id: string }[];
      // Added before the canonical one, so the canonical one leads by being
      // canonical, not by being first.
      let hostURLIds: Record<string, string> = {};
      for (let [host, pathPrefix, isCanonical] of [
        ['older.localhost', '/', false],
        ['newer.localhost', '/site/', true],
      ] as const) {
        let [row] = (await query(dbAdapter, [
          `INSERT INTO realm_host_urls (realm_id, kind, host, path_prefix, is_canonical, created_by, created_at) VALUES (`,
          param(realmId),
          `, 'site-name',`,
          param(host),
          `,`,
          param(pathPrefix),
          `,`,
          param(isCanonical),
          `,`,
          param(ownerUserId),
          `, now() + `,
          param(`${Object.keys(hostURLIds).length} seconds`),
          `::interval) RETURNING id`,
        ])) as { id: string }[];
        hostURLIds[host] = row.id;
      }

      // A reader who isn't signed in, and so administers nothing, sees them.
      async function hostURLsByRealm(realms: string[], token?: string) {
        let req = request
          .post('/_federated-info')
          .set('X-HTTP-Method-Override', 'QUERY')
          .set('Accept', 'application/vnd.api+json');
        if (token) {
          req = req.set('Authorization', `Bearer ${token}`);
        }
        let response = await req.send({ realms });
        assert.strictEqual(response.status, 200, 'HTTP 200 status');
        return new Map(
          (
            response.body.data as {
              id: string;
              attributes: { hostURLs?: RealmHostURL[] };
            }[]
          ).map((entry) => [entry.id, entry.attributes.hostURLs]),
        );
      }

      assert.deepEqual(
        (await hostURLsByRealm([testRealm.url])).get(testRealm.url),
        [
          { url: 'http://newer.localhost/site/', isCanonical: true },
          { url: 'http://older.localhost/', isCanonical: false },
        ],
        'an anonymous reader sees the host URLs, the canonical one first',
      );

      let ownerToken = createRealmServerJWT(
        { user: ownerUserId, sessionRoom: 'session-room-test' },
        realmSecretSeed,
      );
      let setCanonical = await request
        .patch(`/_host-urls/${hostURLIds['older.localhost']}`)
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Content-Type', 'application/json')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send(
          JSON.stringify({
            data: {
              type: 'host-url',
              id: hostURLIds['older.localhost'],
              attributes: { isCanonical: true },
            },
          }),
        );
      assert.strictEqual(setCanonical.status, 200, 'marked canonical');

      let afterChange = await hostURLsByRealm(
        [testRealm.url, secondaryRealm.url],
        ownerToken,
      );
      assert.deepEqual(
        afterChange.get(testRealm.url),
        [
          { url: 'http://older.localhost/', isCanonical: true },
          { url: 'http://newer.localhost/site/', isCanonical: false },
        ],
        'the next read leads with the new canonical host URL',
      );
      assert.deepEqual(
        afterChange.get(secondaryRealm.url),
        [],
        'a realm with no host URLs lists none',
      );

      // The info stamped on card responses, and the realm's own `_info`,
      // leave them out, so a mount doesn't change a card's validator.
      let info = await request
        .post(new URL('_info', testRealm.url).pathname)
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/vnd.api+json');
      assert.strictEqual(info.status, 200, '_info answers');
      assert.notOk(
        'hostURLs' in info.body.data.attributes,
        '_info carries no host URLs',
      );
      assert.notOk(
        'hostURLs' in (await testRealm.getRealmInfo()),
        'the realm info stamped on card responses carries no host URLs',
      );
    });

    test('QUERY /_federated-info returns 403 when user lacks read access', async function (assert) {
      let realmServerToken = createRealmServerJWT(
        { user: '@rando:localhost', sessionRoom: 'session-room-test' },
        realmSecretSeed,
      );

      let response = await request
        .post('/_federated-info')
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/vnd.api+json')
        .set('Authorization', `Bearer ${realmServerToken}`)
        .send({ realms: [testRealm.url, secondaryRealm.url] });

      assert.strictEqual(response.status, 403, 'HTTP 403 status');
      assert.ok(
        response.body.errors?.[0]?.includes(secondaryRealm.url),
        'response lists realms without access',
      );
    });

    test('QUERY /_federated-info returns 401 when unauthenticated user requests non-public realm', async function (assert) {
      let response = await request
        .post('/_federated-info')
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/vnd.api+json')
        .send({ realms: [secondaryRealm.url] });

      assert.strictEqual(response.status, 401, 'HTTP 401 status');
      assert.ok(
        response.body.errors?.[0]?.includes(secondaryRealm.url),
        'response lists realms requiring auth',
      );
    });

    test('QUERY /_federated-info returns 400 when realms are missing', async function (assert) {
      let response = await request
        .post('/_federated-info')
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/vnd.api+json')
        .send({});

      assert.strictEqual(response.status, 400, 'HTTP 400 status');
      assert.ok(
        response.body.errors?.[0]?.includes(
          'realms must be supplied in request body',
        ),
        'response explains missing realms list',
      );
    });

    test('QUERY /_federated-info returns info for a public realm without auth when realms body is provided', async function (assert) {
      // This tests the scenario where a subdomain-based realm at root path
      // (e.g. http://hi.localhost:4201/) sends QUERY to /_federated-info. The path /_federated-info
      // matches the server-level route (not the realm's own handler), so the
      // request body with realms array is required.
      let response = await request
        .post('/_federated-info')
        .set('X-HTTP-Method-Override', 'QUERY')
        .set('Accept', 'application/vnd.api+json')
        .send({ realms: [testRealm.url] });

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      let { data } = response.body as {
        data: {
          id: string;
          type: string;
          attributes: { name: string } & Record<string, unknown>;
        }[];
      };
      assert.strictEqual(data.length, 1, 'returns info for one realm');
      assert.strictEqual(data[0].id, testRealm.url, 'realm id is correct');
      assert.strictEqual(
        data[0].attributes.name,
        'Primary Realm',
        'realm name is correct',
      );
    });
  });
});
