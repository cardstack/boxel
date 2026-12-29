import { render } from '@ember/test-helpers';

import { module, test } from 'qunit';

import ContextButton from '@cardstack/host/components/context-button';

import { setupRenderingTest } from '../../helpers/setup';

function background(selector: string) {
  return getComputedStyle(document.querySelector(selector)!).backgroundColor;
}

module('Integration | ContextButton', function (hooks) {
  setupRenderingTest(hooks);

  test('each @size draws a square of its own height', async function (assert) {
    await render(
      <template>
        <ContextButton @label='a' @size='extra-small' data-test-xs />
        <ContextButton @label='b' @size='small' data-test-s />
        <ContextButton @label='c' data-test-base />
        <ContextButton @label='d' @size='tall' data-test-tall />
        <ContextButton
          @label='e'
          @size='extra-small'
          @width='1.25rem'
          @height='1.25rem'
          data-test-xs-full-icon
        />
      </template>,
    );
    for (let [selector, px] of [
      ['[data-test-xs]', 20],
      ['[data-test-s]', 24],
      ['[data-test-base]', 30],
      ['[data-test-tall]', 40],
      ['[data-test-xs-full-icon]', 20],
    ] as const) {
      let button = document.querySelector(selector) as HTMLElement;
      assert.deepEqual(
        [button.offsetWidth, button.offsetHeight],
        [px, px],
        selector,
      );
    }
    assert.strictEqual(
      parseFloat(
        getComputedStyle(
          document.querySelector('[data-test-xs-full-icon] svg')!,
        ).width,
      ),
      20,
      'an icon as wide as its button keeps its size',
    );
  });

  test('an open menu and an active toggle take their variant fill', async function (assert) {
    await render(
      <template>
        {{! template-lint-disable no-inline-styles }}
        <div style='color: rgb(200, 0, 0)'>
          <ContextButton @label='rest' @variant='ghost' data-test-ghost-rest />
          <ContextButton
            @label='open'
            @variant='ghost'
            aria-expanded='true'
            data-test-ghost-open
          />
          <ContextButton
            @label='on'
            @variant='ghost'
            @isToggle={{true}}
            @isActive={{true}}
            data-test-ghost-active
          />
          <span
            style='background-color: color-mix(in oklab, currentColor 25%, transparent)'
            data-test-ghost-open-fill
          ></span>
          <span
            style='background-color: color-mix(in oklab, currentColor 10%, transparent)'
            data-test-ghost-hover-fill
          ></span>
        </div>
        <ContextButton
          @label='on'
          @isActive={{true}}
          data-test-highlight-active
        />
        <span style='background-color: var(--primary)' data-test-primary></span>
      </template>,
    );
    assert.strictEqual(
      background('[data-test-ghost-rest]'),
      'rgba(0, 0, 0, 0)',
      'no fill at rest',
    );
    assert.strictEqual(
      background('[data-test-ghost-open]'),
      background('[data-test-ghost-open-fill]'),
      'an open ghost button is tinted with 25% of its text color',
    );
    assert.strictEqual(
      background('[data-test-ghost-active]'),
      background('[data-test-ghost-hover-fill]'),
      'an active ghost button keeps its 10% hover tint',
    );
    assert.dom('[data-test-ghost-active]').hasAttribute('aria-pressed', 'true');
    assert.strictEqual(
      background('[data-test-highlight-active]'),
      background('[data-test-primary]'),
      'an active highlight button is filled with --primary',
    );
    assert
      .dom('[data-test-highlight-active]')
      .doesNotHaveAttribute('aria-pressed', 'not a toggle without @isToggle');
  });
});
