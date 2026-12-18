// Pretui — SegmentedControl unit tests.
//
// The semantics are the thing worth pinning: a segmented control swaps a
// VALUE, not a panel, so it is a radiogroup of native radios, which hand
// over the whole APG radio contract, and not a tablist of buttons.
//
// No assertion touches a computed style: the component's own `<style scoped>`
// is inert in this harness.
import { module, test } from 'qunit';
import { render, click } from '@ember/test-helpers';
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

  test('a disabled option is aria-disabled, not natively disabled', async function (assert) {
    await render(<template><SegmentedControl @options={{SOME_OFF}} /></template>);
    assert.deepEqual(
      inputs().map((i) => i.getAttribute('aria-disabled')),
      [null, 'true', null],
      'only the disabled option is announced as unavailable',
    );
    assert.false(
      inputs()[1]?.disabled,
      'not natively disabled, which would take it out of the arrow-key order',
    );
  });

  test('@disabled disables every radio natively and marks none aria-disabled', async function (assert) {
    await render(<template><SegmentedControl @options={{SOME_OFF}} @disabled={{true}} /></template>);
    assert.deepEqual(inputs().map((i) => i.disabled), [true, true, true]);
    assert.deepEqual(
      inputs().map((i) => i.getAttribute('aria-disabled')),
      [null, null, null],
      'one radio never says it is disabled two ways',
    );
  });

  test('a click on a disabled option is undone and reports nothing', async function (assert) {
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

    await click(own![1] as HTMLElement);
    assert.deepEqual(
      own!.map((i) => i.checked),
      [true, false, false],
      'the radio the browser checked is put back on the selection',
    );
    assert.deepEqual(activeLabels(), ['Grid'], 'the pill stays where it was');

    await click(controlled![1] as HTMLElement);
    assert.deepEqual(controlled!.map((i) => i.checked), [false, false, true], 'controlled too');

    assert.deepEqual(seen, [], 'neither listener hears about it');
  });

  test('selects the first enabled option when nothing says otherwise', async function (assert) {
    const FIRST_OFF: SegmentOption[] = [{ ...VIEWS[0]!, disabled: true }, VIEWS[1]!, VIEWS[2]!];
    await render(<template><SegmentedControl @options={{FIRST_OFF}} /></template>);
    assert.deepEqual(activeLabels(), ['List'], 'a disabled option is never chosen for the reader');
    assert.true(inputs()[1]?.checked);
  });

  test('a @value or @defaultValue that names a disabled option is shown as given', async function (assert) {
    await render(
      <template>
        <SegmentedControl @options={{SOME_OFF}} @defaultValue='list' />
        <SegmentedControl @options={{SOME_OFF}} @value='list' />
      </template>,
    );
    let groups = Array.from(document.querySelectorAll('[data-test-pretui-segmented]'));
    assert.deepEqual(
      groups.map((group) => group.querySelector('[data-state="active"]')?.textContent?.trim()),
      ['List', 'List'],
      'the owner chose it, so it is not skipped',
    );
    assert.deepEqual(
      groups.map((group) => (group.querySelectorAll('input')[1] as HTMLInputElement).checked),
      [true, true],
    );
  });

  test('selects the first option when every option is disabled', async function (assert) {
    const ALL_OFF: SegmentOption[] = VIEWS.map((v) => ({ ...v, disabled: true }));
    await render(<template><SegmentedControl @options={{ALL_OFF}} /></template>);
    assert.deepEqual(activeLabels(), ['Grid'], 'a view switcher is never in no view');
    assert.true(inputs()[0]?.checked);
  });

  test("@display 'icon' shows no label, and a label without an icon stays", async function (assert) {
    const MIXED: SegmentOption[] = [{ ...VIEWS[0]!, icon: List }, VIEWS[1]!];
    await render(<template><SegmentedControl @options={{MIXED}} @display='icon' /></template>);
    let labels = Array.from(root().querySelectorAll('label'));
    assert.strictEqual(labels[0]?.getAttribute('title'), 'Grid', 'the hidden label is the title');
    assert.ok(labels[0]?.querySelector('[data-hidden]'));
    assert.notOk(labels[1]?.querySelector('[data-hidden]'), 'no icon, so the label stays');
  });
});
