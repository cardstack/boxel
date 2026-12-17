import { click, waitFor, waitUntil } from '@ember/test-helpers';
import GlimmerComponent from '@glimmer/component';

import { getService } from '@universal-ember/test-support';

import { module, test } from 'qunit';

import { rri } from '@cardstack/runtime-common';

import OperatorMode from '@cardstack/host/components/operator-mode/container';

import {
  realmConfigCardJSON,
  setupIntegrationTestRealm,
  setupLocalIndexing,
  setupOperatorModeStateCleanup,
  testRealmURL,
} from '../../helpers';
import { setupCatalogTestSubset } from '../../helpers/catalog-test-subset';
import { HistoryFixture } from '../../helpers/history-fixture';
import { setupMockMatrix } from '../../helpers/mock-matrix';
import { renderComponent } from '../../helpers/render-component';
import { setupRenderingTest } from '../../helpers/setup';

const REALM_ADMIN = '@realm-admin:localhost';
const TEST_USER = '@testuser:localhost';
const MANGO = `${testRealmURL}Pet/mango`;

function petJSON(name: string) {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes: { name },
      meta: { adoptsFrom: { module: '../pet', name: 'Pet' } },
    },
  });
}

// A realm that judges the host's requests by its ACL and its policy, as a
// deployed realm does. The test user may only read it, and the policy grants
// them some of the history operations; each test sets up the realm with the
// ones it needs.
module('Integration | card history | policy grant', function (hooks) {
  let noop = () => {};
  let history: HistoryFixture;

  setupRenderingTest(hooks);
  setupOperatorModeStateCleanup(hooks);
  setupCatalogTestSubset(hooks);
  setupLocalIndexing(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: TEST_USER,
    activeRealms: [testRealmURL],
    autostart: true,
  });

  async function setupRealm(operations: string[]) {
    history = new HistoryFixture();
    history.commit({
      author: REALM_ADMIN,
      timestamp: '2026-12-01T10:00:00.000Z',
      message: 'Add Pet/mango.json',
      files: { 'Pet/mango.json': petJSON('Mango the First') },
      trailers: { 'Boxel-Channel': ['host'] },
    });
    history.commit({
      author: REALM_ADMIN,
      timestamp: '2026-12-02T10:00:00.000Z',
      message: 'Update Pet/mango.json',
      files: { 'Pet/mango.json': petJSON('Mango') },
      trailers: { 'Boxel-Channel': ['host'] },
    });
    await setupIntegrationTestRealm({
      mockMatrixUtils,
      history,
      enforcePermissions: true,
      permissions: {
        [REALM_ADMIN]: ['read', 'write', 'realm-owner'],
        [TEST_USER]: ['read'],
      },
      contents: {
        'realm.json': realmConfigCardJSON({
          name: 'Pet Shelter',
          policy: `${testRealmURL}policies/history`,
        }),
        'pet.gts': `
          import { contains, field, CardDef, Component } from '@cardstack/base/card-api';
          import StringField from '@cardstack/base/string';

          export class Pet extends CardDef {
            static displayName = 'Pet';
            @field name = contains(StringField);
            @field cardTitle = contains(StringField, {
              computeVia: function (this: Pet) {
                return this.name;
              },
            });
            static isolated = class Isolated extends Component<typeof this> {
              <template>
                <h2 data-test-pet-name><@fields.name /></h2>
              </template>
            };
          }
        `,
        'Pet/mango.json': petJSON('Mango'),
        'policies/history.json': {
          data: {
            type: 'card',
            attributes: {
              cardInfo: { name: 'History' },
              rules: [
                {
                  // History is granted on paths, not on the card's type.
                  targetType: {
                    module: rri('@cardstack/base/realm-path'),
                    name: 'RealmPath',
                  },
                  grants: operations.map((operation) => ({ operation })),
                },
              ],
            },
            meta: {
              adoptsFrom: {
                module: rri('@cardstack/catalog/realm-policy/realm-policy'),
                name: 'RealmPolicy',
              },
            },
          },
        },
      },
    });
    await getService('realm').login(testRealmURL);
  }

  async function openHistory() {
    getService('operator-mode-state-service').restore({
      stacks: [[{ type: 'card', id: MANGO, format: 'isolated' }]],
    });
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor(`[data-test-stack-card="${MANGO}"] [data-test-pet-name]`);
    await click(
      `[data-test-stack-card="${MANGO}"] [data-test-more-options-button]`,
    );
    await waitFor('[data-test-boxel-menu-item-text="History"]');
    await click('[data-test-boxel-menu-item-text="History"]');
  }

  test('a grant to read history offers each version, and restore only with a grant to restore', async function (assert) {
    await setupRealm(['readHistory', 'readAtRevision']);
    await openHistory();

    await waitFor(`[data-test-history-view="${history.idOf(0)}"]`);
    await click(`[data-test-history-view="${history.idOf(0)}"]`);
    await waitFor('[data-test-card-history-snapshot] [data-test-pet-name]');
    assert
      .dom('[data-test-card-history-snapshot] [data-test-pet-name]')
      .hasText('Mango the First', 'the readAtRevision grant shows a version');
    assert
      .dom('[data-test-card-history-restore]')
      .doesNotExist('no grant to restore, so no Restore');
  });

  test('a grant to read history alone lists the versions without offering to view one', async function (assert) {
    await setupRealm(['readHistory']);
    await openHistory();

    await waitFor(`[data-test-history-entry="${history.idOf(0)}"]`);
    assert
      .dom('[data-test-history-entry]')
      .exists({ count: 2 }, 'the readHistory grant lists the versions');
    assert
      .dom('[data-test-history-view]')
      .doesNotExist('no grant to read a version, so no View');
  });

  test('a grant to restore lets a reader restore a version', async function (assert) {
    await setupRealm([
      'readHistory',
      'readAtRevision',
      'dryRunRevert',
      'revertHistory',
    ]);
    await openHistory();

    await waitFor(`[data-test-history-view="${history.idOf(0)}"]`);
    await click(`[data-test-history-view="${history.idOf(0)}"]`);
    await waitFor('[data-test-card-history-snapshot] [data-test-pet-name]');
    await click('[data-test-card-history-restore]');
    await waitFor('[data-test-restore-plan]');
    await click('[data-test-pretui-alertdialog-confirm]');
    await waitFor('[data-test-card-history-restored]');
    await waitUntil(
      () =>
        document
          .querySelector(
            `[data-test-stack-card="${MANGO}"] [data-test-pet-name]`,
          )
          ?.textContent?.trim() === 'Mango the First',
      { timeout: 5000, timeoutMessage: 'the open card kept its old content' },
    );
    assert.dom('[data-test-restore-error]').doesNotExist();
  });

  test('a grant to plan a restore without one to apply it offers no Restore', async function (assert) {
    await setupRealm(['readHistory', 'readAtRevision', 'dryRunRevert']);
    await openHistory();

    await waitFor(`[data-test-history-view="${history.idOf(0)}"]`);
    await click(`[data-test-history-view="${history.idOf(0)}"]`);
    await waitFor('[data-test-card-history-snapshot] [data-test-pet-name]');
    assert
      .dom('[data-test-card-history-restore]')
      .doesNotExist('revertHistory is not granted, so no Restore');
  });

  test('restoring the version the card already holds offers only Close', async function (assert) {
    await setupRealm([
      'readHistory',
      'readAtRevision',
      'dryRunRevert',
      'revertHistory',
    ]);
    await openHistory();

    await waitFor(`[data-test-history-view="${history.idOf(1)}"]`);
    await click(`[data-test-history-view="${history.idOf(1)}"]`);
    await waitFor('[data-test-card-history-snapshot] [data-test-pet-name]');
    await click('[data-test-card-history-restore]');
    await waitFor('[data-test-restore-nothing]');
    assert.dom('[data-test-pretui-alertdialog-confirm]').doesNotExist();
    assert.dom('[data-test-pretui-alertdialog-cancel]').hasText('Close');
  });
});
