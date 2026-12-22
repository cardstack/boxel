// Pretui — LayoutControl: the pure chooser, then folding into ⋯ in a render.
import { tracked } from '@glimmer/tracking';
import { module, test } from 'qunit';
import { render, click, fillIn, triggerKeyEvent, waitUntil } from '@ember/test-helpers';
import { setupCardTest } from '@cardstack/host/tests/helpers';
import { SearchInput } from './search-input';
import { eq } from '../helpers';
import { applyHysteresis, chooseForms, HYSTERESIS_PX, LayoutControl } from './layout-control';
import type { LayoutControlChoice, LayoutControlSlotSpec } from './layout-control';

const REM = 16;
const slot = (id: string, priority: number, ...forms: [string, number][]): LayoutControlSlotSpec => ({
  id,
  priority,
  forms: forms.map(([name, minWidth]) => ({ name, minWidth })),
});
const names = (slots: LayoutControlSlotSpec[], w: number) => {
  let levels = chooseForms(slots, w, 0, 2 * REM, REM);
  return slots.map((s) => s.forms[levels.get(s.id)!]!.name);
};

module('Pretui | components/layout-control | chooseForms', function () {
  let A = slot('a', 1, ['big', 10], ['small', 5], ['menu', 0]);
  let B = slot('b', 2, ['big', 10], ['small', 5], ['menu', 0]);
  let P = slot('p', 0, ['label', 8], ['icon', 2]); // pinned: no menu form

  test('every slot starts at its richest form when it fits', function (assert) {
    assert.deepEqual(names([A, B, P], 28 * REM), ['big', 'big', 'label']);
  });

  test('steps down evenly: nobody steps twice before everyone steps once', function (assert) {
    assert.deepEqual(names([A, B, P], 15 * REM), ['small', 'small', 'icon']);
  });

  test('a priority tie goes to the less important slot, then the later one', function (assert) {
    assert.deepEqual(names([A, B, P], 26 * REM), ['big', 'small', 'label'], 'b has the higher @priority');
    let A2 = slot('a2', 1, ['big', 10], ['small', 5], ['menu', 0]);
    assert.deepEqual(names([A, A2], 18 * REM), ['big', 'small'], 'equal priority: the later slot');
  });

  test('a slot with no menu form never folds', function (assert) {
    assert.deepEqual(names([A, B, P], 1 * REM), ['menu', 'menu', 'icon']);
  });

  test('every slot steps through its shorter forms before any slot folds', function (assert) {
    let F = slot('f', 1, ['chips', 22], ['menu', 0]);
    let add = slot('add', 0, ['label', 9], ['short', 5], ['icon', 2]);
    assert.deepEqual(names([F, add], 31 * REM), ['chips', 'label'], 'fits');
    assert.deepEqual(names([F, add], 27 * REM), ['chips', 'short'], 'the action shortens, the filter stays');
    assert.deepEqual(names([F, add], 24 * REM), ['chips', 'icon'], 'the action is an icon, no filter fold yet');
    assert.deepEqual(names([F, add], 23 * REM), ['menu', 'icon'], 'only then the filter folds');
  });

  test('folding goes least important first, and only after every slot is at its last non-menu form', function (assert) {
    // A: 10, 5, menu; B: 10, 5, menu; total at last non-menu form is 10 + 2 gaps
    assert.deepEqual(names([A, B], 8 * REM), ['small', 'menu'], 'b folds first (higher @priority), a keeps its short form');
    assert.deepEqual(names([A, B], 3 * REM), ['menu', 'menu']);
  });

  test('stepping back up is guarded by HYSTERESIS_PX', function (assert) {
    assert.strictEqual(HYSTERESIS_PX, 16);
    let lv = (a: number, b: number) => new Map([['a', a], ['b', b]]);
    assert.deepEqual(
      [...applyHysteresis(lv(0, 0), lv(1, 1), lv(1, 1))],
      [['a', 1], ['b', 1]],
      'richer at the exact width but not HYSTERESIS_PX narrower: held',
    );
    assert.deepEqual(
      [...applyHysteresis(lv(0, 0), lv(1, 1), lv(0, 0))],
      [['a', 0], ['b', 0]],
      'richer HYSTERESIS_PX narrower too: accepted',
    );
    assert.deepEqual(
      [...applyHysteresis(lv(0, 2), lv(1, 1), lv(1, 2))],
      [['a', 1], ['b', 2]],
      'mixed: the slot stepping down moves at once, the one stepping up is held (per slot, not by total steps)',
    );
    assert.deepEqual([...applyHysteresis(lv(0, 0), new Map(), lv(0, 0))], [['a', 0], ['b', 0]], 'no previous choice: taken as is');
  });
});

