import {
  click,
  fillIn,
  find,
  focus,
  settled,
  triggerEvent,
  waitFor,
  waitUntil,
} from '@ember/test-helpers';

import { CardsGrid } from '@cardstack/base/cards-grid';
import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import { TrackedObject } from 'tracked-built-ins';

import {
  Deferred,
  baseRealm,
  param,
  query,
  ReadinessTimeoutError,
  type PublishProgress,
} from '@cardstack/runtime-common';

import { AUTO_HIDE_MS } from '@cardstack/host/components/ai-assistant/toast';
import ENV from '@cardstack/host/config/environment';
import { VISITOR_PREVIEW_FRAME_NAME } from '@cardstack/host/lib/visitor-preview';
import type RealmService from '@cardstack/host/services/realm';

import {
  delay,
  setupRealmCacheTeardown,
  withCachedRealmSetup,
  getDbAdapter,
  setupLocalIndexing,
  setupOnSave,
  testRealmURL,
  setupAcceptanceTestRealm,
  SYSTEM_CARD_FIXTURE_CONTENTS,
  visitOperatorMode,
  testRealmInfo,
  realmConfigCardJSON,
  fixtureImageURL,
} from '../helpers';

// Per-user published-realm URL host. Standard mode: `localhost:4201`;
// env mode: `realm-server.<slug>.localhost`. The publishing UI builds
// URLs of the form `https://<username>.<host>/<realm>/` (or
// `<custom-subdomain>.<host>/` for boxel-site claims), so the
// assertions need to derive the host the same way the UI does.
// publishedRealmBoxelSpaceDomain and publishedRealmBoxelSiteDomain are
// distinct in the host config, but in this test environment they
// resolve to the same value, so one const covers both.
const publishedSpaceHost = ENV.publishedRealmBoxelSpaceDomain;

import { assertAiToastButtonOnTop } from '../helpers/ai-assistant-toast';
import { viewCardDemoCardSource } from '../helpers/cards/view-card-demo';
import { setupMockMatrix } from '../helpers/mock-matrix';
import { setupApplicationTest } from '../helpers/setup';
import { TEST_CLOCK_INSTANT } from '../helpers/test-clock';

const personCardSource = `
  import { contains, containsMany, field, linksToMany, CardDef, Component } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";

  export class Person extends CardDef {
    static displayName = 'Person';
    @field firstName = contains(StringField);
    @field lastName = contains(StringField);
    @field cardTitle = contains(StringField, {
      computeVia: function (this: Person) {
        return [this.firstName, this.lastName].filter(Boolean).join(' ');
      },
    });
    static isolated = class Isolated extends Component<typeof this> {
      <template>
          <p>Title: <@fields.cardTitle /></p>
      </template>
    };
  }
`;

function withUpdatedTestRealmInfo(
  updates: Partial<typeof testRealmInfo>,
): () => void {
  let realmService = getService('realm') as any;
  let realmResource = realmService.realms.get(testRealmURL);
  if (!realmResource) {
    throw new Error('Test realm resource is not registered');
  }

  let previousInfo = realmResource.info;
  let baseInfo = previousInfo ? { ...previousInfo } : { ...testRealmInfo };

  realmResource.info = new TrackedObject({
    ...baseInfo,
    ...updates,
  });

  return () => {
    realmResource.info = previousInfo;
  };
}

// Stubs the realm-server `allocateUnlistedPath` method (which normally hits the
// server that owns the random slug), returning the given slug(s) — successive
// calls walk the list and then stick on the last entry, so passing two slugs
// covers the initial load + a "New link" regenerate. Returns a restore function.
function stubUnlistedPath(slugs: string | string[]): () => void {
  let realmServer = getService('realm-server') as any;
  let original = realmServer.allocateUnlistedPath;
  let queue = Array.isArray(slugs) ? [...slugs] : [slugs];
  realmServer.allocateUnlistedPath = async (sourceRealmURL: string) => {
    let slug = queue.length > 1 ? queue.shift()! : queue[0];
    return { sourceRealmURL, slug };
  };
  return () => {
    realmServer.allocateUnlistedPath = original;
  };
}

