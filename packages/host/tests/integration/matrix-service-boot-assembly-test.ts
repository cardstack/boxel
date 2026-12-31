import type { RenderingTestContext } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import window from 'ember-window-mock';
import { module, test } from 'qunit';

import {
  baseRealm,
  Deferred,
  ensureTrailingSlash,
  ri,
} from '@cardstack/runtime-common';

import ENV from '@cardstack/host/config/environment';
import type MatrixService from '@cardstack/host/services/matrix-service';
import type RealmServerService from '@cardstack/host/services/realm-server';

import {
  testRealmURL,
  setupIntegrationTestRealm,
  setupLocalIndexing,
  setRealmAuthFailure,
  setupPublicReadableRealms,
} from '../helpers';
import { setupFeatureFlag } from '../helpers/feature-flags';
import { setupMockMatrix } from '../helpers/mock-matrix';
import { MockClient } from '../helpers/mock-matrix/_client';

import { setupRenderingTest } from '../helpers/setup';

const testRealmServerURL = ensureTrailingSlash(ENV.realmServerURL);
// The realm-server service normalizes the test-realm origin onto the base
// realm origin (see `normalizeRealmServerURL`), so a realm rooted at the
// test-realm origin resolves to this canonical server identity.
const normalizedTrustedServerURL = ensureTrailingSlash(
  new URL(ENV.resolvedBaseRealmURL).origin,
);

// Boot assembles the available-realms list from the user's trusted
// realm-servers (`app.boxel.realm-servers`) by asking each via
// `_realm-auth`, rather than reading the realm list directly out of
// `app.boxel.realms`. A transition fallback to the legacy key remains
// until the lazy migration that populates `app.boxel.realm-servers` has
// run on all active accounts.
module(
  'Integration | matrix-service | boot assembly with trusted servers',
  function (hooks) {
    setupRenderingTest(hooks);
    setupLocalIndexing(hooks);

    // Don't autostart Matrix during realm setup: `setupIntegrationTestRealm`
    // backfills the integration realm URL into `availableRealmIdentifiers`,
    // which would mask a boot-assembly regression. We clear that backfill and
    // run `start()` explicitly so the boot path alone populates the list.
    let mockMatrixUtils = setupMockMatrix(hooks, {
      loggedInAs: '@testuser:localhost',
      activeRealms: [baseRealm.url, testRealmURL],
      activeRealmServers: [testRealmServerURL],
    });

    hooks.beforeEach(async function (this: RenderingTestContext) {
      await setupIntegrationTestRealm({
        mockMatrixUtils,
        contents: {},
        startMatrix: false,
      });
      let realmServer = getService('realm-server') as RealmServerService;
      await realmServer.setAvailableRealmIdentifiers([]);
      let matrixService = getService('matrix-service') as MatrixService;
      await matrixService.ready;
      await matrixService.start();
    });

    test('boot populates availableRealmIdentifiers when `app.boxel.realm-servers` is set', async function (assert) {
      let realmServer = getService('realm-server') as RealmServerService;
      assert.ok(
        realmServer.availableRealmIdentifiers.includes(ri(testRealmURL)),
        'testRealmURL is present in availableRealmIdentifiers',
      );
    });

    test('fetchUserRealmsFromTrustedServers returns realms advertised by `_realm-auth`', async function (assert) {
      let realmServer = getService('realm-server') as RealmServerService;
      let realms = await realmServer.fetchUserRealmsFromTrustedServers([
        testRealmServerURL,
      ]);
      assert.deepEqual(
        realms,
        [testRealmURL],
        'returns the trusted server’s realms',
      );
    });

    test("a realm readable only through the public grant is not listed as the user's own", async function (assert) {
      let publicOnlyRealmURL = 'http://test-realm/someone-else/public/';
      setupPublicReadableRealms([publicOnlyRealmURL]);
      let realmServer = getService('realm-server') as RealmServerService;

      let realms = await realmServer.fetchUserRealmsFromTrustedServers([
        testRealmServerURL,
      ]);
      assert.deepEqual(
        realms,
        [testRealmURL],
        'the realm list leaves out the public-only realm',
      );

      let tokens =
        (await realmServer.fetchTokensForAccessibleRealms()) as Record<
          string,
          string
        >;
      assert.ok(
        tokens[publicOnlyRealmURL],
        'sessions are still minted for the public-only realm',
      );
    });

    test('fetchUserRealmsFromTrustedServers returns [] for an empty input', async function (assert) {
      let realmServer = getService('realm-server') as RealmServerService;
      let realms = await realmServer.fetchUserRealmsFromTrustedServers([]);
      assert.deepEqual(realms, [], 'short-circuits without any HTTP call');
    });

    test('fetchUserRealmsFromTrustedServers rejects non-own realm-server URLs', async function (assert) {
      let realmServer = getService('realm-server') as RealmServerService;
      await assert.rejects(
        realmServer.fetchUserRealmsFromTrustedServers([
          'https://other-server.example/',
        ]),
        /Multi-realm server support is not yet implemented/,
      );
    });
  },
);

