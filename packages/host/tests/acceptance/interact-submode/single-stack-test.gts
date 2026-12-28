import {
  currentURL,
  click,
  fillIn,
  find,
  focus,
  triggerKeyEvent,
  triggerEvent,
  settled,
  waitUntil,
} from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import { Deferred } from '@cardstack/runtime-common';
import type { Realm } from '@cardstack/runtime-common/realm';

import {
  setupRealmCacheTeardown,
  percySnapshot,
  testRealmURL,
  visitOperatorMode,
  type TestContextWithSave,
} from '../../helpers';
import {
  setupInteractSubmodeTests,
  testRealm2URL,
} from '../../helpers/interact-submode-setup';

// Prepares the page for a hit-test of the app. Stack padding and card
// margins transition after the stack changes, so the transitions must
// land first. The test container can be left scrolled (opening a menu
// can do it), and a point outside its visible box hits the test page
// instead of the app, so it returns to its origin.
async function settleForHitTest() {
  await Promise.all(
    document
      .getAnimations()
      .filter((animation) => animation instanceof CSSTransition)
      .map((animation) => animation.finished.catch(() => undefined)),
  );
  document.querySelector('#ember-testing-container')?.scrollTo(0, 0);
}

module('Acceptance | interact submode | single stack tests', function (hooks) {
  let realm: Realm;

  setupInteractSubmodeTests(hooks, {
    setRealm(value) {
      realm = value;
    },
  });

  module('1 stack', function (hooks) {
    // The helper's realm-building beforeEach runs for these tests too, and
    // caches under this module's name, which the outer prefix cannot match.
    setupRealmCacheTeardown(hooks);

    test('restoring the stack from query param', async function (assert) {
      await visitOperatorMode({
        stacks: [
          [
            {
              id: `${testRealmURL}Person/fadhlan`,
              format: 'isolated',
            },
            {
              id: `${testRealmURL}Pet/mango`,
              format: 'isolated',
            },
          ],
        ],
      });

      await percySnapshot(assert);

      assert
        .dom(
          '[data-test-stack-card-index="0"] [data-test-boxel-card-header-title]',
        )
        .includesText('Person');

      assert
        .dom(
          '[data-test-stack-card-index="1"] [data-test-boxel-card-header-title]',
        )
        .includesText('Pet');

      // Remove mango (the dog) from the stack
      await click('[data-test-stack-card-index="1"] [data-test-close-button]');

      assert.operatorModeParametersMatch(currentURL(), {
        stacks: [
          [
            {
              id: `${testRealmURL}Person/fadhlan`,
              format: 'isolated',
            },
          ],
        ],
      });

      await click('[data-test-operator-mode-stack] [data-test-pet="Mango"]');
      assert.operatorModeParametersMatch(currentURL(), {
        stacks: [
          [
            {
              id: `${testRealmURL}Person/fadhlan`,
              format: 'isolated',
            },
            {
              id: `${testRealmURL}Pet/mango`,
              format: 'isolated',
            },
          ],
        ],
        submode: 'interact',
        cardPreviewFormat: 'isolated',
        fileView: 'inspector',
        openDirs: {},
        moduleInspector: 'schema',
        trail: [],
      });

      // Click Edit on the top card
      await click('[data-test-stack-card-index="1"] [data-test-edit-button]');

      // The edit format should be reflected in the URL
      assert.operatorModeParametersMatch(currentURL(), {
        stacks: [
          [
            {
              id: `${testRealmURL}Person/fadhlan`,
              format: 'isolated',
            },
            {
              id: `${testRealmURL}Pet/mango`,
              format: 'edit',
            },
          ],
        ],
        submode: 'interact',
        fileView: 'inspector',
        openDirs: {},
        cardPreviewFormat: 'isolated',
        moduleInspector: 'schema',
        trail: [],
      });
    });

    test<TestContextWithSave>('a realm event with known clientRequestId is ignored', async function (assert) {
      await visitOperatorMode({
        stacks: [
          [
            {
              id: `${testRealmURL}Pet/vangogh`,
              format: 'edit',
            },
          ],
        ],
        codePath: `${testRealmURL}Pet/vangogh.json`,
      });

      let deferred = new Deferred<void>();

      this.onSave(() => {
        deferred.fulfill();
      });

      await fillIn(`[data-test-field="name"] input`, 'Renamed via UI');
      await deferred.promise;
      await click('[data-test-edit-button]');

      let knownClientRequestIds =
        getService('card-service').clientRequestIds.values();

      let knownClientRequestId = knownClientRequestIds.next().value;

      await realm.write(
        'Pet/vangogh.json',
        JSON.stringify({
          data: {
            type: 'card',
            attributes: {
              name: 'Renamed via realm call',
            },
            meta: {
              adoptsFrom: { module: 'http://test-realm/test/pet', name: 'Pet' },
            },
          },
        }),
        {
          clientRequestId: knownClientRequestId,
        },
      );

      await settled();

      assert.dom('[data-test-pet-title]').containsText('Renamed via UI');
    });

    test('clicking the visible header of a buried card closes the cards above it', async function (assert) {
      await visitOperatorMode({
        stacks: [
          [
            {
              id: `${testRealmURL}Person/fadhlan`,
              format: 'isolated',
            },
            {
              id: `${testRealmURL}Pet/mango`,
              format: 'isolated',
            },
          ],
        ],
      });

      await settleForHitTest();
      let buriedHeader = find(
        '[data-test-stack-card-index="0"] [data-test-stack-card-header]',
      );
      let topCard = find('[data-test-stack-card-index="1"]');
      if (!buriedHeader || !topCard) {
        throw new Error('expected a buried card header and a top card');
      }

      // Aim the way a pointer would: at the middle of the strip of the
      // buried header that shows above the top card, and click whatever
      // element is hit there.
      let headerRect = buriedHeader.getBoundingClientRect();
      let visibleBottom = Math.min(
        headerRect.bottom,
        topCard.getBoundingClientRect().top,
      );
      assert.ok(
        visibleBottom > headerRect.top,
        'part of the buried header shows above the top card',
      );
      let target = document.elementFromPoint(
        headerRect.left + headerRect.width / 2,
        (headerRect.top + visibleBottom) / 2,
      );
      if (!target) {
        throw new Error('no element is hit over the buried header');
      }
      assert.ok(
        buriedHeader.contains(target),
        `the buried header receives the pointer (hit: ${target.tagName}.${target.getAttribute('class')})`,
      );

      await click(target);

      assert.dom('[data-test-stack-card-index]').exists({ count: 1 });
      assert
        .dom(`[data-test-stack-card="${testRealmURL}Person/fadhlan"]`)
        .exists('the clicked card is now the top of the stack');
    });

    test('a click above an expanded card does not reach the faded cards buried under it', async function (assert) {
      await visitOperatorMode({
        stacks: [
          [
            { id: `${testRealmURL}index`, format: 'isolated' },
            { id: `${testRealmURL}Person/fadhlan`, format: 'isolated' },
            { id: `${testRealmURL}Pet/vangogh`, format: 'isolated' },
            { id: `${testRealmURL}Pet/mango`, format: 'isolated' },
          ],
        ],
      });

      await click(
        '[data-test-stack-card-index="3"] [data-test-more-options-button]',
      );
      await click('[data-test-boxel-menu-item-text="Expand to Full Width"]');
      assert
        .dom('[data-test-stack-card-index="3"]')
        .hasClass('expanded', 'the top card is expanded');

      await settleForHitTest();
      let expandedCard = find('[data-test-stack-card-index="3"]');
      let fadedCards = [0, 1, 2].map((index) =>
        find(`[data-test-stack-card-index="${index}"]`),
      );
      if (!expandedCard || fadedCards.some((card) => !card)) {
        throw new Error('expected an expanded card over three faded cards');
      }
      let expandedTop = expandedCard.getBoundingClientRect().top;
      // Find a faded card's header that rises above the expanded card,
      // and aim the way a pointer would at the middle of that strip.
      let strip = fadedCards
        .map((card) =>
          card
            ?.querySelector('[data-test-stack-card-header]')
            ?.getBoundingClientRect(),
        )
        .find((rect) => rect && rect.top < expandedTop);
      if (!strip) {
        throw new Error(
          'expected a faded header to rise above the expanded card',
        );
      }
      let target = document.elementFromPoint(
        strip.left + strip.width / 2,
        (strip.top + Math.min(strip.bottom, expandedTop)) / 2,
      );
      if (!target) {
        throw new Error('no element is hit above the expanded card');
      }
      let hit = `${target.tagName}.${target.getAttribute('class')}`;
      assert.ok(
        find('[data-test-operator-mode-stack]')?.contains(target),
        `the hit-test lands on the stack (hit: ${hit})`,
      );
      assert.notOk(
        fadedCards.some((card) => card?.contains(target)),
        `no faded card receives the pointer (hit: ${hit})`,
      );

      await click(target);
      assert.dom('[data-test-stack-card-index]').exists({ count: 4 });
      assert
        .dom('[data-test-stack-card-index="3"]')
        .hasClass('expanded', 'the top card stays expanded');
    });

    test('restoring the stack from query param when card is in edit format', async function (assert) {
      await visitOperatorMode({
        stacks: [
          [
            {
              id: `${testRealmURL}Person/fadhlan`,
              format: 'edit',
            },
          ],
        ],
      });

      await percySnapshot(assert);

      assert.dom('[data-test-field="firstName"] input').exists(); // Existence of an input field means it is in edit mode
    });

    test('click left or right add card button will open the search panel and then click on a recent card will open a new stack on the left or right', async function (assert) {
      await visitOperatorMode({
        stacks: [
          [
            {
              id: `${testRealmURL}Person/fadhlan`,
              format: 'isolated',
            },
            {
              id: `${testRealmURL}Pet/mango`,
              format: 'edit',
            },
          ],
        ],
      });

      let operatorModeStateService = getService('operator-mode-state-service');
      let recentCardsService = getService('recent-cards-service');

      operatorModeStateService.state.stacks[0].map((item) =>
        recentCardsService.add(item.id),
      );

      assert.dom('[data-test-operator-mode-stack]').exists({ count: 1 });
      assert.dom('[data-test-add-card-left-stack]').exists();
      assert.dom('[data-test-add-card-right-stack]').exists();
      assert.dom('[data-test-search-sheet]').doesNotHaveClass('prompt'); // Search closed

      // Add a card to the left stack
      await click('[data-test-add-card-left-stack]');

      assert.dom('[data-test-search-field]').isFocused();
      assert.dom('[data-test-search-sheet]').hasClass('prompt'); // Search opened

      await click(`[data-test-search-result="${testRealmURL}Pet/mango"]`);

      assert.dom('[data-test-search-sheet]').doesNotHaveClass('prompt'); // Search closed
      assert.dom('[data-test-operator-mode-stack="0"]').includesText('Mango'); // Mango goes on the left stack
      assert.dom('[data-test-operator-mode-stack="1"]').includesText('Fadhlan');

      // Buttons to add a neighbor stack are gone
      assert.dom('[data-test-add-card-left-stack]').doesNotExist();
      assert.dom('[data-test-add-card-right-stack]').doesNotExist();

      // Close the only card in the 1st stack
      await click(
        '[data-test-operator-mode-stack="0"] [data-test-close-button]',
      );

      assert
        .dom('[data-test-operator-mode-stack]')
        .exists({ count: 1 }, 'after close, expect 1 stack');
      assert
        .dom('[data-test-add-card-left-stack]')
        .exists('after close, expect add to left stack button');
      assert
        .dom('[data-test-add-card-right-stack]')
        .exists('after close, expect add to right stack button');

      // Add a card to the left stack
      await click('[data-test-add-card-left-stack]');

      assert.dom('[data-test-search-sheet]').hasClass('prompt'); // Search opened

      await click(`[data-test-search-result="${testRealmURL}Person/fadhlan"]`);

      assert.dom('[data-test-search-sheet]').doesNotHaveClass('prompt'); // Search closed

      // There are now 2 stacks
      assert.dom('[data-test-operator-mode-stack]').exists({ count: 2 });
      assert.dom('[data-test-operator-mode-stack="0"]').includesText('Fadhlan');
      assert.dom('[data-test-operator-mode-stack="1"]').includesText('Mango'); // Mango gets moved onto the right stack

      // Buttons to add a neighbor stack are gone
      assert.dom('[data-test-add-card-left-stack]').doesNotExist();
      assert.dom('[data-test-add-card-right-stack]').doesNotExist();

      // Close the only card in the 1st stack
      await click(
        '[data-test-operator-mode-stack="0"] [data-test-close-button]',
      );

      // There is now only 1 stack and the buttons to add a neighbor stack are back
      assert.dom('[data-test-operator-mode-stack]').exists({ count: 1 });
      assert.dom('[data-test-add-card-left-stack]').exists();
      assert.dom('[data-test-add-card-right-stack]').exists();

      // Replace the current stack by interacting with search prompt directly
      // Click on search-input
      await click('[data-test-open-search-field]');

      assert.dom('[data-test-search-sheet]').hasClass('prompt'); // Search opened

      await click(`[data-test-search-result="${testRealmURL}Person/fadhlan"]`);

      assert.dom('[data-test-search-sheet]').doesNotHaveClass('prompt'); // Search closed

      // There is still only 1 stack
      assert.dom('[data-test-operator-mode-stack]').exists({ count: 1 });
      assert.dom('[data-test-neighbor-stack-trigger]').exists({ count: 2 });

      await click('[data-test-workspace-chooser-toggle]');
      assert.dom('[data-test-dashboard]').exists();
      assert.dom('[data-test-neighbor-stack-trigger]').doesNotExist();
    });

    test('Clicking search panel (without left and right buttons activated) replaces open card on existing stack', async function (assert) {
      await visitOperatorMode({
        stacks: [
          [
            {
              id: `${testRealmURL}Person/fadhlan`,
              format: 'isolated',
            },
            {
              id: `${testRealmURL}Pet/mango`,
              format: 'isolated',
            },
          ],
        ],
      });

      let operatorModeStateService = getService('operator-mode-state-service');
      let recentCardsService = getService('recent-cards-service');

      operatorModeStateService.state.stacks[0].map((item) =>
        recentCardsService.add(item.id),
      );

      assert.dom('[data-test-operator-mode-stack]').exists({ count: 1 });
      assert.dom('[data-test-add-card-left-stack]').exists();
      assert.dom('[data-test-add-card-right-stack]').exists();
      assert.dom('[data-test-search-sheet]').doesNotHaveClass('prompt'); // Search closed

      // Click on search-input
      await click('[data-test-open-search-field]');

      assert.dom('[data-test-search-sheet]').hasClass('prompt'); // Search opened

      // Click on a recent search
      await click(`[data-test-search-result="${testRealmURL}Pet/mango"]`);

      assert.dom('[data-test-search-sheet]').doesNotHaveClass('prompt'); // Search closed

      // The recent card REPLACES onto on current stack
      assert.dom('[data-test-operator-mode-stack]').exists({ count: 1 });
      assert
        .dom(
          '[data-test-operator-mode-stack="0"] [data-test-stack-card-index="0"]',
        )
        .includesText('Mango');
      assert
        .dom(
          '[data-test-operator-mode-stack="0"] [data-test-stack-card-index="1"]',
        )
        .doesNotExist();
    });

    test('search can be dismissed with escape', async function (assert) {
      await visitOperatorMode({});
      await click('[data-test-open-search-field]');

      assert.dom('[data-test-search-sheet]').hasClass('prompt');

      await triggerKeyEvent(
        '[data-test-search-sheet] input',
        'keydown',
        'Escape',
      );

      assert.dom('[data-test-search-sheet]').hasClass('closed');
    });

    test('Escape closes the most recently opened stack item', async function (assert) {
      await visitOperatorMode({
        stacks: [
          [
            { id: `${testRealmURL}Person/fadhlan`, format: 'isolated' },
            { id: `${testRealmURL}Pet/mango`, format: 'isolated' },
          ],
        ],
      });

      assert
        .dom(`[data-test-stack-card="${testRealmURL}Pet/mango"]`)
        .exists('top item is rendered before Escape');

      await triggerKeyEvent(document.body, 'keydown', 'Escape');

      assert
        .dom(`[data-test-stack-card="${testRealmURL}Pet/mango"]`)
        .doesNotExist('Escape closed the topmost item');
      assert
        .dom(`[data-test-stack-card="${testRealmURL}Person/fadhlan"]`)
        .exists('the underlying item remains open');
    });

    test('Escape does not close a stack item while a modal is open', async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}Person/fadhlan`, format: 'isolated' }]],
      });

      // Open the delete-confirmation modal via the card's more-options menu.
      await click(
        `[data-test-stack-card="${testRealmURL}Person/fadhlan"] [data-test-more-options-button]`,
      );
      await click('[data-test-boxel-menu-item-text="Delete"]');

      assert
        .dom('[data-test-delete-modal-container]')
        .exists('delete modal is open');

      await triggerKeyEvent(document.body, 'keydown', 'Escape');

      assert
        .dom(`[data-test-stack-card="${testRealmURL}Person/fadhlan"]`)
        .exists('the card under the modal stays open');
    });

    test('Escape closes the most recently opened item when it lives in a non-rightmost stack (left-neighbor drop)', async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}Person/fadhlan`, format: 'isolated' }]],
      });

      // Make Pet/mango clickable in the search prompt as a recent card.
      let operatorModeStateService = getService('operator-mode-state-service');
      let recentCardsService = getService('recent-cards-service');
      for (let item of operatorModeStateService.state.stacks[0]) {
        recentCardsService.add(item.id);
      }
      recentCardsService.add(`${testRealmURL}Pet/mango`);

      // Drop a card into a NEW LEFT-side stack: stack 0 becomes [Mango],
      // the original stack shifts to index 1 with [Fadhlan]. Mango is
      // now the most recently opened item, even though it sits in the
      // leftmost (non-rightmost) stack.
      await click('[data-test-add-card-left-stack]');
      await click(`[data-test-search-result="${testRealmURL}Pet/mango"]`);

      assert.dom('[data-test-operator-mode-stack="0"]').includesText('Mango');
      assert.dom('[data-test-operator-mode-stack="1"]').includesText('Fadhlan');

      await triggerKeyEvent(document.body, 'keydown', 'Escape');

      assert
        .dom(`[data-test-stack-card="${testRealmURL}Pet/mango"]`)
        .doesNotExist(
          'Escape closed the leftmost item because it was opened most recently',
        );
      assert
        .dom(`[data-test-stack-card="${testRealmURL}Person/fadhlan"]`)
        .exists('the right-side stack item remains open');
    });

    test('Escape does not close a stack item while focus is in a text input', async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}Person/fadhlan`, format: 'isolated' }]],
      });

      // Opening the search sheet focuses its input.
      await click('[data-test-open-search-field]');
      assert.dom('[data-test-search-field]').isFocused();

      // Escape from inside the input should dismiss the search sheet
      // (its own handler) WITHOUT also closing the card beneath it.
      await triggerKeyEvent('[data-test-search-field]', 'keydown', 'Escape');

      assert.dom('[data-test-search-sheet]').hasClass('closed');
      assert
        .dom(`[data-test-stack-card="${testRealmURL}Person/fadhlan"]`)
        .exists('Escape inside an input did not close the underlying card');
    });

    test('Escape targets the card the user is editing, not the last-opened card', async function (assert) {
      // Open A in the left stack and B in the right stack — B is the
      // most-recently-opened card. Then click edit on A. The user's
      // most recent interaction is "start editing A", so Escape must
      // flip A back to view, not close B.
      await visitOperatorMode({
        stacks: [
          [{ id: `${testRealmURL}Person/fadhlan`, format: 'isolated' }],
          [{ id: `${testRealmURL}Pet/mango`, format: 'isolated' }],
        ],
      });

      assert
        .dom('[data-test-operator-mode-stack]')
        .exists({ count: 2 }, 'two side-by-side stacks');

      // Enter edit mode on A via the pencil button — this is the real
      // user gesture, not a service-level shortcut. (The pencil only
      // appears on top, non-buried cards, which both A and B are here.)
      await click(
        `[data-test-stack-card="${testRealmURL}Person/fadhlan"] [data-test-edit-button]`,
      );

      assert
        .dom(
          `[data-test-stack-card="${testRealmURL}Person/fadhlan"] [data-test-card-format="edit"]`,
        )
        .exists('A is now in edit mode');
      assert
        .dom(`[data-test-stack-card="${testRealmURL}Pet/mango"]`)
        .exists('B is still on its stack');

      await triggerKeyEvent(document.body, 'keydown', 'Escape');

      assert
        .dom(`[data-test-stack-card="${testRealmURL}Pet/mango"]`)
        .exists('B was NOT closed — Escape did not target the last-opened');
      assert
        .dom(
          `[data-test-stack-card="${testRealmURL}Person/fadhlan"] [data-test-card-format="isolated"]`,
        )
        .exists('A flipped back to view mode — the actual recent interaction');
    });

    test('Escape on an edit-mode item exits to view mode instead of closing', async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}Person/fadhlan`, format: 'edit' }]],
      });

      assert
        .dom(
          `[data-test-stack-card="${testRealmURL}Person/fadhlan"] [data-test-card-format="edit"]`,
        )
        .exists('card starts in edit mode');

      await triggerKeyEvent(document.body, 'keydown', 'Escape');

      assert
        .dom(`[data-test-stack-card="${testRealmURL}Person/fadhlan"]`)
        .exists('card is still open — Escape did not close it');
      assert
        .dom(
          `[data-test-stack-card="${testRealmURL}Person/fadhlan"] [data-test-card-format="isolated"]`,
        )
        .exists('Escape flipped edit mode back to isolated');

      // A second Escape (now in view mode) closes the item.
      await triggerKeyEvent(document.body, 'keydown', 'Escape');
      assert
        .dom(`[data-test-stack-card="${testRealmURL}Person/fadhlan"]`)
        .doesNotExist('a second Escape from view mode closes the item');
    });

    test('Escape from a focused field in an edit-mode card moves focus to the card, then exits edit, then closes', async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}Person/fadhlan`, format: 'edit' }]],
      });

      let card = `[data-test-stack-card="${testRealmURL}Person/fadhlan"]`;
      let fieldInput = '[data-test-field="firstName"] input';
      await focus(fieldInput);
      assert.dom(fieldInput).isFocused('field is focused at the start');

      // Step 1: Escape from inside the field moves focus to the card (edit
      // mode preserved).
      await triggerKeyEvent(fieldInput, 'keydown', 'Escape');
      assert
        .dom(card)
        .isFocused('first Escape moved focus from the field to the card');
      assert
        .dom(`${card} [data-test-card-format="edit"]`)
        .exists('card is still in edit mode after the first Escape');

      // Step 2: With focus on the card, Escape exits edit mode.
      await triggerKeyEvent(card, 'keydown', 'Escape');
      assert
        .dom(`${card} [data-test-card-format="isolated"]`)
        .exists('second Escape returned the card to view mode');
      assert.dom(card).isFocused('the card keeps focus in view mode');

      // Step 3: A third Escape closes the item.
      await triggerKeyEvent(card, 'keydown', 'Escape');
      assert.dom(card).doesNotExist('third Escape closed the item');
    });

    test('Escape on a checkbox in an edit-mode card exits edit mode', async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}Person/fadhlan`, format: 'edit' }]],
      });
      let checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.setAttribute('data-test-checkbox', '');
      find('[data-test-stack-card]')?.append(checkbox);
      await focus('[data-test-checkbox]');

      await triggerKeyEvent('[data-test-checkbox]', 'keydown', 'Escape');

      assert
        .dom(
          `[data-test-stack-card="${testRealmURL}Person/fadhlan"] [data-test-card-format="isolated"]`,
        )
        .exists('Escape returned the card to view mode');
    });

    test('Escape in an open Select closes only its list, then exits edit mode', async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}FocusTest/1`, format: 'edit' }]],
      });
      let card = `[data-test-stack-card="${testRealmURL}FocusTest/1"]`;
      let trigger = `${card} [data-test-month-select] [data-test-pretui-select-trigger]`;
      await click(trigger);
      assert.dom(trigger).hasAttribute('aria-expanded', 'true');

      await triggerKeyEvent(trigger, 'keydown', 'Escape');
      assert.dom(trigger).hasAttribute('aria-expanded', 'false');
      assert.dom(trigger).isFocused('focus stays on the trigger');
      assert
        .dom(`${card} [data-test-card-format="edit"]`)
        .exists('the card is still in edit mode');

      await triggerKeyEvent(trigger, 'keydown', 'Escape');
      assert
        .dom(`${card} [data-test-card-format="isolated"]`)
        .exists('with the list closed, Escape returns the card to view mode');
    });

    test('Ctrl+E toggles edit mode even while focus is in a field', async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}Person/fadhlan`, format: 'edit' }]],
      });

      let fieldInput = '[data-test-field="firstName"] input';
      await focus(fieldInput);
      assert.dom(fieldInput).isFocused();

      // Ctrl+E from inside the input flips edit→isolated without
      // requiring the user to click out first. (Numeric keyCode 69
      // because triggerKeyEvent rejects lowercase strings and the
      // `ctrl+e` listener matches against `event.key`, which the
      // helper derives as 'e' from keyCode 69.)
      await triggerKeyEvent(fieldInput, 'keydown', 69, { ctrlKey: true });
      assert
        .dom(
          `[data-test-stack-card="${testRealmURL}Person/fadhlan"] [data-test-card-format="isolated"]`,
        )
        .exists('Ctrl+E exited edit mode despite the field being focused');
    });

    test('Ctrl+E toggles edit mode on the most recently opened item', async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}Person/fadhlan`, format: 'isolated' }]],
      });

      assert
        .dom(
          `[data-test-stack-card="${testRealmURL}Person/fadhlan"] [data-test-card-format="isolated"]`,
        )
        .exists('card starts in isolated/view mode');

      // Ctrl+E enters edit mode (bound on every platform — Mac too,
      // because Cmd+E is reserved by browsers). Numeric keyCode 69
      // so the helper produces `event.key === 'e'` — the listener
      // matches against `event.key`, not `event.code`.
      await triggerKeyEvent(document.body, 'keydown', 69, {
        ctrlKey: true,
      });
      assert
        .dom(
          `[data-test-stack-card="${testRealmURL}Person/fadhlan"] [data-test-card-format="edit"]`,
        )
        .exists('Ctrl+E flipped the card into edit mode');

      // The toggle is symmetric — pressing again returns to isolated.
      await triggerKeyEvent(document.body, 'keydown', 69, {
        ctrlKey: true,
      });
      assert
        .dom(
          `[data-test-stack-card="${testRealmURL}Person/fadhlan"] [data-test-card-format="isolated"]`,
        )
        .exists('Ctrl+E flipped the card back to isolated mode');

      // Cmd+E (metaKey) is intentionally NOT bound — it stays free for
      // the browser's "Use Selection for Find" shortcut on Mac.
      await triggerKeyEvent(document.body, 'keydown', 69, {
        metaKey: true,
      });
      assert
        .dom(
          `[data-test-stack-card="${testRealmURL}Person/fadhlan"] [data-test-card-format="isolated"]`,
        )
        .exists('Cmd+E (metaKey) does not toggle edit mode');
    });

    test('Ctrl+E respects keyboard layout (CS-11092)', async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}Person/fadhlan`, format: 'isolated' }]],
      });

      // Dvorak user: the key that produces 'e' on their layout is on
      // the physical "Period" keycap. event.key='e', event.code='Period'.
      // triggerKeyEvent can't decouple key from code, so dispatch raw.
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'e',
          code: 'Period',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await settled();

      assert
        .dom(
          `[data-test-stack-card="${testRealmURL}Person/fadhlan"] [data-test-card-format="edit"]`,
        )
        .exists('Ctrl+E fires on the Dvorak "e" key (code=Period)');

      // The inverse: on a Dvorak keyboard the QWERTY-E keycap produces
      // '.'. Pressing Ctrl + that physical key must NOT trigger the
      // shortcut anymore — that was the pre-fix bug.
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: '.',
          code: 'KeyE',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await settled();

      assert
        .dom(
          `[data-test-stack-card="${testRealmURL}Person/fadhlan"] [data-test-card-format="edit"]`,
        )
        .exists(
          'Ctrl+. on Dvorak (physical QWERTY-E keycap) does not toggle — still in edit mode',
        );
    });

    test('a card that opens takes focus, and closing it returns focus to what opened it', async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}Person/fadhlan`, format: 'isolated' }]],
      });
      let opener = `[data-test-stack-card="${testRealmURL}Person/fadhlan"] [data-test-view-pet]`;
      let mango = `[data-test-stack-card="${testRealmURL}Pet/mango"]`;

      await click(opener);

      assert.dom(mango).isFocused('the opened card has focus');

      await click(`${mango} [data-test-close-button]`);
      await waitUntil(() => !find(mango));

      assert.dom(opener).isFocused('focus is back on the opener');
    });

    test('a click on a card inside a link opens the card and does not follow the link', async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}PetLink/mango`, format: 'isolated' }]],
      });
      let clicks: MouseEvent[] = [];
      let recordClick = (event: MouseEvent) => clicks.push(event);
      document.addEventListener('click', recordClick, { capture: true });
      try {
        await click(
          `[data-test-pet-link] [data-test-card="${testRealmURL}Pet/mango"]`,
        );
      } finally {
        document.removeEventListener('click', recordClick, { capture: true });
      }

      assert
        .dom(`[data-test-stack-card="${testRealmURL}Pet/mango"]`)
        .exists('the card is open on the stack');
      assert.strictEqual(clicks.length, 1, 'one click happened');
      assert.true(
        clicks[0].defaultPrevented,
        'the browser does not follow the link',
      );
    });

    test('a click with a modifier key on a card inside a link leaves the link to the browser', async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}PetLink/mango`, format: 'isolated' }]],
      });
      let card = `[data-test-pet-link] [data-test-card="${testRealmURL}Pet/mango"]`;
      let defaultPrevented: boolean[] = [];
      // This listener runs after the card's own click listener. It records
      // what that listener decided, then stops the test browser from opening
      // a tab.
      let recordClick = (event: Event) => {
        defaultPrevented.push(event.defaultPrevented);
        event.preventDefault();
      };
      let cardElement = find(card)!;
      cardElement.addEventListener('click', recordClick);
      try {
        await click(card, { metaKey: true });
      } finally {
        cardElement.removeEventListener('click', recordClick);
      }

      assert.deepEqual(
        defaultPrevented,
        [false],
        'the link keeps its default action',
      );
      assert
        .dom(`[data-test-stack-card="${testRealmURL}Pet/mango"]`)
        .doesNotExist('the card does not open on the stack');
    });

    test('Escape closes the card that has focus and returns focus to what opened it', async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}Person/fadhlan`, format: 'isolated' }]],
      });
      let opener = `[data-test-stack-card="${testRealmURL}Person/fadhlan"] [data-test-view-pet]`;
      let mango = `[data-test-stack-card="${testRealmURL}Pet/mango"]`;

      await click(opener);
      assert.dom(mango).isFocused();

      await triggerKeyEvent(mango, 'keydown', 'Escape');
      await waitUntil(() => !find(mango));

      assert.dom(opener).isFocused('focus is back on the opener');
    });

    test('closing a card opened from a cards grid returns focus to its grid item', async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}index`, format: 'isolated' }]],
      });
      let gridItem = `[data-test-stack-card="${testRealmURL}index"] [data-test-cards-grid-item="${testRealmURL}Person/fadhlan"]`;
      let fadhlan = `[data-test-stack-card="${testRealmURL}Person/fadhlan"]`;

      await click('[data-test-boxel-filter-list-button="All Cards"]');
      await click(`${gridItem} [data-test-field-component-card]`);
      assert.dom(fadhlan).isFocused('the opened card has focus');

      await click(`${fadhlan} [data-test-close-button]`);
      await waitUntil(() => !find(fadhlan));

      assert
        .dom(`${gridItem} [role="button"]`)
        .isFocused('focus is back on the grid item');
    });

    test('closing a card whose opener has left the page focuses the card now on top', async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}Person/fadhlan`, format: 'isolated' }]],
      });
      let fadhlan = `[data-test-stack-card="${testRealmURL}Person/fadhlan"]`;
      let mango = `[data-test-stack-card="${testRealmURL}Pet/mango"]`;

      await click(`${fadhlan} [data-test-view-pet]`);
      assert.dom(mango).isFocused();
      find(`${fadhlan} [data-test-view-pet]`)?.remove();

      await click(`${mango} [data-test-close-button]`);
      await waitUntil(() => !find(mango));

      assert.dom(fadhlan).isFocused('the card now on top has focus');
    });

    test('a stack card is a region named for the card', async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}Person/fadhlan`, format: 'isolated' }]],
      });

      assert
        .dom(`[data-test-stack-card="${testRealmURL}Person/fadhlan"]`)
        .hasAttribute('role', 'region')
        .hasAria('label', 'Fadhlan');
    });

    test('the cards a page loads with do not take focus', async function (assert) {
      await visitOperatorMode({
        stacks: [
          [
            { id: `${testRealmURL}Person/fadhlan`, format: 'isolated' },
            { id: `${testRealmURL}Pet/mango`, format: 'isolated' },
          ],
        ],
      });

      assert.dom('[data-stack-card]:focus').doesNotExist();
    });

    test('restoring the stacks from a URL change focuses the card on top', async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}Person/fadhlan`, format: 'isolated' }]],
      });
      await visitOperatorMode({
        stacks: [
          [
            { id: `${testRealmURL}Person/fadhlan`, format: 'isolated' },
            { id: `${testRealmURL}Pet/mango`, format: 'isolated' },
          ],
        ],
      });

      assert
        .dom(`[data-test-stack-card="${testRealmURL}Pet/mango"]`)
        .isFocused('the card on top has focus');
    });

    test('restoring the stacks from a URL change focuses the card on top, not the opener of a card it removes', async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}Person/fadhlan`, format: 'isolated' }]],
      });
      let opener = document.createElement('button');
      document.querySelector('#ember-testing')?.append(opener);
      await focus(opener);

      let operatorModeStateService = getService('operator-mode-state-service');
      operatorModeStateService.addItemToStack(
        operatorModeStateService.createStackItem(`${testRealmURL}Pet/mango`, 0),
      );
      await settled();
      assert
        .dom(`[data-test-stack-card="${testRealmURL}Pet/mango"]`)
        .isFocused();

      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}Person/fadhlan`, format: 'isolated' }]],
      });

      assert
        .dom(`[data-test-stack-card="${testRealmURL}Person/fadhlan"]`)
        .isFocused('the restored card on top has focus');
      opener.remove();
    });

    test('a card opened into a new neighbor stack from the search sheet takes focus', async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}Person/fadhlan`, format: 'isolated' }]],
      });
      getService('recent-cards-service').add(`${testRealmURL}Pet/mango`);

      await click('[data-test-add-card-right-stack]');
      await click(`[data-test-search-result="${testRealmURL}Pet/mango"]`);

      assert.dom('[data-test-operator-mode-stack="1"]').includesText('Mango');
      assert
        .dom(
          `[data-test-operator-mode-stack="1"] [data-test-stack-card="${testRealmURL}Pet/mango"]`,
        )
        .isFocused('the card in the new stack has focus');
    });

    test('a card opened into a new stack on the left takes focus, not the card that shifts right', async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}Person/fadhlan`, format: 'isolated' }]],
      });
      getService('recent-cards-service').add(`${testRealmURL}Pet/mango`);
      let mango = `[data-test-operator-mode-stack="0"] [data-test-stack-card="${testRealmURL}Pet/mango"]`;
      let fadhlan = `[data-test-operator-mode-stack="0"] [data-test-stack-card="${testRealmURL}Person/fadhlan"]`;

      await click('[data-test-add-card-left-stack]');
      await click(`[data-test-search-result="${testRealmURL}Pet/mango"]`);

      assert.dom('[data-test-operator-mode-stack="1"]').includesText('Fadhlan');
      assert.dom(mango).isFocused('the card in the new stack has focus');

      await click(`${mango} [data-test-close-button]`);
      await waitUntil(() => !find(mango));

      assert
        .dom(fadhlan)
        .isFocused('the card left in the remaining stack has focus');
    });

    test('a card opened while focus is in the AI assistant panel leaves focus in the panel', async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}Person/fadhlan`, format: 'isolated' }]],
      });
      await click('[data-test-open-ai-assistant]');
      await focus('[data-test-close-ai-assistant]');

      let operatorModeStateService = getService('operator-mode-state-service');
      operatorModeStateService.addItemToStack(
        operatorModeStateService.createStackItem(`${testRealmURL}Pet/mango`, 0),
      );
      await settled();

      assert
        .dom(`[data-test-stack-card="${testRealmURL}Pet/mango"]`)
        .exists('the card opened');
      assert
        .dom('[data-test-close-ai-assistant]')
        .isFocused('focus stays in the panel');
    });

    test("a card opened while focus is in a card's input leaves focus in the input", async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}Person/fadhlan`, format: 'edit' }]],
      });
      let fieldInput = '[data-test-field="firstName"] input';
      await focus(fieldInput);

      let operatorModeStateService = getService('operator-mode-state-service');
      operatorModeStateService.addItemToStack(
        operatorModeStateService.createStackItem(`${testRealmURL}Pet/mango`, 1),
      );
      await settled();

      assert
        .dom(`[data-test-stack-card="${testRealmURL}Pet/mango"]`)
        .exists('the card opened');
      assert.dom(fieldInput).isFocused('focus stays in the input');
    });

    test('a card opened over the card whose input has focus takes focus', async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}Person/fadhlan`, format: 'edit' }]],
      });
      await focus('[data-test-field="firstName"] input');

      let operatorModeStateService = getService('operator-mode-state-service');
      operatorModeStateService.addItemToStack(
        operatorModeStateService.createStackItem(`${testRealmURL}Pet/mango`, 0),
      );
      await settled();

      assert
        .dom(`[data-test-stack-card="${testRealmURL}Pet/mango"]`)
        .isFocused('the opened card has focus');
    });

    test('a card opened while focus is on a checkbox takes focus', async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}Person/fadhlan`, format: 'isolated' }]],
      });
      let checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.setAttribute('data-test-checkbox', '');
      find('[data-test-stack-card]')?.append(checkbox);
      await focus('[data-test-checkbox]');

      let operatorModeStateService = getService('operator-mode-state-service');
      operatorModeStateService.addItemToStack(
        operatorModeStateService.createStackItem(`${testRealmURL}Pet/mango`, 0),
      );
      await settled();

      assert
        .dom(`[data-test-stack-card="${testRealmURL}Pet/mango"]`)
        .isFocused('the opened card has focus');
    });

    test('a card that moves to another stack keeps focus with it', async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}Person/fadhlan`, format: 'isolated' }]],
      });
      await focus(`[data-test-stack-card="${testRealmURL}Person/fadhlan"]`);

      let operatorModeStateService = getService('operator-mode-state-service');
      operatorModeStateService.shiftStack(
        operatorModeStateService.state.stacks[0],
        1,
      );
      await settled();

      assert
        .dom(
          `[data-test-operator-mode-stack="1"] [data-test-stack-card="${testRealmURL}Person/fadhlan"]`,
        )
        .isFocused('the card has focus in its new stack');
    });

    test('restoring stacks that put a card back where it was before it shifted focuses that card', async function (assert) {
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}Person/fadhlan`, format: 'isolated' }]],
      });
      getService('recent-cards-service').add(`${testRealmURL}Pet/mango`);

      await click('[data-test-add-card-left-stack]');
      await click(`[data-test-search-result="${testRealmURL}Pet/mango"]`);
      assert
        .dom(`[data-test-stack-card="${testRealmURL}Pet/mango"]`)
        .isFocused();

      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}Person/fadhlan`, format: 'isolated' }]],
      });

      assert
        .dom(`[data-test-stack-card="${testRealmURL}Person/fadhlan"]`)
        .isFocused('the restored card has focus');
    });

    test('duplicate card in a stack is not allowed', async function (assert) {
      await visitOperatorMode({
        stacks: [
          [
            {
              id: `${testRealmURL}index`,
              format: 'isolated',
            },
          ],
        ],
      });

      await click('[data-test-boxel-filter-list-button="All Cards"]');
      // Simulate simultaneous clicks for spam-clicking
      let cardSelector = `[data-test-operator-mode-stack="0"] [data-test-cards-grid-item="${testRealmURL}Person/fadhlan"] .field-component-card`;
      await Promise.all([click(cardSelector), click(cardSelector)]);

      assert
        .dom(`[data-stack-card="${testRealmURL}Person/fadhlan"]`)
        .exists({ count: 1 });
    });

    test('embedded card from writable realm shows pencil icon in edit mode', async function (assert) {
      await visitOperatorMode({
        stacks: [
          [
            {
              id: `${testRealm2URL}Person/hassan`,
              format: 'edit',
            },
          ],
        ],
      });
      await triggerEvent(
        `[data-test-stack-card="${testRealm2URL}Person/hassan"] [data-test-links-to-editor="pet"] [data-test-field-component-card]`,
        'mouseenter',
      );
      await click(
        `[data-test-overlay-card="${testRealmURL}Pet/mango"] [data-test-overlay-more-options]`,
      );
      assert.dom('[data-test-boxel-menu-item-text="Edit"]').exists();
      await click('[data-test-boxel-menu-item-text="Edit"]');
      assert
        .dom(
          `[data-test-stack-card="${testRealmURL}Pet/mango"] [data-test-card-format="edit"]`,
        )
        .exists('linked card now rendered as a stack item in edit format');
    });

    test('can save mutated card without having opened in stack', async function (assert) {
      await visitOperatorMode({
        stacks: [
          [
            {
              id: `${testRealm2URL}Person/hassan`,
              format: 'isolated',
            },
          ],
        ],
      });
      await click('[data-test-update-and-save-pet]');
      await triggerEvent(
        `[data-test-stack-card="${testRealm2URL}Person/hassan"] [data-test-pet]`,
        'mouseenter',
      );
      await click(
        `[data-test-overlay-card="${testRealmURL}Pet/mango"] [data-test-overlay-more-options]`,
      );
      await click('[data-test-boxel-menu-item-text="Edit"]');
      assert
        .dom(
          `[data-test-stack-card="${testRealmURL}Pet/mango"] [data-test-field="name"] input`,
        )
        .hasValue('Updated Pet');
    });
  });
});
