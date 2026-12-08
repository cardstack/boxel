import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { PgAdapter } from '@cardstack/postgres';
import type { SuperTest, Test } from 'supertest';
import type { Realm } from '@cardstack/runtime-common';
import { SupportedMimeType } from '@cardstack/runtime-common';
import type { RealmHttpServer as Server } from '../server.ts';
import {
  closeServer,
  setupDB,
  setupPermissionedRealmCached,
} from './helpers/index.ts';
import { RealmIndexUpdatedListener } from '../lib/realm-index-updated-listener.ts';
import { stubPolicyCache } from './helpers/policy-cache-stub.ts';

// Minimal fake `Realm` — the listener only calls `.url` (via lookup),
// `.clearRealmIndexCaches()` and `.rebuildIndexIfLost()`, so that's all we
// need to stub.
function makeFakeRealm(url: string, onClear: () => void): Realm {
  return {
    url,
    clearRealmIndexCaches() {
      onClear();
    },
    async rebuildIndexIfLost() {
      return false;
    },
  } as unknown as Realm;
}

function waitFor<T>(
  getValue: () => T | undefined,
  timeoutMs = 3000,
  pollMs = 20,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const value = getValue();
      if (value !== undefined) {
        resolve(value);
        return;
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error(`timeout after ${timeoutMs}ms`));
        return;
      }
      setTimeout(tick, pollMs);
    };
    tick();
  });
}