module(
  'Integration | matrix-service | trusted-servers result survives legacy event',
  function (hooks) {
    setupRenderingTest(hooks);
    setupLocalIndexing(hooks);

    // The mock matrix client's `startClient` re-emits a synthetic
    // `app.boxel.realms` AccountData event carrying `activeRealms`. When
    // trusted servers are authoritative, that re-emission must NOT
    // overwrite the realms the trusted-servers boot path discovered.
    // `activeRealms` is empty while `_realm-auth` advertises testRealmURL,
    // so a clobber would zero the available-realms list and drop
    // testRealmURL — making the regression observable as a missing realm.
    let mockMatrixUtils = setupMockMatrix(hooks, {
      loggedInAs: '@testuser:localhost',
      activeRealms: [],
      activeRealmServers: [testRealmServerURL],
    });

    hooks.beforeEach(async function (this: RenderingTestContext) {
      await setupIntegrationTestRealm({
        mockMatrixUtils,
        contents: {},
        startMatrix: false,
      });
      // Clear the URL `setupIntegrationTestRealm` backfills so the boot path —
      // and the `startClient()` legacy-event re-emission it triggers — is
      // solely responsible for the final list.
      let realmServer = getService('realm-server') as RealmServerService;
      await realmServer.setAvailableRealmIdentifiers([]);
      let matrixService = getService('matrix-service') as MatrixService;
      await matrixService.ready;
      await matrixService.start();
    });

    test('legacy realms event does not overwrite the trusted-servers boot result', async function (assert) {
      let realmServer = getService('realm-server') as RealmServerService;
      assert.ok(
        realmServer.availableRealmIdentifiers.includes(ri(testRealmURL)),
        'testRealmURL from _realm-auth survives the legacy event',
      );
    });
  },
);

module(
  'Integration | matrix-service | boot assembly fallback to legacy realms',
  function (hooks) {
    setupRenderingTest(hooks);
    setupLocalIndexing(hooks);

    // No activeRealmServers — the mock returns `{ realmServers: [] }`, the
    // same shape the host sees for a user who hasn't yet been migrated to
    // `app.boxel.realm-servers`.
    let mockMatrixUtils = setupMockMatrix(hooks, {
      loggedInAs: '@testuser:localhost',
      activeRealms: [baseRealm.url, testRealmURL],
    });

    hooks.beforeEach(async function (this: RenderingTestContext) {
      await setupIntegrationTestRealm({
        mockMatrixUtils,
        contents: {},
        startMatrix: false,
      });
      // Clear the backfilled URL so the legacy-fallback boot path is what
      // populates the list, not `setupIntegrationTestRealm`.
      let realmServer = getService('realm-server') as RealmServerService;
      await realmServer.setAvailableRealmIdentifiers([]);
      let matrixService = getService('matrix-service') as MatrixService;
      await matrixService.ready;
      await matrixService.start();
    });

    test('boot still populates realms from `app.boxel.realms`', async function (assert) {
      let realmServer = getService('realm-server') as RealmServerService;
      assert.ok(
        realmServer.availableRealmIdentifiers.includes(ri(testRealmURL)),
        'testRealmURL is present in availableRealmIdentifiers',
      );
    });
  },
);

