import type { RenderingTestContext } from '@ember/test-helpers';
import { render } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import CardError from '@cardstack/host/components/operator-mode/card-error';
import type { CardErrorJSONAPI } from '@cardstack/host/services/store';

import {
  setupIntegrationTestRealm,
  setupLocalIndexing,
  setupRealmCacheTeardown,
  testRealmURL,
  withCachedRealmSetup,
} from '../../helpers';
import { setupFeatureFlag } from '../../helpers/feature-flags';
import { setupMockMatrix } from '../../helpers/mock-matrix';
import { setupRenderingTest } from '../../helpers/setup';

const REALM_URL = 'https://example.com/unknown-realm/';
const CARD_URL = `${REALM_URL}Person/1`;

function notFound(): CardErrorJSONAPI {
  return {
    id: CARD_URL,
    status: 404,
    title: 'Not Found',
    message: `Could not find ${CARD_URL}`,
    realm: REALM_URL,
    meta: {
      lastKnownGoodHtml: null,
      cardTitle: null,
      scopedCssUrls: [],
      stack: null,
    },
  };
}

module('Integration | Component | card-error refused', function (hooks) {
  setupRenderingTest(hooks);
  setupLocalIndexing(hooks);
  setupRealmCacheTeardown(hooks);
  setupFeatureFlag(hooks, 'ACCOUNT_SWITCHER');
  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL],
    autostart: true,
  });

  hooks.beforeEach(async function () {
    await withCachedRealmSetup(async () =>
      setupIntegrationTestRealm({ mockMatrixUtils, contents: {} }),
    );
  });

  test('a 404 from a realm the host does not know is a missing card', async function (this: RenderingTestContext, assert) {
    let error = notFound();
    await render(<template><CardError @error={{error}} /></template>);

    assert.dom(`[data-test-card-error="${CARD_URL}"]`).exists();
    assert.dom('[data-test-refused-card]').doesNotExist();
  });

  test('a 404 from a realm that judges the account only by its policy is a refusal', async function (this: RenderingTestContext, assert) {
    let realm = getService('realm');
    let original = realm.admitsOnlyThroughPolicy;
    realm.admitsOnlyThroughPolicy = (url) => url === REALM_URL;
    try {
      let error = notFound();
      await render(<template><CardError @error={{error}} /></template>);

      assert.dom('[data-test-refused-card]').exists();
      assert.dom('[data-test-refused-card-switch-account]').exists();
    } finally {
      realm.admitsOnlyThroughPolicy = original;
    }
  });
});
