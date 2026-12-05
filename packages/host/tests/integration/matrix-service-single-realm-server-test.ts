import { settled } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import { baseRealm, ensureTrailingSlash, ri } from '@cardstack/runtime-common';
import {
  APP_BOXEL_CATALOG_REALMS_EVENT_TYPE,
  APP_BOXEL_DASHBOARD_EVENT_TYPE,
  APP_BOXEL_REALMS_EVENT_TYPE,
  APP_BOXEL_REALM_SERVERS_EVENT_TYPE,
  APP_BOXEL_SYSTEM_CARD_EVENT_TYPE,
} from '@cardstack/runtime-common/matrix-constants';

import ENV from '@cardstack/host/config/environment';
import type MatrixService from '@cardstack/host/services/matrix-service';
import type RealmServerService from '@cardstack/host/services/realm-server';

import {
  testRealmURL,
  setupIntegrationTestRealm,
  setupLocalIndexing,
} from '../helpers';
import { setupMockMatrix } from '../helpers/mock-matrix';

import { setupRenderingTest } from '../helpers/setup';

// The single-realm-server mode (BOXEL_SINGLE_REALM_SERVER) is for a test
// stack whose host signs users in against another stack's Matrix server. The
// user's `app.boxel.realm-servers` and `app.boxel.realms` account data then
// belong to the other stack: here they name a foreign realm server and its
// realms. In this mode boot must assemble from this host's own realm server,
// ignore the foreign entries without logging the user out, and never write
// either key.
const foreignRealmServerURL = 'https://realms-other-stack.example/';
const foreignRealmURL = `${foreignRealmServerURL}someone/workspace/`;
const testRealmServerURL = ensureTrailingSlash(ENV.realmServerURL);

type AccountDataWrite = { type: string; content: unknown };
type WritableClient = {
  setAccountData(type: string, content: unknown): Promise<unknown>;
  setAccountDataRaw(type: string, content: unknown): Promise<unknown>;
};

// Records every account-data write the host makes from here on. The spy sits
// on the mock client's prototype, so it also covers a client start() creates
// again from the persisted auth. Returns the writes, a way to write as the
// other stack would (unrecorded), and the restore.
function recordAccountDataWrites(matrixService: MatrixService) {
  let client = (matrixService as unknown as { client: WritableClient }).client;
  let proto = Object.getPrototypeOf(client) as WritableClient;
  let original = proto.setAccountData;
  let originalRaw = proto.setAccountDataRaw;
  let writes: AccountDataWrite[] = [];
  proto.setAccountData = function (
    this: WritableClient,
    type: string,
    content: unknown,
  ) {
    writes.push({ type, content });
    return original.call(this, type, content);
  };
  proto.setAccountDataRaw = function (
    this: WritableClient,
    type: string,
    content: unknown,
  ) {
    writes.push({ type, content });
    return originalRaw.call(this, type, content);
  };
  return {
    writes,
    writeAsOtherStack: (type: string, content: unknown) =>
      original.call(
        (matrixService as unknown as { client: WritableClient }).client,
        type,
        content,
      ),
    restore: () => {
      proto.setAccountData = original;
      proto.setAccountDataRaw = originalRaw;
    },
  };
}

function realmListWrites(writes: AccountDataWrite[]) {
  return writes.filter(
    ({ type }) =>
      type === APP_BOXEL_REALMS_EVENT_TYPE ||
      type === APP_BOXEL_REALM_SERVERS_EVENT_TYPE,
  );
}

// Every write of an `app.boxel.*` key: everything the host shares with the
// other stack except `m.direct`, the standard Matrix DM mapping.
function sharedKeyWrites(writes: AccountDataWrite[]) {
  return writes.filter(({ type }) => type.startsWith('app.boxel.'));
}

async function boot(
  mockMatrixUtils: ReturnType<typeof setupMockMatrix>,
  { single }: { single: boolean },
) {
  await setupIntegrationTestRealm({
    mockMatrixUtils,
    contents: {},
    startMatrix: false,
  });
  let realmServer = getService('realm-server') as RealmServerService;
  await realmServer.setAvailableRealmIdentifiers([]);
  let matrixService = getService('matrix-service') as MatrixService;
  matrixService.singleRealmServer = single;
  await matrixService.ready;
  let recorder = recordAccountDataWrites(matrixService);
  await matrixService.start();
  await settled();
  return recorder;
}

