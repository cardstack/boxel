import { request as httpRequest } from 'node:http';
import QUnit from 'qunit';
const { module, test } = QUnit;
import type { Test, SuperTest } from 'supertest';
import { join, basename } from 'path';
import { formatRFC7231 } from 'date-fns';
import type { RealmHttpServer as Server } from '../server.ts';
import type { DirResult } from 'tmp';
import fsExtra from 'fs-extra';
const { existsSync, readFileSync, statSync, readdirSync } = fsExtra;
import {
  cardSrc,
  compiledCard,
} from '@cardstack/runtime-common/etc/test-fixtures';
import type { Realm } from '@cardstack/runtime-common';
import { rri } from '@cardstack/runtime-common';
import {
  RealmPaths,
  type LooseSingleCardDocument,
} from '@cardstack/runtime-common';
import {
  setupPermissionedRealmCached,
  waitUntil,
  setupMatrixRoom,
  createJWT,
  cardInfo,
  fixtureDir,
  type RealmRequest,
  withRealmPath,
} from './helpers/index.ts';
import { query, param } from '@cardstack/runtime-common';
import type { PgAdapter } from '@cardstack/postgres';
import {
  ABSENT_OR_NULL_CLIENT_REQUEST_ID,
  expectIncrementalIndexEvent,
  writeAndSettlePrerenderHtml,
} from './helpers/indexing.ts';
import '@cardstack/runtime-common/helpers/code-equality-assertion';
import stripScopedCSSGlimmerAttributes from '@cardstack/runtime-common/helpers/strip-scoped-css-glimmer-attributes';
import { APP_BOXEL_REALM_EVENT_TYPE } from '@cardstack/runtime-common/matrix-constants';
import type { MatrixEvent } from '@cardstack/base/matrix-event';
import { isEqual } from 'lodash-es';
import { uploadStaging } from '../lib/upload-staging.ts';

