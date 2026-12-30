// Pretui — RadioGroup unit tests.
//
// No assertion touches a computed style: the component's own `<style scoped>`
// is inert in this harness.
import { module, test } from 'qunit';
import { render, click, settled } from '@ember/test-helpers';
import { tracked } from '@glimmer/tracking';
import { setupCardTest } from '@cardstack/host/tests/helpers';
import { RadioGroup } from './radio-group';
import type { RadioOption } from './radio-group';

const OPTIONS: RadioOption[] = [
  { value: 'green', label: 'Green' },
  { value: 'oolong', label: 'Oolong' },
  { value: 'puer', label: 'Pu-erh' },
];

function radios(): HTMLInputElement[] {
  return Array.from(
    document.querySelectorAll('[data-test-pretui-radio-group] input[type="radio"]'),
  ) as HTMLInputElement[];
}
function checkedValue(): string | undefined {
  return radios().find((r) => r.checked)?.value;
}

module('Pretui | components/radio-group', function (hooks) {
  setupCardTest(hooks);

  test('is a radiogroup of native radios sharing one generated name', async function (assert) {
    await render(<template><RadioGroup @options={{OPTIONS}} /></template>);
    let group = document.querySelector('[data-test-pretui-radio-group]') as HTMLElement;
    assert.strictEqual(group.getAttribute('role'), 'radiogroup');
    let names = new Set(radios().map((r) => r.name));
    assert.strictEqual(names.size, 1, 'one name, so the browser gives the whole group one tab stop');
    assert.true([...names][0]?.length > 0, 'and it is generated, not left blank');
    assert.deepEqual(radios().map((r) => r.value), ['green', 'oolong', 'puer']);
    assert.strictEqual(checkedValue(), undefined, 'nothing preselected without a value');
  });

  test('two groups on one page do not share a name', async function (assert) {
    await render(
      <template>
        <RadioGroup @options={{OPTIONS}} />
        <RadioGroup @options={{OPTIONS}} />
      </template>,
    );
    let names = new Set(radios().map((r) => r.name));
    assert.strictEqual(names.size, 2, 'picking in one group must not clear the other');
  });

  test('runs uncontrolled from @defaultValue and reports each pick', async function (assert) {
    let seen: string[] = [];
    const record = (v: string) => seen.push(v);
    await render(
      <template><RadioGroup @options={{OPTIONS}} @defaultValue='oolong' @onValueChange={{record}} /></template>,
    );
    assert.strictEqual(checkedValue(), 'oolong');

    await click(radios()[2] as HTMLElement);
    assert.strictEqual(checkedValue(), 'puer', 'it moves itself');
    assert.deepEqual(seen, ['puer']);
  });

  test('a controlled group reports the request and keeps showing @value', async function (assert) {
    let seen: string[] = [];
    const record = (v: string) => seen.push(v);
    await render(
      <template><RadioGroup @options={{OPTIONS}} @value='green' @onValueChange={{record}} /></template>,
    );
    await click(radios()[1] as HTMLElement);
    assert.deepEqual(seen, ['oolong'], 'the owner is told what was asked for');
    assert.strictEqual(checkedValue(), 'green', 'and the radio goes back until the owner moves @value');
  });

  test('notifies through the @onChange alias as well', async function (assert) {
    let seen: string[] = [];
    const record = (v: string) => seen.push(v);
    await render(<template><RadioGroup @options={{OPTIONS}} @onChange={{record}} /></template>);
    await click(radios()[0] as HTMLElement);
    assert.deepEqual(seen, ['green']);
  });

  test('fires each listener once when both notify names are wired', async function (assert) {
    let seen: string[] = [];
    const a = (v: string) => seen.push(`a:${v}`);
    const b = (v: string) => seen.push(`b:${v}`);
    await render(
      <template><RadioGroup @options={{OPTIONS}} @onValueChange={{a}} @onChange={{b}} /></template>,
    );
    await click(radios()[0] as HTMLElement);
    assert.deepEqual(seen, ['a:green', 'b:green'], 'both, in order, neither doubled');
  });

  test('takes its collection from the @items alias', async function (assert) {
    await render(<template><RadioGroup @items={{OPTIONS}} /></template>);
    assert.strictEqual(radios().length, 3);
  });

  test('renders nothing rather than throwing when no collection is given', async function (assert) {
    await render(<template><RadioGroup /></template>);
    assert.ok(document.querySelector('[data-test-pretui-radio-group]'), 'the group still exists');
    assert.strictEqual(radios().length, 0);
  });

  test('disables the whole group, and a single option on its own', async function (assert) {
    const MIXED: RadioOption[] = [
      { value: 'a', label: 'A' },
      { value: 'b', label: 'B', disabled: true },
    ];
    await render(<template><RadioGroup @options={{MIXED}} /></template>);
    assert.deepEqual(radios().map((r) => r.disabled), [false, true]);

    await render(<template><RadioGroup @options={{MIXED}} @disabled={{true}} /></template>);
    assert.deepEqual(radios().map((r) => r.disabled), [true, true], 'the group wins over the option');
  });

  test('a disabled option the owner selects is checked and aria-disabled until the selection moves', async function (assert) {
    const PERIODS: RadioOption[] = [
      { value: 'week', label: 'Week' },
      { value: 'month', label: 'Month', disabled: true },
      { value: 'year', label: 'Year' },
    ];
    let seen: string[] = [];
    const record = (v: string) => seen.push(v);
    let asked: string[] = [];
    const recordControlled = (v: string) => asked.push(v);
    await render(
      <template>
        <RadioGroup @options={{PERIODS}} @defaultValue='month' @onValueChange={{record}} />
        <RadioGroup @options={{PERIODS}} @value='month' @onValueChange={{recordControlled}} />
      </template>,
    );
    let [own, controlled] = Array.from(document.querySelectorAll('[data-test-pretui-radio-group]')).map((group) =>
      Array.from(group.querySelectorAll('input')),
    );
    const state = (inputs: HTMLInputElement[]) => inputs.map((i) => [i.checked, i.disabled, i.getAttribute('aria-disabled')]);
    const monthSelected = [
      [false, false, null],
      [true, false, 'true'],
      [false, false, null],
    ];
    assert.deepEqual(state(own!), monthSelected, 'checked and still focusable, so a screen reader hears the selection and Tab reaches the group');
    assert.deepEqual(state(controlled!), monthSelected);

    await click(own![1]!);
    assert.deepEqual(seen, [], 'activating the unavailable selection reports nothing');
    assert.deepEqual(state(own!), monthSelected, 'and changes nothing');

    await click(own![2]!);
    assert.deepEqual(seen, ['year'], 'the reader can still pick an enabled option');
    assert.deepEqual(
      state(own!),
      [
        [false, false, null],
        [false, true, null],
        [true, false, null],
      ],
      'once the selection moves on, it is natively disabled like any other',
    );

    await click(controlled![2]!);
    await click(controlled![1]!);
    assert.deepEqual(asked, ['year'], 'an owner that keeps its value is never asked for the disabled option');

    await render(<template><RadioGroup @options={{PERIODS}} @value='month' @disabled={{true}} /></template>);
    assert.deepEqual(
      radios().map((r) => [r.disabled, r.getAttribute('aria-disabled')]),
      [
        [true, null],
        [true, null],
        [true, null],
      ],
      '@disabled disables every radio natively, the selection included',
    );
  });

  test('accepts the @isDisabled alias', async function (assert) {
    await render(<template><RadioGroup @options={{OPTIONS}} @isDisabled={{true}} /></template>);
    assert.deepEqual(radios().map((r) => r.disabled), [true, true, true]);
  });

  test('labels each radio so the text is a click target', async function (assert) {
    await render(<template><RadioGroup @options={{OPTIONS}} /></template>);
    let labels = Array.from(document.querySelectorAll('.pretui-choice')) as HTMLElement[];
    assert.deepEqual(labels.map((l) => l.textContent?.trim()), ['Green', 'Oolong', 'Pu-erh']);
    assert.strictEqual(labels[0]?.tagName, 'LABEL', 'wrapping, so no for/id pairing to get wrong');
  });

  test('an option says what it means under its label', async function (assert) {
    const WITH_DESCRIPTION: RadioOption[] = [
      { value: 'a', label: 'Always', description: 'Every time it runs' },
      { value: 'b', label: 'Never' },
    ];
    await render(<template><RadioGroup @options={{WITH_DESCRIPTION}} /></template>);
    assert.dom('[data-test-pretui-radio-option="a"] [data-test-pretui-radio-description]').hasText('Every time it runs');
    assert.dom('[data-test-pretui-radio-option="a"]').includesText('Always', 'the label is still the radio’s name');
    assert.dom('[data-test-pretui-radio-option="b"] [data-test-pretui-radio-description]').doesNotExist();
  });

  test('takes a name for its radios and a name for the group', async function (assert) {
    await render(<template><RadioGroup @options={{OPTIONS}} @name='tea' @label='Tea' /></template>);
    assert.deepEqual([...new Set(radios().map((r) => r.name))], ['tea']);
    assert.dom('[data-test-pretui-radio-group]').hasAttribute('aria-label', 'Tea');
  });

  test('is vertical and plain unless told otherwise', async function (assert) {
    await render(<template><RadioGroup @options={{OPTIONS}} /></template>);
    assert
      .dom('[data-test-pretui-radio-group]')
      .hasAttribute('aria-orientation', 'vertical')
      .hasAttribute('data-variant', 'plain');

    await render(
      <template><RadioGroup @options={{OPTIONS}} @orientation='horizontal' @variant='outlined' /></template>,
    );
    assert
      .dom('[data-test-pretui-radio-group]')
      .hasAttribute('aria-orientation', 'horizontal')
      .hasAttribute('data-variant', 'outlined');
  });

  test('@required blocks the form until an option is chosen, and @invalid marks the group', async function (assert) {
    await render(
      <template>
        <form><RadioGroup @options={{OPTIONS}} @required={{true}} @invalid={{true}} /></form>
      </template>,
    );
    let formElement = radios()[0]!.form!;
    assert
      .dom('[data-test-pretui-radio-group]')
      .hasAttribute('aria-required', 'true')
      .hasAttribute('aria-invalid', 'true');
    assert.false(formElement.checkValidity(), 'nothing chosen yet');
    await click(radios()[1]!);
    assert.true(formElement.checkValidity());

    await render(<template><RadioGroup @options={{OPTIONS}} /></template>);
    assert
      .dom('[data-test-pretui-radio-group]')
      .doesNotHaveAttribute('aria-required')
      .doesNotHaveAttribute('aria-invalid');
  });

  test('focus stays on its option when @options is replaced', async function (assert) {
    class State {
      @tracked options = OPTIONS;
    }
    let state = new State();
    await render(<template><RadioGroup @options={{state.options}} @value='oolong' /></template>);
    let focused = radios()[1]!;
    focused.focus();

    state.options = state.options.map((option) => ({ ...option }));
    await settled();
    assert.strictEqual(document.activeElement, focused, 'equal options in new objects');

    state.options = [{ ...state.options[2]! }, { ...state.options[1]! }];
    await settled();
    assert.strictEqual(document.activeElement, focused, 'the options around it reordered and removed');
    assert.deepEqual(radios().map((input) => [input.value, input.checked]), [[state.options[0]!.value, false], [state.options[1]!.value, true]]);

    state.options = [...state.options, { ...state.options[1]! }];
    await settled();
    assert.strictEqual(document.activeElement, focused, 'a second option with the same value');
    assert.strictEqual(radios().length, 3, 'which still draws its own row');

    state.options = state.options.slice(0, 2).map((option) => ({ ...option, disabled: true }));
    await settled();
    assert.strictEqual(document.activeElement, focused, 'the selection becoming disabled');
  });

  test('a declined pick stays undone when @options is replaced', async function (assert) {
    class State {
      @tracked options = OPTIONS;
    }
    let state = new State();
    await render(<template><RadioGroup @options={{state.options}} @value='green' /></template>);
    await click(radios()[1]!);
    state.options = OPTIONS.map((option) => ({ ...option }));
    await settled();
    assert.strictEqual(checkedValue(), 'green');
  });

  test('a declined pick is undone when the caller overrides the role', async function (assert) {
    await render(<template><RadioGroup @options={{OPTIONS}} @value='green' role='group' /></template>);
    await click(radios()[1]!);
    assert.deepEqual(radios().map((radio) => radio.checked), [true, false, false]);
  });
});