module(
  'Integration | matrix-service | single realm server: foreign trusted server',
  function (hooks) {
    setupRenderingTest(hooks);
    setupLocalIndexing(hooks);

    let mockMatrixUtils = setupMockMatrix(hooks, {
      loggedInAs: '@testuser:localhost',
      activeRealms: [foreignRealmURL],
      activeRealmServers: [foreignRealmServerURL],
    });

    let recorder: ReturnType<typeof recordAccountDataWrites> | undefined;
    hooks.afterEach(function () {
      recorder?.restore();
      recorder = undefined;
    });

    test('with the flag off, a foreign trusted server fails boot and logs the user out (control)', async function (assert) {
      recorder = await boot(mockMatrixUtils, { single: false });
      let matrixService = getService('matrix-service') as MatrixService;
      assert.false(
        matrixService.isLoggedIn,
        'the normal host still refuses a list naming another realm server',
      );
    });

    test('with the flag on, boot ignores the foreign server and stays logged in', async function (assert) {
      recorder = await boot(mockMatrixUtils, { single: true });
      let matrixService = getService('matrix-service') as MatrixService;
      let realmServer = getService('realm-server') as RealmServerService;

      assert.true(matrixService.isLoggedIn, 'the user is not logged out');
      assert.true(
        realmServer.availableRealmIdentifiers.includes(ri(testRealmURL)),
        "the realm from this host's own `_realm-auth` is listed",
      );
      assert.false(
        realmServer.availableRealmIdentifiers.includes(ri(foreignRealmURL)),
        "the other stack's realm from `app.boxel.realms` is not listed",
      );
      assert.deepEqual(
        matrixService.bootAssemblyDebug,
        {
          trustedRealmServersAuthoritative: true,
          bootedFromLegacyRealmsList: false,
        },
        "boot took the trusted path, with this host's own server",
      );
    });

    test('with the flag on, boot writes neither account-data key', async function (assert) {
      recorder = await boot(mockMatrixUtils, { single: true });
      assert.deepEqual(
        realmListWrites(recorder.writes),
        [],
        'no write to app.boxel.realm-servers or app.boxel.realms',
      );
      assert.deepEqual(
        mockMatrixUtils.getActiveRealmServers(),
        [foreignRealmServerURL],
        "the other stack's trusted servers are left as they were",
      );
      assert.deepEqual(
        mockMatrixUtils.getActiveRealms(),
        [foreignRealmURL],
        "the other stack's legacy realm list is left as it was",
      );
    });

    test('with the flag on, a runtime write of either key by the other stack changes nothing', async function (assert) {
      recorder = await boot(mockMatrixUtils, { single: true });
      let matrixService = getService('matrix-service') as MatrixService;
      let realmServer = getService('realm-server') as RealmServerService;
      let before = [...realmServer.availableRealmIdentifiers];

      await recorder.writeAsOtherStack(APP_BOXEL_REALM_SERVERS_EVENT_TYPE, {
        realmServers: [foreignRealmServerURL, 'https://another.example/'],
      });
      await recorder.writeAsOtherStack(APP_BOXEL_REALMS_EVENT_TYPE, {
        realms: [foreignRealmURL, 'https://another.example/x/y/'],
      });
      await settled();

      assert.true(matrixService.isLoggedIn, 'the user is still logged in');
      assert.deepEqual(
        realmServer.availableRealmIdentifiers,
        before,
        'the realm list is unchanged',
      );
      assert.deepEqual(
        realmListWrites(recorder.writes),
        [],
        'the host wrote nothing back',
      );
    });

    test('with the flag on, creating and removing a realm writes neither key', async function (assert) {
      recorder = await boot(mockMatrixUtils, { single: true });
      let matrixService = getService('matrix-service') as MatrixService;
      let realmServer = getService('realm-server') as RealmServerService;
      let newRealmURL = `${new URL(testRealmURL).origin}/testuser/new-one/`;
      realmServer.createRealm = async () => new URL(newRealmURL);

      await matrixService.createPersonalRealmForUser({
        endpoint: 'new-one',
        name: 'New One',
      });
      assert.true(
        realmServer.availableRealmIdentifiers.includes(ri(newRealmURL)),
        'the new realm is listed in this session',
      );

      await matrixService.removeRealmFromAccountData(newRealmURL);
      assert.false(
        realmServer.availableRealmIdentifiers.includes(ri(newRealmURL)),
        'the removed realm leaves this session',
      );

      await matrixService.appendRealmServerToAccountData(
        'https://yet-another.example/',
      );
      assert.deepEqual(
        realmListWrites(recorder.writes),
        [],
        'no write to app.boxel.realm-servers or app.boxel.realms',
      );
      assert.deepEqual(
        mockMatrixUtils.getActiveRealms(),
        [foreignRealmURL],
        "the other stack's legacy realm list is left as it was",
      );
      assert.deepEqual(
        mockMatrixUtils.getActiveRealmServers(),
        [foreignRealmServerURL],
        "the other stack's trusted servers are left as they were",
      );
    });
  },
);