module('Acceptance | host submode', function (hooks) {
  setupApplicationTest(hooks);
  setupLocalIndexing(hooks);
  setupOnSave(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [baseRealm.url, testRealmURL],
  });

  let realmContents: any;

  hooks.beforeEach(function () {
    realmContents = {
      ...SYSTEM_CARD_FIXTURE_CONTENTS,
      'index.json': new CardsGrid(),
      'realm.json': realmConfigCardJSON({
        name: 'Test Workspace B',
        backgroundURL:
          '/test-fixtures/realm-images/pawel-czerwinski-Ly-ZLa-A5jti-Y-unsplash.jpg',
        iconURL: '/test-fixtures/realm-images/boxel-logo.png',
      }),
      'person.gts': personCardSource,
      'view-card-demo.gts': viewCardDemoCardSource,
      'Person/1.json': {
        data: {
          type: 'card',
          attributes: {
            firstName: 'A',
            lastName: 'B',
          },
          meta: {
            adoptsFrom: {
              module: '../person',
              name: 'Person',
            },
          },
        },
      },
      'Person/2.json': {
        data: {
          type: 'card',
          attributes: {
            firstName: 'B',
            lastName: 'C',
          },
          meta: {
            adoptsFrom: {
              module: '../person',
              name: 'Person',
            },
          },
        },
      },
      'Person/3.json': {
        data: {
          type: 'card',
          attributes: {
            firstName: 'C',
            lastName: 'D',
          },
          meta: {
            adoptsFrom: {
              module: '../person',
              name: 'Person',
            },
          },
        },
      },
      'ViewCardDemo/1.json': {
        data: {
          type: 'card',
          attributes: {
            cardTitle: 'Primary View Demo',
            targetCardURL: `${testRealmURL}ViewCardDemo/2.json`,
          },
          meta: {
            adoptsFrom: {
              module: '../view-card-demo',
              name: 'ViewCardDemo',
            },
          },
        },
      },
      'ViewCardDemo/2.json': {
        data: {
          type: 'card',
          attributes: {
            cardTitle: 'Secondary View Demo',
            targetCardURL: `${testRealmURL}ViewCardDemo/3.json`,
          },
          meta: {
            adoptsFrom: {
              module: '../view-card-demo',
              name: 'ViewCardDemo',
            },
          },
        },
      },
      'ViewCardDemo/3.json': {
        data: {
          type: 'card',
          attributes: {
            cardTitle: 'Tertiary View Demo',
            targetCardURL: `${testRealmURL}ViewCardDemo/1.json`,
          },
          meta: {
            adoptsFrom: {
              module: '../view-card-demo',
              name: 'ViewCardDemo',
            },
          },
        },
      },
    };
  });

  module('with a dangling host routing rule', function (hooks) {
    // Each snapshot this module's tests create stays attached until it is
    // deleted, and SQLite caps attached databases per connection. The prefix is
    // derived from the running module's name, and nested modules have distinct
    // names, so every scope that runs tests registers its own teardown.
    setupRealmCacheTeardown(hooks);

    hooks.beforeEach(async function () {
      let dbAdapter = await getDbAdapter();
      await query(dbAdapter, [
        `INSERT INTO realm_metadata (url, publishable) VALUES (`,
        param(testRealmURL),
        `,`,
        param(true),
        `) ON CONFLICT (url) DO UPDATE SET publishable = true`,
      ]);
      // A `/` routing rule whose target card was never created, so the
      // `instance` link dangles.
      realmContents['realm.json'] = {
        data: {
          type: 'card',
          attributes: {
            cardInfo: { name: 'Test Workspace B' },
            hostRoutingRules: [{ path: '/' }],
          },
          relationships: {
            'hostRoutingRules.0.instance': {
              links: { self: './does-not-exist' },
            },
          },
          meta: {
            adoptsFrom: {
              module: '@cardstack/base/realm-config',
              name: 'RealmConfig',
            },
          },
        },
      };
      // Each of these nested modules builds the same realm for every one of its
      // tests, so the indexed result is cached per module and restored instead
      // of being rebuilt. The seeded realm_metadata row above is part of what
      // the snapshot captures, so a restored test starts from the same state.
      await withCachedRealmSetup(async () => {
        await setupAcceptanceTestRealm({
          mockMatrixUtils,
          contents: realmContents,
        });
      });

      // `withUpdatedTestRealmInfo` reads the realm service's resource for this
      // realm, and some tests read it before their own visit. Nothing in the
      // harness registers it — app components do, incidentally, while rendering
      // during setup — so ask for it here rather than depend on what the setup
      // visit happened to render.
      await (getService('realm') as RealmService).ensureRealmMeta(testRealmURL);
    });

    test('publish modal warns that a routing rule points to a missing card', async function (assert) {
      await visitOperatorMode({
        submode: 'host',
        trail: [`${testRealmURL}Person/1.json`],
      });

      await click('[data-test-publish-realm-button]');
      await waitFor('[data-test-publish-realm-modal]');
      await waitFor('[data-test-dangling-routing-warning]');
      assert
        .dom('[data-test-dangling-routing-warning]')
        .exists('the dangling-routing warning shows in the publish modal');
      assert
        .dom('[data-test-dangling-routing-warning]')
        .containsText(
          'does-not-exist',
          'the warning names the missing routing target',
        );
    });
  });

  module('with a realm that is not publishable', function (hooks) {
    // Each snapshot this module's tests create stays attached until it is
    // deleted, and SQLite caps attached databases per connection. The prefix is
    // derived from the running module's name, and nested modules have distinct
    // names, so every scope that runs tests registers its own teardown.
    setupRealmCacheTeardown(hooks);

    hooks.beforeEach(async function () {
      // No realm_metadata row at all, which is how most realms sit: the table
      // is created empty and only createRealm and publishing ever write to it.
      // The publish endpoint refuses anything that is not explicitly
      // publishable, so a missing row is a refusal — the state a realm
      // predating the table, or a disk-mounted bootstrap realm, is in.
      let dbAdapter = await getDbAdapter();
      await query(dbAdapter, [
        `DELETE FROM realm_metadata WHERE url =`,
        param(testRealmURL),
      ]);
      // Each of these nested modules builds the same realm for every one of its
      // tests, so the indexed result is cached per module and restored instead
      // of being rebuilt. The realm_metadata state above is part of what the
      // snapshot captures, so a restored test starts from the same state.
      await withCachedRealmSetup(async () => {
        await setupAcceptanceTestRealm({
          mockMatrixUtils,
          contents: realmContents,
        });
      });

      // `withUpdatedTestRealmInfo` reads the realm service's resource for this
      // realm, and some tests read it before their own visit. Nothing in the
      // harness registers it — app components do, incidentally, while rendering
      // during setup — so ask for it here rather than depend on what the setup
      // visit happened to render.
      await (getService('realm') as RealmService).ensureRealmMeta(testRealmURL);
    });

    test('host submode is not available', async function (assert) {
      await visitOperatorMode({
        submode: 'code',
        stacks: [[{ id: `${testRealmURL}index`, format: 'isolated' }]],
      });

      await click('[data-test-submode-switcher] button');
      assert.dom('[data-test-boxel-menu-item-text="Host"]').doesNotExist();
    });

    test('visiting host submode via query parameter shows a button to interact submode', async function (assert) {
      await visitOperatorMode({
        submode: 'host',
        stacks: [[{ id: `${testRealmURL}Person/1.json`, format: 'isolated' }]],
      });
      await click('[data-test-switch-to-interact]');

      assert.dom('[data-test-submode-switcher]').hasText('Interact');
      assert.dom(`[data-test-stack-card="${testRealmURL}Person/1"]`).exists();
    });

    test('the publish modal warns that the workspace cannot be published', async function (assert) {
      await visitOperatorMode({
        submode: 'host',
        trail: [`${testRealmURL}Person/1.json`],
      });
      await click('[data-test-publish-realm-button]');
      await waitFor('[data-test-publish-realm-modal]');
      // The warning waits on the dialog's own `ensureRealmMeta`, so it can
      // render a beat after the dialog does.
      await waitFor('[data-test-unpublishable-realm-warning]');

      assert
        .dom('[data-test-unpublishable-realm-warning]')
        .containsText(
          'not publishable',
          'the warning states the workspace cannot be published',
        );

      // Selecting a domain is what clears the rest of `isPublishDisabled`, so
      // without this the assertion below would hold on any realm at all and
      // say nothing about publishability.
      await click('[data-test-default-domain-checkbox]');
      assert
        .dom('[data-test-publish-button]')
        .isDisabled(
          'publishing stays withheld with a domain selected, rather than being left to fail against the endpoint',
        );
    });
  });

  module('with a realm flagged unpublishable', function (hooks) {
    // Each snapshot this module's tests create stays attached until it is
    // deleted, and SQLite caps attached databases per connection. The prefix is
    // derived from the running module's name, and nested modules have distinct
    // names, so every scope that runs tests registers its own teardown.
    setupRealmCacheTeardown(hooks);

    hooks.beforeEach(async function () {
      // publishable explicitly false, rather than absent: the state publishing
      // leaves the published copy in, so opening a published site's own
      // workspace lands here. Seeded BEFORE setupAcceptanceTestRealm so
      // parseRealmInfo's first read — the one that gets cached — sees it.
      let dbAdapter = await getDbAdapter();
      await query(dbAdapter, [
        `INSERT INTO realm_metadata (url, publishable) VALUES (`,
        param(testRealmURL),
        `,`,
        param(false),
        `) ON CONFLICT (url) DO UPDATE SET publishable = false`,
      ]);
      await withCachedRealmSetup(async () => {
        await setupAcceptanceTestRealm({
          mockMatrixUtils,
          contents: realmContents,
        });
      });
      await (getService('realm') as RealmService).ensureRealmMeta(testRealmURL);
    });

    test('the publish modal warns and withholds publishing', async function (assert) {
      await visitOperatorMode({
        submode: 'host',
        trail: [`${testRealmURL}Person/1.json`],
      });
      await click('[data-test-publish-realm-button]');
      await waitFor('[data-test-publish-realm-modal]');
      await waitFor('[data-test-unpublishable-realm-warning]');

      assert
        .dom('[data-test-unpublishable-realm-warning]')
        .containsText('not publishable');

      await click('[data-test-default-domain-checkbox]');
      assert
        .dom('[data-test-publish-button]')
        .isDisabled(
          'a domain is selected, so only the publishability gate can be holding this',
        );
    });
  });

  module('with a realm that is publishable', function (hooks) {
    // Each snapshot this module's tests create stays attached until it is
    // deleted, and SQLite caps attached databases per connection. The prefix is
    // derived from the running module's name, and nested modules have distinct
    // names, so every scope that runs tests registers its own teardown.
    setupRealmCacheTeardown(hooks);

    hooks.beforeEach(async function () {
      // CS-10053: publishable lives in realm_metadata now. Seed the row
      // BEFORE setupAcceptanceTestRealm so parseRealmInfo's first read
      // (which gets cached) sees publishable: true.
      let dbAdapter = await getDbAdapter();
      await query(dbAdapter, [
        `INSERT INTO realm_metadata (url, publishable) VALUES (`,
        param(testRealmURL),
        `,`,
        param(true),
        `) ON CONFLICT (url) DO UPDATE SET publishable = true`,
      ]);
      // Each of these nested modules builds the same realm for every one of its
      // tests, so the indexed result is cached per module and restored instead
      // of being rebuilt. The seeded realm_metadata row above is part of what
      // the snapshot captures, so a restored test starts from the same state.
      await withCachedRealmSetup(async () => {
        await setupAcceptanceTestRealm({
          mockMatrixUtils,
          contents: realmContents,
        });
      });

      // `withUpdatedTestRealmInfo` reads the realm service's resource for this
      // realm, and some tests read it before their own visit. Nothing in the
      // harness registers it — app components do, incidentally, while rendering
      // during setup — so ask for it here rather than depend on what the setup
      // visit happened to render.
      await (getService('realm') as RealmService).ensureRealmMeta(testRealmURL);
    });

    test('host submode is available', async function (assert) {
      await visitOperatorMode({
        submode: 'interact',
        stacks: [[{ id: `${testRealmURL}index`, format: 'isolated' }]],
      });

      await click('[data-test-submode-switcher] button');
      assert.dom('[data-test-boxel-menu-item-text="Host"]').exists();
    });

    test('search is not present', async function (assert) {
      await visitOperatorMode({
        submode: 'host',
        trail: [`${testRealmURL}Person/1.json`],
      });

      assert.dom('[data-test-open-search-field]').doesNotExist();
    });

    test('the publish modal shows no unpublishability warning', async function (assert) {
      await visitOperatorMode({
        submode: 'host',
        trail: [`${testRealmURL}Person/1.json`],
      });
      await click('[data-test-publish-realm-button]');
      await waitFor('[data-test-publish-realm-modal]');
      await waitFor('[data-test-default-domain-checkbox]');

      assert.dom('[data-test-unpublishable-realm-warning]').doesNotExist();

      // A publishable workspace must reach an *enabled* publish button once a
      // domain is picked. Without this the absence of the warning above would
      // also be satisfied by realm info that never loaded at all.
      await click('[data-test-default-domain-checkbox]');
      assert.dom('[data-test-publish-button]').isNotDisabled();
    });

    // Answers `index-pending` until the test says indexing has finished.
    function stubIndexingReport() {
      let realm = getService('realm') as RealmService;
      let original = realm.fetchPrivateDependencyReport;
      let stub = {
        indexing: true,
        checks: 0,
        restore: () => {
          realm.fetchPrivateDependencyReport = original;
        },
      };
      realm.fetchPrivateDependencyReport = async (realmURL: string) => {
        stub.checks++;
        return {
          realmURL,
          violations: [],
          ...(stub.indexing
            ? { publishable: false, warningTypes: ['index-pending'] }
            : { publishable: true, warningTypes: [] }),
        };
      };
      return stub;
    }

    test('the publish modal warns while the workspace is still indexing and asks again until it finishes', async function (assert) {
      let stub = stubIndexingReport();
      try {
        await visitOperatorMode({
          submode: 'host',
          trail: [`${testRealmURL}Person/1.json`],
        });
        await click('[data-test-publish-realm-button]');
        await waitFor('[data-test-index-pending-warning]');
        assert
          .dom('[data-test-index-pending-warning]')
          .containsText('still indexing');

        stub.indexing = false;
        await waitFor('[data-test-recheck-clean]', { timeout: 5000 });
        assert
          .dom('[data-test-index-pending-warning]')
          .doesNotExist('a report from a settled index clears the warning');
        assert
          .dom('[data-test-recheck-clean]')
          .containsText('Indexing finished', 'the clean result is stated')
          .isNotFocused('a re-check nobody asked for leaves focus alone');
        assert.true(stub.checks >= 2, 'the modal asked again by itself');
      } finally {
        stub.restore();
      }
    });

    test('the publish modal checks again on request while the workspace is still indexing', async function (assert) {
      let stub = stubIndexingReport();
      try {
        await visitOperatorMode({
          submode: 'host',
          trail: [`${testRealmURL}Person/1.json`],
        });
        await click('[data-test-publish-realm-button]');
        await waitFor('[data-test-index-pending-warning]');

        stub.indexing = false;
        await click('[data-test-index-pending-recheck]');
        assert
          .dom('[data-test-index-pending-warning]')
          .doesNotExist('a report from a settled index clears the warning');
        assert
          .dom('[data-test-recheck-clean]')
          .containsText('Indexing finished', 'the clean result is stated')
          .isFocused('focus moves to the stated result');
      } finally {
        stub.restore();
      }
    });

    test('a re-check that finishes later leaves focus where the person moved it', async function (assert) {
      let stub = stubIndexingReport();
      try {
        await visitOperatorMode({
          submode: 'host',
          trail: [`${testRealmURL}Person/1.json`],
        });
        await click('[data-test-publish-realm-button]');
        await waitFor('[data-test-index-pending-warning]');
        await click('[data-test-index-pending-recheck]');
        assert
          .dom('[data-test-index-pending-warning]')
          .exists('the re-check the person asked for is still indexing');

        await focus('[data-test-default-domain-checkbox]');
        stub.indexing = false;
        await waitFor('[data-test-recheck-clean]', { timeout: 5000 });
        assert.dom('[data-test-recheck-clean]').isNotFocused();
        assert
          .dom('[data-test-default-domain-checkbox]')
          .isFocused('focus stays where the person moved it');
      } finally {
        stub.restore();
      }
    });

    test('a re-check that removes the focused Check again button moves focus to the result', async function (assert) {
      let stub = stubIndexingReport();
      try {
        await visitOperatorMode({
          submode: 'host',
          trail: [`${testRealmURL}Person/1.json`],
        });
        await click('[data-test-publish-realm-button]');
        await waitFor('[data-test-index-pending-warning]');
        await focus('[data-test-index-pending-recheck]');

        stub.indexing = false;
        await waitFor('[data-test-recheck-clean]', { timeout: 5000 });
        assert
          .dom('[data-test-recheck-clean]')
          .isFocused('focus does not fall to the page');
      } finally {
        stub.restore();
      }
    });

    test('the publish modal asks again only while it is open', async function (assert) {
      // Longer than the pause between checks, in real time: the pause is not
      // on the run loop, so settled() does not wait for it.
      let longerThanAPause = () =>
        new Promise((resolve) => setTimeout(resolve, 1500));
      let stub = stubIndexingReport();
      try {
        await visitOperatorMode({
          submode: 'host',
          trail: [`${testRealmURL}Person/1.json`],
        });
        await waitUntil(() => stub.checks >= 1);
        await longerThanAPause();
        assert.strictEqual(
          stub.checks,
          1,
          'the closed modal checks once and does not ask again',
        );

        await click('[data-test-publish-realm-button]');
        await waitFor('[data-test-index-pending-warning]');
        await waitUntil(() => stub.checks >= 3, { timeout: 5000 });
        assert.true(stub.checks >= 3, 'the open modal asks again');

        await click('[data-test-publish-realm-modal] [data-test-close-modal]');
        let checksWhenClosed = stub.checks;
        await longerThanAPause();
        assert.strictEqual(
          stub.checks,
          checksWhenClosed,
          'closing the modal stops the checks',
        );
      } finally {
        stub.restore();
      }
    });

    test('an empty selection reports itself as empty, not as unpublishable', async function (assert) {
      await visitOperatorMode({
        submode: 'host',
        stacks: [[{ id: `${testRealmURL}index`, format: 'isolated' }]],
      });

      assert
        .dom('[data-test-host-mode-empty]')
        .containsText('No card selected');
      assert
        .dom('[data-test-host-mode-empty]')
        .doesNotContainText(
          'publishable',
          'having nothing to render is not a publishability problem',
        );
    });

    test('entering from interact mode stays on the same card', async function (assert) {
      await visitOperatorMode({
        submode: 'interact',
        stacks: [[{ id: `${testRealmURL}Person/1.json`, format: 'isolated' }]],
      });

      await click('[data-test-submode-switcher] button');
      await click('[data-test-boxel-menu-item-text="Host"]');
      assert.dom('[data-test-host-mode-card]').exists();
      assert.dom('[data-test-host-mode-card]').hasText('Title: A B');
    });

    test('a device size shows the page in a frame of that device', async function (assert) {
      await visitOperatorMode({
        submode: 'host',
        trail: [`${testRealmURL}Person/1.json`],
      });
      assert.dom('[data-test-host-mode-card]').exists('Fill is the default');

      await click(
        '[data-test-preview-size] [data-test-pretui-segmented-option="phone"]',
      );
      assert.dom('[data-test-host-mode-card]').doesNotExist();
      let frame = find(
        '[data-test-device-preview="phone"] [data-test-device-preview-frame]',
      ) as HTMLIFrameElement;
      let src = new URL(frame.getAttribute('src')!);
      assert.strictEqual(
        src.origin,
        window.location.origin,
        'the frame loads the app on its own origin',
      );
      assert.strictEqual(
        src.pathname,
        new URL(`${testRealmURL}Person/1`).pathname,
        "at the card's path, without .json",
      );
      assert.strictEqual(
        src.searchParams.get('hostModeOrigin'),
        new URL(testRealmURL).origin,
        "rendered as host mode for the card's origin",
      );
      assert.strictEqual(frame.style.width, '390px');
      assert.strictEqual(frame.style.height, '844px');
      assert
        .dom('[data-test-device-preview-caption]')
        .includesText('Phone · 390 × 844');

      await click(
        '[data-test-preview-size] [data-test-pretui-segmented-option="desktop"]',
      );
      assert.strictEqual(
        (find('[data-test-device-preview-frame]') as HTMLIFrameElement).style
          .width,
        '1440px',
      );

      await click(
        '[data-test-preview-size] [data-test-pretui-segmented-option="fill"]',
      );
      assert.dom('[data-test-device-preview]').doesNotExist();
      assert.dom('[data-test-host-mode-card]').hasText('Title: A B');
    });

    test('previewing as a visitor draws the page in a frame that holds no session', async function (assert) {
      await visitOperatorMode({
        submode: 'host',
        trail: [`${testRealmURL}Person/1.json`],
      });

      await click(
        '[data-test-preview-viewer] [data-test-pretui-segmented-option="visitor"]',
      );
      assert.dom('[data-test-host-mode-card]').doesNotExist();
      assert
        .dom(
          '[data-test-device-preview="fill"] [data-test-device-preview-frame]',
        )
        .hasAttribute(
          'name',
          VISITOR_PREVIEW_FRAME_NAME,
          'even at full width, a visitor gets a frame of its own',
        );
      assert
        .dom('[data-test-device-preview-caption]')
        .hasText('Full width · as a visitor who isn’t signed in');

      await click(
        '[data-test-preview-size] [data-test-pretui-segmented-option="phone"]',
      );
      assert
        .dom(
          '[data-test-device-preview="phone"] [data-test-device-preview-frame]',
        )
        .hasAttribute('name', VISITOR_PREVIEW_FRAME_NAME);

      await click(
        '[data-test-preview-viewer] [data-test-pretui-segmented-option="author"]',
      );
      assert
        .dom('[data-test-device-preview-frame]')
        .doesNotHaveAttribute('name', "the author's frame is unnamed");

      await click(
        '[data-test-preview-size] [data-test-pretui-segmented-option="fill"]',
      );
      assert.dom('[data-test-device-preview]').doesNotExist();
      assert.dom('[data-test-host-mode-card]').hasText('Title: A B');
    });

    test('entering from code mode shows the index card', async function (assert) {
      await visitOperatorMode({
        submode: 'code',
        codePath: `${testRealmURL}Person/1.json`,
      });

      await click('[data-test-submode-switcher] button');
      await click('[data-test-boxel-menu-item-text="Host"]');
      assert.dom('[data-test-host-mode-card]').exists();
      // CardsGrid should be rendered (index card)
      assert.dom('.boxel-card-container').exists();
    });

    test('entering from code mode with card instance shows the same card', async function (assert) {
      await visitOperatorMode({
        submode: 'code',
        codePath: `${testRealmURL}Person/1.json`,
      });

      await click('[data-test-submode-switcher] button');
      await click('[data-test-boxel-menu-item-text="Host"]');
      assert.dom('[data-test-host-mode-card]').exists();
      assert.dom('[data-test-host-mode-card]').hasText('Title: A B');
    });

    test('clicking a card in card list stacks it', async function (assert) {
      await visitOperatorMode({
        submode: 'host',
        trail: [`${testRealmURL}index.json`], // CardsGrid with Person cards
      });

      await click('[data-test-boxel-filter-list-button="All Cards"]');
      // Wait for the cards grid to render
      await waitFor('[data-test-cards-grid-item]');

      // Verify the person card is not in the stack initially
      assert
        .dom(`[data-test-host-mode-stack-item="${testRealmURL}Person/1"]`)
        .doesNotExist();

      // Click on the first person card in the list
      await click(`[data-test-cards-grid-item="${testRealmURL}Person/1"]`);

      // Wait for the card to be added to the stack
      await waitFor(
        `[data-test-host-mode-stack-item="${testRealmURL}Person/1"]`,
      );

      // Verify the card is now in the stack
      assert
        .dom(`[data-test-host-mode-stack-item="${testRealmURL}Person/1"]`)
        .exists();

      // Verify the card content is rendered
      assert
        .dom(`[data-test-host-mode-stack-item="${testRealmURL}Person/1"]`)
        .hasText('Title: A B');
    });

    test('wide format cards use full width', async function (assert) {
      await visitOperatorMode({
        submode: 'host',
        trail: [`${testRealmURL}index.json`], // CardsGrid has prefersWideFormat = true
      });

      assert.dom('.host-mode-content').hasClass('is-wide');
      // The width is applied via CSS class, not inline style
      assert.dom('.host-mode-content.is-wide').exists();
    });

    test('regular format cards use standard width', async function (assert) {
      await visitOperatorMode({
        submode: 'host',
        trail: [`${testRealmURL}Person/1.json`],
      });

      assert.dom('.host-mode-content').doesNotHaveClass('is-wide');
      // The width is applied via CSS class, not inline style
      assert.dom('.host-mode-content:not(.is-wide)').exists();
    });

    test('a default width card keeps the realm background and its border', async function (assert) {
      await visitOperatorMode({
        submode: 'host',
        trail: [`${testRealmURL}Person/1.json`],
      });
      await waitFor(`[data-test-host-mode-card="${testRealmURL}Person/1"]`);

      assert.dom('[data-test-host-mode-content]').hasStyle({
        'background-image': `url("${fixtureImageURL(
          '/test-fixtures/realm-images/pawel-czerwinski-Ly-ZLa-A5jti-Y-unsplash.jpg',
        )}")`,
      });
      assert
        .dom('[data-test-host-mode-primary-card]')
        .hasStyle({ 'border-radius': '20px' });
      assert
        .dom('[data-test-host-mode-primary-card]')
        .doesNotHaveStyle({ 'box-shadow': 'none' });
    });

    test('viewCard stacks the linked card in host submode', async function (assert) {
      let targetStackId = `${testRealmURL}ViewCardDemo/2`;

      await visitOperatorMode({
        submode: 'host',
        trail: [`${testRealmURL}ViewCardDemo/1.json`],
      });

      assert
        .dom(`[data-test-host-mode-stack-item="${targetStackId}"]`)
        .doesNotExist();

      await waitFor('[data-test-view-card-demo-button]');
      await click('[data-test-view-card-demo-button]');
      await waitFor(`[data-test-host-mode-stack-item="${targetStackId}"]`);

      assert
        .dom(`[data-test-host-mode-stack-item="${targetStackId}"]`)
        .exists();
    });

    test('a card opened in host submode appears in Recents, and going back to one keeps its place', async function (assert) {
      let primaryCardId = `${testRealmURL}ViewCardDemo/1`;
      let stackCardId = `${testRealmURL}ViewCardDemo/2`;
      let recentCards = getService('recent-cards-service');

      await visitOperatorMode({
        submode: 'host',
        trail: [`${primaryCardId}.json`],
      });
      assert.strictEqual(recentCards.recentCardIds[0], primaryCardId);

      await click(
        `[data-test-host-mode-card="${primaryCardId}"] [data-test-view-card-demo-button]`,
      );
      await waitFor(`[data-test-host-mode-stack-item="${stackCardId}"]`);
      assert.strictEqual(recentCards.recentCardIds[0], stackCardId);

      await click(`[data-test-host-mode-breadcrumb="${primaryCardId}"]`);
      await waitUntil(
        () =>
          !document.querySelector(
            `[data-test-host-mode-stack-item="${stackCardId}"]`,
          ),
      );
      assert.strictEqual(recentCards.recentCardIds[0], stackCardId);
    });

    test('viewCard tabs maintain state after stacking and closing cards', async function (assert) {
      let primaryCardId = `${testRealmURL}ViewCardDemo/1`;
      let firstStackCardId = `${testRealmURL}ViewCardDemo/2`;
      let secondStackCardId = `${testRealmURL}ViewCardDemo/3`;

      await visitOperatorMode({
        submode: 'host',
        trail: [`${primaryCardId}.json`],
      });

      let primaryCardSelector = `[data-test-host-mode-card="${primaryCardId}"]`;
      await waitFor(
        `${primaryCardSelector} [data-test-view-card-demo-active-tab]`,
      );
      await waitFor(`${primaryCardSelector} [data-test-view-card-demo-button]`);
      assert
        .dom(`${primaryCardSelector} [data-test-view-card-demo-active-tab]`)
        .hasAttribute('data-test-view-card-demo-active-tab', 'overview');

      await click(
        `${primaryCardSelector} [data-test-view-card-demo-tab="details"]`,
      );

      assert
        .dom(`${primaryCardSelector} [data-test-view-card-demo-active-tab]`)
        .hasAttribute('data-test-view-card-demo-active-tab', 'details');

      await click(`${primaryCardSelector} [data-test-view-card-demo-button]`);

      let firstStackSelector = `[data-test-host-mode-stack-item="${firstStackCardId}"]`;
      await waitFor(
        `${firstStackSelector} [data-test-view-card-demo-active-tab]`,
      );
      await waitFor(`${firstStackSelector} [data-test-view-card-demo-button]`);
      await waitFor(firstStackSelector);

      assert
        .dom(`${firstStackSelector} [data-test-view-card-demo-active-tab]`)
        .hasAttribute('data-test-view-card-demo-active-tab', 'overview');

      await click(
        `${firstStackSelector} [data-test-view-card-demo-tab="history"]`,
      );

      assert
        .dom(`${firstStackSelector} [data-test-view-card-demo-active-tab]`)
        .hasAttribute('data-test-view-card-demo-active-tab', 'history');

      await click(`${firstStackSelector} [data-test-view-card-demo-button]`);

      let secondStackSelector = `[data-test-host-mode-stack-item="${secondStackCardId}"]`;
      await waitFor(`${secondStackSelector} [data-test-view-card-demo-button]`);
      await waitFor(secondStackSelector);

      await click(`[data-test-host-mode-breadcrumb="${firstStackCardId}"]`);

      await waitUntil(() => {
        return !document.querySelector(secondStackSelector);
      });

      assert
        .dom(`${firstStackSelector} [data-test-view-card-demo-active-tab]`)
        .hasAttribute('data-test-view-card-demo-active-tab', 'history');

      await click(`[data-test-host-mode-breadcrumb="${primaryCardId}"]`);

      await waitUntil(() => {
        return !document.querySelector(firstStackSelector);
      });

      assert
        .dom(`${primaryCardSelector} [data-test-view-card-demo-active-tab]`)
        .hasAttribute('data-test-view-card-demo-active-tab', 'details');
    });

    // Submode counterpart, through operator-mode-state-service. ViewCardDemo
    // cycles 1 → 2 → 3 → 1, so 1 above 2 is an "up" link (CS-12434).
    test('viewing a card already in the trail unwinds to it', async function (assert) {
      let belowCardId = `${testRealmURL}ViewCardDemo/2`;
      let topCardId = `${testRealmURL}ViewCardDemo/1`;

      // 3 as primary keeps both stack cards off the root, so this takes the
      // unwind branch rather than the close-everything one.
      await visitOperatorMode({
        submode: 'host',
        trail: [
          `${testRealmURL}ViewCardDemo/3.json`,
          `${belowCardId}.json`,
          `${topCardId}.json`,
        ],
      });

      let topSelector = `[data-test-host-mode-stack-item="${topCardId}"]`;
      let belowSelector = `[data-test-host-mode-stack-item="${belowCardId}"]`;
      await waitFor(`${topSelector} [data-test-view-card-demo-button]`);

      await click(`${topSelector} [data-test-view-card-demo-button]`);

      await waitUntil(() => !document.querySelector(topSelector));
      assert
        .dom(belowSelector)
        .exists('unwinds to the targeted card rather than stacking a copy');
    });

    test('clicking the scrim closes the top card of the trail', async function (assert) {
      let belowCardId = `${testRealmURL}ViewCardDemo/2`;
      let topCardId = `${testRealmURL}ViewCardDemo/3`;

      await visitOperatorMode({
        submode: 'host',
        trail: [
          `${testRealmURL}ViewCardDemo/1.json`,
          `${belowCardId}.json`,
          `${topCardId}.json`,
        ],
      });

      let topSelector = `[data-test-host-mode-stack-item="${topCardId}"]`;
      await waitFor(topSelector);

      await click('[data-test-host-mode-stack]');

      await waitUntil(() => !document.querySelector(topSelector));
      assert
        .dom(`[data-test-host-mode-stack-item="${belowCardId}"]`)
        .exists('only the top card closes');
    });

    test('breadcrumbs can close stacked cards', async function (assert) {
      let card1Id = `${testRealmURL}Person/1`;
      let card2Id = `${testRealmURL}index`;
      let card3Id = `${testRealmURL}Person/2`;

      await visitOperatorMode({
        submode: 'host',
        trail: [`${card1Id}.json`, `${card2Id}.json`, `${card3Id}.json`],
      });

      await waitFor(`[data-test-host-mode-card="${card1Id}"]`);

      assert.dom('[data-test-host-mode-breadcrumb]').exists({ count: 3 });
      assert.dom(`[data-test-host-mode-stack-item="${card2Id}"]`).exists();
      assert.dom(`[data-test-host-mode-stack-item="${card3Id}"]`).exists();

      await click(`[data-test-host-mode-breadcrumb="${card2Id}"]`);

      await waitUntil(() => {
        return !document.querySelector(
          `[data-test-host-mode-stack-item="${card3Id}"]`,
        );
      });

      assert.dom('[data-test-host-mode-breadcrumb]').exists({ count: 2 });
      assert.dom(`[data-test-host-mode-card="${card1Id}"]`).exists();
      assert.dom(`[data-test-host-mode-stack-item="${card2Id}"]`).exists();

      await click(`[data-test-host-mode-breadcrumb="${card1Id}"]`);

      await waitUntil(() => {
        return !document.querySelector('[data-test-host-mode-stack-item]');
      });

      assert.dom(`[data-test-host-mode-card="${card1Id}"]`).exists();
      assert.dom('[data-test-host-mode-breadcrumb]').doesNotExist();
      assert.dom('[data-test-host-mode-breadcrumbs]').doesNotExist();
    });

    test('breadcrumb item shows loading state before card is available', async function (assert) {
      let card1Id = `${testRealmURL}Person/1`;
      let card2Id = `${testRealmURL}index`;
      let card3Id = `${testRealmURL}Person/2`;
      let network = getService('network');

      let handler = async (request: Request) => {
        if (request.url.includes(card3Id)) {
          await waitFor(`[data-test-host-mode-breadcrumb="${card3Id}"]`);
          assert
            .dom(`[data-test-host-mode-breadcrumb="${card3Id}"] .label`)
            .hasText('Loading…');
          return null;
        }
        return null;
      };
      network.mount(handler, { prepend: true });

      try {
        await visitOperatorMode({
          submode: 'host',
          trail: [`${card1Id}.json`, `${card2Id}.json`, `${card3Id}.json`],
        });

        await waitUntil(() => {
          let label = document
            .querySelector(
              `[data-test-host-mode-breadcrumb="${card3Id}"] .label`,
            )
            ?.textContent?.trim();
          return label === 'B C';
        });

        assert
          .dom(`[data-test-host-mode-breadcrumb="${card3Id}"] .label`)
          .hasText('B C');
      } finally {
        network.resetState();
      }
    });

    test('shows error state when card is not found', async function (assert) {
      await visitOperatorMode({
        submode: 'host',
        trail: [`${testRealmURL}nonexistent.json`],
      });

      await waitFor('[data-test-host-mode-404]');
      assert.dom('[data-test-host-mode-404]').exists();
    });

    test('ai assistant is not displayed in host submode', async function (assert) {
      await visitOperatorMode({
        submode: 'code',
        codePath: `${testRealmURL}Person/1.json`,
        stacks: [[{ id: `${testRealmURL}Person/1.json`, format: 'isolated' }]],
        aiAssistantOpen: true,
      });

      assert.dom('[data-test-open-ai-assistant]').exists();
      assert.dom('[data-test-ai-assistant-panel]').exists();

      await click('[data-test-submode-switcher-button]');
      await click('[data-test-boxel-menu-item-text="Interact"]');
      assert.dom('[data-test-open-ai-assistant]').exists();
      assert.dom('[data-test-ai-assistant-panel]').exists();

      await click('[data-test-submode-switcher-button]');
      await click('[data-test-boxel-menu-item-text="Host"]');
      assert.dom('[data-test-open-ai-assistant]').doesNotExist();
      assert.dom('[data-test-ai-assistant-panel]').doesNotExist();

      await click('[data-test-submode-switcher-button]');
      await click('[data-test-boxel-menu-item-text="Code"]');
      assert.dom('[data-test-open-ai-assistant]').exists();
      assert.dom('[data-test-ai-assistant-panel]').exists();
    });

    test('a panel left open shows its session on leaving host submode', async function (assert) {
      await visitOperatorMode({
        submode: 'host',
        stacks: [[{ id: `${testRealmURL}Person/1.json`, format: 'isolated' }]],
        trail: [`${testRealmURL}Person/1.json`],
        aiAssistantOpen: true,
      });
      assert.dom('[data-test-ai-assistant-panel]').doesNotExist();

      await click('[data-test-submode-switcher-button]');
      await click('[data-test-boxel-menu-item-text="Interact"]');

      assert.dom('[data-test-ai-assistant-panel]').exists();
      await waitFor('[data-test-room]');
      assert.dom('[data-test-room]').exists();
    });

    test('the AI assistant toast shows a reply that arrived in host submode only after leaving it', async function (assert) {
      let roomId = mockMatrixUtils.createAndJoinRoom({
        sender: '@testuser:localhost',
        name: 'Background Room',
      });
      await visitOperatorMode({
        submode: 'host',
        stacks: [[{ id: `${testRealmURL}Person/1.json`, format: 'isolated' }]],
        trail: [`${testRealmURL}Person/1.json`],
      });

      mockMatrixUtils.simulateRemoteMessage(roomId, '@aibot:localhost', {
        body: 'A reply that arrived in host submode.',
        msgtype: 'm.text',
        format: 'org.matrix.custom.html',
        isStreamingFinished: true,
      });
      // The toast holds the reply while it is hidden.
      await waitUntil(() =>
        find('[data-test-ai-assistant-toast-content]')?.textContent?.includes(
          'A reply that arrived in host submode.',
        ),
      );
      assert.dom('[data-test-ai-assistant-toast]').doesNotExist();
      assert
        .dom('[data-test-ai-assistant-toast-root]')
        .hasAttribute(
          'inert',
          '',
          'a screen reader cannot reach the hidden reply',
        );
      // Outlast the hidden toast's auto-hide, so only a toast mounted on
      // leaving host submode can show the reply.
      await delay(AUTO_HIDE_MS + 100);

      await click('[data-test-submode-switcher-button]');
      await click('[data-test-boxel-menu-item-text="Interact"]');

      assert.dom('[data-test-ai-assistant-toast]').exists();
      assert
        .dom('[data-test-ai-assistant-toast-content]')
        .containsText('A reply that arrived in host submode.');
    });

    module('with the dashboard open over host submode', function () {
      async function openDashboardOverHostSubmode() {
        await visitOperatorMode({
          submode: 'interact',
          stacks: [
            [{ id: `${testRealmURL}Person/1.json`, format: 'isolated' }],
          ],
        });
        await click('[data-test-submode-switcher-button]');
        await click('[data-test-boxel-menu-item-text="Host"]');
        await click('[data-test-workspace-chooser-toggle]');
      }

      test('the dashboard shows search and the AI assistant, and closing it hides the panel without closing it', async function (assert) {
        await openDashboardOverHostSubmode();

        assert.dom('[data-test-dashboard]').exists();
        assert.dom('[data-test-open-search-field]').exists();
        assert.dom('[data-test-open-ai-assistant]').exists();

        await click('[data-test-open-ai-assistant]');
        assert.dom('[data-test-ai-assistant-panel]').exists();

        await click('[data-test-workspace-chooser-toggle]');
        assert.dom('[data-test-host-submode]').exists();
        assert.dom('[data-test-open-search-field]').doesNotExist();
        assert.dom('[data-test-open-ai-assistant]').doesNotExist();
        assert.dom('[data-test-ai-assistant-panel]').doesNotExist();

        await click('[data-test-workspace-chooser-toggle]');
        assert.dom('[data-test-ai-assistant-panel]').exists();
      });

      test("a reply's toast shows over the dashboard", async function (assert) {
        let roomId = mockMatrixUtils.createAndJoinRoom({
          sender: '@testuser:localhost',
          name: 'Background Room',
        });
        await openDashboardOverHostSubmode();
        mockMatrixUtils.simulateRemoteMessage(roomId, '@aibot:localhost', {
          body: 'A reply that arrived while the dashboard was open.',
          msgtype: 'm.text',
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
        });

        await assertAiToastButtonOnTop(assert);
      });

      test("a new session from the dashboard's Agents flyout opens the panel on it", async function (assert) {
        await openDashboardOverHostSubmode();

        await click('[data-test-section-rail-entry="agents"]');
        await click(
          '[data-test-section-rail-flyout="agents"] [data-test-section-rail-ai-new-session]',
        );

        assert.dom('[data-test-ai-assistant-panel]').exists();
        await waitFor('[data-test-room]');
        assert.dom('[data-test-room]').exists();
      });

      test('a panel left open shows its session when the dashboard opens', async function (assert) {
        await visitOperatorMode({
          submode: 'host',
          stacks: [
            [{ id: `${testRealmURL}Person/1.json`, format: 'isolated' }],
          ],
          trail: [`${testRealmURL}Person/1.json`],
          aiAssistantOpen: true,
        });
        assert.dom('[data-test-ai-assistant-panel]').doesNotExist();

        await click('[data-test-workspace-chooser-toggle]');

        assert.dom('[data-test-ai-assistant-panel]').exists();
        await waitFor('[data-test-room]');
        assert.dom('[data-test-room]').exists();
      });

      test('a search result opens in interact submode', async function (assert) {
        await openDashboardOverHostSubmode();

        await click('[data-test-open-search-field]');
        await fillIn('[data-test-search-field]', 'B C');
        await click(`[data-test-search-result="${testRealmURL}Person/2"]`);

        assert.dom('[data-test-dashboard]').doesNotExist();
        assert.dom('[data-test-interact-submode]').exists();
        assert.dom(`[data-test-stack-card="${testRealmURL}Person/2"]`).exists();
      });
    });

    module('publish and unpublish realm', function (hooks) {
      // This module calls no caching helper of its own, so the registration below
      // looks superfluous. It isn't. The parent's beforeEach runs for these tests
      // too and caches the realm it builds under a key from
      // `getCurrentModuleCacheKey()`, which reads the *running test's* module
      // name — for a test in here that is the composed
      // "… > with a realm that is publishable > publish and unpublish realm". So
      // the parent exports a snapshot under this module's name and leaves it
      // attached.
      //
      // Teardown deletes by `snapshot_${simpleHash(moduleName)}_`, and the hash
      // of the parent's name is not the hash of this one, so the parent's
      // registration cannot reach these. Without this line one snapshot database
      // stays attached for the rest of the shard, against SQLite's per-connection
      // cap on attached databases.
      //
      // A consequence, not a defect: the parent's own tests and these cache the
      // same realm under two keys, so it is indexed once per scope rather than
      // shared. That is inherent to keying by module name — don't "deduplicate"
      // it by dropping a registration.
      setupRealmCacheTeardown(hooks);

      let publishDeferred: Deferred<void>;
      let unpublishDeferred: Deferred<void>;

      hooks.beforeEach(function () {
        publishDeferred = new Deferred<void>();
        unpublishDeferred = new Deferred<void>();

        let publishRealm = async (
          sourceRealmURL: string,
          publishedRealmURL: string,
        ) => {
          await publishDeferred.promise;
          return {
            sourceRealmURL,
            publishedRealmURL,
            publishedRealmId: '1',
            lastPublishedAt: String(TEST_CLOCK_INSTANT),
            status: 'published',
          };
        };

        let unpublishRealm = async (publishedRealmURL: string) => {
          await unpublishDeferred.promise;
          return {
            sourceRealmURL: null,
            publishedRealmURL,
            lastPublishedAt: null,
          };
        };

        getService('realm-server').publishRealm = publishRealm;
        getService('realm-server').unpublishRealm = unpublishRealm;
        // realm.publish polls readiness after the 202; these tests drive
        // publish timing via publishDeferred, so report ready instantly.
        getService('realm-server').waitForRealmReady = async () => {};
        // The publish modal asks the server for the unlisted-link slug on open;
        // default it so the unlisted card renders a URL (not a stuck "Generating
        // link…") in tests that don't exercise it. Tests that do use
        // `stubUnlistedPath` to control the slug.
        getService('realm-server').allocateUnlistedPath = async (
          sourceRealmURL: string,
        ) => ({ sourceRealmURL, slug: 'defaultunlistedab' });
      });

      test('the Publishing popover closes with its publish, even when the publish fails', async function (assert) {
        getService('realm-server').publishRealm = async () => {
          await publishDeferred.promise;
          throw new Error('The domain refused the publish');
        };
        await visitOperatorMode({
          submode: 'host',
          trail: [`${testRealmURL}Person/1.json`],
        });
        await click('[data-test-publish-realm-button]');
        await click('[data-test-default-domain-checkbox]');
        await click('[data-test-publish-button]');
        await click('[data-test-publish-realm-modal] [data-test-close-modal]');
        await waitUntil(() =>
          find('[data-test-publish-realm-button]')?.textContent?.includes(
            'Publishing…',
          ),
        );
        await click('[data-test-publish-realm-button]');
        assert.dom('[data-test-publishing-realm-popover]').exists();

        publishDeferred.fulfill();
        await waitUntil(
          () =>
            !find('[data-test-publish-realm-button]')?.textContent?.includes(
              'Publishing…',
            ),
        );

        assert
          .dom('[data-test-publishing-realm-popover]')
          .doesNotExist('it closes with the failed publish');
      });

      test('leaving host mode with the publish dialog open closes it, so it does not come back', async function (assert) {
        await visitOperatorMode({
          submode: 'host',
          trail: [`${testRealmURL}Person/1.json`],
        });
        await click('[data-test-publish-realm-button]');
        assert.dom('[data-test-publish-realm-modal]').exists();

        let operatorModeState = getService('operator-mode-state-service');
        operatorModeState.updateSubmode('interact');
        await settled();
        operatorModeState.updateSubmode('host');
        await settled();

        assert.dom('[data-test-host-submode]').exists();
        assert.dom('[data-test-publish-realm-modal]').doesNotExist();
      });

      test('closing the publish dialog returns focus to the publish button, after it turns to Publishing', async function (assert) {
        await visitOperatorMode({
          submode: 'host',
          trail: [`${testRealmURL}Person/1.json`],
        });

        await click('[data-test-publish-realm-button]');
        await click('[data-test-default-domain-checkbox]');
        await click('[data-test-publish-button]');
        await waitUntil(() =>
          find('[data-test-publish-realm-button]')?.textContent?.includes(
            'Publishing…',
          ),
        );

        await click('[data-test-publish-realm-modal] [data-test-close-modal]');

        // The focus trap hands focus back after a timeout that settled()
        // doesn't track.
        await waitUntil(
          () =>
            document.activeElement === find('[data-test-publish-realm-button]'),
          { timeoutMessage: 'focus never returned to the publish button' },
        );
        assert.dom('[data-test-publish-realm-button]').isFocused();

        // Let the publish finish, so nothing is left running past the test.
        publishDeferred.fulfill();
        await waitUntil(
          () =>
            !find('[data-test-publish-realm-button]')?.textContent?.includes(
              'Publishing…',
            ),
        );
      });

      test('can publish realm', async function (assert) {
        await visitOperatorMode({
          submode: 'host',
          trail: [`${testRealmURL}Person/1.json`],
        });

        assert.dom('[data-test-publish-realm-button]').hasText('Publish Site');
        await click('[data-test-publish-realm-button]');
        assert.dom('[data-test-publish-realm-modal]').exists();

        assert.dom('[data-test-last-published-at]').doesNotExist();
        assert.dom('[data-test-unpublish-button]').doesNotExist();
        assert.dom('[data-test-open-site-button]').doesNotExist();
        assert.dom('[data-test-default-domain-checkbox]').isNotChecked();
        assert.dom('[data-test-publish-button]').isDisabled();

        await click('[data-test-default-domain-checkbox]');
        assert.dom('[data-test-default-domain-checkbox]').isChecked();
        assert.dom('[data-test-publish-button]').isNotDisabled();

        await click('[data-test-publish-button]');
        assert.dom('[data-test-publish-button]').hasText('Publishing…');
        assert.dom('[data-test-publish-button]').hasAttribute('disabled');

        await waitFor('[data-test-publish-realm-button].publishing');
        assert.dom('[data-test-publish-realm-button]').hasText('Publishing…');
        assert.dom('[data-test-publish-realm-button]').hasClass('publishing');

        await click('[data-test-publish-realm-button]');
        await waitFor('.publishing-realm-popover');
        assert.dom('.publishing-realm-popover').exists();
        assert
          .dom('.publishing-realm-popover')
          .containsText(
            `Publishing to: https://testuser.${publishedSpaceHost}/test/`,
          );
        assert.dom('.publishing-realm-popover').exists();
        assert.dom('.loading-icon').exists();

        publishDeferred.fulfill();

        await waitUntil(() => {
          return !document.querySelector(
            '[data-test-publish-realm-button].publishing',
          );
        });

        assert
          .dom('[data-test-publish-realm-button]')
          .hasText('Republish Site');
        assert
          .dom('[data-test-publish-realm-button]')
          .doesNotHaveClass('publishing');
        assert.dom('.publishing-realm-popover').doesNotExist();

        await click('[data-test-publish-realm-button]');

        assert.dom('[data-test-last-published-at]').exists();
        assert.dom('[data-test-last-published-at]').containsText('Published');
        assert.dom('[data-test-unpublish-button]').exists();
        assert.dom('[data-test-unpublish-button]').containsText('Unpublish');
        assert.dom('[data-test-open-site-button]').exists();
        assert.dom('[data-test-open-site-button]').containsText('Open Site');

        assert
          .dom(
            '[data-test-publish-realm-modal] [data-test-open-boxel-space-button]',
          )
          .hasAttribute('href', `https://testuser.${publishedSpaceHost}/test/`)
          .hasAttribute('target', '_blank');
      });

      // The space domain is served under a one-level wildcard certificate, so
      // a dotted username's Boxel Space has to stay one label deep.
      test('publishes a dotted username to a single-label Boxel Space host', async function (assert) {
        let matrixService = getService('matrix-service');
        Object.defineProperty(matrixService, 'userName', {
          configurable: true,
          get: () => 'first.last',
        });
        let publishedURLs: string[] = [];
        let realmServer = getService('realm-server');
        let publishRealm = realmServer.publishRealm;
        realmServer.publishRealm = async (
          sourceRealmURL: string,
          publishedRealmURL: string,
        ) => {
          publishedURLs.push(publishedRealmURL);
          return publishRealm(sourceRealmURL, publishedRealmURL);
        };
        publishDeferred.fulfill();

        try {
          await visitOperatorMode({
            submode: 'host',
            trail: [`${testRealmURL}Person/1.json`],
          });

          await click('[data-test-publish-realm-button]');
          assert
            .dom('[data-test-publish-realm-modal]')
            .containsText(`https://first-last.${publishedSpaceHost}/test/`);
          assert
            .dom('[data-test-publish-realm-modal]')
            .doesNotContainText(`first.last.${publishedSpaceHost}`);

          await click('[data-test-default-domain-checkbox]');
          await click('[data-test-publish-button]');
          await waitUntil(() => publishedURLs.length > 0);

          assert.deepEqual(publishedURLs, [
            `https://first-last.${publishedSpaceHost}/test/`,
          ]);
        } finally {
          delete (matrixService as unknown as Record<string, unknown>).userName;
        }
      });

      test('an existing publication at a dotted two-label host preselects the single-label target', async function (assert) {
        let matrixService = getService('matrix-service');
        Object.defineProperty(matrixService, 'userName', {
          configurable: true,
          get: () => 'first.last',
        });
        let publishedURLs: string[] = [];
        let realmServer = getService('realm-server');
        let publishRealm = realmServer.publishRealm;
        realmServer.publishRealm = async (
          sourceRealmURL: string,
          publishedRealmURL: string,
        ) => {
          publishedURLs.push(publishedRealmURL);
          return publishRealm(sourceRealmURL, publishedRealmURL);
        };
        publishDeferred.fulfill();
        let restoreRealmInfo = withUpdatedTestRealmInfo({
          lastPublishedAt: {
            [`https://first.last.${publishedSpaceHost}/test/`]:
              String(TEST_CLOCK_INSTANT),
          },
        });

        try {
          await visitOperatorMode({
            submode: 'host',
            trail: [`${testRealmURL}Person/1.json`],
          });

          await click('[data-test-publish-realm-button]');
          await waitFor('[data-test-publish-realm-modal]');
          assert.dom('[data-test-default-domain-checkbox]').isChecked();

          await click('[data-test-publish-button]');
          await waitUntil(() => publishedURLs.length > 0);

          assert.deepEqual(publishedURLs, [
            `https://first-last.${publishedSpaceHost}/test/`,
          ]);
        } finally {
          restoreRealmInfo();
          delete (matrixService as unknown as Record<string, unknown>).userName;
        }
      });

      // Indexing and prerendering a realm take minutes, and a bare spinner
      // can't tell slow progress from a hang. The popover is where a publish in
      // flight is inspected, so it has to name the pass and count through it.
      test('the publishing popover reports indexing and rendering progress', async function (assert) {
        let readyDeferred = new Deferred<void>();
        let reportProgress: ((progress: PublishProgress) => void) | undefined;
        getService('realm-server').waitForRealmReady = async (_url, opts) => {
          reportProgress = opts?.onProgress;
          await readyDeferred.promise;
        };
        // The publish itself is accepted immediately here; the wait under test
        // is the indexing that follows the 202.
        publishDeferred.fulfill();

        await visitOperatorMode({
          submode: 'host',
          trail: [`${testRealmURL}Person/1.json`],
        });

        await click('[data-test-publish-realm-button]');
        await click('[data-test-default-domain-checkbox]');
        await click('[data-test-publish-button]');

        await waitFor('[data-test-publish-realm-button].publishing');

        // The modal stays open over the publish, so it reports the wait too.
        assert
          .dom('[data-test-publish-progress-status]')
          .hasText('Starting…', 'the modal names a pass right away');
        assert
          .dom(
            '[data-test-publish-progress-status] [data-test-boxel-progress-bar]',
          )
          .doesNotExist('no bar until the pass reports a total');

        await click('[data-test-publish-realm-button]');
        await waitFor('.publishing-realm-popover');

        assert
          .dom('[data-test-publish-progress-phase]')
          .hasText('Starting', 'names a pass before any reading arrives');
        assert
          .dom('[data-test-publish-progress-counts]')
          .doesNotExist('no counts until the pass reports a total');

        reportProgress!({
          phase: 'index',
          filesCompleted: 42,
          totalFiles: 270,
        });
        await settled();

        assert.dom('[data-test-publish-progress-phase]').hasText('Indexing');
        assert
          .dom('[data-test-publish-progress-counts]')
          .hasText('42 of 270 files');
        assert
          .dom('[data-test-publish-progress-status]')
          .hasText('Indexing 42 of 270 files…');
        // Both surfaces draw a determinate bar once the pass reports a total.
        for (let scope of [
          '[data-test-publish-progress-status]',
          '.publishing-realm-popover',
        ]) {
          assert
            .dom(`${scope} [data-test-boxel-progress-bar]`)
            .hasAttribute('aria-valuenow', '42');
          assert
            .dom(`${scope} [data-test-boxel-progress-bar]`)
            .hasAttribute('aria-valuemax', '270');
        }

        reportProgress!({
          phase: 'render',
          filesCompleted: 3,
          totalFiles: 270,
        });
        await settled();

        assert
          .dom('[data-test-publish-progress-phase]')
          .hasText('Rendering', 'follows the publish into its second pass');
        assert
          .dom('[data-test-publish-progress-counts]')
          .hasText('3 of 270 files');

        readyDeferred.fulfill();
        await waitUntil(
          () =>
            !document.querySelector(
              '[data-test-publish-realm-button].publishing',
            ),
        );
        assert
          .dom('.publishing-realm-popover')
          .doesNotExist('the progress display goes away with the publish');
      });

      test('preselects previously published domains on refresh', async function (assert) {
        let now = TEST_CLOCK_INSTANT;
        let realmServer = getService('realm-server') as any;
        let originalFetchClaimed = realmServer.fetchBoxelClaimedDomain;

        realmServer.fetchBoxelClaimedDomain = async () => ({
          id: 'claimed-domain-1',
          hostname: `custom-site-name.${publishedSpaceHost}`,
          subdomain: 'custom-site-name',
          sourceRealmURL: testRealmURL,
        });

        let restoreRealmInfo = withUpdatedTestRealmInfo({
          lastPublishedAt: {
            [`https://testuser.${publishedSpaceHost}/test/`]: String(now),
            [`https://custom-site-name.${publishedSpaceHost}/`]: String(now),
          },
        });

        try {
          await visitOperatorMode({
            submode: 'host',
            trail: [`${testRealmURL}Person/1.json`],
          });

          await click('[data-test-publish-realm-button]');
          await waitFor('[data-test-publish-realm-modal]');

          assert.dom('[data-test-default-domain-checkbox]').isChecked();
          assert.dom('[data-test-custom-subdomain-checkbox]').isChecked();
          assert.dom('[data-test-publish-button]').isNotDisabled();
        } finally {
          realmServer.fetchBoxelClaimedDomain = originalFetchClaimed;
          restoreRealmInfo();
        }
      });

      test('default domain checkbox can be checked and unchecked', async function (assert) {
        await visitOperatorMode({
          submode: 'host',
          trail: [`${testRealmURL}Person/1.json`],
        });

        await click('[data-test-publish-realm-button]');

        assert.dom('[data-test-default-domain-checkbox]').isNotChecked();
        assert.dom('[data-test-publish-button]').isDisabled();

        await click('[data-test-default-domain-checkbox]');
        assert.dom('[data-test-default-domain-checkbox]').isChecked();
        assert.dom('[data-test-publish-button]').isNotDisabled();

        await click('[data-test-default-domain-checkbox]');
        assert.dom('[data-test-default-domain-checkbox]').isNotChecked();
        assert.dom('[data-test-publish-button]').isDisabled();
      });

      test('can publish an unlisted link', async function (assert) {
        // The server owns the random slug; the modal just renders what the
        // `_unlisted-realm-path` endpoint returns.
        let restoreUnlisted = stubUnlistedPath('k7f3qz9pbcdmnpqr');
        let unlistedUrl = `https://testuser.${publishedSpaceHost}/k7f3qz9pbcdmnpqr/`;
        try {
          await visitOperatorMode({
            submode: 'host',
            trail: [`${testRealmURL}Person/1.json`],
          });

          await click('[data-test-publish-realm-button]');
          await waitFor('[data-test-publish-realm-modal]');
          await waitFor('[data-test-unlisted-link-url]');

          // The unlisted link is the user's own space subdomain with the
          // server-issued slug as the path, not the realm name.
          assert.dom('[data-test-unlisted-link-url]').hasText(unlistedUrl);

          assert.dom('[data-test-unlisted-link-checkbox]').isNotChecked();
          await click('[data-test-unlisted-link-checkbox]');
          assert.dom('[data-test-unlisted-link-checkbox]').isChecked();
          assert.dom('[data-test-publish-button]').isNotDisabled();

          await click('[data-test-publish-button]');
          publishDeferred.fulfill();
          await waitUntil(() => {
            return !document.querySelector(
              '[data-test-publish-realm-button].publishing',
            );
          });

          await click('[data-test-publish-realm-button]');
          assert
            .dom(
              '[data-test-publish-realm-modal] [data-test-open-unlisted-link-button]',
            )
            .hasAttribute('href', unlistedUrl)
            .hasAttribute('target', '_blank');
        } finally {
          restoreUnlisted();
        }
      });

      test('unlisted link checkbox can be checked and unchecked', async function (assert) {
        let restoreUnlisted = stubUnlistedPath('k7f3qz9pbcdmnpqr');
        try {
          await visitOperatorMode({
            submode: 'host',
            trail: [`${testRealmURL}Person/1.json`],
          });

          await click('[data-test-publish-realm-button]');
          await waitFor('[data-test-unlisted-link-url]');

          assert.dom('[data-test-unlisted-link-checkbox]').isNotChecked();
          assert.dom('[data-test-publish-button]').isDisabled();

          await click('[data-test-unlisted-link-checkbox]');
          assert.dom('[data-test-unlisted-link-checkbox]').isChecked();
          assert.dom('[data-test-publish-button]').isNotDisabled();

          await click('[data-test-unlisted-link-checkbox]');
          assert.dom('[data-test-unlisted-link-checkbox]').isNotChecked();
          assert.dom('[data-test-publish-button]').isDisabled();
        } finally {
          restoreUnlisted();
        }
      });

      test('can regenerate the unlisted link before publishing', async function (assert) {
        let restoreUnlisted = stubUnlistedPath([
          'firstslug00000000',
          'secondslug0000000',
        ]);
        try {
          await visitOperatorMode({
            submode: 'host',
            trail: [`${testRealmURL}Person/1.json`],
          });

          await click('[data-test-publish-realm-button]');
          await waitFor('[data-test-unlisted-link-url]');

          assert
            .dom('[data-test-unlisted-link-url]')
            .hasText(
              `https://testuser.${publishedSpaceHost}/firstslug00000000/`,
            );

          await click('[data-test-regenerate-unlisted-link-button]');

          assert
            .dom('[data-test-unlisted-link-url]')
            .hasText(
              `https://testuser.${publishedSpaceHost}/secondslug0000000/`,
            );
        } finally {
          restoreUnlisted();
        }
      });

      test('shows an error with retry when loading the unlisted link fails', async function (assert) {
        let realmServer = getService('realm-server') as any;
        let original = realmServer.allocateUnlistedPath;
        let shouldFail = true;
        realmServer.allocateUnlistedPath = async (sourceRealmURL: string) => {
          if (shouldFail) {
            throw new Error('allocate failed');
          }
          return { sourceRealmURL, slug: 'k7f3qz9pbcdmnpqr' };
        };

        try {
          await visitOperatorMode({
            submode: 'host',
            trail: [`${testRealmURL}Person/1.json`],
          });

          await click('[data-test-publish-realm-button]');
          await waitFor('[data-test-unlisted-link-error]');

          // Errored, not stuck pretending to still be loading.
          assert.dom('[data-test-unlisted-link-loading]').doesNotExist();
          assert.dom('[data-test-unlisted-link-checkbox]').isDisabled();
          assert.dom('[data-test-retry-unlisted-link-button]').exists();

          // Retry recovers once the server responds.
          shouldFail = false;
          await click('[data-test-retry-unlisted-link-button]');
          await waitFor('[data-test-unlisted-link-url]');

          assert.dom('[data-test-unlisted-link-error]').doesNotExist();
          assert
            .dom('[data-test-unlisted-link-url]')
            .hasText(
              `https://testuser.${publishedSpaceHost}/k7f3qz9pbcdmnpqr/`,
            );
          assert.dom('[data-test-unlisted-link-checkbox]').isNotChecked();
          assert.dom('[data-test-unlisted-link-checkbox]').isNotDisabled();
        } finally {
          realmServer.allocateUnlistedPath = original;
        }
      });

      test('preselects a previously published unlisted link on refresh', async function (assert) {
        let now = TEST_CLOCK_INSTANT;
        let slug = 'k7f3qz9pbcdmnpqr';
        let unlistedUrl = `https://testuser.${publishedSpaceHost}/${slug}/`;

        // The server returns the realm's existing slug, so the modal shows the
        // same URL that was previously published.
        let restoreUnlisted = stubUnlistedPath(slug);
        let restoreRealmInfo = withUpdatedTestRealmInfo({
          lastPublishedAt: {
            [unlistedUrl]: String(now),
          },
        });

        try {
          await visitOperatorMode({
            submode: 'host',
            trail: [`${testRealmURL}Person/1.json`],
          });

          await click('[data-test-publish-realm-button]');
          await waitFor('[data-test-publish-realm-modal]');
          await waitFor('[data-test-unlisted-link-url]');

          assert.dom('[data-test-unlisted-link-url]').hasText(unlistedUrl);
          assert.dom('[data-test-unlisted-link-checkbox]').isChecked();
          assert.dom('[data-test-publish-button]').isNotDisabled();
        } finally {
          restoreRealmInfo();
          restoreUnlisted();
        }
      });

      test('can unpublish realm', async function (assert) {
        let restoreRealmInfo = withUpdatedTestRealmInfo({
          lastPublishedAt: {
            [`https://testuser.${publishedSpaceHost}/test/`]: (
              TEST_CLOCK_INSTANT -
              3 * 24 * 60 * 60 * 1000
            ).toString(),
          },
        });

        try {
          await visitOperatorMode({
            submode: 'host',
            trail: [`${testRealmURL}Person/1.json`],
          });

          await click('[data-test-publish-realm-button]');
          assert
            .dom('[data-test-last-published-at]')
            .containsText('3 days ago');
          assert.dom('[data-test-unpublish-button]').exists();
          assert.dom('[data-test-open-site-button]').exists();
          await click('[data-test-unpublish-button]');
          assert.dom('[data-test-unpublish-button]').hasText('Unpublishing…');
          unpublishDeferred.fulfill();
          await waitUntil(() => {
            return !document.querySelector('[data-test-unpublish-button]');
          });

          assert.dom('[data-test-last-published-at]').doesNotExist();
          assert.dom('[data-test-unpublish-button]').doesNotExist();
          assert.dom('[data-test-open-site-button]').doesNotExist();
        } finally {
          restoreRealmInfo();
        }
      });

      test('open site button only appears when realm is published', async function (assert) {
        await visitOperatorMode({
          submode: 'host',
          trail: [`${testRealmURL}Person/1.json`],
        });

        assert.dom('[data-test-open-site-button]').doesNotExist();
      });

      test('can claim domain for boxel site', async function (assert) {
        let mockDomainValidationResponse = async (request: Request) => {
          if (!request.url.includes('_check-boxel-domain-availability')) {
            return null;
          }

          return new Response(
            JSON.stringify({
              available: true,
              domain: 'my-boxel-site.localhost',
            }),
            {
              headers: {
                'Content-Type': 'application/json',
              },
            },
          );
        };

        let mockClaimedDomainResponse = async (request: Request) => {
          if (
            request.method !== 'POST' ||
            !request.url.includes('_boxel-claimed-domains')
          ) {
            return null;
          }

          return new Response(
            JSON.stringify({
              data: {
                type: 'claimed-domain',
                id: '1',
                attributes: {
                  hostname: 'my-boxel-site.localhost',
                  subdomain: 'my-boxel-site',
                  sourceRealmURL: testRealmURL,
                },
              },
            }),
            {
              headers: {
                'Content-Type': 'application/vnd.api+json',
              },
            },
          );
        };

        getService('network').mount(mockDomainValidationResponse, {
          prepend: true,
        });
        getService('network').mount(mockClaimedDomainResponse, {
          prepend: true,
        });

        await visitOperatorMode({
          submode: 'host',
          trail: [`${testRealmURL}Person/1.json`],
        });

        await click('[data-test-publish-realm-button]');

        assert.dom('[data-test-custom-subdomain-input]').doesNotExist();
        await click('[data-test-custom-subdomain-setup-button]');
        assert.dom('[data-test-boxel-button]').isDisabled();

        await fillIn(
          '[data-test-custom-subdomain-input] input',
          'my-boxel-site',
        );
        assert.dom('[data-test-claim-custom-subdomain-button]').isNotDisabled();
        await click('[data-test-claim-custom-subdomain-button]');

        assert.dom('[data-test-custom-subdomain-cancel]').doesNotExist();
        assert.dom('[data-test-custom-subdomain-setup-button]').doesNotExist();
        assert
          .dom('[data-test-custom-subdomain-details]')
          .includesText(
            `https://my-boxel-site.${publishedSpaceHost}/ Not published yet`,
          );
        assert.dom('[data-test-unclaim-custom-subdomain-button]').exists();
        assert.dom('[data-test-custom-subdomain-checkbox]').isChecked();
      });

      test('shows error when claiming domain fails with 422', async function (assert) {
        let mockDomainValidationResponse = async (request: Request) => {
          if (!request.url.includes('_check-boxel-domain-availability')) {
            return null;
          }

          return new Response(
            JSON.stringify({
              available: true,
              domain: 'my-boxel-site.localhost',
            }),
            {
              headers: {
                'Content-Type': 'application/json',
              },
            },
          );
        };

        let mockClaimedDomainError = async (request: Request) => {
          if (
            request.method !== 'POST' ||
            !request.url.includes('_boxel-claimed-domains')
          ) {
            return null;
          }

          return new Response('There was an error claiming this domain', {
            status: 422,
            headers: {
              'Content-Type': 'application/vnd.api+json',
            },
          });
        };

        getService('network').mount(mockDomainValidationResponse, {
          prepend: true,
        });
        getService('network').mount(mockClaimedDomainError, {
          prepend: true,
        });

        await visitOperatorMode({
          submode: 'host',
          trail: [`${testRealmURL}Person/1.json`],
        });

        await click('[data-test-publish-realm-button]');
        await click('[data-test-custom-subdomain-setup-button]');
        await fillIn(
          '[data-test-custom-subdomain-input] input',
          'my-boxel-site',
        );
        await click('[data-test-claim-custom-subdomain-button]');

        // Should still show the setup UI since claiming failed
        assert.dom('[data-test-custom-subdomain-cancel]').exists();
        assert.dom('[data-test-custom-subdomain-input]').exists();

        // Should display the error message (extracted from the response)
        assert
          .dom('[data-test-boxel-input-group-error-message]')
          .hasText('There was an error claiming this domain');
      });

      test('open site popover shows published realms and opens them correctly', async function (assert) {
        let now = TEST_CLOCK_INSTANT;
        let restoreRealmInfo = withUpdatedTestRealmInfo({
          lastPublishedAt: {
            [`https://testuser.${publishedSpaceHost}/test/`]: String(now),
            'https://another-domain.com/realm/': String(now - 1000),
          },
        });

        try {
          await visitOperatorMode({
            submode: 'host',
            trail: [`${testRealmURL}Person/1.json`],
          });

          // Check that the main button has the correct href
          assert
            .dom('[data-test-open-site-button]')
            .hasAttribute(
              'href',
              `https://testuser.${publishedSpaceHost}/test/Person/1`,
            )
            .hasAttribute('target', '_blank');

          await triggerEvent('[data-test-open-site-button]', 'mouseenter');
          await waitFor('[data-test-tooltip-content]');
          assert
            .dom('[data-test-tooltip-content]')
            .hasText(
              'Open Site in a New Tab (Shift+Click for options)',
              'Tooltip shows correct text when menu is closed',
            );

          assert.dom('[data-test-open-site-popover]').doesNotExist();

          await click('[data-test-open-site-button]', { shiftKey: true });

          assert.dom('[data-test-open-site-popover]').exists();
          assert.dom('[data-test-published-realm-item]').exists({ count: 2 });

          assert
            .dom(
              '[data-test-published-realm-item] [data-test-open-site-button]',
            )
            .exists({ count: 2 });

          assert
            .dom(
              `[data-test-published-realm-item="https://testuser.${publishedSpaceHost}/test/Person/1"]`,
            )
            .exists();
          assert
            .dom(
              '[data-test-published-realm-item="https://another-domain.com/realm/Person/1"]',
            )
            .exists();

          // Check that popover buttons have correct href attributes
          assert
            .dom(
              `[data-test-published-realm-item="https://testuser.${publishedSpaceHost}/test/Person/1"] [data-test-open-site-button]`,
            )
            .hasAttribute(
              'href',
              `https://testuser.${publishedSpaceHost}/test/Person/1`,
            )
            .hasAttribute('target', '_blank');

          assert
            .dom(
              '[data-test-published-realm-item="https://another-domain.com/realm/Person/1"] [data-test-open-site-button]',
            )
            .hasAttribute('href', 'https://another-domain.com/realm/Person/1')
            .hasAttribute('target', '_blank');
        } finally {
          restoreRealmInfo();
        }
      });

      test('claimed custom site name displays details and reverts after unclaim', async function (assert) {
        let realmServer = getService('realm-server') as any;
        let originalFetchClaimed = realmServer.fetchBoxelClaimedDomain;
        let originalDeleteClaimed = realmServer.deleteBoxelClaimedDomain;

        let deleteCalled = false;

        realmServer.fetchBoxelClaimedDomain = async () => ({
          id: 'claimed-domain-1',
          hostname: `custom-site-name.${publishedSpaceHost}`,
          subdomain: 'custom-site-name',
          sourceRealmURL: testRealmURL,
        });

        realmServer.deleteBoxelClaimedDomain = async () => {
          deleteCalled = true;
          realmServer.fetchBoxelClaimedDomain = async () => null;
        };

        try {
          await visitOperatorMode({
            submode: 'host',
            trail: [`${testRealmURL}Person/1.json`],
          });

          await click('[data-test-publish-realm-button]');
          await waitFor('[data-test-publish-realm-modal]');

          let customDomainOption =
            '[data-test-publish-realm-modal] .domain-option:nth-of-type(3)';
          await waitFor(`${customDomainOption} .realm-icon`);

          assert
            .dom(`${customDomainOption} .realm-icon`)
            .exists('shows realm icon when site name is claimed');
          assert
            .dom(`${customDomainOption} .domain-url`)
            .hasText(
              `https://custom-site-name.${publishedSpaceHost}/`,
              'shows claimed custom site URL',
            );
          assert
            .dom('[data-test-unclaim-custom-subdomain-button]')
            .exists('shows unclaim button when domain is claimed');
          assert
            .dom('[data-test-custom-subdomain-setup-button]')
            .doesNotExist('setup button hidden while domain is claimed');

          await click('[data-test-unclaim-custom-subdomain-button]');
          assert.true(deleteCalled, 'unclaim endpoint invoked');

          await waitUntil(() => {
            return (
              !document.querySelector(`${customDomainOption} .realm-icon`) &&
              document.querySelector(
                '[data-test-custom-subdomain-setup-button]',
              )
            );
          });

          assert
            .dom('[data-test-custom-subdomain-setup-button]')
            .exists('setup button returns after unclaim');
          assert
            .dom('[data-test-unclaim-custom-subdomain-button]')
            .doesNotExist('unclaim button removed after unclaim');
          assert
            .dom(`${customDomainOption} .domain-url`)
            .hasText(
              `https://custom-site-name.${publishedSpaceHost}/`,
              'displays placeholder custom site URL after unclaim',
            );
          assert
            .dom('[data-test-boxel-input-validation-state="valid"]')
            .doesNotExist('validation check mark not displayed after unclaim');
        } finally {
          realmServer.fetchBoxelClaimedDomain = originalFetchClaimed;
          realmServer.deleteBoxelClaimedDomain = originalDeleteClaimed;
        }
      });

      test('claimed custom domain is preselected even before first publish', async function (assert) {
        let realmServer = getService('realm-server') as any;
        let originalFetchClaimed = realmServer.fetchBoxelClaimedDomain;
        realmServer.fetchBoxelClaimedDomain = async () => ({
          id: 'claimed-domain-1',
          hostname: `custom-site-name.${publishedSpaceHost}`,
          subdomain: 'custom-site-name',
          sourceRealmURL: testRealmURL,
        });

        try {
          await visitOperatorMode({
            submode: 'host',
            trail: [`${testRealmURL}Person/1.json`],
          });

          await click('[data-test-publish-realm-button]');
          await waitFor('[data-test-publish-realm-modal]');

          assert.dom('[data-test-custom-subdomain-checkbox]').isChecked();
          assert.dom('[data-test-default-domain-checkbox]').isNotChecked();
          assert.dom('[data-test-publish-button]').isNotDisabled();
        } finally {
          realmServer.fetchBoxelClaimedDomain = originalFetchClaimed;
        }
      });

      test('custom site checkbox can be checked and unchecked', async function (assert) {
        let realmServer = getService('realm-server') as any;
        let originalFetchClaimed = realmServer.fetchBoxelClaimedDomain;

        realmServer.fetchBoxelClaimedDomain = async () => ({
          id: 'claimed-domain-1',
          hostname: `custom-site-name.${publishedSpaceHost}`,
          subdomain: 'custom-site-name',
          sourceRealmURL: testRealmURL,
        });

        try {
          await visitOperatorMode({
            submode: 'host',
            trail: [`${testRealmURL}Person/1.json`],
          });

          await click('[data-test-publish-realm-button]');
          await waitFor('[data-test-custom-subdomain-checkbox]');

          assert.dom('[data-test-custom-subdomain-checkbox]').isChecked();
          assert.dom('[data-test-publish-button]').isNotDisabled();

          await click('[data-test-custom-subdomain-checkbox]'); // uncheck
          assert.dom('[data-test-custom-subdomain-checkbox]').isNotChecked();
          assert.dom('[data-test-publish-button]').isDisabled();

          await click('[data-test-custom-subdomain-checkbox]'); // re-check
          assert.dom('[data-test-custom-subdomain-checkbox]').isChecked();
          assert.dom('[data-test-publish-button]').isNotDisabled();
        } finally {
          realmServer.fetchBoxelClaimedDomain = originalFetchClaimed;
        }
      });

      test('shows inline error when publishing to a domain fails', async function (assert) {
        let publishError = new Deferred<void>();

        let publishRealm = async () => {
          await publishError.promise;
          throw new Error('Network error: Failed to publish realm');
        };

        getService('realm-server').publishRealm = publishRealm;

        await visitOperatorMode({
          submode: 'host',
          trail: [`${testRealmURL}Person/1.json`],
        });

        await click('[data-test-publish-realm-button]');
        assert.dom('[data-test-publish-realm-modal]').exists();

        let defaultUrl = `https://testuser.${publishedSpaceHost}/test/`;
        assert
          .dom(`[data-test-domain-publish-error="${defaultUrl}"]`)
          .doesNotExist();

        await click('[data-test-default-domain-checkbox]');
        await click('[data-test-publish-button]');

        publishError.reject(
          new Error('Network error: Failed to publish realm'),
        );

        await waitFor(`[data-test-domain-publish-error="${defaultUrl}"]`);

        // Error should appear inline on the domain option
        assert.dom(`[data-test-domain-publish-error="${defaultUrl}"]`).exists();
        assert
          .dom(`[data-test-domain-publish-error="${defaultUrl}"] .error-text`)
          .hasText('Network error: Failed to publish realm');

        // Verify the modal stays open when there's an error
        assert.dom('[data-test-publish-realm-modal]').exists();
      });

      test('a publish whose HTML is still rendering when the wait times out says so and records its publish time', async function (assert) {
        getService('realm-server').waitForRealmReady = async () => {
          throw new ReadinessTimeoutError(
            'Timed out after 300000ms waiting for the realm to pass readiness check',
            { stage: 'prerender-html' },
          );
        };
        publishDeferred.fulfill();

        await visitOperatorMode({
          submode: 'host',
          trail: [`${testRealmURL}Person/1.json`],
        });

        await click('[data-test-publish-realm-button]');
        await click('[data-test-default-domain-checkbox]');
        await click('[data-test-publish-button]');

        let defaultUrl = `https://testuser.${publishedSpaceHost}/test/`;
        await waitFor(`[data-test-domain-publish-error="${defaultUrl}"]`);

        assert
          .dom(`[data-test-domain-publish-error="${defaultUrl}"] .error-text`)
          .hasText(
            'Published, but the site is taking longer than usual to finish rendering. It goes live when rendering finishes.',
          );
        assert
          .dom('[data-test-last-published-at]')
          .containsText('Published', 'the accepted publish keeps its time');
      });

      test('a readiness timeout after rendering stalls shows its own reason', async function (assert) {
        let reason =
          'Timed out after 300000ms waiting for the realm to pass readiness check, with no progress for the last 300000ms: HTTP 503 (not ready: prerender-html)';
        getService('realm-server').waitForRealmReady = async () => {
          throw new ReadinessTimeoutError(reason, {
            stage: 'prerender-html',
            stalled: true,
          });
        };
        publishDeferred.fulfill();

        await visitOperatorMode({
          submode: 'host',
          trail: [`${testRealmURL}Person/1.json`],
        });

        await click('[data-test-publish-realm-button]');
        await click('[data-test-default-domain-checkbox]');
        await click('[data-test-publish-button]');

        let defaultUrl = `https://testuser.${publishedSpaceHost}/test/`;
        await waitFor(`[data-test-domain-publish-error="${defaultUrl}"]`);

        assert
          .dom(`[data-test-domain-publish-error="${defaultUrl}"] .error-text`)
          .hasText(reason);
        assert.dom('[data-test-last-published-at]').containsText('Published');
      });

      test('shows inline error for failed domain while allowing successful ones', async function (assert) {
        let realmServer = getService('realm-server') as any;
        let originalFetchClaimed = realmServer.fetchBoxelClaimedDomain;
        let originalPublishRealm = realmServer.publishRealm;

        realmServer.fetchBoxelClaimedDomain = async () => ({
          id: 'claimed-domain-1',
          hostname: `my-custom-site.${publishedSpaceHost}`,
          subdomain: 'my-custom-site',
          sourceRealmURL: testRealmURL,
        });

        let defaultUrl = `https://testuser.${publishedSpaceHost}/test/`;
        let customUrl = `https://my-custom-site.${publishedSpaceHost}/`;

        // Mock publish to succeed for default, fail for custom
        realmServer.publishRealm = async (
          _sourceURL: string,
          publishedURL: string,
        ) => {
          await publishDeferred.promise;
          if (publishedURL === customUrl) {
            throw new Error('Custom domain validation failed');
          }
          return {
            sourceRealmURL: _sourceURL,
            publishedRealmURL: publishedURL,
            publishedRealmId: '1',
            lastPublishedAt: String(TEST_CLOCK_INSTANT),
            status: 'published',
          };
        };

        try {
          await visitOperatorMode({
            submode: 'host',
            trail: [`${testRealmURL}Person/1.json`],
          });

          await click('[data-test-publish-realm-button]');
          await waitFor('[data-test-publish-realm-modal]');

          assert.dom('[data-test-custom-subdomain-checkbox]').isChecked();
          assert.dom('[data-test-default-domain-checkbox]').isNotChecked();

          // Check default checkbox (custom already selected)
          await click('[data-test-default-domain-checkbox]');

          await click('[data-test-publish-button]');
          publishDeferred.fulfill();

          await waitUntil(() => {
            return !document.querySelector(
              '[data-test-publish-realm-button].publishing',
            );
          });

          await click('[data-test-publish-realm-button]');

          // Default domain should show as published (success)
          assert
            .dom(
              '[data-test-publish-realm-modal] .domain-option:nth-of-type(1)',
            )
            .containsText('Published');

          // Custom domain should show error (failure)
          assert
            .dom(`[data-test-domain-publish-error="${customUrl}"]`)
            .exists();
          assert
            .dom(`[data-test-domain-publish-error="${customUrl}"] .error-text`)
            .hasText('Custom domain validation failed');

          // Default domain should NOT have error
          assert
            .dom(`[data-test-domain-publish-error="${defaultUrl}"]`)
            .doesNotExist();
        } finally {
          realmServer.fetchBoxelClaimedDomain = originalFetchClaimed;
          realmServer.publishRealm = originalPublishRealm;
        }
      });

      test('can publish claimed domain', async function (assert) {
        let realmServer = getService('realm-server') as any;
        let originalFetchClaimed = realmServer.fetchBoxelClaimedDomain;

        realmServer.fetchBoxelClaimedDomain = async () => ({
          id: 'claimed-domain-1',
          hostname: `my-custom-site.${publishedSpaceHost}`,
          subdomain: 'my-custom-site',
          sourceRealmURL: testRealmURL,
        });

        try {
          await visitOperatorMode({
            submode: 'host',
            trail: [`${testRealmURL}Person/1.json`],
          });

          await click('[data-test-publish-realm-button]');
          await waitFor('[data-test-publish-realm-modal]');

          // Custom is preselected; add default checkbox
          await click('[data-test-default-domain-checkbox]');

          assert.dom('[data-test-default-domain-checkbox]').isChecked();
          assert.dom('[data-test-custom-subdomain-checkbox]').isChecked();

          await click('[data-test-publish-button]');
          assert.dom('[data-test-publish-button]').hasText('Publishing…');

          publishDeferred.fulfill();

          await waitUntil(() => {
            return !document.querySelector(
              '[data-test-publish-realm-button].publishing',
            );
          });

          await click('[data-test-publish-realm-button]');

          // Both domains should show as published
          assert
            .dom(
              '[data-test-publish-realm-modal] .domain-option:nth-of-type(1)',
            )
            .containsText('Published');
          assert
            .dom(
              '[data-test-publish-realm-modal] .domain-option:nth-of-type(3)',
            )
            .containsText('Published');

          // Both should have unpublish buttons
          assert.dom('[data-test-unpublish-button]').exists();
          assert.dom('[data-test-unpublish-custom-subdomain-button]').exists();

          // Custom subdomain should have Open Site button
          await waitFor('[data-test-open-custom-subdomain-button]');
          assert.dom('[data-test-open-custom-subdomain-button]').exists();

          assert
            .dom('[data-test-open-custom-subdomain-button]')
            .hasAttribute(
              'href',
              `https://my-custom-site.${publishedSpaceHost}/`,
            )
            .hasAttribute('target', '_blank');
        } finally {
          realmServer.fetchBoxelClaimedDomain = originalFetchClaimed;
        }
      });

      test('custom subdomain checkbox is checked when modal opens with claimed domain', async function (assert) {
        let realmServer = getService('realm-server') as any;
        let originalFetchClaimed = realmServer.fetchBoxelClaimedDomain;

        realmServer.fetchBoxelClaimedDomain = async () => ({
          id: 'claimed-domain-1',
          hostname: `my-custom-site.${publishedSpaceHost}`,
          subdomain: 'my-custom-site',
          sourceRealmURL: testRealmURL,
        });

        try {
          await visitOperatorMode({
            submode: 'host',
            trail: [`${testRealmURL}Person/1.json`],
          });

          await click('[data-test-publish-realm-button]');
          await waitFor('[data-test-publish-realm-modal]');

          assert.dom('[data-test-custom-subdomain-checkbox]').isChecked();
          assert
            .dom(
              '[data-test-publish-realm-modal] .domain-option:nth-of-type(3)',
            )
            .containsText('Not published yet');

          // User can still manually select it
          await click('[data-test-custom-subdomain-checkbox]');
          assert.dom('[data-test-custom-subdomain-checkbox]').isNotChecked();
        } finally {
          realmServer.fetchBoxelClaimedDomain = originalFetchClaimed;
        }
      });

      test('can unpublish claimed domain', async function (assert) {
        let realmServer = getService('realm-server') as any;
        let originalFetchClaimed = realmServer.fetchBoxelClaimedDomain;

        realmServer.fetchBoxelClaimedDomain = async () => ({
          id: 'claimed-domain-1',
          hostname: `my-custom-site.${publishedSpaceHost}`,
          subdomain: 'my-custom-site',
          sourceRealmURL: testRealmURL,
        });

        let restoreRealmInfo = withUpdatedTestRealmInfo({
          lastPublishedAt: {
            [`https://my-custom-site.${publishedSpaceHost}/`]: (
              TEST_CLOCK_INSTANT -
              2 * 24 * 60 * 60 * 1000
            ).toString(),
          },
        });

        try {
          await visitOperatorMode({
            submode: 'host',
            trail: [`${testRealmURL}Person/1.json`],
          });

          await click('[data-test-publish-realm-button]');
          await waitFor('[data-test-publish-realm-modal]');

          // Custom subdomain should show as published
          assert
            .dom(
              '[data-test-publish-realm-modal] .domain-option:nth-of-type(3) .last-published-at',
            )
            .containsText('Published 2 days ago');

          assert.dom('[data-test-unpublish-custom-subdomain-button]').exists();

          await click('[data-test-unpublish-custom-subdomain-button]');
          assert
            .dom('[data-test-unpublish-custom-subdomain-button]')
            .hasText('Unpublishing…');

          unpublishDeferred.fulfill();

          await waitUntil(() => {
            return !document.querySelector(
              '[data-test-unpublish-custom-subdomain-button]',
            );
          });

          // Should show "Not published yet" after unpublishing
          assert
            .dom(
              '[data-test-publish-realm-modal] .domain-option:nth-of-type(3) .not-published-yet',
            )
            .exists();
          assert
            .dom(
              '[data-test-publish-realm-modal] .domain-option:nth-of-type(3)',
            )
            .containsText('Not published yet');
        } finally {
          restoreRealmInfo();
          realmServer.fetchBoxelClaimedDomain = originalFetchClaimed;
        }
      });
    });
  });
});
