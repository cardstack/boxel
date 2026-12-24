import { waitFor, waitUntil, click, fillIn } from '@ember/test-helpers';
import GlimmerComponent from '@glimmer/component';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import { Deferred, localId, rri } from '@cardstack/runtime-common';
import type { LooseSingleCardDocument } from '@cardstack/runtime-common';

import OperatorMode from '@cardstack/host/components/operator-mode/container';
import type StoreService from '@cardstack/host/services/store';

import {
  setupRealmCacheTeardown,
  percySnapshot,
  testRealmURL,
  type TestContextWithSave,
  withHeldSave,
} from '../../helpers';
import { renderComponent } from '../../helpers/render-component';

import { setupOperatorModeTests } from './operator-mode/setup';

import type { CardDef } from '@cardstack/base/card-api';

// Waits for the stack item a create pushes. A timeout reports how far the
// create got — whether the chooser closed, how many saves the caller's hold
// has caught, which items the operator-mode state holds, and how many of them
// rendered. Chooser closed with no save held and no new item means the card's
// module is still loading; a held save with no new item means the create is
// waiting on its own save, i.e. it is no longer optimistic; a new item in state
// that never rendered is a rendering problem. The elapsed time is logged on
// success too, so passing runs show how much of the timeout a loaded runner
// uses.
async function waitForNewStackItem(
  selector: string,
  heldSaveCount: () => number,
) {
  let startedAt = performance.now();
  try {
    await waitFor(selector, { timeout: 10000 });
  } catch (e) {
    let stacks = getService('operator-mode-state-service').state?.stacks ?? [];
    throw new Error(
      `${(e as Error).message} after ${Math.round(
        performance.now() - startedAt,
      )}ms; chooser open: ${Boolean(
        document.querySelector('[data-test-card-chooser-modal]'),
      )}; saves held: ${heldSaveCount()}; stack items in state: ${JSON.stringify(
        stacks.map((stack) =>
          stack.map((item) => ({ id: item.id, format: item.format })),
        ),
      )}; rendered stack items: ${
        document.querySelectorAll('[data-test-stack-card-index]').length
      }`,
      { cause: e },
    );
  }
  console.log(
    `new stack item "${selector}" rendered after ${Math.round(
      performance.now() - startedAt,
    )}ms`,
  );
}

