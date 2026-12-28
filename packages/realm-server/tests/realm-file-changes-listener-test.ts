import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { PgAdapter } from '@cardstack/postgres';
import { notifyAllFileChanges, type Realm } from '@cardstack/runtime-common';
import { setupDB } from './helpers/index.ts';
import {
  RealmFileChangesListener,
  parsePayload,
} from '../lib/realm-file-changes-listener.ts';

// Minimal fake `Realm` — the listener calls `.url` (via lookup),
// `.invalidateCache(path)` plus `.refreshDirectoryView(path)` for per-path
// payloads, `.clearLocalSourceCaches()` for wildcard payloads, and
// `.invalidateCachedRealmInfo()` for `realm.json` and wildcard payloads.
// Stub all four; tests pick whichever they care about.
function makeFakeRealm(
  url: string,
  hooks: {
    onInvalidate?: (path: string) => void;
    onRefreshDirectory?: (path: string, runId?: string) => void;
    onClearAll?: () => void;
    onInvalidateInfo?: () => void;
  },
): Realm {
  return {
    url,
    invalidateCache(path: string) {
      hooks.onInvalidate?.(path);
    },
    async refreshDirectoryView(path: string, runId?: string) {
      hooks.onRefreshDirectory?.(path, runId);
    },
    clearLocalSourceCaches() {
      hooks.onClearAll?.();
    },
    invalidateCachedRealmInfo() {
      hooks.onInvalidateInfo?.();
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
  module('parsePayload', function () {
    test('parses url:path with a port in the url', function (assert) {
      assert.deepEqual(
        parsePayload('http://localhost:4201/luke/src/:cards/person.gts'),
        { url: 'http://localhost:4201/luke/src/', path: 'cards/person.gts' },
      );
    });

    test('parses url:path without a port in the url', function (assert) {
      assert.deepEqual(parsePayload('@cardstack/base/:card-api.gts'), {
        url: '@cardstack/base/',
        path: 'card-api.gts',
      });
    });

    test('parses a nested path', function (assert) {
      assert.deepEqual(
        parsePayload('http://x.test/r/:a/b/c/deeply-nested.json'),
        { url: 'http://x.test/r/', path: 'a/b/c/deeply-nested.json' },
      );
    });

    test('returns undefined for a malformed payload missing the `/:` boundary', function (assert) {
      assert.strictEqual(parsePayload('garbage-no-separator'), undefined);
    });

    test('returns undefined when the path is empty', function (assert) {
      assert.strictEqual(parsePayload('http://x/:'), undefined);
    });

    test('parses a wildcard payload (bulk invalidation, CS-11156)', function (assert) {
      assert.deepEqual(parsePayload('http://x.test/r/:*'), {
        url: 'http://x.test/r/',
        path: '*',
      });
    });

    test('parses a wildcard payload against a url with a port (CS-11156)', function (assert) {
      assert.deepEqual(parsePayload('http://localhost:4201/luke/src/:*'), {
        url: 'http://localhost:4201/luke/src/',
        path: '*',
      });
    });
  });

  module('RealmFileChangesListener (dispatch)', function () {
    test('handleNotification forwards to the mounted realm', function (assert) {
      const invalidations: Array<{ url: string; path: string }> = [];
      const refreshedDirectories: string[] = [];
      const realmA = makeFakeRealm('http://x.test/a/', {
        onInvalidate: (path) =>
          invalidations.push({ url: 'http://x.test/a/', path }),
        onRefreshDirectory: (path) => refreshedDirectories.push(path),
      });
      const listener = new RealmFileChangesListener({
        dbAdapter: {} as unknown as PgAdapter,
        lookupMountedRealm: (url) =>
          url === 'http://x.test/a/' ? realmA : undefined,
        listMountedRealms: () => [],
      });

      listener.handleNotification('http://x.test/a/:cards/foo.gts');

      assert.deepEqual(invalidations, [
        { url: 'http://x.test/a/', path: 'cards/foo.gts' },
      ]);
      assert.deepEqual(
        refreshedDirectories,
        ['cards/foo.gts'],
        'the peer re-lists the directory holding the written path',
      );
    });

    test('a change that follows a notification naming its automation run is refreshed for that run, once', function (assert) {
      const refreshed: Array<[string, string | undefined]> = [];
      const invalidated: string[] = [];
      const realmA = makeFakeRealm('http://x.test/a/', {
        onInvalidate: (path) => invalidated.push(path),
        onRefreshDirectory: (path, runId) => refreshed.push([path, runId]),
      });
      const listener = new RealmFileChangesListener({
        dbAdapter: {} as unknown as PgAdapter,
        lookupMountedRealm: (url) =>
          url === 'http://x.test/a/' ? realmA : undefined,
        listMountedRealms: () => [],
      });
      const run = '0f8fad5b-d9cb-469f-a165-70867728950e';

      listener.handleNotification(`${run} http://x.test/a/:Card/1.json`);
      assert.deepEqual(invalidated, [], 'naming a run changes nothing itself');
      listener.handleNotification('http://x.test/a/:Card/2.json');
      listener.handleNotification('http://x.test/a/:Card/1.json');
      listener.handleNotification('http://x.test/a/:Card/1.json');

      assert.deepEqual(refreshed, [
        ['Card/2.json', undefined],
        ['Card/1.json', run],
        ['Card/1.json', undefined],
      ]);
    });

    test("handleReconnect clears every mounted realm's cached files and realm info", function (assert) {
      const cleared: string[] = [];
      const realms = ['http://x.test/a/', 'http://x.test/b/'].map((url) =>
        makeFakeRealm(url, {
          onClearAll: () => cleared.push(`files ${url}`),
          onInvalidateInfo: () => cleared.push(`info ${url}`),
        }),
      );
      const listener = new RealmFileChangesListener({
        dbAdapter: {} as unknown as PgAdapter,
        lookupMountedRealm: () => undefined,
        listMountedRealms: () => realms,
      });

      listener.handleReconnect();

      assert.deepEqual(
        cleared,
        [
          'files http://x.test/a/',
          'info http://x.test/a/',
          'files http://x.test/b/',
          'info http://x.test/b/',
        ],
        'each mounted realm is cleared as a wildcard notification clears it',
      );
    });

    test("handleNotification drops the realm's memoized info when realm.json changes, and only then", function (assert) {
      let infoInvalidations: string[] = [];
      let current = '';
      const realmA = makeFakeRealm('http://x.test/a/', {
        onInvalidateInfo: () => infoInvalidations.push(current),
      });
      const listener = new RealmFileChangesListener({
        dbAdapter: {} as unknown as PgAdapter,
        lookupMountedRealm: (url) =>
          url === 'http://x.test/a/' ? realmA : undefined,
        listMountedRealms: () => [],
      });

      for (let path of [
        'cards/foo.json',
        'realm.json',
        'sub/realm.json',
        '*',
      ]) {
        current = path;
        listener.handleNotification(`http://x.test/a/:${path}`);
      }

      assert.deepEqual(
        infoInvalidations,
        ['realm.json', '*'],
        "the realm's own realm.json and a bulk change drop it; any other file does not",
      );
    });

    test('handleNotification keeps going when refreshDirectoryView rejects', async function (assert) {
      const invalidations: string[] = [];
      const realmA = {
        url: 'http://x.test/a/',
        invalidateCache(path: string) {
          invalidations.push(path);
        },
        async refreshDirectoryView() {
          throw new Error('EIO');
        },
        clearLocalSourceCaches() {},
      } as unknown as Realm;
      const listener = new RealmFileChangesListener({
        dbAdapter: {} as unknown as PgAdapter,
        lookupMountedRealm: (url) =>
          url === 'http://x.test/a/' ? realmA : undefined,
        listMountedRealms: () => [],
      });

      listener.handleNotification('http://x.test/a/:cards/foo.gts');
      // let the rejected promise settle; an unhandled rejection would fail the run
      await new Promise((resolve) => setTimeout(resolve, 0));

      assert.deepEqual(invalidations, ['cards/foo.gts']);
    });

    test('handleNotification with wildcard payload calls clearLocalSourceCaches and not invalidateCache (CS-11156)', function (assert) {
      const invalidations: string[] = [];
      const refreshedDirectories: string[] = [];
      const clearAllCount = { value: 0 };
      const realmA = makeFakeRealm('http://x.test/a/', {
        onInvalidate: (path) => invalidations.push(path),
        onRefreshDirectory: (path) => refreshedDirectories.push(path),
        onClearAll: () => clearAllCount.value++,
      });
      const listener = new RealmFileChangesListener({
        dbAdapter: {} as unknown as PgAdapter,
        lookupMountedRealm: (url) =>
          url === 'http://x.test/a/' ? realmA : undefined,
        listMountedRealms: () => [],
      });

      listener.handleNotification('http://x.test/a/:*');

      assert.strictEqual(
        clearAllCount.value,
        1,
        'clearLocalSourceCaches called exactly once',
      );
      assert.deepEqual(
        invalidations,
        [],
        'invalidateCache not called for wildcard payload',
      );
      assert.deepEqual(
        refreshedDirectories,
        [],
        'refreshDirectoryView not called for wildcard payload',
      );
    });

    test('handleNotification drops silently when the url is not mounted', function (assert) {
      const invalidations: string[] = [];
      const listener = new RealmFileChangesListener({
        dbAdapter: {} as unknown as PgAdapter,
        lookupMountedRealm: () => undefined,
        listMountedRealms: () => [],
      });

      listener.handleNotification('http://x.test/unmounted/:file.gts');

      assert.deepEqual(
        invalidations,
        [],
        'no invalidations attempted for unmounted url',
      );
    });

    test('handleNotification ignores a malformed payload without throwing', function (assert) {
      const listener = new RealmFileChangesListener({
        dbAdapter: {} as unknown as PgAdapter,
        lookupMountedRealm: () => {
          throw new Error('should not be called for malformed payloads');
        },
        listMountedRealms: () => [],
      });

      // Must not throw. Behavior: warn and return.
      listener.handleNotification('not a valid payload');
      assert.ok(true, 'malformed payload did not throw');
    });

    test('handleNotification ignores an empty payload', function (assert) {
      const listener = new RealmFileChangesListener({
        dbAdapter: {} as unknown as PgAdapter,
        lookupMountedRealm: () => {
          throw new Error('should not be called for empty payloads');
        },
        listMountedRealms: () => [],
      });

      listener.handleNotification(undefined);
      listener.handleNotification('');
      assert.ok(true, 'empty payload did not throw');
    });
  });

  module('RealmFileChangesListener (LISTEN end-to-end)', function (hooks) {
    let dbAdapter: PgAdapter;

    setupDB(hooks, {
      beforeEach: async (adapter) => {
        dbAdapter = adapter;
      },
    });

    test('NOTIFY realm_file_changes → listener → invalidateCache', async function (assert) {
      const invalidations: Array<{ url: string; path: string }> = [];
      const realmUrl = 'http://x.test/listen-e2e/';
      const realmA = makeFakeRealm(realmUrl, {
        onInvalidate: (path) => invalidations.push({ url: realmUrl, path }),
      });
      const listener = new RealmFileChangesListener({
        dbAdapter,
        lookupMountedRealm: (url) => (url === realmUrl ? realmA : undefined),
        listMountedRealms: () => [],
      });
      await listener.start();
      try {
        await dbAdapter.notify(
          'realm_file_changes',
          `${realmUrl}:src/greeting.gts`,
        );

        const received = await waitFor(() =>
          invalidations.length > 0 ? invalidations : undefined,
        );
        assert.deepEqual(received, [
          { url: realmUrl, path: 'src/greeting.gts' },
        ]);
      } finally {
        await listener.shutDown();
      }
    });

    test('notifyAllFileChanges round-trip: emitter → NOTIFY → listener → clearLocalSourceCaches (CS-11156)', async function (assert) {
      // Models the cross-replica case: the emitter is what the publish /
      // unpublish / delete realm handlers call after the FS swap; the
      // listener is a peer replica's subscription. End-to-end through the
      // shared Postgres NOTIFY channel.
      const clearAllCount = { value: 0 };
      const realmUrl = 'http://x.test/listen-e2e-bulk-emit/';
      const realmA = makeFakeRealm(realmUrl, {
        onClearAll: () => clearAllCount.value++,
      });
      const listener = new RealmFileChangesListener({
        dbAdapter,
        lookupMountedRealm: (url) => (url === realmUrl ? realmA : undefined),
        listMountedRealms: () => [],
      });
      await listener.start();
      try {
        await notifyAllFileChanges(dbAdapter, realmUrl);

        await waitFor(() =>
          clearAllCount.value > 0 ? clearAllCount.value : undefined,
        );
        assert.strictEqual(
          clearAllCount.value,
          1,
          'peer-side clearLocalSourceCaches called once after the bulk emit',
        );
      } finally {
        await listener.shutDown();
      }
    });

    test('NOTIFY realm_file_changes wildcard → listener → clearLocalSourceCaches (CS-11156)', async function (assert) {
      const invalidations: string[] = [];
      const clearAllCount = { value: 0 };
      const realmUrl = 'http://x.test/listen-e2e-bulk/';
      const realmA = makeFakeRealm(realmUrl, {
        onInvalidate: (path) => invalidations.push(path),
        onClearAll: () => clearAllCount.value++,
      });
      const listener = new RealmFileChangesListener({
        dbAdapter,
        lookupMountedRealm: (url) => (url === realmUrl ? realmA : undefined),
        listMountedRealms: () => [],
      });
      await listener.start();
      try {
        await dbAdapter.notify('realm_file_changes', `${realmUrl}:*`);

        await waitFor(() =>
          clearAllCount.value > 0 ? clearAllCount.value : undefined,
        );
        assert.strictEqual(
          clearAllCount.value,
          1,
          'clearLocalSourceCaches called exactly once',
        );
        assert.deepEqual(
          invalidations,
          [],
          'invalidateCache not called for wildcard',
        );
      } finally {
        await listener.shutDown();
      }
    });

    test('NOTIFY for an unmounted realm is dropped silently', async function (assert) {
      const lookups: string[] = [];
      const listener = new RealmFileChangesListener({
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
          'realm_file_changes',
          `http://x.test/not-mounted/:file.gts`,
        );

        // Wait for the lookup to be recorded (proves the NOTIFY was received
        // and dispatched; the lookup miss then silently drops).
        const seen = await waitFor(() =>
          lookups.length > 0 ? lookups : undefined,
        );
        assert.deepEqual(seen, ['http://x.test/not-mounted/']);
      } finally {
        await listener.shutDown();
      }
    });
  });
});
