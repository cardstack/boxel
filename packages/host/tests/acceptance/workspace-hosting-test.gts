import { click, waitFor, waitUntil } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import { PublishedCopyEditedError } from '@cardstack/runtime-common';

import {
  realmConfigCardJSON,
  setupAcceptanceTestRealm,
  setupLocalIndexing,
  setupRealmCacheTeardown,
  setupUserSubscription,
  testRealmInfo,
  testRealmURL,
  visitOperatorMode,
} from '../helpers';
import { setupFeatureFlag } from '../helpers/feature-flags';
import { setupMockMatrix } from '../helpers/mock-matrix';
import { setupApplicationTest } from '../helpers/setup';
import { TEST_CLOCK_INSTANT } from '../helpers/test-clock';

// The Workspace edit format drives hosting through the registered
// publish-realm / unpublish-realm host tools, imported from card code as
// `@cardstack/boxel-host/tools/*`. These tests are the end-to-end check on that
// wiring: a click in a base-realm card has to reach the realm-server service.
const publishedRealmURL = 'https://testuser.localhost/published-workspace/';

const workspaceIndex = {
  data: {
    type: 'card',
    meta: {
      adoptsFrom: {
        module: '@cardstack/base/workspace',
        name: 'Workspace',
      },
    },
  },
};