// An account the other stack's host has not migrated yet: only the legacy
// `app.boxel.realms` list, holding the other stack's realms. The normal host
// would fall back to that list and run the lazy migration, writing
// `app.boxel.realm-servers`.
module(
  'Integration | matrix-service | single realm server: unmigrated account',
  function (hooks) {
    setupRenderingTest(hooks);
    setupLocalIndexing(hooks);

    let mockMatrixUtils = setupMockMatrix(hooks, {
      loggedInAs: '@testuser:localhost',
      activeRealms: [baseRealm.url, foreignRealmURL],
    });

    let recorder: ReturnType<typeof recordAccountDataWrites> | undefined;
    hooks.afterEach(function () {
      recorder?.restore();
      recorder = undefined;
    });

    test('with the flag off, the lazy migration writes `app.boxel.realm-servers` (control)', async function (assert) {
      recorder = await boot(mockMatrixUtils, { single: false });
      assert.deepEqual(
        realmListWrites(recorder.writes).map(({ type }) => type),
        [APP_BOXEL_REALM_SERVERS_EVENT_TYPE],
        'the normal host migrates the account',
      );
    });

    test('with the flag on, boot skips the legacy list and the migration', async function (assert) {
      recorder = await boot(mockMatrixUtils, { single: true });
      let matrixService = getService('matrix-service') as MatrixService;
      let realmServer = getService('realm-server') as RealmServerService;

      assert.true(matrixService.isLoggedIn, 'the user is logged in');
      assert.true(
        realmServer.availableRealmIdentifiers.includes(ri(testRealmURL)),
        "the realm from this host's own `_realm-auth` is listed",
      );
      assert.false(
        realmServer.availableRealmIdentifiers.includes(ri(foreignRealmURL)),
        "the other stack's realm is not listed",
      );
      assert.deepEqual(
        realmListWrites(recorder.writes),
        [],
        'no migration write',
      );
      assert.deepEqual(
        mockMatrixUtils.getActiveRealmServers(),
        [],
        'app.boxel.realm-servers stays unset',
      );
    });
  },
);

// An account with neither key. The normal host seeds `app.boxel.realm-servers`
// with its own realm server once `_realm-auth` finds a realm.
module(
  'Integration | matrix-service | single realm server: keyless account',
  function (hooks) {
    setupRenderingTest(hooks);
    setupLocalIndexing(hooks);

    let mockMatrixUtils = setupMockMatrix(hooks, {
      loggedInAs: '@testuser:localhost',
    });

    let recorder: ReturnType<typeof recordAccountDataWrites> | undefined;
    hooks.afterEach(function () {
      recorder?.restore();
      recorder = undefined;
    });

    test('with the flag off, boot seeds `app.boxel.realm-servers` (control)', async function (assert) {
      recorder = await boot(mockMatrixUtils, { single: false });
      assert.deepEqual(
        mockMatrixUtils.getActiveRealmServers(),
        [testRealmServerURL],
        'the normal host persists its own realm server',
      );
    });

    test('with the flag on, boot assembles from its own server without the seed write', async function (assert) {
      recorder = await boot(mockMatrixUtils, { single: true });
      let realmServer = getService('realm-server') as RealmServerService;
      assert.true(
        realmServer.availableRealmIdentifiers.includes(ri(testRealmURL)),
        "the realm from this host's own `_realm-auth` is listed",
      );
      assert.deepEqual(realmListWrites(recorder.writes), [], 'no seed write');
      assert.deepEqual(
        mockMatrixUtils.getActiveRealmServers(),
        [],
        'app.boxel.realm-servers stays unset',
      );
    });
  },
);

