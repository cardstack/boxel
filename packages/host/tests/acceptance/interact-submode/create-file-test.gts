import { click, fillIn, waitFor, waitUntil } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import { baseRealm, Deferred, specRef } from '@cardstack/runtime-common';

import type FileUploadService from '@cardstack/host/services/file-upload';

import {
  setupLocalIndexing,
  setupRealmCacheTeardown,
  testRealmURL,
  setupOnSave,
  setupAcceptanceTestRealm,
  setRealmAuthNamesPolicy,
  SYSTEM_CARD_FIXTURE_CONTENTS,
  visitOperatorMode,
  setupAuthEndpoints,
  setupUserSubscription,
  type TestContextWithSave,
  withCachedRealmSetup,
  realmConfigCardJSON,
} from '../../helpers';
import { setupMockMatrix } from '../../helpers/mock-matrix';
import {
  setRecentCards,
  removeRecentCards,
} from '../../helpers/recent-files-cards';
import { setupApplicationTest } from '../../helpers/setup';

const userRealm = 'http://test-realm/user/apple-grove/';

const testRealmFiles: Record<string, any> = {
  'realm.json': realmConfigCardJSON({
    name: 'Test Workspace',
    iconURL: 'https://boxel-images.boxel.ai/icons/Letter-t.png',
  }),
  'pet.gts': `
    import { CardDef, Component } from "@cardstack/base/card-api";
    export default class Pet extends CardDef {
      static displayName = 'Pet';
      static embedded = class Embedded extends Component<typeof this> {
        <template>
          <span data-test-pet><@fields.cardTitle /></span>
        </template>
      }
    }
  `,
  'person.gts': `
    import { linksTo, field, CardDef } from "@cardstack/base/card-api";
    import Pet from "./pet";
    export class Person extends CardDef {
      static displayName = 'Person';
      @field pet = linksTo(Pet);
    }
  `,
  'author.gts': `
    import { Component, field, contains, StringField } from '@cardstack/base/card-api';
    import { Person } from './person';
    export class Author extends Person {
      static displayName = "Author";
      @field bio = contains(StringField);
    }
  `,
  'spec/person.json': {
    data: {
      type: 'card',
      attributes: {
        cardTitle: 'Person',
        cardDescription: 'Spec for Person',
        specType: 'card',
        ref: { module: `../person`, name: 'Person' },
      },
      meta: { adoptsFrom: specRef },
    },
  },
  'Pet/mango.json': {
    data: {
      attributes: { cardTitle: 'Mango' },
      meta: {
        adoptsFrom: {
          module: `../pet`,
          name: 'default',
        },
      },
    },
  },
  'Pet/van-gogh.json': {
    data: {
      attributes: { cardTitle: 'Van Gogh' },
      meta: {
        adoptsFrom: {
          module: `../pet`,
          name: 'default',
        },
      },
    },
  },
  'Person/hassan.json': {
    data: {
      attributes: { cardTitle: 'Hassan' },
      relationships: {
        pet: {
          links: {
            self: '../Pet/mango',
          },
        },
      },
      meta: {
        adoptsFrom: {
          module: `../person`,
          name: 'Person',
        },
      },
    },
  },
  'Author/hassan.json': {
    data: {
      attributes: { cardTitle: 'Hassan' },
      relationships: {
        pet: {
          links: {
            self: '../Pet/mango',
          },
        },
      },
      meta: {
        adoptsFrom: {
          module: `../author`,
          name: 'Author',
        },
      },
    },
  },
  'Author/tom.json': {
    data: {
      attributes: { cardTitle: 'Tom' },
      relationships: {
        pet: {
          links: {
            self: '../Pet/van-gogh',
          },
        },
      },
      meta: {
        adoptsFrom: {
          module: `../author`,
          name: 'Author',
        },
      },
    },
  },
};

