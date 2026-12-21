import { BoxelSelect } from '@cardstack/boxel-ui/components';
import {
  click,
  render,
  triggerEvent,
  triggerKeyEvent,
} from '@ember/test-helpers';
import { module, test } from 'qunit';

import { setupRenderingTest } from '../../helpers';

const OPTIONS = ['Green', 'Oolong'];
const noop = () => {};

module('Integration | Component | select', function (hooks) {
  setupRenderingTest(hooks);

  test('choosing an option leaves focus on the trigger', async function (assert) {
    await render(
      <template>
        <BoxelSelect
          @options={{OPTIONS}}
          @onChange={{noop}}
          @renderInPlace={{true}}
          data-test-select
          as |option|
        >
          <span data-test-select-option>{{option}}</span>
        </BoxelSelect>
      </template>,
    );
    let trigger = document.querySelector('[data-test-select]') as HTMLElement;
    await click(trigger);
    let oolong = Array.from(
      document.querySelectorAll('[data-test-select-option]'),
    ).find((o) => o.textContent?.trim() === 'Oolong') as HTMLElement;
    // only the click, where the option is chosen; what a mousedown does to
    // focus is the caller's to manage
    await triggerEvent(oolong, 'click');
    assert.strictEqual(
      document.activeElement,
      trigger,
      'focus stays on the trigger, so a focus-out handler around the select does not read the pick as leaving',
    );
  });

  test('with a search box, the last option scrolls into view inside the dropdown', async function (assert) {
    let manyOptions = Array.from({ length: 12 }, (_, i) => `Option ${i + 1}`);
    await render(
      <template>
        <BoxelSelect
          @options={{manyOptions}}
          @onChange={{noop}}
          @searchEnabled={{true}}
          @renderInPlace={{true}}
          data-test-select
          as |option|
        >
          <span data-test-select-option>{{option}}</span>
        </BoxelSelect>
      </template>,
    );
    await click('[data-test-select]');
    // the dropdown is ember-basic-dropdown's, found through the id its
    // trigger names
    let trigger = document.querySelector('[data-test-select]') as HTMLElement;
    let dropdown = document.getElementById(
      trigger.getAttribute('aria-controls') ?? '',
    ) as HTMLElement;
    let list = dropdown.querySelector(
      '[data-test-boxel-select-options]',
    ) as HTMLElement;
    assert
      .dom("input[type='search']", dropdown)
      .exists('the search box sits above the list');
    assert.true(
      list.scrollHeight > list.clientHeight,
      'the options overflow the list, so it scrolls',
    );

    list.scrollTop = list.scrollHeight;
    let options = dropdown.querySelectorAll('[data-test-select-option]');
    let last = options[options.length - 1] as HTMLElement;
    let dropdownBox = dropdown.getBoundingClientRect();
    let lastBox = last.getBoundingClientRect();
    assert.strictEqual(last.textContent?.trim(), 'Option 12');
    assert.true(
      lastBox.bottom <= dropdownBox.bottom,
      `the last option (bottom ${lastBox.bottom}) ends inside the dropdown (bottom ${dropdownBox.bottom})`,
    );
    assert.true(
      list.getBoundingClientRect().bottom <= dropdownBox.bottom,
      'the list ends inside the dropdown, so no row sits under its clip',
    );
  });

  test('with a search box, arrowing down keeps the highlighted option in view', async function (assert) {
    let manyOptions = Array.from({ length: 12 }, (_, i) => `Option ${i + 1}`);
    await render(
      <template>
        <BoxelSelect
          @options={{manyOptions}}
          @onChange={{noop}}
          @searchEnabled={{true}}
          @renderInPlace={{true}}
          data-test-select
          as |option|
        >
          <span data-test-select-option>{{option}}</span>
        </BoxelSelect>
      </template>,
    );
    await click('[data-test-select]');
    let trigger = document.querySelector('[data-test-select]') as HTMLElement;
    let dropdown = document.getElementById(
      trigger.getAttribute('aria-controls') ?? '',
    ) as HTMLElement;
    let list = dropdown.querySelector(
      '[data-test-boxel-select-options]',
    ) as HTMLElement;
    let search = dropdown.querySelector("input[type='search']") as HTMLElement;

    for (let step = 1; step < manyOptions.length; step++) {
      await triggerKeyEvent(search, 'keydown', 'ArrowDown');
      let highlighted = list.querySelector(
        "[role='option'][aria-current]",
      ) as HTMLElement;
      let listBox = list.getBoundingClientRect();
      let optionBox = highlighted.getBoundingClientRect();
      assert.true(
        optionBox.top >= listBox.top && optionBox.bottom <= listBox.bottom,
        `${highlighted.textContent?.trim()} (${optionBox.top}–${optionBox.bottom}) is inside the list (${listBox.top}–${listBox.bottom})`,
      );
    }
    assert.strictEqual(
      list.querySelector("[role='option'][aria-current]")?.textContent?.trim(),
      'Option 12',
      'the last option is reached',
    );
  });

  test("a caller's one-class rule overrides the disabled state", async function (assert) {
    // BoxelSelect's disabled rule out-specifies a single class, so the
    // caller wins only while that rule sits in a cascade layer
    let style = document.createElement('style');
    style.textContent = '.caller-select { background-color: rgb(1, 2, 3); }';
    document.head.append(style);
    try {
      await render(
        <template>
          <BoxelSelect
            @options={{OPTIONS}}
            @onChange={{noop}}
            @disabled={{true}}
            class='caller-select'
            data-test-select
            as |option|
          >
            {{option}}
          </BoxelSelect>
        </template>,
      );
      assert
        .dom('[data-test-select]')
        .hasStyle({ backgroundColor: 'rgb(1, 2, 3)' });
    } finally {
      style.remove();
    }
  });
});