module('Acceptance | workspace hosting', function (hooks) {
  setupApplicationTest(hooks);
  setupLocalIndexing(hooks);
  setupRealmCacheTeardown(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL],
  });

  let publishCalls: { sourceRealmURL: string; publishedRealmURL: string }[];
  let unpublishCalls: string[];

  hooks.beforeEach(async function () {
    setupUserSubscription();
    publishCalls = [];
    unpublishCalls = [];

    let { realm } = await setupAcceptanceTestRealm({
      realmURL: testRealmURL,
      mockMatrixUtils,
      permissions: {
        '@testuser:localhost': ['read', 'write', 'realm-owner'],
      },
      contents: {
        'realm.json': realmConfigCardJSON({ name: 'Hosted Workspace' }),
        'index.json': workspaceIndex,
      },
    });

    // `publishedSites` reads the card's own `meta.realmInfo`, which the realm
    // injects at request time from the realm_registry publish rows. There are
    // none in this harness, so serve the published state directly.
    realm.getRealmInfo = async () => ({
      ...testRealmInfo,
      name: 'Hosted Workspace',
      publishable: true,
      lastPublishedAt: { [publishedRealmURL]: String(TEST_CLOCK_INSTANT) },
    });

    let realmServer = getService('realm-server');
    realmServer.publishRealm = async (
      sourceRealmURL: string,
      publishedURL: string,
    ) => {
      publishCalls.push({ sourceRealmURL, publishedRealmURL: publishedURL });
      return {
        sourceRealmURL,
        publishedRealmURL: publishedURL,
        publishedRealmId: '1',
        lastPublishedAt: String(TEST_CLOCK_INSTANT),
        status: 'published',
      };
    };
    realmServer.unpublishRealm = async (publishedURL: string) => {
      unpublishCalls.push(publishedURL);
      return {
        sourceRealmURL: null,
        publishedRealmURL: publishedURL,
        lastPublishedAt: null,
      };
    };
    // publish() polls readiness after the 202; nothing here depends on the
    // wait, so report ready immediately.
    realmServer.waitForRealmReady = async () => {};
  });

  async function visitWorkspaceSettings() {
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}index`, format: 'edit' }]],
    });
    await waitFor('.settings-title');
  }

  test('the hosting section lists each published site', async function (assert) {
    await visitWorkspaceSettings();

    assert
      .dom(`[data-test-unpublish-site="${publishedRealmURL}"]`)
      .exists('the published site offers an unpublish action')
      .hasText('Unpublish');
  });

  test('Unpublish reaches the unpublish-realm tool', async function (assert) {
    await visitWorkspaceSettings();

    await click(`[data-test-unpublish-site="${publishedRealmURL}"]`);
    await waitUntil(() => unpublishCalls.length > 0);

    assert.deepEqual(
      unpublishCalls,
      [publishedRealmURL],
      'the tool unpublished exactly the clicked destination',
    );
  });

  test('a site that is unpublished stops being listed as live', async function (assert) {
    await visitWorkspaceSettings();

    await click(`[data-test-unpublish-site="${publishedRealmURL}"]`);

    assert
      .dom(`[data-test-unpublish-site="${publishedRealmURL}"]`)
      .doesNotExist('the row for the unpublished destination is gone');
    assert
      .dom('[data-test-republish]')
      .doesNotExist('Republish goes away with the last destination');
    assert
      .dom('[data-test-hosting-error]')
      .doesNotExist('no error is reported');
    assert
      .dom('.settings')
      .containsText(
        'Not published',
        'the section falls back to its not-published copy',
      );
  });

  test('an unpublish the server rejects keeps the row and says so', async function (assert) {
    let realmServer = getService('realm-server');
    realmServer.unpublishRealm = async () => {
      throw new Error('destination is locked');
    };

    await visitWorkspaceSettings();
    await click(`[data-test-unpublish-site="${publishedRealmURL}"]`);

    assert
      .dom('[data-test-hosting-error]')
      .hasText(
        'Could not unpublish testuser.localhost: destination is locked',
        'the failure the tool reported is surfaced',
      );
    assert
      .dom(`[data-test-unpublish-site="${publishedRealmURL}"]`)
      .exists('the site is still listed, because it is still published');
  });

  test('Republish reaches the publish-realm tool', async function (assert) {
    await visitWorkspaceSettings();

    await click('[data-test-republish]');
    await waitUntil(() => publishCalls.length > 0);

    assert.deepEqual(
      publishCalls,
      [{ sourceRealmURL: testRealmURL, publishedRealmURL }],
      'the tool republished the existing destination',
    );
    assert
      .dom(`[data-test-unpublish-site="${publishedRealmURL}"]`)
      .exists('the destination is still listed after a republish');
  });

  test('Republish asks before it replaces edits made to the published copy', async function (assert) {
    let overwrites: (boolean | undefined)[] = [];
    let realmServer = getService('realm-server');
    let publishRealm = realmServer.publishRealm;
    realmServer.publishRealm = async (source, published, opts) => {
      overwrites.push(opts?.overwriteEdits);
      if (!opts?.overwriteEdits) {
        throw new PublishedCopyEditedError(published);
      }
      return publishRealm(source, published);
    };
    await visitWorkspaceSettings();
    // The realm service read the realm's info while the realm was set up,
    // before it had a published site. A refused publish adds none to it, so the
    // list read again afterwards would be empty.
    getService('realm').info(testRealmURL).lastPublishedAt = {
      [publishedRealmURL]: String(TEST_CLOCK_INSTANT),
    };

    await click('[data-test-republish]');
    await waitFor('[data-test-edited-sites]');
    assert
      .dom('[data-test-edited-sites]')
      .containsText('Someone edited the published copy at testuser.localhost');
    assert.dom('[data-test-hosting-error]').doesNotExist();
    await click('[data-test-keep-edits]');
    assert.dom('[data-test-edited-sites]').doesNotExist();
    assert.deepEqual(publishCalls, [], 'the edits are kept');

    await click('[data-test-republish]');
    await click('[data-test-replace-edits]');
    await waitUntil(() => publishCalls.length > 0);
    assert.deepEqual(overwrites, [false, false, true]);
    assert.dom('[data-test-edited-sites]').doesNotExist();
  });

  module('with Host Mode v2', function (hooks) {
    setupFeatureFlag(hooks, 'hostModeV2');

    test('a published site can be unpublished, and not republished', async function (assert) {
      await visitWorkspaceSettings();

      assert.dom(`[data-test-unpublish-site="${publishedRealmURL}"]`).exists();
      assert.dom('[data-test-republish]').doesNotExist();
    });
  });

  test('either hosting action disables the other while it runs', async function (assert) {
    let releaseUnpublish: (() => void) | undefined;
    let realmServer = getService('realm-server');
    let stalledUnpublish = realmServer.unpublishRealm;
    realmServer.unpublishRealm = async (publishedURL: string) => {
      await new Promise<void>((resolve) => (releaseUnpublish = resolve));
      return stalledUnpublish.call(realmServer, publishedURL);
    };

    await visitWorkspaceSettings();

    // Not awaited yet: the buttons have to be inspected while the request is
    // still in flight, which is exactly what settling would wait past.
    let clicked = click(`[data-test-unpublish-site="${publishedRealmURL}"]`);
    await waitUntil(() => releaseUnpublish !== undefined);
    await waitFor('[data-test-republish]:disabled');

    assert
      .dom('[data-test-republish]')
      .isDisabled('Republish cannot put the site back mid-unpublish');
    assert
      .dom(`[data-test-unpublish-site="${publishedRealmURL}"]`)
      .isDisabled('the in-flight destination cannot be unpublished twice');

    releaseUnpublish!();
    await clicked;
    assert.deepEqual(
      unpublishCalls,
      [publishedRealmURL],
      'the unpublish completed once released',
    );
  });
});
