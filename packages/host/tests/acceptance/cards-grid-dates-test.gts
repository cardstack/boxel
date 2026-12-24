import {
  click,
  findAll,
  focus,
  triggerEvent,
  triggerKeyEvent,
  waitUntil,
} from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import type { Realm } from '@cardstack/runtime-common';

import {
  setupLocalIndexing,
  setupAcceptanceTestRealm,
  testRealmURL,
  setupAuthEndpoints,
  setupUserSubscription,
  SYSTEM_CARD_FIXTURE_CONTENTS,
  visitOperatorMode,
  realmConfigCardJSON,
} from '../helpers';
import { setupMockMatrix } from '../helpers/mock-matrix';
import { setupApplicationTest } from '../helpers/setup';

const GRID_ITEM = '[data-test-cards-grid-cards] [data-test-cards-grid-item]';
const CARD_DATE = `${GRID_ITEM} [data-test-card-date]`;
const PET_COUNT = 3;
const NEWEST_PET = `${testRealmURL}Pet/4`;

module('Acceptance | cards grid | header controls', function (hooks) {
  setupApplicationTest(hooks);
  setupLocalIndexing(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL],
  });

  let { createAndJoinRoom } = mockMatrixUtils;
  let realm: Realm;

  hooks.beforeEach(async function () {
    createAndJoinRoom({ sender: '@testuser:localhost', name: 'room-test' });
    setupUserSubscription();
    setupAuthEndpoints();

    let loader = getService('loader-service').loader;
    let { field, contains, CardDef } = await loader.import<
      typeof import('@cardstack/base/card-api')
    >('@cardstack/base/card-api');
    let { default: StringField } = await loader.import<
      typeof import('@cardstack/base/string')
    >('@cardstack/base/string');
    let { CardsGrid } = await loader.import<
      typeof import('@cardstack/base/cards-grid')
    >('@cardstack/base/cards-grid');

    class Pet extends CardDef {
      static displayName = 'Pet';
      @field cardTitle = contains(StringField);
    }

    let pets: Record<string, InstanceType<typeof Pet>> = {};
    for (let i = 1; i <= PET_COUNT; i++) {
      pets[`Pet/${i}.json`] = new Pet({ cardTitle: `Pet ${i}` });
    }

    ({ realm } = await setupAcceptanceTestRealm({
      mockMatrixUtils,
      contents: {
        ...SYSTEM_CARD_FIXTURE_CONTENTS,
        'realm.json': realmConfigCardJSON({ name: 'Test Realm' }),
        'pet.gts': { Pet },
        'index.json': new CardsGrid(),
        ...pets,
      },
    }));
  });

  async function sortBy(label: string) {
    await click('[data-test-sort-dropdown-trigger]');
    await click(`[data-test-boxel-menu-item-text="${label}"]`);
  }

  test('a date sort captions each card with its date, newest first, and A-Z shows none', async function (assert) {
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}index`, format: 'isolated' }]],
    });
    await click('[data-test-boxel-filter-list-button="Pet"]');
    await waitUntil(() => findAll(GRID_ITEM).length === PET_COUNT);
    assert.dom(CARD_DATE).doesNotExist('A-Z shows no dates');

    // The seeded pets share one fixture mtime; each later write advances it,
    // so this pet is the newest by both dates.
    await realm.write(
      'Pet/4.json',
      JSON.stringify({
        data: {
          type: 'card',
          attributes: { cardTitle: 'Pet 4' },
          meta: { adoptsFrom: { module: '../pet', name: 'Pet' } },
        },
      }),
    );
    await waitUntil(() => findAll(GRID_ITEM).length === PET_COUNT + 1);

    await sortBy('Last Updated · Newest first');
    await waitUntil(() => findAll(CARD_DATE).length === PET_COUNT + 1);
    assert
      .dom(GRID_ITEM)
      .hasAttribute(
        'data-test-cards-grid-item',
        NEWEST_PET,
        'the newest card comes first',
      );
    let stamps = findAll(CARD_DATE).map((el) =>
      Date.parse(el.getAttribute('datetime') ?? ''),
    );
    assert.deepEqual(
      stamps,
      [...stamps].sort((a, b) => b - a),
      'the captions run newest first, in reading order',
    );
    assert
      .dom(CARD_DATE)
      .hasText(/^Today, /, 'a card updated today names the day and the time');

    const OPEN_TIP = '[data-test-pretui-tooltip-bubble][data-open]';
    await triggerEvent(`${GRID_ITEM} [data-test-pretui-tooltip]`, 'mouseenter');
    assert.dom(OPEN_TIP).doesNotExist('hovering a card shows no tooltip');

    await triggerEvent(`${GRID_ITEM} [data-test-card-date-tip]`, 'mouseenter');
    assert
      .dom(OPEN_TIP)
      .hasText(/^Updated /, 'hovering the date shows the exact date');
    await triggerEvent(`${GRID_ITEM} [data-test-card-date-tip]`, 'mouseleave');
    assert.dom(OPEN_TIP).doesNotExist('leaving the date hides it');

    await focus(`${GRID_ITEM} [role="button"]`);
    assert
      .dom('[data-test-pretui-tooltip-bubble][data-open]')
      .hasText(/^Updated /, 'keyboard focus on the card shows the exact date');

    await sortBy('A-Z');
    await waitUntil(() => findAll(CARD_DATE).length === 0);
    assert.dom(CARD_DATE).doesNotExist('switching back to A-Z drops the dates');

    await triggerKeyEvent(
      `[data-test-cards-grid-item="${NEWEST_PET}"] [role="button"]`,
      'keydown',
      'Enter',
    );
    await waitUntil(() =>
      document.querySelector(`[data-test-stack-card="${NEWEST_PET}"]`),
    );
    assert
      .dom(`[data-test-stack-card="${NEWEST_PET}"]`)
      .exists('Enter on a focused card opens it');
  });

  test('picking a view in the header switches the list to it', async function (assert) {
    const VIEW = '[data-test-cards-grid-header] [data-test-pretui-segmented]';
    const LIST = '[data-test-cards-grid-cards] .boxel-card-list';
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}index`, format: 'isolated' }]],
    });
    await click('[data-test-boxel-filter-list-button="Pet"]');
    await waitUntil(() => findAll(GRID_ITEM).length === PET_COUNT);

    assert
      .dom(VIEW)
      .hasAria('label', 'View as', 'the view picker is named for its job');
    assert
      .dom(`${VIEW} [data-test-pretui-segmented-option="grid"]`)
      .isChecked('the grid view is picked by default');
    assert.dom(LIST).hasClass('grid-view');

    await click(`${VIEW} [data-test-pretui-segmented-option="strip"]`);
    assert
      .dom(`${VIEW} [data-test-pretui-segmented-option="strip"]`)
      .isChecked('the strip view is picked');
    assert.dom(LIST).hasClass('strip-view', 'the list shows the strip view');
  });
});
