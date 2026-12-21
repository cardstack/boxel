---
name: host-test-setup
description: How to set up a test realm in a packages/host acceptance or integration test module without indexing it from scratch before every test — withCachedRealmSetup and setupRealmCacheTeardown, how the cache key works (the module name, plus an optional additionalKey), what stays per test, where a fixture that only one nested module uses goes, and when a module stays uncached. Use whenever writing a new host test module, adding a test or a fixture to a module that calls setupAcceptanceTestRealm or setupIntegrationTestRealm, copying an existing module as a starting point, or working out why a host test module is slow. Triggers on setupAcceptanceTestRealm, setupIntegrationTestRealm, withCachedRealmSetup, setupRealmCacheTeardown, skipBootIndex, a hooks.beforeEach that builds a realm, or "host tests are slow".
---

# Host test setup

Building a test realm with `setupAcceptanceTestRealm` or `setupIntegrationTestRealm` indexes every file in `contents`. That index, not the test body, is usually most of a host test's time. A module that builds its realm in `beforeEach` pays it once per test. Index once per module instead: wrap the realm setup in `withCachedRealmSetup`. The first test in the module indexes the realm and keeps a snapshot of the test database. Each later test restores that snapshot.

The cost is real. The automation view acceptance tests had one file of 193 tests that indexed the same fourteen files before every test, and took about 1027 s of CI time. That file took a shard to itself and ran past the job's time limit. Commit `65f2916fcf` split it into eight files that share their setup through `packages/host/tests/helpers/automation-view.ts`, and caches the realm there. Read that helper as the reference.

Both helpers live in `packages/host/tests/helpers/index.gts`.

## The pattern

```ts
module('Acceptance | my feature', function (hooks) {
  setupApplicationTest(hooks);
  setupLocalIndexing(hooks);
  setupOnSave(hooks);
  setupRealmCacheTeardown(hooks);
  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL],
  });

  let realm: Realm;
  hooks.beforeEach(async function () {
    // Per-test state: not in the snapshot, so it is set before every test.
    mockMatrixUtils.setRealmPermissions({ [testRealmURL]: ['read', 'write'] });
    setupUserSubscription();

    ({ realm } = await withCachedRealmSetup(() =>
      setupAcceptanceTestRealm({
        mockMatrixUtils,
        contents: {
          'person.gts': { Person },
          'Person/1.json': new Person({ name: 'Mango' }),
        },
      }),
    ));
  });
});
```

- **`setupRealmCacheTeardown(hooks)`** goes in the top-level module, once. It adds a `hooks.after` that deletes the module's snapshots when the module ends. Without it the snapshots stay in memory for the rest of the shard's run. Snapshots of nested modules are under the top-level module's prefix, so the one call covers them. Don't call it again in a nested module: that module's `after` deletes the whole prefix, and a parent test that runs later indexes again.
- **`withCachedRealmSetup(setup)`** is called from a `beforeEach` (or a test), never from a module body: it reads the cache key from the test that is running, and throws when no QUnit module is active. Wrap the whole setup in one call, every realm included, and return what the test needs. The snapshot is taken after the callback resolves, so it can't leave out a realm.

## What the snapshot holds, and what stays per test

The snapshot is the test SQLite database: the index rows, and the transpile and prerender caches kept there. Nothing else.

**The callback still runs on every test.** On a restored test, `withCachedRealmSetup` imports the snapshot, then runs `setup()` again, so the realm, its adapter and its files are new for each test, and what the callback returns is that test's. Only the index work is saved. A test's writes don't leak into the next test: the next test gets the snapshot back and a new realm.

Set these per test, in `beforeEach`, before the `withCachedRealmSetup` call, as `automation-view.ts` does. They are not in the database, so the snapshot can't restore them:

- mock matrix state (`setRealmPermissions`, rooms, the logged-in user);
- service stubs and spies (`setupUserSubscription`, `setupAuthEndpoints`, a stubbed service method);
- routes mounted on the virtual network;
- module-level variables a test reads or changes, reset to their start value.

**Drain caveat.** A restored index does not stop the realm from indexing. The restored rows carry the first test's file mtimes, and the new adapter stamps different ones, so `realm.start()` invalidates every file and indexes it again. That work is cheap (the transpile and prerender caches came back with the snapshot), but it is asynchronous. `withCachedRealmSetup` drains it (`drainRealmIndexing`) before it returns on a restored test. So:

- don't start a test's work on the realm before `withCachedRealmSetup` returns;
- don't remove the drain or try to make the mtimes match. That mtime check is what indexes again when a module's fixtures changed under the same cache key, so it is the only thing that stops a stale snapshot from serving the wrong fixtures.

## Cache keys

The key is the full QUnit name of the module of the running test. A nested module's name is `Parent > Child`, so **each nested module gets its own snapshot**, even when the `beforeEach` that calls `withCachedRealmSetup` is the parent's. You don't name keys for nested modules.

Add a second argument, `withCachedRealmSetup(additionalKey, setup)`, only when one module needs more than one snapshot:

- a test calls `withCachedRealmSetup` more than once (for example, a second realm built after the first). Give each call its own `additionalKey`. Two calls under the same key restore the first call's snapshot for the second, and the second realm is indexed again on every test.
- the contents differ between tests of one module, in a small number of known variants. Key each variant, for example `withCachedRealmSetup('plan-' + plan, setup)`.

Contents that change on every test (a timestamp, a random id) can't be cached: the mtime check indexes them again each time anyway.

## Fixtures that only some tests use

Every file in the realm's `contents` is indexed for every snapshot that includes it. A fixture added to the shared top-level `beforeEach` is indexed in each nested module's snapshot, including modules whose tests never read it, and, in an uncached module, before every test in the file. This is how one shared `beforeEach` made every test of a large acceptance module about a second slower.

Put a fixture where only the tests that read it pay for it:

- When only one nested module uses the fixture, build the realm from that nested module's `beforeEach`, with the shared contents plus the fixture, and keep the fixture out of the parent's `beforeEach`. Move the shared contents into a function or a constant both can use. The nested module's tests have their own cache key already, so its snapshot holds the extra fixture and the others don't.
- When a whole group of tests needs a different realm, consider a separate file, as `65f2916fcf` did. Host tests are packed onto CI shards a file at a time, so a very large file also holds one shard back.

## When to stay uncached

Leave a module uncached only when what it tests is indexing a realm from empty: the first index of a realm, what indexing reports for a set of files, or the index-from-scratch path itself. Say why in a comment at the `beforeEach`, so the next person doesn't "fix" it.

These are not reasons to stay uncached:

- **A test writes files.** Write through the realm (`realm.write`, then `await realm.indexing()`) and the index follows, as it would on a fresh index. The next test gets the snapshot back.
- **The module has one test today.** The cache costs nothing on one test, and the next person to add a test gets it for free.

An integration test that never reads the index (it renders a card it constructed, or exercises a component) can pass `skipBootIndex: true` to `setupIntegrationTestRealm` and index nothing. A test that searches, or reads a card by id through the store, needs the index and fails without it.

## Checking a module's cost

The host test junit report in a CI run's artifacts has each test's time. A cached module's first test carries the index; its later tests should be much faster. When every test in a module takes about the same, long time, the module indexes per test.