module('Pretui | components/layout-control | folding', function (hooks) {
  setupCardTest(hooks);

  const BIG = [
    { name: 'big', minWidth: 40 },
    { name: 'menu', minWidth: 0 },
  ];
  const NARROW = 'inline-size: 20rem';
  const PIN = [{ name: 'label', minWidth: 4 }];
  const CHOICES: LayoutControlChoice[] = [
    { label: 'Board', value: 'board', group: 'view', checked: true },
    { label: 'List', value: 'list', group: 'view' },
  ];

  test('@controlHeight sets --pretui-row-h on the bar, and none without it', async function (assert) {
    // Scoped CSS is inert in this harness, so only the value LayoutControl
    // sets is pinned here; the controls' height chains have no test.
    await render(
      <template>
        <LayoutControl @label='Sized' @controlHeight='2rem' data-test-sized as |lc|>
          <lc.Slot @id='sized-add' @forms={{PIN}} @pinned={{true}}>
            <button type='button'>Add</button>
          </lc.Slot>
        </LayoutControl>
        <LayoutControl @label='Plain' data-test-plain as |lc|>
          <lc.Slot @id='plain-add' @forms={{PIN}} @pinned={{true}}>
            <button type='button'>Add</button>
          </lc.Slot>
        </LayoutControl>
      </template>,
    );
    let sized = document.querySelector<HTMLElement>('[data-test-sized]')!;
    assert.strictEqual(sized.style.getPropertyValue('--pretui-row-h'), '2rem');
    assert.strictEqual(sized.style.getPropertyValue('--control-height'), '2rem');
    assert
      .dom('[data-test-plain]')
      .doesNotHaveAttribute('style', 'a row with no @controlHeight sets no height');
  });

  test('folded slots become ⋯ menu items, the pinned slot stays, the fallback opens the slot', async function (assert) {
    await render(
      <template>
        <div style={{NARROW}}>
          <LayoutControl @label='Candidates' as |lc|>
            <lc.Slot @id='view' @forms={{BIG}} @label='View' @menuItems={{CHOICES}}>
              <span data-test-view>view</span>
            </lc.Slot>
            <lc.Slot @id='search' @forms={{BIG}} @label='Search'>
              <input aria-label='Search' data-test-search />
            </lc.Slot>
            <lc.Slot @id='add' @forms={{PIN}} @pinned={{true}}>
              <button type='button' data-test-add>Add</button>
            </lc.Slot>
          </LayoutControl>
        </div>
      </template>,
    );
    await waitUntil(() => document.querySelector('[data-test-pretui-layout-control-more]'));
    let bar = document.querySelector('[data-test-pretui-layout-control]')!;
    assert.strictEqual(bar.getAttribute('role'), 'group');
    assert.strictEqual(bar.getAttribute('aria-label'), 'Candidates');
    assert.dom('[data-test-add]').exists('pinned slot stays in the row');
    assert.dom('[data-test-view]').doesNotExist('folded slot is not rendered in the row');
    assert.dom('[data-test-search]').doesNotExist();

    await click('[data-test-pretui-layout-control-more] button');
    let radios = [...document.querySelectorAll('[role="menuitemradio"]')];
    assert.deepEqual(radios.map((r) => r.textContent?.trim()), ['Board', 'List'], '@menuItems become radio items');
    assert.strictEqual(radios[0]!.getAttribute('aria-checked'), 'true');
    let fallback = [...document.querySelectorAll('[role^="menuitem"]')].find((el) =>
      el.textContent?.includes('Search…'),
    ) as HTMLElement;
    assert.ok(fallback, 'a slot without @menuItems folds to one "@label…" item');

    await click(fallback);
    let moved = await waitUntil(
      () =>
        document.querySelector('[data-test-pretui-layout-control-fallback] [data-test-search]') ||
        document.querySelector('[data-test-pretui-layout-control-sheet] [data-test-search]'),
    );
    assert.ok(moved, 'the slot’s own block opens in the popover (or sheet)');
  });

  test('a search slot at its icon form opens a focused field on click and Escape closes it', async function (assert) {
    const SEARCH = [
      { name: 'field', minWidth: 40 },
      { name: 'icon', minWidth: 2 },
    ];
    await render(
      <template>
        <div style={{NARROW}}>
          <LayoutControl @label='Candidates' as |lc|>
            <lc.Slot @id='search' @forms={{SEARCH}} @label='Search' as |form|>
              {{#if (eq form 'icon')}}
                <SearchInput @display='collapsed' @placeholder='Search candidates' />
              {{else}}
                <SearchInput @placeholder='Search candidates' />
              {{/if}}
            </lc.Slot>
          </LayoutControl>
        </div>
      </template>,
    );
    let toggle = () => document.querySelector<HTMLElement>('[data-test-pretui-search-toggle]');
    let input = () => document.querySelector<HTMLInputElement>('[data-test-pretui-search-input] input');
    await waitUntil(toggle);
    assert.notOk(input(), 'only the square shows at this width');

    await click(toggle()!);
    assert.strictEqual(document.activeElement, input(), 'the field opens with focus in it');
    await fillIn(input()!, 'ada');
    await triggerKeyEvent(input()!, 'keydown', 'Escape');
    await waitUntil(() => document.activeElement === toggle());
    assert.notOk(input(), 'Escape collapses back to the square');
    assert.strictEqual(document.activeElement, toggle(), 'focus returns to the square');
  });

  test('a slot folded by a measurement taken mid-resize unfolds when the bar is back at its width', async function (assert) {
    const WIDE = [
      { name: 'wide', minWidth: 30 },
      { name: 'menu', minWidth: 0 },
    ];
    const HOST = 'inline-size: 40rem';
    const CONTENT = 'display: inline-block; flex: none; inline-size: 30rem';
    await render(
      <template>
        <div style={{HOST}} data-test-host>
          <LayoutControl as |lc|>
            <lc.Slot @id='wide' @forms={{WIDE}}>
              <span style={{CONTENT}} data-test-wide>wide</span>
            </lc.Slot>
          </LayoutControl>
        </div>
      </template>,
    );
    let host = document.querySelector<HTMLElement>('[data-test-host]')!;
    let frames = async (n: number) => {
      for (let i = 0; i < n; i++) {
        await new Promise((r) => requestAnimationFrame(r));
      }
    };
    await waitUntil(() => document.querySelector('[data-test-wide]'));
    await frames(3);
    // The bar reports 39rem, then narrows within the same observer delivery.
    // An observer only hears of a deeper element's resize in that frame, so
    // the bar's next measuring frame sees the narrow layout before its own
    // observer reports it, as in a host resize or stack animation.
    let shrink = new ResizeObserver(() => {
      shrink.disconnect();
      host.style.inlineSize = '20rem';
    });
    host.style.inlineSize = '39rem';
    shrink.observe(document.querySelector('[data-test-wide]')!);
    await waitUntil(() => document.querySelector('[data-test-pretui-layout-control-more]'));
    await frames(3);
    // back to the width it was measured at, less than HYSTERESIS_PX above it
    host.style.inlineSize = '39rem';
    await frames(10);
    assert.dom('[data-test-wide]').exists('back at its width, the slot is in the row again');
    assert.dom('[data-test-pretui-layout-control-more]').doesNotExist();
  });

  test('a slot whose content grows past the room while its form stays steps down', async function (assert) {
    const FORMS = [
      { name: 'row', minWidth: 10 },
      { name: 'short', minWidth: 4 },
    ];
    const HOST = 'inline-size: 20rem';
    // One flex item whose chips sit on one line: it widens as chips join,
    // and the bar keeps its height, so the bar's own size never changes.
    const ROW = 'flex: none; white-space: nowrap';
    const ITEM = 'display: inline-block; inline-size: 8rem';
    class State {
      @tracked items = [1];
    }
    let state = new State();
    await render(
      <template>
        <div style={{HOST}}>
          <LayoutControl @controlHeight='2rem' as |lc|>
            <lc.Slot @id='chips' @forms={{FORMS}} as |form|>
              {{#if (eq form 'row')}}
                <span style={{ROW}}>{{#each state.items}}<span style={{ITEM}} data-test-item>x</span>{{/each}}</span>
              {{else}}
                <span data-test-short>short</span>
              {{/if}}
            </lc.Slot>
          </LayoutControl>
        </div>
      </template>,
    );
    let frames = async (n: number) => {
      for (let i = 0; i < n; i++) {
        await new Promise((r) => requestAnimationFrame(r));
      }
    };
    await waitUntil(() => document.querySelector('[data-test-item]'));
    await frames(10);
    assert.dom('[data-test-item]').exists({ count: 1 }, 'one 8rem item fits in 20rem');

    // With no resize, the row grows to 24rem, past the bar's 20rem.
    state.items = [1, 2, 3];
    await waitUntil(() => document.querySelector('[data-test-short]'));
    assert.dom('[data-test-item]').doesNotExist('the slot stepped to its shorter form');
  });

  test('children with fractional widths that fit at the bar width stay in the row', async function (assert) {
    const FORMS = [
      { name: 'row', minWidth: 1 },
      { name: 'menu', minWidth: 0 },
    ];
    // ten 30.6px children lay out at 306px; rounded one by one they'd sum to 310px
    const HOST = 'inline-size: 307.5px; --pretui-lc-gap: 0';
    const CHILD = 'display: inline-block; flex: none; inline-size: 30.6px';
    const TEN = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
    await render(
      <template>
        <div style={{HOST}}>
          <LayoutControl as |lc|>
            <lc.Slot @id='row' @forms={{FORMS}}>
              {{#each TEN}}<span style={{CHILD}} data-test-child>x</span>{{/each}}
            </lc.Slot>
          </LayoutControl>
        </div>
      </template>,
    );
    await waitUntil(() => document.querySelector('[data-test-child]'));
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => requestAnimationFrame(r));
    }
    assert.dom('[data-test-child]').exists({ count: 10 }, 'the slot fits, so it stays in the row');
    assert.dom('[data-test-pretui-layout-control-more]').doesNotExist();
  });

  test('in a vertical writing mode the bar measures its room along its height', async function (assert) {
    const FORMS = [
      { name: 'row', minWidth: 6 },
      { name: 'menu', minWidth: 0 },
    ];
    const PINNED = [{ name: 'label', minWidth: 1 }];
    // The inline axis runs down: 40rem of room, against a bar 4rem across.
    // The pinned slot keeps the bar 4rem across whether or not the row folds.
    const HOST = 'writing-mode: vertical-rl; inline-size: 40rem';
    const CHILD = 'display: inline-block; flex: none; inline-size: 2rem; block-size: 4rem';
    const EDGE = 'display: inline-block; flex: none; inline-size: 1rem; block-size: 4rem';
    const THREE = [0, 1, 2];
    await render(
      <template>
        <div style={{HOST}}>
          <LayoutControl as |lc|>
            <lc.Slot @id='row' @forms={{FORMS}}>
              {{#each THREE}}<span style={{CHILD}} data-test-child></span>{{/each}}
            </lc.Slot>
            <lc.Slot @id='edge' @forms={{PINNED}} @pinned={{true}}>
              <span style={{EDGE}}></span>
            </lc.Slot>
          </LayoutControl>
        </div>
      </template>,
    );
    await waitUntil(() => document.querySelector('[data-test-child]'));
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => requestAnimationFrame(r));
    }
    assert.dom('[data-test-child]').exists({ count: 3 }, 'the row fits in 40rem, so it stays');
    assert.dom('[data-test-pretui-layout-control-more]').doesNotExist();
  });
});
