import { click, fillIn, render, settled, waitUntil } from '@ember/test-helpers';
import { setupRenderingTest } from 'ember-qunit';
import { module, test } from 'qunit';

import Globe from '@cardstack/boxel-icons/globe';
import { Select } from '@cardstack/pretui/components/select';

// Two workspaces with the same name, told apart by their addresses, as the
// key pages' workspace picker lists them.
const OPTIONS = [
  {
    value: 'https://realm-server.test/example-user/personal-notes/',
    label: 'Personal notes',
    meta: 'realm-server.test/example-user/personal-notes/',
  },
  {
    value: 'https://realm-server.test/example-team-name/personal-notes/',
    label: 'Personal notes',
    meta: 'realm-server.test/example-team-name/personal-notes/',
  },
];

const SOME_ICONS = [
  { value: 'public', label: 'Public', icon: Globe },
  { value: 'unknown', label: 'Unknown' },
];

const ICON_AND_META = [
  {
    value: 'public',
    label: 'Public',
    meta: 'Anyone with the link',
    icon: Globe,
  },
];

function nextFrames() {
  return new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
}

// Pret UI's Select as the key pages use it, with the shell's page-wide rules
// and the styles the secure origin builds, laid out in the page's own flow: a
// narrow picker at the window's right edge. The list's max-content floor is
// wider than the room right of where it opens, so without the hold it would
// run past the window, and focusing its search box would scroll the page
// sideways.
module('Integration | Pret UI Select in the window', function (hooks) {
  setupRenderingTest(hooks);

  let saved: [HTMLElement, string][] = [];
  // the pages' layer order, which the test page doesn't link; without it
  // BoxelSelect's rules outrank Select's
  let layerOrder = document.createElement('style');
  layerOrder.textContent = `@layer vendor, reset, utilities, boxelComponentL1,
    boxelComponentL2, boxelComponentL3, boxelComponentL4, PretComponent,
    PretComposite;`;
  hooks.beforeEach(function () {
    document.head.prepend(layerOrder);
    // ember-qunit's container is a fixed, scaled box; the key pages are laid
    // out in the page itself.
    saved = ['ember-testing-container', 'ember-testing'].map((id) => {
      let element = document.getElementById(id)!;
      let css = element.style.cssText;
      for (let [property, value] of [
        ['position', 'static'],
        ['width', 'auto'],
        ['height', 'auto'],
        ['overflow', 'visible'],
        ['transform', 'none'],
        ['zoom', '1'],
      ]) {
        element.style.setProperty(property!, value!, 'important');
      }
      return [element, css];
    });
  });
  hooks.afterEach(function () {
    for (let [element, css] of saved) {
      element.style.cssText = css;
    }
    layerOrder.remove();
    document.documentElement.style.removeProperty('--boxel-sp-2xs');
    document.documentElement.style.removeProperty('--boxel-icon-med');
    document.documentElement.removeAttribute('dir');
    window.scrollTo(0, 0);
  });

  test('a narrow picker at the window’s right edge opens its list inside the window, and the page stays put', async function (assert) {
    await render(
      <template>
        <div data-test-column>
          <Select @options={{OPTIONS}} @searchEnabled={{true}} />
        </div>
      </template>,
    );
    let column = document.querySelector<HTMLElement>('[data-test-column]')!;
    column.style.setProperty('width', '12rem');
    column.style.setProperty('margin-inline-start', 'auto');
    window.scrollTo(0, 0);
    let trigger = '[data-test-pretui-select-trigger]';
    let before = document.querySelector(trigger)!.getBoundingClientRect();

    await click(trigger);
    let list = document.querySelector<HTMLElement>('.pretui-select-dropdown')!;
    assert.ok(list, 'the list is open');
    await waitUntil(() =>
      document.activeElement?.matches('input[type=search]'),
    );
    await nextFrames();
    await settled();

    let after = document.querySelector(trigger)!.getBoundingClientRect();
    let { right } = list.getBoundingClientRect();
    let edge = document.documentElement.clientWidth;
    assert.true(
      right <= edge,
      `the list ends inside the window (${Math.round(right)} of ${edge}px)`,
    );
    assert.strictEqual(window.scrollX, 0, 'the page hasn’t scrolled sideways');
    assert.strictEqual(
      Math.round(after.left),
      Math.round(before.left),
      'the trigger hasn’t moved',
    );
  });

  test('where only some options have an icon, the labels line up, and stay put as the list is filtered', async function (assert) {
    // the test page loads no theme, and the icon's gap is this token
    document.documentElement.style.setProperty('--boxel-sp-2xs', '0.5rem');
    await render(
      <template>
        <Select @options={{SOME_ICONS}} @searchEnabled={{true}} />
      </template>,
    );
    await click('[data-test-pretui-select-trigger]');
    let labelStarts = () =>
      Array.from(
        document.querySelectorAll(
          '[role=option] [data-test-pretui-select-option]',
        ),
      ).map((label) => Math.round(label.getBoundingClientRect().left));
    let [withIcon, without] = labelStarts();
    assert.strictEqual(without, withIcon, 'both labels start at one edge');
    let search = document.querySelector(
      '[data-test-pretui-select-search-input]',
    )!;
    await fillIn(search, 'unk');
    assert.deepEqual(labelStarts(), [withIcon], 'the one left keeps its place');
  });

  test('room for an icon is left only in a list that has one, never on the trigger', async function (assert) {
    document.documentElement.style.setProperty('--boxel-sp-2xs', '0.5rem');
    let indents = (within: string) =>
      Array.from(
        document.querySelectorAll(`${within} [data-test-pretui-select-row]`),
      ).map((row) => getComputedStyle(row).paddingInlineStart);
    await render(
      <template>
        <Select @options={{SOME_ICONS}} @defaultValue='unknown' />
      </template>,
    );
    assert.deepEqual(indents('[data-test-pretui-select-trigger]'), ['0px']);
    await render(<template><Select @options={{OPTIONS}} /></template>);
    await click('[data-test-pretui-select-trigger]');
    assert.deepEqual(indents('[role=option]'), ['0px', '0px']);
  });

  test('an icon-only trigger centers its icon', async function (assert) {
    await render(
      <template>
        <Select @options={{OPTIONS}} @display='icon' @icon={{Globe}} />
      </template>,
    );
    let trigger = document.querySelector('[data-test-pretui-select-trigger]')!;
    let middle = (element: Element) => {
      let { top, height } = element.getBoundingClientRect();
      return top + height / 2;
    };
    let offset = middle(trigger.querySelector('svg')!) - middle(trigger);
    assert.true(Math.abs(offset) < 0.5, `${offset}px off the middle`);
  });

  test('the selected option’s check ends at the row’s padding', async function (assert) {
    // the width BoxelSelect gives the check's slot, unset on the test page
    document.documentElement.style.setProperty('--boxel-icon-med', '1.875rem');
    await render(
      <template>
        <Select @options={{SOME_ICONS}} @defaultValue='public' />
      </template>,
    );
    await click('[data-test-pretui-select-trigger]');
    let check = document.querySelector(
      '[role=option] svg:not([data-test-pretui-select-option-icon])',
    )!;
    let row = check.closest('[role=option]')!;
    assert.strictEqual(
      row.getBoundingClientRect().right - check.getBoundingClientRect().right,
      10,
    );
  });

  test('in right-to-left text, a label stays beside its icon when its meta is longer', async function (assert) {
    document.documentElement.dir = 'rtl';
    await render(<template><Select @options={{ICON_AND_META}} /></template>);
    await click('[data-test-pretui-select-trigger]');
    let row = document.querySelector('[role=option]')!;
    let edges = (selector: string) =>
      row.querySelector(selector)!.getBoundingClientRect();
    assert.strictEqual(
      Math.round(edges('[data-test-pretui-select-option]').right),
      Math.round(edges('[data-test-pretui-select-option-icon]').left),
      'the label starts where the icon ends',
    );
  });
});
