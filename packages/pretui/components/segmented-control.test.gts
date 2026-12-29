// Pretui — SegmentedControl unit tests.
//
// The semantics are the thing worth pinning: a segmented control swaps a
// VALUE, not a panel, so it is a radiogroup of native radios, which hand
// over the whole APG radio contract, and not a tablist of buttons.
//
// No assertion touches a computed style: the component's own `<style scoped>`
// is inert in this harness.
import { module, test } from 'qunit';
import { render, click, settled } from '@ember/test-helpers';
import { tracked } from '@glimmer/tracking';
import { htmlSafe } from '@ember/template';
import { setupCardTest } from '@cardstack/host/tests/helpers';
import { SegmentedControl } from './segmented-control';
import type { SegmentOption } from './segmented-control';
import List from '@cardstack/boxel-icons/list';

const VIEWS: SegmentOption[] = [
  { value: 'grid', label: 'Grid' },
  { value: 'list', label: 'List' },
  { value: 'board', label: 'Board' },
];
const SOME_OFF: SegmentOption[] = [VIEWS[0]!, { ...VIEWS[1]!, disabled: true }, VIEWS[2]!];

function root(): HTMLElement {
  return document.querySelector('[data-test-pretui-segmented]') as HTMLElement;
}
function inputs(): HTMLInputElement[] {
  return Array.from(root().querySelectorAll('input[type="radio"]')) as HTMLInputElement[];
}
function activeLabels(): (string | undefined)[] {
  return Array.from(root().querySelectorAll('[data-state="active"]')).map((l) =>
    l.textContent?.trim(),
  );
}

