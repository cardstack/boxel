// Pretui — Input and the controls built on its TextControl: the message rows
// and their wiring, where the caller's attributes land, and the inline-style
// rule the secure origin's policy sets.
//
// No assertion touches a computed style: `boxel test` stamps the scoped-css
// attribute and delivers no stylesheet.
import { module, test } from 'qunit';
import { render, click, settled, fillIn, blur } from '@ember/test-helpers';
import { on } from '@ember/modifier';
import { tracked } from '@glimmer/tracking';
import { setupCardTest } from '@cardstack/host/tests/helpers';
// Named PretInput so template-lint's rules for Ember's built-in <Input>,
// which rewrite `@disabled` to `disabled` when fixing, don't apply here.
import { Input as PretInput } from './input';
import { Button } from './button';
import { Field } from './field';
import { Textarea } from './textarea';
import { PasswordInput } from './password-input';
import { SearchInput } from './search-input';
import { UrlInput } from './url-input';
import { NumberInput } from './number-input';

class InputState {
  @tracked invalid = true;
  @tracked disabled = true;
  @tracked suffix: string | undefined;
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

  test('only a field that asks to announce errors has a live region', async function (assert) {
    await render(<template>
      <PretInput @invalid={{true}} @errorMessage='Enter your name.' />
      <UrlInput data-test-site />
      <NumberInput @value={{500}} @max={{100}} />
    </template>);
    await fillIn('[data-test-site]', 'not a url');
    await blur('[data-test-site]');
    await fillIn('[data-test-site]', 'still not a url');
    assert.strictEqual(
      document.querySelectorAll('[data-test-pretui-text-control-error]').length,
      3,
      'every field shows its error',
    );
    assert.notOk(
      document.querySelector('[aria-live]'),
      'none of them announces it',
    );
  });

