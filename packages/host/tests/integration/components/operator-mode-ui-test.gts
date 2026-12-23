import {
  waitFor,
  waitUntil,
  click,
  fillIn,
  find,
  settled,
  typeIn,
  triggerEvent,
  triggerKeyEvent,
  blur,
} from '@ember/test-helpers';
import GlimmerComponent from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import { baseRealm, chooseCard, rri } from '@cardstack/runtime-common';

import OperatorMode from '@cardstack/host/components/operator-mode/container';
import { resolvedRealmURLHref } from '@cardstack/host/lib/realm-utils';
import { TypeSummariesResource } from '@cardstack/host/resources/type-summaries';

import { percySnapshot, testRealmURL } from '../../helpers';
import { renderComponent } from '../../helpers/render-component';

import { setupOperatorModeTests } from './operator-mode/setup';

async function copiedBy(selector: string) {
  let original = navigator.clipboard.writeText;
  let copied: string | undefined;
  navigator.clipboard.writeText = async (text: string) => {
    copied = text;
  };
  try {
    await click(selector);
  } finally {
    navigator.clipboard.writeText = original;
  }
  return copied;
}

module('Integration | operator-mode | ui', function (hooks) {
  let ctx = setupOperatorModeTests(hooks);

  let noop = () => {};

  test('displays realm name and URL in tooltip when hovering realm icon', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor('[data-test-boxel-card-header-title]', { timeout: 10000 });
    await waitFor(
      `[data-test-card-header-realm-icon="https://boxel-images.boxel.ai/icons/Letter-o.png"]`,
      { timeout: 10000 },
    );
    assert
      .dom('[data-test-boxel-card-header-title]')
      .hasText('Person - Fadhlan');
    assert
      .dom(
        `[data-test-card-header-realm-icon="https://boxel-images.boxel.ai/icons/Letter-o.png"]`,
      )
      .exists();
    await triggerEvent(`[data-test-card-header-realm-icon]`, 'mouseenter');
    assert
      .dom('[data-test-tooltip-content]')
      .includesText('In Operator Mode Workspace');
    assert
      .dom('[data-test-tooltip-content] [data-test-card-header-realm-url]')
      .hasText('test-realm/test');
    await triggerEvent(`[data-test-card-header-realm-icon]`, 'mouseleave');
    assert
      .dom('[data-test-boxel-card-header-title]')
      .hasText('Person - Fadhlan');
  });

  test(`it has an option to copy the card url`, async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}Person/burcu`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor('[data-test-more-options-button]');
    await click('[data-test-more-options-button]');
    let copied = await copiedBy(
      '[data-test-boxel-menu-item-text="Copy Card URL"]',
    );
    assert.strictEqual(
      copied,
      getService('network').virtualNetwork.keyForIdentifier(
        `${testRealmURL}Person/burcu`,
      ),
      'copies the URL the realm serves the card from',
    );
    assert.dom('[data-test-boxel-menu-item]').doesNotExist();
  });

  test(`click on "links to" the embedded card will open it on the stack`, async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}BlogPost/1`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await click('[data-test-author]');
    await waitFor('[data-test-stack-card-index="1"]');
    assert.dom('[data-test-stack-card-index]').exists({ count: 2 });
    assert
      .dom(
        '[data-test-stack-card-index="1"] [data-test-boxel-card-header-title]',
      )
      .includesText('Author');
  });

  test(`click on "links to" the embedded file will open it on the stack`, async function (assert) {
    let linkedFileId = `${testRealmURL}FileLinkCard/notes.txt`;

    await ctx.testRealm.write(
      'file-link-card.gts',
      `
        import { CardDef, Component, field, contains, linksTo, StringField } from '@cardstack/base/card-api';
        import { FileDef } from '@cardstack/base/file-api';

        export class FileLinkCard extends CardDef {
          static displayName = 'File Link Card';
          @field title = contains(StringField);
          @field attachment = linksTo(FileDef);

          static isolated = class Isolated extends Component<typeof this> {
            <template>
              <h2 data-test-file-link-card-title><@fields.title /></h2>
              <div data-test-file-link-attachment>
                <@fields.attachment />
              </div>
            </template>
          };
        }
      `,
    );

    await ctx.testRealm.write(
      'FileLinkCard/notes.txt',
      'Hello from a file link',
    );
    await ctx.testRealm.write(
      'FileLinkCard/with-file.json',
      JSON.stringify({
        data: {
          type: 'card',
          attributes: {
            title: 'Linked file example',
          },
          relationships: {
            attachment: {
              links: {
                self: './notes.txt',
              },
              data: {
                type: 'file-meta',
                id: './notes.txt',
              },
            },
          },
          meta: {
            adoptsFrom: {
              module: '../file-link-card',
              name: 'FileLinkCard',
            },
          },
        },
      }),
    );

    ctx.setCardInOperatorModeState(`${testRealmURL}FileLinkCard/with-file`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor('[data-test-file-link-attachment] [data-test-card]');
    await click('[data-test-file-link-attachment] [data-test-card]');
    await waitFor('[data-test-stack-card-index="1"]');
    assert.dom('[data-test-stack-card-index]').exists({ count: 2 });
    assert
      .dom(`[data-test-stack-card="${linkedFileId}"]`)
      .exists('linked file opens as a second stack card');
    assert.strictEqual(
      ctx.operatorModeStateService.state?.stacks?.[0]?.[1]?.id,
      linkedFileId,
      'operator mode state targets the linked file',
    );
    assert.strictEqual(
      ctx.operatorModeStateService.state?.stacks?.[0]?.[1]?.type,
      'file',
      'stack item type is file',
    );
  });

  test(`toggles mode switcher`, async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}BlogPost/1`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor('[data-test-submode-switcher]');
    assert.dom('[data-test-submode-switcher]').exists();
    assert.dom('[data-test-submode-switcher]').hasText('Interact');

    await click('[data-test-submode-switcher-button]');

    await click('[data-test-boxel-menu-item-text="Code"]');
    await waitFor('[data-test-submode-switcher]');
    assert.dom('[data-test-submode-switcher]').hasText('Code');
    assert.dom('[data-test-submode-arrow-direction="down"]').exists();

    await click('[data-test-submode-switcher-button]');
    await click('[data-test-boxel-menu-item-text="Interact"]');
    await waitFor('[data-test-submode-switcher]');
    assert.dom('[data-test-submode-switcher]').hasText('Interact');
    assert.dom('[data-test-submode-arrow-direction="down"]').exists();
  });

  test('operator mode stamps the chrome theme on <body> only while it is rendered', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}BlogPost/1`);
    class Mount {
      @tracked operatorMode = true;
    }
    let mount = new Mount();
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          {{#if mount.operatorMode}}
            <OperatorMode @onClose={{noop}} />
          {{/if}}
        </template>
      },
    );
    await waitFor('[data-test-submode-switcher]');
    assert.dom(document.body).hasAttribute('data-theme', 'light');

    mount.operatorMode = false;
    await settled();
    assert
      .dom(document.body)
      .doesNotHaveAttribute(
        'data-theme',
        'host mode and published pages keep the page root theme',
      );
  });

  test('operator mode puts back the data-theme <body> held before it rendered', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}BlogPost/1`);
    class Mount {
      @tracked operatorMode = true;
    }
    let mount = new Mount();
    document.body.setAttribute('data-theme', 'dark');
    try {
      await renderComponent(
        class TestDriver extends GlimmerComponent {
          <template>
            {{#if mount.operatorMode}}
              <OperatorMode @onClose={{noop}} />
            {{/if}}
          </template>
        },
      );
      await waitFor('[data-test-submode-switcher]');
      assert.dom(document.body).hasAttribute('data-theme', 'light');

      mount.operatorMode = false;
      await settled();
      assert.dom(document.body).hasAttribute('data-theme', 'dark');
    } finally {
      // unmount first, so the restore can't run after the cleanup
      mount.operatorMode = false;
      await settled();
      document.body.removeAttribute('data-theme');
    }
  });

  test(`hovering the card url bar realm info shows the realm URL`, async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}BlogPost/1`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor('[data-test-submode-switcher]');
    await click('[data-test-submode-switcher-button]');
    await click('[data-test-boxel-menu-item-text="Code"]');
    await waitFor(
      '[data-test-card-url-bar-realm-info] [data-test-realm-url-tooltip-trigger]',
    );

    await triggerEvent(
      '[data-test-card-url-bar-realm-info] [data-test-realm-url-tooltip-trigger]',
      'mouseenter',
    );
    assert.dom('[data-test-realm-url-tooltip]').hasText('test-realm/test');
  });

  test(`card url bar shows realm info of valid URL`, async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}BlogPost/1`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor('[data-test-submode-switcher]');
    assert.dom('[data-test-submode-switcher]').exists();
    assert.dom('[data-test-submode-switcher]').hasText('Interact');

    await click(
      '[data-test-submode-switcher] .submode-switcher-dropdown-trigger',
    );
    await click('[data-test-boxel-menu-item-text="Code"]');
    await waitFor('[data-test-submode-switcher]');
    assert.dom('[data-test-submode-switcher]').hasText('Code');
    await waitUntil(() =>
      document
        .querySelector('[data-test-card-url-bar-realm-info]')
        ?.textContent?.includes('Operator Mode Workspace'),
    );

    assert.dom('[data-test-card-url-bar]').exists();
    assert
      .dom('[data-test-card-url-bar-realm-info]')
      .hasText('in Operator Mode Workspace');
    assert
      .dom('[data-test-card-url-bar-input]')
      .hasValue(`${testRealmURL}BlogPost/1.json`);

    await fillIn(
      '[data-test-card-url-bar-input]',
      `${testRealmURL}Pet/mango.json`,
    );
    await triggerKeyEvent(
      '[data-test-card-url-bar-input]',
      'keypress',
      'Enter',
    );
    await blur('[data-test-card-url-bar-input]');
    assert
      .dom('[data-test-card-url-bar-realm-info]')
      .hasText('in Operator Mode Workspace');
    assert
      .dom('[data-test-card-url-bar-input]')
      .hasValue(`${testRealmURL}Pet/mango.json`);
    assert.dom('[data-test-card-url-bar-error]').doesNotExist();
  });

  test(`card url bar tells password managers to skip it`, async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}BlogPost/1`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor('[data-test-submode-switcher]');
    await click('[data-test-submode-switcher-button]');
    await click('[data-test-boxel-menu-item-text="Code"]');
    await waitFor('[data-test-card-url-bar-input]');

    let input = '[data-test-card-url-bar-input]';
    assert.dom(input).hasAttribute('autocomplete', 'off');
    assert.dom(input).hasAttribute('data-1p-ignore', '');
    assert.dom(input).hasAttribute('data-lpignore', 'true');
    assert.dom(input).hasAttribute('data-form-type', 'other');
    assert.dom(input).hasAttribute('data-bwignore', '');
  });

  test(`card url bar shows error message when URL is invalid`, async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}BlogPost/1`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor('[data-test-submode-switcher]');
    await click(
      '[data-test-submode-switcher] .submode-switcher-dropdown-trigger',
    );
    await click('[data-test-boxel-menu-item-text="Code"]');

    await waitUntil(() =>
      document
        .querySelector('[data-test-card-url-bar-realm-info]')
        ?.textContent?.includes('Operator Mode Workspace'),
    );
    assert.dom('[data-test-card-url-bar]').exists();
    assert
      .dom('[data-test-card-url-bar-realm-info]')
      .hasText('in Operator Mode Workspace');
    assert
      .dom('[data-test-card-url-bar-input]')
      .hasValue(`${testRealmURL}BlogPost/1.json`);

    await fillIn(
      '[data-test-card-url-bar-input]',
      `${testRealmURL}Pet/NotFoundCard`,
    );
    await triggerKeyEvent(
      '[data-test-card-url-bar-input]',
      'keypress',
      'Enter',
    );
    assert
      .dom('[data-test-card-url-bar-error]')
      .containsText('This resource does not exist');

    await percySnapshot(assert);

    await fillIn('[data-test-card-url-bar-input]', `Wrong URL`);
    await triggerKeyEvent(
      '[data-test-card-url-bar-input]',
      'keypress',
      'Enter',
    );
    assert
      .dom('[data-test-card-url-bar-error]')
      .containsText('Not a valid URL');
  });

  test('user can dismiss url bar error message', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}BlogPost/1`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor('[data-test-submode-switcher]');
    await click(
      '[data-test-submode-switcher] .submode-switcher-dropdown-trigger',
    );
    await click('[data-test-boxel-menu-item-text="Code"]');
    await waitFor('[data-test-submode-switcher]');
    assert.dom('[data-test-submode-switcher]').hasText('Code');

    await waitUntil(() =>
      document
        .querySelector('[data-test-card-url-bar-realm-info]')
        ?.textContent?.includes('Operator Mode Workspace'),
    );
    await fillIn(
      '[data-test-card-url-bar-input]',
      `${testRealmURL}Pet/NotFoundCard`,
    );
    await triggerKeyEvent(
      '[data-test-card-url-bar-input]',
      'keypress',
      'Enter',
    );
    assert.dom('[data-test-card-url-bar-error]').exists();

    await click('[data-test-dismiss-url-error-button]');
    assert.dom('[data-test-card-url-bar-error]').doesNotExist();

    await fillIn(
      '[data-test-card-url-bar-input]',
      `${testRealmURL}Pet/NotFoundCard_2`,
    );
    await triggerKeyEvent(
      '[data-test-card-url-bar-input]',
      'keypress',
      'Enter',
    );
    assert.dom('[data-test-card-url-bar-error]').exists();

    await fillIn(
      '[data-test-card-url-bar-input]',
      `${testRealmURL}Pet/mango.json`,
    );
    await triggerKeyEvent(
      '[data-test-card-url-bar-input]',
      'keypress',
      'Enter',
    );
    assert.dom('[data-test-card-url-bar-error]').doesNotExist();
  });

  test(`card url bar URL reacts to external changes of code path when user is not editing`, async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}BlogPost/1`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor('[data-test-submode-switcher]');
    assert.dom('[data-test-submode-switcher]').exists();
    assert.dom('[data-test-submode-switcher]').hasText('Interact');

    await click(
      '[data-test-submode-switcher] .submode-switcher-dropdown-trigger',
    );
    await waitFor('[data-test-boxel-menu-item-text]');
    await click('[data-test-boxel-menu-item-text="Code"]');
    await waitFor('[data-test-submode-switcher]');
    assert.dom('[data-test-submode-switcher]').hasText('Code');
    await waitUntil(() =>
      document
        .querySelector('[data-test-card-url-bar-realm-info]')
        ?.textContent?.includes('Operator Mode Workspace'),
    );

    assert
      .dom('[data-test-card-url-bar-input]')
      .hasValue(`${testRealmURL}BlogPost/1.json`);

    await ctx.operatorModeStateService.updateCodePath(
      new URL(`${testRealmURL}person.gts`),
    );

    await waitUntil(() =>
      document
        .querySelector('[data-test-card-url-bar-realm-info]')
        ?.textContent?.includes('Operator Mode Workspace'),
    );
    assert
      .dom('[data-test-card-url-bar-input]')
      .hasValue(`${testRealmURL}person.gts`);
  });

  test(`card url bar URL does not react to external changes when user is editing`, async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}BlogPost/1`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor('[data-test-submode-switcher]');
    assert.dom('[data-test-submode-switcher]').exists();
    assert.dom('[data-test-submode-switcher]').hasText('Interact');

    await click(
      '[data-test-submode-switcher] .submode-switcher-dropdown-trigger',
    );
    await click('[data-test-boxel-menu-item-text="Code"]');
    await waitFor('[data-test-submode-switcher]');
    assert.dom('[data-test-submode-switcher]').hasText('Code');
    await waitUntil(() =>
      document
        .querySelector('[data-test-card-url-bar-realm-info]')
        ?.textContent?.includes('Operator Mode Workspace'),
    );

    assert
      .dom('[data-test-card-url-bar-input]')
      .hasValue(`${testRealmURL}BlogPost/1.json`);

    let someRandomText = 'I am still typing a url';
    await typeIn('[data-test-card-url-bar-input]', someRandomText);

    await ctx.operatorModeStateService.updateCodePath(
      new URL(`${testRealmURL}person.gts`),
    );

    assert
      .dom('[data-test-card-url-bar-input]')
      .hasValue(`${testRealmURL}BlogPost/1.json${someRandomText}`);

    blur('[data-test-card-url-bar-input]');

    assert
      .dom('[data-test-card-url-bar-input]')
      .hasValue(`${testRealmURL}BlogPost/1.json${someRandomText}`);
  });

  test('cards-grid "All Cards" group stays cards-only', async function (assert) {
    // Search spans card and file rows in one query, but the "All Cards"
    // group's `not: { eq: { _cardType } }` filter keeps it cards-only:
    // file rows (module files and the cards' own dual-indexed `.json`)
    // never carry `_cardType`, so they drop out via NULL semantics.
    ctx.setCardInOperatorModeState(`${testRealmURL}grid`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor(`[data-test-stack-card="${testRealmURL}grid"]`);
    await click(`[data-test-boxel-filter-list-button="All Cards"]`);
    await waitFor(`[data-test-cards-grid-item]`);

    assert
      .dom(`[data-test-cards-grid-item="${testRealmURL}BlogPost/1"]`)
      .exists(
        { count: 1 },
        'a card appears once — its `.json` file row is not a second grid item',
      );
    assert
      .dom(`[data-test-cards-grid-item="${testRealmURL}blog-post"]`)
      .doesNotExist('a module file row is not an "All Cards" grid item');
  });

  test(`can open and close search sheet`, async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}grid`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor(`[data-test-stack-card="${testRealmURL}grid"]`);
    await click(`[data-test-boxel-filter-list-button="All Cards"]`);
    await waitFor(`[data-test-cards-grid-item]`);

    await click(`[data-test-open-search-field]`);
    assert.dom(`[data-test-search-sheet="search-prompt"]`).exists();

    await click(`[data-test-search-sheet] .search-sheet-content`);
    assert.dom(`[data-test-search-sheet="search-prompt"]`).exists();

    await typeIn(`[data-test-search-field]`, 'A');
    await waitFor('[data-test-search-sheet="search-results"]', {
      timeout: 8000,
    });
    assert.dom(`[data-test-search-sheet="search-results"]`).exists();

    await click(`[data-test-operator-mode-stack]`);
    assert.dom(`[data-test-search-sheet="closed"]`).exists();
  });

  test('search sheet expands to results when realm filter is changed', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}grid`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor(`[data-test-stack-card="${testRealmURL}grid"]`);
    await click(`[data-test-boxel-filter-list-button="All Cards"]`);
    await waitFor(`[data-test-cards-grid-item]`);

    // Open search sheet — should be in prompt (compact) mode
    await click(`[data-test-open-search-field]`);
    assert
      .dom(`[data-test-search-sheet="search-prompt"]`)
      .exists('search sheet starts in prompt mode');

    // Open realm picker and select a specific realm
    const trigger =
      document.querySelector(
        '[data-test-realm-picker] .ember-power-select-trigger',
      ) ?? document.querySelector('[data-test-realm-picker]');
    await click(trigger as HTMLElement);
    await waitFor('.ember-power-select-option', { timeout: 3000 });

    const options = document.querySelectorAll('.ember-power-select-option');
    const testRealmOption = Array.from(options).find((el) =>
      el.textContent?.includes(ctx.realmName),
    );
    assert.ok(testRealmOption, `option for "${ctx.realmName}" should exist`);
    await click(testRealmOption as HTMLElement);

    // Sheet should expand to results mode after selecting a realm filter
    await waitFor('[data-test-search-sheet="search-results"]', {
      timeout: 5000,
    });
    assert
      .dom(`[data-test-search-sheet="search-results"]`)
      .exists('search sheet expands to results after realm filter change');

    // Verify type picker shows all available types
    await click('[data-test-type-picker] [data-test-boxel-picker-trigger]');
    await waitFor('[data-test-boxel-picker-option-row]');
    assert
      .dom('[data-test-boxel-picker-option-row="select-all"]')
      .containsText('Any Type (', 'type picker shows total type count');
    const typeOptionCount = document.querySelectorAll(
      '[data-test-boxel-picker-option-row]:not([data-test-boxel-picker-option-row="select-all"])',
    ).length;
    assert.ok(
      typeOptionCount > 2,
      `type picker shows more than 2 types (got ${typeOptionCount})`,
    );
  });

  test('search sheet expands to results when type filter is changed', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}grid`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor(`[data-test-stack-card="${testRealmURL}grid"]`);
    await click(`[data-test-boxel-filter-list-button="All Cards"]`);
    await waitFor(`[data-test-cards-grid-item]`);

    // Open search sheet — should be in prompt (compact) mode
    await click(`[data-test-open-search-field]`);
    assert
      .dom(`[data-test-search-sheet="search-prompt"]`)
      .exists('search sheet starts in prompt mode');

    // Open type picker and select a specific type
    await click('[data-test-type-picker] [data-test-boxel-picker-trigger]');
    await waitFor('[data-test-boxel-picker-option-row]');

    const typeOptions = document.querySelectorAll(
      '[data-test-boxel-picker-option-row]:not([data-test-boxel-picker-option-row="select-all"])',
    );
    assert.ok(typeOptions.length > 0, 'at least one type option is available');
    let firstOptionId = typeOptions[0].getAttribute(
      'data-test-boxel-picker-option-row',
    );

    // Before selecting, the first type option checkbox should be unchecked
    assert
      .dom(
        `[data-test-boxel-picker-option-row="${firstOptionId}"] .picker-option-row__checkbox--selected`,
      )
      .doesNotExist('type option checkbox is unchecked before selecting');

    await click(typeOptions[0] as HTMLElement);

    // After selecting, the type option checkbox should be checked
    assert
      .dom(
        `[data-test-boxel-picker-option-row="${firstOptionId}"] .picker-option-row__checkbox--selected`,
      )
      .exists('type option checkbox is checked after selecting');

    // Sheet should expand to results mode after selecting a type filter
    await waitFor('[data-test-search-sheet="search-results"]');
    assert
      .dom(`[data-test-search-sheet="search-results"]`)
      .exists('search sheet expands to results after type filter change');

    // Verify type picker shows all available types
    assert
      .dom('[data-test-boxel-picker-option-row="select-all"]')
      .containsText('Any Type (', 'type picker shows total type count');
    const allTypeOptions = document.querySelectorAll(
      '.ember-power-select-options [data-test-boxel-picker-option-row]',
    ).length;
    assert.strictEqual(
      allTypeOptions,
      16,
      `type picker shows 16 types (got ${allTypeOptions})`,
    );
  });

  test('search sheet shows realm picker when expanded and filters by selected realm', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}grid`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor(`[data-test-stack-card="${testRealmURL}grid"]`);
    await click(`[data-test-boxel-filter-list-button="All Cards"]`);
    await waitFor(`[data-test-cards-grid-item]`);

    await click(`[data-test-open-search-field]`);
    assert.dom(`[data-test-search-sheet="search-prompt"]`).exists();
    assert.dom('[data-test-search-sheet-search-bar]').exists();
    assert.dom('[data-test-realm-picker]').exists();
    // Realm picker trigger should show shortLabel "All" for select-all
    assert
      .dom('[data-test-realm-picker] [data-test-boxel-picker-selected-item]')
      .hasText(
        'All',
        'realm picker shows shortLabel "All" when select-all is active',
      );

    // Open realm picker to verify initial state
    const realmPickerTrigger =
      document.querySelector(
        '[data-test-realm-picker] .ember-power-select-trigger',
      ) ?? document.querySelector('[data-test-realm-picker]');
    await click(realmPickerTrigger as HTMLElement);
    await waitFor('.ember-power-select-option', { timeout: 3000 });

    // Initially, select-all should be selected with checked checkbox
    assert
      .dom('[data-test-boxel-picker-option-row="select-all"]')
      .containsText('Select All (', 'realm select-all shows count');
    assert
      .dom(
        '[data-test-boxel-picker-option-row="select-all"] .picker-option-row__checkbox--selected',
      )
      .exists('select-all checkbox is checked by default');

    // Select only the test realm
    assert
      .dom(`[data-test-boxel-picker-option-row="${testRealmURL}"]`)
      .exists(`option for "${ctx.realmName}" should exist`);
    await click(`[data-test-boxel-picker-option-row="${testRealmURL}"]`);

    // Verify the test realm checkbox is checked and select-all is unchecked
    assert
      .dom(
        `[data-test-boxel-picker-option-row="${testRealmURL}"][data-test-boxel-picker-option-selected="true"]`,
      )
      .exists('test realm checkbox is checked after clicking');
    assert
      .dom(
        '[data-test-boxel-picker-option-row="select-all"] .picker-option-row__checkbox--selected',
      )
      .doesNotExist('select-all checkbox is unchecked after selecting a realm');
  });

  test('realm picker lists the current realm first, marked as current', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}grid`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor(`[data-test-stack-card="${testRealmURL}grid"]`);

    await click(`[data-test-open-search-field]`);
    await click('[data-test-realm-picker] [data-test-boxel-picker-trigger]');
    await waitFor('[data-test-boxel-picker-option-row]');

    let realmRows = [
      ...document.querySelectorAll(
        '.ember-power-select-options [data-test-boxel-picker-option-row]',
      ),
    ];
    assert.ok(realmRows.length > 1, 'more than one realm is offered');
    assert.strictEqual(
      realmRows[0].getAttribute('data-test-boxel-picker-option-row'),
      testRealmURL,
      'the current realm is the first realm listed',
    );
    assert
      .dom(realmRows[0])
      .containsText(`${ctx.realmName} (current)`, 'it is marked as current');
    assert
      .dom(realmRows[1])
      .doesNotContainText('(current)', 'no other realm is marked as current');
  });

  // The realm rows in the open menu, in order, read by option id.
  function realmRowIds() {
    return [
      ...document.querySelectorAll(
        '.ember-power-select-options [data-test-boxel-picker-option-row]',
      ),
    ].map((row) => row.getAttribute('data-test-boxel-picker-option-row'));
  }

  test('realm picker shows the selected current realm under one name', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}grid`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor(`[data-test-stack-card="${testRealmURL}grid"]`);
    await click(`[data-test-open-search-field]`);
    await click('[data-test-realm-picker] [data-test-boxel-picker-trigger]');
    await click(`[data-test-boxel-picker-option-row="${testRealmURL}"]`);

    let rows = document.querySelectorAll(
      `[data-test-boxel-picker-option-row="${testRealmURL}"]`,
    );
    assert.strictEqual(rows.length, 2, 'listed as selected and as an option');
    for (let row of rows) {
      assert
        .dom(row)
        .containsText(`${ctx.realmName} (current)`, 'both rows carry the mark');
    }
    assert
      .dom(
        `[data-test-realm-picker] [data-test-boxel-picker-selected-item="${ctx.realmName}"]`,
      )
      .exists('the trigger chip shows the plain name');
  });

  test('realm picker lists the base realm first when a base realm card is open', async function (assert) {
    // The card is opened by the base realm's prefix.
    ctx.setCardInOperatorModeState('@cardstack/base/index');
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor('[data-test-stack-card]');
    await click(`[data-test-open-search-field]`);
    await click('[data-test-realm-picker] [data-test-boxel-picker-trigger]');
    await waitFor('[data-test-boxel-picker-option-row]');

    assert.strictEqual(
      realmRowIds()[0],
      baseRealm.url,
      'the base realm is the first realm listed',
    );
    assert
      .dom(`[data-test-boxel-picker-option-row="${baseRealm.url}"]`)
      .containsText('(current)', 'it is marked as current');
    assert
      .dom(`[data-test-boxel-picker-option-row="${testRealmURL}"]`)
      .doesNotContainText('(current)');
  });

  test('realm picker keeps the usual order when no realm is open', async function (assert) {
    ctx.setCardInOperatorModeState();
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await click(`[data-test-open-search-field]`);
    await click('[data-test-realm-picker] [data-test-boxel-picker-trigger]');
    await waitFor('[data-test-boxel-picker-option-row]');

    let vn = getService('network').virtualNetwork;
    assert.deepEqual(
      realmRowIds(),
      getService('realm-server').availableRealmIdentifiers.map((realm) =>
        resolvedRealmURLHref(vn, realm),
      ),
      'realms are listed in server order',
    );
    assert
      .dom('.ember-power-select-options')
      .doesNotContainText('(current)', 'no realm is marked as current');
  });

  test('card chooser marks the realm of the card being edited as current', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}grid`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor(`[data-test-stack-card="${testRealmURL}grid"]`);

    let chosen = chooseCard(
      {
        filter: { type: { module: rri('@cardstack/base/spec'), name: 'Spec' } },
      },
      {
        offerToCreate: {
          ref: { module: rri('@cardstack/base/spec'), name: 'Spec' },
          relativeTo: undefined,
          // The URL the base realm is served from, a spelling the picker's
          // options don't use, so only a match across spellings finds it.
          realmURL:
            getService('network').virtualNetwork.toURL('@cardstack/base/'),
        },
      },
    );
    // chooseCard is not a test-helper action, so nothing has waited for the
    // chooser to open yet.
    await settled();
    await waitFor('[data-test-search-sheet-section-current]');
    assert
      .dom(
        document
          .querySelector('[data-test-search-sheet-section-current]')!
          .closest('[data-section-sid]'),
      )
      .containsText(
        getService('realm').info(baseRealm.url).name,
        'the results mark the base realm current',
      );

    await click(
      '[data-test-card-chooser-modal] [data-test-realm-picker] [data-test-boxel-picker-trigger]',
    );
    await waitFor('[data-test-boxel-picker-option-row]');
    assert.strictEqual(
      realmRowIds()[0],
      baseRealm.url,
      'the picker lists the same realm first',
    );
    assert
      .dom(`[data-test-boxel-picker-option-row="${baseRealm.url}"]`)
      .containsText('(current)', 'and marks it as current');
    assert
      .dom(`[data-test-boxel-picker-option-row="${testRealmURL}"]`)
      .doesNotContainText('(current)', 'not the realm operator mode has open');

    await click('[data-test-card-chooser-cancel-button]');
    await chosen;
  });

  test('clicking outside search sheet preserves the realm filter', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}grid`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor(`[data-test-stack-card="${testRealmURL}grid"]`);
    await click(`[data-test-boxel-filter-list-button="All Cards"]`);
    await waitFor(`[data-test-cards-grid-item]`);

    // Open search sheet
    await click(`[data-test-open-search-field]`);
    assert.dom(`[data-test-search-sheet="search-prompt"]`).exists();

    // Open realm picker and select a specific realm
    let realmPickerTrigger =
      document.querySelector(
        '[data-test-realm-picker] .ember-power-select-trigger',
      ) ?? document.querySelector('[data-test-realm-picker]');
    await click(realmPickerTrigger as HTMLElement);
    await waitFor('.ember-power-select-option', { timeout: 3000 });

    assert
      .dom(`[data-test-boxel-picker-option-row="${testRealmURL}"]`)
      .exists(`option for "${ctx.realmName}" should exist`);
    await click(`[data-test-boxel-picker-option-row="${testRealmURL}"]`);

    // Verify the test realm checkbox is checked
    assert
      .dom(
        `[data-test-boxel-picker-option-row="${testRealmURL}"][data-test-boxel-picker-option-selected="true"]`,
      )
      .exists('test realm checkbox is checked after clicking');

    // Close by clicking outside
    await click(`[data-test-operator-mode-stack]`);
    assert.dom(`[data-test-search-sheet="closed"]`).exists();

    // Reopen search sheet. A realm filter is an active search (the reopen gate
    // keys on term OR type OR realm), so it reopens straight to the results
    // view rather than the compact prompt.
    await click(`[data-test-open-search-field]`);
    assert.dom(`[data-test-search-sheet="search-results"]`).exists();

    // The realm filter is preserved across a plain close/reopen (only an
    // explicit Cancel or Escape clears it). Reopen the picker and confirm the
    // realm is still checked.
    let reopenedRealmTrigger =
      document.querySelector(
        '[data-test-realm-picker] .ember-power-select-trigger',
      ) ?? document.querySelector('[data-test-realm-picker]');
    await click(reopenedRealmTrigger as HTMLElement);
    await waitFor('.ember-power-select-option', { timeout: 3000 });
    assert
      .dom(
        `[data-test-boxel-picker-option-row="${testRealmURL}"][data-test-boxel-picker-option-selected="true"]`,
      )
      .exists('realm selection is preserved after clicking outside');
  });

  test('displays card in interact mode when clicking `Open in Interact Mode` menu in preview panel', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}grid`);

    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await click(`[data-test-boxel-filter-list-button="All Cards"]`);
    await waitFor(`[data-test-cards-grid-item]`);
    await click(
      `[data-test-cards-grid-item="${testRealmURL}BlogPost/1"] .field-component-card`,
    );

    await waitFor(`[data-test-stack-card="${testRealmURL}BlogPost/1"]`);
    await click(
      `[data-test-stack-card="${testRealmURL}BlogPost/1"] [data-test-edit-button]`,
    );

    await click(
      `[data-test-links-to-editor="authorBio"] [data-test-author="Alien"]`,
    );
    await waitFor(`[data-test-stack-card="${testRealmURL}Author/1"]`);

    assert.dom(`[data-test-stack-card]`).exists({ count: 3 });
    assert.dom(`[data-test-stack-card="${testRealmURL}grid"]`).exists();
    assert.dom(`[data-test-stack-card="${testRealmURL}BlogPost/1"]`).exists();
    assert.dom(`[data-test-stack-card="${testRealmURL}Author/1"]`).exists();

    await click(
      '[data-test-submode-switcher] .submode-switcher-dropdown-trigger',
    );
    await click('[data-test-boxel-menu-item-text="Code"]');
    await waitFor('[data-test-submode-switcher]');
    assert.dom('[data-test-submode-switcher]').hasText('Code');

    await fillIn(
      '[data-test-card-url-bar-input]',
      `${testRealmURL}Pet/mango.json`,
    );
    await triggerKeyEvent(
      '[data-test-card-url-bar-input]',
      'keypress',
      'Enter',
    );
    await blur('[data-test-card-url-bar-input]');
    assert
      .dom('[data-test-card-url-bar-realm-info]')
      .hasText('in Operator Mode Workspace');
    assert
      .dom('[data-test-card-url-bar-input]')
      .hasValue(`${testRealmURL}Pet/mango.json`);
    await click(`[data-test-more-options-button]`);
    await click(`[data-test-boxel-menu-item-text="Open in Interact Mode"]`);

    await waitFor(`[data-test-stack-card]`);
    assert.dom(`[data-test-stack-card]`).exists({ count: 2 });
    assert.dom(`[data-test-stack-card="${testRealmURL}index"]`).exists();
    assert.dom(`[data-test-stack-card="${testRealmURL}Pet/mango"]`).exists();
  });

  // The stack's motion region plays a card's entrance when the card is
  // inserted. A card that changes format, or that is uncovered, is kept: the
  // same element, so no entrance plays for it.
  test('editing a card and finishing keeps the same stack card element', async function (assert) {
    let cardSelector = `[data-test-stack-card="${testRealmURL}Person/fadhlan"]`;
    ctx.setCardInOperatorModeState(`${testRealmURL}Person/fadhlan`);

    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );

    await waitFor(cardSelector);
    let cardElement = find(cardSelector);
    await click(`${cardSelector} [data-test-edit-button]`);
    assert.strictEqual(
      find(cardSelector),
      cardElement,
      'entering edit keeps the card element',
    );

    await click('[data-test-edit-button]');
    await waitFor(cardSelector);
    assert.strictEqual(
      find(cardSelector),
      cardElement,
      'finishing editing keeps the card element',
    );
  });

  test('closing the top card keeps the element of the card it uncovers', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}grid`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor(`[data-test-stack-card="${testRealmURL}grid"]`);

    await click(`[data-test-boxel-filter-list-button="All Cards"]`);
    await waitFor(`[data-test-cards-grid-item]`);
    await click(
      `[data-test-cards-grid-item="${testRealmURL}Person/fadhlan"] .field-component-card`,
    );
    await waitFor(`[data-test-stack-card-index="1"]`);
    let gridElement = find(`[data-test-stack-card-index="0"]`);
    await click(`[data-test-stack-card-index="1"] [data-test-close-button]`);

    assert.dom(`[data-test-stack-card-index="1"]`).doesNotExist();
    assert.strictEqual(
      find(`[data-test-stack-card-index="0"]`),
      gridElement,
      'the uncovered card keeps its element',
    );
  });

  test('stack item with custom header color does not lose the color when opening other cards in the stack', async function (assert) {
    const cardId = `${testRealmURL}PublishingPacket/story`;
    const customStyle = {
      backgroundColor: 'rgb(102, 56, 255)',
      color: 'rgb(255, 255, 255)',
    };
    ctx.setCardInOperatorModeState(cardId);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    assert.dom(`[data-test-stack-card="${cardId}"]`).exists();
    assert
      .dom(`[data-stack-card="${cardId}"] [data-test-card-header]`)
      .hasStyle(customStyle);

    await click(`[data-test-card="${testRealmURL}BlogPost/1"]`);
    assert.dom(`[data-test-stack-card="${testRealmURL}BlogPost/1"]`).exists();
    assert
      .dom(
        `[data-stack-card="${testRealmURL}BlogPost/1"] [data-test-card-header]`,
      )
      .hasStyle({
        backgroundColor: 'rgb(255, 255, 255)',
        color: 'rgb(0, 0, 0)',
      });
    assert
      .dom(`[data-stack-card="${cardId}"] [data-test-card-header]`)
      .hasStyle(customStyle);

    await click(
      `[data-stack-card="${testRealmURL}BlogPost/1"] [data-test-close-button]`,
    );
    await waitFor(`[data-test-stack-card="${testRealmURL}BlogPost/1"]`, {
      count: 0,
    });
    assert
      .dom(`[data-stack-card="${cardId}"] [data-test-card-header]`)
      .hasStyle(customStyle);
  });

  test('search sheet shows type picker in the search bar', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}grid`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor(`[data-test-stack-card="${testRealmURL}grid"]`);
    await click(`[data-test-boxel-filter-list-button="All Cards"]`);
    await waitFor(`[data-test-cards-grid-item]`);

    await click(`[data-test-open-search-field]`);
    assert.dom(`[data-test-search-sheet="search-prompt"]`).exists();
    assert.dom('[data-test-search-sheet-search-bar]').exists();
    assert
      .dom('[data-test-type-picker]')
      .exists('type picker is shown in search bar');
    assert
      .dom('[data-test-type-picker] [data-test-boxel-picker-trigger-label]')
      .hasText('Type', 'type picker label is "Type"');
    assert
      .dom('[data-test-type-picker] [data-test-boxel-picker-selected-item]')
      .hasText(
        'Any',
        'type picker shows shortLabel "Any" when select-all is active',
      );
  });

  test('type picker options reflect card types in search results', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}grid`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor(`[data-test-stack-card="${testRealmURL}grid"]`);
    await click(`[data-test-boxel-filter-list-button="All Cards"]`);
    await waitFor(`[data-test-cards-grid-item]`);

    // Open search sheet and search for a term that matches 'Pet' cards
    await click(`[data-test-open-search-field]`);
    await typeIn('[data-test-search-field]', 'Mango');
    await click('[data-test-search-sheet] .search-sheet-content');
    await waitFor('[data-test-search-label]', { timeout: 8000 });
    // Allow type options to propagate from search results to the picker
    await settled();

    // The type picker should now have "Pet" as an option (Pet/mango card matched)
    await click('[data-test-type-picker] [data-test-boxel-picker-trigger]');
    await waitFor('[data-test-boxel-picker-option-row]');

    assert
      .dom('[data-test-boxel-picker-option-row="select-all"]')
      .exists('"Any" option is present');
    assert
      .dom('[data-test-boxel-picker-option-row="select-all"]')
      .containsText('Any Type (', 'select-all option shows count');

    // Verify at least one non-select-all type option is shown
    const typeOptions = document.querySelectorAll(
      '[data-test-boxel-picker-option-row]:not([data-test-boxel-picker-option-row="select-all"])',
    );
    assert.ok(
      typeOptions.length > 0,
      'at least one card type option appears based on search results',
    );
  });

  test('clicking outside search sheet preserves the type filter selection', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}grid`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor(`[data-test-stack-card="${testRealmURL}grid"]`);
    await click(`[data-test-boxel-filter-list-button="All Cards"]`);
    await waitFor(`[data-test-cards-grid-item]`);

    // Open search and get results to populate type options
    await click(`[data-test-open-search-field]`);
    await typeIn('[data-test-search-field]', 'Mango');
    await click('[data-test-search-sheet] .search-sheet-content');
    await waitFor('[data-test-search-label]', { timeout: 8000 });
    await settled();

    // Select a type option in the picker
    await click('[data-test-type-picker] [data-test-boxel-picker-trigger]');
    await waitFor('[data-test-boxel-picker-option-row]');

    const typeOptions = document.querySelectorAll(
      '[data-test-boxel-picker-option-row]:not([data-test-boxel-picker-option-row="select-all"])',
    );

    if (typeOptions.length > 0) {
      await click(typeOptions[0] as HTMLElement);

      // Confirm a type is selected (selected items shown in trigger)
      assert
        .dom('[data-test-type-picker] [data-test-boxel-picker-selected-item]')
        .exists('a type is selected in the picker');
    }

    // Close search sheet by clicking outside
    await click(`[data-test-operator-mode-stack]`);
    assert.dom(`[data-test-search-sheet="closed"]`).exists();

    // Reopen — the persisted search term brings the sheet straight back to the
    // results view with the type filter still applied (only an explicit Cancel
    // or Escape clears it).
    await click(`[data-test-open-search-field]`);
    assert.dom(`[data-test-search-sheet="search-results"]`).exists();
    assert
      .dom('[data-test-search-field]')
      .hasValue('Mango', 'the search term is preserved after clicking outside');

    if (typeOptions.length > 0) {
      // A specific type is still selected — its remove button is present (the
      // select-all "Any" option never renders one).
      assert
        .dom('[data-test-type-picker] [data-test-boxel-picker-remove-button]')
        .exists(
          'the type filter selection is preserved after clicking outside',
        );
    }
  });

  test('type options derived from realm types when no search term, sorted alphabetically', async function (assert) {
    let recentCardsService = getService('recent-cards-service');
    recentCardsService.add(`${testRealmURL}Pet/mango`);
    recentCardsService.add(`${testRealmURL}Person/fadhlan`);
    recentCardsService.add(`${testRealmURL}BlogPost/1`);

    ctx.setCardInOperatorModeState(`${testRealmURL}grid`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor(`[data-test-stack-card="${testRealmURL}grid"]`);
    await click(`[data-test-boxel-filter-list-button="All Cards"]`);
    await waitFor(`[data-test-cards-grid-item]`);

    // Open search sheet (no search term)
    await click(`[data-test-open-search-field]`);
    assert.dom(`[data-test-search-sheet="search-prompt"]`).exists();
    await settled();

    // Open type picker dropdown
    await click('[data-test-type-picker] [data-test-boxel-picker-trigger]');
    await waitFor('[data-test-boxel-picker-option-row]');
    // Wait for all pages to load via infinite scroll
    await waitFor('[data-test-boxel-picker-option-label="Pet"]');

    // "Any Type" (select-all) should be present with count
    assert
      .dom('[data-test-boxel-picker-option-row="select-all"]')
      .exists('"Any Type" option is present');
    assert
      .dom('[data-test-boxel-picker-option-row="select-all"]')
      .containsText(
        'Any Type (17)',
        'select-all shows count of all realm types',
      );

    // Type options should include types from the realm
    assert
      .dom('[data-test-boxel-picker-option-label="Blog Post"]')
      .exists('Blog Post type option present from realm types');
    assert
      .dom('[data-test-boxel-picker-option-label="Person"]')
      .exists('Person type option present from realm types');
    assert
      .dom('[data-test-boxel-picker-option-label="Pet"]')
      .exists('Pet type option present from realm types');

    // Verify alphabetical order by label
    const optionRows = [
      ...document.querySelectorAll(
        '[data-test-boxel-picker-option-row]:not([data-test-boxel-picker-option-row="select-all"])',
      ),
    ];
    const optionLabels = optionRows.map(
      (row) => row.getAttribute('data-test-boxel-picker-option-label') ?? '',
    );
    const sorted = [...optionLabels].sort((a, b) => a.localeCompare(b));
    assert.deepEqual(
      optionLabels,
      sorted,
      'type options are sorted alphabetically',
    );
  });

  test('type options show all realm types even without recent cards', async function (assert) {
    // Do NOT add any recent cards — types still come from the realm
    ctx.setCardInOperatorModeState(`${testRealmURL}grid`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor(`[data-test-stack-card="${testRealmURL}grid"]`);
    await click(`[data-test-boxel-filter-list-button="All Cards"]`);
    await waitFor(`[data-test-cards-grid-item]`);

    // Open search sheet (no search term, no recent cards)
    await click(`[data-test-open-search-field]`);
    assert.dom(`[data-test-search-sheet="search-prompt"]`).exists();
    await settled();

    // Open type picker dropdown
    await click('[data-test-type-picker] [data-test-boxel-picker-trigger]');
    await waitFor('[data-test-boxel-picker-option-row]');
    // Wait until the "Pet" type option is visible
    await waitFor('[data-test-boxel-picker-option-label="Pet"]');

    assert
      .dom('[data-test-boxel-picker-option-row="select-all"]')
      .exists('"Any Type" option is present');
    assert
      .dom('[data-test-boxel-picker-option-row="select-all"]')
      .containsText(
        'Any Type (17)',
        'select-all shows count of all realm types',
      );

    const nonSelectAllOptions = document.querySelectorAll(
      '[data-test-boxel-picker-option-row]:not([data-test-boxel-picker-option-row="select-all"])',
    );
    assert.strictEqual(
      nonSelectAllOptions.length,
      16,
      'all realm types are shown even without recent cards',
    );
  });

  test('selecting a specific type filters search results and recent cards', async function (assert) {
    let recentCardsService = getService('recent-cards-service');
    recentCardsService.add(`${testRealmURL}Pet/mango`);
    recentCardsService.add(`${testRealmURL}Person/fadhlan`);

    ctx.setCardInOperatorModeState(`${testRealmURL}grid`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor(`[data-test-stack-card="${testRealmURL}grid"]`);
    await click(`[data-test-boxel-filter-list-button="All Cards"]`);
    await waitFor(`[data-test-cards-grid-item]`);

    // Open search sheet and search for a broad term
    await click(`[data-test-open-search-field]`);
    await typeIn('[data-test-search-field]', 'Mango');
    await click('[data-test-search-sheet] .search-sheet-content');
    await waitFor('[data-test-search-label]', { timeout: 8000 });
    await settled();

    // Open type picker and select 'Pet'
    await click('[data-test-type-picker] [data-test-boxel-picker-trigger]');
    await waitFor('[data-test-boxel-picker-option-label="Pet"]');
    await click('[data-test-boxel-picker-option-label="Pet"]');

    // Verify selected chip shows 'Pet'
    assert
      .dom('[data-test-type-picker] [data-test-boxel-picker-selected-item]')
      .exists('Pet type is selected');

    // Search results should only show Pet cards
    assert
      .dom(`[data-test-search-result="${testRealmURL}Pet/mango"]`)
      .exists('Pet/mango is visible in search results');

    // Recent cards should only show Pet cards
    assert
      .dom(`[data-test-recent-card-result="${testRealmURL}Person/fadhlan"]`)
      .doesNotExist(
        'Person/fadhlan is hidden from recent cards when Pet type is selected',
      );
  });

  test('multi-type selection shows cards of all selected types, deselect-all reverts', async function (assert) {
    let recentCardsService = getService('recent-cards-service');
    recentCardsService.add(`${testRealmURL}Pet/mango`);
    recentCardsService.add(`${testRealmURL}Person/fadhlan`);
    recentCardsService.add(`${testRealmURL}BlogPost/1`);

    ctx.setCardInOperatorModeState(`${testRealmURL}grid`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor(`[data-test-stack-card="${testRealmURL}grid"]`);
    await click(`[data-test-boxel-filter-list-button="All Cards"]`);
    await waitFor(`[data-test-cards-grid-item]`);

    // Open search and search for broad term to get multiple types
    await click(`[data-test-open-search-field]`);
    await typeIn('[data-test-search-field]', 'a');
    await click('[data-test-search-sheet] .search-sheet-content');
    await waitFor('[data-test-search-label]', { timeout: 8000 });
    await settled();

    // Open type picker and select 'Pet', then 'Person'
    await click('[data-test-type-picker] [data-test-boxel-picker-trigger]');
    await waitFor('[data-test-boxel-picker-option-label="Pet"]');
    await click('[data-test-boxel-picker-option-label="Pet"]');
    await waitFor('[data-test-boxel-picker-option-row]');
    await click('[data-test-boxel-picker-option-label="Person"]');

    // Both Pet and Person recent cards should be visible
    assert
      .dom(`[data-test-recent-card-result="${testRealmURL}Pet/mango"]`)
      .exists('Pet/mango is visible with multi-type selection');
    assert
      .dom(`[data-test-recent-card-result="${testRealmURL}Person/fadhlan"]`)
      .exists('Person/fadhlan is visible with multi-type selection');
    // BlogPost should be hidden
    assert
      .dom(`[data-test-recent-card-result="${testRealmURL}BlogPost/1"]`)
      .doesNotExist(
        'BlogPost/1 is hidden when only Pet and Person types selected',
      );

    // Deselect all specific types by clicking remove buttons
    while (
      document.querySelector(
        '[data-test-type-picker] [data-test-boxel-picker-remove-button]',
      )
    ) {
      await click(
        '[data-test-type-picker] [data-test-boxel-picker-remove-button]',
      );
    }

    // Should revert to "Any Type" — all cards visible, no remove buttons
    assert
      .dom('[data-test-type-picker] [data-test-boxel-picker-remove-button]')
      .doesNotExist('no specific type selections remain after deselecting all');
    assert
      .dom(`[data-test-recent-card-result="${testRealmURL}BlogPost/1"]`)
      .exists('BlogPost/1 is visible again after reverting to Any Type');
  });

  test('type selection persists when search term changes if type still available', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}grid`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor(`[data-test-stack-card="${testRealmURL}grid"]`);
    await click(`[data-test-boxel-filter-list-button="All Cards"]`);
    await waitFor(`[data-test-cards-grid-item]`);

    // Search for 'Mango' to get Pet results
    await click(`[data-test-open-search-field]`);
    await typeIn('[data-test-search-field]', 'Mango');
    await click('[data-test-search-sheet] .search-sheet-content');
    await waitFor('[data-test-search-label]', { timeout: 8000 });
    await settled();

    // Select 'Pet' type
    await click('[data-test-type-picker] [data-test-boxel-picker-trigger]');
    await waitFor('[data-test-boxel-picker-option-label="Pet"]');
    await click('[data-test-boxel-picker-option-label="Pet"]');

    // Verify 'Pet' is selected
    assert
      .dom('[data-test-type-picker] [data-test-boxel-picker-selected-item]')
      .exists('Pet type is selected');

    // Change search to 'Ma' — still matches Mango (Pet)
    await fillIn('[data-test-search-field]', '');
    await typeIn('[data-test-search-field]', 'Ma');
    await click('[data-test-search-sheet] .search-sheet-content');
    await waitFor('[data-test-search-label]', { timeout: 8000 });
    await settled();

    // Pet selection should persist since Pet type is still in options
    assert
      .dom('[data-test-type-picker] [data-test-boxel-picker-selected-item]')
      .exists('Pet type selection persists after search change');

    // Now change search to something that won't match Pet results
    await fillIn('[data-test-search-field]', '');
    await typeIn('[data-test-search-field]', 'Fadhlan');
    await click('[data-test-search-sheet] .search-sheet-content');
    await waitFor('[data-test-search-label]', { timeout: 8000 });
    await settled();

    // Pet selection should persist — type options come from the realm,
    // not search results, so they don't change with search term
    assert
      .dom('[data-test-type-picker] [data-test-boxel-picker-selected-item]')
      .exists(
        'type selection persists since type options are realm-level, not search-dependent',
      );
  });

  test('type filter works with search term together', async function (assert) {
    let recentCardsService = getService('recent-cards-service');
    recentCardsService.add(`${testRealmURL}Pet/mango`);
    recentCardsService.add(`${testRealmURL}Person/fadhlan`);

    ctx.setCardInOperatorModeState(`${testRealmURL}grid`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor(`[data-test-stack-card="${testRealmURL}grid"]`);
    await click(`[data-test-boxel-filter-list-button="All Cards"]`);
    await waitFor(`[data-test-cards-grid-item]`);

    // Search for 'a' — broad term matching multiple card types
    await click(`[data-test-open-search-field]`);
    await typeIn('[data-test-search-field]', 'a');
    await click('[data-test-search-sheet] .search-sheet-content');
    await waitFor('[data-test-search-label]', { timeout: 8000 });
    await settled();

    // Verify both realm picker and type picker are present
    assert.dom('[data-test-realm-picker]').exists('realm picker is accessible');
    assert.dom('[data-test-type-picker]').exists('type picker is accessible');

    // Select 'Pet' type
    await click('[data-test-type-picker] [data-test-boxel-picker-trigger]');
    await waitFor('[data-test-boxel-picker-option-label="Pet"]');
    await click('[data-test-boxel-picker-option-label="Pet"]');

    // Only Pet cards should be visible in search results
    assert
      .dom(`[data-test-search-result="${testRealmURL}Pet/mango"]`)
      .exists('Pet/mango visible when Pet type selected with search term');

    // Person results should be hidden
    assert
      .dom(`[data-test-search-result="${testRealmURL}Person/fadhlan"]`)
      .doesNotExist(
        'Person/fadhlan hidden in search results when Pet type selected',
      );
  });

  test('type options show icons in the picker', async function (assert) {
    let recentCardsService = getService('recent-cards-service');
    recentCardsService.add(`${testRealmURL}Person/fadhlan`);

    ctx.setCardInOperatorModeState(`${testRealmURL}grid`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor(`[data-test-stack-card="${testRealmURL}grid"]`);
    await click(`[data-test-boxel-filter-list-button="All Cards"]`);
    await waitFor(`[data-test-cards-grid-item]`);

    // Search for 'Mango' to get Pet results with icons from search
    await click(`[data-test-open-search-field]`);
    await typeIn('[data-test-search-field]', 'Mango');
    await click('[data-test-search-sheet] .search-sheet-content');
    await waitFor('[data-test-search-label]', { timeout: 8000 });
    await settled();

    // Open type picker
    await click('[data-test-type-picker] [data-test-boxel-picker-trigger]');
    await waitFor('[data-test-boxel-picker-option-row]');

    // Verify at least one option row has an icon element
    const iconElements = document.querySelectorAll(
      '[data-test-boxel-picker-option-row]:not([data-test-boxel-picker-option-row="select-all"]) .picker-option-row__icon',
    );
    assert.ok(
      iconElements.length > 0,
      'at least one type option shows an icon',
    );
  });

  test('clearing type picker search restores all types and preserves selection', async function (assert) {
    ctx.setCardInOperatorModeState(`${testRealmURL}grid`);
    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template><OperatorMode @onClose={{noop}} /></template>
      },
    );
    await waitFor(`[data-test-stack-card="${testRealmURL}grid"]`);
    await click(`[data-test-boxel-filter-list-button="All Cards"]`);
    await waitFor(`[data-test-cards-grid-item]`);

    // Open search sheet
    await click(`[data-test-open-search-field]`);
    assert.dom(`[data-test-search-sheet="search-prompt"]`).exists();
    await settled();

    // Open type picker and wait for options to load
    await click('[data-test-type-picker] [data-test-boxel-picker-trigger]');
    await waitFor('[data-test-boxel-picker-option-row]');
    await waitFor('[data-test-boxel-picker-option-label="Pet"]');

    // Count initial options
    let initialOptionCount = document.querySelectorAll(
      '[data-test-boxel-picker-option-row]:not([data-test-boxel-picker-option-row="select-all"])',
    ).length;
    assert.ok(
      initialOptionCount > 1,
      'multiple type options are shown initially',
    );

    // Search for a specific type in the type picker search
    await fillIn('[data-test-boxel-picker-search] input', 'Pet');

    // Filtered results should show fewer options
    let filteredOptionCount = document.querySelectorAll(
      '[data-test-boxel-picker-option-row]:not([data-test-boxel-picker-option-row="select-all"])',
    ).length;
    assert.ok(
      filteredOptionCount <= initialOptionCount,
      'search filters the type options',
    );

    // Select Pet
    await click('[data-test-boxel-picker-option-label="Pet"]');

    // Pet checkbox should be checked after selecting
    assert
      .dom(
        '[data-test-boxel-picker-option-label="Pet"] .picker-option-row__checkbox--selected',
      )
      .exists('Pet checkbox is checked after selecting');

    // Clear the type picker search
    await fillIn('[data-test-boxel-picker-search] input', '');

    // All types should be restored
    await waitFor('[data-test-boxel-picker-option-label="Person"]');
    let restoredOptionCount = document.querySelectorAll(
      '.ember-power-select-options [data-test-boxel-picker-option-row]:not([data-test-boxel-picker-option-row="select-all"])',
    ).length;
    assert.strictEqual(
      restoredOptionCount,
      initialOptionCount,
      'all type options are restored after clearing search',
    );

    // Pet should still be selected with checked checkbox
    assert
      .dom(
        '[data-test-type-picker] [data-test-boxel-picker-selected-item="Pet"]',
      )
      .exists('Pet selection is preserved after clearing search');
    assert
      .dom(
        '[data-test-boxel-picker-option-label="Pet"] .picker-option-row__checkbox--selected',
      )
      .exists('Pet checkbox is still checked after clearing search');
  });

  test('selected types are preserved after clearing type search when selection is beyond first page', async function (assert) {
    // Use a small page size so selected types may not be in the first page
    let originalPageSize = TypeSummariesResource.PAGE_SIZE;
    TypeSummariesResource.PAGE_SIZE = 3;

    try {
      ctx.setCardInOperatorModeState(`${testRealmURL}grid`);
      await renderComponent(
        class TestDriver extends GlimmerComponent {
          <template><OperatorMode @onClose={{noop}} /></template>
        },
      );
      await waitFor(`[data-test-stack-card="${testRealmURL}grid"]`);
      await click(`[data-test-boxel-filter-list-button="All Cards"]`);
      await waitFor(`[data-test-cards-grid-item]`);

      // Open search sheet
      await click(`[data-test-open-search-field]`);
      assert.dom(`[data-test-search-sheet="search-prompt"]`).exists();
      await settled();

      // Open type picker and wait for initial options to load
      await click('[data-test-type-picker] [data-test-boxel-picker-trigger]');
      await waitFor('[data-test-boxel-picker-option-row]');

      // Search for "Pet" in the type picker to find it (may be beyond first page)
      await fillIn('[data-test-boxel-picker-search] input', 'Pet');
      await waitFor('[data-test-boxel-picker-option-label="Pet"]');

      // Select Pet
      await click('[data-test-boxel-picker-option-label="Pet"]');
      assert
        .dom(
          '[data-test-type-picker] [data-test-boxel-picker-selected-item="Pet"]',
        )
        .exists('Pet is selected');
      assert
        .dom(
          '[data-test-boxel-picker-option-label="Pet"] .picker-option-row__checkbox--selected',
        )
        .exists('Pet checkbox is checked after selecting');

      // Clear the type picker search — this triggers a fresh fetch from page 0
      // With PAGE_SIZE=3, Pet (alphabetically late) wouldn't be in the first page
      // The recursive fetch should load additional pages to find it
      await fillIn('[data-test-boxel-picker-search] input', '');

      // Pet should still be selected after clearing the search
      assert
        .dom(
          '[data-test-type-picker] [data-test-boxel-picker-selected-item="Pet"]',
        )
        .exists(
          'Pet selection is preserved even when it is beyond the first page of results',
        );
      assert
        .dom(
          '[data-test-boxel-picker-option-label="Pet"] .picker-option-row__checkbox--selected',
        )
        .exists(
          'Pet checkbox is still checked after clearing search beyond first page',
        );
    } finally {
      TypeSummariesResource.PAGE_SIZE = originalPageSize;
    }
  });

  test('type picker total count reflects API total, not loaded options count', async function (assert) {
    // Use a small page size so only some types are loaded initially
    let originalPageSize = TypeSummariesResource.PAGE_SIZE;
    TypeSummariesResource.PAGE_SIZE = 3;

    try {
      ctx.setCardInOperatorModeState(`${testRealmURL}grid`);
      await renderComponent(
        class TestDriver extends GlimmerComponent {
          <template><OperatorMode @onClose={{noop}} /></template>
        },
      );
      await waitFor(`[data-test-stack-card="${testRealmURL}grid"]`);
      await click(`[data-test-boxel-filter-list-button="All Cards"]`);
      await waitFor(`[data-test-cards-grid-item]`);

      // Open search sheet
      await click(`[data-test-open-search-field]`);
      assert.dom(`[data-test-search-sheet="search-prompt"]`).exists();
      await settled();

      // Open type picker
      await click('[data-test-type-picker] [data-test-boxel-picker-trigger]');
      await waitFor('[data-test-boxel-picker-option-row]');

      // "Any Type" count should reflect the total from the API (15 types),
      // not just the currently loaded page (3 types with PAGE_SIZE=3)
      assert
        .dom('[data-test-boxel-picker-option-row="select-all"]')
        .containsText(
          'Any Type (17)',
          'select-all shows total count from API, not loaded options count',
        );
    } finally {
      TypeSummariesResource.PAGE_SIZE = originalPageSize;
    }
  });
});
