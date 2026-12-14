import { waitFor, click, settled } from '@ember/test-helpers';
import GlimmerComponent from '@glimmer/component';

import { getService } from '@universal-ember/test-support';

import { module, test } from 'qunit';

import {
  baseRealm,
  chooseCard,
  HtmlResourceType,
  rri,
} from '@cardstack/runtime-common';

import OperatorMode from '@cardstack/host/components/operator-mode/container';

import {
  testRealmURL,
  setupLocalIndexing,
  setupIntegrationTestRealm,
  setupOperatorModeStateCleanup,
  realmConfigCardJSON,
} from '../../helpers';
import { setupMockMatrix } from '../../helpers/mock-matrix';
import { renderComponent } from '../../helpers/render-component';
import { setupRenderingTest } from '../../helpers/setup';

const noop = () => {};

module('Integration | card-chooser | select all', function (hooks) {
  setupRenderingTest(hooks);
  setupOperatorModeStateCleanup(hooks);
  setupLocalIndexing(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [baseRealm.url, testRealmURL],
    autostart: true,
  });

  async function setup(startCard: string) {
    let loader = getService('loader-service').loader;
    let cardApi = await loader.import<
      typeof import('@cardstack/base/card-api')
    >('@cardstack/base/card-api');
    let { CardDef, field, contains } = cardApi;
    let { default: StringField } = await loader.import<
      typeof import('@cardstack/base/string')
    >('@cardstack/base/string');
    class Fine extends CardDef {
      static displayName = 'Fine';
      @field label = contains(StringField);
    }
    await setupIntegrationTestRealm({
      mockMatrixUtils,
      contents: {
        'realm.json': realmConfigCardJSON({ name: 'Select All Realm' }),
        'cards.gts': { Fine },
        'Fine/one.json': new Fine({ cardTitle: 'One' }),
        'Fine/two.json': new Fine({ cardTitle: 'Two' }),
        'Fine/broken.json': new Fine({ cardTitle: 'Broken' }),
      },
    });
    getService('operator-mode-state-service').restore({
      stacks: [[{ id: `${testRealmURL}${startCard}`, format: 'isolated' }]],
    });
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor(`[data-test-stack-card="${testRealmURL}${startCard}"]`);

    // The search marks one card's rendering as an error, as it does for a card
    // that fails to render.
    let store = getService('store');
    let searchEntries = store.searchEntries.bind(store);
    store.searchEntries = async (...args) => {
      let doc = await searchEntries(...args);
      for (let resource of doc.included ?? []) {
        if (
          resource.type === HtmlResourceType &&
          resource.id.includes('Fine/broken')
        ) {
          resource.attributes.isError = true;
        }
      }
      return doc;
    };
  }

  test('Select All skips cards the list hides because they are in an error state', async function (assert) {
    let loader = getService('loader-service').loader;
    let cardApi = await loader.import<
      typeof import('@cardstack/base/card-api')
    >('@cardstack/base/card-api');
    let { CardDef, field, contains } = cardApi;
    let { default: StringField } = await loader.import<
      typeof import('@cardstack/base/string')
    >('@cardstack/base/string');
    class Fine extends CardDef {
      static displayName = 'Fine';
      @field label = contains(StringField);
    }
    await setupIntegrationTestRealm({
      mockMatrixUtils,
      contents: {
        'realm.json': realmConfigCardJSON({ name: 'Select All Realm' }),
        'cards.gts': { Fine },
        'Fine/one.json': new Fine({ cardTitle: 'One' }),
        'Fine/two.json': new Fine({ cardTitle: 'Two' }),
        'Fine/broken.json': new Fine({ cardTitle: 'Broken' }),
      },
    });
    getService('operator-mode-state-service').restore({
      stacks: [[{ id: `${testRealmURL}Fine/one`, format: 'isolated' }]],
    });
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor(`[data-test-stack-card="${testRealmURL}Fine/one"]`);

    // The search marks one card's rendering as an error, as it does for a card
    // that fails to render.
    let store = getService('store');
    let searchEntries = store.searchEntries.bind(store);
    store.searchEntries = async (...args) => {
      let doc = await searchEntries(...args);
      for (let resource of doc.included ?? []) {
        if (
          resource.type === HtmlResourceType &&
          resource.id.includes('Fine/broken')
        ) {
          resource.attributes.isError = true;
        }
      }
      return doc;
    };

    let chosen = chooseCard(
      {
        filter: { type: { module: rri(`${testRealmURL}cards`), name: 'Fine' } },
      },
      { multiSelect: true },
    );
    await settled();
    const section = '[data-test-realm="Select All Realm"]';
    await waitFor(`${section} [data-test-item-button]`);
    assert
      .dom(`${section} [data-test-item-button]`)
      .exists({ count: 2 }, 'the list hides the broken card');
    // Nothing is selected yet, so open the menu by selecting a row first.
    await click(`[data-test-item-button="${testRealmURL}Fine/one"]`);
    await click('[data-test-selection-dropdown-trigger]');
    await waitFor('[data-test-boxel-menu-item-text="Select All"]');
    await click('[data-test-boxel-menu-item-text="Select All"]');

    assert
      .dom(`${section} [data-test-item-button-selected]`)
      .exists({ count: 2 }, 'the two shown cards are selected');
    await click('[data-test-card-chooser-go-button]');
    let ids = (await chosen) ?? [];
    assert.true(
      ids.includes(`${testRealmURL}Fine/one`),
      'the shown cards are picked',
    );
    assert.false(
      ids.includes(`${testRealmURL}Fine/broken`),
      'the broken card is not picked',
    );
  });

  test('Select All includes a card in an error state that shows in Recents', async function (assert) {
    await setup('Fine/broken');

    let chosen = chooseCard(
      {
        filter: { type: { module: rri(`${testRealmURL}cards`), name: 'Fine' } },
      },
      { multiSelect: true },
    );
    await settled();
    // The Recents grid renders every entry, errored ones included.
    const recents = '[data-section-sid="recents"]';
    await waitFor(`${recents} [data-test-item-button]`);
    await click(`${recents} [data-test-item-button]`);
    await click('[data-test-selection-dropdown-trigger]');
    await waitFor('[data-test-boxel-menu-item-text="Select All"]');
    await click('[data-test-boxel-menu-item-text="Select All"]');
    await click('[data-test-card-chooser-go-button]');
    let ids = (await chosen) ?? [];
    assert.true(
      ids.includes(`${testRealmURL}Fine/broken`),
      'the recent card the list shows is picked',
    );
  });
});