  test('with @announceErrors, an error that appears later lands in a live region that was already there', async function (assert) {
    let state = new InputState();
    state.invalid = false;
    await render(<template>
      <PretInput
        @invalid={{state.invalid}}
        @errorMessage='Enter your name.'
        @announceErrors={{true}}
      />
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

  test('native disabled follows the field through validation, clear and reveal', async function (assert) {
    let state = new InputState();
    await render(<template>
      <PretInput
        disabled={{state.disabled}}
        @invalid={{true}}
        @errorMessage='Enter a name.'
        @helperText='Public name'
        data-test-name
      />
      <SearchInput disabled={{state.disabled}} @value='tea' />
      <PasswordInput disabled={{state.disabled}} />
    </template>);
    let input = q('[data-test-name]');
    let helper = q('[data-test-pretui-text-control-helper]');
    let checkDisabled = () => {
      assert.notOk(q('[data-test-pretui-search-clear]'));
      assert.true(q('[data-test-pretui-password-reveal]').hasAttribute('disabled'));
      assert.notOk(q('[data-test-pretui-text-control-error]'));
      assert.false(input.hasAttribute('aria-invalid'));
      assert.false(input.hasAttribute('aria-errormessage'));
      assert.deepEqual(ids(input, 'aria-describedby'), [helper.id]);
    };
    checkDisabled();
    state.disabled = false;
    await settled();
    assert.ok(q('[data-test-pretui-search-clear]'));
    assert.false(q('[data-test-pretui-password-reveal]').hasAttribute('disabled'));
    assert.strictEqual(input.getAttribute('aria-invalid'), 'true');
    assert.deepEqual(ids(input, 'aria-describedby'), [
      q('[data-test-pretui-text-control-error]').id,
      helper.id,
    ]);
    state.disabled = true;
    await settled();
    checkDisabled();
  });

  test('only an invalid field that nothing describes shows the alert icon', async function (assert) {
    let state = new InputState();
    await render(<template>
      <PretInput @invalid={{state.invalid}} data-test-bare />
      <Textarea @invalid={{state.invalid}} />
      <PretInput @invalid={{true}} @errorMessage='Enter a name.' />
      <p id='name-note'>Start with a letter.</p>
      <PretInput @invalid={{true}} @describedBy='name-note' />
    </template>);
    let marker = '[data-test-pretui-text-control-icon]';
    assert.strictEqual(
      document.querySelectorAll(marker).length,
      2,
      'an error row or a @describedBy note replaces the icon',
    );
    assert.strictEqual(q(marker).getAttribute('aria-hidden'), 'true');
    assert.strictEqual(q('[data-test-bare]').dataset['hasEnd'], 'icon', 'the text keeps clear of it');
    state.invalid = false;
    await settled();
    assert.notOk(q(marker), 'a valid field shows no icon');
  });

  test('a prefix and suffix describe the Input before its note and error', async function (assert) {
    await render(<template>
      <p id='price-note'>Before tax.</p>
      <PretInput
        @prefix='$'
        @suffix='per kg'
        @value='-4'
        @invalid={{true}}
        @errorMessage='Enter a price above 0.'
        @describedBy='price-note'
        data-test-price
      />
    </template>);
    let input = q('[data-test-price]');
    assert.deepEqual(
      ids(input, 'aria-describedby').map(
        (id) => document.getElementById(id)?.textContent?.trim(),
      ),
      ['$', 'per kg', 'Before tax.', 'Enter a price above 0.'],
    );
    assert.strictEqual((input as HTMLInputElement).value, '-4', 'the value leaves them out');
  });

  test('an invalid Input with only a prefix still shows the alert icon', async function (assert) {
    await render(<template><PretInput @prefix='$' @invalid={{true}} /></template>);
    assert.ok(
      q('[data-test-pretui-text-control-icon]'),
      'a prefix describes the entry, not what is wrong with it',
    );
  });

  test('the alert icon follows the suffix, and only without a message', async function (assert) {
    await render(<template>
      <PretInput @suffix='kg' @invalid={{true}} data-test-bare />
      <PretInput @type='search' @suffix='files' @invalid={{true}} data-test-search />
      <PretInput
        @suffix='kg'
        @invalid={{true}}
        @errorMessage='Enter a weight.'
        data-test-message
      />
      <PretInput @suffix='kg' @invalid={{true}} @describedBy='note' data-test-described />
      <p id='note'>Enter a weight.</p>
    </template>);
    let icons = (name: string) => [
      ...q(`[data-test-${name}]`)
        .closest('[data-test-pretui-input]')!
        .querySelectorAll('[data-test-pretui-text-control-icon]'),
    ];
    for (let name of ['bare', 'search']) {
      assert.strictEqual(icons(name).length, 1, `${name}: one icon`);
      assert.strictEqual(
        icons(name)[0].previousElementSibling?.textContent?.trim(),
        name === 'bare' ? 'kg' : 'files',
        `${name}: right after the suffix`,
      );
    }
    assert.strictEqual(icons('message').length, 0, 'an error message stands in for it');
    assert.strictEqual(icons('described').length, 0, "so does the caller's own message");
  });

  test("a Field's status icon goes after a text suffix and describes the Input", async function (assert) {
    await render(<template>
      <Field @statusTone='success' as |controlId|>
        <PretInput @controlId={{controlId}} @suffix='kg' data-test-weight />
      </Field>
    </template>);
    let icons = document.querySelectorAll('[data-test-pretui-text-control-icon]');
    assert.strictEqual(icons.length, 1, 'one icon');
    assert.strictEqual(icons[0].previousElementSibling?.textContent?.trim(), 'kg');
    assert.deepEqual(
      ids(q('[data-test-weight]'), 'aria-describedby').map((id) => {
        let el = document.getElementById(id);
        return el?.getAttribute('aria-label') ?? el?.textContent?.trim();
      }),
      ['kg', 'Success'],
    );
  });

  test('clicking a prefix or suffix focuses the Input', async function (assert) {
    await render(<template>
      <PretInput @prefix='$' @suffix='per kg' data-test-price />
    </template>);
    for (let affix of ['prefix', 'suffix']) {
      await click(`[data-test-pretui-input-${affix}]`);
      assert.strictEqual(document.activeElement, q('[data-test-price]'), affix);
      await blur('[data-test-price]');
    }
  });

  test('an icon and a button in the blocks replace the text and keep their own behavior', async function (assert) {
    let submits = 0;
    let submit = (event: Event) => {
      event.preventDefault();
      submits++;
    };
    await render(<template>
      <form {{on 'submit' submit}}>
        <PretInput @prefix='$' @suffix='kg' @helperText='A link.' data-test-url>
          <:prefix><svg data-test-glyph width='14' height='14' aria-hidden='true' /></:prefix>
          <:suffix><Button type='submit' data-test-add>Add</Button></:suffix>
        </PretInput>
      </form>
    </template>);
    let input = q('[data-test-url]');
    assert.strictEqual(input.dataset['prefixed'], 'true', 'the box draws the edge');
    assert.strictEqual(input.dataset['suffixed'], 'true');
    assert.strictEqual(q('[data-test-pretui-input-prefix]').textContent?.trim(), '');
    assert.strictEqual(q('[data-test-pretui-input-suffix]').textContent?.trim(), 'Add');
    assert.deepEqual(
      ids(input, 'aria-describedby').map(
        (id) => document.getElementById(id)?.textContent?.trim(),
      ),
      ['A link.'],
      "the button's label doesn't describe the entry",
    );
    assert.strictEqual(
      q('[data-test-add]').parentElement,
      q('[data-test-pretui-input-suffix]'),
      "the block's styles reach only its own child",
    );
    await click('[data-test-add]');
    assert.strictEqual(submits, 1);
    assert.notStrictEqual(document.activeElement, input, 'the button keeps its click');
    await click('[data-test-glyph]');
    assert.strictEqual(document.activeElement, input, 'the icon focuses the entry');
  });

  test('the alert icon stays before a button in the suffix block', async function (assert) {
    await render(<template>
      <PretInput @invalid={{true}}>
        <:suffix><button type='button' data-test-add>Add</button></:suffix>
      </PretInput>
    </template>);
    let [first, second, ...rest] = document.querySelectorAll(
      '[data-test-pretui-text-control-icon], [data-test-add]',
    );
    assert.strictEqual(first, q('[data-test-pretui-text-control-icon]'));
    assert.strictEqual(second, q('[data-test-add]'));
    assert.strictEqual(rest.length, 0, 'one icon');
  });

  test('a suffix keeps its own order in right-to-left text', async function (assert) {
    await render(<template>
      <div dir='rtl'><PretInput @suffix='.example.com' /></div>
    </template>);
    let text = document
      .createTreeWalker(q('[data-test-pretui-input-suffix]'), NodeFilter.SHOW_TEXT)
      .nextNode()!;
    let left = (index: number) => {
      let range = document.createRange();
      range.setStart(text, index);
      range.setEnd(text, index + 1);
      return range.getBoundingClientRect().left;
    };
    assert.true(left(0) < left(1), 'the leading dot stays in front');
  });

  test('a suffix that arrives late keeps the entry and its focus', async function (assert) {
    let state = new InputState();
    await render(<template>
      <PretInput @prefix='#' @suffix={{state.suffix}} data-test-username />
    </template>);
    let input = q('[data-test-username]');
    assert.notOk(q('[data-test-pretui-input-suffix]'), 'no empty suffix');
    await fillIn(input, 'someone');
    input.focus();
    state.suffix = 'boxel.ai';
    await settled();
    assert.strictEqual(q('[data-test-pretui-input-suffix]').textContent?.trim(), 'boxel.ai');
    assert.strictEqual(q('[data-test-username]'), input, 'the same input');
    assert.strictEqual((input as HTMLInputElement).value, 'someone');
    assert.strictEqual(document.activeElement, input);
  });

  test('a disabled fieldset suppresses errors until it is enabled again', async function (assert) {
    let state = new InputState();
    await render(<template>
      <fieldset disabled={{state.disabled}}>
        <Textarea @invalid={{true}} data-test-summary />
      </fieldset>
    </template>);
    let summary = q('[data-test-summary]');
    assert.false(summary.hasAttribute('aria-invalid'));
    state.disabled = false;
    await settled();
    assert.strictEqual(summary.getAttribute('aria-invalid'), 'true');
  });

  test('NumberInput and UrlInput read @describedBy before their own error', async function (assert) {
    let state = new InputState();
    await render(<template>
      <p id='seats-note'>Seats per table.</p>
      <p id='site-note'>Public website.</p>
      <NumberInput
        @value={{if state.invalid 15 5}}
        @max={{10}}
        @describedBy='seats-note'
        data-test-seats
      />
      <UrlInput @describedBy='site-note' data-test-site />
    </template>);
    let seats = q('[data-test-seats]');
    let site = q('[data-test-site]');
    let errorOf = (el: Element) =>
      el.closest('[data-test-pretui-number-input], [data-test-pretui-url-input]')!
        .querySelector('[data-test-pretui-text-control-error]')!.id;
    assert.deepEqual(ids(seats, 'aria-describedby'), ['seats-note', errorOf(seats)]);
    state.invalid = false;
    await settled();
    assert.deepEqual(ids(seats, 'aria-describedby'), ['seats-note']);

    await fillIn(site, 'invalid');
    await blur(site);
    assert.deepEqual(ids(site, 'aria-describedby'), ['site-note', errorOf(site)]);
    await fillIn(site, 'https://example.com');
    assert.deepEqual(ids(site, 'aria-describedby'), ['site-note']);
  });

  test('a search Input stays a search input', async function (assert) {
    await render(<template><PretInput @type='search' data-test-find /></template>);
    assert.strictEqual(q('[data-test-find]').getAttribute('type'), 'search');
  });

  test('Input and the controls built on TextControl render no style attribute', async function (assert) {
    await render(<template>
      <PretInput @type='search' @prefix='in' @suffix='files' data-test-a />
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
    await render(<template>
      <PasswordInput type='text' @revealable={{false}} data-test-masked />
      <PasswordInput type='password' data-test-password />
    </template>);
    assert.strictEqual(q('[data-test-masked]').getAttribute('type'), 'password');
    let reveal = q('[data-test-pretui-password-reveal]');
    assert.strictEqual(reveal.getAttribute('aria-label'), 'Show password');
    assert.strictEqual(reveal.getAttribute('aria-pressed'), 'false');
    assert.strictEqual(reveal.getAttribute('type'), 'button');

    await click(reveal);
    assert.strictEqual(q('[data-test-password]').getAttribute('type'), 'text');
    assert.strictEqual(reveal.getAttribute('aria-label'), 'Show password');
    assert.strictEqual(reveal.getAttribute('aria-pressed'), 'true');

    await click(reveal);
    assert.strictEqual(q('[data-test-password]').getAttribute('type'), 'password');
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
