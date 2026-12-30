import { click, find, findAll, settled, waitFor } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';

import { module, test } from 'qunit';

import {
  realmConfigCardJSON,
  setEditablePublishedRealm,
  setupAcceptanceTestRealm,
  visitOperatorMode,
} from '../helpers';
import {
  clickScopeOption,
  markHosted,
  markPublished,
  openWorkspaceMenu,
  operatorModeState,
  realmURL,
  setupDashboardTest,
  setupDashboardWidth,
} from '../helpers/dashboard';

const copyURL = 'http://test-realm/testuser/published-copy/';
const COPY =
  '[data-test-workspace-list] [data-test-workspace="Published Copy"]';
const NOTICE = '[data-test-legacy-workspace-notice]';

module('Acceptance | dashboard | legacy published workspace', function (hooks) {
  let mockMatrixUtils = setupDashboardTest(hooks, {
    realms: [
      { url: realmURL, name: 'Workspace A' },
      {
        url: copyURL,
        name: 'Published Copy',
        permissions: {
          '*': ['read'],
          '@testuser:localhost': ['read', 'write'],
        },
      },
    ],
  });

  let setDashboardWidth = setupDashboardWidth(hooks);

  hooks.beforeEach(function () {
    setEditablePublishedRealm(copyURL, realmURL);
  });

  test('a published copy the user may edit is listed under Hosted alone, with its tag', async function (assert) {
    await visitOperatorMode({ workspaceChooserOpened: true });
    markPublished(realmURL, { [copyURL]: String(Date.now()) });
    await settled();

    assert
      .dom('[data-test-workspace-list] [data-test-workspace="Workspace A"]')
      .exists('the workspace it was made from is listed under All');
    assert.dom(COPY).doesNotExist('the copy is not');

    await clickScopeOption('hosted');
    await waitFor(COPY);

    assert
      .dom('[data-test-workspace-list] [data-test-workspace]')
      .exists({ count: 1 }, 'published copies don’t make a workspace hosted');
    assert
      .dom(`${COPY} [data-test-workspace-legacy-published]`)
      .hasText('Legacy published workspace');
    assert
      .dom(`${COPY} [data-test-host-trigger]`)
      .hasAttribute('aria-label', /published-copy/, 'its site is its own URL');
    assert
      .dom(`${COPY} [data-test-workspace-favorite-btn]`)
      .doesNotExist('it can’t be a favorite');

    await openWorkspaceMenu(copyURL);
    assert.deepEqual(
      findAll(`${COPY} [data-test-pretui-menu-item]`).map((item) =>
        item.getAttribute('data-test-pretui-menu-item'),
      ),
      ['Realm Settings', 'Re-index'],
      'it can’t be archived or deleted',
    );

    markHosted(realmURL);
    await settled();
    assert
      .dom('[data-test-workspace-list] [data-test-workspace]')
      .exists({ count: 2 }, 'a mounted workspace is listed beside the copy');
  });

  test('its tag reads whole on a tile and on the narrowest row', async function (assert) {
    const secondCopyURL = 'http://test-realm/testuser/second-copy/';
    await setupAcceptanceTestRealm({
      realmURL: secondCopyURL,
      mockMatrixUtils,
      permissions: {
        '*': ['read'],
        '@testuser:localhost': ['read', 'write'],
      },
      contents: { 'realm.json': realmConfigCardJSON({ name: 'Second Copy' }) },
    });
    setEditablePublishedRealm(secondCopyURL, realmURL);
    // One column, about as narrow as a row gets (`--dashboard-row-min-width`),
    // where two workspaces are tiles and the rest are rows.
    setDashboardWidth('23rem');
    await visitOperatorMode({ workspaceChooserOpened: true });
    markHosted(realmURL);
    await clickScopeOption('hosted');
    await waitFor('[data-test-workspace-rows] [data-test-workspace]');

    for (let variant of ['tile', 'row']) {
      let label = find(
        `[data-test-workspace-variant="${variant}"] [data-test-workspace-legacy-published] > :last-child`,
      )!;
      assert.ok(
        label.scrollWidth <= label.clientWidth,
        `on a ${variant}, ${label.scrollWidth}px of text has ${label.clientWidth}px`,
      );
    }
  });

  test('the section rail lists it under Hosted, with its tag', async function (assert) {
    await visitOperatorMode({ workspaceChooserOpened: true });
    await clickScopeOption('hosted');
    await waitFor(COPY);

    await click('[data-test-section-rail-entry="workspaces"]');

    assert
      .dom('[data-test-section-rail-realm="Published Copy"]')
      .containsText('Legacy published workspace');
    assert
      .dom('[data-test-section-rail-realm-legacy-published]')
      .exists({ count: 1 });
  });

  test('an open one says what an edit there does, and any other workspace doesn’t', async function (assert) {
    await visitOperatorMode({ workspaceChooserOpened: true });
    await clickScopeOption('hosted');
    await waitFor(COPY);
    assert.dom(NOTICE).doesNotExist('nothing is open');

    await click('[data-test-workspace-button="Published Copy"]');
    await waitFor(NOTICE);

    assert
      .dom(NOTICE)
      .containsText('edits here are public as soon as they’re saved')
      .containsText('publishing the original again can replace them');
    assert.true(getService('realm').canWrite(copyURL), 'it can be edited');
    assert.strictEqual(
      operatorModeState().getWritableRealmURL()?.href,
      copyURL,
      'a card made from inside it is saved in it',
    );

    await click('[data-test-workspace-chooser-toggle]');
    assert.dom(NOTICE).doesNotExist('the dashboard covers it');

    await operatorModeState().openWorkspace(realmURL);
    await settled();
    assert.dom(NOTICE).doesNotExist('another workspace is open');
  });

  test('once its original answers at its address, the app takes no session there', async function (assert) {
    await visitOperatorMode({ workspaceChooserOpened: true });
    let realm = getService('realm');
    let matrixService = getService('matrix-service') as any;
    let createRealmSession = matrixService.createRealmSession;
    assert.ok(realm.token(copyURL), 'the copy has a session');
    try {
      matrixService.createRealmSession = () =>
        createRealmSession.call(matrixService, new URL(realmURL));
      await realm.reauthenticate(copyURL);
      assert.strictEqual(
        realm.token(copyURL),
        undefined,
        'a session for the original would save the copy’s cards into it',
      );
    } finally {
      matrixService.createRealmSession = createRealmSession;
    }
  });

  test('no chooser or default offers it from outside it', async function (assert) {
    await visitOperatorMode({ workspaceChooserOpened: true });
    let realm = getService('realm');
    let realmServer = getService('realm-server');

    assert.true(realm.canWrite(copyURL), 'its session writes it');
    assert.false(copyURL in realm.allRealmsInfo);
    assert.true(copyURL in realm.allRealmsInfoWith(copyURL));
    assert.notStrictEqual(realm.defaultWritableRealm?.path, copyURL);
    assert.false(
      (realmServer.availableRealmIdentifiers as string[]).includes(copyURL),
    );
  });
});
