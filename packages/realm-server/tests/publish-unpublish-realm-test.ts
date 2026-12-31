import QUnit from 'qunit';
const { module, test } = QUnit;
import type { SuperTest, Test } from 'supertest';
import supertest from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import fsExtra from 'fs-extra';
const {
  existsSync,
  ensureDirSync,
  copySync,
  pathExistsSync,
  readJsonSync,
  writeJsonSync,
  removeSync,
  utimesSync,
} = fsExtra;
import { basename, join } from 'path';
import type { RealmHttpServer as Server } from '../server.ts';
import { dirSync, type DirResult } from 'tmp';
import type { Realm, VirtualNetwork } from '@cardstack/runtime-common';
import {
  DEFAULT_PERMISSIONS,
  type QueuePublisher,
  type QueueRunner,
} from '@cardstack/runtime-common';
import type { PgAdapter } from '@cardstack/postgres';
import {
  setupDB,
  setupPermissionedRealmCached,
  setupTestDatabaseTemplate,
  runTestRealmServer,
  closeServer,
  createVirtualNetwork,
  fixtureDir,
  realmSecretSeed,
  grafanaSecret,
  matrixURL,
  waitUntil,
} from './helpers/index.ts';
import { indexingConcurrencyGroup } from '@cardstack/runtime-common/jobs/indexing';
import { settlePrerenderHtmlJobs } from './helpers/indexing.ts';
import { createJWT as createRealmServerJWT } from '../utils/jwt.ts';

const testRealm2URL = 'http://127.0.0.1:4445/test/';