// Lazy migration on host boot. An account with no `app.boxel.realm-servers`
// entry (only `app.boxel.realms` set) has the new key seeded on next boot
// with the realm-server backing its existing realms (derived via JWT
// `realmServerURL` claim / own-server fallback, never the bare realm-URL
// origin). The legacy key is retained for rollback safety.
module(
  'Integration | matrix-service | lazy migration seeds realm-servers',
  function (hooks) {
    setupRenderingTest(hooks);
    setupLocalIndexing(hooks);

    // Only the legacy `app.boxel.realms` key is set (no activeRealmServers),
    // matching an unmigrated account.
    let mockMatrixUtils = setupMockMatrix(hooks, {
      loggedInAs: '@testuser:localhost',
      activeRealms: [testRealmURL],
    });

    hooks.beforeEach(async function (this: RenderingTestContext) {
      await setupIntegrationTestRealm({
        mockMatrixUtils,
        contents: {},
        startMatrix: false,
      });
      let realmServer = getService('realm-server') as RealmServerService;
      await realmServer.setAvailableRealmIdentifiers([]);
      let matrixService = getService('matrix-service') as MatrixService;
      await matrixService.ready;
      await matrixService.start();
    });

    test('boot writes `app.boxel.realm-servers` with the backing realm-server', async function (assert) {
      let matrixService = getService('matrix-service') as MatrixService;
      let realmServers = await matrixService.getRealmServersFromAccountData();
      assert.deepEqual(
        realmServers,
        [normalizedTrustedServerURL],
        'the realm-server backing testRealmURL is persisted (own server, not the base-realm origin)',
      );
    });

    test('boot retains the legacy `app.boxel.realms` key', async function (assert) {
      assert.deepEqual(
        mockMatrixUtils.getActiveRealms(),
        [testRealmURL],
        'app.boxel.realms is left intact for rollback safety',
      );
    });

    test('boot still assembles the available realms', async function (assert) {
      let realmServer = getService('realm-server') as RealmServerService;
      assert.ok(
        realmServer.availableRealmIdentifiers.includes(ri(testRealmURL)),
        'testRealmURL is present in availableRealmIdentifiers',
      );
    });

    test('the migration self-write echo does not flip the boot to the trusted path', async function (assert) {
      // The migration writes `app.boxel.realm-servers` during start(), and that
      // write echoes back through the AccountData listener twice: synchronously
      // from setAccountData, and again when startClient()'s initial sync
      // re-emits every account-data key. Neither echo may switch this
      // legacy-booted session to the authoritative trusted-servers path —
      // doing so would re-derive the realm list from `_realm-auth` and could
      // drop realms the trusted servers don't advertise.
      let matrixService = getService('matrix-service') as MatrixService;
      let realmServer = getService('realm-server') as RealmServerService;

      assert.deepEqual(
        matrixService.bootAssemblyDebug,
        {
          trustedRealmServersAuthoritative: false,
          bootedFromLegacyRealmsList: true,
        },
        'the session stays on the legacy path despite the realm-servers echo',
      );
      assert.ok(
        realmServer.availableRealmIdentifiers.includes(ri(testRealmURL)),
        'the legacy-assembled realm survives the echo',
      );
    });

    test('a re-boot of the same session after migration stays on the legacy path', async function (assert) {
      let matrixService = getService('matrix-service') as MatrixService;
      let realmServer = getService('realm-server') as RealmServerService;

      // The first boot (beforeEach) migrated and wrote `app.boxel.realm-servers`.
      // Re-booting the same MatrixService instance must keep assembling from the
      // legacy realm list rather than switching to the trusted-servers path,
      // which would re-derive the list from `_realm-auth`. The migration only
      // takes effect on the next fresh session.
      await matrixService.start();

      assert.deepEqual(
        await matrixService.getRealmServersFromAccountData(),
        [normalizedTrustedServerURL],
        'realm-servers stays as migrated — not re-derived or duplicated',
      );
      assert.ok(
        realmServer.availableRealmIdentifiers.includes(ri(testRealmURL)),
        'testRealmURL from the legacy list survives the re-boot',
      );
    });
  },
);