// The other keys the host keeps in account data: the Catalogs picks and the
// favorites name realms, so only this host's own entries are kept; the
// dashboard state and the system card are ignored, and start from defaults.
// Under the flag none of them is written; changes hold for the session.
const ownCatalogRealmURL = `${new URL(testRealmURL).origin}/someone/public/`;
const foreignSystemCardId = `${foreignRealmServerURL}someone/system-card`;

module(
  'Integration | matrix-service | single realm server: catalogs, favorites, dashboard, system card',
  function (hooks) {
    setupRenderingTest(hooks);
    setupLocalIndexing(hooks);

    let mockMatrixUtils = setupMockMatrix(hooks, {
      loggedInAs: '@testuser:localhost',
      activeRealms: [testRealmURL],
      activeRealmServers: [testRealmServerURL],
      catalogRealms: [ownCatalogRealmURL, foreignRealmURL],
      workspaceFavorites: [testRealmURL, foreignRealmURL],
      dashboardState: { onboardingDismissed: true, agent: 'codex' },
      systemCardAccountData: { id: foreignSystemCardId },
    });

    let recorder: ReturnType<typeof recordAccountDataWrites> | undefined;
    hooks.afterEach(function () {
      recorder?.restore();
      recorder = undefined;
    });

    test('with the flag on, boot keeps only own-server catalogs and favorites', async function (assert) {
      recorder = await boot(mockMatrixUtils, { single: true });
      let matrixService = getService('matrix-service') as MatrixService;
      let realmServer = getService('realm-server') as RealmServerService;

      assert.true(matrixService.isLoggedIn, 'the user is logged in');
      assert.deepEqual(
        realmServer.userCatalogPicks,
        [ownCatalogRealmURL],
        'the foreign catalog is dropped',
      );
      assert.deepEqual(
        matrixService.workspaceFavorites,
        [testRealmURL],
        'the foreign favorite is dropped',
      );
      assert.deepEqual(
        await matrixService.getWorkspaceFavorites(),
        [testRealmURL],
        'the favorites read is the session list',
      );
    });

    test('with the flag on, the dashboard and system card start from defaults', async function (assert) {
      recorder = await boot(mockMatrixUtils, { single: true });
      let matrixService = getService('matrix-service') as MatrixService;
      assert.deepEqual(
        matrixService.dashboardState,
        {},
        "the other stack's dashboard state is ignored",
      );
      assert.strictEqual(
        (matrixService as unknown as { _userChoiceId?: string })._userChoiceId,
        undefined,
        "the other stack's system card choice is ignored",
      );
    });

    test('with the flag on, nothing writes an app.boxel key', async function (assert) {
      recorder = await boot(mockMatrixUtils, { single: true });
      let matrixService = getService('matrix-service') as MatrixService;
      let realmServer = getService('realm-server') as RealmServerService;

      await matrixService.addWorkspaceFavorite(ownCatalogRealmURL);
      await matrixService.removeWorkspaceFavorite(testRealmURL);
      await matrixService.setUserCatalogRealms([]);
      await matrixService.updateDashboardState({ openedCard: true });
      await matrixService.updateDashboardState((stored) => ({
        agentSetup: { claude: (stored.agentSetup?.claude ?? 0) + 1 },
      }));
      await matrixService.setUserSystemCard(undefined);
      await settled();

      assert.deepEqual(
        sharedKeyWrites(recorder.writes),
        [],
        'no app.boxel.* account-data write at boot or after',
      );
      assert.deepEqual(
        matrixService.workspaceFavorites,
        [ownCatalogRealmURL],
        'favorites changed for the session',
      );
      assert.deepEqual(
        realmServer.userCatalogPicks,
        [],
        'catalog picks changed for the session',
      );
      assert.deepEqual(
        matrixService.dashboardState,
        { openedCard: true, agentSetup: { claude: 1 } },
        'dashboard state changed for the session',
      );
    });

    test("with the flag on, the other stack's writes to these keys change nothing", async function (assert) {
      recorder = await boot(mockMatrixUtils, { single: true });
      let matrixService = getService('matrix-service') as MatrixService;
      let realmServer = getService('realm-server') as RealmServerService;

      await recorder.writeAsOtherStack(APP_BOXEL_CATALOG_REALMS_EVENT_TYPE, {
        realms: [foreignRealmURL],
      });
      await recorder.writeAsOtherStack(APP_BOXEL_DASHBOARD_EVENT_TYPE, {
        onboardingDismissed: true,
      });
      await recorder.writeAsOtherStack(APP_BOXEL_SYSTEM_CARD_EVENT_TYPE, {
        id: foreignSystemCardId,
      });
      await settled();

      assert.true(matrixService.isLoggedIn, 'the user is still logged in');
      assert.deepEqual(
        realmServer.userCatalogPicks,
        [ownCatalogRealmURL],
        'catalog picks unchanged',
      );
      assert.deepEqual(
        matrixService.dashboardState,
        {},
        'dashboard state unchanged',
      );
      assert.strictEqual(
        (matrixService as unknown as { _userChoiceId?: string })._userChoiceId,
        undefined,
        'system card choice unchanged',
      );
    });
  },
);