module('Pretui | components/segmented-control', function (hooks) {
  setupCardTest(hooks);

  test('is a radiogroup of native radios, not a tablist of buttons', async function (assert) {
    await render(<template><SegmentedControl @options={{VIEWS}} @label='View' /></template>);
    assert.strictEqual(root().getAttribute('role'), 'radiogroup');
    assert.strictEqual(root().getAttribute('aria-label'), 'View', 'an unnamed group announces as nothing');
    assert.strictEqual(inputs().length, 3);
    assert.strictEqual(root().querySelectorAll('button').length, 0);
    assert.strictEqual(new Set(inputs().map((i) => i.name)).size, 1, 'one name, one tab stop');
  });

  test('selects the first option when nothing says otherwise', async function (assert) {
    await render(<template><SegmentedControl @options={{VIEWS}} /></template>);
    assert.true(inputs()[0]?.checked, 'a view switcher is never in no view');
    assert.deepEqual(activeLabels(), ['Grid']);
  });

  test('opens on @defaultValue and moves itself, reporting each pick', async function (assert) {
    let seen: string[] = [];
    const record = (v: string) => seen.push(v);
    await render(
      <template><SegmentedControl @options={{VIEWS}} @defaultValue='list' @onValueChange={{record}} /></template>,
    );
    assert.deepEqual(activeLabels(), ['List']);

    await click(inputs()[2] as HTMLElement);
    assert.deepEqual(activeLabels(), ['Board'], 'exactly one segment is ever active');
    assert.true(inputs()[2]?.checked);
    assert.deepEqual(seen, ['board']);
  });

  test('stays put when @value is controlled, but still reports the request', async function (assert) {
    let seen: string[] = [];
    const record = (v: string) => seen.push(v);
    await render(
      <template><SegmentedControl @options={{VIEWS}} @value='grid' @onValueChange={{record}} /></template>,
    );
    await click(inputs()[1] as HTMLElement);
    assert.deepEqual(activeLabels(), ['Grid'], 'the owner decides when the pill moves');
    assert.deepEqual(seen, ['list']);
    assert.true(inputs()[0]?.checked, 'and the native radio stays on @value too');
    assert.false(inputs()[1]?.checked);
  });

  test('notifies through the @onChange alias, and fires both listeners once', async function (assert) {
    let seen: string[] = [];
    const a = (v: string) => seen.push(`a:${v}`);
    const b = (v: string) => seen.push(`b:${v}`);
    await render(
      <template><SegmentedControl @options={{VIEWS}} @onValueChange={{a}} @onChange={{b}} /></template>,
    );
    await click(inputs()[1] as HTMLElement);
    assert.deepEqual(seen, ['a:list', 'b:list']);
  });

  test('takes its collection from the @items alias', async function (assert) {
    await render(<template><SegmentedControl @items={{VIEWS}} /></template>);
    assert.strictEqual(inputs().length, 3);
  });

  test('renders the travelling highlight as one sibling element, not a per-segment background', async function (assert) {
    await render(<template><SegmentedControl @options={{VIEWS}} /></template>);
    assert.strictEqual(
      root().querySelectorAll('[data-test-pretui-sliding-highlight]').length,
      1,
      'one pill travels between segments — the measuring code lives in motion-core, not here',
    );
    let pill = root().querySelector('[data-test-pretui-sliding-highlight]') as HTMLElement;
    assert.strictEqual(pill.dataset['variant'], 'pill');
    assert.strictEqual(pill.getAttribute('aria-hidden'), 'true', 'decoration, never announced');
  });

  test("@appearance 'plain' draws no pill and still picks", async function (assert) {
    let picks: string[] = [];
    let onPick = (value: string) => picks.push(value);
    await render(
      <template><SegmentedControl @options={{VIEWS}} @appearance='plain' @onValueChange={{onPick}} /></template>,
    );
    assert.strictEqual(root().dataset['appearance'], 'plain', 'the styles select on this');
    assert.notOk(root().querySelector('[data-test-pretui-sliding-highlight]'), 'no pill');
    await click(inputs()[1]!);
    assert.deepEqual(picks, ['list']);
    assert.deepEqual(activeLabels(), ['List']);
  });

  test('keeps the radio as a real tab stop (its visually-hidden dress is CSS, unverifiable here)', async function (assert) {
    await render(<template><SegmentedControl @options={{VIEWS}} /></template>);
    let input = inputs()[0] as HTMLInputElement;
    assert.strictEqual(input.tabIndex, 0, 'the group is reachable by keyboard');
    assert.strictEqual(
      input.closest('label')?.className,
      'pretui-seg-item',
      'the label wears the dress; the radio carries the semantics',
    );
  });

  test('a controlled control puts its radios back inside a shadow root too', async function (assert) {
    let seen: string[] = [];
    const record = (v: string) => seen.push(v);
    await render(
      <template><SegmentedControl @options={{VIEWS}} @value='grid' @onValueChange={{record}} /></template>,
    );
    let control = root();
    let radios = inputs();
    let home = control.parentElement as HTMLElement;
    let next = control.nextSibling;
    let host = document.createElement('div');
    home.appendChild(host);
    let shadow = host.attachShadow({ mode: 'open' });
    shadow.appendChild(control);
    try {
      (radios[1] as HTMLInputElement).click();
      assert.deepEqual(seen, ['list'], 'the request is reported');
      assert.true(radios[0]?.checked, 'the native radio is back on @value');
      assert.false(radios[1]?.checked);
    } finally {
      home.insertBefore(control, next);
      host.remove();
    }
  });

  test("@display 'selected-text' and 'icon' hide labels but keep each radio named", async function (assert) {
    const ICONS: SegmentOption[] = VIEWS.map((v) => ({ ...v, icon: List }));
    await render(
      <template><SegmentedControl @options={{ICONS}} @defaultValue='list' @display='selected-text' /></template>,
    );
    let hidden = () =>
      Array.from(root().querySelectorAll('[data-hidden]')).map((t) => t.textContent);
    assert.deepEqual(hidden(), ['Grid', 'Board'], 'only the selected label shows');
    assert.strictEqual(root().querySelectorAll('svg').length, 3, 'every segment draws its icon');
    assert.deepEqual(
      inputs().map((i) => i.labels?.[0]?.textContent?.trim()),
      ['Grid', 'List', 'Board'],
      'a hidden label still names its radio',
    );
    await click(inputs()[2] as HTMLElement);
    assert.deepEqual(hidden(), ['Grid', 'List'], 'the label follows the selection');
  });

  test("a disabled option's radio is natively disabled, and @disabled disables them all", async function (assert) {
    await render(
      <template>
        <SegmentedControl @options={{SOME_OFF}} />
        <SegmentedControl @options={{VIEWS}} @disabled={{true}} />
        <SegmentedControl @options={{SOME_OFF}} @value='list' @disabled={{true}} />
      </template>,
    );
    let groups = Array.from(document.querySelectorAll('[data-test-pretui-segmented]')).map(
      (group) => Array.from(group.querySelectorAll('input')),
    );
    assert.deepEqual(
      groups.map((radios) => radios.map((i) => i.disabled)),
      [
        [false, true, false],
        [true, true, true],
        [true, true, true],
      ],
      'the browser skips a disabled radio with the arrows and announces it as unavailable',
    );
    assert.strictEqual(
      document.querySelectorAll('[aria-disabled]').length,
      0,
      'no radio says it is disabled a second way',
    );
  });

  test('a click on a disabled option changes nothing and reports nothing', async function (assert) {
    let seen: string[] = [];
    const record = (v: string) => seen.push(v);
    await render(
      <template>
        <SegmentedControl @options={{SOME_OFF}} @onValueChange={{record}} @onChange={{record}} />
        <SegmentedControl @options={{SOME_OFF}} @value='board' @onValueChange={{record}} />
      </template>,
    );
    let [own, controlled] = Array.from(
      document.querySelectorAll('[data-test-pretui-segmented]'),
    ).map((group) => Array.from(group.querySelectorAll('input')));

    // the label is what a pointer hits; click() refuses a disabled element
    await click(own![1]!.closest('label') as HTMLElement);
    assert.deepEqual(own!.map((i) => i.checked), [true, false, false]);
    assert.deepEqual(activeLabels(), ['Grid'], 'the pill stays where it was');

    await click(controlled![1]!.closest('label') as HTMLElement);
    assert.deepEqual(controlled!.map((i) => i.checked), [false, false, true], 'controlled too');

    assert.deepEqual(seen, [], 'neither listener hears about it');
  });

  test('selects the first enabled option when nothing says otherwise', async function (assert) {
    const FIRST_OFF: SegmentOption[] = [{ ...VIEWS[0]!, disabled: true }, VIEWS[1]!, VIEWS[2]!];
    await render(<template><SegmentedControl @options={{FIRST_OFF}} /></template>);
    assert.deepEqual(activeLabels(), ['List'], 'a disabled option is never chosen for the reader');
    assert.true(inputs()[1]?.checked);
  });

  test('a disabled option the owner selects is checked and aria-disabled until the selection moves', async function (assert) {
    let seen: string[] = [];
    const record = (v: string) => seen.push(v);
    await render(
      <template>
        <SegmentedControl @options={{SOME_OFF}} @defaultValue='list' />
        <SegmentedControl @options={{SOME_OFF}} @value='list' @onValueChange={{record}} />
      </template>,
    );
    let groups = Array.from(document.querySelectorAll('[data-test-pretui-segmented]'));
    let [own, controlled] = groups.map((group) => Array.from(group.querySelectorAll('input')));
    const state = (radios: HTMLInputElement[]) =>
      radios.map((i) => [i.checked, i.disabled, i.getAttribute('aria-disabled')]);
    assert.deepEqual(
      groups.map((group) => group.querySelector('[data-state="active"]')?.textContent?.trim()),
      ['List', 'List'],
      'the owner chose it, so the pill shows it',
    );
    const listSelected = [
      [false, false, null],
      [true, false, 'true'],
      [false, false, null],
    ];
    assert.deepEqual(
      state(own!),
      listSelected,
      'checked and still focusable, so a screen reader hears the selection and Tab reaches the group',
    );
    assert.deepEqual(state(controlled!), listSelected);

    await click(controlled![0]!);
    assert.deepEqual(seen, ['grid'], 'the reader can still pick an enabled option');
    assert.deepEqual(state(controlled!), listSelected, 'an owner that keeps its value keeps it checked');

    await click(own![0]!);
    assert.deepEqual(
      state(own!),
      [
        [true, false, null],
        [false, true, null],
        [false, false, null],
      ],
      'once the selection moves on, it is natively disabled like any other',
    );
  });

  test('shows the first option when every option is disabled', async function (assert) {
    const ALL_OFF: SegmentOption[] = VIEWS.map((v) => ({ ...v, disabled: true }));
    await render(<template><SegmentedControl @options={{ALL_OFF}} /></template>);
    assert.deepEqual(activeLabels(), ['Grid'], 'a view switcher is never in no view');
    assert.deepEqual(
      inputs().map((i) => [i.checked, i.disabled, i.getAttribute('aria-disabled')]),
      [
        [true, false, 'true'],
        [false, true, null],
        [false, true, null],
      ],
    );
  });

  test("@display 'icon' shows no label, and a label without an icon stays", async function (assert) {
    const MIXED: SegmentOption[] = [{ ...VIEWS[0]!, icon: List }, VIEWS[1]!];
    await render(<template><SegmentedControl @options={{MIXED}} @display='icon' /></template>);
    let labels = Array.from(root().querySelectorAll('label'));
    assert.strictEqual(labels[0]?.getAttribute('title'), 'Grid', 'the hidden label is the title');
    assert.ok(labels[0]?.querySelector('[data-hidden]'));
    assert.notOk(labels[1]?.querySelector('[data-hidden]'), 'no icon, so the label stays');
  });

  test('focus stays on its option when @options is replaced', async function (assert) {
    class State {
      @tracked options = VIEWS;
    }
    let state = new State();
    await render(<template><SegmentedControl @options={{state.options}} @value='list' /></template>);
    let focused = inputs()[1]!;
    focused.focus();

    state.options = state.options.map((option) => ({ ...option }));
    await settled();
    assert.strictEqual(document.activeElement, focused, 'equal options in new objects');

    state.options = [{ ...state.options[2]! }, { ...state.options[1]! }];
    await settled();
    assert.strictEqual(document.activeElement, focused, 'the options around it reordered and removed');
    assert.deepEqual(inputs().map((input) => [input.value, input.checked]), [[state.options[0]!.value, false], [state.options[1]!.value, true]]);

    state.options = [...state.options, { ...state.options[1]! }];
    await settled();
    assert.strictEqual(document.activeElement, focused, 'a second option with the same value');
    assert.strictEqual(inputs().length, 3, 'which still draws its own row');

    state.options = state.options.slice(0, 2).map((option) => ({ ...option, disabled: true }));
    await settled();
    assert.strictEqual(document.activeElement, focused, 'the selection becoming disabled');
  });

  test('a declined pick is undone when the caller overrides the role', async function (assert) {
    await render(<template><SegmentedControl @options={{VIEWS}} @value='grid' role='group' /></template>);
    await click(inputs()[1]!);
    assert.deepEqual(inputs().map((radio) => radio.checked), [true, false, false]);
  });

  test('the pill follows the active segment when a label before it grows and the control does not', async function (assert) {
    class State {
      @tracked options = VIEWS;
    }
    let state = new State();
    // the control has a width of its own, so only the labels move
    const FIXED = htmlSafe('display: flex; width: 40rem');
    await render(
      <template><SegmentedControl @options={{state.options}} @value='list' style={{FIXED}} /></template>,
    );
    let pillX = () => parseFloat(root().style.getPropertyValue('--pretui-highlight-x'));
    let activeX = () => (root().querySelector('[data-state="active"]') as HTMLElement).offsetLeft;
    let [x, width] = [pillX(), root().offsetWidth];
    assert.strictEqual(x, activeX(), 'the pill starts on the active segment');

    state.options = [{ value: 'grid', label: 'A much longer label' }, VIEWS[1]!, VIEWS[2]!];
    await settled();
    assert.strictEqual(root().offsetWidth, width, 'the control keeps its width');
    assert.true(activeX() > x, 'the active segment moved');
    assert.strictEqual(pillX(), activeX(), 'and the pill moved with it');
  });
});