// Graceful degradation: a trusted server that's unreachable during boot
// assembly (its `_realm-auth` fails/times out) must never block boot or hide
// the realms served by the servers that are reachable. The unreachable server
// is recorded so a notice can name it, and a retry recovers it — the notice
// clears on success.
module(
  'Integration | matrix-service | graceful degradation when a trusted server is unreachable',
  function (hooks) {
    setupRenderingTest(hooks);
    setupLocalIndexing(hooks);

    let mockMatrixUtils = setupMockMatrix(hooks, {
      loggedInAs: '@testuser:localhost',
      activeRealms: [baseRealm.url, testRealmURL],
      activeRealmServers: [testRealmServerURL],
    });

    hooks.beforeEach(async function (this: RenderingTestContext) {
      await setupIntegrationTestRealm({
        mockMatrixUtils,
        contents: {},
        startMatrix: false,
      });
      let realmServer = getService('realm-server') as RealmServerService;
      await realmServer.setAvailableRealmIdentifiers([]);
      // Simulate the trusted server being unreachable during boot assembly.
      setRealmAuthFailure(true);
      let matrixService = getService('matrix-service') as MatrixService;
      await matrixService.ready;
      await matrixService.start();
    });

    test('boot completes without dropping the reachable base realm', async function (assert) {
      let realmServer = getService('realm-server') as RealmServerService;
      assert.ok(
        realmServer.availableRealmIdentifiers.includes(ri(baseRealm.url)),
        'the base realm still loads when a trusted server is unreachable',
      );
      assert.notOk(
        realmServer.availableRealmIdentifiers.includes(ri(testRealmURL)),
        'the unreachable server’s realm is not in the list yet',
      );
    });

    test('the unreachable trusted server is recorded so a notice can name it', async function (assert) {
      let realmServer = getService('realm-server') as RealmServerService;
      assert.deepEqual(
        realmServer.unreachableRealmServers,
        [testRealmServerURL],
        'the unreachable trusted server is recorded',
      );
    });

    test('retry recovers the realm and clears the notice once the server is reachable', async function (assert) {
      let realmServer = getService('realm-server') as RealmServerService;
      let matrixService = getService('matrix-service') as MatrixService;

      setRealmAuthFailure(false);
      let allRecovered = await matrixService.retryUnreachableRealmServers();

      assert.ok(allRecovered, 'retry reports all servers recovered');
      assert.ok(
        realmServer.availableRealmIdentifiers.includes(ri(testRealmURL)),
        'the previously-unreachable realm now appears',
      );
      assert.deepEqual(
        realmServer.unreachableRealmServers,
        [],
        'the notice clears once the server is reachable',
      );
    });
  },
);

// A runtime `app.boxel.realm-servers` account-data refresh (as opposed to the
// fail-loud boot assembly) must not erase already-loaded workspaces when a
// trusted server is transiently unreachable. The event-time path merges rather
// than replaces while any server is unreachable.
module(
  'Integration | matrix-service | account-data refresh survives a transient outage',
  function (hooks) {
    setupRenderingTest(hooks);
    setupLocalIndexing(hooks);

    let mockMatrixUtils = setupMockMatrix(hooks, {
      loggedInAs: '@testuser:localhost',
      activeRealms: [baseRealm.url, testRealmURL],
      activeRealmServers: [testRealmServerURL],
    });

    hooks.beforeEach(async function (this: RenderingTestContext) {
      await setupIntegrationTestRealm({
        mockMatrixUtils,
        contents: {},
        startMatrix: false,
      });
      let realmServer = getService('realm-server') as RealmServerService;
      await realmServer.setAvailableRealmIdentifiers([]);
      // Boot healthy so the trusted-servers path is authoritative and the
      // user's realm is loaded before the simulated outage.
      let matrixService = getService('matrix-service') as MatrixService;
      await matrixService.ready;
      await matrixService.start();
    });

    test('a refresh while the server is unreachable keeps the already-loaded realm', async function (assert) {
      let realmServer = getService('realm-server') as RealmServerService;
      let matrixService = getService('matrix-service') as MatrixService;

      assert.ok(
        realmServer.availableRealmIdentifiers.includes(ri(testRealmURL)),
        'the realm is loaded after a healthy boot',
      );

      // The server goes down; a runtime account-data refresh arrives.
      setRealmAuthFailure(true);
      await matrixService.applyTrustedRealmServersAccountData([
        testRealmServerURL,
      ]);

      assert.ok(
        realmServer.availableRealmIdentifiers.includes(ri(testRealmURL)),
        'the transiently-unreachable realm is not wiped from the list',
      );
      assert.deepEqual(
        realmServer.unreachableRealmServers,
        [testRealmServerURL],
        'the server is recorded as unreachable so the notice shows',
      );
    });
  },
);