// Flag off, the same keys are read as stored and written as before. No system
// card here: the normal host would load the stored card, and a foreign one
// can't be fetched in tests.
module(
  'Integration | matrix-service | single realm server off: catalogs, favorites, dashboard',
  function (hooks) {
    setupRenderingTest(hooks);
    setupLocalIndexing(hooks);

    let mockMatrixUtils = setupMockMatrix(hooks, {
      loggedInAs: '@testuser:localhost',
      activeRealms: [testRealmURL],
      activeRealmServers: [testRealmServerURL],
      catalogRealms: [ownCatalogRealmURL, foreignRealmURL],
      workspaceFavorites: [testRealmURL, foreignRealmURL],
      dashboardState: { onboardingDismissed: true, agent: 'codex' },
    });

    let recorder: ReturnType<typeof recordAccountDataWrites> | undefined;
    hooks.afterEach(function () {
      recorder?.restore();
      recorder = undefined;
    });

    test('with the flag off, boot reads these keys as stored (control)', async function (assert) {
      recorder = await boot(mockMatrixUtils, { single: false });
      let matrixService = getService('matrix-service') as MatrixService;
      let realmServer = getService('realm-server') as RealmServerService;
      assert.deepEqual(
        realmServer.userCatalogPicks,
        [ownCatalogRealmURL, foreignRealmURL],
        'every stored catalog is kept',
      );
      assert.deepEqual(
        matrixService.workspaceFavorites,
        [testRealmURL, foreignRealmURL],
        'every stored favorite is kept',
      );
      assert.deepEqual(
        matrixService.dashboardState,
        { onboardingDismissed: true, agent: 'codex' },
        'the stored dashboard state is read',
      );
    });

    test('with the flag off, a favorite change writes its key (control)', async function (assert) {
      recorder = await boot(mockMatrixUtils, { single: false });
      let matrixService = getService('matrix-service') as MatrixService;
      await matrixService.addWorkspaceFavorite(ownCatalogRealmURL);
      assert.deepEqual(
        sharedKeyWrites(recorder.writes)
          .map(({ type }) => type)
          .filter((type) => type === 'app.boxel.workspace-favorites'),
        ['app.boxel.workspace-favorites'],
        'the normal host persists the favorite',
      );
    });
  },
);