module('Integration | operator-mode | basics', function (hooks) {
  let ctx = setupOperatorModeTests(hooks);

  let noop = () => {};

  test('it loads a card and renders its isolated view', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor('[data-test-boxel-card-header-title]');
    await waitFor(
      `[data-test-card-header-realm-icon="https://boxel-images.boxel.ai/icons/Letter-o.png"]`,
    );
    assert
      .dom('[data-test-boxel-card-header-title]')
      .hasText('Person - Fadhlan');
    assert
      .dom(
        `[data-test-card-header-realm-icon="https://boxel-images.boxel.ai/icons/Letter-o.png"]`,
      )
      .exists();
    assert.dom('[data-test-person]').hasText('Fadhlan');
    assert.dom('[data-test-first-letter-of-the-name]').hasText('F');
    assert.dom('[data-test-city]').hasText('Bandung');
    assert.dom('[data-test-country]').hasText('Indonesia');
    assert.dom('[data-test-stack-card]').exists({ count: 1 });
    await waitFor('[data-test-pet="Mango"]');
    await click('[data-test-pet="Mango"]');
    await waitFor(`[data-test-stack-card="${testRealmURL}Pet/mango"]`);
    assert.dom('[data-test-stack-card]').exists({ count: 2 });
    assert.dom('[data-test-stack-card-index="1"]').includesText('Mango');
  });

  test('it renders a card with an error that has does not have a last known good state', async function (assert) {
    // ExplodingCard/exploded has status='boom' from the seed fixture, so
    // its cardTitle compute throws on first index — the entry lands as
    // instance-error with no last-known-good HTML available.
    ctx.setCardInOperatorModeState(`${testRealmURL}ExplodingCard/exploded`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    assert
      .dom('[data-test-boxel-card-header-title]')
      .containsText('Card Error', 'card error title is displayed');
    assert.dom('[data-test-error-message]').containsText('Boom!');
    await percySnapshot(assert);
    await click('[data-test-toggle-details]');
    assert.dom('[data-test-error-details]').exists();
    assert.dom('[data-test-error-stack]').exists();
    assert.strictEqual(
      ctx.operatorModeStateService.state?.submode,
      'interact',
      'in interact mode',
    );
    await click('[data-test-view-in-code-mode-button]');
    assert.strictEqual(
      ctx.operatorModeStateService.state?.submode,
      'code',
      'in code mode',
    );
    assert.strictEqual(
      ctx.operatorModeStateService.state?.codePath,
      `${testRealmURL}ExplodingCard/exploded.json`,
      'codePath is correct',
    );
  });

  test('navigating to an archived realm shows the sealed state, not card chrome or a generic error', async function (assert) {
    // A realm sealed by the archive flag answers content requests with 403 and
    // the X-Boxel-Realm-Archived marker. Intercept the card fetch to reproduce
    // that response and assert the host renders the sealed state.
    let networkService = getService('network');
    networkService.virtualNetwork.mount(
      async (req: Request) => {
        if (req.method === 'GET' && req.url.includes('Person/fadhlan')) {
          return new Response(
            JSON.stringify({
              errors: [
                {
                  status: '403',
                  code: 'archived',
                  title: 'Realm Archived',
                  detail: `Realm ${testRealmURL} is archived`,
                },
              ],
            }),
            {
              status: 403,
              headers: {
                'Content-Type': 'application/vnd.api+json',
                'X-Boxel-Realm-Archived': 'true',
                'X-Boxel-Realm-Url': testRealmURL,
              },
            },
          );
        }
        return null;
      },
      { prepend: true },
    );

    ctx.setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor('[data-test-archived-realm-state]');
    assert
      .dom('[data-test-archived-realm-state]')
      .containsText(
        'This workspace is archived',
        'the sealed/archived state is shown',
      );
    assert
      .dom('[data-test-boxel-card-header-title]')
      .containsText('Workspace Archived', 'the archived header is shown');
    assert
      .dom('[data-test-card-error]')
      .doesNotExist('a generic card error is not shown for an archived realm');
  });

  module(
    'card with an error that has a last known good state',
    function (hooks) {
      // The helper's realm-building beforeEach runs for these tests too, and caches
      // under this module's name, which the outer teardown's prefix cannot match.
      setupRealmCacheTeardown(hooks);

      hooks.beforeEach(async function () {
        // Flip the existing clean ExplodingCard/1 (status='ok', cardTitle
        // resolves to 'Stable Example') to status='boom' so the cardTitle
        // compute throws on the next index. The card's last-known-good HTML
        // — captured by the prior clean indexing pass — survives the flip
        // and is what the operator-mode error renderer shows below.
        await ctx.testRealm.write(
          'ExplodingCard/1.json',
          JSON.stringify({
            data: {
              type: 'card',
              attributes: {
                name: 'Stable Example',
                status: 'boom',
              },
              meta: {
                adoptsFrom: {
                  module: rri('../exploding-card.gts'),
                  name: 'ExplodingCard',
                },
              },
            },
          } as LooseSingleCardDocument),
        );
      });

      test('it renders a card with an error that has a last known good state', async function (assert) {
        ctx.setCardInOperatorModeState(`${testRealmURL}ExplodingCard/1`);
        await renderComponent(
          class TestDriver extends GlimmerComponent {
            <template><OperatorMode @onClose={{noop}} /></template>
          },
        );

        assert
          .dom('[data-test-boxel-card-header-title]')
          .containsText('Card Error', 'card error title is displayed');
        assert
          .dom('[data-test-card-error]')
          .includesText(
            'Stable Example',
            'the last known good HTML is rendered',
          );

        await percySnapshot(assert);

        await click('[data-test-toggle-details]');
        assert.dom('[data-test-error-details]').containsText('Boom!');
        assert.dom('[data-test-error-stack]').exists();
        assert.strictEqual(
          ctx.operatorModeStateService.state?.submode,
          'interact',
          'in interact mode',
        );
        await click('[data-test-view-in-code-mode-button]');
        assert.strictEqual(
          ctx.operatorModeStateService.state?.submode,
          'code',
          'in code mode',
        );
        assert.strictEqual(
          ctx.operatorModeStateService.state?.codePath,
          `${testRealmURL}ExplodingCard/1.json`,
          'codePath is correct',
        );
      });

      test('it has the ability to delete the card that has an error', async function (assert) {
        ctx.setCardInOperatorModeState(`${testRealmURL}ExplodingCard/1`);
        await renderComponent(
          class TestDriver extends GlimmerComponent {
            <template><OperatorMode @onClose={{noop}} /></template>
          },
        );

        await click('[data-test-more-options-button]');
        await click('[data-test-boxel-menu-item-text="Delete Card"]');
        assert
          .dom('[data-test-delete-modal-container]')
          .includesText('Delete the card');
        await click('[data-test-confirm-delete-button]');

        assert
          .dom(`[data-test-stack-card="${testRealmURL}ExplodingCard/1"]`)
          .doesNotExist();
        assert.dom(`[data-test-stack-card="${testRealmURL}index"]`).exists();
      });
    },
  );

  test<TestContextWithSave>('it auto saves the field value', async function (assert) {
    assert.expect(7);
    ctx.setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);

    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor('[data-test-person]');
    await click('[data-test-edit-button]');
    let finishedSaving = false;
    this.onSave((_, json) => {
      if (typeof json === 'string') {
        throw new Error('expected JSON save data');
      }
      finishedSaving = true;
      assert.strictEqual(json.data.attributes?.firstName, 'EditedName');
    });
    fillIn(
      '[data-test-field="firstName"] [data-test-string-input]',
      'EditedName',
    );
    await waitUntil(
      () =>
        document
          .querySelector('[data-test-auto-save-indicator]')
          ?.textContent?.trim() === 'Saving…',
      { timeout: 5000 },
    );
    assert.dom('[data-test-auto-save-indicator]').containsText('Saving…');
    assert.false(finishedSaving, 'save in-flight message is correct');
    await waitUntil(() => finishedSaving, { timeout: 10000 });
    assert.true(finishedSaving, 'finished saving message is correct');
    await waitFor('[data-test-last-saved]');
    assert.dom('[data-test-last-saved]').containsText('Saved');

    ctx.setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);

    await waitFor('[data-test-person="EditedName"]');
    assert.dom('[data-test-person]').hasText('EditedName');
    assert.dom('[data-test-first-letter-of-the-name]').hasText('E');
  });

  test('an error in auto-save is handled gracefully', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}BoomPet/paper`);

    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor('[data-test-pet]');
    await waitFor('[data-test-edit-button]');
    await click('[data-test-edit-button]');
    fillIn('[data-test-field="boom"] input', 'Bad cat!');
    await waitUntil(
      () =>
        document
          .querySelector('[data-test-auto-save-indicator]')
          ?.textContent?.trim() == 'Saving…',
    );
    await waitUntil(
      () =>
        document
          .querySelector('[data-test-auto-save-indicator]')
          ?.textContent?.trim() == 'Failed to save: Boom!',
    );
    await click('[data-test-edit-button]');
    assert
      .dom('[data-test-card-error]')
      .exists('last known good state is displayed in isolated mode');
  });

  test('toggling edit format mutates the StackItem in place (no remount)', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor('[data-test-stack-item-content]');

    let stackBefore = ctx.operatorModeStateService.state.stacks[0];
    let itemBefore = stackBefore[0];
    assert.strictEqual(itemBefore.format, 'isolated', 'starts in isolated');
    let wrapperBefore = document.querySelector(
      '[data-test-stack-item-content]',
    );

    await click('[data-test-edit-button]');
    await waitFor('[data-test-field="firstName"]');

    let stackAfter = ctx.operatorModeStateService.state.stacks[0];
    let itemAfter = stackAfter[0];
    assert.strictEqual(
      itemAfter,
      itemBefore,
      'StackItem instance is preserved (mutated in place, not replaced)',
    );
    assert.strictEqual(itemAfter.format, 'edit', 'format is now edit');

    let wrapperAfter = document.querySelector('[data-test-stack-item-content]');
    assert.strictEqual(
      wrapperAfter,
      wrapperBefore,
      'stack-item content wrapper is the same DOM node (no remount)',
    );

    await click('[data-test-edit-button]');
    await waitFor('[data-test-person]');

    let stackBack = ctx.operatorModeStateService.state.stacks[0];
    assert.strictEqual(
      stackBack[0],
      itemBefore,
      'StackItem identity preserved across edit → isolated round-trip',
    );
    assert.strictEqual(
      stackBack[0].format,
      'isolated',
      'format is back to isolated',
    );
    assert.strictEqual(
      document.querySelector('[data-test-stack-item-content]'),
      wrapperBefore,
      'wrapper still the same DOM node after round-trip',
    );
  });

  test('a 403 from Web Application Firewall is handled gracefully when auto-saving', async function (assert) {
    let networkService = getService('network');
    networkService.virtualNetwork.mount(
      async (req: Request) => {
        if (req.method === 'PATCH' && req.url.includes('test/Pet/buzz')) {
          return new Response(
            '{ message: "Request blocked by Web Application Firewall. See x-blocked-by-waf-rule response header for detail." }',
            {
              status: 403,
              headers: {
                'Content-Type': 'application/json',
                'X-Blocked-By-WAF-Rule': 'CrossSiteScripting_BODY',
              },
            },
          );
        }
        return null;
      },
      { prepend: true },
    );
    ctx.setCardInOperatorModeState(`${testRealmURL}Pet/buzz`);

    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor('[data-test-field="name"]');
    await waitFor('[data-test-edit-button]');
    await click('[data-test-edit-button]');
    fillIn('[data-test-field="name"] input', 'Fuzz');
    await waitUntil(
      () =>
        document
          .querySelector('[data-test-auto-save-indicator]')
          ?.textContent?.trim() == 'Saving…',
      { timeoutMessage: 'Waiting for Saving... to appear' },
    );
    await waitUntil(
      () =>
        document
          .querySelector('[data-test-auto-save-indicator]')
          ?.textContent?.trim() ==
        'Failed to save: Request blocked by Web Application Firewall. X-blocked-by-waf-rule response header specifies rule: CrossSiteScripting_BODY',
      { timeoutMessage: 'Waiting for "Failed to save" to appear' },
    );
    assert
      .dom('[data-test-auto-save-indicator]')
      .containsText(
        'Failed to save: Request blocked by Web Application Firewall. X-blocked-by-waf-rule response header specifies rule: CrossSiteScripting_BODY',
      );
  });

  test('opens workspace chooser after closing the only remaining card on the stack', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);

    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor('[data-test-person]');
    assert.dom('[data-test-person]').isVisible();

    await click('[data-test-close-button]');
    assert
      .dom(`[data-test-stack-card="${testRealmURL}Person/fadhlan"]`)
      .doesNotExist();
    assert.dom(`[data-test-stack-card="${testRealmURL}index"]`).exists();
    await percySnapshot(assert);
  });

  test('displays cards on cards-grid and includes `spec` instances', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}grid`);

    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor(`[data-test-stack-card="${testRealmURL}grid"]`);
    await click('[data-test-boxel-filter-list-button="All Cards"]');
    await waitFor(`[data-test-cards-grid-item]`);

    assert.dom(`[data-test-stack-card-index="0"]`).exists();
    assert.dom(`[data-test-cards-grid-item]`).exists();

    assert
      .dom(`[data-test-cards-grid-item="${testRealmURL}BlogPost/1"] `)
      .includesText('Outer Space Journey');

    assert
      .dom(
        `[data-test-cards-grid-item="${testRealmURL}Spec/publishing-packet"]`,
      )
      .exists('publishing-packet spec is displayed on cards-grid');
    assert
      .dom(`[data-test-cards-grid-item="${testRealmURL}Spec/pet-room"]`)
      .exists('pet-room spec instance is displayed on cards-grid');
  });

  test<TestContextWithSave>('can optimistically create a card using the cards-grid', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}grid`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    let saved = new Deferred<void>();
    let savedCards = new Set<string>();
    this.onSave((url) => {
      savedCards.add(url.href);
      saved.fulfill();
    });

    await waitFor(`[data-test-stack-card="${testRealmURL}grid"]`);
    assert.dom(`[data-test-stack-card-index="0"]`).exists();

    await click(`[data-test-boxel-filter-list-button="All Cards"]`);
    await click('[data-test-create-new-card-button]');
    assert
      .dom('[data-test-card-chooser-modal] [data-test-boxel-header-title]')
      .containsText('Choose a Spec card');
    await waitFor(
      `[data-test-item-button="${testRealmURL}Spec/publishing-packet"]`,
    );
    assert
      .dom(`[data-test-realm="${ctx.realmName}"] [data-test-item-button]`)
      .exists({ count: 3 });

    await click(
      `[data-test-item-button="${testRealmURL}Spec/publishing-packet"]`,
    );

    // The new card's save is held until the callback returns, so "not saved
    // yet" is guaranteed by the hold rather than by how quickly the stack item
    // renders. Choosing the spec still loads the card's module before the item
    // is pushed, which on a loaded runner can take seconds; with no save
    // racing it, the wait for the item can be as long as that load needs.
    let heldSaves = 0;
    await withHeldSave(
      async () => {
        // Not awaited: `click` settles, and the held save keeps a test waiter
        // open until the callback returns.
        click('[data-test-card-chooser-go-button]');
        await waitForNewStackItem(
          '[data-test-stack-card-index="1"] [data-test-field="blogPost"]',
          () => heldSaves,
        );
        assert
          .dom('[data-test-stack-card-index="1"] [data-test-field="blogPost"]')
          .exists();
        assert.strictEqual(
          savedCards.size,
          0,
          'the new card has not been saved yet',
        );
      },
      { onSaveIssued: () => heldSaves++ },
    );

    await saved.promise;
    let packetId = [...savedCards].find((k) => k.includes('PublishingPacket'))!;
    assert.ok(packetId, 'the new card was saved once the hold was released');

    ctx.setCardInOperatorModeState(packetId);
    await waitFor(`[data-test-stack-card="${packetId}"]`);
    assert.dom(`[data-test-stack-card="${packetId}"]`).exists();
  });

  test('can open a card from the cards-grid and close it', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}grid`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor(`[data-test-stack-card="${testRealmURL}grid"]`);
    await waitFor(`[data-test-stack-card-index]`);
    assert.dom(`[data-test-stack-card-index="0"]`).exists();
    await click('[data-test-boxel-filter-list-button="All Cards"]');
    await waitFor(`[data-test-cards-grid-item]`);
    await click(
      `[data-test-cards-grid-item="${testRealmURL}Person/burcu"] .field-component-card`,
    );

    await waitFor(`[data-test-stack-card-index="1"]`);
    assert.dom(`[data-test-stack-card-index="1"]`).exists();
    assert
      .dom(
        `[data-test-stack-card-index="1"] [data-test-boxel-card-header-title]`,
      )
      .includesText('Person');

    await click('[data-test-stack-card-index="1"] [data-test-close-button]');
    await waitFor('[data-test-stack-card-index="1"]', { count: 0 });
    assert.dom(`[data-test-stack-card-index="1"]`).doesNotExist();
  });

  test<TestContextWithSave>('create new card editor opens in the stack at each nesting level', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}grid`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    let savedCards = new Set<string>();
    this.onSave((url) => savedCards.add(url.href));

    await waitFor(`[data-test-stack-card="${testRealmURL}grid"]`);
    assert.dom(`[data-test-stack-card-index="0"]`).exists();
    await click(`[data-test-boxel-filter-list-button="All Cards"]`);

    await click('[data-test-create-new-card-button]');
    await waitFor(
      `[data-test-item-button="${testRealmURL}Spec/publishing-packet"]`,
    );
    assert
      .dom('[data-test-card-chooser-modal] [data-test-boxel-header-title]')
      .containsText('Choose a Spec card');
    assert
      .dom(`[data-test-realm="${ctx.realmName}"] [data-test-item-button]`)
      .exists({ count: 3 });

    await click(
      `[data-test-item-button="${testRealmURL}Spec/publishing-packet"]`,
    );
    await click('[data-test-card-chooser-go-button]');
    await waitFor('[data-test-stack-card-index="1"]');
    assert
      .dom('[data-test-stack-card-index="1"] [data-test-field="blogPost"]')
      .exists();

    await click('[data-test-add-new="blogPost"]');
    await waitFor(`[data-test-card-chooser-modal]`);
    await click(`[data-test-item-button-create-new]`);

    await waitFor(`[data-test-stack-card-index="2"]`);
    assert.dom('[data-test-stack-card-index]').exists({ count: 3 });
    assert
      .dom('[data-test-stack-card-index="2"] [data-test-field="authorBio"]')
      .exists();

    await fillIn(
      '[data-test-stack-card-index="2"] [data-test-field="cardTitle"] [data-test-string-input]',
      'Mad As a Hatter',
    );

    await click(
      '[data-test-stack-card-index="2"] [data-test-field="authorBio"] [data-test-add-new]',
    );
    await waitFor(`[data-test-card-chooser-modal]`);
    await click(`[data-test-item-button-create-new]`);

    await waitFor(`[data-test-stack-card-index="3"]`);

    assert
      .dom('[data-test-field="firstName"] [data-test-string-input]')
      .exists();
    await fillIn(
      '[data-test-field="firstName"] [data-test-string-input]',
      'Alice',
    );
    let authorId = [...savedCards].find((k) => k.includes('Author'))!;
    await waitFor(
      `[data-test-stack-card-index="3"] [data-test-card="${authorId}"]`,
    );
    await fillIn(
      '[data-test-field="lastName"] [data-test-string-input]',
      'Enwunder',
    );

    await click('[data-test-stack-card-index="3"] [data-test-close-button]');
    await waitFor('[data-test-stack-card-index="3"]', { count: 0 });

    await waitUntil(() =>
      /Alice\s*Enwunder/.test(
        document.querySelector(
          '[data-test-stack-card-index="2"] [data-test-field="authorBio"]',
        )!.textContent!,
      ),
    );

    await click('[data-test-stack-card-index="2"] [data-test-close-button]');
    await waitFor('[data-test-stack-card-index="2"]', { count: 0 });
    let packetId = [...savedCards].find((k) => k.includes('PublishingPacket'))!;
    await waitFor(
      `[data-test-stack-card-index="1"] [data-test-card="${packetId}"]`,
    );
    await fillIn(
      '[data-test-stack-card-index="1"] [data-test-field="socialBlurb"] [data-test-text-area-input]',
      `Everyone knows that Alice ran the show in the Brady household. But when Alice’s past comes to light, things get rather topsy turvy…`,
    );
    assert
      .dom('[data-test-stack-card-index="1"] [data-test-field="blogPost"]')
      .containsText('Mad As a Hatter by Alice Enwunder');

    await click('[data-test-stack-card-index="1"] [data-test-edit-button]');

    await waitUntil(() => {
      return document
        .querySelector(
          `[data-test-stack-item-content] >[data-test-card="${packetId}"]`,
        )
        ?.textContent?.includes(
          'Everyone knows that Alice ran the show in the Brady household.',
        );
    });
  });

  test('can close cards by clicking the header of a card deeper in the stack', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}grid`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor(`[data-test-stack-card="${testRealmURL}grid"]`);
    await click('[data-test-boxel-filter-list-button="All Cards"]');
    await waitFor(`[data-test-cards-grid-item]`);
    await click(
      `[data-test-cards-grid-item="${testRealmURL}Person/fadhlan"] .field-component-card`,
    );
    await waitFor(`[data-test-stack-card-index="1"]`);
    assert.dom(`[data-test-stack-card-index="1"]`).exists();
    await waitFor('[data-test-person]');

    await waitFor('[data-test-cards-grid-item]');
    await click('[data-test-cards-grid-item] .field-component-card');
    await waitFor(`[data-test-stack-card-index="2"]`);
    assert.dom(`[data-test-stack-card-index="2"]`).exists();
    await click('[data-test-stack-card-index="0"] [data-test-card-header]');

    await waitFor('[data-test-stack-card-index="2"]', { count: 0 });
    await waitFor('[data-test-stack-card-index="1"]', { count: 0 });

    assert.dom(`[data-test-stack-card-index="2"]`).doesNotExist();
    assert.dom(`[data-test-stack-card-index="1"]`).doesNotExist();
    assert.dom(`[data-test-stack-card-index="0"]`).exists();
  });

  test(`displays realm name as cards grid card title and card's display name as other card titles`, async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}grid`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor(`[data-test-stack-card="${testRealmURL}grid"]`);
    assert.dom(`[data-test-stack-card-header]`).containsText(ctx.realmName);

    await click(`[data-test-boxel-filter-list-button="All Cards"]`);
    await waitFor(`[data-test-cards-grid-item]`);
    await click(
      `[data-test-cards-grid-item="${testRealmURL}Person/fadhlan"] .field-component-card`,
    );
    await waitFor(`[data-test-stack-card-index="1"]`);
    assert.dom(`[data-test-stack-card-index="1"]`).exists();
    assert
      .dom(
        `[data-test-stack-card="${testRealmURL}Person/fadhlan"] [data-test-boxel-card-header-title]`,
      )
      .containsText('Person');

    assert.dom(`[data-test-cards-grid-cards]`).isNotVisible();
    assert.dom(`[data-test-create-new-card-button]`).isNotVisible();
  });

  test('can toggle between custom and base edit template', async function (assert) {
    const cardId = `${testRealmURL}PublishingPacket/story`;
    const customEdit = '[data-test-pubpacket-edit]';
    const baseEdit = '[data-test-base-template="edit"]';

    ctx.setCardInOperatorModeState(cardId, 'edit');
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    assert.dom(`[data-test-stack-card="${cardId}"]`).exists();
    assert.dom(customEdit).exists('custom edit template is shown');
    assert.dom(baseEdit).doesNotExist();

    await click('[data-test-more-options-button]');
    await click('[data-test-boxel-menu-item-text="Toggle Standard View"]');
    assert.dom(baseEdit).exists('switched to base edit template');
    assert.dom(customEdit).doesNotExist();

    await click('[data-test-more-options-button]');
    await click('[data-test-boxel-menu-item-text="Toggle Standard View"]');
    assert.dom(customEdit).exists('custom edit template is restored');

    await click('[data-test-more-options-button]');
    assert
      .dom('[data-test-boxel-menu-item-text="Toggle Standard View"]')
      .exists('Toggle Standard View is offered again');
  });

  test('can toggle between custom and base isolated template', async function (assert) {
    const cardId = `${testRealmURL}PublishingPacket/story`;
    const customIsolated = '[data-test-pubpacket-isolated]';
    const baseIsolated = '[data-test-base-template="isolated"]';

    ctx.setCardInOperatorModeState(cardId);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    assert.dom(`[data-test-stack-card="${cardId}"]`).exists();
    assert.dom(customIsolated).exists('custom isolated template is shown');
    assert.dom(baseIsolated).doesNotExist();

    await click('[data-test-more-options-button]');
    await click('[data-test-boxel-menu-item-text="Toggle Standard View"]');
    assert.dom(baseIsolated).exists('switched to base isolated template');
    assert.dom(customIsolated).doesNotExist();

    await click('[data-test-more-options-button]');
    await click('[data-test-boxel-menu-item-text="Toggle Standard View"]');
    assert.dom(customIsolated).exists('custom isolated template is restored');

    await click('[data-test-more-options-button]');
    assert
      .dom('[data-test-boxel-menu-item-text="Toggle Standard View"]')
      .exists('Toggle Standard View is offered again');
  });

  test('clicking Edit updates an unsaved local-id-backed stack item in place', async function (assert) {
    let store = getService('store') as StoreService;
    let { Person } = (await ctx.loader.import(`${testRealmURL}person`)) as {
      Person: new (...args: unknown[]) => CardDef;
    };
    let instance = new Person({ firstName: 'Unsaved Person' });
    await store.addWithoutPersisting(instance, { realm: testRealmURL });

    ctx.operatorModeStateService.restore({
      stacks: [[{ id: instance[localId], format: 'isolated' }]],
    });
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    assert.dom('[data-test-stack-card-index]').exists({ count: 1 });
    assert.dom('[data-test-person]').hasText('Unsaved Person');

    await click('[data-test-edit-button]');

    assert.dom('[data-test-stack-card-index]').exists({ count: 1 });
    assert.dom('[data-test-field="firstName"] input').exists();
    assert.strictEqual(
      ctx.operatorModeStateService.state.stacks[0][0].id,
      instance[localId],
      'the same local-id-backed stack item is retained',
    );
    assert.strictEqual(
      ctx.operatorModeStateService.state.stacks[0][0].format,
      'edit',
      'the existing stack item switches to edit mode',
    );
  });

  module('expand to full width', function (hooks) {
    // The helper's realm-building beforeEach runs for these tests too, and caches
    // under this module's name, which the outer teardown's prefix cannot match.
    setupRealmCacheTeardown(hooks);

    test('can expand card to full width via more options menu and collapse via header button', async function (assert) {
      let personCard = `${testRealmURL}Person/fadhlan`;
      ctx.setCardInOperatorModeState(personCard);
      await renderComponent(
        class TestDriver extends GlimmerComponent {
          <template><OperatorMode @onClose={{noop}} /></template>
        },
      );
      await waitFor(`[data-test-stack-card="${personCard}"]`);
      assert.dom('[data-test-expand-button]').doesNotExist();

      await click('[data-test-more-options-button]');
      await click('[data-test-boxel-menu-item-text="Expand to Full Width"]');
      assert
        .dom(`[data-test-stack-card="${personCard}"]`)
        .hasClass('expanded', 'stack card has expanded class');

      await click('[data-test-more-options-button]');
      assert
        .dom('[data-test-boxel-menu-item-text="Expand to Full Width"]')
        .doesNotExist(
          '"Expand to full width" is no longer in the menu after expansion',
        );

      await click('[data-test-expand-button="active"]');
      assert
        .dom(`[data-test-stack-card="${personCard}"]`)
        .doesNotHaveClass(
          'expanded',
          'expanded class is removed after collapse',
        );
      assert
        .dom('[data-test-expand-button]')
        .doesNotExist('restore button is gone after collapse');
    });

    test('on a phone-width viewport every card is full width and cannot be restored', async function (assert) {
      let personCard = `${testRealmURL}Person/fadhlan`;
      let petCard = `${testRealmURL}Pet/mango`;
      ctx.operatorModeStateService.isMobileViewport = true;
      ctx.operatorModeStateService.restore({
        stacks: [
          [
            { id: personCard, format: 'isolated' },
            { id: petCard, format: 'isolated' },
          ],
        ],
      });
      await renderComponent(
        class TestDriver extends GlimmerComponent {
          <template><OperatorMode @onClose={{noop}} /></template>
        },
      );
      await waitFor(`[data-test-stack-card="${petCard}"]`);

      assert
        .dom(`[data-test-stack-card="${petCard}"]`)
        .hasClass('expanded', 'the top card is expanded');
      assert
        .dom(`[data-test-stack-card="${personCard}"]`)
        .doesNotHaveClass(
          'buried',
          'the card underneath keeps its own layout for the slide',
        );
      assert
        .dom('[data-test-expand-button]')
        .doesNotExist('there is no restore button');

      await click('[data-test-more-options-button]');
      assert
        .dom('[data-test-boxel-menu-item-text="Copy Card URL"]')
        .exists('the top card’s menu is open');
      assert
        .dom('[data-test-boxel-menu-item-text="Restore Width"]')
        .doesNotExist('there is no Restore Width menu item');
      assert
        .dom('[data-test-boxel-menu-item-text="Expand to Full Width"]')
        .doesNotExist();
    });
  });

  test('can toggle isolated template in place when the stack stores a saved card by local id', async function (assert) {
    const cardId = `${testRealmURL}PublishingPacket/story`;
    const customIsolated = '[data-test-pubpacket-isolated]';
    const baseIsolated = '[data-test-base-template="isolated"]';
    let store = getService('store') as StoreService;
    let packet = (await store.get(cardId)) as CardDef;

    ctx.operatorModeStateService.restore({
      stacks: [[{ id: packet[localId], format: 'isolated' }]],
    });
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    assert.dom('[data-test-stack-card]').exists({ count: 1 });
    assert.dom(customIsolated).exists('custom isolated template is shown');
    assert.dom(baseIsolated).doesNotExist();

    await click('[data-test-more-options-button]');
    await click('[data-test-boxel-menu-item-text="Toggle Standard View"]');
    assert.dom('[data-test-stack-card]').exists({ count: 1 });
    assert.dom(baseIsolated).exists('switched to base isolated template');
    assert.dom(customIsolated).doesNotExist();
    assert.strictEqual(
      ctx.operatorModeStateService.state.stacks[0][0].id,
      packet[localId],
      'the stack item keeps its local id',
    );
    assert.true(
      Boolean(ctx.operatorModeStateService.state.stacks[0][0].useBaseTemplate),
      'the existing stack item toggles to the base template',
    );
  });
});