module(
  'Integration | matrix-service | already-migrated account is untouched',
  function (hooks) {
    setupRenderingTest(hooks);
    setupLocalIndexing(hooks);

    // `app.boxel.realm-servers` is already populated, so boot takes the
    // trusted-servers path and the migration must not run.
    let mockMatrixUtils = setupMockMatrix(hooks, {
      loggedInAs: '@testuser:localhost',
      activeRealms: [testRealmURL],
      activeRealmServers: [testRealmServerURL],
    });

    hooks.beforeEach(async function (this: RenderingTestContext) {
      await setupIntegrationTestRealm({
        mockMatrixUtils,
        contents: {},
        startMatrix: false,
      });
      let realmServer = getService('realm-server') as RealmServerService;
      await realmServer.setAvailableRealmIdentifiers([]);
      let matrixService = getService('matrix-service') as MatrixService;
      await matrixService.ready;
      await matrixService.start();
    });

    test('boot leaves `app.boxel.realm-servers` unchanged', async function (assert) {
      let matrixService = getService('matrix-service') as MatrixService;
      assert.deepEqual(
        await matrixService.getRealmServersFromAccountData(),
        [testRealmServerURL],
        'the existing realm-servers list is neither rewritten nor duplicated',
      );
    });
  },
);

// An account registered straight on Synapse (shared-secret batch creation)
// never goes through host sign-up, so it has neither account-data key — yet it
// may already hold realm permissions. Boot seeds the trusted-servers key with
// the host's own realm server so the permissions-driven assembly (`_realm-auth`)
// runs on the very first login, instead of assembling an empty chooser.
module(
  'Integration | matrix-service | boot seeds own realm server for a keyless account',
  function (hooks) {
    setupRenderingTest(hooks);
    setupLocalIndexing(hooks);

    // Neither `app.boxel.realms` nor `app.boxel.realm-servers` is set — the
    // shape a Synapse-registered account boots with.
    let mockMatrixUtils = setupMockMatrix(hooks, {
      loggedInAs: '@testuser:localhost',
    });

    hooks.beforeEach(async function (this: RenderingTestContext) {
      // `setupIntegrationTestRealm` advertises testRealmURL through `_realm-auth`
      // (i.e. the account holds permissions on it) independent of account data.
      await setupIntegrationTestRealm({
        mockMatrixUtils,
        contents: {},
        startMatrix: false,
      });
      let realmServer = getService('realm-server') as RealmServerService;
      await realmServer.setAvailableRealmIdentifiers([]);
      let matrixService = getService('matrix-service') as MatrixService;
      await matrixService.ready;
      await matrixService.start();
    });

    test('boot assembles the permissioned realm from `_realm-auth`', async function (assert) {
      let realmServer = getService('realm-server') as RealmServerService;
      assert.ok(
        realmServer.availableRealmIdentifiers.includes(ri(testRealmURL)),
        'testRealmURL from _realm-auth appears despite no account-data keys',
      );
    });

    test('boot persists the own realm server into `app.boxel.realm-servers`', async function (assert) {
      let matrixService = getService('matrix-service') as MatrixService;
      assert.deepEqual(
        await matrixService.getRealmServersFromAccountData(),
        [testRealmServerURL],
        'the trusted-servers key is seeded with the host’s own realm server',
      );
    });

    test('boot takes the authoritative trusted-servers path', async function (assert) {
      let matrixService = getService('matrix-service') as MatrixService;
      assert.deepEqual(
        matrixService.bootAssemblyDebug,
        {
          trustedRealmServersAuthoritative: true,
          bootedFromLegacyRealmsList: false,
        },
        'permissions are the source of truth — no legacy-list dependency',
      );
    });
  },
);

