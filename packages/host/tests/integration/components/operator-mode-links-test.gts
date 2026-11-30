import {
  waitFor,
  waitUntil,
  click,
  doubleClick,
  fillIn,
  triggerEvent,
  triggerKeyEvent,
} from '@ember/test-helpers';

import GlimmerComponent from '@glimmer/component';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import OperatorMode from '@cardstack/host/components/operator-mode/container';

import { testRealmURL } from '../../helpers';
import { renderComponent } from '../../helpers/render-component';

import { setupOperatorModeTests } from './operator-mode/setup';

import type { TestContextWithSave } from '../../helpers';

module('Integration | operator-mode | links', function (hooks) {
  let ctx = setupOperatorModeTests(hooks);

  let noop = () => {};

  test('can choose a card for a linksTo field that has an existing value', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}BlogPost/1`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor(`[data-test-stack-card="${testRealmURL}BlogPost/1"]`);
    await click('[data-test-edit-button]');

    assert.dom('[data-test-field="authorBio"]').containsText('Alien Bob');
    assert.dom('[data-test-add-new="authorBio"]').doesNotExist();

    await click('[data-test-remove-card]');
    assert.dom('[data-test-add-new="authorBio"]').exists();
    await click('[data-test-add-new="authorBio"]');
    await waitFor(`[data-test-card-chooser-modal]`);
    await waitFor(`[data-test-item-button="${testRealmURL}Author/2"]`);
    await click(`[data-test-item-button="${testRealmURL}Author/2"]`);
    assert
      .dom(
        `[data-test-item-button="${testRealmURL}Author/2"][data-test-item-button-selected]`,
      )
      .exists();

    await waitUntil(
      () =>
        (
          document.querySelector(`[data-test-card-chooser-go-button]`) as
            | HTMLButtonElement
            | undefined
        )?.disabled === false,
    );
    await click('[data-test-card-chooser-go-button]');

    await waitFor(`.operator-mode [data-test-author="R2-D2"]`);
    assert.dom('[data-test-field="authorBio"]').containsText('R2-D2');
  });

  test('can choose a card for a linksTo field that has no existing value', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}BlogPost/2`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor(`[data-test-stack-card="${testRealmURL}BlogPost/2"]`);
    await click('[data-test-edit-button]');
    assert.dom('[data-test-add-new="authorBio"]').exists();

    await click('[data-test-add-new="authorBio"]');
    await waitFor(`[data-test-item-button="${testRealmURL}Author/2"]`);
    await click(`[data-test-item-button="${testRealmURL}Author/2"]`);
    await click('[data-test-card-chooser-go-button]');

    await waitUntil(() => !document.querySelector('[card-chooser-modal]'));
    assert.dom('[data-test-field="authorBio"]').containsText('R2-D2');

    await click('[data-test-edit-button]');
    await waitFor('.operator-mode [data-test-blog-post-isolated]');

    assert
      .dom('.operator-mode [data-test-blog-post-isolated]')
      .hasText('Beginnings by R2-D2');
  });

  test<TestContextWithSave>('can create a new card to populate a linksTo field', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}BlogPost/2`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    let savedCards = new Set<string>();
    this.onSave((url) => savedCards.add(url.href));

    await waitFor(`[data-test-stack-card="${testRealmURL}BlogPost/2"]`);
    await click('[data-test-edit-button]');
    assert.dom('[data-test-add-new="authorBio"]').exists();

    await click('[data-test-add-new="authorBio"]');
    await waitFor(`[data-test-card-chooser-modal]`);
    await click(`[data-test-item-button-create-new]`);
    await waitFor('[data-test-stack-card-index="1"]');

    assert
      .dom('[data-test-stack-card-index="1"] [data-test-field="firstName"]')
      .exists();
    await fillIn(
      '[data-test-stack-card-index="1"] [data-test-field="firstName"] [data-test-boxel-input]',
      'Alice',
    );

    let authorId = [...savedCards].find((k) => k.includes('Author'))!;
    await waitFor(
      `[data-test-stack-card-index="1"] [data-test-card="${authorId}"]`,
    );

    await click('[data-test-stack-card-index="1"] [data-test-close-button]');
    await waitFor('[data-test-stack-card-index="1"]', { count: 0 });
    assert.dom('[data-test-add-new="authorBio"]').doesNotExist();
    assert.dom('[data-test-field="authorBio"]').containsText('Alice');

    await click('[data-test-stack-card-index="0"] [data-test-edit-button]');
    assert.dom('[data-test-blog-post-isolated]').hasText('Beginnings by Alice');
  });

  test('can choose a card from a publicly readable realm to link to a card in the current realm', async function (assert) {
    ctx.setCardInOperatorModeState(
      `${testRealmURL}SpecCardLinker/spec-card-linker`,
    );
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor(
      `[data-test-stack-card="${testRealmURL}SpecCardLinker/spec-card-linker"]`,
    );
    await click('[data-test-edit-button]');
    assert.dom('[data-test-add-new="spec"]').exists();

    await click('[data-test-add-new="spec"]');
    await waitFor(
      `[data-test-item-button="${testRealmURL}fields/biginteger-field"]`,
    );
    await click(
      `[data-test-item-button="${testRealmURL}fields/biginteger-field"]`,
    );
    await click('[data-test-card-chooser-go-button]');

    await waitUntil(() => !document.querySelector('[card-chooser-modal]'));

    await click('[data-test-edit-button]');
    await waitFor('.operator-mode [data-test-spec-card-linker-isolated]');

    assert
      .dom('.operator-mode [data-test-spec-card-linker-isolated]')
      .hasText('The card is: Spec Card Linker Linked to: Bigint Field');
  });

  test('can remove the link for a linksTo field', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}BlogPost/1`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor(`[data-test-stack-card="${testRealmURL}BlogPost/1"]`);
    await click('[data-test-edit-button]');

    assert.dom('[data-test-field="authorBio"]').containsText('Alien Bob');
    await click('[data-test-field="authorBio"] [data-test-remove-card]');
    await click('[data-test-edit-button]');

    await waitFor('.operator-mode [data-test-blog-post-isolated]');
    assert
      .dom('.operator-mode [data-test-blog-post-isolated]')
      .hasText('Outer Space Journey by');
  });

  test('can add a card to a linksToMany field with existing values', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}Person/burcu`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor(`[data-test-stack-card="${testRealmURL}Person/burcu"]`);
    await click('[data-test-edit-button]');

    assert.dom('[data-test-field="friends"]').containsText('Jackie Woody');
    assert.dom('[data-test-field="friends"] [data-test-add-new]').exists();

    await click('[data-test-links-to-many="friends"] [data-test-add-new]');
    await waitFor(`[data-test-item-button="${testRealmURL}Pet/mango"]`);
    await click(`[data-test-item-button="${testRealmURL}Pet/mango"]`);
    await click('[data-test-card-chooser-go-button]');

    await waitUntil(() => !document.querySelector('[card-chooser-modal]'));
    assert
      .dom('[data-test-field="friends"]')
      .containsText('Jackie Woody Buzz Mango');
    assert
      .dom(
        '[data-test-links-to-many="friends"] [data-test-card-format="fitted"]',
      )
      .exists({ count: 4 });
  });

  test('can add a card to a linksTo field creating a loop', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}Friend/friend-b`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor(`[data-test-stack-card="${testRealmURL}Friend/friend-b"]`);
    await click('[data-test-edit-button]');
    assert.dom('[data-test-field="friend"] [data-test-add-new]').exists();

    await click('[data-test-field="friend"] [data-test-add-new]');

    await waitFor(`[data-test-item-button="${testRealmURL}Friend/friend-a"]`);
    await click(`[data-test-item-button="${testRealmURL}Friend/friend-a"]`);
    await click('[data-test-card-chooser-go-button]');

    await waitUntil(() => !document.querySelector('[card-chooser-modal]'));

    assert
      .dom('[data-test-stack-card] [data-test-field="friend"]')
      .containsText('Friend A');

    await waitFor('[data-test-submode-switcher]');
    assert.dom('[data-test-submode-switcher]').exists();
    assert.dom('[data-test-submode-switcher]').hasText('Interact');

    await click(
      '[data-test-submode-switcher] .submode-switcher-dropdown-trigger',
    );
    await click('[data-test-boxel-menu-item-text="Code"]');
    await waitFor('[data-test-submode-switcher]');
    assert.dom('[data-test-submode-switcher]').hasText('Code');
  });

  test('can add a card to linksToMany field that has no existing values', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor(`[data-test-stack-card="${testRealmURL}Person/fadhlan"]`);
    await click('[data-test-edit-button]');

    assert.dom('[data-test-field="friends"] [data-test-pet]').doesNotExist();
    assert.dom('[data-test-add-new="friends"]').hasText('Add Pets');
    await click('[data-test-add-new="friends"]');
    await waitFor(`[data-test-item-button="${testRealmURL}Pet/mango"]`);
    await click(`[data-test-item-button="${testRealmURL}Pet/jackie"]`);
    await click('[data-test-card-chooser-go-button]');

    await waitUntil(() => !document.querySelector('[card-chooser-modal]'));
    assert.dom('[data-test-field="friends"]').containsText('Jackie');
  });

  test('can add a card to linksToMany field that has a null value for relationship', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}Person/hassan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor(`[data-test-stack-card="${testRealmURL}Person/hassan"]`);
    await click('[data-test-edit-button]');

    assert.dom('[data-test-field="friends"] [data-test-pet]').doesNotExist();
    assert
      .dom('[data-test-field="friends"] [data-test-add-new]')
      .hasText('Add Pets');
    await click('[data-test-field="friends"] [data-test-add-new]');
    await waitFor(`[data-test-item-button="${testRealmURL}Pet/mango"]`);
    await click(`[data-test-item-button="${testRealmURL}Pet/jackie"]`);
    await click('[data-test-card-chooser-go-button]');

    await waitUntil(() => !document.querySelector('[card-chooser-modal]'));
    assert.dom('[data-test-field="friends"]').containsText('Jackie');
  });

  test('can change the item selection in a linksToMany field', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}Person/burcu`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor(`[data-test-stack-card="${testRealmURL}Person/burcu"]`);
    await click('[data-test-edit-button]');

    assert.dom('[data-test-field="friends"]').containsText('Jackie Woody');
    await click(
      '[data-test-links-to-many="friends"] [data-test-item="1"] [data-test-remove-card]',
    );
    assert.dom('[data-test-field="friends"]').containsText('Jackie');

    await click('[data-test-links-to-many="friends"] [data-test-add-new]');
    await waitFor(`[data-test-item-button="${testRealmURL}Pet/mango"]`);
    await click(`[data-test-item-button="${testRealmURL}Pet/mango"]`);
    await click('[data-test-card-chooser-go-button]');

    await waitUntil(() => !document.querySelector('[card-chooser-modal]'));
    assert.dom('[data-test-field="friends"]').containsText('Mango');
  });

  test<TestContextWithSave>('can create a new card to add to a linksToMany field from card chooser', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    let savedCards = new Set<string>();
    this.onSave((url) => savedCards.add(url.href));

    await waitFor(`[data-test-stack-card="${testRealmURL}Person/fadhlan"]`);
    await click('[data-test-edit-button]');

    assert.dom('[data-test-field="friends"] [data-test-pet]').doesNotExist();
    await click('[data-test-links-to-many="friends"] [data-test-add-new]');

    await waitFor(`[data-test-card-chooser-modal]`);
    assert
      .dom('[data-test-item-button-create-new]')
      .hasText('Create New')
      .hasAttribute(
        'aria-label',
        'Create a new Pet card in Operator Mode Workspace',
      );
    let firstSection = document.querySelector(
      '[data-test-card-chooser-modal] [data-test-realm-url]',
    );
    assert.strictEqual(
      firstSection?.getAttribute('data-test-realm-url'),
      testRealmURL,
      "the edited card's workspace is listed first",
    );
    assert
      .dom('[data-test-search-sheet-section-current]', firstSection!)
      .hasText('Current workspace');
    assert
      .dom(
        '[data-test-card-chooser-modal] [data-test-search-sheet-section-current]',
      )
      .exists({ count: 1 }, 'only one workspace is marked current');
    await click('[data-test-item-button-create-new]');

    await waitFor(`[data-test-stack-card-index="1"]`);
    await fillIn(
      '[data-test-stack-card-index="1"] [data-test-field="name"] [data-test-boxel-input]',
      'Woodster',
    );
    let petId = [...savedCards].find((k) => k.includes('Pet'))!;
    await waitFor(
      `[data-test-stack-card-index="1"] [data-test-card="${petId}"]`,
    );
    await click('[data-test-stack-card-index="1"] [data-test-close-button]');
    await waitUntil(
      () => !document.querySelector('[data-test-stack-card-index="1"]'),
    );
    assert.dom('[data-test-field="friends"]').containsText('Woodster');
  });

  test<TestContextWithSave>('does not create a new card to add to a linksToMany field from card chooser, if user cancel the edit view', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}Person/burcu`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    let savedCards = new Set<string>();
    this.onSave((url) => savedCards.add(url.href));

    await waitFor(`[data-test-stack-card="${testRealmURL}Person/burcu"]`);
    await click('[data-test-edit-button]');

    assert.dom('[data-test-field="friends"]').containsText('Jackie Woody');
    await click('[data-test-links-to-many="friends"] [data-test-add-new]');

    await waitFor(`[data-test-card-chooser-modal]`);
    assert
      .dom('[data-test-item-button-create-new]')
      .hasText('Create New')
      .hasAttribute(
        'aria-label',
        'Create a new Pet card in Operator Mode Workspace',
      );
    await click('[data-test-item-button-create-new]');

    await waitFor(`[data-test-stack-card-index="1"]`);
    await fillIn(
      '[data-test-stack-card-index="1"] [data-test-field="name"] [data-test-boxel-input]',
      'Woodster',
    );
    let petId = [...savedCards].find((k) => k.includes('Pet'))!;
    await waitFor(
      `[data-test-stack-card-index="1"] [data-test-card="${petId}"]`,
    );
    await click('[data-test-stack-card-index="1"] [data-test-close-button]');
    await waitUntil(
      () => !document.querySelector('[data-test-stack-card-index="1"]'),
    );
    assert.dom('[data-test-field="friends"]').containsText('Jackie Woody');

    await click('[data-test-links-to-many="friends"] [data-test-add-new]');
    await waitFor(`[data-test-card-chooser-modal]`);
    assert
      .dom('[data-test-item-button-create-new]')
      .hasText('Create New')
      .hasAttribute(
        'aria-label',
        'Create a new Pet card in Operator Mode Workspace',
      );
  });

  test('can remove all items of a linksToMany field', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}Person/burcu`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor(`[data-test-stack-card="${testRealmURL}Person/burcu"]`);
    assert
      .dom(
        `[data-test-plural-view-field="friends"] [data-test-plural-view-item]`,
      )
      .exists({ count: 3 });
    await click('[data-test-edit-button]');
    assert.dom('[data-test-field="friends"]').containsText('Jackie Woody');

    await click(
      '[data-test-links-to-many="friends"] [data-test-item="1"] [data-test-remove-card]',
    );
    await click(
      '[data-test-links-to-many="friends"] [data-test-item="0"] [data-test-remove-card]',
    );
    await click(
      '[data-test-links-to-many="friends"] [data-test-item="0"] [data-test-remove-card]',
    );

    await click('[data-test-edit-button]');
    await waitFor(`[data-test-person="Burcu"]`);
    assert
      .dom(`[data-test-stack-card="${testRealmURL}Person/burcu"]`)
      .doesNotContainText('Jackie');
    assert
      .dom(
        `[data-test-plural-view-field="friends"] [data-test-plural-view-item]`,
      )
      .doesNotExist();

    await getService('store').flushSaves();
    let file = await ctx.testRealmAdapter.openFile('Person/burcu.json');
    let { relationships } = JSON.parse(file!.content as string).data;
    assert.deepEqual(
      relationships.friends,
      { links: { self: null } },
      'the saved card stores friends as empty',
    );
    assert.deepEqual(
      Object.keys(relationships).filter((key) => key.startsWith('friends.')),
      [],
      'the saved card drops the removed links',
    );
  });

  test<TestContextWithSave>('New cards are optimistically created for a linksTo field', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}Person/1`, 'edit');
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    let savedCards = new Set<string>();
    this.onSave((url) => {
      savedCards.add(url.href);
    });
    await waitFor(`[data-test-stack-card="${testRealmURL}Person/1"]`);
    await waitFor('[data-test-links-to-editor="pet"] [data-test-remove-card]');
    await click('[data-test-links-to-editor="pet"] [data-test-remove-card]');
    await waitFor('[data-test-add-new="pet"]');
    assert.dom('[data-test-add-new="pet"]').exists();
    assert
      .dom('[data-test-links-to-editor="pet"] [data-test-boxel-card-container]')
      .doesNotExist();
    await click('[data-test-add-new="pet"]');
    await waitFor(`[data-test-card-chooser-modal]`);
    await waitFor(`[data-test-item-button-create-new]`);
    await click(`[data-test-item-button-create-new]`);
    await waitFor('[data-test-stack-card-index="1"]');

    // After clicking "Create New", both the Person card and the new Pet card should be saved
    assert.strictEqual(
      savedCards.size,
      2,
      'Person and Pet cards have been saved',
    );
    assert.ok(
      savedCards.has(`${testRealmURL}Person/1`),
      'Person card was saved',
    );
    let petCardUrl = [...savedCards].find((url) => url.includes('Pet/'));
    assert.ok(petCardUrl, 'Pet card was saved');
    await fillIn(
      `[data-test-stack-card-index="1"] [data-test-field="name"] input`,
      'Mango',
    );
    await click(`[data-test-stack-card-index="1"] [data-test-close-button]`);
    assert
      .dom(
        `[data-test-stack-card="${testRealmURL}Person/1"] [data-test-links-to-editor="pet"]`,
      )
      .containsText(
        'Mango',
        'the embedded link of new card is rendered correctly',
      );
    let ids = Array.from(savedCards);
    let paths = ids.map((url) => url.substring(testRealmURL.length) + '.json');
    let path = paths.find((p) => p.includes('Pet/'));
    let fileRef = await ctx.testRealmAdapter.openFile(path!);
    assert.deepEqual(
      JSON.parse(fileRef!.content as string),
      {
        data: {
          attributes: {
            name: 'Mango',
            cardInfo: {
              name: null,
              summary: null,
              cardThumbnailURL: null,
              notes: null,
            },
          },
          meta: {
            adoptsFrom: {
              module: '../pet',
              name: 'Pet',
            },
          },
          type: 'card',
        },
      },
      'file contents were saved correctly',
    );
  });

  test<TestContextWithSave>('Clicking on "Finish Editing" after creating a card from linksTo field will switch the card into isolated mode', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}BlogPost/2`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor(`[data-test-stack-card="${testRealmURL}BlogPost/2"]`);
    await click('[data-test-edit-button]');
    assert.dom('[data-test-add-new="authorBio"]').exists();
    await click('[data-test-add-new="authorBio"]');
    await waitFor(`[data-test-card-chooser-modal]`);
    await click(`[data-test-item-button-create-new]`);
    await waitFor('[data-test-stack-card-index="1"]');

    await click('[data-test-stack-card-index="1"] [data-test-edit-button]');

    await waitFor('[data-test-isolated-author]');
    assert.dom('[data-test-isolated-author]').exists();
  });

  test('can reorder linksToMany cards in edit view without affecting other linksToMany cards', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}grid`);

    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await click(`[data-test-boxel-filter-list-button="All Cards"]`);
    await waitFor(`[data-test-cards-grid-item]`);
    await click(
      `[data-test-cards-grid-item="${testRealmURL}Person/burcu"] .field-component-card`,
    );

    await waitFor(`[data-test-stack-card="${testRealmURL}Person/burcu"]`);
    assert
      .dom(
        `[data-test-plural-view-field="friends"] [data-test-plural-view-item]`,
      )
      .exists({ count: 3 });
    assert
      .dom(`[data-test-plural-view-field="cars"] [data-test-plural-view-item]`)
      .exists({ count: 2 });

    assert
      .dom(
        `[data-test-plural-view-field="friends"] [data-test-plural-view-item="0"]`,
      )
      .hasText('Jackie');
    assert
      .dom(
        `[data-test-plural-view-field="friends"] [data-test-plural-view-item="1"]`,
      )
      .hasText('Woody');
    assert
      .dom(
        `[data-test-plural-view-field="friends"] [data-test-plural-view-item="2"]`,
      )
      .hasText('Buzz');

    await click(
      `[data-test-stack-card="${testRealmURL}Person/burcu"] [data-test-edit-button]`,
    );
    assert
      .dom('[data-test-list="friends"] [data-test-item]')
      .exists({ count: 3 });

    assert
      .dom(
        `[data-test-list="friends"] [data-test-item="0"] [data-test-card="${testRealmURL}Pet/jackie"]`,
      )
      .exists();
    assert
      .dom(`[data-test-list="friends"] [data-test-item="0"]`)
      .hasText('Jackie');
    assert
      .dom(
        `[data-test-list="friends"] [data-test-item="1"] [data-test-card="${testRealmURL}Pet/woody"]`,
      )
      .exists();
    assert
      .dom(`[data-test-list="friends"] [data-test-item="1"]`)
      .hasText('Woody');
    assert
      .dom(
        `[data-test-list="friends"] [data-test-item="2"] [data-test-card="${testRealmURL}Pet/buzz"]`,
      )
      .exists();
    assert
      .dom(`[data-test-list="friends"] [data-test-item="2"]`)
      .hasText('Buzz');

    assert.dom('[data-test-list="cars"] [data-test-item]').exists({ count: 2 });
    assert.dom(`[data-test-list="cars"] [data-test-item="0"]`).hasText('Myvi');
    assert
      .dom(`[data-test-list="cars"] [data-test-item="1"]`)
      .hasText('Proton');

    let dragAndDrop = async (itemSelector: string, targetSelector: string) => {
      let itemElement = document.querySelector(itemSelector);
      let targetElement = document.querySelector(targetSelector);

      if (!itemElement || !targetElement) {
        throw new Error('Item or target element not found');
      }

      let itemRect = itemElement.getBoundingClientRect();
      let targetRect = targetElement.getBoundingClientRect();

      await triggerEvent(itemElement, 'mousedown', {
        clientX: itemRect.left + itemRect.width / 2,
        clientY: itemRect.top + itemRect.height / 2,
      });

      await triggerEvent(document, 'mousemove', {
        clientX: itemRect.left + 1,
        clientY: itemRect.top + 1,
      });

      let firstStackItemHeaderRect = document
        .querySelector('[data-test-operator-mode-stack="0"] header')!
        .getBoundingClientRect();
      // the stack's cards stand below its top padding, which is set on
      // the cards' own wrapper
      let firstStackCardsOffset =
        document
          .querySelector(
            '[data-test-operator-mode-stack="0"] [data-test-stack-cards]',
          )!
          .getBoundingClientRect().top -
        document
          .querySelector('[data-test-operator-mode-stack="0"]')!
          .getBoundingClientRect().top;
      let marginTop = firstStackItemHeaderRect.height + firstStackCardsOffset;
      await triggerEvent(document, 'mousemove', {
        clientX: targetRect.left + targetRect.width / 2,
        clientY: targetRect.top - marginTop,
      });

      await triggerEvent(itemElement, 'mouseup', {
        clientX: targetRect.left + targetRect.width / 2,
        clientY: targetRect.top - marginTop,
      });
    };
    await dragAndDrop('[data-test-sort="1"]', '[data-test-sort="0"]');
    await dragAndDrop('[data-test-sort="2"]', '[data-test-sort="1"]');
    assert
      .dom('[data-test-list="friends"] [data-test-item]')
      .exists({ count: 3 });
    assert
      .dom(
        `[data-test-list="friends"] [data-test-item="0"] [data-test-card="${testRealmURL}Pet/woody"]`,
      )
      .exists();
    assert
      .dom(`[data-test-list="friends"] [data-test-item="0"]`)
      .hasText('Woody');
    assert
      .dom(
        `[data-test-list="friends"] [data-test-item="1"] [data-test-card="${testRealmURL}Pet/buzz"]`,
      )
      .exists();
    assert
      .dom(`[data-test-list="friends"] [data-test-item="1"]`)
      .hasText('Buzz');
    assert
      .dom(
        `[data-test-list="friends"] [data-test-item="2"] [data-test-card="${testRealmURL}Pet/jackie"]`,
      )
      .exists();
    assert
      .dom(`[data-test-list="friends"] [data-test-item="2"]`)
      .hasText('Jackie');

    await triggerEvent(`[data-test-item="0"]`, 'mouseenter');
    let itemElement = document.querySelector(
      `[data-test-list="friends"] [data-test-item="0"]`,
    );
    let overlayButtonElements = document.querySelectorAll(
      `[data-test-card="${testRealmURL}Pet/woody"]`,
    );
    if (
      !itemElement ||
      !overlayButtonElements ||
      overlayButtonElements.length === 0
    ) {
      throw new Error('Item or overlay button element not found');
    }

    let itemRect = itemElement.getBoundingClientRect();
    let overlayButtonRect =
      overlayButtonElements[
        overlayButtonElements.length - 1
      ].getBoundingClientRect();

    let verticalDiff = Math.abs(
      Math.round(itemRect.top) - Math.round(overlayButtonRect.top),
    );
    assert.ok(
      verticalDiff <= 1,
      `overlay button aligns vertically within 1px (diff=${verticalDiff}px)`,
    );

    let iconWidth = 30;
    let gap = 9;
    let expectedLeft = Math.floor(itemRect.left + (iconWidth + gap) / 2);
    let horizontalDiff = Math.abs(
      expectedLeft - Math.floor(overlayButtonRect.left),
    );
    assert.ok(
      horizontalDiff <= 1,
      `overlay button aligns horizontally within 1px (diff=${horizontalDiff}px)`,
    );

    await click(
      `[data-test-stack-card="${testRealmURL}Person/burcu"] [data-test-edit-button]`,
    );
    assert
      .dom(
        `[data-test-plural-view-field="friends"] [data-test-plural-view-item="0"]`,
      )
      .hasText('Woody');
    assert
      .dom(
        `[data-test-plural-view-field="friends"] [data-test-plural-view-item="1"]`,
      )
      .hasText('Buzz');
    assert
      .dom(
        `[data-test-plural-view-field="friends"] [data-test-plural-view-item="2"]`,
      )
      .hasText('Jackie');

    assert
      .dom(
        `[data-test-plural-view-field="cars"] [data-test-plural-view-item="0"]`,
      )
      .hasText('Myvi');
    assert
      .dom(
        `[data-test-plural-view-field="cars"] [data-test-plural-view-item="1"]`,
      )
      .hasText('Proton');
  });

  test('can reorder containsMany cards in edit view without affecting other containsMany cards', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}grid`);

    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await click(`[data-test-boxel-filter-list-button="All Cards"]`);
    await waitFor(`[data-test-cards-grid-item]`);
    await click(
      `[data-test-cards-grid-item="${testRealmURL}Person/burcu"] .field-component-card`,
    );

    await waitFor(`[data-test-stack-card="${testRealmURL}Person/burcu"]`);
    assert
      .dom(
        `[data-test-plural-view-field="nicknames"] [data-test-plural-view-item]`,
      )
      .exists({ count: 3 });
    assert
      .dom(
        `[data-test-plural-view-field="favoriteGames"] [data-test-plural-view-item]`,
      )
      .exists({ count: 2 });
    assert.dom(`[data-test-plural-view-field="nicknames"]`).containsText('Ace');
    assert
      .dom(`[data-test-plural-view-field="nicknames"]`)
      .containsText('Bolt');
    assert
      .dom(`[data-test-plural-view-field="nicknames"]`)
      .containsText('Comet');
    assert
      .dom(`[data-test-plural-view-field="favoriteGames"]`)
      .containsText('Chess');
    assert
      .dom(`[data-test-plural-view-field="favoriteGames"]`)
      .containsText('Go');

    await click(
      `[data-test-stack-card="${testRealmURL}Person/burcu"] [data-test-edit-button]`,
    );
    document
      .querySelector('[data-test-list="nicknames"]')
      ?.scrollIntoView({ block: 'center' });

    assert
      .dom('[data-test-list="nicknames"] [data-test-item]')
      .exists({ count: 3 });
    assert
      .dom('[data-test-list="favoriteGames"] [data-test-item]')
      .exists({ count: 2 });

    assert
      .dom(`[data-test-list="nicknames"] [data-test-item="0"] input`)
      .hasValue('Ace');
    assert
      .dom(`[data-test-list="nicknames"] [data-test-item="1"] input`)
      .hasValue('Bolt');
    assert
      .dom(`[data-test-list="nicknames"] [data-test-item="2"] input`)
      .hasValue('Comet');

    assert
      .dom(`[data-test-list="favoriteGames"] [data-test-item="0"] input`)
      .hasValue('Chess');
    assert
      .dom(`[data-test-list="favoriteGames"] [data-test-item="1"] input`)
      .hasValue('Go');

    let dragAndDrop = async (itemSelector: string, targetSelector: string) => {
      let itemElement = document.querySelector(itemSelector);
      let targetElement = document.querySelector(targetSelector);

      if (!itemElement || !targetElement) {
        throw new Error('Item or target element not found');
      }

      let itemRect = itemElement.getBoundingClientRect();
      let targetRect = targetElement.getBoundingClientRect();

      await triggerEvent(itemElement, 'mousedown', {
        clientX: itemRect.left + itemRect.width / 2,
        clientY: itemRect.top + itemRect.height / 2,
      });

      await triggerEvent(document, 'mousemove', {
        clientX: itemRect.left + 1,
        clientY: itemRect.top + 1,
      });

      let firstStackItemHeaderRect = document
        .querySelector('[data-test-operator-mode-stack="0"] header')!
        .getBoundingClientRect();
      // the stack's cards stand below its top padding, which is set on
      // the cards' own wrapper
      let firstStackCardsOffset =
        document
          .querySelector(
            '[data-test-operator-mode-stack="0"] [data-test-stack-cards]',
          )!
          .getBoundingClientRect().top -
        document
          .querySelector('[data-test-operator-mode-stack="0"]')!
          .getBoundingClientRect().top;
      let marginTop = firstStackItemHeaderRect.height + firstStackCardsOffset;
      await triggerEvent(document, 'mousemove', {
        clientX: targetRect.left + targetRect.width / 2,
        clientY: targetRect.top - marginTop,
      });

      await triggerEvent(itemElement, 'mouseup', {
        clientX: targetRect.left + targetRect.width / 2,
        clientY: targetRect.top - marginTop,
      });
    };
    await dragAndDrop(
      '[data-test-list="nicknames"] [data-test-sort="1"]',
      '[data-test-list="nicknames"] [data-test-sort="0"]',
    );

    assert
      .dom('[data-test-list="nicknames"] [data-test-item]')
      .exists({ count: 3 });
    assert
      .dom(`[data-test-list="nicknames"] [data-test-item="0"] input`)
      .hasValue('Bolt');
    assert
      .dom(`[data-test-list="nicknames"] [data-test-item="1"] input`)
      .hasValue('Ace');
    assert
      .dom(`[data-test-list="nicknames"] [data-test-item="2"] input`)
      .hasValue('Comet');

    assert
      .dom(`[data-test-list="favoriteGames"] [data-test-item="0"] input`)
      .hasValue('Chess');
    assert
      .dom(`[data-test-list="favoriteGames"] [data-test-item="1"] input`)
      .hasValue('Go');

    await click(
      `[data-test-stack-card="${testRealmURL}Person/burcu"] [data-test-edit-button]`,
    );
    assert
      .dom(
        `[data-test-plural-view-field="nicknames"] [data-test-plural-view-item]`,
      )
      .exists({ count: 3 });
    assert
      .dom(`[data-test-plural-view-field="nicknames"]`)
      .containsText('Bolt');
    assert.dom(`[data-test-plural-view-field="nicknames"]`).containsText('Ace');
    assert
      .dom(`[data-test-plural-view-field="nicknames"]`)
      .containsText('Comet');

    assert
      .dom(
        `[data-test-plural-view-field="favoriteGames"] [data-test-plural-view-item]`,
      )
      .exists({ count: 2 });
    assert
      .dom(`[data-test-plural-view-field="favoriteGames"]`)
      .containsText('Chess');
    assert
      .dom(`[data-test-plural-view-field="favoriteGames"]`)
      .containsText('Go');
  });

  test('can add multiple cards at once to a linksToMany field', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor(`[data-test-stack-card="${testRealmURL}Person/fadhlan"]`);
    await click('[data-test-edit-button]');

    assert.dom('[data-test-field="friends"] [data-test-pet]').doesNotExist();
    await click('[data-test-links-to-many="friends"] [data-test-add-new]');
    await waitFor('[data-test-card-chooser-modal]');
    await waitFor(`[data-test-item-button="${testRealmURL}Pet/jackie"]`);

    await click(`[data-test-item-button="${testRealmURL}Pet/jackie"]`);
    await click(`[data-test-item-button="${testRealmURL}Pet/mango"]`);

    assert
      .dom(
        `[data-test-item-button="${testRealmURL}Pet/jackie"][data-test-item-button-selected]`,
      )
      .exists('Jackie is selected');
    assert
      .dom(
        `[data-test-item-button="${testRealmURL}Pet/mango"][data-test-item-button-selected]`,
      )
      .exists('Mango is selected');

    await click('[data-test-card-chooser-go-button]');
    await waitUntil(
      () => !document.querySelector('[data-test-card-chooser-modal]'),
    );

    assert.dom('[data-test-field="friends"]').containsText('Jackie');
    assert.dom('[data-test-field="friends"]').containsText('Mango');
    assert
      .dom(
        '[data-test-links-to-many="friends"] [data-test-card-format="fitted"]',
      )
      .exists({ count: 2 });
  });

  test('already-linked cards are excluded from the multi-select chooser', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}Person/burcu`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor(`[data-test-stack-card="${testRealmURL}Person/burcu"]`);
    await click('[data-test-edit-button]');

    assert.dom('[data-test-field="friends"]').containsText('Jackie Woody');
    await click('[data-test-links-to-many="friends"] [data-test-add-new]');
    await waitFor('[data-test-card-chooser-modal]');
    await waitFor(`[data-test-item-button="${testRealmURL}Pet/mango"]`);

    assert
      .dom(`[data-test-item-button="${testRealmURL}Pet/jackie"]`)
      .doesNotExist('Jackie is already linked and should be excluded');
    assert
      .dom(`[data-test-item-button="${testRealmURL}Pet/woody"]`)
      .doesNotExist('Woody is already linked and should be excluded');
    assert
      .dom(`[data-test-item-button="${testRealmURL}Pet/buzz"]`)
      .doesNotExist('Buzz is already linked and should be excluded');
    assert
      .dom(`[data-test-item-button="${testRealmURL}Pet/mango"]`)
      .exists('Mango is not linked and should appear');
  });

  test('in multi-select mode, clicking a card toggles selection without submitting the modal', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor(`[data-test-stack-card="${testRealmURL}Person/fadhlan"]`);
    await click('[data-test-edit-button]');
    await click('[data-test-links-to-many="friends"] [data-test-add-new]');
    await waitFor('[data-test-card-chooser-modal]');
    await waitFor(`[data-test-item-button="${testRealmURL}Pet/jackie"]`);

    assert.dom('[data-test-item-button-selected]').doesNotExist();

    // Click to select
    await click(`[data-test-item-button="${testRealmURL}Pet/jackie"]`);
    assert
      .dom(`[data-test-item-button="${testRealmURL}Pet/jackie"]`)
      .hasAttribute(
        'data-test-item-button-selected',
        'true',
        'card is selected',
      );
    assert.dom('[data-test-card-chooser-modal]').exists('modal remains open');

    // Click again to deselect
    await click(`[data-test-item-button="${testRealmURL}Pet/jackie"]`);
    assert
      .dom(`[data-test-item-button="${testRealmURL}Pet/jackie"]`)
      .doesNotHaveAttribute(
        'data-test-item-button-selected',
        'card is deselected after second click',
      );
    assert
      .dom('[data-test-card-chooser-modal]')
      .exists('modal remains open after deselect');
  });

  test('in multi-select mode, double-clicking a card toggles selection without submitting the modal', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor(`[data-test-stack-card="${testRealmURL}Person/fadhlan"]`);
    await click('[data-test-edit-button]');
    await click('[data-test-links-to-many="friends"] [data-test-add-new]');
    await waitFor('[data-test-card-chooser-modal]');
    await waitFor(`[data-test-item-button="${testRealmURL}Pet/jackie"]`);

    // Double-click should toggle selection but NOT submit
    await doubleClick(`[data-test-item-button="${testRealmURL}Pet/jackie"]`);
    assert
      .dom('[data-test-card-chooser-modal]')
      .exists('modal remains open after double-click');
    assert
      .dom(`[data-test-item-button="${testRealmURL}Pet/jackie"]`)
      .hasAttribute(
        'data-test-item-button-selected',
        'true',
        'card is selected after double-click',
      );
  });

  test('in multi-select mode, pressing Enter toggles selection without submitting the modal', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor(`[data-test-stack-card="${testRealmURL}Person/fadhlan"]`);
    await click('[data-test-edit-button]');
    await click('[data-test-links-to-many="friends"] [data-test-add-new]');
    await waitFor('[data-test-card-chooser-modal]');
    await waitFor(`[data-test-item-button="${testRealmURL}Pet/jackie"]`);

    // Press Enter to select
    await triggerKeyEvent(
      `[data-test-item-button="${testRealmURL}Pet/jackie"]`,
      'keydown',
      'Enter',
    );
    assert
      .dom('[data-test-card-chooser-modal]')
      .exists('modal remains open after Enter');
    assert
      .dom(`[data-test-item-button="${testRealmURL}Pet/jackie"]`)
      .hasAttribute(
        'data-test-item-button-selected',
        'true',
        'card is selected after Enter',
      );

    // Press Enter again to deselect
    await triggerKeyEvent(
      `[data-test-item-button="${testRealmURL}Pet/jackie"]`,
      'keydown',
      'Enter',
    );
    assert
      .dom(`[data-test-item-button="${testRealmURL}Pet/jackie"]`)
      .doesNotHaveAttribute(
        'data-test-item-button-selected',
        'card is deselected after second Enter',
      );
    assert
      .dom('[data-test-card-chooser-modal]')
      .exists('modal remains open after deselect');
  });

  test('in multi-select mode, Go button is disabled when no cards are selected and shows selection count', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor(`[data-test-stack-card="${testRealmURL}Person/fadhlan"]`);
    await click('[data-test-edit-button]');
    await click('[data-test-links-to-many="friends"] [data-test-add-new]');
    await waitFor('[data-test-card-chooser-modal]');
    await waitFor(`[data-test-item-button="${testRealmURL}Pet/jackie"]`);

    assert
      .dom('[data-test-card-chooser-go-button]')
      .isDisabled('Go button is disabled with no selection');
    assert
      .dom('[data-test-card-chooser-go-button]')
      .hasText('Choose 0 Cards', 'button text shows 0 cards');

    await click(`[data-test-item-button="${testRealmURL}Pet/jackie"]`);
    assert
      .dom('[data-test-card-chooser-go-button]')
      .isNotDisabled('Go button is enabled after selecting 1 card');
    assert
      .dom('[data-test-card-chooser-go-button]')
      .hasText('Choose 1 Card', 'button text shows singular card');

    await click(`[data-test-item-button="${testRealmURL}Pet/mango"]`);
    assert
      .dom('[data-test-card-chooser-go-button]')
      .hasText('Choose 2 Cards', 'button text shows plural cards');
  });

  test('in multi-select mode, selection dropdown shows count and supports Select All and Deselect All', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor(`[data-test-stack-card="${testRealmURL}Person/fadhlan"]`);
    await click('[data-test-edit-button]');
    await click('[data-test-links-to-many="friends"] [data-test-add-new]');
    await waitFor('[data-test-card-chooser-modal]');
    await waitFor(`[data-test-item-button="${testRealmURL}Pet/jackie"]`);

    assert
      .dom('[data-test-selection-dropdown-trigger]')
      .doesNotExist('selection dropdown is hidden while nothing is selected');

    await click(`[data-test-item-button="${testRealmURL}Pet/jackie"]`);
    await click(`[data-test-item-button="${testRealmURL}Pet/mango"]`);
    assert
      .dom('[data-test-selection-dropdown-trigger]')
      .exists('selection dropdown appears once cards are selected');
    assert
      .dom('[data-test-selection-dropdown-trigger]')
      .hasText('2', 'trigger shows the selected count');

    // Test Select All
    await click('[data-test-selection-dropdown-trigger]');
    await waitFor('[data-test-boxel-menu-item-text="Select All"]');
    await click('[data-test-boxel-menu-item-text="Select All"]');
    let totalItems = document.querySelectorAll(
      '[data-test-item-button]',
    ).length;
    assert.true(totalItems > 0, 'there are items to select');
    assert
      .dom('[data-test-item-button-selected]')
      .exists(
        { count: totalItems },
        'all visible cards are selected after Select All',
      );

    // Test Deselect All — clears the selection and hides the dropdown again
    await click('[data-test-selection-dropdown-trigger]');
    await waitFor('[data-test-boxel-menu-item-text="Deselect All"]');
    await click('[data-test-boxel-menu-item-text="Deselect All"]');
    assert
      .dom('[data-test-item-button-selected]')
      .doesNotExist('all cards deselected after Deselect All');
    assert
      .dom('[data-test-selection-dropdown-trigger]')
      .doesNotExist(
        'selection dropdown is hidden again once nothing is selected',
      );
  });
});
