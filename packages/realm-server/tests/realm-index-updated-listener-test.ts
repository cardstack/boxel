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
import { testRowParity } from './helpers/row-parity.ts';
import { RealmIndexUpdatedListener } from '../lib/realm-index-updated-listener.ts';
import { stubPolicyCache } from './helpers/policy-cache-stub.ts';

// Minimal fake `Realm` — the listener only calls `.url` (via lookup) and
// `.clearRealmIndexCaches()`, so that's all we need to stub.
function makeFakeRealm(url: string, onClear: () => void): Realm {
  return {
    url,
    clearRealmIndexCaches() {
      onClear();
    },
  } as unknown as Realm;
}

// A database holding only `crash_recovery_sentinels`, which a test empties to
// stand in for a crash.
function fakeSentinelDb() {
  let sentinels = new Set<string>();
  let dbAdapter = {
    execute: async (sql: string, opts?: { bind?: unknown[] }) => {
      let id = String(opts?.bind?.[0]);
      if (sql.startsWith('SELECT')) {
        return sentinels.has(id) ? [{ found: 1 }] : [];
      }
      if (sql.startsWith('INSERT')) {
        sentinels.add(id);
      } else if (sql.startsWith('DELETE')) {
        sentinels.delete(id);
      }
      return [];
    },
    subscribe: async () => ({ unsubscribe: async () => {} }),
  } as unknown as PgAdapter;
  return { sentinels, dbAdapter };
}

