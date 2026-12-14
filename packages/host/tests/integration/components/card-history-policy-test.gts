import { click, waitFor } from '@ember/test-helpers';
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
// them reading a card's history and its versions, but not restoring one.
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

  hooks.beforeEach(async function () {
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
                  grants: [
                    { operation: 'readHistory' },
                    { operation: 'readAtRevision' },
                  ],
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
  });

  test('a grant to read history offers each version, and restore only with a grant to restore', async function (assert) {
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
});