module(basename(import.meta.filename), function () {
  module('Realm-specific Endpoints | card source requests', function () {
    let realmURL = new URL('http://127.0.0.1:4444/test/');
    let testRealmHref = realmURL.href;
    let testRealmURL = realmURL;
    let testRealm: Realm;
    let testRealmHttpServer: Server;
    let request: RealmRequest;
    let serverRequest: SuperTest<Test>;
    let dir: DirResult;
    let dbAdapter: PgAdapter;

    function onRealmSetup(args: {
      testRealm: Realm;
      testRealmHttpServer: Server;
      request: SuperTest<Test>;
      dir: DirResult;
      dbAdapter: PgAdapter;
    }) {
      testRealm = args.testRealm;
      testRealmHttpServer = args.testRealmHttpServer;
      serverRequest = args.request;
      request = withRealmPath(args.request, realmURL);
      dir = args.dir;
      dbAdapter = args.dbAdapter;
    }

    function getRealmSetup() {
      return {
        testRealm,
        testRealmHttpServer,
        request,
        serverRequest,
        dir,
        dbAdapter,
      };
    }

    // The incremental index jobs this realm has queued, newest last. A write
    // route is judged on how many it adds, so the tests read the set before
    // and after rather than a total: the fixture build queues its own, and a
    // cached realm template carries whatever the previous test left behind.
    async function incrementalIndexJobs(): Promise<
      { id: number; status: string }[]
    > {
      return (await dbAdapter.execute(
        `select id, status from jobs
           where job_type = 'incremental-index'
             and (concurrency_group = $1 or lane_family = $1)
           order by id`,
        { bind: [`indexing:${testRealm.url}`] },
      )) as { id: number; status: string }[];
    }

    async function maxIncrementalIndexJobId(): Promise<number> {
      return (await incrementalIndexJobs()).reduce(
        (max, job) => Math.max(max, job.id),
        0,
      );
    }

    async function incrementalIndexJobsSince(
      baseline: number,
    ): Promise<{ id: number; status: string }[]> {
      return (await incrementalIndexJobs()).filter((job) => job.id > baseline);
    }

    module('card source GET request', function (_hooks) {
      module('public readable realm', function (hooks) {
        // Read-only module: every test either reads fixture files that no
        // test mutates or writes to a path unique to that test, so the boot
        // is safe to share across tests. `mode: 'before'` boots the realm
        // once for the module instead of once per test.
        setupPermissionedRealmCached(hooks, {
          fixture: 'realistic',
          realmURL,
          mode: 'before',
          permissions: {
            '*': ['read'],
            '@node-test_realm:localhost': ['read', 'realm-owner'],
          },
          onRealmSetup,
        });

        test('serves the request', async function (assert) {
          let response = await request
            .get('/person.gts')
            .set('Accept', 'application/vnd.card+source');

          assert.strictEqual(response.status, 200, 'HTTP 200 status');
          assert.strictEqual(
            response.get('X-boxel-realm-url'),
            testRealmHref,
            'realm url header is correct',
          );
          assert.strictEqual(
            response.get('X-boxel-realm-public-readable'),
            'true',
            'realm is public readable',
          );
          let result = response.text.trim();
          assert.strictEqual(result, cardSrc, 'the card source is correct');
          assert.ok(
            response.headers['last-modified'],
            'last-modified header exists',
          );
        });

        test('caches responses and invalidates on write', async function (assert) {
          let cacheTestPath = 'cache-test.gts';
          let initialContent = '// initial cache test content';

          await testRealm.write(cacheTestPath, initialContent);

          let firstResponse = await request
            .get(`/${cacheTestPath}`)
            .set('Accept', 'application/vnd.card+source');

          assert.strictEqual(
            firstResponse.status,
            200,
            'initial request succeeds',
          );
          assert.strictEqual(
            firstResponse.text,
            initialContent,
            'initial response body matches',
          );
          let cachedResponse = await request
            .get(`/${cacheTestPath}`)
            .set('Accept', 'application/vnd.card+source');

          assert.strictEqual(
            cachedResponse.status,
            200,
            'second request succeeds',
          );
          assert.strictEqual(
            cachedResponse.headers['x-boxel-cache'],
            'hit',
            'second request served from cache',
          );
          assert.strictEqual(
            cachedResponse.text,
            initialContent,
            'cached response matches original content',
          );

          let updatedContent = `${initialContent}\n// updated by test`;
          await testRealm.write(cacheTestPath, updatedContent);

          let afterWriteResponse = await request
            .get(`/${cacheTestPath}`)
            .set('Accept', 'application/vnd.card+source');

          assert.strictEqual(
            afterWriteResponse.status,
            200,
            'request after write succeeds',
          );
          assert.strictEqual(
            afterWriteResponse.text,
            updatedContent,
            'response reflects updated content',
          );

          let repopulatedResponse = await request
            .get(`/${cacheTestPath}`)
            .set('Accept', 'application/vnd.card+source');

          assert.strictEqual(
            repopulatedResponse.status,
            200,
            'subsequent request succeeds',
          );
          assert.strictEqual(
            repopulatedResponse.headers['x-boxel-cache'],
            'hit',
            'cache repopulated after miss',
          );
          assert.strictEqual(
            repopulatedResponse.text,
            updatedContent,
            'cached response returns updated content',
          );
        });

        test('supports noCache query param to bypass cache', async function (assert) {
          let cacheTestPath = 'cache-test-nocache.gts';
          let initialContent = '// initial cache test content';

          // Each write's index pass fires a fire-and-forget `prerender_html`
          // job whose worker re-reads this module with the card+source Accept
          // header — a read that repopulates #sourceCache. write() returns
          // without awaiting that job, so its seed can land at any later
          // moment, including between the noCache request below (which drops
          // the entry) and the follow-up read that asserts a miss, turning the
          // expected miss into a spurious hit. Settle the prerender-html
          // channel after every write, keyed off a pre-write baseline so the
          // fire-and-forget enqueue can't be missed, leaving no such job in
          // flight during the assertions.
          await writeAndSettlePrerenderHtml(dbAdapter, testRealm, {
            [cacheTestPath]: initialContent,
          });

          await request
            .get(`/${cacheTestPath}`)
            .set('Accept', 'application/vnd.card+source');

          let updatedContent = `${initialContent}\n// updated by test`;
          await writeAndSettlePrerenderHtml(dbAdapter, testRealm, {
            [cacheTestPath]: updatedContent,
          });

          let noCacheResponse = await request
            .get(`/${cacheTestPath}?noCache=true`)
            .set('Accept', 'application/vnd.card+source');

          assert.strictEqual(
            noCacheResponse.status,
            200,
            'noCache request succeeds',
          );
          assert.strictEqual(
            noCacheResponse.headers['x-boxel-cache'],
            'miss',
            'noCache request reported cache miss',
          );
          assert.strictEqual(
            noCacheResponse.text,
            updatedContent,
            'noCache request sees updated content',
          );

          let cachedResponse = await request
            .get(`/${cacheTestPath}`)
            .set('Accept', 'application/vnd.card+source');

          assert.strictEqual(
            cachedResponse.headers['x-boxel-cache'],
            'miss',
            `subsequent request fetches from disk because noCache call did not seed cache (got x-boxel-cache=${cachedResponse.headers['x-boxel-cache']}, body=${JSON.stringify(cachedResponse.text)}) — a hit here means something re-seeded #sourceCache after the noCache drop, e.g. a prerender_html job that outlived the settle`,
          );
          assert.strictEqual(
            cachedResponse.text,
            updatedContent,
            'cache serves updated content after miss repopulates cache',
          );
        });

        // CS-11043. clearLocalSourceCaches() is the public surface the
        // publish-realm handler invokes after the FS swap so that the
        // pre-swap bytes living in #sourceCache / #transpiledModuleCache don't get
        // served to the reindex job (which would then write stale
        // isolated_html into prerendered_html). Functionally equivalent to
        // __testOnlyClearCaches minus the test-only transpile-counter
        // reset.
        test('clearLocalSourceCaches drops cached source bytes', async function (assert) {
          let cacheTestPath = 'clear-local-caches.gts';
          // Settle the fire-and-forget prerender_html job the write spawns
          // before we clear the cache: that job re-reads the module with the
          // card+source Accept header and reseeds #sourceCache, so if it lands
          // after clearLocalSourceCaches() the afterClear fetch would be a
          // spurious hit rather than the miss this test asserts. The baseline
          // keys the settle to the job this write spawns so the fire-and-forget
          // enqueue can't be missed.
          await writeAndSettlePrerenderHtml(dbAdapter, testRealm, {
            [cacheTestPath]: '// clear-local-caches initial content',
          });

          await request
            .get(`/${cacheTestPath}`)
            .set('Accept', 'application/vnd.card+source');
          let warmed = await request
            .get(`/${cacheTestPath}`)
            .set('Accept', 'application/vnd.card+source');
          assert.strictEqual(
            warmed.headers['x-boxel-cache'],
            'hit',
            'precondition: second fetch hits the source cache',
          );

          testRealm.clearLocalSourceCaches();

          let afterClear = await request
            .get(`/${cacheTestPath}`)
            .set('Accept', 'application/vnd.card+source');
          assert.strictEqual(
            afterClear.headers['x-boxel-cache'],
            'miss',
            `fetch after clearLocalSourceCaches is a miss — the #sourceCache entry was dropped (got x-boxel-cache=${afterClear.headers['x-boxel-cache']})`,
          );
        });

        test('serves a card-source GET request that results in redirect', async function (assert) {
          let response = await request
            .get('/person')
            .set('Accept', 'application/vnd.card+source');

          assert.strictEqual(response.status, 302, 'HTTP 302 status');
          assert.strictEqual(
            response.get('X-boxel-realm-url'),
            testRealmHref,
            'realm url header is correct',
          );
          assert.strictEqual(
            response.get('X-boxel-realm-public-readable'),
            'true',
            'realm is public readable',
          );
          assert.strictEqual(
            response.headers['location'],
            new URL('person.gts', realmURL).pathname,
          );
        });

        // A redirect target is a header value, and a header value is a
        // ByteString — so a file name carrying anything outside Latin-1 (an
        // emoji, a CJK character) cannot go into `Location` as the local path
        // spells it. The realm has to percent-encode the target, which is also
        // the form the client asked for on the wire.
        test('serves a card-source redirect to a module whose name is outside Latin-1', async function (assert) {
          let stem = 'ai\u{1F389}app-card';
          await testRealm.write(`${stem}.gts`, '// a module named with emoji');

          let response = await request
            .get(new URL(stem, realmURL).pathname)
            .set('Accept', 'application/vnd.card+source');

          assert.strictEqual(response.status, 302, 'HTTP 302 status');
          assert.strictEqual(
            response.headers['location'],
            new URL(`${stem}.gts`, realmURL).pathname,
            'the redirect target is percent-encoded',
          );

          let followed = await request
            .get(response.headers['location'])
            .set('Accept', 'application/vnd.card+source');
          assert.strictEqual(
            followed.status,
            200,
            'following the redirect reaches the module',
          );
          assert.strictEqual(
            followed.text,
            '// a module named with emoji',
            'the redirect resolves back to the same file',
          );
        });

        test('serves a card instance .json redirect for a name outside Latin-1', async function (assert) {
          let stem = 'ai\u{1F389}app-card-instance';

          let response = await request
            .get(new URL(`${stem}.json`, realmURL).pathname)
            .set('Accept', 'application/vnd.card+json');

          assert.strictEqual(response.status, 302, 'HTTP 302 status');
          assert.strictEqual(
            response.headers['location'],
            new URL(stem, realmURL).pathname,
            'the redirect target is percent-encoded',
          );
        });

        test('serves a card instance GET request with card-source accept header that results in redirect', async function (assert) {
          let response = await request
            .get('/person-1')
            .set('Accept', 'application/vnd.card+source');

          assert.strictEqual(response.status, 302, 'HTTP 302 status');
          assert.strictEqual(
            response.get('X-boxel-realm-url'),
            testRealmHref,
            'realm url header is correct',
          );
          assert.strictEqual(
            response.get('X-boxel-realm-public-readable'),
            'true',
            'realm is public readable',
          );
          assert.strictEqual(
            response.headers['location'],
            new URL('person-1.json', realmURL).pathname,
          );
        });

        test('serves source of a card module that is in error state', async function (assert) {
          let response = await request
            .get('/person-with-error.gts')
            .set('Accept', 'application/vnd.card+source');

          assert.strictEqual(
            response.headers['content-type'],
            'text/typescript+glimmer',
            'content type is correct for .gts source',
          );
          assert.strictEqual(
            readFileSync(
              join(fixtureDir('realistic'), 'person-with-error.gts'),
              {
                encoding: 'utf8',
              },
            ),
            response.text,
            'the card source is correct',
          );

          assert.strictEqual(response.status, 200, 'HTTP 200 status');
        });

        test('serves a card instance GET request with a .json extension and json accept header that results in redirect', async function (assert) {
          let response = await request
            .get('/person.json')
            .set('Accept', 'application/vnd.card+json');

          assert.strictEqual(response.status, 302, 'HTTP 302 status');
          assert.strictEqual(
            response.get('X-boxel-realm-url'),
            testRealmHref,
            'realm url header is correct',
          );
          assert.strictEqual(
            response.get('X-boxel-realm-public-readable'),
            'true',
            'realm is public readable',
          );
          assert.strictEqual(
            response.headers['location'],
            new URL('person', realmURL).pathname,
          );
        });

        test('serves a module GET request', async function (assert) {
          let response = await request.get('/person');

          assert.strictEqual(response.status, 200, 'HTTP 200 status');
          assert.strictEqual(
            response.get('X-boxel-realm-url'),
            testRealmHref,
            'realm URL header is correct',
          );
          assert.strictEqual(
            response.get('X-boxel-realm-public-readable'),
            'true',
            'realm is public readable',
          );
          let body = response.text.trim();

          // Remove platform-dependent id, from https://github.com/emberjs/babel-plugin-ember-template-compilation/blob/d67cca121cfb3bbf5327682b17ed3f2d5a5af528/__tests__/tests.ts#LL1430C1-L1431C1
          body = stripScopedCSSGlimmerAttributes(
            body.replace(/"id":\s"[^"]+"/, '"id": "<id>"'),
          );

          assert.codeEqual(
            body,
            compiledCard('"<id>"', '/person.gts', `${testRealmHref}person`),
            'module JS is correct',
          );
        });

        test('resolves dotted filenames without extension (e.g., hello.test -> hello.test.gts)', async function (assert) {
          // Filenames with dots like "hello.test.gts" must be resolvable
          // when requested without the .gts extension. The realm server must
          // not treat ".test" as a file extension and skip the .gts fallback.
          let response = await request.get('/hello.test');
          assert.strictEqual(
            response.status,
            200,
            'dotted filename resolves: GET /hello.test finds hello.test.gts',
          );
        });

        test('a module source GET carries a content type, a validator and a cache directive', async function (assert) {
          let response = await request
            .get('/person.gts')
            .set('Accept', 'application/vnd.card+source');

          assert.strictEqual(response.status, 200, 'HTTP 200 status');
          assert.strictEqual(
            response.headers['content-type'],
            'text/typescript+glimmer',
            'the content type is inferred from the file name, not from the Accept',
          );
          assert.ok(response.headers['etag'], 'a validator is present');
          assert.ok(
            response.headers['last-modified'],
            'the modification time is present',
          );
          assert.strictEqual(
            response.headers['cache-control'],
            'public, max-age=0',
            'source is revalidated every time on a world-readable realm',
          );
        });

        test('a source GET reports when the realm first saw the file', async function (assert) {
          await testRealm.write('created-at.gts', '// created-at\n');

          let response = await request
            .get('/created-at.gts')
            .set('Accept', 'application/vnd.card+source');

          assert.strictEqual(response.status, 200, 'HTTP 200 status');
          assert.ok(
            response.headers['x-created'],
            'a path the realm wrote carries its creation time',
          );
        });

        test('a matching If-None-Match answers 304 with no body', async function (assert) {
          let first = await request
            .get('/person.gts')
            .set('Accept', 'application/vnd.card+source');
          let etag = first.headers['etag'];
          assert.ok(etag, 'the first response carries a validator');

          let second = await request
            .get('/person.gts')
            .set('Accept', 'application/vnd.card+source')
            .set('If-None-Match', etag);

          assert.strictEqual(second.status, 304, 'HTTP 304 status');
          assert.strictEqual(
            second.headers['etag'],
            etag,
            'the 304 echoes the validator it matched',
          );
          assert.ok(
            second.headers['last-modified'],
            'the 304 still carries the modification time',
          );
          assert.notOk(second.text, 'a 304 carries no body');
        });

        test('the validator follows the content, not the modification time', async function (assert) {
          let path = 'validator-follows-content.gts';
          let original = '// one\n';
          let changed = '// two, which is longer\n';

          await testRealm.write(path, original);
          let first = await request
            .get(`/${path}`)
            .set('Accept', 'application/vnd.card+source');

          await testRealm.write(path, changed);
          let afterChange = await request
            .get(`/${path}`)
            .set('Accept', 'application/vnd.card+source');

          await testRealm.write(path, original);
          let afterRestore = await request
            .get(`/${path}`)
            .set('Accept', 'application/vnd.card+source');

          assert.notStrictEqual(
            afterChange.headers['etag'],
            first.headers['etag'],
            'different content is a different validator',
          );
          assert.strictEqual(
            afterRestore.headers['etag'],
            first.headers['etag'],
            'the original content is the original validator again, though it was written later',
          );
        });

        test('a source GET of a path nothing is stored under is a 404', async function (assert) {
          let response = await request
            .get('/nothing-is-here.gts')
            .set('Accept', 'application/vnd.card+source');

          assert.strictEqual(response.status, 404, 'HTTP 404 status');
        });
      });

      module('permissioned realm', function (hooks) {
        // Read-only module (auth checks on GET /person.gts): shared boot is
        // safe since no test mutates realm state.
        setupPermissionedRealmCached(hooks, {
          fixture: 'simple',
          realmURL,
          mode: 'before',
          permissions: {
            john: ['read'],
            '@node-test_realm:localhost': ['read', 'realm-owner'],
          },
          onRealmSetup,
        });

        test('401 with invalid JWT', async function (assert) {
          let response = await request
            .get('/person.gts')
            .set('Accept', 'application/vnd.card+source')
            .set('Authorization', `Bearer invalid-token`);

          assert.strictEqual(response.status, 401, 'HTTP 401 status');
        });

        test('401 without a JWT', async function (assert) {
          let response = await request
            .get('/person.gts')
            .set('Accept', 'application/vnd.card+source'); // no Authorization header

          assert.strictEqual(response.status, 401, 'HTTP 401 status');
        });

        test('403 without permission', async function (assert) {
          let response = await request
            .get('/person.gts')
            .set('Accept', 'application/vnd.card+source')
            .set('Authorization', `Bearer ${createJWT(testRealm, 'not-john')}`);

          assert.strictEqual(response.status, 403, 'HTTP 403 status');
        });

        test('200 with permission', async function (assert) {
          let response = await request
            .get('/person.gts')
            .set('Accept', 'application/vnd.card+source')
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, 'john', ['read'])}`,
            );

          assert.strictEqual(response.status, 200, 'HTTP 200 status');
        });
      });
    });

    module('card source HEAD request', function (_hooks) {
      module('public readable realm', function (hooks) {
        // Read-only module: HEAD requests plus one write to a unique path
        // (notes.md), so the boot is safe to share across tests.
        setupPermissionedRealmCached(hooks, {
          fixture: 'simple',
          realmURL,
          mode: 'before',
          permissions: {
            '*': ['read'],
            '@node-test_realm:localhost': ['read', 'realm-owner'],
          },
          onRealmSetup,
        });

        test('serves the request', async function (assert) {
          let response = await request
            .head('/person.gts')
            .set('Accept', 'application/vnd.card+source');

          assert.strictEqual(response.status, 200, 'HTTP 200 status');
          assert.strictEqual(
            response.get('X-boxel-realm-url'),
            testRealmHref,
            'realm url header is correct',
          );
          assert.strictEqual(
            response.get('X-boxel-realm-public-readable'),
            'true',
            'realm is public readable',
          );
          assert.notOk(response.text, 'no body in HEAD response');
        });

        test('serves a card-source HEAD request that results in redirect', async function (assert) {
          let response = await request
            .head('/person')
            .set('Accept', 'application/vnd.card+source');

          assert.strictEqual(response.status, 302, 'HTTP 302 status');
          assert.strictEqual(
            response.get('X-boxel-realm-url'),
            testRealmHref,
            'realm url header is correct',
          );
          assert.strictEqual(
            response.get('X-boxel-realm-public-readable'),
            'true',
            'realm is public readable',
          );
          assert.strictEqual(
            response.headers['location'],
            new URL('person.gts', realmURL).pathname,
          );
        });

        test('serves a card-source HEAD request for a regular file without redirect', async function (assert) {
          await testRealm.write('notes.md', '# Notes\n');

          let response = await request
            .head('/notes.md')
            .set('Accept', 'application/vnd.card+source');

          assert.strictEqual(response.status, 200, 'HTTP 200 status');
          assert.strictEqual(
            response.get('X-boxel-realm-url'),
            testRealmHref,
            'realm url header is correct',
          );
          assert.strictEqual(
            response.get('X-boxel-realm-public-readable'),
            'true',
            'realm is public readable',
          );
          assert.notOk(response.headers['location'], 'no redirect location');
        });

        test('a HEAD answers the headers its GET would carry, without the bytes', async function (assert) {
          let get = await request
            .get('/person.gts')
            .set('Accept', 'application/vnd.card+source');
          let head = await request
            .head('/person.gts')
            .set('Accept', 'application/vnd.card+source');

          assert.strictEqual(head.status, get.status, 'the same status');
          for (let header of [
            'content-type',
            'etag',
            'last-modified',
            'cache-control',
            // A HEAD's Content-Length describes the body its GET would send,
            // so it belongs to parity as much as the rest. Source is served
            // from memory rather than measured on the way past, which is a
            // different route to the same header and worth holding here.
            'content-length',
          ]) {
            // Pin the GET's value before comparing. A comparison on its own is
            // satisfied by a header both responses omit, so parity would read
            // as green for a response carrying none of these.
            assert.ok(
              get.headers[header],
              `the GET carries ${header} for the HEAD to match`,
            );
            assert.strictEqual(
              head.headers[header],
              get.headers[header],
              `${header} matches the GET`,
            );
          }
          assert.notOk(head.text, 'no body in a HEAD response');
        });

        test('a HEAD honors a matching If-None-Match', async function (assert) {
          let first = await request
            .head('/person.gts')
            .set('Accept', 'application/vnd.card+source');
          let etag = first.headers['etag'];
          assert.ok(etag, 'the first response carries a validator');

          let second = await request
            .head('/person.gts')
            .set('Accept', 'application/vnd.card+source')
            .set('If-None-Match', etag);

          assert.strictEqual(second.status, 304, 'HTTP 304 status');
          assert.strictEqual(
            second.headers['etag'],
            etag,
            'the 304 echoes the validator it matched',
          );
        });

        test('a HEAD of a path nothing is stored under is a 404', async function (assert) {
          let response = await request
            .head('/nothing-is-here.gts')
            .set('Accept', 'application/vnd.card+source');

          assert.strictEqual(response.status, 404, 'HTTP 404 status');
        });
      });

      module('permissioned realm', function (hooks) {
        // Read-only module (auth checks on HEAD /person.gts): shared boot is
        // safe since no test mutates realm state.
        setupPermissionedRealmCached(hooks, {
          fixture: 'simple',
          realmURL,
          mode: 'before',
          permissions: {
            john: ['read'],
            '@node-test_realm:localhost': ['read', 'realm-owner'],
          },
          onRealmSetup,
        });

        // A `HEAD` reaches the realm without credentials where the matching
        // `GET` would be refused: the realm exempts the method so a client can
        // discover which realm serves a URL before it has a token for it. A
        // caller the realm would not let read gets only that, the realm's
        // discovery answer, from this route and from the fallback file and
        // module serve (a `HEAD` with no `Accept`) alike. It names the realm
        // and says nothing about the path, so a file that exists and a path
        // with nothing behind it answer the same. Each pair shares an
        // extension because the server names a content type from the path's
        // extension when a response carries none. The realm has no policy.
        test('a HEAD tells a caller who may not read the realm nothing about the path', async function (assert) {
          let callers: [string, string | undefined][] = [
            ['anonymous', undefined],
            ['unpermitted', `Bearer ${createJWT(testRealm, 'not-john')}`],
          ];
          let pairs = [
            ['/person.gts', '/nothing-is-here.gts'],
            ['/person-1.json', '/nothing-is-here.json'],
          ];
          for (let accept of [
            'application/vnd.card+source',
            '*/*',
            undefined,
          ]) {
            for (let pair of pairs) {
              let answers: {
                label: string;
                status: number;
                headers: Record<string, string>;
              }[] = [];
              for (let path of pair) {
                for (let [caller, authorization] of callers) {
                  let head = request.head(path);
                  if (accept) {
                    head = head.set('Accept', accept);
                  }
                  if (authorization) {
                    head = head.set('Authorization', authorization);
                  }
                  let response = await head;
                  let served = {
                    ...(response.headers as Record<string, string>),
                  };
                  delete served.date;
                  answers.push({
                    label: `${caller} HEAD ${path} (accept: ${accept ?? 'none'})`,
                    status: response.status,
                    headers: served,
                  });
                }
              }
              let [first, ...rest] = answers;
              assert.strictEqual(
                first.status,
                200,
                `${first.label} gets the discovery answer`,
              );
              assert.strictEqual(
                first.headers['x-boxel-realm-url'],
                testRealmHref,
                `${first.label} names the realm`,
              );
              for (let name of ['etag', 'last-modified']) {
                assert.notOk(
                  first.headers[name],
                  `${first.label} carries no ${name}`,
                );
              }
              for (let answer of rest) {
                assert.deepEqual(
                  { status: answer.status, headers: answer.headers },
                  { status: first.status, headers: first.headers },
                  `${answer.label} gets the same answer`,
                );
              }
            }
          }
        });

        test('a HEAD from a caller who may read the realm answers with the file’s own validators', async function (assert) {
          let authorization = `Bearer ${createJWT(testRealm, 'john', ['read'])}`;
          for (let accept of ['application/vnd.card+source', undefined]) {
            let head = request
              .head('/person.gts')
              .set('Authorization', authorization);
            if (accept) {
              head = head.set('Accept', accept);
            }
            let response = await head;
            let label = `accept: ${accept ?? 'none'}`;
            assert.strictEqual(response.status, 200, `${label}: HTTP 200`);
            assert.ok(response.headers['etag'], `${label}: carries an etag`);
          }
          let missing = await request
            .head('/nothing-is-here.gts')
            .set('Accept', 'application/vnd.card+source')
            .set('Authorization', authorization);
          assert.strictEqual(
            missing.status,
            404,
            'and a path with nothing behind it is a 404',
          );
        });

        test('200 with permission', async function (assert) {
          let response = await request
            .head('/person.gts')
            .set('Accept', 'application/vnd.card+source')
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, 'john', ['read'])}`,
            );

          assert.strictEqual(response.status, 200, 'HTTP 200 status');
          assert.strictEqual(
            response.headers['cache-control'],
            'private, max-age=0',
            'a realm that is not world-readable is never stored by a shared cache',
          );
        });
      });
    });

    module('card-source DELETE request', function (_hooks) {
      module('public writable realm', function (hooks) {
        setupPermissionedRealmCached(hooks, {
          fixture: 'realistic',
          realmURL,
          permissions: {
            '*': ['read', 'write'],
            '@node-test_realm:localhost': ['read', 'realm-owner'],
          },
          onRealmSetup,
        });

        let { getMessagesSince } = setupMatrixRoom(hooks, getRealmSetup);

        test('serves the request', async function (assert) {
          let entry = 'unused-card.gts';

          let response = await request
            .delete('/unused-card.gts')
            .set('Accept', 'application/vnd.card+source');

          assert.strictEqual(response.status, 204, 'HTTP 204 status');
          assert.strictEqual(
            response.get('X-boxel-realm-url'),
            testRealmHref,
            'realm url header is correct',
          );
          assert.strictEqual(
            response.get('X-boxel-realm-public-readable'),
            'true',
            'realm is public readable',
          );
          let cardFile = join(dir.name, entry);
          assert.false(existsSync(cardFile), 'card module does not exist');
        });

        test('broadcasts realm events', async function (assert) {
          let realmEventTimestampStart = Date.now();

          await request
            .delete('/unused-card.gts')
            .set('Accept', 'application/vnd.card+source');

          await expectIncrementalIndexEvent(
            `${testRealmURL}unused-card.gts`,
            realmEventTimestampStart,
            {
              assert,
              getMessagesSince,
              realm: testRealmHref,
              clientRequestId: ABSENT_OR_NULL_CLIENT_REQUEST_ID,
              versions: 'absent',
            },
          );
        });

        test('serves a card-source DELETE request for a card instance', async function (assert) {
          let entry = 'person-1';
          let response = await request
            .delete('/person-1')
            .set('Accept', 'application/vnd.card+source');

          assert.strictEqual(response.status, 204, 'HTTP 204 status');
          assert.strictEqual(
            response.get('X-boxel-realm-url'),
            testRealmHref,
            'realm url header is correct',
          );
          assert.strictEqual(
            response.get('X-boxel-realm-public-readable'),
            'true',
            'realm is public readable',
          );
          let cardFile = join(dir.name, entry);
          assert.false(existsSync(cardFile), 'card instance does not exist');
        });
      });

      module('permissioned realm', function (hooks) {
        setupPermissionedRealmCached(hooks, {
          fixture: 'realistic',
          realmURL,
          permissions: {
            john: ['read', 'write'],
            '@node-test_realm:localhost': ['read', 'realm-owner'],
          },
          onRealmSetup,
        });

        test('401 with invalid JWT', async function (assert) {
          let response = await request
            .delete('/unused-card.gts')
            .set('Accept', 'application/vnd.card+source')
            .set('Authorization', `Bearer invalid-token`);

          assert.strictEqual(response.status, 401, 'HTTP 401 status');
        });

        test('403 without permission', async function (assert) {
          let response = await request
            .delete('/unused-card.gts')
            .set('Accept', 'application/vnd.card+source')
            .set('Authorization', `Bearer ${createJWT(testRealm, 'not-john')}`);

          assert.strictEqual(response.status, 403, 'HTTP 403 status');
        });

        test('204 with permission', async function (assert) {
          let response = await request
            .delete('/unused-card.gts')
            .set('Accept', 'application/vnd.card+source')
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
            );

          assert.strictEqual(response.status, 204, 'HTTP 204 status');
        });
      });
    });

    module('card-source POST request', function (_hooks) {
      module('public writable realm', function (hooks) {
        setupPermissionedRealmCached(hooks, {
          fixture: 'simple',
          realmURL,
          permissions: {
            '*': ['read', 'write'],
            '@node-test_realm:localhost': ['read', 'realm-owner'],
          },
          onRealmSetup,
        });

        let { getMessagesSince } = setupMatrixRoom(hooks, getRealmSetup);

        test('serves a card-source POST request', async function (assert) {
          let entry = 'unused-card.gts';
          let response = await request
            .post('/unused-card.gts')
            .set('Accept', 'application/vnd.card+source')
            .send(`//TEST UPDATE\n${cardSrc}`);

          assert.strictEqual(response.status, 204, 'HTTP 204 status');
          assert.ok(
            response.headers['x-created'],
            'created date should be set for new GTS file',
          );
          assert.strictEqual(
            response.get('X-boxel-realm-url'),
            testRealmHref,
            'realm url header is correct',
          );
          assert.strictEqual(
            response.get('X-boxel-realm-public-readable'),
            'true',
            'realm is public readable',
          );

          let srcFile = join(dir.name, 'realm_server_1', 'test', entry);
          assert.ok(existsSync(srcFile), 'card src exists');
          let src = readFileSync(srcFile, { encoding: 'utf8' });
          assert.codeEqual(
            src,
            `//TEST UPDATE
          ${cardSrc}`,
          );
        });

        test('broadcasts realm events', async function (assert) {
          let realmEventTimestampStart = Date.now();

          await request
            .post('/unused-card.gts')
            .set('Accept', 'application/vnd.card+source')
            .send(`//TEST UPDATE\n${cardSrc}`);

          await expectIncrementalIndexEvent(
            `${testRealmURL}unused-card.gts`,
            realmEventTimestampStart,
            {
              assert,
              getMessagesSince,
              realm: testRealmHref,
              clientRequestId: null,
              versions: 'written',
            },
          );
        });

        test('serves a card-source POST request for a .txt file', async function (assert) {
          let response = await request
            .post('/hello-world.txt')
            .set('Accept', 'application/vnd.card+source')
            .send(`Hello World`);

          assert.strictEqual(response.status, 204, 'HTTP 204 status');

          let fileResponse = await request
            .get('/hello-world.txt')
            .set('Accept', 'application/vnd.card+source');
          assert.ok(
            fileResponse.headers['x-created'],
            'created date should be set for new TXT file',
          );

          let txtFile = join(
            dir.name,
            'realm_server_1',
            'test',
            'hello-world.txt',
          );
          assert.ok(existsSync(txtFile), 'file exists');
          let src = readFileSync(txtFile, { encoding: 'utf8' });
          assert.strictEqual(src, 'Hello World');
        });

        test('answers with the written file’s modification time and no body', async function (assert) {
          let response = await request
            .post('/last-modified-probe.gts')
            .set('Accept', 'application/vnd.card+source')
            .send(`//TEST UPDATE\n${cardSrc}`);

          assert.strictEqual(response.status, 204, 'HTTP 204 status');
          assert.strictEqual(response.text, '', 'the response carries no body');

          let lastModified = response.headers['last-modified'];
          assert.ok(lastModified, 'last-modified is set');
          // RFC 7231, which is how every other date header on this route is
          // spelled, and what a client comparing it against a date it sends
          // back needs it to be.
          assert.strictEqual(
            lastModified,
            formatRFC7231(new Date(lastModified).getTime()),
            'last-modified is an RFC 7231 date',
          );

          let stat = statSync(
            join(dir.name, 'realm_server_1', 'test', 'last-modified-probe.gts'),
          );
          // The sub-second mtime is in the message because the second a
          // file's time is reported in is decided by its fraction: one in the
          // last half-millisecond of a second is where a time taken from the
          // millisecond-rounded `Stats.mtime` disagrees with `mtimeMs`.
          assert.strictEqual(
            new Date(lastModified).getTime(),
            Math.floor(stat.mtimeMs / 1000) * 1000,
            `last-modified is the modification time of the file on disk (last-modified ${lastModified}, mtimeMs ${stat.mtimeMs})`,
          );
        });

        test('keeps the original creation time when a file is overwritten', async function (assert) {
          let first = await request
            .post('/rewritten.txt')
            .set('Accept', 'application/vnd.card+source')
            .send('first');
          assert.strictEqual(first.status, 204, 'first write returns 204');
          assert.ok(
            first.headers['x-created'],
            'x-created is set on the write that creates it',
          );

          // Backdated so the second write has something to be wrong about.
          // `created_at` has one-second resolution and two requests land in
          // the same second, so without this the two headers compare equal
          // whether the stored value is kept or restamped.
          let backdated = 1600000000;
          await query(dbAdapter, [
            'UPDATE realm_file_meta SET created_at =',
            param(backdated),
            'WHERE realm_url =',
            param(testRealmHref),
            'AND file_path =',
            param('rewritten.txt'),
          ]);

          let second = await request
            .post('/rewritten.txt')
            .set('Accept', 'application/vnd.card+source')
            .send('second');
          assert.strictEqual(second.status, 204, 'second write returns 204');
          // A file is created once. Every later write to it reports that same
          // moment, so `x-created` is the age of the file rather than the age
          // of the bytes currently in it.
          assert.strictEqual(
            second.headers['x-created'],
            formatRFC7231(backdated * 1000),
            'x-created still reports when the file was first written',
          );

          let src = readFileSync(
            join(dir.name, 'realm_server_1', 'test', 'rewritten.txt'),
            { encoding: 'utf8' },
          );
          assert.strictEqual(src, 'second', 'the file holds the second write');
        });

        test('writes a card instance’s raw json verbatim and indexes it as a card', async function (assert) {
          let since = Date.now();
          // Spelled by hand rather than serialized, so what the realm stores
          // can be compared against it character for character: this route
          // writes a card's stored source without reformatting it.
          let raw = `{
  "data": {
    "type": "card",
    "attributes": {
      "firstName": "Mango"
    },
    "meta": {
      "adoptsFrom": {
        "module": "./person.gts",
        "name": "Person"
      }
    }
  }
}`;
          let response = await request
            .post('/raw-instance.json')
            .set('Accept', 'application/vnd.card+source')
            .send(raw);

          assert.strictEqual(response.status, 204, 'HTTP 204 status');

          let src = readFileSync(
            join(dir.name, 'realm_server_1', 'test', 'raw-instance.json'),
            { encoding: 'utf8' },
          );
          assert.strictEqual(
            src,
            raw,
            'the stored bytes are the posted bytes, unreformatted',
          );

          // This route returns before indexing, and a reader is never held on
          // a write it did not make, so the card becomes readable only once
          // the index has caught up. The event is what says it has.
          await expectIncrementalIndexEvent(
            `${testRealmURL}raw-instance.json`,
            since,
            {
              assert,
              getMessagesSince,
              realm: testRealmHref,
              clientRequestId: null,
              versions: 'written',
            },
          );

          let indexed = await request
            .get('/raw-instance')
            .set('Accept', 'application/vnd.card+json');
          assert.strictEqual(
            indexed.status,
            200,
            `the written bytes index as a card: ${indexed.text}`,
          );
          let json = indexed.body as LooseSingleCardDocument;
          assert.strictEqual(
            json.data.attributes?.firstName,
            'Mango',
            'the indexed card carries the posted values',
          );
        });

        test('enqueues one incremental index job per write', async function (assert) {
          let baseline = await maxIncrementalIndexJobId();

          await request
            .post('/one-job.gts')
            .set('Accept', 'application/vnd.card+source')
            .send(`//TEST UPDATE\n${cardSrc}`);
          await testRealm.incrementalIndexing();

          let jobs = await incrementalIndexJobsSince(baseline);
          assert.strictEqual(
            jobs.length,
            1,
            `one incremental index job for one write (ids: ${jobs
              .map((job) => job.id)
              .join(', ')})`,
          );
        });

        test('a write of the bytes already stored queues no index job and leaves the file alone', async function (assert) {
          let source = `//TEST UNCHANGED\n${cardSrc}`;
          let first = await request
            .post('/unchanged-source.gts')
            .set('Accept', 'application/vnd.card+source')
            .send(source);
          assert.strictEqual(first.status, 204, 'first write returns 204');
          await testRealm.incrementalIndexing();
          let filePath = join(
            dir.name,
            'realm_server_1',
            'test',
            'unchanged-source.gts',
          );
          let mtimeBefore = statSync(filePath).mtimeMs;
          let baseline = await maxIncrementalIndexJobId();

          let second = await request
            .post('/unchanged-source.gts')
            .set('Accept', 'application/vnd.card+source')
            .send(source);
          await testRealm.incrementalIndexing();

          assert.strictEqual(second.status, 204, 'second write returns 204');
          assert.deepEqual(
            await incrementalIndexJobsSince(baseline),
            [],
            'nothing is queued for a write that changes no bytes',
          );
          assert.strictEqual(
            statSync(filePath).mtimeMs,
            mtimeBefore,
            'the file is not rewritten',
          );
          assert.strictEqual(
            second.headers['last-modified'],
            first.headers['last-modified'],
            'the response reports the modification time the file already has',
          );
        });

        test('returns once the bytes are durable, with indexing still queued', async function (assert) {
          let since = Date.now();
          let baseline = await maxIncrementalIndexJobId();

          let response = await request
            .post('/durable-before-indexed.gts')
            .set('Accept', 'application/vnd.card+source')
            .send(`//TEST UPDATE\n${cardSrc}`);

          assert.strictEqual(response.status, 204, 'HTTP 204 status');
          // Durable at the moment the response lands: a caller holding the
          // 204 can read the file back from disk.
          assert.strictEqual(
            readFileSync(
              join(
                dir.name,
                'realm_server_1',
                'test',
                'durable-before-indexed.gts',
              ),
              { encoding: 'utf8' },
            ),
            `//TEST UPDATE\n${cardSrc}`,
            'the posted bytes are on disk when the response lands',
          );
          // The write queued its indexing rather than performing it: the job
          // exists and has not finished. Read from the queue rather than from
          // the absence of a broadcast, because "no event yet" is a race
          // against a live worker that would fail this test on the run where
          // indexing happens to win, and would match any event in the realm
          // rather than this file's.
          let queued = await incrementalIndexJobsSince(baseline);
          assert.strictEqual(
            queued.length,
            1,
            `the write queued one index job (ids: ${queued
              .map((job) => job.id)
              .join(', ')})`,
          );
          assert.notStrictEqual(
            queued[0].status,
            'resolved',
            `indexing had not finished when the response landed (status: ${queued[0].status})`,
          );

          // It still runs; the route defers the work rather than skipping it.
          await expectIncrementalIndexEvent(
            `${testRealmURL}durable-before-indexed.gts`,
            since,
            {
              assert,
              getMessagesSince,
              realm: testRealmHref,
              clientRequestId: null,
              versions: 'written',
            },
          );
        });

        test('removes file meta on delete', async function (assert) {
          // ensure an existing file (write like hello-world first)
          let reqPath = '/hello-world.txt';
          let dbPath = 'hello-world.txt';
          let post = await request
            .post(reqPath)
            .set('Accept', 'application/vnd.card+source')
            .send('hello-world');
          assert.strictEqual(post.status, 204, 'HTTP 204 status');
          assert.ok(
            post.headers['x-created'],
            'created header present on POST',
          );

          // row exists in realm_file_meta
          let rowsBefore = await query(dbAdapter, [
            'SELECT created_at FROM realm_file_meta WHERE realm_url =',
            param(testRealmHref),
            'AND file_path =',
            param(dbPath),
          ]);
          assert.strictEqual(
            rowsBefore.length,
            1,
            'meta row exists after POST',
          );

          // delete the file
          let del = await request
            .delete(reqPath)
            .set('Accept', 'application/vnd.card+source');
          assert.strictEqual(del.status, 204, 'HTTP 204 status');

          // row removed from realm_file_meta
          let rowsAfter = await query(dbAdapter, [
            'SELECT 1 FROM realm_file_meta WHERE realm_url =',
            param(testRealmHref),
            'AND file_path =',
            param(dbPath),
          ]);
          assert.strictEqual(
            rowsAfter.length,
            0,
            'meta row removed after DELETE',
          );
        });

        test('can serialize a card instance correctly after card definition is changed', async function (assert) {
          let realmEventTimestampStart = Date.now();

          // create a card def
          {
            let response = await request
              .post('/test-card.gts')
              .set('Accept', 'application/vnd.card+source').send(`
                import { contains, field, CardDef } from '@cardstack/base/card-api';
                import StringField from '@cardstack/base/string';

                export class TestCard extends CardDef {
                  @field field1 = contains(StringField);
                  @field field2 = contains(StringField);
                }
              `);

            assert.strictEqual(response.status, 204, 'HTTP 204 status');
          }

          // make an instance of the card def
          let maybeId: string | undefined;
          {
            let response = await request
              .post('/')
              .send({
                data: {
                  type: 'card',
                  attributes: {
                    field1: 'a',
                    field2: 'b',
                  },
                  meta: {
                    adoptsFrom: {
                      module: `${testRealmURL}test-card`,
                      name: 'TestCard',
                    },
                  },
                },
              })
              .set('Accept', 'application/vnd.card+json');

            assert.strictEqual(response.status, 201, 'HTTP 201 status');
            maybeId = response.body.data.id;
          }
          if (!maybeId) {
            assert.ok(false, 'new card identifier was undefined');
            // eslint-disable-next-line qunit/no-early-return
            return;
          }
          let id = maybeId;

          // modify field. The +source POST indexes deferred, and only an
          // identified reader waits on their own pending indexing (a
          // credential-less read never waits — anonymous writes are
          // unsupported), so this write and the read that depends on it
          // authenticate as the same user; authorization still comes from
          // the realm's public write permission.
          {
            let response = await request
              .post('/test-card.gts')
              .set('Accept', 'application/vnd.card+source')
              .set(
                'Authorization',
                `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
              ).send(`
                import { contains, field, CardDef } from '@cardstack/base/card-api';
                import StringField from '@cardstack/base/string';

                export class TestCard extends CardDef {
                  @field field1 = contains(StringField);
                  @field field2a = contains(StringField); // rename field2 -> field2a
                }
              `);

            assert.strictEqual(response.status, 204, 'HTTP 204 status');
          }

          // verify serialization matches new card def
          {
            let response = await request
              .get(new URL(id).pathname)
              .set('Accept', 'application/vnd.card+json')
              .set(
                'Authorization',
                `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
              );

            assert.strictEqual(response.status, 200, 'HTTP 200 status');
            let json = response.body;
            assert.deepEqual(json.data.attributes, {
              field1: 'a',
              field2a: null,
              cardTitle: 'Untitled Card',
              cardDescription: null,
              cardThumbnailURL: null,
              cardInfo,
            });
          }

          // set value on renamed field
          {
            let response = await request
              .patch(new URL(id).pathname)
              .send({
                data: {
                  type: 'card',
                  attributes: {
                    field2a: 'c',
                  },
                  meta: {
                    adoptsFrom: {
                      module: `${testRealmURL}test-card`,
                      name: 'TestCard',
                    },
                  },
                },
              })
              .set('Accept', 'application/vnd.card+json');

            assert.strictEqual(response.status, 200, 'HTTP 200 status');
            assert.strictEqual(
              response.get('X-boxel-realm-url'),
              testRealmHref,
              'realm url header is correct',
            );
            assert.strictEqual(
              response.get('X-boxel-realm-public-readable'),
              'true',
              'realm is public readable',
            );

            let json = response.body;
            assert.deepEqual(json.data.attributes, {
              field1: 'a',
              field2a: 'c',
              cardTitle: 'Untitled Card',
              cardDescription: null,
              cardThumbnailURL: null,
              cardInfo,
            });
          }

          // verify file serialization is correct
          {
            let localPath = new RealmPaths(testRealmURL).local(new URL(id));
            let jsonFile = `${join(
              dir.name,
              'realm_server_1',
              'test',
              localPath,
            )}.json`;
            let doc = JSON.parse(
              readFileSync(jsonFile, { encoding: 'utf8' }),
            ) as LooseSingleCardDocument;
            assert.deepEqual(
              doc,
              {
                data: {
                  type: 'card',
                  attributes: {
                    field1: 'a',
                    field2a: 'c',
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('../test-card'),
                      name: 'TestCard',
                    },
                  },
                },
              },
              'instance serialized to filesystem correctly',
            );
          }

          // verify instance GET is correct
          {
            let response = await request
              .get(new URL(id).pathname)
              .set('Accept', 'application/vnd.card+json');

            assert.strictEqual(response.status, 200, 'HTTP 200 status');
            let json = response.body;
            assert.deepEqual(json.data.attributes, {
              field1: 'a',
              field2a: 'c',
              cardTitle: 'Untitled Card',
              cardDescription: null,
              cardThumbnailURL: null,
              cardInfo,
            });
          }

          let initiation = (updatedFile: string) => ({
            type: APP_BOXEL_REALM_EVENT_TYPE,
            content: {
              eventName: 'index',
              indexType: 'incremental-index-initiation',
              updatedFile,
              realmURL: testRealmURL.href,
            },
          });
          let incremental = (invalidations: string[]) => ({
            type: APP_BOXEL_REALM_EVENT_TYPE,
            content: {
              eventName: 'index',
              indexType: 'incremental',
              invalidations,
              clientRequestId: null,
              realmURL: testRealmURL.href,
            },
          });
          // One initiation and one incremental event for each of the four
          // writes, in the order the test makes them: the module, the
          // instance, the module again, the instance again.
          let expected = [
            initiation(`${testRealmURL}test-card.gts`),
            incremental([`${testRealmURL}test-card.gts`]),
            initiation(`${id}.json`),
            incremental([id]),
            initiation(`${testRealmURL}test-card.gts`),
            incremental([`${testRealmURL}test-card.gts`, id]),
            initiation(`${id}.json`),
            incremental([id]),
          ];

          // The realm hands each event to the room without waiting for it to
          // be delivered, so the room can still be behind the last response
          // this test received. Read until every expected event has arrived,
          // or until the wait runs out and the assertions below say which
          // one did not.
          let messages: MatrixEvent[] = [];
          let claims: (MatrixEvent | undefined)[] = [];
          let messagesReadAt: number;
          let deliveryDeadline = Date.now() + 5000;
          for (;;) {
            messages = await getMessagesSince(realmEventTimestampStart);
            messagesReadAt = Date.now();
            claims = claimRealmEvents(messages, expected);
            if (claims.every(Boolean) || messagesReadAt >= deliveryDeadline) {
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 250));
          }

          // A miss is an event that never reached the room, one that reached
          // it only after the wait ran out, or one that arrived carrying
          // members the comparison does not expect. One more read a little
          // later separates the first two, and every realm event that read
          // returns, whole and with its timestamp, shows the third.
          let lateRead:
            | {
                at: number;
                messages: MatrixEvent[];
                claims: (MatrixEvent | undefined)[];
              }
            | undefined;
          if (!claims.every(Boolean)) {
            await new Promise((resolve) => setTimeout(resolve, 2000));
            let lateMessages = await getMessagesSince(realmEventTimestampStart);
            lateRead = {
              at: Date.now(),
              messages: lateMessages,
              claims: claimRealmEvents(lateMessages, expected),
            };
          }

          for (let [index, expectedEvent] of expected.entries()) {
            let actualEvent = claims[index];
            if (!actualEvent && lateRead) {
              console.error(
                `[card-source-endpoints-test] expected realm event ${index} ${JSON.stringify(
                  expectedEvent.content,
                )} was not in the read at ${messagesReadAt}; a later read at ${
                  lateRead.at
                } ${
                  lateRead.claims[index] ? 'found it' : 'did not find it either'
                }. Realm events since ${realmEventTimestampStart} in the later read: ${JSON.stringify(
                  lateRead.messages
                    .filter((m) => m.type === APP_BOXEL_REALM_EVENT_TYPE)
                    .map((m) => ({
                      ts: m.origin_server_ts,
                      content: m.content,
                    })),
                )}`,
              );
            }

            let generation = (actualEvent?.content as any)?.generation;
            if (generation !== undefined) {
              let hasPositiveGeneration =
                typeof generation === 'number' && generation > 0;
              assert.true(
                hasPositiveGeneration,
                `incremental event carries a positive generation: ${generation}`,
              );
            }
            assert.deepEqual(
              withoutFixtureVaryingMembers(actualEvent?.content),
              expectedEvent.content,
              'expected event was broadcast',
            );
          }
        });
      });

      module('public writable realm with size limit', function (hooks) {
        // Carry the same file/audio/video limits as the binary size-limit
        // module below so both share one cached template (the template cache
        // key includes the limits). The audio/video limits are inert for this
        // module's single .gts test but let it dedupe the template build.
        setupPermissionedRealmCached(hooks, {
          fixture: 'simple',
          realmURL,
          permissions: {
            '*': ['read', 'write'],
            '@node-test_realm:localhost': ['read', 'realm-owner'],
          },
          fileSizeLimitBytes: 512,
          audioSizeLimitBytes: 2048,
          videoSizeLimitBytes: 8192,
          onRealmSetup,
        });

        test('returns 413 when source payload exceeds size limit', async function (assert) {
          let oversized = 'a'.repeat(2048);
          let response = await request
            .post('/too-large.gts')
            .set('Accept', 'application/vnd.card+source')
            .send(oversized);

          assert.strictEqual(response.status, 413, 'HTTP 413 status');
          assert.strictEqual(
            response.body.errors[0].title,
            'Payload Too Large',
            'error title is correct',
          );
          assert.strictEqual(
            response.body.errors[0].status,
            413,
            'error status is correct',
          );
          assert.ok(
            response.body.errors[0].message.includes('File size'),
            'error message mentions file size',
          );
        });
      });

      module('permissioned realm', function (hooks) {
        setupPermissionedRealmCached(hooks, {
          fixture: 'simple',
          realmURL,
          permissions: {
            john: ['read', 'write'],
            '@node-test_realm:localhost': ['read', 'realm-owner'],
          },
          onRealmSetup,
        });

        test('401 with invalid JWT', async function (assert) {
          let response = await request
            .post('/unused-card.gts')
            .set('Accept', 'application/vnd.card+source')
            .send(`//TEST UPDATE\n${cardSrc}`)
            .set('Authorization', `Bearer invalid-token`);

          assert.strictEqual(response.status, 401, 'HTTP 401 status');
        });

        test('401 without a JWT', async function (assert) {
          let response = await request
            .post('/unused-card.gts')
            .set('Accept', 'application/vnd.card+source')
            .send(`//TEST UPDATE\n${cardSrc}`); // no Authorization header

          assert.strictEqual(response.status, 401, 'HTTP 401 status');
        });

        test('403 without permission', async function (assert) {
          let response = await request
            .post('/unused-card.gts')
            .set('Accept', 'application/vnd.card+source')
            .send(`//TEST UPDATE\n${cardSrc}`)
            .set('Authorization', `Bearer ${createJWT(testRealm, 'not-john')}`);

          assert.strictEqual(response.status, 403, 'HTTP 403 status');
        });

        test('204 with permission', async function (assert) {
          let response = await request
            .post('/unused-card.gts')
            .set('Accept', 'application/vnd.card+source')
            .send(`//TEST UPDATE\n${cardSrc}`)
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
            );

          assert.strictEqual(response.status, 204, 'HTTP 204 status');
        });

        test('image GET on a non-public realm uses private Cache-Control', async function (assert) {
          let bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
          let jwt = createJWT(testRealm, 'john', ['read', 'write']);

          await request
            .post('/private-icon.png')
            .set('Content-Type', 'application/octet-stream')
            .set('Authorization', `Bearer ${jwt}`)
            .send(Buffer.from(bytes));

          let response = await request
            .get('/private-icon.png')
            .set('Accept', 'image/*')
            .set('Authorization', `Bearer ${jwt}`);

          assert.strictEqual(response.status, 200, 'HTTP 200 status');
          assert.strictEqual(
            response.headers['cache-control'],
            'private, max-age=60, must-revalidate',
            'auth-gated image uses private Cache-Control so shared caches cannot serve it to other users',
          );
        });
      });
    });

    module('binary file POST request', function (_hooks) {
      module('public writable realm', function (hooks) {
        setupPermissionedRealmCached(hooks, {
          fixture: 'simple',
          realmURL,
          permissions: {
            '*': ['read', 'write'],
            '@node-test_realm:localhost': ['read', 'realm-owner'],
          },
          onRealmSetup,
        });

        let { getMessagesSince } = setupMatrixRoom(hooks, getRealmSetup);

        test('a binary file POST the staging area has no room for is a 503 the caller may retry in a second', async function (assert) {
          let staging = uploadStaging as unknown as { limit: number };
          let limit = staging.limit;
          staging.limit = 1;
          let response;
          try {
            response = await request
              .post('/no-room.png')
              .set('Content-Type', 'application/octet-stream')
              .send(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
          } finally {
            staging.limit = limit;
          }
          assert.strictEqual(response.status, 503, 'HTTP 503 status');
          assert.strictEqual(response.headers['retry-after'], '1');
          assert.true(
            response.text.includes('Upload staging capacity exhausted'),
            response.text,
          );
          assert.false(
            fsExtra.existsSync(
              join(dir.name, 'realm_server_1', 'test', 'no-room.png'),
            ),
            'nothing is written',
          );
        });

        test('serves a binary file POST request', async function (assert) {
          let bytes = new Uint8Array([
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe,
          ]);
          let response = await request
            .post('/test-image.png')
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from(bytes));

          assert.strictEqual(response.status, 204, 'HTTP 204 status');
          assert.ok(
            response.headers['x-created'],
            'created date should be set for new binary file',
          );

          let filePath = join(
            dir.name,
            'realm_server_1',
            'test',
            'test-image.png',
          );
          assert.ok(existsSync(filePath), 'binary file exists on disk');
          let fileBytes = readFileSync(filePath);
          assert.deepEqual(
            new Uint8Array(fileBytes),
            bytes,
            'file bytes match uploaded bytes',
          );
        });

        test('card source GET returns correct content-type for image files', async function (assert) {
          let bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
          await request
            .post('/photo.png')
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from(bytes));

          let response = await request
            .get('/photo.png')
            .set('Accept', 'application/vnd.card+source');

          assert.strictEqual(response.status, 200, 'HTTP 200 status');
          assert.strictEqual(
            response.headers['content-type'],
            'image/png',
            'content-type is image/png for .png files',
          );
        });

        test('image GET returns explicit Cache-Control for browser image requests', async function (assert) {
          let bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
          await request
            .post('/icon.png')
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from(bytes));

          let response = await request
            .get('/icon.png')
            .set('Accept', 'image/*');

          assert.strictEqual(response.status, 200, 'HTTP 200 status');
          assert.strictEqual(
            response.headers['content-type'],
            'image/png',
            'content-type is image/png for .png files',
          );
          assert.strictEqual(
            response.headers['cache-control'],
            'public, max-age=60, stale-while-revalidate=86400',
            'image responses set an explicit Cache-Control instead of relying on Last-Modified heuristics',
          );
          assert.ok(
            response.headers['etag'],
            'ETag header is present so browsers can revalidate when the image changes',
          );
        });

        test('image GET returns the same Cache-Control when requested via card+source Accept', async function (assert) {
          let bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
          await request
            .post('/bg.png')
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from(bytes));

          let response = await request
            .get('/bg.png')
            .set('Accept', 'application/vnd.card+source');

          assert.strictEqual(response.status, 200, 'HTTP 200 status');
          assert.strictEqual(
            response.headers['cache-control'],
            'public, max-age=60, stale-while-revalidate=86400',
            'image Cache-Control applies regardless of Accept header',
          );
        });

        test('image 304 response carries Cache-Control, ETag, and Last-Modified', async function (assert) {
          let bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
          await request
            .post('/revalidate.png')
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from(bytes));

          let first = await request
            .get('/revalidate.png')
            .set('Accept', 'image/*');
          let etag = first.headers['etag'];
          assert.ok(etag, 'first response has ETag');

          let second = await request
            .get('/revalidate.png')
            .set('Accept', 'image/*')
            .set('If-None-Match', etag);

          assert.strictEqual(second.status, 304, 'HTTP 304 status');
          assert.strictEqual(
            second.headers['cache-control'],
            'public, max-age=60, stale-while-revalidate=86400',
            '304 responses include Cache-Control so browsers can refresh their cached directive',
          );
          assert.strictEqual(
            second.headers['etag'],
            etag,
            '304 echoes the matched ETag (RFC 9110)',
          );
          assert.ok(
            second.headers['last-modified'],
            '304 includes Last-Modified so caches can update stored metadata',
          );
        });

        test('non-image file GET keeps max-age=0 Cache-Control', async function (assert) {
          let bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]); // %PDF
          await request
            .post('/doc.pdf')
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from(bytes));

          let response = await request
            .get('/doc.pdf')
            .set('Accept', 'application/vnd.card+source');

          assert.strictEqual(response.status, 200, 'HTTP 200 status');
          assert.strictEqual(
            response.headers['cache-control'],
            'public, max-age=0',
            'non-image files keep the default revalidate-always Cache-Control',
          );
        });

        test('card source GET returns correct content-type for PDF files', async function (assert) {
          let bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]); // %PDF
          await request
            .post('/report.pdf')
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from(bytes));

          let response = await request
            .get('/report.pdf')
            .set('Accept', 'application/vnd.card+source');

          assert.strictEqual(response.status, 200, 'HTTP 200 status');
          assert.strictEqual(
            response.headers['content-type'],
            'application/pdf',
            'content-type is application/pdf for .pdf files',
          );
        });

        test('card source GET returns correct content-type for audio files', async function (assert) {
          let bytes = new Uint8Array([0x49, 0x44, 0x33]); // ID3
          await request
            .post('/clip.mp3')
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from(bytes));

          let response = await request
            .get('/clip.mp3')
            .set('Accept', 'application/vnd.card+source');

          assert.strictEqual(response.status, 200, 'HTTP 200 status');
          assert.strictEqual(
            response.headers['content-type'],
            'audio/mpeg',
            'content-type is audio/mpeg for .mp3 files',
          );
        });

        test('card source GET returns correct content-type for video files', async function (assert) {
          let bytes = new Uint8Array([0x00, 0x00, 0x00, 0x1c]);
          await request
            .post('/demo.mp4')
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from(bytes));

          let response = await request
            .get('/demo.mp4')
            .set('Accept', 'application/vnd.card+source');

          assert.strictEqual(response.status, 200, 'HTTP 200 status');
          assert.strictEqual(
            response.headers['content-type'],
            'video/mp4',
            'content-type is video/mp4 for .mp4 files',
          );
        });

        test('creates file metadata for binary upload', async function (assert) {
          let bytes = new Uint8Array([0x00, 0x01, 0x02, 0x03]);
          await request
            .post('/meta-test.bin')
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from(bytes));

          let rows = await query(dbAdapter, [
            'SELECT content_hash FROM realm_file_meta WHERE realm_url =',
            param(testRealmHref),
            'AND file_path =',
            param('meta-test.bin'),
          ]);
          assert.strictEqual(rows.length, 1, 'file meta row exists');
          assert.ok(rows[0].content_hash, 'content hash is set');
        });

        test('overwrites existing binary file', async function (assert) {
          let bytes1 = new Uint8Array([0x01, 0x02, 0x03]);
          let bytes2 = new Uint8Array([0x04, 0x05, 0x06]);

          let response1 = await request
            .post('/overwrite-test.bin')
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from(bytes1));
          assert.strictEqual(response1.status, 204, 'first upload returns 204');

          let response2 = await request
            .post('/overwrite-test.bin')
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from(bytes2));
          assert.strictEqual(
            response2.status,
            204,
            'second upload returns 204',
          );

          let filePath = join(
            dir.name,
            'realm_server_1',
            'test',
            'overwrite-test.bin',
          );
          let fileBytes = readFileSync(filePath);
          assert.deepEqual(
            new Uint8Array(fileBytes),
            bytes2,
            'file contains second upload bytes',
          );
        });

        test('answers a binary upload with the file’s modification time and no body', async function (assert) {
          let response = await request
            .post('/upload-headers.bin')
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from(new Uint8Array([0xde, 0xad, 0xbe, 0xef])));

          assert.strictEqual(response.status, 204, 'HTTP 204 status');
          assert.strictEqual(response.text, '', 'the response carries no body');

          let lastModified = response.headers['last-modified'];
          assert.ok(lastModified, 'last-modified is set');
          assert.strictEqual(
            lastModified,
            formatRFC7231(new Date(lastModified).getTime()),
            'last-modified is an RFC 7231 date',
          );

          let stat = statSync(
            join(dir.name, 'realm_server_1', 'test', 'upload-headers.bin'),
          );
          assert.strictEqual(
            new Date(lastModified).getTime(),
            Math.floor(stat.mtimeMs / 1000) * 1000,
            'last-modified is the modification time of the file on disk',
          );
        });

        test('keeps the original creation time when a binary file is overwritten', async function (assert) {
          let first = await request
            .post('/rewritten.bin')
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from(new Uint8Array([0x01])));
          assert.strictEqual(first.status, 204, 'first upload returns 204');
          assert.ok(
            first.headers['x-created'],
            'x-created is set on the upload that creates it',
          );

          // Backdated for the same reason as the source-route twin: two
          // uploads land in one second, so an unmoved header proves nothing
          // until the stored value differs from now.
          let backdated = 1600000000;
          await query(dbAdapter, [
            'UPDATE realm_file_meta SET created_at =',
            param(backdated),
            'WHERE realm_url =',
            param(testRealmHref),
            'AND file_path =',
            param('rewritten.bin'),
          ]);

          let second = await request
            .post('/rewritten.bin')
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from(new Uint8Array([0x02])));
          assert.strictEqual(second.status, 204, 'second upload returns 204');
          assert.strictEqual(
            second.headers['x-created'],
            formatRFC7231(backdated * 1000),
            'x-created still reports when the file was first written',
          );
        });

        test('enqueues one incremental index job per binary upload', async function (assert) {
          let baseline = await maxIncrementalIndexJobId();

          await request
            .post('/one-job.bin')
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from(new Uint8Array([0x0f, 0x0e])));
          await testRealm.incrementalIndexing();

          let jobs = await incrementalIndexJobsSince(baseline);
          assert.strictEqual(
            jobs.length,
            1,
            `one incremental index job for one upload (ids: ${jobs
              .map((job) => job.id)
              .join(', ')})`,
          );
        });

        // Large enough that the stored file is read back in several chunks,
        // so the comparison has to carry its position across chunk
        // boundaries rather than finishing inside the first one.
        function multiChunkBytes(): Uint8Array {
          let bytes = new Uint8Array(200 * 1024);
          for (let i = 0; i < bytes.length; i++) {
            bytes[i] = i % 251;
          }
          return bytes;
        }

        test('a binary upload of the bytes already stored queues no index job and leaves the file alone', async function (assert) {
          let bytes = multiChunkBytes();
          let first = await request
            .post('/unchanged-upload.bin')
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from(bytes));
          assert.strictEqual(first.status, 204, 'first upload returns 204');
          await testRealm.incrementalIndexing();
          let filePath = join(
            dir.name,
            'realm_server_1',
            'test',
            'unchanged-upload.bin',
          );
          let mtimeBefore = statSync(filePath).mtimeMs;
          let baseline = await maxIncrementalIndexJobId();

          let second = await request
            .post('/unchanged-upload.bin')
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from(bytes));
          await testRealm.incrementalIndexing();

          assert.strictEqual(second.status, 204, 'second upload returns 204');
          assert.deepEqual(
            await incrementalIndexJobsSince(baseline),
            [],
            'nothing is queued for an upload that changes no bytes',
          );
          assert.strictEqual(
            statSync(filePath).mtimeMs,
            mtimeBefore,
            'the file is not rewritten',
          );
          assert.strictEqual(
            second.headers['last-modified'],
            first.headers['last-modified'],
            'the response reports the modification time the file already has',
          );
        });

        test('a binary upload of the bytes already stored is still indexed when the index holds no row built from them', async function (assert) {
          let bytes = multiChunkBytes();
          let fileURL = `${testRealmHref}unindexed-upload.bin`;
          await request
            .post('/unindexed-upload.bin')
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from(bytes));
          await testRealm.incrementalIndexing();
          // Stands in for an upload whose bytes landed and whose queue insert
          // then failed: the file is on disk and the index never caught up.
          await query(dbAdapter, [
            'DELETE FROM boxel_index WHERE url =',
            param(fileURL),
          ]);
          let baseline = await maxIncrementalIndexJobId();

          let response = await request
            .post('/unindexed-upload.bin')
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from(bytes));
          await testRealm.incrementalIndexing();

          assert.strictEqual(response.status, 204, 'HTTP 204 status');
          assert.strictEqual(
            (await incrementalIndexJobsSince(baseline)).length,
            1,
            'the repeated upload queues the index pass its bytes never got',
          );
          let rows = await query(dbAdapter, [
            `SELECT url FROM boxel_index WHERE type = 'file' AND url =`,
            param(fileURL),
          ]);
          assert.strictEqual(rows.length, 1, 'the file is back in the index');
        });

        test('a binary upload the same length as the stored file but differing in its last byte is written and indexed', async function (assert) {
          let bytes = multiChunkBytes();
          await request
            .post('/last-byte-differs.bin')
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from(bytes));
          await testRealm.incrementalIndexing();
          let baseline = await maxIncrementalIndexJobId();

          let changed = bytes.slice();
          changed[changed.length - 1] = changed[changed.length - 1]! ^ 0xff;
          let response = await request
            .post('/last-byte-differs.bin')
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from(changed));
          await testRealm.incrementalIndexing();

          assert.strictEqual(response.status, 204, 'HTTP 204 status');
          assert.strictEqual(
            (await incrementalIndexJobsSince(baseline)).length,
            1,
            'the changed upload is indexed',
          );
          let fileBytes = readFileSync(
            join(dir.name, 'realm_server_1', 'test', 'last-byte-differs.bin'),
          );
          assert.true(
            Buffer.from(changed).equals(fileBytes),
            'the file holds the changed bytes',
          );
        });

        test('broadcasts realm events for binary upload', async function (assert) {
          let realmEventTimestampStart = Date.now();

          await request
            .post('/event-test.bin')
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from(new Uint8Array([0xca, 0xfe])));

          await expectIncrementalIndexEvent(
            `${testRealmURL}event-test.bin`,
            realmEventTimestampStart,
            {
              assert,
              getMessagesSince,
              realm: testRealmHref,
              clientRequestId: null,
              versions: 'written',
            },
          );
        });
      });

      module(
        'public writable realm with size limit for binary',
        function (hooks) {
          setupPermissionedRealmCached(hooks, {
            fixture: 'simple',
            realmURL,
            permissions: {
              '*': ['read', 'write'],
              '@node-test_realm:localhost': ['read', 'realm-owner'],
            },
            fileSizeLimitBytes: 512,
            audioSizeLimitBytes: 2048,
            videoSizeLimitBytes: 8192,
            onRealmSetup,
          });

          async function streamUpload(
            path: string,
            declaredLength?: number,
            chunks?: Buffer[],
          ): Promise<number | undefined> {
            return new Promise((resolve, reject) => {
              let upload = httpRequest(
                new URL(path, realmURL),
                {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/octet-stream',
                    ...(declaredLength === undefined
                      ? { 'Transfer-Encoding': 'chunked' }
                      : { 'Content-Length': declaredLength }),
                  },
                },
                (response) => {
                  response.resume();
                  response.once('end', () => {
                    resolve(response.statusCode);
                    upload.destroy();
                  });
                },
              );
              upload.on('error', reject);
              upload.flushHeaders();
              // Undefined deliberately leaves the body unsent: the server has
              // to refuse from headers instead of waiting for those bytes.
              if (chunks) {
                for (let chunk of chunks) upload.write(chunk);
                upload.end();
              }
            });
          }

          test('rejects an oversized declared length without waiting for a body', async function (assert) {
            assert.strictEqual(await streamUpload('no-body.bin', 4096), 413);
            assert.false(
              existsSync(
                join(dir.name, 'realm_server_1', 'test', 'no-body.bin'),
              ),
            );
            assert.false(
              readdirSync(join(dir.name, 'realm_server_1', 'test')).some(
                (name) => name.endsWith('.boxel-partial'),
              ),
            );
          });

          test('accepts binary bytes without Content-Length and records actual size', async function (assert) {
            assert.strictEqual(
              await streamUpload('chunked.bin', undefined, [
                Buffer.from([0, 255]),
                Buffer.from([128, 3]),
              ]),
              204,
            );
            assert.deepEqual(
              [
                ...readFileSync(
                  join(dir.name, 'realm_server_1', 'test', 'chunked.bin'),
                ),
              ],
              [0, 255, 128, 3],
            );
            let rows = await query(dbAdapter, [
              'SELECT content_size FROM realm_file_meta WHERE realm_url =',
              param(testRealm.url),
              'AND file_path =',
              param('chunked.bin'),
            ]);
            assert.strictEqual(Number(rows[0].content_size), 4);
          });

          test('cuts off an oversized chunked body without publishing or metadata', async function (assert) {
            assert.strictEqual(
              await streamUpload('too-many.bin', undefined, [
                Buffer.alloc(256),
                Buffer.alloc(512),
              ]),
              413,
            );
            assert.false(
              existsSync(
                join(dir.name, 'realm_server_1', 'test', 'too-many.bin'),
              ),
            );
            let rows = await query(dbAdapter, [
              'SELECT content_size FROM realm_file_meta WHERE realm_url =',
              param(testRealm.url),
              'AND file_path =',
              param('too-many.bin'),
            ]);
            assert.strictEqual(rows.length, 0);
            assert.false(
              readdirSync(join(dir.name, 'realm_server_1', 'test')).some(
                (name) => name.endsWith('.boxel-partial'),
              ),
            );
          });

          test('a disconnected upload removes staging bytes and preserves the stored file', async function (assert) {
            await request
              .post('/disconnect.bin')
              .set('Content-Type', 'application/octet-stream')
              .send(Buffer.from([5, 6, 7]));
            let upload = httpRequest(new URL('disconnect.bin', realmURL), {
              method: 'POST',
              headers: {
                'Content-Type': 'application/octet-stream',
                'Content-Length': 512,
              },
            });
            upload.on('error', () => {});
            upload.write(Buffer.alloc(10));
            let stagedNames = () =>
              readdirSync(join(dir.name, 'realm_server_1', 'test')).filter(
                (name) => name.endsWith('.boxel-partial'),
              );
            try {
              await waitUntil(async () => stagedNames().length > 0, {
                timeout: 5000,
                interval: 10,
              });
            } finally {
              upload.destroy();
            }
            await waitUntil(async () => stagedNames().length === 0, {
              timeout: 5000,
              interval: 10,
            });
            assert.deepEqual(
              [
                ...readFileSync(
                  join(dir.name, 'realm_server_1', 'test', 'disconnect.bin'),
                ),
              ],
              [5, 6, 7],
            );
            let rows = await query(dbAdapter, [
              'SELECT content_size FROM realm_file_meta WHERE realm_url =',
              param(testRealm.url),
              'AND file_path =',
              param('disconnect.bin'),
            ]);
            assert.strictEqual(Number(rows[0].content_size), 3);
          });

          test('returns 413 when binary payload exceeds size limit', async function (assert) {
            let oversized = new Uint8Array(2048).fill(0xff);
            let response = await request
              .post('/too-large.bin')
              .set('Content-Type', 'application/octet-stream')
              .send(Buffer.from(oversized));

            assert.strictEqual(response.status, 413, 'HTTP 413 status');
            assert.strictEqual(
              response.body.errors[0].title,
              'Payload Too Large',
              'error title is correct',
            );
          });

          test('audio is held to the audio limit, not the general file limit', async function (assert) {
            let overFileLimit = new Uint8Array(1024).fill(0xff);
            let response = await request
              .post('/theme.mp3')
              .set('Content-Type', 'application/octet-stream')
              .send(Buffer.from(overFileLimit));

            assert.strictEqual(response.status, 204, 'HTTP 204 status');

            let overAudioLimit = new Uint8Array(4096).fill(0xff);
            response = await request
              .post('/too-long.mp3')
              .set('Content-Type', 'application/octet-stream')
              .send(Buffer.from(overAudioLimit));

            assert.strictEqual(response.status, 413, 'HTTP 413 status');
            assert.strictEqual(
              response.body.errors[0].title,
              'Payload Too Large',
              'error title is correct',
            );
          });

          test('video is held to the video limit, which is above the audio limit', async function (assert) {
            let overAudioLimit = new Uint8Array(4096).fill(0xff);
            let response = await request
              .post('/intro.mp4')
              .set('Content-Type', 'application/octet-stream')
              .send(Buffer.from(overAudioLimit));

            assert.strictEqual(response.status, 204, 'HTTP 204 status');

            let overVideoLimit = new Uint8Array(16384).fill(0xff);
            response = await request
              .post('/too-long.mp4')
              .set('Content-Type', 'application/octet-stream')
              .send(Buffer.from(overVideoLimit));

            assert.strictEqual(response.status, 413, 'HTTP 413 status');
            assert.strictEqual(
              response.body.errors[0].title,
              'Payload Too Large',
              'error title is correct',
            );
          });

          test('a payload exactly at the ceiling is accepted', async function (assert) {
            let atAudioLimit = new Uint8Array(2048).fill(0xff);
            let response = await request
              .post('/exact.mp3')
              .set('Content-Type', 'application/octet-stream')
              .send(Buffer.from(atAudioLimit));

            assert.strictEqual(response.status, 204, 'HTTP 204 status');
          });
        },
      );

      module('permissioned realm for binary', function (hooks) {
        setupPermissionedRealmCached(hooks, {
          fixture: 'simple',
          realmURL,
          permissions: {
            john: ['read', 'write'],
            '@node-test_realm:localhost': ['read', 'realm-owner'],
          },
          onRealmSetup,
        });

        test('401 without a JWT for binary upload', async function (assert) {
          let response = await request
            .post('/secret.bin')
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from(new Uint8Array([0x01])));

          assert.strictEqual(response.status, 401, 'HTTP 401 status');
        });

        test('403 without permission for binary upload', async function (assert) {
          let response = await request
            .post('/secret.bin')
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from(new Uint8Array([0x01])))
            .set('Authorization', `Bearer ${createJWT(testRealm, 'not-john')}`);

          assert.strictEqual(response.status, 403, 'HTTP 403 status');
        });

        test('204 with permission for binary upload', async function (assert) {
          let response = await request
            .post('/secret.bin')
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from(new Uint8Array([0x01])))
            .set(
              'Authorization',
              `Bearer ${createJWT(testRealm, 'john', ['read', 'write'])}`,
            );

          assert.strictEqual(response.status, 204, 'HTTP 204 status');
        });
      });
    });
  });
});