const userRealmFiles: Record<string, any> = {
  'realm.json': realmConfigCardJSON({
    name: 'Apple Grove',
    iconURL: 'https://boxel-images.boxel.ai/icons/Letter-a.png',
  }),
  'plant.gts': `
    import { CardDef, field, contains, StringField } from '@cardstack/base/card-api';
    export class Plant extends CardDef {
      static displayName = "Plant";
      @field commonName = contains(StringField);
    }
  `,
  'garden.gts': `
    import { CardDef, field, linksToMany } from '@cardstack/base/card-api';
    import { Plant } from './plant';
    export class Garden extends CardDef {
      static displayName = "Garden";
      @field plants = linksToMany(Plant);
    }
  `,

  'Garden/edible-garden.json': {
    data: {
      attributes: {
        cardTitle: 'Edible Plant Garden',
      },
      relationships: {
        'plants.0': {
          links: {
            self: '../Plant/highbush-blueberry',
          },
        },
      },
      meta: {
        adoptsFrom: {
          module: `../garden`,
          name: 'Garden',
        },
      },
    },
  },
  'Plant/highbush-blueberry.json': {
    data: {
      attributes: {
        commonName: 'Highbush Blueberry',
      },
      meta: {
        adoptsFrom: {
          module: `../plant`,
          name: 'Plant',
        },
      },
    },
  },
};