// A database whose crash-recovery sentinel is always there, so a reconnect
// finds no lost index.
const noCrashAdapter = {
  execute: async () => [{ found: 1 }],
} as unknown as PgAdapter;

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
        dbAdapter: noCrashAdapter,
        lookupMountedRealm: () => undefined,
        listMountedRealms: () => realms,
        isRealmRegistered: async () => true,
      });

      listener.handleReconnect();

      assert.deepEqual(
        cleared,
        ['http://x.test/a/', 'http://x.test/b/'],
        'clearRealmIndexCaches called once for each mounted realm',
      );
    });

    test('after a crash, a reconnect retries only the realms whose rebuild failed to queue', async function (assert) {
      // A sentinel table that a crash has emptied.
      let { sentinels, dbAdapter } = fakeSentinelDb();
      let queued: string[] = [];
      let failuresLeft = 1;
      let realms = ['http://x.test/flaky/', 'http://x.test/fine/'].map(
        (url) =>
          ({
            url,
            clearRealmIndexCaches() {},
            async rebuildLostIndex() {
              if (url.endsWith('/flaky/') && failuresLeft-- > 0) {
                throw new Error('could not queue');
              }
              queued.push(url);
            },
          }) as unknown as Realm,
      );
      let listener = new RealmIndexUpdatedListener({
        dbAdapter,
        lookupMountedRealm: (url) => realms.find((r) => r.url === url),
        listMountedRealms: () => realms,
        isRealmRegistered: async () => true,
      });
      try {
        await listener.handleReconnect();
        assert.deepEqual(queued, ['http://x.test/fine/'], 'the first try');
        assert.strictEqual(sentinels.size, 1, 'the sentinel is written again');

        await listener.handleReconnect();
        assert.deepEqual(
          queued,
          ['http://x.test/fine/', 'http://x.test/flaky/'],
          'the retry queues only the realm that failed',
        );

        await listener.handleReconnect();
        assert.strictEqual(
          queued.length,
          2,
          'a later reconnect queues nothing',
        );
      } finally {
        await listener.shutDown();
      }
    });

    test('start catches a crash between arming and subscribing', async function (assert) {
      let { sentinels, dbAdapter } = fakeSentinelDb();
      let queued: string[] = [];
      let realm = {
        url: 'http://x.test/a/',
        clearRealmIndexCaches() {},
        async rebuildLostIndex() {
          queued.push('http://x.test/a/');
        },
      } as unknown as Realm;
      let listener = new RealmIndexUpdatedListener({
        dbAdapter,
        lookupMountedRealm: () => realm,
        listMountedRealms: () => [realm],
        isRealmRegistered: async () => true,
      });
      await listener.armCrashDetection();
      sentinels.clear();
      try {
        await listener.start();
        assert.deepEqual(queued, ['http://x.test/a/']);
      } finally {
        await listener.shutDown();
      }
    });

    test('handleNotification forwards to the mounted realm', function (assert) {
      let cleared = 0;
      const realmA = makeFakeRealm('http://x.test/a/', () => {
        cleared++;
      });
      const listener = new RealmIndexUpdatedListener({
        dbAdapter: noCrashAdapter,
        lookupMountedRealm: (url) =>
          url === 'http://x.test/a/' ? realmA : undefined,
        listMountedRealms: () => [],
        isRealmRegistered: async () => true,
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
        dbAdapter: noCrashAdapter,
        lookupMountedRealm: () => undefined,
        listMountedRealms: () => [],
        isRealmRegistered: async () => true,
      });

      listener.handleNotification('http://x.test/unmounted/');

      assert.ok(true, 'unmounted-realm payload did not throw');
    });

    test('handleNotification ignores an undefined payload', function (assert) {
      const listener = new RealmIndexUpdatedListener({
        dbAdapter: noCrashAdapter,
        lookupMountedRealm: () => {
          throw new Error('should not be called for empty payloads');
        },
        listMountedRealms: () => [],
        isRealmRegistered: async () => true,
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
        dbAdapter: noCrashAdapter,
        lookupMountedRealm: () => undefined,
        listMountedRealms: () => [],
        isRealmRegistered: async () => true,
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
        dbAdapter: noCrashAdapter,
        lookupMountedRealm: () => {
          throw new Error('should not be called for empty payloads');
        },
        listMountedRealms: () => [],
        isRealmRegistered: async () => true,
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
        isRealmRegistered: async () => true,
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
        isRealmRegistered: async () => true,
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

  // Postgres empties every UNLOGGED table (`boxel_index`, `realm_generations`
  // and `crash_recovery_sentinels` among them) when it recovers from a crash,
  // while the realm server keeps running and only sees its notification
  // connection drop and come back.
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

    testRowParity(() => ({ realm: testRealm, dbAdapter }));

    async function withListener(
      opts: { registered: boolean },
      fn: (listener: RealmIndexUpdatedListener) => Promise<void>,
    ) {
      let listener = new RealmIndexUpdatedListener({
        dbAdapter,
        lookupMountedRealm: (url) =>
          url === testRealm.url ? testRealm : undefined,
        listMountedRealms: () => [testRealm],
        isRealmRegistered: async () => opts.registered,
      });
      await listener.start();
      try {
        await fn(listener);
      } finally {
        await listener.shutDown();
      }
    }

    // What crash recovery leaves: every unlogged table empty.
    async function crash() {
      await dbAdapter.execute('DELETE FROM crash_recovery_sentinels');
      for (let table of ['boxel_index', 'realm_generations']) {
        await dbAdapter.execute(`DELETE FROM ${table} WHERE realm_url = $1`, {
          bind: [testRealm.url],
        });
      }
      testRealm.clearRealmIndexCaches();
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

    test('a reconnect after a crash rebuilds the index, even when a write gave the realm its generation row back', async function (assert) {
      await withListener({ registered: true }, async (listener) => {
        await crash();
        // A module write landing before the notification connection comes
        // back mints a loader epoch, which inserts the realm's row.
        await dbAdapter.execute(
          `INSERT INTO realm_generations (realm_url, current_generation, loader_epoch) VALUES ($1, 0, 'after-crash')`,
          { bind: [testRealm.url] },
        );
        assert.notStrictEqual(
          (await readCard()).status,
          200,
          'the card is unreadable while the index is gone',
        );

        await listener.handleReconnect();
        await testRealm.indexing();

        let response = await readCard();
        assert.strictEqual(response.status, 200, 'the card reads again');
        assert.strictEqual(
          response.body.data.attributes.firstName,
          'Mango',
          'from the rebuilt index',
        );

        await listener.handleReconnect();
        assert.strictEqual(
          testRealm.realmIndexUpdater.indexing(),
          undefined,
          'a later reconnect without a crash queues nothing',
        );
      });
    });

    test('a reconnect without a crash leaves the index alone', async function (assert) {
      await withListener({ registered: true }, async (listener) => {
        let before = await fromScratchJobCount();

        await listener.handleReconnect();

        assert.strictEqual(
          testRealm.realmIndexUpdater.indexing(),
          undefined,
          'no pass is pending',
        );
        assert.strictEqual(
          await fromScratchJobCount(),
          before,
          'no from-scratch pass is queued',
        );
        assert.strictEqual((await readCard()).status, 200);
      });
    });

    test('a reconnect after a crash skips a realm that is no longer registered', async function (assert) {
      await withListener({ registered: false }, async (listener) => {
        await crash();
        let before = await fromScratchJobCount();

        await listener.handleReconnect();

        assert.strictEqual(
          testRealm.realmIndexUpdater.indexing(),
          undefined,
          'no pass is pending',
        );
        assert.strictEqual(
          await fromScratchJobCount(),
          before,
          'no from-scratch pass is queued',
        );
      });
    });
  });
});