module(basename(import.meta.filename), function () {
  module('publish and unpublish realm tests', function (hooks) {
    let testRealmHttpServer: Server;
    let testRealm: Realm;
    let testRealmServer: Awaited<
      ReturnType<typeof runTestRealmServer>
    >['testRealmServer'];
    let dbAdapter: PgAdapter;
    let request: SuperTest<Test>;
    let testRealmDir: string;
    let virtualNetwork: VirtualNetwork;
    let ownerUserId = '@mango:localhost';

    let dir: DirResult;

    setupPermissionedRealmCached(hooks, {
      fixture: 'simple',
      permissions: {
        '*': ['read', 'write'],
      },
      onRealmSetup: async () => {},
    });

    // Each call writes the realm into its own directory: the template build
    // runs before any test's `beforeEach`, and every test starts from a copy
    // of its database with a fresh directory.
    async function startRealmServer({
      dbAdapter,
      publisher,
      runner,
    }: {
      dbAdapter: PgAdapter;
      publisher: QueuePublisher;
      runner: QueueRunner;
    }) {
      dir = dirSync();
      testRealmDir = join(dir.name, 'realm_server_3', 'test');
      ensureDirSync(testRealmDir);
      copySync(fixtureDir('simple'), testRealmDir);
      virtualNetwork = createVirtualNetwork();
      ({
        testRealm: testRealm,
        testRealmServer: testRealmServer,
        testRealmHttpServer: testRealmHttpServer,
      } = await runTestRealmServer({
        virtualNetwork,
        testRealmDir,
        realmsRootPath: join(dir.name, 'realm_server_3'),
        realmURL: new URL(testRealm2URL),
        dbAdapter,
        publisher,
        runner,
        matrixURL,
        permissions: {
          '*': ['read', 'write'],
          [ownerUserId]: DEFAULT_PERMISSIONS,
        },
        domainsForPublishedRealms: {
          boxelSpace: 'localhost',
          boxelSite: 'localhost:4445',
        },
      }));
      request = supertest(testRealmHttpServer);
    }

    async function stopRealmServer() {
      await closeServer(testRealmHttpServer);
    }

    let templateDatabase = setupTestDatabaseTemplate(hooks, {
      key: import.meta.filename,
      build: async (args) => {
        await startRealmServer(args);
        return stopRealmServer;
      },
    });

    setupDB(hooks, {
      templateDatabase,
      beforeEach: async (_dbAdapter, publisher, runner) => {
        dbAdapter = _dbAdapter;
        await startRealmServer({ dbAdapter, publisher, runner });
      },
      afterEach: stopRealmServer,
    });

    test('POST /_publish-realm cannot publish a realm that is not publishable', async function (assert) {
      let response = await request
        .post('/_publish-realm')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/json')
        .set(
          'Authorization',
          `Bearer ${createRealmServerJWT(
            { user: ownerUserId, sessionRoom: 'session-room-test' },
            realmSecretSeed,
          )}`,
        )
        .send(
          JSON.stringify({
            sourceRealmURL: testRealm.url,
            publishedRealmURL: 'http://testuser.localhost:4445/test-realm/',
          }),
        );

      assert.strictEqual(response.status, 422, 'HTTP 422 status');
      assert.strictEqual(
        response.text,
        `{"errors":["Realm ${testRealm.url} is not publishable"]}`,
        'Error message says realm is not publishable',
      );

      let publishedDir = join(dir.name, 'realm_server_3', '_published');
      assert.false(pathExistsSync(publishedDir));
    });

    module('with a publishable source realm', function (hooks) {
      let sourceRealmUrlString: string;

      hooks.beforeEach(async () => {
        let endpoint = `test-realm-${uuidv4()}`;
        let createSourceRealmResponse = await request
          .post('/_create-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: ownerUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          )
          .send(
            JSON.stringify({
              data: {
                type: 'realm',
                attributes: {
                  name: 'Test Realm',
                  endpoint,
                },
              },
            }),
          );

        sourceRealmUrlString = createSourceRealmResponse.body.data.id;

        // Make the published realm public so reading _info doesn’t need a token
        await dbAdapter.execute(`
          INSERT INTO realm_user_permissions (realm_url, username, read, write, realm_owner)
          VALUES ('${sourceRealmUrlString}', '*', true, true, true)
        `);
      });

      test('POST /_publish-realm rejects a hand-picked subdirectory under the owner space', async function (assert) {
        // `mango` is the owner, so `mango.localhost` is their own space; the path
        // here is neither the realm name nor a server-issued unlisted slug, so
        // the unguessable unlisted path can't be chosen via a direct API call.
        let response = await request
          .post('/_publish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: ownerUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          )
          .send(
            JSON.stringify({
              sourceRealmURL: sourceRealmUrlString,
              publishedRealmURL:
                'http://mango.localhost:4445/hand-picked-path/',
            }),
          );

        assert.strictEqual(response.status, 400, 'HTTP 400 status');
        assert.ok(
          response.text.includes(
            'must be the realm name or the server-issued unlisted link',
          ),
          'error explains the path restriction',
        );
      });

      test('POST /_publish-realm applies the owner space path rule to the space host of a dotted username', async function (assert) {
        // `first.last`'s own space is `first-last.localhost`: the dot becomes a
        // hyphen so the space stays one label under the space domain. The
        // user owns the source realm, so the only thing that can reject this
        // hand-picked path is the owner-space path rule.
        await dbAdapter.execute(`
          INSERT INTO realm_user_permissions (realm_url, username, read, write, realm_owner)
          VALUES ('${sourceRealmUrlString}', '@first.last:localhost', true, true, true)
        `);
        let response = await request
          .post('/_publish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              {
                user: '@first.last:localhost',
                sessionRoom: 'session-room-test',
              },
              realmSecretSeed,
            )}`,
          )
          .send(
            JSON.stringify({
              sourceRealmURL: sourceRealmUrlString,
              publishedRealmURL:
                'http://first-last.localhost:4445/hand-picked-path/',
            }),
          );

        assert.strictEqual(response.status, 400, 'HTTP 400 status');
        assert.ok(
          response.text.includes(
            'must be the realm name or the server-issued unlisted link',
          ),
          'error explains the path restriction',
        );
      });

      test('POST /_publish-realm refuses a URL already published from another source realm', async function (assert) {
        let otherSourceResponse = await request
          .post('/_create-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: ownerUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          )
          .send(
            JSON.stringify({
              data: {
                type: 'realm',
                attributes: {
                  name: 'Other Realm',
                  endpoint: `other-realm-${uuidv4()}`,
                },
              },
            }),
          );
        let otherSourceRealmURL = otherSourceResponse.body.data.id;
        await dbAdapter.execute(`
          INSERT INTO realm_user_permissions (realm_url, username, read, write, realm_owner)
          VALUES ('${otherSourceRealmURL}', '*', true, true, true)
        `);

        let publish = (sourceRealmURL: string) =>
          request
            .post('/_publish-realm')
            .set('Accept', 'application/vnd.api+json')
            .set('Content-Type', 'application/json')
            .set(
              'Authorization',
              `Bearer ${createRealmServerJWT(
                { user: ownerUserId, sessionRoom: 'session-room-test' },
                realmSecretSeed,
              )}`,
            )
            .send(
              JSON.stringify({
                sourceRealmURL,
                publishedRealmURL: 'http://shared-site.localhost:4445/',
              }),
            );

        let first = await publish(sourceRealmUrlString);
        assert.strictEqual(first.status, 202, 'first publish is accepted');

        let second = await publish(otherSourceRealmURL);
        assert.strictEqual(second.status, 409, 'HTTP 409 status');
        assert.ok(
          second.text.includes('is already published from another realm'),
          'error explains the URL is taken',
        );

        let rows = (await dbAdapter.execute(
          `SELECT source_url FROM realm_registry WHERE kind = 'published' AND url = 'http://shared-site.localhost:4445/'`,
        )) as { source_url: string }[];
        assert.deepEqual(
          rows.map((row) => row.source_url),
          [sourceRealmUrlString],
          'the publication still belongs to the first source realm',
        );
      });

      test('POST /_publish-realm can publish realm successfully', async function (assert) {
        let response = await request
          .post('/_publish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: ownerUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          )
          .send(
            JSON.stringify({
              sourceRealmURL: sourceRealmUrlString,
              publishedRealmURL: 'http://testuser.localhost:4445/test-realm/',
            }),
          );

        assert.strictEqual(response.status, 202, 'HTTP 202 status');
        assert.strictEqual(response.body.data.type, 'published_realm');
        assert.ok(response.body.data.id, 'published realm has an ID');
        assert.strictEqual(
          response.body.data.attributes.sourceRealmURL,
          sourceRealmUrlString,
          'source realm URL is correct',
        );
        assert.ok(
          response.body.data.attributes.publishedRealmURL,
          'published realm URL is present',
        );
        assert.ok(
          response.body.data.attributes.lastPublishedAt,
          'last published at timestamp is present',
        );
        assert.strictEqual(
          response.body.data.attributes.status,
          'pending',
          'status is pending — client should poll _readiness-check',
        );
        assert.strictEqual(
          response.headers['location'],
          `${response.body.data.attributes.publishedRealmURL}_readiness-check?awaitPrerenderHtml=true`,
          'Location points at the readiness-check status monitor for the 202, gated on the published HTML being rendered',
        );
        assert.ok(
          response.headers['retry-after'],
          'Retry-After hints the readiness poll interval',
        );

        // Phase 3: publish only writes registry + NOTIFY + enqueues
        // an indexing job. Drive a reconcile pass to mount the new
        // published realm, then wait for the from-scratch-index job
        // to populate boxel_index before asserting on it below.
        let publishedRealmURLEarly =
          response.body.data.attributes.publishedRealmURL;
        await testRealmServer.testingOnlyReconcile();
        await waitUntil(
          async () => {
            let rows = await dbAdapter.execute(
              `SELECT 1 FROM boxel_index WHERE realm_url = $1 LIMIT 1`,
              { bind: [publishedRealmURLEarly] },
            );
            return rows.length > 0 ? rows : undefined;
          },
          {
            timeout: 30_000,
            interval: 100,
            timeoutMessage:
              'boxel_index entries for published realm did not appear',
          },
        );

        // Verify that the correct directory within _published was created
        let publishedRealmId = response.body.data.id;
        let publishedDir = join(dir.name, 'realm_server_3', '_published');
        let publishedRealmPath = join(publishedDir, publishedRealmId);

        assert.ok(existsSync(publishedDir), '_published directory exists');
        assert.ok(
          existsSync(publishedRealmPath),
          'published realm directory exists',
        );
        assert.ok(
          existsSync(join(publishedRealmPath, 'index.json')),
          'published realm has index.json',
        );

        // CS-10053: publishable is in realm_metadata, not the sidecar.
        let publishedRealmURL = response.body.data.attributes.publishedRealmURL;
        let metaRows = (await dbAdapter.execute(
          `SELECT publishable FROM realm_metadata WHERE url = '${publishedRealmURL}'`,
        )) as { publishable: boolean | null }[];
        assert.deepEqual(
          metaRows,
          [{ publishable: false }],
          'realm_metadata for published realm has publishable: false',
        );

        // Verify that boxel_index entries exist for the published realm
        let indexResults = await dbAdapter.execute(
          `SELECT * FROM boxel_index WHERE realm_url = '${publishedRealmURL}'`,
        );
        assert.ok(
          indexResults.length > 0,
          'boxel_index should contain entries for published realm',
        );
        assert.strictEqual(
          indexResults[0].realm_url,
          publishedRealmURL,
          'index entries should reference the published realm URL',
        );

        // Verify that head_html in the published realm references the
        // published URL, not the source realm URL (the fullIndex after
        // publish re-renders templates so og:url uses the correct URL).
        // The HTML lands on the prerendered_html channel via the
        // fire-and-forget prerender_html job, so settle that first.
        await settlePrerenderHtmlJobs(dbAdapter, publishedRealmURL);
        let htmlResults = await dbAdapter.execute(
          `SELECT * FROM prerendered_html WHERE realm_url = '${publishedRealmURL}'`,
        );
        let instanceWithHead = htmlResults.find(
          (r) => r.type === 'instance' && r.head_html,
        );
        assert.ok(
          instanceWithHead,
          'prerendered_html should contain an instance row with head_html for the published realm',
        );
        let headHtml = (instanceWithHead as any).head_html as string;
        assert.ok(
          headHtml.includes(publishedRealmURL),
          `head_html should reference published realm URL, got: ${headHtml}`,
        );
        assert.notOk(
          headHtml.includes(sourceRealmUrlString),
          `head_html should not reference source realm URL, got: ${headHtml}`,
        );

        let catalogResponse = await request
          .get('/_catalog-realms')
          .set('Accept', 'application/vnd.api+json');

        assert.strictEqual(
          catalogResponse.status,
          200,
          'catalog realms HTTP 200 status',
        );
        let catalogRealmIds = catalogResponse.body.data.map(
          (item: { id: string }) => item.id,
        );
        assert.false(
          catalogRealmIds.includes(publishedRealmURL),
          'catalog realms should not include the published realm',
        );

        let sourceRealmPath = new URL(sourceRealmUrlString).pathname;
        let sourceRealmInfoPath = `${sourceRealmPath}_info`;

        let sourceRealmInfoResponse = await request
          .post(sourceRealmInfoPath)
          .set('X-HTTP-Method-Override', 'QUERY')
          .set('Accept', 'application/vnd.api+json');

        assert.strictEqual(
          sourceRealmInfoResponse.status,
          200,
          'source realm info HTTP 200 status',
        );
        assert.ok(
          sourceRealmInfoResponse.body.data.attributes.lastPublishedAt,
          'source realm has lastPublishedAt field',
        );

        // For source realm, lastPublishedAt should be an object
        let sourceLastPublishedAt =
          sourceRealmInfoResponse.body.data.attributes.lastPublishedAt;
        assert.strictEqual(
          typeof sourceLastPublishedAt,
          'object',
          'source realm lastPublishedAt is an object',
        );

        // Verify the object contains the published realm URL
        assert.ok(
          sourceLastPublishedAt[publishedRealmURL],
          'source realm lastPublishedAt contains published realm URL',
        );

        // Test that published realm info includes lastPublishedAt as a string
        let publishedRealmInfoResponse = await request
          .post('/test-realm/_info')
          .set('X-HTTP-Method-Override', 'QUERY')
          .set('Accept', 'application/vnd.api+json')
          .set('Host', new URL(publishedRealmURL).host)
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: ownerUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          );

        assert.strictEqual(
          publishedRealmInfoResponse.status,
          200,
          'published realm info HTTP 200 status',
        );
        assert.ok(
          publishedRealmInfoResponse.body.data.attributes.lastPublishedAt,
          'published realm has lastPublishedAt field',
        );

        // For published realm, lastPublishedAt should be a string
        let publishedLastPublishedAt =
          publishedRealmInfoResponse.body.data.attributes.lastPublishedAt;
        assert.strictEqual(
          typeof publishedLastPublishedAt,
          'string',
          'published realm lastPublishedAt is a string',
        );

        // Verify the timestamp matches what was returned from the publish response
        assert.strictEqual(
          publishedLastPublishedAt,
          response.body.data.attributes.lastPublishedAt,
          'published realm lastPublishedAt matches publish response timestamp',
        );
      });

      // A published realm lives on a different domain than the server
      // that hosts it (here the published realm is on
      // testuser.localhost:4445 while the server's own URL is
      // 127.0.0.1:4445). The grafana reindex handler gates on registry
      // membership rather than the server's origin, so a hosted realm on
      // any domain — published ones included — can be reindexed.
      test('can reindex a published realm via grafana endpoint even though it is on a different domain', async function (assert) {
        let publishResponse = await request
          .post('/_publish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: ownerUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          )
          .send(
            JSON.stringify({
              sourceRealmURL: sourceRealmUrlString,
              publishedRealmURL: 'http://testuser.localhost:4445/test-realm/',
            }),
          );
        assert.strictEqual(publishResponse.status, 202, 'HTTP 202 status');
        let publishedRealmURL =
          publishResponse.body.data.attributes.publishedRealmURL;
        assert.notStrictEqual(
          new URL(publishedRealmURL).origin,
          new URL(testRealm2URL).origin,
          'published realm is on a different origin than the server',
        );

        // Drive a reconcile pass so the freshly-published realm is in the
        // reconciler's registry view and reindex's lookupOrMount can
        // resolve it.
        await testRealmServer.testingOnlyReconcile();
        await waitUntil(
          async () => {
            let rows = await dbAdapter.execute(
              `SELECT 1 FROM boxel_index WHERE realm_url = $1 LIMIT 1`,
              { bind: [publishedRealmURL] },
            );
            return rows.length > 0 ? rows : undefined;
          },
          {
            timeout: 30_000,
            interval: 100,
            timeoutMessage:
              'boxel_index entries for published realm did not appear',
          },
        );

        let initialJobs = (await dbAdapter.execute('select id from jobs')) as {
          id: string;
        }[];
        let initialJobIds = new Set(initialJobs.map((j) => String(j.id)));

        let reindexResponse = await request
          .post(
            `/_grafana-reindex?realm=${encodeURIComponent(publishedRealmURL)}`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(
          reindexResponse.status,
          200,
          'reindex of a cross-domain published realm succeeds',
        );

        let finalJobs = (await dbAdapter.execute(
          'select id, job_type, args from jobs',
        )) as { id: string; job_type: string; args: any }[];
        let newJobs = finalJobs.filter((j) => !initialJobIds.has(String(j.id)));
        let reindexJob = newJobs.find(
          (j) =>
            j.job_type === 'from-scratch-index' &&
            j.args?.realmURL === publishedRealmURL,
        );
        assert.ok(
          reindexJob,
          'a from-scratch-index job was enqueued for the published realm',
        );
      });

      test('publishing a realm with the default Workspace index writes includePrerenderedDefaultRealmIndex into the published realm.json', async function (assert) {
        let response = await request
          .post('/_publish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: ownerUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          )
          .send(
            JSON.stringify({
              sourceRealmURL: sourceRealmUrlString,
              publishedRealmURL:
                'http://testuser.localhost:4445/workspace-default/',
            }),
          );
        assert.strictEqual(response.status, 202, 'HTTP 202 status');

        let publishedRealmId = response.body.data.id;
        let publishedDir = join(dir.name, 'realm_server_3', '_published');
        let publishedRealmConfigPath = join(
          publishedDir,
          publishedRealmId,
          'realm.json',
        );
        assert.ok(
          existsSync(publishedRealmConfigPath),
          'published realm.json exists on disk',
        );
        let publishedRealmConfig = readJsonSync(publishedRealmConfigPath) as {
          data?: {
            attributes?: { includePrerenderedDefaultRealmIndex?: boolean };
          };
        };
        assert.true(
          publishedRealmConfig?.data?.attributes
            ?.includePrerenderedDefaultRealmIndex,
          'published realm.json carries includePrerenderedDefaultRealmIndex: true after publish',
        );
      });

      test('publishing a realm whose index.json is a bespoke card leaves the published realm.json untouched', async function (assert) {
        let sourceRealmPath = new URL(sourceRealmUrlString).pathname;

        // Replace the source realm's default index with a bespoke
        // CardDef-adopting index (neither CardsGrid nor Workspace) so the
        // publish handler should NOT set the opt-in flag.
        let customIndexResponse = await request
          .post(`${sourceRealmPath}index.json`)
          .set('Accept', 'application/vnd.card+source')
          .send(
            JSON.stringify({
              data: {
                type: 'card',
                attributes: {},
                meta: {
                  adoptsFrom: {
                    module: '@cardstack/base/card-api',
                    name: 'CardDef',
                  },
                },
              },
            }),
          );
        assert.strictEqual(
          customIndexResponse.status,
          204,
          'bespoke non-default index.json can be written',
        );

        let response = await request
          .post('/_publish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: ownerUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          )
          .send(
            JSON.stringify({
              sourceRealmURL: sourceRealmUrlString,
              publishedRealmURL: 'http://testuser.localhost:4445/custom-index/',
            }),
          );
        assert.strictEqual(response.status, 202, 'HTTP 202 status');

        let publishedRealmId = response.body.data.id;
        let publishedDir = join(dir.name, 'realm_server_3', '_published');
        let publishedRealmConfigPath = join(
          publishedDir,
          publishedRealmId,
          'realm.json',
        );
        assert.ok(
          existsSync(publishedRealmConfigPath),
          'published realm.json exists on disk',
        );
        let publishedRealmConfig = readJsonSync(publishedRealmConfigPath) as {
          data?: {
            attributes?: { includePrerenderedDefaultRealmIndex?: boolean };
          };
        };
        assert.notStrictEqual(
          publishedRealmConfig?.data?.attributes
            ?.includePrerenderedDefaultRealmIndex,
          true,
          'published realm.json does NOT carry includePrerenderedDefaultRealmIndex when the source index is a bespoke, non-default card',
        );
      });

      test('publishing a realm whose index adopts the legacy CardsGrid card writes includePrerenderedDefaultRealmIndex into the published realm.json', async function (assert) {
        let sourceRealmPath = new URL(sourceRealmUrlString).pathname;

        // Workspace is the default index now, so point this realm's index at
        // the legacy CardsGrid card explicitly — it is still recognized as a
        // default index alongside Workspace.
        let cardsGridIndexResponse = await request
          .post(`${sourceRealmPath}index.json`)
          .set('Accept', 'application/vnd.card+source')
          .send(
            JSON.stringify({
              data: {
                type: 'card',
                attributes: {},
                meta: {
                  adoptsFrom: {
                    module: '@cardstack/base/cards-grid',
                    name: 'CardsGrid',
                  },
                },
              },
            }),
          );
        assert.strictEqual(
          cardsGridIndexResponse.status,
          204,
          'CardsGrid index.json can be written',
        );

        let response = await request
          .post('/_publish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: ownerUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          )
          .send(
            JSON.stringify({
              sourceRealmURL: sourceRealmUrlString,
              publishedRealmURL:
                'http://testuser.localhost:4445/cards-grid-legacy/',
            }),
          );
        assert.strictEqual(response.status, 202, 'HTTP 202 status');

        let publishedRealmId = response.body.data.id;
        let publishedDir = join(dir.name, 'realm_server_3', '_published');
        let publishedRealmConfigPath = join(
          publishedDir,
          publishedRealmId,
          'realm.json',
        );
        assert.ok(
          existsSync(publishedRealmConfigPath),
          'published realm.json exists on disk',
        );
        let publishedRealmConfig = readJsonSync(publishedRealmConfigPath) as {
          data?: {
            attributes?: { includePrerenderedDefaultRealmIndex?: boolean };
          };
        };
        assert.true(
          publishedRealmConfig?.data?.attributes
            ?.includePrerenderedDefaultRealmIndex,
          'published realm.json carries includePrerenderedDefaultRealmIndex: true for a CardsGrid index',
        );
      });

      test('POST /_publish-realm serves cached module entries for published realm URLs', async function (assert) {
        let requestedPublishedRealmURL = 'http://localhost:4445/test-realm/';
        let sourceRealmPath = new URL(sourceRealmUrlString).pathname;

        let linkedCardModuleResponse = await request
          .post(`${sourceRealmPath}linked-card.gts`)
          .set('Accept', 'application/vnd.card+source').send(`
            import { CardDef } from "@cardstack/base/card-api";
            import { linkedCardTitle } from "./linked-card-title";

            export const _linkedCardTitle = linkedCardTitle;

            export class LinkedCard extends CardDef {}
          `);
        assert.strictEqual(
          linkedCardModuleResponse.status,
          204,
          'source linked-card module can be written',
        );

        let linkedCardDepResponse = await request
          .post(`${sourceRealmPath}linked-card-title.ts`)
          .set('Accept', 'application/vnd.card+source')
          .send(`export const linkedCardTitle = "linked-card-title";`);
        assert.strictEqual(
          linkedCardDepResponse.status,
          204,
          'source linked-card dependency module can be written',
        );

        let linkedCardInstanceResponse = await request
          .post(`${sourceRealmPath}linked-card.json`)
          .set('Accept', 'application/vnd.card+source')
          .send(
            JSON.stringify({
              data: {
                type: 'card',
                id: `${sourceRealmUrlString}linked-card`,
                attributes: {},
                meta: {
                  adoptsFrom: {
                    module: './linked-card',
                    name: 'LinkedCard',
                  },
                },
              },
            }),
          );
        assert.strictEqual(
          linkedCardInstanceResponse.status,
          204,
          'source linked-card instance can be written',
        );

        let publishResponse = await request
          .post('/_publish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: ownerUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          )
          .send(
            JSON.stringify({
              sourceRealmURL: sourceRealmUrlString,
              publishedRealmURL: requestedPublishedRealmURL,
            }),
          );

        assert.strictEqual(publishResponse.status, 202, 'HTTP 202 status');
        let publishedRealmURL =
          publishResponse.body.data.attributes.publishedRealmURL;
        let publishedRealmPath = new URL(publishedRealmURL).pathname;
        let publishedRealmHost = new URL(publishedRealmURL).host;
        let publishedModuleAlias = `${publishedRealmURL}linked-card`;

        let publishedCardResponse = await waitUntil(
          async () => {
            let response = await request
              .get(`${publishedRealmPath}linked-card`)
              .set('Accept', 'application/vnd.card+json')
              .set('Host', publishedRealmHost);
            return response.status === 200 ? response : undefined;
          },
          {
            // This can be slow in CI because the first published lookup may
            // need to prerender and populate module cache rows.
            timeout: 30_000,
            interval: 200,
            timeoutMessage:
              'published linked-card card did not become readable',
          },
        );
        assert.strictEqual(publishedCardResponse?.status, 200);

        let cachedModuleEntry = await waitUntil(
          async () => {
            let rows = (await dbAdapter.execute(
              `SELECT url, file_alias, deps, resolved_realm_url
               FROM modules
               WHERE file_alias = $1
                 AND resolved_realm_url = $2`,
              {
                bind: [publishedModuleAlias, publishedRealmURL],
                coerceTypes: { deps: 'JSON' },
              },
            )) as {
              url: string;
              file_alias: string | null;
              deps: string[] | string | null;
              resolved_realm_url: string | null;
            }[];
            return rows[0];
          },
          {
            timeout: 30_000,
            interval: 200,
            timeoutMessage:
              'module cache entry for published linked-card was not created',
          },
        );

        assert.ok(cachedModuleEntry, 'published module cache entry is created');
        assert.strictEqual(
          cachedModuleEntry.url,
          `${publishedModuleAlias}.gts`,
          'cached module URL uses published realm URL',
        );
        assert.strictEqual(
          cachedModuleEntry.file_alias,
          publishedModuleAlias,
          'cached module file_alias uses published realm URL',
        );
        assert.strictEqual(
          cachedModuleEntry.resolved_realm_url,
          publishedRealmURL,
          'cached module resolved realm URL is the published realm',
        );
        let moduleDeps = cachedModuleEntry.deps;
        assert.ok(Array.isArray(moduleDeps), 'cached module deps are an array');
        assert.ok(
          moduleDeps?.includes(`${publishedRealmURL}linked-card-title`),
          'cached module deps include published local dependency',
        );
      });

      test('a proxied (https) request for an extensionless module URL that collides with a same-named instance is served the module, not the published HTML page', async function (assert) {
        // Repro of the published-realm "Unexpected token (1:0)" failure.
        //
        // A card whose instance and definition module share a base name
        // (home.json adopts ./home, defined in home.gts) collides on the
        // extensionless URL `.../home`. On a published realm that URL also
        // addresses the website page, so serveIndex has to decide between
        // serving the module and serving the page. It keeps the page only
        // when no same-named module exists — but that probe resolves the
        // request against the realm's registered protocol.
        //
        // Behind a TLS-terminating proxy (the load balancer in front of
        // staging/prod) the realm is registered https while the proxied
        // request reaches the server as http + `x-forwarded-proto: https`.
        // If serveIndex reads the raw connection protocol instead of the
        // forwarded one it builds an http URL for an https realm, the module
        // probe throws on the mismatch, and the host loader is handed the
        // HTML page — which it then fails to parse as JS.
        //
        // We reproduce that here by sending `x-forwarded-proto: https` over a
        // plain-http supertest connection against an https-published realm,
        // and by waiting on boxel_index (rather than reading the card) so the
        // module cache stays cold and the protocol-sensitive probe is the
        // deciding factor.
        let publishedRealmURL = 'https://collide.localhost:4445/test-realm/';
        let sourceRealmPath = new URL(sourceRealmUrlString).pathname;

        let moduleResponse = await request
          .post(`${sourceRealmPath}home.gts`)
          .set('Accept', 'application/vnd.card+source').send(`
            import { CardDef } from "@cardstack/base/card-api";
            export class Home extends CardDef {
              static displayName = "Home";
            }
          `);
        assert.strictEqual(
          moduleResponse.status,
          204,
          'source home module written',
        );

        let instanceResponse = await request
          .post(`${sourceRealmPath}home.json`)
          .set('Accept', 'application/vnd.card+source')
          .send(
            JSON.stringify({
              data: {
                type: 'card',
                attributes: {},
                meta: { adoptsFrom: { module: './home', name: 'Home' } },
              },
            }),
          );
        assert.strictEqual(
          instanceResponse.status,
          204,
          'source home instance written',
        );

        let publishResponse = await request
          .post('/_publish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: ownerUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          )
          .send(
            JSON.stringify({
              sourceRealmURL: sourceRealmUrlString,
              publishedRealmURL,
            }),
          );
        assert.strictEqual(publishResponse.status, 202, 'HTTP 202 status');

        let resolvedPublishedRealmURL =
          publishResponse.body.data.attributes.publishedRealmURL;
        let publishedRealmPath = new URL(resolvedPublishedRealmURL).pathname;
        let publishedRealmHost = new URL(resolvedPublishedRealmURL).host;

        // Mount the freshly-published realm, then wait for BOTH the module
        // file row AND the same-named instance row to be indexed, WITHOUT
        // reading the card (a card read would warm the module cache and mask
        // the bug). Both are required: the collision only triggers when the
        // instance row is present so isIndexedCardInstance takes the
        // instance-alias path and reaches the protocol-sensitive module
        // probe. The indexer visits home.json after home.gts, so fetching as
        // soon as only home.gts exists would let the request fall through to
        // normal module serving and pass even when the collision logic is
        // still broken.
        await testRealmServer.testingOnlyReconcile();
        await waitUntil(
          async () => {
            let rows = (await dbAdapter.execute(
              `SELECT
                 bool_or(url = $2) AS has_module,
                 bool_or(type = 'instance' AND url = $3) AS has_instance
               FROM boxel_index
               WHERE realm_url = $1`,
              {
                bind: [
                  resolvedPublishedRealmURL,
                  `${resolvedPublishedRealmURL}home.gts`,
                  `${resolvedPublishedRealmURL}home.json`,
                ],
              },
            )) as {
              has_module: boolean | null;
              has_instance: boolean | null;
            }[];
            return rows[0]?.has_module && rows[0]?.has_instance
              ? rows
              : undefined;
          },
          {
            timeout: 30_000,
            interval: 200,
            timeoutMessage:
              'published home module and instance were not both indexed',
          },
        );

        // The host loader's module fetch as it arrives behind the proxy:
        // http connection, `x-forwarded-proto: https`, against the
        // https-registered published realm.
        let moduleFetch = await request
          .get(`${publishedRealmPath}home`)
          .set('Accept', '*/*')
          .set('X-Forwarded-Proto', 'https')
          .set('Host', publishedRealmHost);

        assert.strictEqual(moduleFetch.status, 200, 'module fetch is 200');
        assert.notOk(
          /text\/html/.test(moduleFetch.headers['content-type'] ?? ''),
          `extensionless module URL must not be served as HTML (got ${moduleFetch.headers['content-type']})`,
        );
        assert.ok(
          /javascript/.test(moduleFetch.headers['content-type'] ?? ''),
          'extensionless module URL is served as JavaScript',
        );
        assert.ok(
          moduleFetch.text.includes('Home'),
          'served body is the module source, exporting Home',
        );
      });

      test('POST /_publish-realm can republish realm with updated timestamp', async function (assert) {
        // First publish
        let firstResponse = await request
          .post('/_publish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: ownerUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          )
          .send(
            JSON.stringify({
              sourceRealmURL: sourceRealmUrlString,
              publishedRealmURL: 'http://testuser.localhost:4445/test-realm/',
            }),
          );

        assert.strictEqual(firstResponse.status, 202, 'First publish succeeds');
        let firstTimestamp = firstResponse.body.data.attributes.lastPublishedAt;

        // Wait a bit to ensure timestamp difference
        await new Promise((resolve) => setTimeout(resolve, 10));

        // Republish
        let secondResponse = await request
          .post('/_publish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: ownerUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          )
          .send(
            JSON.stringify({
              sourceRealmURL: sourceRealmUrlString,
              publishedRealmURL: 'http://testuser.localhost:4445/test-realm/',
            }),
          );

        assert.strictEqual(secondResponse.status, 202, 'Republish succeeds');
        assert.strictEqual(
          secondResponse.body.data.id,
          firstResponse.body.data.id,
          'Same published realm ID',
        );
        assert.strictEqual(
          secondResponse.body.data.attributes.publishedRealmURL,
          firstResponse.body.data.attributes.publishedRealmURL,
          'Same published realm URL',
        );
        assert.notEqual(
          secondResponse.body.data.attributes.lastPublishedAt,
          firstTimestamp,
          'Timestamp is updated on republish',
        );

        // CS-10053: publishable lives in realm_metadata.
        let publishedRealmURL =
          secondResponse.body.data.attributes.publishedRealmURL;
        let metaRows = (await dbAdapter.execute(
          `SELECT publishable FROM realm_metadata WHERE url = '${publishedRealmURL}'`,
        )) as { publishable: boolean | null }[];
        assert.deepEqual(
          metaRows,
          [{ publishable: false }],
          'realm_metadata for republished realm has publishable: false',
        );
      });

      test('republishing removes files that were deleted from the source realm', async function (assert) {
        let sourceRealmURL = new URL(sourceRealmUrlString);
        let sourceRealmFsPath = join(
          dir.name,
          'realm_server_3',
          ...sourceRealmURL.pathname.split('/').filter(Boolean),
        );

        // Write a file directly to the source realm filesystem
        writeJsonSync(join(sourceRealmFsPath, 'ephemeral-card.json'), {
          data: {
            type: 'card',
            id: `${sourceRealmUrlString}ephemeral-card`,
            attributes: {
              title: 'Ephemeral Card',
            },
            meta: {
              adoptsFrom: {
                module: '@cardstack/base/card-api',
                name: 'CardDef',
              },
            },
          },
        });

        // First publish
        let firstPublishResponse = await request
          .post('/_publish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: ownerUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          )
          .send(
            JSON.stringify({
              sourceRealmURL: sourceRealmUrlString,
              publishedRealmURL: 'http://testuser.localhost:4445/test-realm/',
            }),
          );

        assert.strictEqual(
          firstPublishResponse.status,
          202,
          'First publish succeeds',
        );

        let publishedRealmId = firstPublishResponse.body.data.id;
        let publishedDir = join(dir.name, 'realm_server_3', '_published');
        let publishedRealmPath = join(publishedDir, publishedRealmId);

        // Verify the file exists in the published realm on disk
        assert.ok(
          existsSync(join(publishedRealmPath, 'ephemeral-card.json')),
          'ephemeral-card.json exists in published realm after first publish',
        );

        // Compiled text the published realm holds for a file the republish
        // drops, and for one it keeps.
        let publishedRealmURL = 'http://testuser.localhost:4445/test-realm/';
        for (let path of ['ephemeral-card.json', 'realm.json']) {
          await dbAdapter.execute(
            `INSERT INTO module_transpile_cache (realm_url, canonical_path, body) VALUES ($1, $2, 'compiled') ON CONFLICT DO NOTHING`,
            { bind: [publishedRealmURL, `${publishedRealmURL}${path}`] },
          );
        }

        // Delete the file from the source realm filesystem
        removeSync(join(sourceRealmFsPath, 'ephemeral-card.json'));
        assert.notOk(
          existsSync(join(sourceRealmFsPath, 'ephemeral-card.json')),
          'ephemeral-card.json is removed from source realm',
        );

        // Republish
        let republishResponse = await request
          .post('/_publish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: ownerUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          )
          .send(
            JSON.stringify({
              sourceRealmURL: sourceRealmUrlString,
              publishedRealmURL: 'http://testuser.localhost:4445/test-realm/',
            }),
          );

        assert.strictEqual(republishResponse.status, 202, 'Republish succeeds');

        // Verify the file no longer exists on disk in the published realm
        assert.notOk(
          existsSync(join(publishedRealmPath, 'ephemeral-card.json')),
          'ephemeral-card.json should not exist in published realm after republish',
        );
        let transpiled = (
          await dbAdapter.execute(
            `SELECT canonical_path FROM module_transpile_cache WHERE realm_url = $1 AND canonical_path IN ($2, $3)`,
            {
              bind: [
                publishedRealmURL,
                `${publishedRealmURL}ephemeral-card.json`,
                `${publishedRealmURL}realm.json`,
              ],
            },
          )
        ).map(({ canonical_path }) => canonical_path);
        assert.deepEqual(
          transpiled,
          [`${publishedRealmURL}realm.json`],
          'module_transpile_cache drops the row of the removed file and keeps the other',
        );
      });

      // CS-11043 regression. The production failure mode was:
      // republish completes (status 202), but the reindex it kicks off
      // serves PRE-swap source bytes out of the realm-server's
      // per-Realm #sourceCache, producing a fresh boxel_index row whose
      // head_html / isolated_html reflects the OLD card. Until the
      // file-watcher catches up (potentially many hours later in
      // production), the published URL keeps serving stale HTML.
      //
      // The fix (handle-publish-realm calling Realm.clearLocalSourceCaches()
      // before enqueueing the reindex) is verified end-to-end by the
      // matrix Playwright test, but the data-layer invariant is faster
      // to assert here: after republish, the boxel_index row for the
      // published instance reflects the NEW title, not the initial.
      test('republishing reflects updated source content in boxel_index (CS-11043)', async function (assert) {
        let sourceRealmURL = new URL(sourceRealmUrlString);
        let sourceRealmFsPath = join(
          dir.name,
          'realm_server_3',
          ...sourceRealmURL.pathname.split('/').filter(Boolean),
        );
        let publishedRealmURL = 'http://testuser.localhost:4445/test-realm/';
        let cardFilename = 'sentinel-card.json';
        let initialName = `sentinel-initial-${uuidv4()}`;
        let updatedName = `sentinel-updated-${uuidv4()}`;
        // cardInfo.name feeds the computed cardTitle field on CardDef,
        // which is what shows up in search_doc / head_html. Plain
        // `attributes.title` is not a CardDef field and would be
        // silently dropped during serialization.
        let buildCardJson = (name: string) => ({
          data: {
            type: 'card',
            id: `${sourceRealmUrlString}sentinel-card`,
            attributes: { cardInfo: { name } },
            meta: {
              adoptsFrom: {
                module: '@cardstack/base/card-api',
                name: 'CardDef',
              },
            },
          },
        });

        writeJsonSync(
          join(sourceRealmFsPath, cardFilename),
          buildCardJson(initialName),
        );

        let publishHeaders = {
          Authorization: `Bearer ${createRealmServerJWT(
            { user: ownerUserId, sessionRoom: 'session-room-test' },
            realmSecretSeed,
          )}`,
        };
        let publishBody = JSON.stringify({
          sourceRealmURL: sourceRealmUrlString,
          publishedRealmURL,
        });

        let firstResponse = await request
          .post('/_publish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set('Authorization', publishHeaders.Authorization)
          .send(publishBody);
        assert.strictEqual(firstResponse.status, 202, 'first publish accepted');

        // The publish handler upserts the registry row asynchronously
        // and enqueues a from-scratch index — drive a reconcile so the
        // realm-server picks up the new published realm before we wait
        // on boxel_index. search_doc is jsonb; cast to text and use a
        // substring match so we don't have to encode the exact JSON
        // path (cardInfo.name vs the computed cardTitle).
        await testRealmServer.testingOnlyReconcile();
        await waitUntil(
          async () => {
            let rows = await dbAdapter.execute(
              `SELECT 1 FROM boxel_index
                 WHERE realm_url = $1
                   AND type = 'instance'
                   AND search_doc::text LIKE '%' || $2 || '%'
                 LIMIT 1`,
              { bind: [publishedRealmURL, initialName] },
            );
            return rows.length > 0 ? rows : undefined;
          },
          {
            timeout: 30_000,
            interval: 100,
            timeoutMessage:
              'initial sentinel never appeared in boxel_index.search_doc for published realm',
          },
        );

        // Rewrite the source instance with a fresh sentinel string.
        // After republish, boxel_index for the published realm must
        // reflect updatedName (and the cached initialName row must be
        // gone). If the realm-server's #sourceCache is not invalidated
        // before the reindex, the reindex re-reads the OLD bytes and
        // the assertion below times out, exactly as the production bug
        // would have it.
        writeJsonSync(
          join(sourceRealmFsPath, cardFilename),
          buildCardJson(updatedName),
        );

        let secondResponse = await request
          .post('/_publish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set('Authorization', publishHeaders.Authorization)
          .send(publishBody);
        assert.strictEqual(secondResponse.status, 202, 'republish accepted');

        await testRealmServer.testingOnlyReconcile();
        await waitUntil(
          async () => {
            let rows = await dbAdapter.execute(
              `SELECT 1 FROM boxel_index
                 WHERE realm_url = $1
                   AND type = 'instance'
                   AND search_doc::text LIKE '%' || $2 || '%'
                 LIMIT 1`,
              { bind: [publishedRealmURL, updatedName] },
            );
            return rows.length > 0 ? rows : undefined;
          },
          {
            timeout: 30_000,
            interval: 100,
            timeoutMessage:
              'updated sentinel never appeared in boxel_index.search_doc for published realm — republish served pre-swap source bytes (CS-11043)',
          },
        );

        // Belt-and-suspenders: the row that previously held the
        // initial sentinel should no longer reference it.
        let staleRows = await dbAdapter.execute(
          `SELECT 1 FROM boxel_index
             WHERE realm_url = $1
               AND type = 'instance'
               AND search_doc::text LIKE '%' || $2 || '%'`,
          { bind: [publishedRealmURL, initialName] },
        );
        assert.strictEqual(
          staleRows.length,
          0,
          'no boxel_index instance rows still reference the initial sentinel after republish',
        );
      });

      // CS-11362. A republish that lands on an instance which does not have
      // the realm mounted — after a restart, or when the load balancer routes
      // the publish to a cold replica — must still gate _readiness-check on the
      // reindex of the swapped files. The realm already has index rows, so
      // Realm.#startup skips a from-scratch index and #startedUp resolves
      // immediately; the durability reindex job is not in this Realm's
      // indexing() deferreds. So readiness could return 200 before the
      // clearLastModified reindex lands, letting the host open stale content.
      // Unlike the test above (which waits on boxel_index and would pass even
      // with that bug, since the durability job is eventually consistent), this
      // asserts the gating invariant: once readiness reports ready, the
      // published index already reflects the updated source.
      test('a cold republish does not report ready before the swapped files are reindexed (CS-11362)', async function (assert) {
        // QUnit arms one timeout per test promise, from `test.timeout` or the
        // suite-wide `QUnit.config.testTimeout`, at the moment that promise is
        // awaited. The readiness poll below declares a budget larger than the
        // suite-wide one, so without raising it here the poll can never reach
        // its own deadline and its message can never be the one a failure
        // reports. Sized to clear that poll plus the republish work ahead of
        // it.
        assert.timeout(300_000);
        let sourceRealmURL = new URL(sourceRealmUrlString);
        let sourceRealmFsPath = join(
          dir.name,
          'realm_server_3',
          ...sourceRealmURL.pathname.split('/').filter(Boolean),
        );
        let publishedRealmURL = 'http://testuser.localhost:4445/test-realm/';
        let publishedRealmHost = new URL(publishedRealmURL).host;
        let publishedRealmPath = new URL(publishedRealmURL).pathname;
        let cardFilename = 'sentinel-card.json';
        let initialName = `sentinel-initial-${uuidv4()}`;
        let updatedName = `sentinel-updated-${uuidv4()}`;
        let buildCardJson = (name: string) => ({
          data: {
            type: 'card',
            id: `${sourceRealmUrlString}sentinel-card`,
            attributes: { cardInfo: { name } },
            meta: {
              adoptsFrom: {
                module: '@cardstack/base/card-api',
                name: 'CardDef',
              },
            },
          },
        });
        let auth = `Bearer ${createRealmServerJWT(
          { user: ownerUserId, sessionRoom: 'session-room-test' },
          realmSecretSeed,
        )}`;
        let publishBody = JSON.stringify({
          sourceRealmURL: sourceRealmUrlString,
          publishedRealmURL,
        });
        let publishedSearchDocMatches = async (name: string) =>
          (
            await dbAdapter.execute(
              `SELECT 1 FROM boxel_index
                 WHERE realm_url = $1
                   AND type = 'instance'
                   AND search_doc::text LIKE '%' || $2 || '%'
                 LIMIT 1`,
              { bind: [publishedRealmURL, name] },
            )
          ).length > 0;

        // First publish with the initial sentinel; wait for it to be indexed.
        writeJsonSync(
          join(sourceRealmFsPath, cardFilename),
          buildCardJson(initialName),
        );
        let firstResponse = await request
          .post('/_publish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set('Authorization', auth)
          .send(publishBody);
        assert.strictEqual(firstResponse.status, 202, 'first publish accepted');
        await testRealmServer.testingOnlyReconcile();
        await waitUntil(
          async () =>
            (await publishedSearchDocMatches(initialName)) ? true : undefined,
          {
            timeout: 30_000,
            interval: 100,
            timeoutMessage:
              'initial sentinel never indexed for published realm',
          },
        );

        // Simulate a cold instance: fully drop the published realm from this
        // process's in-memory view — realms[], reconciler.mounted, AND the
        // virtualNetwork handle — leaving only the registry row + boxel_index,
        // the post-restart / cold-target state in which the republish handler
        // must mount-and-reindex. Unmounting from virtualNetwork matters: the
        // readiness check is routed through virtualNetwork.handle, so a stale
        // handle would answer it from the old, already-started Realm and the
        // gating this test asserts would be bypassed.
        let mountedPublishedRealm = testRealmServer.testingOnlyRealms.find(
          (realm) => realm.url === publishedRealmURL,
        );
        if (mountedPublishedRealm) {
          virtualNetwork.unmount(mountedPublishedRealm.handle);
        }
        testRealmServer.testingOnlyEvictRealmFromRealmsList(publishedRealmURL);

        // Republish with changed source content.
        writeJsonSync(
          join(sourceRealmFsPath, cardFilename),
          buildCardJson(updatedName),
        );
        let secondResponse = await request
          .post('/_publish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set('Authorization', auth)
          .send(publishBody);
        assert.strictEqual(
          secondResponse.status,
          202,
          'cold republish accepted',
        );

        // _readiness-check gates on the in-flight reindex, so by the time it
        // reports ready the published index already reflects the update. Poll
        // for that rather than asking once: readiness bounds how long it holds
        // a single request and answers 503 with `Retry-After` once the budget
        // is spent, so a reindex longer than the budget takes more than one
        // request to observe. (The route only matches the RealmInfo mime, so
        // set Accept accordingly.)
        assert.true(
          await waitUntil(
            async () =>
              (
                await request
                  .get(`${publishedRealmPath}_readiness-check`)
                  .set('Host', publishedRealmHost)
                  .set('Accept', 'application/vnd.api+json')
              ).status === 200,
            {
              timeout: 120_000,
              interval: 1000,
              timeoutMessage:
                'republished realm never passed its readiness check',
            },
          ),
          'readiness check reports ready',
        );

        assert.true(
          await publishedSearchDocMatches(updatedName),
          'published index reflects the updated sentinel once readiness reports ready',
        );
        assert.false(
          await publishedSearchDocMatches(initialName),
          'published index no longer references the initial sentinel once readiness reports ready',
        );
      });

      module('republishing a realm', function (hooks) {
        let publishedRealmURL = 'http://testuser.localhost:4445/test-realm/';
        let sourceRealmFsPath: string;
        let publish: () => Promise<void>;
        let readCardRow: (
          name: string,
        ) => Promise<{ indexedAt: string; renderedAt: string; head: string }>;
        let cardJson = (name: string) => ({
          data: {
            type: 'card',
            attributes: { cardInfo: { name } },
            meta: {
              adoptsFrom: {
                module: '@cardstack/base/card-api',
                name: 'CardDef',
              },
            },
          },
        });
        // The realm server runs in this process, so this is the moment its
        // publish handler compares a realm's last publish against.
        let processStartedAt = () => Date.now() - process.uptime() * 1000;
        // Card files written before the server process started, so their
        // mtimes are not in the second a publish starts its copy (see
        // touchFilesModifiedSince in the publish handler).
        let writeCard = (
          fileName: string,
          name: string,
          mtime = new Date(processStartedAt() - 60_000),
        ) => {
          let path = join(sourceRealmFsPath, fileName);
          writeJsonSync(path, cardJson(name));
          utimesSync(path, mtime, mtime);
        };
        let lastPublishedAt = async () => {
          let [row] = (await dbAdapter.execute(
            `SELECT last_published_at FROM realm_registry WHERE url = $1`,
            { bind: [publishedRealmURL] },
          )) as { last_published_at: string }[];
          return Number(row.last_published_at);
        };

        hooks.beforeEach(async function () {
          let sourceRealmURL = new URL(sourceRealmUrlString);
          sourceRealmFsPath = join(
            dir.name,
            'realm_server_3',
            ...sourceRealmURL.pathname.split('/').filter(Boolean),
          );
          let auth = `Bearer ${createRealmServerJWT(
            { user: ownerUserId, sessionRoom: 'session-room-test' },
            realmSecretSeed,
          )}`;
          publish = async () => {
            let response = await request
              .post('/_publish-realm')
              .set('Accept', 'application/vnd.api+json')
              .set('Content-Type', 'application/json')
              .set('Authorization', auth)
              .send(
                JSON.stringify({
                  sourceRealmURL: sourceRealmUrlString,
                  publishedRealmURL,
                }),
              );
            if (response.status !== 202) {
              throw new Error(`publish failed with status ${response.status}`);
            }
            await testRealmServer.testingOnlyReconcile();
            await waitUntil(
              async () =>
                (
                  await request
                    .get(
                      `${new URL(publishedRealmURL).pathname}_readiness-check?awaitPrerenderHtml=true`,
                    )
                    .set('Host', new URL(publishedRealmURL).host)
                    .set('Accept', 'application/vnd.api+json')
                ).status === 200,
              {
                timeout: 120_000,
                interval: 500,
                timeoutMessage:
                  'published realm never passed its readiness check',
              },
            );
          };
          readCardRow = async (name: string) => {
            let [row] = (await dbAdapter.execute(
              `SELECT i.indexed_at, h.rendered_at, h.head_html
                 FROM boxel_index i
                 JOIN prerendered_html h
                   ON h.url = i.url AND h.realm_url = i.realm_url AND h.type = i.type
                 WHERE i.realm_url = $1
                   AND i.type = 'instance'
                   AND i.url = $2`,
              { bind: [publishedRealmURL, `${publishedRealmURL}${name}.json`] },
            )) as {
              indexed_at: string;
              rendered_at: string;
              head_html: string | null;
            }[];
            if (!row) {
              throw new Error(
                `no index row for ${name} in the published realm`,
              );
            }
            return {
              indexedAt: String(row.indexed_at),
              renderedAt: String(row.rendered_at),
              head: row.head_html ?? '',
            };
          };
        });

        test('it renders again only the cards that changed', async function (assert) {
          assert.timeout(300_000);
          writeCard('changed-card.json', 'Changed card, first version');
          writeCard('unchanged-card.json', 'Unchanged card');
          await publish();
          let unchangedBefore = await readCardRow('unchanged-card');

          writeCard(
            'changed-card.json',
            'Changed card, second version',
            new Date(),
          );
          await publish();

          let changedAfter = await readCardRow('changed-card');
          let unchangedAfter = await readCardRow('unchanged-card');
          assert.true(
            changedAfter.head.includes('Changed card, second version'),
            'the changed card is rendered again',
          );
          assert.strictEqual(
            unchangedAfter.indexedAt,
            unchangedBefore.indexedAt,
            'the unchanged card is not indexed again',
          );
          assert.strictEqual(
            unchangedAfter.renderedAt,
            unchangedBefore.renderedAt,
            'the unchanged card is not rendered again',
          );
          assert.true(
            unchangedAfter.head.includes(
              `property="og:url" content="${publishedRealmURL}unchanged-card"`,
            ),
            `the unchanged card keeps the published URL in its head: ${unchangedAfter.head}`,
          );
        });

        test('it renders every card again when realm.json changed', async function (assert) {
          assert.timeout(300_000);
          writeCard('unchanged-card.json', 'Unchanged card');
          await publish();
          let unchangedBefore = await readCardRow('unchanged-card');

          let realmJsonPath = join(sourceRealmFsPath, 'realm.json');
          let realmConfig = readJsonSync(realmJsonPath);
          realmConfig.data.attributes.name = 'Renamed Realm';
          writeJsonSync(realmJsonPath, realmConfig);
          await publish();

          let unchangedAfter = await readCardRow('unchanged-card');
          assert.notStrictEqual(
            unchangedAfter.renderedAt,
            unchangedBefore.renderedAt,
            'the unchanged card is rendered again',
          );
        });

        test('it renders a card again that changed in the second the previous publish copied it', async function (assert) {
          assert.timeout(300_000);
          writeCard('changed-card.json', 'Changed card, first version');
          await publish();

          // The index holds the first version's mtime as the second the
          // publish started its copy, and the second version is written in
          // that same second, so both mtimes read the same in the index.
          let copySecond = Math.floor((await lastPublishedAt()) / 1000);
          await dbAdapter.execute(
            `UPDATE boxel_index SET last_modified = $1 WHERE realm_url = $2 AND url = $3`,
            {
              bind: [
                copySecond,
                publishedRealmURL,
                `${publishedRealmURL}changed-card.json`,
              ],
            },
          );
          writeCard(
            'changed-card.json',
            'Changed card, second version',
            new Date(copySecond * 1000 + 500),
          );
          await publish();

          assert.true(
            (await readCardRow('changed-card')).head.includes(
              'Changed card, second version',
            ),
            'the changed card is rendered again',
          );
        });

        test('it renders every card again when the last publish was before the server process started', async function (assert) {
          assert.timeout(300_000);
          writeCard('unchanged-card.json', 'Unchanged card');
          await publish();
          let unchangedBefore = await readCardRow('unchanged-card');

          await dbAdapter.execute(
            `UPDATE realm_registry SET last_published_at = $1 WHERE url = $2`,
            {
              bind: [Math.floor(processStartedAt()) - 1000, publishedRealmURL],
            },
          );
          await publish();

          assert.notStrictEqual(
            (await readCardRow('unchanged-card')).renderedAt,
            unchangedBefore.renderedAt,
            'the unchanged card is rendered again',
          );
        });

        test('it renders an unchanged card again when its HTML holds a render error', async function (assert) {
          assert.timeout(300_000);
          writeCard('unchanged-card.json', 'Unchanged card');
          writeCard('other-card.json', 'Other card');
          await publish();
          let otherBefore = await readCardRow('other-card');

          // A render error lands on prerendered_html only; the card's
          // boxel_index row stays clean.
          await dbAdapter.execute(
            `UPDATE prerendered_html SET error_doc = $1::jsonb WHERE realm_url = $2 AND url = $3`,
            {
              bind: [
                JSON.stringify({ message: 'planted render error' }),
                publishedRealmURL,
                `${publishedRealmURL}unchanged-card.json`,
              ],
            },
          );
          await publish();

          let [row] = (await dbAdapter.execute(
            `SELECT error_doc FROM prerendered_html WHERE realm_url = $1 AND url = $2`,
            {
              bind: [
                publishedRealmURL,
                `${publishedRealmURL}unchanged-card.json`,
              ],
            },
          )) as { error_doc: unknown }[];
          assert.strictEqual(
            row.error_doc,
            null,
            'the render error is replaced by a fresh render',
          );
          assert.strictEqual(
            (await readCardRow('other-card')).renderedAt,
            otherBefore.renderedAt,
            'a card without an error is not rendered again',
          );
        });

        test('it renders every card again when a card depends on another realm', async function (assert) {
          assert.timeout(300_000);
          let otherRealmResponse = await request
            .post('/_create-realm')
            .set('Accept', 'application/vnd.api+json')
            .set('Content-Type', 'application/json')
            .set(
              'Authorization',
              `Bearer ${createRealmServerJWT(
                { user: ownerUserId, sessionRoom: 'session-room-test' },
                realmSecretSeed,
              )}`,
            )
            .send(
              JSON.stringify({
                data: {
                  type: 'realm',
                  attributes: {
                    name: 'Other Realm',
                    endpoint: `other-realm-${uuidv4()}`,
                  },
                },
              }),
            );
          let otherRealmURL: string = otherRealmResponse.body.data.id;
          await dbAdapter.execute(
            `INSERT INTO realm_user_permissions (realm_url, username, read, write, realm_owner)
               VALUES ($1, '*', true, false, false)`,
            { bind: [otherRealmURL] },
          );
          copySync(
            join(fixtureDir('simple'), 'person.gts'),
            join(
              dir.name,
              'realm_server_3',
              ...new URL(otherRealmURL).pathname.split('/').filter(Boolean),
              'person.gts',
            ),
          );
          writeCard('unchanged-card.json', 'Unchanged card');
          let personPath = join(
            sourceRealmFsPath,
            'person-from-other-realm.json',
          );
          writeJsonSync(personPath, {
            data: {
              type: 'card',
              attributes: { firstName: 'Other realm person' },
              meta: {
                adoptsFrom: {
                  module: `${otherRealmURL}person`,
                  name: 'Person',
                },
              },
            },
          });
          let past = new Date(processStartedAt() - 60_000);
          utimesSync(personPath, past, past);
          await publish();
          let unchangedBefore = await readCardRow('unchanged-card');

          await publish();

          assert.notStrictEqual(
            (await readCardRow('unchanged-card')).renderedAt,
            unchangedBefore.renderedAt,
            'the unchanged card is rendered again',
          );
        });
      });

      // The in-process readiness gates only see indexing this instance
      // started. In a deployment with several realm-server replicas behind one
      // load balancer, a readiness poll can be routed to a replica that did
      // not handle the publish: it finds the realm mounted, with index rows
      // and nothing in flight locally, so both in-process gates fall straight
      // through. The realm's index lane in the shared `jobs` table is what
      // every replica reads the same, so readiness has to gate on that too.
      //
      // A job row with a live reservation is exactly the state a peer
      // replica's in-progress index leaves behind, and it also parks the job
      // against this process's own workers (they skip any concurrency group
      // holding a valid reservation), making the wait deterministic.
      test('readiness does not report ready while another replica holds an index job for the realm', async function (assert) {
        let publishedRealmURL = 'http://testuser.localhost:4445/test-realm/';
        let publishedRealmHost = new URL(publishedRealmURL).host;
        let publishedRealmPath = new URL(publishedRealmURL).pathname;
        let readinessRequest = () =>
          request
            .get(`${publishedRealmPath}_readiness-check`)
            .set('Host', publishedRealmHost)
            .set('Accept', 'application/vnd.api+json');

        let publishResponse = await request
          .post('/_publish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: ownerUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          )
          .send(
            JSON.stringify({
              sourceRealmURL: sourceRealmUrlString,
              publishedRealmURL,
            }),
          );
        assert.strictEqual(publishResponse.status, 202, 'publish accepted');
        await testRealmServer.testingOnlyReconcile();

        // Baseline: let the publish settle so readiness passes on its own.
        // Everything asserted below is therefore attributable to the parked
        // job rather than to leftover work from the publish.
        await waitUntil(
          async () =>
            (await readinessRequest()).status === 200 ? true : undefined,
          {
            timeout: 30_000,
            interval: 250,
            timeoutMessage:
              'readiness never reported ready for the freshly published realm',
          },
        );

        let [{ id: parkedJobId }] = (await dbAdapter.execute(
          `INSERT INTO jobs (job_type, concurrency_group, timeout, priority, args)
             VALUES ('from-scratch-index', $1, 3600, 10, $2)
             RETURNING id`,
          {
            bind: [
              indexingConcurrencyGroup(publishedRealmURL),
              JSON.stringify({ realmURL: publishedRealmURL }),
            ],
          },
        )) as { id: number }[];
        await dbAdapter.execute(
          `INSERT INTO job_reservations (job_id, locked_until, worker_id)
             VALUES ($1, NOW() + interval '5 minutes', 'peer-replica-worker')`,
          { bind: [parkedJobId] },
        );

        // Keep only the status, not the supertest response object — an
        // assertion that dumps one produces hundreds of lines of socket state.
        let readinessStatus: number | undefined;
        let readinessError: string | undefined;
        let readiness = readinessRequest().then(
          (response) => {
            readinessStatus = response.status;
          },
          (error: unknown) => {
            readinessError =
              error instanceof Error ? error.message : `${error}`;
          },
        );

        // This replica has nothing left to wait on locally — the realm is
        // mounted, indexed, and idle here — so the request would land in
        // single-digit milliseconds on the in-process gates alone. A second of
        // silence is two orders of magnitude past that.
        await new Promise((resolve) => setTimeout(resolve, 1000));
        assert.strictEqual(
          readinessStatus,
          undefined,
          'readiness is still waiting while the peer replica holds the index job',
        );
        assert.strictEqual(
          readinessError,
          undefined,
          'readiness has not errored while waiting',
        );

        // Finish the job the way pg-queue does — close the reservation, mark
        // the row resolved, then signal — and readiness should let go.
        await dbAdapter.execute(
          `UPDATE job_reservations SET completed_at = NOW(), completion_reason = 'completed' WHERE job_id = $1`,
          { bind: [parkedJobId] },
        );
        await dbAdapter.execute(
          `UPDATE jobs SET status = 'resolved', finished_at = NOW(), result = '{}'::jsonb WHERE id = $1`,
          { bind: [parkedJobId] },
        );
        await dbAdapter.execute(`NOTIFY jobs_finished`);

        await readiness;
        assert.strictEqual(
          readinessError,
          undefined,
          'readiness resolved without erroring once the index job finished',
        );
        assert.strictEqual(
          readinessStatus,
          200,
          'readiness reports ready once the realm has no outstanding index job',
        );
      });

      test('POST /_unpublish-realm can unpublish realm successfully', async function (assert) {
        // First publish a realm
        let publishResponse = await request
          .post('/_publish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: ownerUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          )
          .send(
            JSON.stringify({
              sourceRealmURL: sourceRealmUrlString,
              publishedRealmURL: 'http://testuser.localhost:4445/test-realm/',
            }),
          );

        assert.strictEqual(publishResponse.status, 202, 'Publish succeeds');
        let publishedRealmURL =
          publishResponse.body.data.attributes.publishedRealmURL;

        // Publish returns 202 before indexing finishes: drive a reconcile
        // pass to mount the published realm, then wait for the from-scratch
        // index to populate boxel_index before asserting on it.
        await testRealmServer.testingOnlyReconcile();
        await waitUntil(
          async () => {
            let rows = await dbAdapter.execute(
              `SELECT 1 FROM boxel_index WHERE realm_url = $1 LIMIT 1`,
              { bind: [publishedRealmURL] },
            );
            return rows.length > 0 ? rows : undefined;
          },
          {
            timeout: 30_000,
            interval: 100,
            timeoutMessage:
              'boxel_index entries for published realm did not appear',
          },
        );

        // Verify that boxel_index entries exist before unpublishing
        let indexResultsBefore = await dbAdapter.execute(
          `SELECT * FROM boxel_index WHERE realm_url = '${publishedRealmURL}'`,
        );
        assert.ok(
          indexResultsBefore.length > 0,
          'boxel_index should contain entries for published realm before unpublish',
        );
        // All entries should be marked as deleted (tombstones)
        for (let entry of indexResultsBefore) {
          assert.false(
            entry.is_deleted,
            `Entry ${entry.url} should not be marked as deleted (tombstone) before unpublish`,
          );
        }

        let versionBeforeUnpublish = (
          await dbAdapter.execute(
            `SELECT current_generation FROM realm_generations WHERE realm_url = '${publishedRealmURL}'`,
          )
        )[0]?.current_generation as number | undefined;

        await dbAdapter.execute(
          `INSERT INTO shadow_row_history (definition, first_checked_at) VALUES ($1, 1), ($2, 1)`,
          {
            bind: [
              `${publishedRealmURL}person/Person`,
              `${sourceRealmUrlString}person/Person`,
            ],
          },
        );
        await dbAdapter.execute(
          `INSERT INTO shadow_failing_cards (realm_url, url, definition, failed_at) VALUES ($1, $2, $3, 1)`,
          {
            bind: [
              publishedRealmURL,
              `${publishedRealmURL}mango.json`,
              `${publishedRealmURL}person/Person`,
            ],
          },
        );

        await dbAdapter.execute(
          `INSERT INTO shadow_index (realm_url, url, checked_at, verdict) VALUES ($1, $2, 1, 'mismatch'), ($3, $4, 1, 'mismatch')`,
          {
            bind: [
              publishedRealmURL,
              `${publishedRealmURL}mango.json`,
              sourceRealmUrlString,
              `${sourceRealmUrlString}mango.json`,
            ],
          },
        );

        // Now unpublish the realm
        let unpublishResponse = await request
          .post('/_unpublish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: ownerUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          )
          .send(
            JSON.stringify({
              publishedRealmURL: publishedRealmURL,
            }),
          );

        assert.strictEqual(unpublishResponse.status, 200, 'HTTP 200 status');
        // Phase 3: unmount is reconciler-driven (NOTIFY realm_registry).
        // Force a reconcile pass so the published realm is unmounted on
        // this instance before the "404 after unpublish" assertion below.
        await testRealmServer.testingOnlyReconcile();
        assert.strictEqual(
          unpublishResponse.body.data.type,
          'unpublished_realm',
        );
        assert.strictEqual(
          unpublishResponse.body.data.id,
          publishResponse.body.data.id,
          'unpublished realm ID is the same as the published realm ID',
        );
        assert.strictEqual(
          unpublishResponse.body.data.attributes.sourceRealmURL,
          sourceRealmUrlString,
          'source realm URL is correct',
        );
        assert.strictEqual(
          unpublishResponse.body.data.attributes.publishedRealmURL,
          publishedRealmURL,
          'published realm URL is correct',
        );
        assert.ok(
          unpublishResponse.body.data.attributes.lastPublishedAt,
          'last published at timestamp is present',
        );

        // Verify that the published realm directory was removed
        let publishedRealmId = unpublishResponse.body.data.id;
        let publishedDir = join(dir.name, 'realm_server_3', '_published');
        let publishedRealmPath = join(publishedDir, publishedRealmId);

        assert.notOk(
          existsSync(publishedRealmPath),
          'published realm directory should be removed',
        );

        let generation = (
          await dbAdapter.execute(
            `SELECT current_generation FROM realm_generations WHERE realm_url = '${publishedRealmURL}'`,
          )
        )[0] as { current_generation: number };
        assert.notStrictEqual(
          versionBeforeUnpublish,
          undefined,
          'realm generation of published realm is set before unpublish',
        );
        assert.ok(
          generation.current_generation > (versionBeforeUnpublish ?? 0),
          'realm generation of published realm is increased',
        );

        // Verify that boxel_index entries are tombstoned (marked as deleted) for the unpublished realm
        let indexResultsAfter = await dbAdapter.execute(
          `SELECT * FROM boxel_index WHERE realm_url = '${publishedRealmURL}' AND generation = '${generation.current_generation}'`,
        );
        assert.ok(
          indexResultsAfter.length > 0,
          'boxel_index should contain tombstone entries for unpublished realm',
        );

        // All entries should be marked as deleted (tombstones)
        for (let entry of indexResultsAfter) {
          assert.true(
            entry.is_deleted,
            `Entry ${entry.url} should be marked as deleted (tombstone)`,
          );
        }

        assert.deepEqual(
          await dbAdapter.execute(`SELECT definition FROM shadow_row_history`),
          [{ definition: `${sourceRealmUrlString}person/Person` }],
          'the history of the unpublished definitions is gone, and the source’s is kept',
        );
        assert.deepEqual(
          await dbAdapter.execute(`SELECT url FROM shadow_failing_cards`),
          [],
          'and so are its failing cards',
        );
        assert.deepEqual(
          await dbAdapter.execute(`SELECT realm_url FROM shadow_index`),
          [{ realm_url: sourceRealmUrlString }],
          'and its checks, which the history can be filled from again',
        );

        // Verify that source realm info no longer includes lastPublishedAt
        let sourceRealmInfoResponse = await request
          .post('/test/_info')
          .set('X-HTTP-Method-Override', 'QUERY')
          .set('Accept', 'application/vnd.api+json');

        assert.strictEqual(
          sourceRealmInfoResponse.status,
          200,
          'source realm info HTTP 200 status',
        );
        assert.strictEqual(
          sourceRealmInfoResponse.body.data.attributes.lastPublishedAt,
          null,
          'source realm lastPublishedAt should be null after unpublish',
        );

        // Verify that published realm is no longer accessible
        let publishedRealmInfoResponse = await request
          .post('/test-realm/_info')
          .set('X-HTTP-Method-Override', 'QUERY')
          .set('Accept', 'application/vnd.api+json')
          .set('Host', new URL(publishedRealmURL).host);

        assert.strictEqual(
          publishedRealmInfoResponse.status,
          404,
          'published realm should return 404 after unpublish',
        );
      });

      test('POST /_unpublish-realm returns not found for non-existent published realm', async function (assert) {
        let response = await request
          .post('/_unpublish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: ownerUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          )
          .send(
            JSON.stringify({
              publishedRealmURL:
                'http://testuser.localhost/non-existent-realm/',
            }),
          );

        assert.strictEqual(response.status, 422, 'HTTP 422 status');
        assert.strictEqual(
          response.text,
          '{"errors":["Published realm http://testuser.localhost/non-existent-realm/ not found"]}',
          'Error message is correct',
        );
      });

      test('POST /_unpublish-realm returns bad request for missing publishedRealmURL', async function (assert) {
        let response = await request
          .post('/_unpublish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: ownerUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          )
          .send(JSON.stringify({}));

        assert.strictEqual(response.status, 400, 'HTTP 400 status');
        assert.strictEqual(
          response.text,
          '{"errors":["publishedRealmURL is required"]}',
          'Error message is correct',
        );
      });

      test('POST /_publish-realm lets an administrator who does not own the source realm publish it, and the same user unpublish it', async function (assert) {
        let administratorUserId = '@kiwi:localhost';
        await dbAdapter.execute(`
          INSERT INTO realm_user_permissions (realm_url, username, read, write, realm_owner)
          VALUES ('${sourceRealmUrlString}', '${administratorUserId}', true, true, false)
        `);
        let auth = `Bearer ${createRealmServerJWT(
          { user: administratorUserId, sessionRoom: 'session-room-test' },
          realmSecretSeed,
        )}`;
        let publishResponse = await request
          .post('/_publish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set('Authorization', auth)
          .send(
            JSON.stringify({
              sourceRealmURL: sourceRealmUrlString,
              publishedRealmURL: 'http://testuser.localhost:4445/test-realm/',
            }),
          );
        assert.strictEqual(publishResponse.status, 202, 'publish is accepted');
        let publishedRealmURL =
          publishResponse.body.data.attributes.publishedRealmURL;

        let unpublishResponse = await request
          .post('/_unpublish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set('Authorization', auth)
          .send(JSON.stringify({ publishedRealmURL }));
        assert.strictEqual(unpublishResponse.status, 200, 'unpublish succeeds');
      });

      test('POST /_publish-realm refuses a user who may only read the source realm', async function (assert) {
        let readerUserId = '@kiwi:localhost';
        await dbAdapter.execute(`
          INSERT INTO realm_user_permissions (realm_url, username, read, write, realm_owner)
          VALUES ('${sourceRealmUrlString}', '${readerUserId}', true, false, false)
        `);
        let response = await request
          .post('/_publish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: readerUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          )
          .send(
            JSON.stringify({
              sourceRealmURL: sourceRealmUrlString,
              publishedRealmURL: 'http://testuser.localhost:4445/test-realm/',
            }),
          );
        assert.strictEqual(response.status, 403, 'HTTP 403 status');
        assert.strictEqual(
          response.text,
          `{"errors":["${readerUserId} does not have enough permission to publish this realm"]}`,
        );
      });

      test('a platform service account publishes a realm it created under its own name, reads its progress and unpublishes it', async function (assert) {
        let serviceAccountUserId = '@submissionbot:localhost';
        let auth = `Bearer ${createRealmServerJWT(
          { user: serviceAccountUserId, sessionRoom: 'session-room-test' },
          realmSecretSeed,
        )}`;
        let endpoint = `preview-${uuidv4()}`;
        let createResponse = await request
          .post('/_create-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set('Authorization', auth)
          .send(
            JSON.stringify({
              data: {
                type: 'realm',
                attributes: { name: 'Preview Realm', endpoint },
              },
            }),
          );
        assert.strictEqual(createResponse.status, 202, 'realm is created');
        let botRealmURL = createResponse.body.data.id;

        let publishResponse = await request
          .post('/_publish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set('Authorization', auth)
          .send(
            JSON.stringify({
              sourceRealmURL: botRealmURL,
              publishedRealmURL: `http://submissionbot.localhost:4445/${endpoint}/`,
            }),
          );
        assert.strictEqual(publishResponse.status, 202, 'publish is accepted');
        let publishedRealmURL =
          publishResponse.body.data.attributes.publishedRealmURL;

        let progressResponse = await request
          .get(
            `/_publish-progress?published_realm_url=${encodeURIComponent(
              publishedRealmURL,
            )}`,
          )
          .set('Accept', 'application/vnd.api+json')
          .set('Authorization', auth);
        assert.strictEqual(progressResponse.status, 200, 'progress is read');

        let unpublishResponse = await request
          .post('/_unpublish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set('Authorization', auth)
          .send(JSON.stringify({ publishedRealmURL }));
        assert.strictEqual(unpublishResponse.status, 200, 'unpublish succeeds');
      });

      test('POST /_publish-realm refuses a platform service account with write on a realm another user created', async function (assert) {
        let serviceAccountUserId = '@submissionbot:localhost';
        await dbAdapter.execute(`
          INSERT INTO realm_user_permissions (realm_url, username, read, write, realm_owner)
          VALUES ('${sourceRealmUrlString}', '${serviceAccountUserId}', true, true, false)
        `);
        let response = await request
          .post('/_publish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: serviceAccountUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          )
          .send(
            JSON.stringify({
              sourceRealmURL: sourceRealmUrlString,
              publishedRealmURL: 'http://testuser.localhost:4445/test-realm/',
            }),
          );
        assert.strictEqual(response.status, 403, 'HTTP 403 status');
      });

      test('POST /_unpublish-realm returns forbidden for a user who does not administer the source realm', async function (assert) {
        // First publish a realm as the owner
        let publishResponse = await request
          .post('/_publish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: ownerUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          )
          .send(
            JSON.stringify({
              sourceRealmURL: sourceRealmUrlString,
              publishedRealmURL: 'http://testuser.localhost:4445/test-realm/',
            }),
          );

        assert.strictEqual(publishResponse.status, 202, 'Publish succeeds');
        let publishedRealmURL =
          publishResponse.body.data.attributes.publishedRealmURL;

        // Now try to unpublish as a user with no permission on the source realm
        let nonOwnerUserId = '@non-realm-owner:localhost';
        let response = await request
          .post('/_unpublish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: nonOwnerUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          )
          .send(
            JSON.stringify({
              publishedRealmURL: publishedRealmURL,
            }),
          );

        assert.strictEqual(response.status, 403, 'HTTP 403 status');
        assert.strictEqual(
          response.text,
          `{"errors":["${nonOwnerUserId} does not have enough permission to unpublish this realm"]}`,
          'Error message is correct',
        );
      });

      test('POST /_unpublish-realm returns bad request for invalid JSON', async function (assert) {
        let response = await request
          .post('/_unpublish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: ownerUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          )
          .send('invalid json');

        assert.strictEqual(response.status, 400, 'HTTP 400 status');
        assert.strictEqual(
          response.text,
          '{"errors":["Request body is not valid JSON-API - invalid JSON"]}',
          'Error message is correct',
        );
      });

      test('QUERY /_info returns lastPublishedAt as null for unpublished realm', async function (assert) {
        let response = await request
          .post('/test/_info')
          .set('X-HTTP-Method-Override', 'QUERY')
          .set('Accept', 'application/vnd.api+json');

        assert.strictEqual(response.status, 200, 'HTTP 200 status');
        assert.strictEqual(
          response.body.data.attributes.lastPublishedAt,
          null,
          'unpublished realm has lastPublishedAt as null',
        );
      });

      test('republishing clears stale modules cache entries for the published realm', async function (assert) {
        let publishedRealmURL = 'http://testuser.localhost/test-realm/';

        // First publish
        let firstResponse = await request
          .post('/_publish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: ownerUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          )
          .send(
            JSON.stringify({
              sourceRealmURL: sourceRealmUrlString,
              publishedRealmURL,
            }),
          );

        assert.strictEqual(firstResponse.status, 202, 'First publish succeeds');

        // Simulate a stale modules cache entry with an error for the published realm
        let moduleUrl = `${publishedRealmURL}my-module`;
        await dbAdapter.execute(
          `INSERT INTO modules (url, file_alias, definitions, deps, error_doc, created_at, resolved_realm_url, cache_scope, auth_user_id)
           VALUES ('${moduleUrl}', '${moduleUrl}', '{}', '[]', '${JSON.stringify({ error: { message: 'simulated prerender failure' } })}', ${Date.now()}, '${publishedRealmURL}', 'public', '')`,
        );

        // Verify the error entry exists
        let modulesBefore = await dbAdapter.execute(
          `SELECT * FROM modules WHERE resolved_realm_url = '${publishedRealmURL}'`,
        );
        assert.ok(
          modulesBefore.length > 0,
          'modules table has entries for published realm before republish',
        );
        let errorEntry = modulesBefore.find((m: any) => m.error_doc != null);
        assert.ok(
          errorEntry,
          'modules table has an error_doc entry before republish',
        );

        // Republish the realm
        let secondResponse = await request
          .post('/_publish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: ownerUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          )
          .send(
            JSON.stringify({
              sourceRealmURL: sourceRealmUrlString,
              publishedRealmURL,
            }),
          );

        assert.strictEqual(secondResponse.status, 202, 'Republish succeeds');

        // Verify the stale modules cache entries were cleared
        let modulesAfter = await dbAdapter.execute(
          `SELECT * FROM modules WHERE resolved_realm_url = '${publishedRealmURL}'`,
        );
        let errorEntryAfter = modulesAfter.find(
          (m: any) => m.error_doc != null,
        );
        assert.notOk(
          errorEntryAfter,
          'modules table should not have error_doc entries after republish',
        );
      });

      test('POST /_publish-realm does not create duplicate realm instances on republish', async function (assert) {
        let publishedRealmURL = 'http://testuser.localhost:4445/test-realm/';

        // First publish
        let firstResponse = await request
          .post('/_publish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: ownerUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          )
          .send(
            JSON.stringify({
              sourceRealmURL: sourceRealmUrlString,
              publishedRealmURL: publishedRealmURL,
            }),
          );

        assert.strictEqual(firstResponse.status, 202, 'First publish succeeds');

        let republishResponse = await request
          .post('/_publish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: ownerUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          )
          .send(
            JSON.stringify({
              sourceRealmURL: sourceRealmUrlString,
              publishedRealmURL: publishedRealmURL,
            }),
          );

        assert.strictEqual(republishResponse.status, 202, `Republish succeeds`);
        assert.strictEqual(
          republishResponse.body.data.id,
          firstResponse.body.data.id,
          `Republish uses same realm ID`,
        );

        // Now unpublish and verify clean removal
        let unpublishResponse = await request
          .post('/_unpublish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: ownerUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          )
          .send(
            JSON.stringify({
              publishedRealmURL: publishedRealmURL,
            }),
          );

        assert.strictEqual(unpublishResponse.status, 200, 'Unpublish succeeds');

        // Verify we can republish after unpublish without issues
        let republishAfterUnpublishResponse = await request
          .post('/_publish-realm')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/json')
          .set(
            'Authorization',
            `Bearer ${createRealmServerJWT(
              { user: ownerUserId, sessionRoom: 'session-room-test' },
              realmSecretSeed,
            )}`,
          )
          .send(
            JSON.stringify({
              sourceRealmURL: sourceRealmUrlString,
              publishedRealmURL: publishedRealmURL,
            }),
          );

        assert.strictEqual(
          republishAfterUnpublishResponse.status,
          202,
          'Republish after unpublish succeeds',
        );
        assert.notEqual(
          republishAfterUnpublishResponse.body.data.id,
          firstResponse.body.data.id,
          'New realm ID generated after republish following unpublish',
        );
      });
    });
  });
});