// The conservative-scope guard: an account that already has a legacy
// `app.boxel.realms` list must NOT be seeded onto the trusted path by the new
// code — it keeps its existing legacy assembly + lazy-migration behavior. (The
// migration outcome itself is covered by the lazy-migration module above; this
// asserts the seed specifically stays out of the way.)
module(
  'Integration | matrix-service | boot seed leaves a legacy account alone',
  function (hooks) {
    setupRenderingTest(hooks);
    setupLocalIndexing(hooks);

    // Legacy `app.boxel.realms` set, no `app.boxel.realm-servers`.
    let mockMatrixUtils = setupMockMatrix(hooks, {
      loggedInAs: '@testuser:localhost',
      activeRealms: [testRealmURL],
    });

    hooks.beforeEach(async function (this: RenderingTestContext) {
      await setupIntegrationTestRealm({
        mockMatrixUtils,
        contents: {},
        startMatrix: false,
      });
      let realmServer = getService('realm-server') as RealmServerService;
      await realmServer.setAvailableRealmIdentifiers([]);
      let matrixService = getService('matrix-service') as MatrixService;
      await matrixService.ready;
      await matrixService.start();
    });

    test('the account stays on the legacy path (the seed does not fire)', async function (assert) {
      let matrixService = getService('matrix-service') as MatrixService;
      assert.deepEqual(
        matrixService.bootAssemblyDebug,
        {
          trustedRealmServersAuthoritative: false,
          bootedFromLegacyRealmsList: true,
        },
        'a legacy-list account is untouched by the keyless seed',
      );
    });
  },
);