// The event that satisfies each expectation, or undefined where none does. An
// event satisfies at most one expectation, so two writes that broadcast the
// same content need an event each rather than sharing one. Content is compared
// exactly, so an event can only satisfy expectations identical to each other,
// and taking the first unclaimed match never starves a later expectation.
function claimRealmEvents(
  events: MatrixEvent[],
  expected: { type: string; content: unknown }[],
): (MatrixEvent | undefined)[] {
  let claimed = new Set<MatrixEvent>();
  return expected.map((event) => {
    let match = events.find(
      (m) =>
        !claimed.has(m) &&
        m.type === event.type &&
        isEqual(event.content, withoutFixtureVaryingMembers(m.content)),
    );
    if (match) {
      claimed.add(match);
    }
    return match;
  });
}

// Incremental index events carry two members whose values follow the
// fixture's card content and indexing history rather than the behavior under
// test: the committed realm generation, and the adoption chains the pass
// touched. Matching and content comparison ignore both; the generation's
// shape is asserted separately, and the chains have their own coverage.
// The members of an index event whose values this fixture's own content
// decides, rather than the sequence of events under test here: the generation
// depends on the realm's indexing history, the touched types on the fixture's
// card defs, and each version on the exact bytes a write stored. What those
// members report is pinned where it is the subject — `versions` in
// `card-endpoints-test.ts`, which compares the reported hash against the bytes
// on disk and pins that a dependent re-indexed by the same pass is invalidated
// without one.
function withoutFixtureVaryingMembers(content: any) {
  if (content && typeof content === 'object') {
    let {
      generation: _generation,
      invalidatedTypes: _invalidatedTypes,
      versions: _versions,
      ...rest
    } = content;
    return rest;
  }
  return content;
}