module('Acceptance | interact submode | create-file tests', function (hooks) {
  setupApplicationTest(hooks);
  setupLocalIndexing(hooks);
  setupOnSave(hooks);
  setupRealmCacheTeardown(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [baseRealm.url, testRealmURL, userRealm],
  });
  let { setRealmPermissions, createAndJoinRoom } = mockMatrixUtils;

  hooks.beforeEach(async function () {
    let loader = getService('loader-service').loader;
    let cardsGrid: typeof import('@cardstack/base/cards-grid');
    cardsGrid = await loader.import('@cardstack/base/cards-grid');
    let { CardsGrid } = cardsGrid;

    await withCachedRealmSetup(async () => {
      await Promise.all([
        setupAcceptanceTestRealm({
          mockMatrixUtils,
          realmURL: testRealmURL,
          contents: {
            ...SYSTEM_CARD_FIXTURE_CONTENTS,
            'index.json': new CardsGrid(),
            ...testRealmFiles,
          },
        }),
        setupAcceptanceTestRealm({
          mockMatrixUtils,
          realmURL: userRealm,
          contents: {
            ...SYSTEM_CARD_FIXTURE_CONTENTS,
            'index.json': new CardsGrid(),
            ...userRealmFiles,
          },
        }),
      ]);
    });

    createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'room-test',
    });
    setupUserSubscription();
    setupAuthEndpoints();

    getService('network').mount(
      async (req: Request) => {
        // Some tests need a simulated creation failure
        if (req.url.includes('fetch-failure')) {
          throw new Error('A deliberate fetch error');
        }
        return null;
      },
      { prepend: true },
    );
  });

  hooks.beforeEach(async function () {
    setRealmPermissions({
      [baseRealm.url]: ['read'],
      [testRealmURL]: ['read', 'write'],
      [userRealm]: ['read', 'write'],
    });
  });

  const cardDataAttr = (
    cardId: string,
    operatorModeStackIndex: number,
    cardIndexInStack: number,
  ) =>
    `[data-test-operator-mode-stack="${operatorModeStackIndex}"] [data-test-stack-card-index="${cardIndexInStack}"][data-test-stack-card="${cardId}"]`;

  async function assertCardCreated(
    assert: Assert,
    cardTypeDisplayName: string,
    expectedRealmURL: string,
    operatorModeStackIndex: number,
    cardIndexInStack: number,
  ) {
    await click('[data-test-edit-button]'); // save card to see if it will error
    const card = `[data-test-operator-mode-stack="${operatorModeStackIndex}"] [data-test-stack-card-index="${cardIndexInStack}"]`;
    assert
      .dom(`${card} [data-test-boxel-card-header-title]`)
      .containsText(cardTypeDisplayName);

    let el = document.querySelector(card);
    if (!el) {
      throw new Error('Could not find stack item');
    }
    const cardId = el.getAttribute('data-test-stack-card');
    assert.ok(
      cardId?.startsWith(expectedRealmURL),
      'new card realm is correct',
    );
  }

  test('can trigger card catalog modal to create new instance', async function (assert) {
    await visitOperatorMode({
      submode: 'interact',
      stacks: [[{ id: `${testRealmURL}index`, format: 'isolated' }]],
    });
    assert.dom(`[data-test-stack-card="${testRealmURL}index"]`).exists();
    assert.dom(`[data-test-stack-card-index]`).exists({ count: 1 });

    await click('[data-test-new-file-button]');
    await click('[data-test-boxel-menu-item-text="Choose a card type..."]');
    await click(`[data-test-item-button="${testRealmURL}spec/person"]`);
    await click('[data-test-card-chooser-go-button]');
    await assertCardCreated(assert, 'Person', testRealmURL, 0, 1);
    assert.dom(`[data-test-stack-card-index]`).exists({ count: 2 });
  });

  test('can trigger card catalog modal to create new instance (multiple stacks)', async function (assert) {
    await visitOperatorMode({
      submode: 'interact',
      stacks: [
        [
          { id: `${userRealm}index`, format: 'isolated' },
          { id: `${userRealm}Plant/highbush-blueberry`, format: 'isolated' },
        ],
        [
          { id: `${testRealmURL}index`, format: 'isolated' },
          { id: `${userRealm}Garden/edible-garden`, format: 'isolated' },
        ],
      ],
    });
    assert.dom(cardDataAttr(`${userRealm}index`, 0, 0)).exists();
    assert
      .dom(cardDataAttr(`${userRealm}Plant/highbush-blueberry`, 0, 1))
      .exists();
    assert.dom(cardDataAttr(`${testRealmURL}index`, 1, 0)).exists();
    assert.dom(cardDataAttr(`${userRealm}Garden/edible-garden`, 1, 1)).exists();
    assert
      .dom('[data-test-operator-mode-stack="1"] [data-test-stack-card-index]')
      .exists({ count: 2 });

    await click('[data-test-new-file-button]');
    await click('[data-test-boxel-menu-item-text="Choose a card type..."]');
    await click(`[data-test-item-button="${testRealmURL}spec/person"]`);
    await click('[data-test-card-chooser-go-button]');
    await assertCardCreated(assert, 'Person', testRealmURL, 1, 2);
    assert
      .dom('[data-test-operator-mode-stack="1"] [data-test-stack-card-index]')
      .exists({ count: 3 });
  });

  test('can switch to code-submode with new-file dropdown open', async function (assert) {
    await visitOperatorMode({
      submode: 'interact',
      stacks: [[{ id: `${testRealmURL}index`, format: 'isolated' }]],
    });
    assert.dom('[data-test-interact-submode]').exists();

    await click('[data-test-new-file-button]');
    await click('[data-test-boxel-menu-item-text="Open Code Mode"]');
    assert.dom('[data-test-code-submode]').exists();
    assert.dom('[data-test-interact-submode]').doesNotExist();
    assert
      .dom('[data-test-new-file-dropdown-menu]')
      .exists('New File dropdown menu is open');
  });

  test('can create instance from available recent card types', async function (assert) {
    removeRecentCards();
    setRecentCards([
      [`${testRealmURL}Pet/mango`],
      [`${testRealmURL}Pet/van-gogh`],
      [`${testRealmURL}Person/hassan`],
      [`${testRealmURL}Author/tom`],
      [`${testRealmURL}Author/hassan`],
      [`${testRealmURL}index`],
      [`${baseRealm.url}index`],
      [`${userRealm}index`],
    ]);
    await visitOperatorMode({
      submode: 'interact',
      stacks: [[{ id: `${testRealmURL}index`, format: 'isolated' }]],
    });
    await click('[data-test-new-file-button]');
    assert.dom('[data-test-boxel-menu-item]').exists({ count: 5 });
    assert
      .dom(
        '[data-test-boxel-menu-item]:nth-of-type(1) [data-test-boxel-menu-item-text="Author"]',
      )
      .exists();
    assert
      .dom(
        '[data-test-boxel-menu-item]:nth-of-type(2) [data-test-boxel-menu-item-text="Person"]',
      )
      .exists();
    assert
      .dom('[data-test-boxel-menu-item-text="Pet"]')
      .doesNotExist('Only showing last 2 card types, skipping index cards');

    // new cards will be created in current realm (has write-permission)
    await click(`[data-test-boxel-menu-item-text="Author"]`);
    await assertCardCreated(assert, 'Author', testRealmURL, 0, 1);
    assert.dom(`[data-test-stack-card-index]`).exists({ count: 2 });

    await click('[data-test-new-file-button]');
    await click(`[data-test-boxel-menu-item-text="Author"]`); // create another Author card
    await assertCardCreated(assert, 'Author', testRealmURL, 0, 2);
    assert.dom(`[data-test-stack-card-index]`).exists({ count: 3 });
  });

  test<TestContextWithSave>('creates default-export instances under module directories', async function (assert) {
    removeRecentCards();
    setRecentCards([[`${testRealmURL}Pet/mango`]]);
    await visitOperatorMode({
      submode: 'interact',
      stacks: [[{ id: `${testRealmURL}index`, format: 'isolated' }]],
    });

    let savedPath: string | undefined;
    this.onSave((url) => {
      let href = url instanceof URL ? url.href : String(url);
      try {
        savedPath = new URL(href).pathname;
      } catch {
        savedPath = href;
      }
    });

    await click('[data-test-new-file-button]');
    await click(`[data-test-boxel-menu-item-text="Pet"]`);
    await assertCardCreated(assert, 'Pet', testRealmURL, 0, 1);

    await waitUntil(() => Boolean(savedPath));
    assert.true(
      savedPath?.includes('/Pet/'),
      'instance file path uses the module-derived directory name',
    );
    assert.false(
      savedPath?.includes('/default/'),
      'instance file path never falls back to a literal default directory',
    );
  });

  test('can create instance (with recent-card type from different realm - has permissions to both)', async function (assert) {
    removeRecentCards();
    setRecentCards([
      [`${userRealm}Plant/highbush-blueberry`],
      [`${userRealm}Garden/edible-garden`],
    ]);
    await visitOperatorMode({
      submode: 'interact',
      stacks: [[{ id: `${testRealmURL}index`, format: 'isolated' }]],
    });
    await click('[data-test-new-file-button]');
    // new cards will be created in test realm (has write-permission)
    assert.dom('[data-test-boxel-menu-item]').exists({ count: 5 });
    assert
      .dom(
        '[data-test-boxel-menu-item]:nth-of-type(1) [data-test-boxel-menu-item-text="Garden"]',
      )
      .exists();
    assert
      .dom(
        '[data-test-boxel-menu-item]:nth-of-type(2) [data-test-boxel-menu-item-text="Plant"]',
      )
      .exists();

    // new cards will be created in current realm (has write-permission)
    await click(`[data-test-boxel-menu-item-text="Garden"]`);
    await assertCardCreated(assert, 'Garden', testRealmURL, 0, 1);
    assert.dom(`[data-test-stack-card-index]`).exists({ count: 2 });

    await click('[data-test-new-file-button]');
    await click(`[data-test-boxel-menu-item-text="Plant"]`);
    await assertCardCreated(assert, 'Plant', testRealmURL, 0, 2);
    assert.dom(`[data-test-stack-card-index]`).exists({ count: 3 });
  });

  test('can create local instance in stack (in readonly remote realm, card-def from readonly realm)', async function (assert) {
    removeRecentCards();
    setRecentCards([
      // Any base realm instance whose type is not Spec, so the menu offers two
      // distinct types from a realm the user cannot write to.
      [`${baseRealm.url}welcome-to-boxel`],
      [`${baseRealm.url}cards/skill`], // spec instance
      [`${baseRealm.url}index`],
    ]);
    await visitOperatorMode({
      submode: 'interact',
      stacks: [[{ id: `${baseRealm.url}index`, format: 'isolated' }]],
    });
    await click('[data-test-new-file-button]');
    assert.dom('[data-test-boxel-menu-item]').exists({ count: 5 });
    assert
      .dom(
        '[data-test-boxel-menu-item]:nth-of-type(1) [data-test-boxel-menu-item-text="Spec"]',
      )
      .exists();
    assert.dom('[data-test-boxel-menu-item-text="WelcomeToBoxel"]').exists();

    // new cards will be created in default writable user realm (does not have write-permission to base)
    await click(`[data-test-boxel-menu-item-text="Spec"]`);
    await assertCardCreated(assert, 'Spec', userRealm, 0, 1);
    assert.dom(`[data-test-stack-card-index]`).exists({ count: 2 });

    await click('[data-test-new-file-button]');
    await click(`[data-test-boxel-menu-item-text="WelcomeToBoxel"]`);
    await assertCardCreated(assert, 'WelcomeToBoxel', userRealm, 0, 2);
    assert.dom(`[data-test-stack-card-index]`).exists({ count: 3 });
  });

  test('can create local instance in stack (in readonly remote realm, card-def from local realm)', async function (assert) {
    removeRecentCards();
    setRecentCards([
      [`${testRealmURL}Author/tom`],
      [`${userRealm}Garden/edible-garden`],
    ]);
    await visitOperatorMode({
      submode: 'interact',
      stacks: [
        [
          { id: `${testRealmURL}index`, format: 'isolated' },
          { id: `${userRealm}Garden/edible-garden`, format: 'isolated' },
        ],
        [
          { id: `${baseRealm.url}index`, format: 'isolated' },
          { id: `${testRealmURL}Author/tom`, format: 'isolated' },
        ],
      ],
    });
    await click('[data-test-new-file-button]');
    assert.dom('[data-test-boxel-menu-item]').exists({ count: 5 });
    // opening the stacks records their top cards, the right-most most recent
    assert
      .dom(
        '[data-test-boxel-menu-item]:nth-of-type(1) [data-test-boxel-menu-item-text="Author"]',
      )
      .exists();
    assert
      .dom(
        '[data-test-boxel-menu-item]:nth-of-type(2) [data-test-boxel-menu-item-text="Garden"]',
      )
      .exists();

    // expecting new cards to be created in default user writable realm, in the right-most stack
    await click(`[data-test-boxel-menu-item-text="Garden"]`);
    await assertCardCreated(assert, 'Garden', userRealm, 1, 2);
    assert
      .dom(`[data-test-operator-mode-stack="1"] [data-test-stack-card-index]`)
      .exists({ count: 3 });

    await click('[data-test-new-file-button]');
    await click(`[data-test-boxel-menu-item-text="Author"]`);
    await assertCardCreated(assert, 'Author', userRealm, 1, 3);
    assert
      .dom(`[data-test-operator-mode-stack="1"] [data-test-stack-card-index]`)
      .exists({ count: 4 });
    assert
      .dom(`[data-test-operator-mode-stack="0"] [data-test-stack-card-index]`)
      .exists({ count: 2 });
  });

  test('can upload a file via the New menu', async function (assert) {
    await visitOperatorMode({
      submode: 'interact',
      stacks: [[{ id: `${testRealmURL}index`, format: 'isolated' }]],
    });
    await click('[data-test-new-file-button]');

    let fileUpload = getService('file-upload') as FileUploadService;
    fileUpload.__queueLocalFileBatchForTesting([
      new File(['hello upload'], 'uploaded-in-interact.txt', {
        type: 'text/plain',
      }),
    ]);

    await click('[data-test-boxel-menu-item-text="Upload File…"]');

    await waitFor(
      `[data-test-stack-card="${testRealmURL}uploaded-in-interact.txt"]`,
      { timeout: 10000 },
    );
    assert
      .dom(`[data-test-stack-card="${testRealmURL}uploaded-in-interact.txt"]`)
      .exists('uploaded file opened on the stack');
    assert.dom(`[data-test-stack-card-index]`).exists({ count: 2 });
  });

  test('uploading multiple files opens the first uploaded file', async function (assert) {
    await visitOperatorMode({
      submode: 'interact',
      stacks: [[{ id: `${testRealmURL}index`, format: 'isolated' }]],
    });
    await click('[data-test-new-file-button]');

    let fileUpload = getService('file-upload') as FileUploadService;
    fileUpload.__queueLocalFileBatchForTesting([
      new File(['file one'], 'interact-multi-first.txt', {
        type: 'text/plain',
      }),
      new File(['file two'], 'interact-multi-second.txt', {
        type: 'text/plain',
      }),
    ]);

    await click('[data-test-boxel-menu-item-text="Upload File…"]');

    await waitUntil(() => fileUpload.activeUploads.length === 0, {
      timeout: 20000,
      timeoutMessage: 'uploads did not all complete',
    });

    await waitFor(
      `[data-test-stack-card="${testRealmURL}interact-multi-first.txt"]`,
      { timeout: 10000 },
    );
    assert
      .dom(`[data-test-stack-card="${testRealmURL}interact-multi-first.txt"]`)
      .exists('first uploaded file opened on the stack');
    assert.dom(`[data-test-stack-card-index]`).exists({ count: 2 });

    // The second file never opens on the stack, and a settled upload task is
    // removed from `activeUploads` whether it succeeded or failed — so the
    // realm itself is the only place its upload can be verified.
    let second = await getService('card-service').getSource(
      new URL(`${testRealmURL}interact-multi-second.txt`),
    );
    assert.strictEqual(
      second.status,
      200,
      'second uploaded file is served by the realm',
    );
    assert.strictEqual(
      second.content,
      'file two',
      'second uploaded file holds its content',
    );
  });

  test('uploads land in the default writable realm when the current realm is read-only', async function (assert) {
    await visitOperatorMode({
      submode: 'interact',
      stacks: [[{ id: `${baseRealm.url}index`, format: 'isolated' }]],
    });
    await click('[data-test-new-file-button]');

    let fileUpload = getService('file-upload') as FileUploadService;
    fileUpload.__queueLocalFileBatchForTesting([
      new File(['read-only realm upload'], 'interact-readonly-upload.txt', {
        type: 'text/plain',
      }),
    ]);

    await click('[data-test-boxel-menu-item-text="Upload File…"]');

    await waitFor(
      `[data-test-stack-card="${userRealm}interact-readonly-upload.txt"]`,
      { timeout: 10000 },
    );
    assert
      .dom(`[data-test-stack-card="${userRealm}interact-readonly-upload.txt"]`)
      .exists('uploaded file landed in the writable realm');
  });

  test('cancelling upload file picker does not cause errors', async function (assert) {
    await visitOperatorMode({
      submode: 'interact',
      stacks: [[{ id: `${testRealmURL}index`, format: 'isolated' }]],
    });
    await click('[data-test-new-file-button]');

    let fileUpload = getService('file-upload') as FileUploadService;
    // Simulate cancelling the native file picker - empty batch
    fileUpload.__queueLocalFileBatchForTesting([]);

    await click('[data-test-boxel-menu-item-text="Upload File…"]');

    assert.dom(`[data-test-stack-card-index]`).exists({ count: 1 });
    assert
      .dom(`[data-test-stack-card="${testRealmURL}index"]`)
      .exists('stack still shows the original card');
  });

  module(
    'a realm whose policy grants creates in some directories',
    function (hooks) {
      // The test realms judge no request by permissions, so the realm's answers
      // about creating a card are given here as a policy granting a create of
      // any type under each of `granted` would give them to a caller who may
      // read the realm. A path that doesn't end in `/` names one file, so no
      // create is aimed at it. Empty grants creates nowhere. `updateGranted`
      // grants updates to cards under each of its directories the same way.
      let granted: string[];
      let updateGranted: string[];

      hooks.beforeEach(function () {
        granted = ['blog/'];
        updateGranted = [];
        setRealmPermissions({
          [baseRealm.url]: ['read'],
          [testRealmURL]: ['read'],
          [userRealm]: ['read', 'write'],
        });
        getService('network').mount(
          async (req: Request) => {
            if (
              req.method !== 'POST' ||
              req.url !== `${testRealmURL}_capabilities`
            ) {
              return null;
            }
            let body = (await req.json()) as {
              checks?: {
                operation: string;
                target: unknown;
                directory?: string;
              }[];
              grantedPaths?: { operation: string }[];
            };
            return new Response(
              JSON.stringify({
                checks: (body.checks ?? []).map((check) => ({
                  ...check,
                  allowed:
                    check.operation === 'update'
                      ? typeof check.target === 'string' &&
                        updateGranted.some((path) =>
                          (check.target as string).startsWith(
                            `${testRealmURL}${path}`,
                          ),
                        )
                      : check.operation === 'create' &&
                        granted.some(
                          (path) =>
                            path.endsWith('/') &&
                            (check.directory ?? '').startsWith(path),
                        ),
                })),
                grantedPaths: (body.grantedPaths ?? []).map((question) => ({
                  ...question,
                  paths: granted.length ? granted : 'none',
                })),
              }),
              { headers: { 'content-type': 'application/json' } },
            );
          },
          { prepend: true },
        );
      });

      test('the New menu creates a card in a granted directory, and nowhere the grant does not reach', async function (assert) {
        await visitOperatorMode({
          submode: 'interact',
          stacks: [[{ id: `${testRealmURL}index`, format: 'isolated' }]],
        });
        await click('[data-test-new-file-button]');
        await click('[data-test-boxel-menu-item-text="Choose a card type..."]');
        await click(`[data-test-item-button="${testRealmURL}spec/person"]`);
        await click('[data-test-card-chooser-go-button]');

        await waitFor('[data-test-create-file-modal][data-test-ready]');
        assert
          .dom(
            '[data-test-create-file-modal] [data-test-realm-dropdown-trigger]',
          )
          .containsText(
            'Test Workspace',
            'it creates in the realm being viewed',
          );
        assert
          .dom('[data-test-directory-input]')
          .hasValue('blog/', 'it opens in the directory the grant names');
        assert.dom('[data-test-granted-directory="blog/"]').exists();
        await waitUntil(
          () =>
            !document
              .querySelector('[data-test-create-card-instance]')
              ?.hasAttribute('disabled'),
        );

        await fillIn('[data-test-directory-input]', 'drafts');
        await waitFor(
          '[data-test-directory-field] [data-test-boxel-input-error-message]',
        );
        assert
          .dom('[data-test-directory-field]')
          .containsText("You can't create this card in this directory.");
        assert.dom('[data-test-create-card-instance]').isDisabled();

        await click('[data-test-granted-directory="blog/"]');
        await waitUntil(
          () =>
            !document
              .querySelector('[data-test-create-card-instance]')
              ?.hasAttribute('disabled'),
        );
        await click('[data-test-create-card-instance]');

        await waitFor('[data-test-stack-card-index="1"]');
        let id = document
          .querySelector('[data-test-stack-card-index="1"]')
          ?.getAttribute('data-test-stack-card');
        assert.true(
          id?.startsWith(`${testRealmURL}blog/Person/`),
          `the card is stored under blog/: ${id}`,
        );
        assert
          .dom(
            `[data-test-stack-card-index="1"] [data-test-card-format="isolated"]`,
          )
          .exists(
            'it opens to read, since no grant lets the user save edits to it',
          );
        assert
          .dom('[data-test-stack-card-index="1"] [data-test-edit-button]')
          .doesNotExist('and offers no way to edit it');
      });

      test<TestContextWithSave>('a card created where an update grant also reaches opens to edit, and its edits are saved', async function (assert) {
        updateGranted = ['blog/'];
        setRealmAuthNamesPolicy(testRealmURL, true);
        let saved = new Deferred<string | undefined>();
        this.onSave((url, json) => {
          if (typeof json === 'string' || !url.href.includes('/blog/')) {
            return;
          }
          let name = json.data.attributes?.cardInfo?.name;
          if (name) {
            saved.fulfill(name);
          }
        });
        await visitOperatorMode({
          submode: 'interact',
          stacks: [[{ id: `${testRealmURL}index`, format: 'isolated' }]],
        });
        await click('[data-test-new-file-button]');
        await click('[data-test-boxel-menu-item-text="Choose a card type..."]');
        await click(`[data-test-item-button="${testRealmURL}spec/person"]`);
        await click('[data-test-card-chooser-go-button]');
        await waitFor('[data-test-create-file-modal][data-test-ready]');
        await waitUntil(
          () =>
            !document
              .querySelector('[data-test-create-card-instance]')
              ?.hasAttribute('disabled'),
        );
        await click('[data-test-create-card-instance]');

        await waitFor(
          '[data-test-stack-card-index="1"] [data-test-card-format="edit"]',
        );
        await fillIn(
          '[data-test-stack-card-index="1"] [data-test-field="cardInfo-name"] input',
          'Hello from a grant',
        );
        assert.strictEqual(
          await saved.promise,
          'Hello from a grant',
          'the edit is saved to the realm',
        );
      });

      for (let [where, paths] of [
        ['no grant', []],
        ['only a grant on one file', ['blog/welcome.json']],
      ] as const) {
        test(`where ${where} lets the user create, the New menu creates in a realm they may write, as before`, async function (assert) {
          granted = [...paths];
          await visitOperatorMode({
            submode: 'interact',
            stacks: [[{ id: `${testRealmURL}index`, format: 'isolated' }]],
          });
          await click('[data-test-new-file-button]');
          await click(
            '[data-test-boxel-menu-item-text="Choose a card type..."]',
          );
          await click(`[data-test-item-button="${testRealmURL}spec/person"]`);
          await click('[data-test-card-chooser-go-button]');

          assert
            .dom('[data-test-create-file-modal][data-test-ready]')
            .doesNotExist();
          await assertCardCreated(assert, 'Person', userRealm, 0, 1);
        });
      }
    },
  );
});