module(basename(import.meta.filename), function () {
  module('RealmIndexUpdatedListener (dispatch)', function () {
    test("handleReconnect clears every mounted realm's index caches", function (assert) {
      const cleared: string[] = [];
      const realms = ['http://x.test/a/', 'http://x.test/b/'].map((url) =>
        makeFakeRealm(url, () => cleared.push(url)),
      );
      const listener = new RealmIndexUpdatedListener({
        dbAdapter: {} as unknown as PgAdapter,
        lookupMountedRealm: () => undefined,
        listMountedRealms: () => realms,
      });

      listener.handleReconnect();

      assert.deepEqual(
        cleared,
        ['http://x.test/a/', 'http://x.test/b/'],
        'clearRealmIndexCaches called once for each mounted realm',
      );
    });

    test('handleNotification forwards to the mounted realm', function (assert) {
      let cleared = 0;
      const realmA = makeFakeRealm('http://x.test/a/', () => {
        cleared++;
      });
      const listener = new RealmIndexUpdatedListener({
        dbAdapter: {} as unknown as PgAdapter,
        lookupMountedRealm: (url) =>
          url === 'http://x.test/a/' ? realmA : undefined,
        listMountedRealms: () => [],
      });

      listener.handleNotification('http://x.test/a/');

      assert.strictEqual(
        cleared,
        1,
        'clearRealmIndexCaches called exactly once for the mounted realm',
      );
    });

    test('handleNotification drops silently when the realm is not mounted', function (assert) {
      const listener = new RealmIndexUpdatedListener({
        dbAdapter: {} as unknown as PgAdapter,
        lookupMountedRealm: () => undefined,
        listMountedRealms: () => [],
      });

      listener.handleNotification('http://x.test/unmounted/');

      assert.ok(true, 'unmounted-realm payload did not throw');
    });

    test('handleNotification ignores an undefined payload', function (assert) {
      const listener = new RealmIndexUpdatedListener({
        dbAdapter: {} as unknown as PgAdapter,
        lookupMountedRealm: () => {
          throw new Error('should not be called for empty payloads');
        },
        listMountedRealms: () => [],
      });

      listener.handleNotification(undefined);
      assert.ok(true, 'undefined payload did not throw');
    });

    test("handleNotification tells the process's compiled policies about a realm this process has not mounted", async function (assert) {
      // A policy card in a realm with no `Realm` here: nothing but this
      // listener hears that realm's index move.
      const { cache } = stubPolicyCache({
        orgURL: 'http://x.test/unmounted-org/',
        educationURL: 'http://x.test/unmounted-education/',
      });
      await cache.get();
      const listener = new RealmIndexUpdatedListener({
        dbAdapter: {} as unknown as PgAdapter,
        lookupMountedRealm: () => undefined,
        listMountedRealms: () => [],
      });

      listener.handleNotification('http://x.test/unmounted-org/');

      await waitFor(() =>
        cache.stats.revalidations > 0 ? cache.stats.revalidations : undefined,
      );
      assert.strictEqual(
        cache.stats.revalidations,
        1,
        'the policy reading from that realm is revalidated',
      );
    });

    test('handleNotification ignores an empty payload', function (assert) {
      const listener = new RealmIndexUpdatedListener({
        dbAdapter: {} as unknown as PgAdapter,
        lookupMountedRealm: () => {
          throw new Error('should not be called for empty payloads');
        },
        listMountedRealms: () => [],
      });

      listener.handleNotification('');
      listener.handleNotification('   ');
      assert.ok(true, 'empty / whitespace-only payload did not throw');
    });
  });

  module('RealmIndexUpdatedListener (LISTEN end-to-end)', function (hooks) {
    let dbAdapter: PgAdapter;

    setupDB(hooks, {
      beforeEach: async (adapter) => {
        dbAdapter = adapter;
      },
    });

    test('NOTIFY realm_index_updated → listener → clearRealmIndexCaches', async function (assert) {
      let cleared = 0;
      const realmUrl = 'http://x.test/listen-e2e/';
      const realmA = makeFakeRealm(realmUrl, () => {
        cleared++;
      });
      const listener = new RealmIndexUpdatedListener({
        dbAdapter,
        lookupMountedRealm: (url) => (url === realmUrl ? realmA : undefined),
        listMountedRealms: () => [],
      });
      await listener.start();
      try {
        await dbAdapter.notify('realm_index_updated', realmUrl);

        await waitFor(() => (cleared > 0 ? cleared : undefined));
        assert.strictEqual(
          cleared,
          1,
          'clearRealmIndexCaches fired exactly once for the mounted realm',
        );
      } finally {
        await listener.shutDown();
      }
    });

    test('NOTIFY for an unmounted realm is dropped silently', async function (assert) {
      const lookups: string[] = [];
      const listener = new RealmIndexUpdatedListener({
        dbAdapter,
        lookupMountedRealm: (url) => {
          lookups.push(url);
          return undefined;
        },
        listMountedRealms: () => [],
      });
      await listener.start();
      try {
        await dbAdapter.notify(
          'realm_index_updated',
          'http://x.test/not-mounted/',
        );

        const seen = await waitFor(() =>
          lookups.length > 0 ? lookups : undefined,
        );
        assert.deepEqual(seen, ['http://x.test/not-mounted/']);
      } finally {
        await listener.shutDown();
      }
    });
  });

  // Postgres empties `boxel_index` and `realm_generations` (both UNLOGGED)
  // when it recovers from a crash, while the realm server keeps running and
  // only sees its notification connection drop and come back.
  module('RealmIndexUpdatedListener (index lost in a crash)', function (hooks) {
    let dbAdapter: PgAdapter;
    let testRealm: Realm;
    let testRealmHttpServer: Server;
    let request: SuperTest<Test>;

    hooks.afterEach(async function () {
      await closeServer(testRealmHttpServer);
    });

    setupPermissionedRealmCached(hooks, {
      fixture: 'simple',
      permissions: { '*': ['read'] },
      onRealmSetup(args) {
        dbAdapter = args.dbAdapter;
        testRealm = args.testRealm;
        testRealmHttpServer = args.testRealmHttpServer;
        request = args.request;
      },
    });

    function listenerFor(realm: Realm) {
      return new RealmIndexUpdatedListener({
        dbAdapter,
        lookupMountedRealm: () => undefined,
        listMountedRealms: () => [realm],
      });
    }

    async function fromScratchJobCount() {
      let [{ count }] = (await dbAdapter.execute(
        `SELECT count(*)::int AS count FROM jobs WHERE job_type = 'from-scratch-index'`,
      )) as { count: number }[];
      return count;
    }

    function readCard() {
      return request.get('/person-1').set('Accept', SupportedMimeType.CardJson);
    }

    test('a reconnect rebuilds an index that crash recovery emptied', async function (assert) {
      for (let table of ['boxel_index', 'realm_generations']) {
        await dbAdapter.execute(`DELETE FROM ${table} WHERE realm_url = $1`, {
          bind: [testRealm.url],
        });
      }
      testRealm.clearRealmIndexCaches();
      assert.notStrictEqual(
        (await readCard()).status,
        200,
        'the card is unreadable while the index is gone',
      );

      await listenerFor(testRealm).handleReconnect();
      await testRealm.indexing();

      let response = await readCard();
      assert.strictEqual(response.status, 200, 'the card reads again');
      assert.strictEqual(
        response.body.data.attributes.firstName,
        'Mango',
        'from the rebuilt index',
      );
    });

    test('a reconnect leaves an intact index alone', async function (assert) {
      let before = await fromScratchJobCount();

      await listenerFor(testRealm).handleReconnect();

      assert.strictEqual(
        await fromScratchJobCount(),
        before,
        'no from-scratch pass is queued',
      );
      assert.strictEqual((await readCard()).status, 200);
    });
  });
});