// Leaving a page while it boots aborts the boot's requests, and the page still
// runs the handlers of their failures. A real browser leaving the page is
// covered by `login.spec.ts` in packages/matrix.
module('Integration | matrix-service | a boot that fails', function (hooks) {
  setupFeatureFlag(hooks, 'ACCOUNT_SWITCHER');
  setupRenderingTest(hooks);
  setupLocalIndexing(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL],
    activeRealmServers: [testRealmServerURL],
  });

  let readAccountData = MockClient.prototype.getAccountDataFromServer;
  hooks.afterEach(function () {
    MockClient.prototype.getAccountDataFromServer = readAccountData;
  });

  hooks.beforeEach(async function (this: RenderingTestContext) {
    await setupIntegrationTestRealm({
      mockMatrixUtils,
      contents: {},
      startMatrix: false,
      skipBootIndex: true,
    });
    await (getService('matrix-service') as MatrixService).ready;
  });

  function failReads(failure: () => Error | Promise<Error>) {
    MockClient.prototype.getAccountDataFromServer = async () => {
      throw await failure();
    };
  }

  // Fails the reads of the first boot. The boot after it reads as usual, or
  // fails with `retryFailure`. A second wait fails the test, which would
  // otherwise boot forever.
  function failFirstBoot(
    failure: () => Error | Promise<Error>,
    {
      retryFailure,
      whileWaiting,
    }: {
      retryFailure?: () => Error;
      whileWaiting?: () => void | Promise<void>;
    } = {},
  ) {
    failReads(failure);
    let waits = 0;
    let matrixService = getService('matrix-service') as MatrixService;
    matrixService.waitToBootAgain = async () => {
      waits++;
      if (waits > 1) {
        throw new Error('the boot waited a second time');
      }
      assertSessionStored(matrixService);
      if (retryFailure) {
        failReads(retryFailure);
      } else {
        MockClient.prototype.getAccountDataFromServer = readAccountData;
      }
      await whileWaiting?.();
    };
    return { matrixService, waits: () => waits };
  }

  let otherUser = '@someone-else:localhost';

  function storeOtherAccount() {
    window.localStorage.setItem(
      'auth',
      JSON.stringify({
        user_id: otherUser,
        access_token: 'other-token',
        device_id: 'other-device',
      }),
    );
  }

  function announceOtherAccount() {
    globalThis.dispatchEvent(
      new StorageEvent('storage', {
        key: 'auth',
        newValue: window.localStorage.getItem('auth'),
      }),
    );
  }

  async function assertHeld(matrixService: MatrixService) {
    let assert = QUnit.assert;
    assert.strictEqual(matrixService.otherTabAccount, otherUser);
    // As the index route does for a stored session that isn't up.
    await matrixService.start();
    assert.strictEqual(
      matrixService.loadedUserId,
      '@testuser:localhost',
      'no client was made for the other account',
    );
    assert.false(matrixService.isLoggedIn, 'the tab acts as nobody');
    assert.strictEqual(
      matrixService.persistedUserId,
      otherUser,
      'the other account stays signed in',
    );
  }

  function assertSessionStored(matrixService: MatrixService) {
    QUnit.assert.true(
      matrixService.needsPostLoginRecovery,
      'the session is still stored for the next page to boot from',
    );
  }

  // The Matrix SDK's error for a request that got no answer.
  function connectionError() {
    let error = new Error('fetch failed');
    error.name = 'ConnectionError';
    return error;
  }

  // Browsers can abort the requests before the page hears that it is left.
  test('keeps the session when a request goes unanswered, and boots again', async function (assert) {
    let { matrixService, waits } = failFirstBoot(connectionError);
    await matrixService.start();

    assert.strictEqual(waits(), 1, 'the boot waited once');
    assert.true(matrixService.isLoggedIn, 'the page that stayed is signed in');
  });

  test('keeps the session when any request fails while the page is being left', async function (assert) {
    let { matrixService, waits } = failFirstBoot(() => {
      window.dispatchEvent(new Event('beforeunload'));
      return new Error('aborted');
    });
    await matrixService.start();

    assert.strictEqual(waits(), 1, 'the boot waited once');
    assert.true(matrixService.isLoggedIn, 'the page that stayed is signed in');
  });

  test('boots again on a page the back/forward cache restored', async function (assert) {
    let { matrixService, waits } = failFirstBoot(() => {
      window.dispatchEvent(
        new PageTransitionEvent('pagehide', { persisted: true }),
      );
      window.dispatchEvent(
        new PageTransitionEvent('pageshow', { persisted: true }),
      );
      return new Error('aborted');
    });
    await matrixService.start();

    assert.strictEqual(waits(), 1, 'the boot waited once');
    assert.true(matrixService.isLoggedIn, 'the restored page is signed in');
  });

  test('signs out when a server refuses the boot', async function (assert) {
    let { matrixService, waits } = failFirstBoot(() => new Error('refused'));
    await matrixService.start();

    assert.strictEqual(waits(), 0, 'the boot did not wait');
    assert.false(matrixService.isLoggedIn, 'the boot did not complete');
    assert.false(
      matrixService.needsPostLoginRecovery,
      'the stored session is gone',
    );
  });

  test('signs out when a server refuses the boot that follows a cancelled leave', async function (assert) {
    let { matrixService, waits } = failFirstBoot(
      () => {
        window.dispatchEvent(new Event('beforeunload'));
        return new Error('aborted');
      },
      { retryFailure: () => new Error('refused') },
    );
    await matrixService.start();

    assert.strictEqual(waits(), 1, 'the leave is forgotten after one wait');
    assert.false(
      matrixService.needsPostLoginRecovery,
      'the stored session is gone',
    );
  });

  test('does not boot the account another tab switched to while it waited', async function (assert) {
    let { matrixService, waits } = failFirstBoot(connectionError, {
      whileWaiting() {
        storeOtherAccount();
        announceOtherAccount();
      },
    });
    await matrixService.start();

    assert.strictEqual(waits(), 1, 'the boot waited once');
    await assertHeld(matrixService);
  });

  test('does not boot the account another tab switched to before this tab hears of it', async function (assert) {
    let { matrixService, waits } = failFirstBoot(connectionError, {
      whileWaiting: storeOtherAccount,
    });
    await matrixService.start();

    assert.strictEqual(waits(), 1, 'the boot waited once');
    await assertHeld(matrixService);
    announceOtherAccount();
    await assertHeld(matrixService);
  });

  for (let heard of [true, false]) {
    test(`does not sign out when the switch is what fails the boot, ${heard ? 'after' : 'before'} this tab hears of it`, async function (assert) {
      let { matrixService, waits } = failFirstBoot(() => {
        storeOtherAccount();
        if (heard) {
          announceOtherAccount();
        }
        return new Error('this device was signed out');
      });
      // Signing out would also reset the address that Reload loads.
      let logout = matrixService.logout;
      matrixService.logout = async function (...args) {
        assert.step('logout');
        await logout.apply(matrixService, args);
      };
      await matrixService.start();

      assert.verifySteps([]);
      assert.strictEqual(waits(), 0, 'a held tab does not wait to boot again');
      await assertHeld(matrixService);
    });
  }

  test('does not store its session over the one another tab switched to', async function () {
    let matrixService = getService('matrix-service') as MatrixService;
    let realmServer = getService('realm-server') as RealmServerService;
    realmServer.login = async () => storeOtherAccount();
    await matrixService.start();

    await assertHeld(matrixService);
  });

  // The index route's model boots again while an account switch boots.
  test('a boot that another one overlaps ends with the newer session up, stored and bound once', async function (assert) {
    let matrixService = getService('matrix-service') as MatrixService;
    let realmServer = getService('realm-server') as RealmServerService;
    let reachedLogin = new Deferred<void>();
    let finishLogin = new Deferred<void>();
    let login = realmServer.login;
    realmServer.login = async () => {
      reachedLogin.fulfill();
      await finishLogin.promise;
      await login.call(realmServer);
    };
    let bound = new Map<MockClient, number>();
    let { on, off } = MockClient.prototype;
    let count = (client: MockClient, event: unknown, change: number) => {
      if (event === 'RoomMember.membership') {
        bound.set(client, (bound.get(client) ?? 0) + change);
      }
    };
    MockClient.prototype.on = function (this: MockClient, ...args: any[]) {
      count(this, args[0], 1);
      return (on as any).apply(this, args);
    } as typeof on;
    MockClient.prototype.off = function (this: MockClient, ...args: any[]) {
      if ((bound.get(this) ?? 0) > 0) {
        count(this, args[0], -1);
      }
      return (off as any).apply(this, args);
    } as typeof off;
    let storedAuth = () => JSON.parse(window.localStorage.getItem('auth')!);

    try {
      let first = matrixService.start();
      await reachedLogin.promise;
      let second = matrixService.start({
        auth: { ...storedAuth(), device_id: 'newer-device' },
      });
      finishLogin.fulfill();
      await first;
      assert.true(matrixService.isLoggedIn, 'the first one ends signed in');
      await second;
    } finally {
      Object.assign(MockClient.prototype, { on, off });
    }

    assert.true(matrixService.isLoggedIn, 'the session is still up');
    assert.strictEqual(storedAuth().device_id, 'newer-device');
    assert.deepEqual(
      [...bound.values()],
      [1],
      'only the newer client is bound, and once',
    );
  });

  test('a boot that fails after another one took over ends once that one has', async function (assert) {
    let finishSecond = new Deferred<void>();
    let second: Promise<void> | undefined;
    let { matrixService, waits } = failFirstBoot(() => {
      MockClient.prototype.getAccountDataFromServer = async function (
        this: MockClient,
        ...args
      ) {
        await finishSecond.promise;
        return readAccountData.apply(this, args);
      } as typeof readAccountData;
      second ??= matrixService.start();
      setTimeout(() => finishSecond.fulfill(), 50);
      return new Error('refused');
    });
    await matrixService.start();

    assert.true(matrixService.isLoggedIn, 'the newer session is up');
    assert.strictEqual(waits(), 0, 'the first boot does not run again');
    await second;
  });

  for (let message of [
    'Failed to fetch',
    'NetworkError when attempting to fetch resource.',
    'Load failed',
  ]) {
    test(`keeps the session when a request of the app goes unanswered: ${message}`, async function (assert) {
      let { matrixService, waits } = failFirstBoot(
        () => new TypeError(message),
      );
      await matrixService.start();

      assert.strictEqual(waits(), 1, 'the boot waited once');
      assert.true(matrixService.isLoggedIn, 'the page that stayed is up');
    });
  }

  test('signs out when a bug fails the boot, rather than boot forever', async function (assert) {
    let { matrixService, waits } = failFirstBoot(
      () => new TypeError('x is not a function'),
    );
    await matrixService.start();

    assert.strictEqual(waits(), 0, 'the boot did not wait');
    assert.false(matrixService.needsPostLoginRecovery);
  });

  test('leaves the session alone when another boot took over before the first one failed', async function (assert) {
    let { matrixService, waits } = failFirstBoot(async () => {
      MockClient.prototype.getAccountDataFromServer = readAccountData;
      await matrixService.start();
      // Would sign out a boot that ran after this one.
      failReads(() => new Error('refused'));
      return connectionError();
    });
    await matrixService.start();

    assert.strictEqual(waits(), 0, 'the first boot does not wait to run again');
    assert.true(matrixService.isLoggedIn, 'the session is still up');
  });

  test('leaves the session alone when another boot took over while it waited', async function (assert) {
    let { matrixService } = failFirstBoot(connectionError, {
      async whileWaiting() {
        await matrixService.start();
        // Would sign out a boot that ran after this one.
        failReads(() => new Error('refused'));
      },
    });
    await matrixService.start();

    assert.true(matrixService.isLoggedIn, 'the session is still up');
  });
});
