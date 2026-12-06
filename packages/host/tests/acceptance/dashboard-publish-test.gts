import { click, settled, waitFor } from '@ember/test-helpers';

import { module, test } from 'qunit';

import { visitOperatorMode } from '../helpers';
import {
  markPublishable,
  ownedRealmURL,
  setupDashboardTest,
  setupMoreWorkspaces,
} from '../helpers/dashboard';
import { setupFeatureFlag } from '../helpers/feature-flags';

function tile(name: string) {
  return `[data-test-workspace-list] [data-test-workspace="${name}"]`;
}

// Publishing starts only from host mode, so the dashboard offers no way into
// the publish dialog.
module('Acceptance | dashboard publish', function (hooks) {
  let mockMatrixUtils = setupDashboardTest(hooks);
  setupMoreWorkspaces(hooks, mockMatrixUtils);

  async function openPublishableWorkspaceMenu() {
    await visitOperatorMode({ workspaceChooserOpened: true });
    await waitFor(tile('Workspace B'));
    markPublishable(ownedRealmURL);
    await settled();
    await click(`${tile('Workspace B')} [data-test-workspace-menu-trigger]`);
  }

  test("a publishable workspace's menu has no Publish", async function (assert) {
    await openPublishableWorkspaceMenu();

    assert.dom('[data-test-boxel-menu-item-text="Realm Settings"]').exists();
    assert.dom('[data-test-boxel-menu-item-text="Publish"]').doesNotExist();
  });

  module('with Host Mode v2', function (hooks) {
    setupFeatureFlag(hooks, 'hostModeV2');

    test("a publishable workspace's menu has no Host URLs", async function (assert) {
      await openPublishableWorkspaceMenu();

      assert.dom('[data-test-boxel-menu-item-text="Realm Settings"]').exists();
      assert.dom('[data-test-boxel-menu-item-text="Host URLs"]').doesNotExist();
    });
  });
});
