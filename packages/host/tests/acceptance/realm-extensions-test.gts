import {
  click,
  findAll,
  settled,
  triggerEvent,
  waitFor,
  waitUntil,
} from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import { getMenuItems, type Realm } from '@cardstack/runtime-common';

import {
  realmConfigCardJSON,
  setupAcceptanceTestRealm,
  setupAuthEndpoints,
  setupLocalIndexing,
  setupRealmCacheTeardown,
  setupUserSubscription,
  SYSTEM_CARD_FIXTURE_CONTENTS,
  testRealmURL,
  visitOperatorMode,
  withCachedRealmSetup,
} from '../helpers';
import { setupMockMatrix } from '../helpers/mock-matrix';
import { setupApplicationTest } from '../helpers/setup';

module('Acceptance | realm extensions', function (hooks) {
  let realm: Realm;

  setupApplicationTest(hooks);
  setupLocalIndexing(hooks);
  setupRealmCacheTeardown(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL],
  });

  const roadmapId = `${testRealmURL}roadmap`;
  const launchId = `${testRealmURL}launch`;
  const notesId = `${testRealmURL}notes.txt`;

  hooks.beforeEach(async function () {
    mockMatrixUtils.createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'room-test',
    });
    setupUserSubscription();
    setupAuthEndpoints();

    ({ realm } = await withCachedRealmSetup(async () =>
      setupAcceptanceTestRealm({
        mockMatrixUtils,
        contents: {
          ...SYSTEM_CARD_FIXTURE_CONTENTS,
          'realm.json': realmConfigCardJSON({
            name: 'Extended Realm',
            realmExtensionModules: [
              // Relative to realm.json, and not a card.
              { module: './menu-extension', name: 'MenuExtension' },
              { module: './throwing-extension', name: 'ThrowingExtension' },
              { module: './malformed-extension', name: 'MalformedExtension' },
            ],
          }),
          'menu-extension.gts': `
            export class MenuExtension {
              static provideMenuItems(card, params) {
                if (params.menuContext !== 'interact') {
                  return [];
                }
                return [{ label: 'Realm Extension Item', action: () => {} }];
              }
              static provideFileMenuItems(file, params) {
                return [{ label: 'Realm File Item', action: () => {} }];
              }
            }
          `,
          'throwing-extension.gts': `
            export class ThrowingExtension {
              static provideMenuItems() {
                throw new Error('this extension is broken');
              }
              static provideFileMenuItems() {
                throw new Error('this extension is broken');
              }
            }
          `,
          'malformed-extension.gts': `
            export class MalformedExtension {
              static provideMenuItems() {
                return [
                  { label: 'Well-formed Item', action: () => {} },
                  {
                    label: 'Item With Mistyped Fields',
                    action: () => {},
                    icon: 'star',
                    disabled: 'yes',
                  },
                  {
                    label: 'Item With A Throwing Getter',
                    get action() {
                      throw new Error('this getter is broken');
                    },
                  },
                  { label: 7, action: () => {} },
                  { label: 'Item Without An Action' },
                  null,
                  'Not An Item',
                ];
              }
            }
          `,
          'notes.txt': 'Some notes.',
          'project.gts': `
            import { CardDef, field, linksTo } from '@cardstack/base/card-api';
            export class Project extends CardDef {
              static displayName = 'Project';
              @field roadmap = linksTo(CardDef);
            }
          `,
          'launch.json': {
            data: {
              attributes: { cardInfo: { name: 'Launch' } },
              relationships: {
                roadmap: { links: { self: './roadmap' } },
              },
              meta: {
                adoptsFrom: { module: './project', name: 'Project' },
              },
            },
          },
          'roadmap.json': {
            data: {
              attributes: { cardInfo: { name: 'Roadmap' } },
              meta: {
                adoptsFrom: {
                  module: '@cardstack/base/card-api',
                  name: 'CardDef',
                },
              },
            },
          },
        },
      }),
    ));
  });

  function menuLabels() {
    return findAll('[data-test-boxel-menu-item-text]').map((el) =>
      el.getAttribute('data-test-boxel-menu-item-text'),
    );
  }

  async function openRoadmapMenu() {
    await click(
      `[data-test-stack-card="${roadmapId}"] [data-test-more-options-button]`,
    );
  }

  test("a card's menu has its realm's extension items, after the card's own items and before Delete", async function (assert) {
    await visitOperatorMode({
      stacks: [[{ id: roadmapId, format: 'isolated' }]],
    });
    await openRoadmapMenu();
    await waitFor('[data-test-boxel-menu-item-text="Well-formed Item"]');

    let labels = menuLabels();
    let deleteIndex = labels.indexOf('Delete');
    assert.deepEqual(
      labels.slice(deleteIndex - 3, deleteIndex + 1),
      [
        'Realm Extension Item',
        'Well-formed Item',
        'Item With Mistyped Fields',
        'Delete',
      ],
      labels.join(', '),
    );
  });

  test('a hook that throws or returns entries that are not menu items costs only those entries', async function (assert) {
    await visitOperatorMode({
      stacks: [[{ id: roadmapId, format: 'isolated' }]],
    });
    await openRoadmapMenu();
    await waitFor('[data-test-boxel-menu-item-text="Well-formed Item"]');

    let labels = menuLabels();
    assert.true(labels.includes('Realm Extension Item'), labels.join(', '));
    assert.true(labels.includes('Copy Card URL'), labels.join(', '));
    assert.true(
      labels.includes('Item With Mistyped Fields'),
      'an item keeps its label when another field has the wrong type',
    );
    assert
      .dom('[data-test-boxel-menu-item-text="Item With Mistyped Fields"]')
      .isNotDisabled('a disabled flag that is not a boolean is dropped');
    assert.false(labels.includes('Item Without An Action'), labels.join(', '));
    assert.false(
      labels.includes('Item With A Throwing Getter'),
      labels.join(', '),
    );
    assert.false(labels.includes('Not An Item'), labels.join(', '));
    assert.false(labels.includes('7'), labels.join(', '));
  });

  test("a linked card's overlay menu has its realm's extension items", async function (assert) {
    await visitOperatorMode({
      stacks: [[{ id: launchId, format: 'isolated' }]],
    });
    await triggerEvent(
      `[data-test-stack-card="${launchId}"] [data-test-card="${roadmapId}"][data-test-field-component-card]`,
      'mouseenter',
    );
    await click(
      `[data-test-overlay-card="${roadmapId}"] [data-test-overlay-more-options]`,
    );
    await waitFor('[data-test-boxel-menu-item-text="Realm Extension Item"]');

    let labels = menuLabels();
    assert.true(labels.includes('Well-formed Item'), labels.join(', '));
    assert.false(labels.includes('Realm File Item'), labels.join(', '));
  });

  test("a file's menu has the items of its realm's file hooks, and no card hook's", async function (assert) {
    await visitOperatorMode({
      stacks: [[{ id: notesId, format: 'isolated', type: 'file' }]],
    });
    await click(
      `[data-test-stack-card="${notesId}"] [data-test-more-options-button]`,
    );
    await waitFor('[data-test-boxel-menu-item-text="Realm File Item"]');

    let labels = menuLabels();
    assert.false(labels.includes('Realm Extension Item'), labels.join(', '));
    assert.false(labels.includes('Well-formed Item'), labels.join(', '));
  });

  test('a card that has no id yet gets no extension items', async function (assert) {
    await visitOperatorMode({
      stacks: [[{ id: roadmapId, format: 'isolated' }]],
    });
    // Opening a menu in the realm loads its extensions.
    await openRoadmapMenu();
    await waitFor('[data-test-boxel-menu-item-text="Well-formed Item"]');

    let loader = getService('loader-service').loader;
    let cardApi: typeof import('@cardstack/base/card-api') =
      await loader.import('@cardstack/base/card-api');
    let card = new cardApi.CardDef();
    // A realm alone must not be enough.
    (card as any)[cardApi.meta] = { realmURL: testRealmURL };
    let params = {
      canEdit: true,
      cardCrudFunctions: {},
      menuContext: 'interact' as const,
      toolContext: {} as never,
    };

    let labels = getService('realm-extensions')
      .menuItems(card, params)
      .map((item) => item.label);
    assert.deepEqual(
      labels,
      card[getMenuItems](params).map((item) => item.label),
      labels.join(', '),
    );
  });

  test("removing a realm's extensions from its realm.json takes their items out of menus without a reload", async function (assert) {
    await visitOperatorMode({
      stacks: [[{ id: roadmapId, format: 'isolated' }]],
    });
    await openRoadmapMenu();
    await waitFor('[data-test-boxel-menu-item-text="Realm Extension Item"]');
    // Close the menu.
    await openRoadmapMenu();

    await realm.write(
      'realm.json',
      realmConfigCardJSON({ name: 'Extended Realm' }),
    );
    let realmService = getService('realm');
    await waitUntil(
      () => realmService.info(roadmapId).realmExtensionModules === null,
      { timeoutMessage: 'the realm info kept its extensions' },
    );
    await settled();

    await openRoadmapMenu();
    await waitFor('[data-test-boxel-menu-item-text="Delete"]');
    let labels = menuLabels();
    assert.false(labels.includes('Realm Extension Item'), labels.join(', '));
    assert.false(labels.includes('Well-formed Item'), labels.join(', '));
  });
});
