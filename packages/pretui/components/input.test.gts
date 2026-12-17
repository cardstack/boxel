// Pretui — Input and the controls built on its TextControl: the message rows
// and their wiring, where the caller's attributes land, and the inline-style
// rule the secure origin's policy sets.
//
// No assertion touches a computed style: `boxel test` stamps the scoped-css
// attribute and delivers no stylesheet.
import { module, test } from 'qunit';
import { render, click, settled } from '@ember/test-helpers';
import { tracked } from '@glimmer/tracking';
import { setupCardTest } from '@cardstack/host/tests/helpers';
// Named PretInput so template-lint's rules for Ember's built-in <Input>,
// which rewrite `@disabled` to `disabled` when fixing, don't apply here.
import { Input as PretInput } from './input';
import { Textarea } from './textarea';
import { PasswordInput } from './password-input';
import { SearchInput } from './search-input';
import { UrlInput } from './url-input';
import { NumberInput } from './number-input';

class InputState {
  @tracked invalid = true;
}

function q(sel: string): HTMLElement {
  return document.querySelector(sel) as HTMLElement;
}
function ids(el: Element, attr: string): string[] {
  return (el.getAttribute(attr) ?? '').split(/\s+/).filter(Boolean);
}

module('Pretui | components/input', function (hooks) {
  setupCardTest(hooks);

  test('an invalid Input is described by its note, its error row and its helper row', async function (assert) {
    await render(<template>
      <p id='note'>Shown on your profile.</p>
      <PretInput
        @invalid={{true}}
        @errorMessage='Enter your name.'
        @helperText='As it appears on your ID.'
        @describedBy='note'
        data-test-name
      />
    </template>);
    let input = q('[data-test-name]');
    let error = q('[data-test-pretui-text-control-error]');
    let helper = q('[data-test-pretui-text-control-helper]');
    assert.strictEqual(error.textContent?.trim(), 'Enter your name.');
    assert.strictEqual(helper.textContent?.trim(), 'As it appears on your ID.');
    assert.deepEqual(
      ids(input, 'aria-describedby'),
      ['note', error.id, helper.id],
      "the caller's ids first, then the error row, then the helper row",
    );
    assert.strictEqual(input.getAttribute('aria-errormessage'), error.id);
    assert.strictEqual(input.getAttribute('aria-invalid'), 'true');
  });

  test('a valid Input has no error row, and a disabled one keeps only its helper row', async function (assert) {
    await render(<template>
      <PretInput
        @errorMessage='Enter your name.'
        @helperText='As it appears on your ID.'
        data-test-name
      />
    </template>);
    let input = q('[data-test-name]');
    assert.notOk(q('[data-test-pretui-text-control-error]'), 'valid: no error row');
    assert.false(input.hasAttribute('aria-invalid'));
    assert.false(input.hasAttribute('aria-errormessage'));
    assert.deepEqual(ids(input, 'aria-describedby'), [
      q('[data-test-pretui-text-control-helper]').id,
    ]);

    await render(<template>
      <PretInput
        @invalid={{true}}
        @disabled={{true}}
        @errorMessage='Enter your name.'
        @helperText='As it appears on your ID.'
        data-test-name
      />
    </template>);
    input = q('[data-test-name]');
    assert.notOk(q('[data-test-pretui-text-control-error]'), 'disabled: no error row');
    assert.false(input.hasAttribute('aria-invalid'), 'disabled: not invalid');
    assert.false(input.hasAttribute('aria-errormessage'));
    assert.deepEqual(
      ids(input, 'aria-describedby'),
      [q('[data-test-pretui-text-control-helper]').id],
      'disabled: described by the helper row alone',
    );
  });

  test('an error that appears later lands in a live region that was already there', async function (assert) {
    let state = new InputState();
    state.invalid = false;
    await render(<template>
      <PretInput @invalid={{state.invalid}} @errorMessage='Enter your name.' />
    </template>);
    let live = q('[data-test-pretui-input] [aria-live="polite"]');
    assert.ok(live, 'the live region renders while the field is valid');
    state.invalid = true;
    await settled();
    assert.strictEqual(
      q('[data-test-pretui-input] [aria-live="polite"]'),
      live,
      'the same region',
    );
    assert.ok(
      live.querySelector('[data-test-pretui-text-control-error]'),
      'the error row renders inside it',
    );
  });

  test('a search Input stays a search input', async function (assert) {
    await render(<template><PretInput @type='search' data-test-find /></template>);
    assert.strictEqual(q('[data-test-find]').getAttribute('type'), 'search');
  });

  test('Input and the controls built on TextControl render no style attribute', async function (assert) {
    await render(<template>
      <PretInput @type='search' data-test-a />
      <Textarea data-test-b />
      <PasswordInput data-test-c />
      <SearchInput data-test-d />
      <UrlInput data-test-e />
      <NumberInput data-test-f />
    </template>);
    for (let hook of ['a', 'b', 'c', 'd', 'e', 'f']) {
      let control = q(`[data-test-${hook}]`);
      assert.false(control.hasAttribute('style'), `data-test-${hook}`);
    }
    assert.strictEqual(
      document.querySelectorAll('[data-test-pretui-text-control][style]').length,
      0,
    );
  });

  test("the typed inputs put the caller's attributes on the control", async function (assert) {
    await render(<template>
      <PasswordInput aria-label='Password' data-test-password />
      <SearchInput aria-label='Find' data-test-search />
      <UrlInput aria-label='Website' data-test-url />
      <NumberInput aria-label='Seats' data-test-number />
    </template>);
    for (let hook of ['password', 'search', 'url', 'number']) {
      assert.strictEqual(
        q(`[data-test-${hook}]`).tagName,
        'INPUT',
        `data-test-${hook} is on the input`,
      );
    }
    assert.strictEqual(q('[data-test-search]').getAttribute('aria-label'), 'Find');
  });

  test("PasswordInput's reveal keeps its label and carries its state in aria-pressed", async function (assert) {
    await render(<template><PasswordInput @value='hunter2' data-test-password /></template>);
    let reveal = q('[data-test-pretui-password-reveal]');
    assert.strictEqual(reveal.getAttribute('aria-label'), 'Show password');
    assert.strictEqual(reveal.getAttribute('aria-pressed'), 'false');
    assert.strictEqual(reveal.getAttribute('type'), 'button');

    await click(reveal);
    assert.strictEqual(q('[data-test-password]').getAttribute('type'), 'text');
    assert.strictEqual(reveal.getAttribute('aria-label'), 'Show password');
    assert.strictEqual(reveal.getAttribute('aria-pressed'), 'true');
  });

  test("SearchInput's clear button is labeled and empties the field", async function (assert) {
    let last: string | undefined;
    const onInput = (v: string) => (last = v);
    await render(<template><SearchInput @value='tea' @onInput={{onInput}} data-test-search /></template>);
    let clear = q('[data-test-pretui-search-clear]');
    assert.strictEqual(clear.getAttribute('aria-label'), 'Clear search');
    assert.strictEqual(clear.getAttribute('type'), 'button');
    await click(clear);
    assert.strictEqual(last, '');
    assert.strictEqual(document.activeElement, q('[data-test-search]'), 'focus stays in the field');
  });
});
