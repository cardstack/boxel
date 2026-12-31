// Pretui — proof for the menu tier (Menu, MenuPanel, CommandPalette, Kbd, and focus.gts).
//
// Two halves, deliberately:
//
//  1. **Pure geometry and text**, asserted without a DOM. The Amazon safe
//     triangle, the shortcut platform mapping, the fuzzy matcher and the
//     type-ahead index are all plain functions precisely so that the hardest
//     logic in the tier is testable at this level rather than being argued
//     for in prose. The triangle in particular is a behaviour nobody can see
//     in a screenshot and everybody gets wrong.
//
//  2. **Render proof** for the parts only a browser can settle: the
//     aria-disabled defect, mixed state, the roving tab stop, submenu open
//     and close by keyboard, Escape closing exactly one level, and the
//     palette's filter/scope behaviour.
import { module, test } from 'qunit';
import { render, click, settled, triggerEvent, triggerKeyEvent, fillIn, waitUntil } from '@ember/test-helpers';
import type { TemplateOnlyComponent } from '@ember/component/template-only';
import { setupCardTest } from '@cardstack/host/tests/helpers';
import { tracked } from '@glimmer/tracking';
import { on } from '@ember/modifier';
import {
  OwnedTimers,
  TypeaheadBuffer,
  inSafeTriangle,
  pointInTriangle,
  safeEdgeFor,
  typeaheadIndex,
} from './focus';
import { CommandPalette, fuzzyMatch, matchSegments, matchText } from './components/command-palette';
import { Menu } from './components/menu';
import { eq } from './helpers';
import type { MenuEntry } from './internal/menu';
import { ariaKeyShortcuts, formatShortcut, parseShortcut } from './internal/shortcut';
import CopyIcon from '@cardstack/boxel-icons/copy';
import { visibilityReported } from './test-support/visibility-reported';

// ── 1. The safe triangle ─────────────────────────────────────────────────
//
// The scene these numbers describe, in viewport coordinates:
//
//     menu panel            submenu
//   ┌──────────────┐      ┌──────────────┐
//   │ item A       │ 200  │              │ 60
//   │ item B  ▸    │──────│  submenu     │
//   │ item C       │      │              │ 160
//   └──────────────┘      └──────────────┘
//                        ^ near edge, x = 200
//
// The pointer sits on "item B" at (150, 110) and moves toward the submenu.
// Any position inside the triangle (150,110)→(200,50)→(200,170) means the
// reader is travelling to the submenu, and the sibling row the pointer
// crosses must NOT take over the hover.

const SUBMENU = { left: 200, right: 360, top: 60, bottom: 160 };

module('Pretui | menu | safe triangle', function () {
  test('the near edge is the side the pointer approaches from', function (assert) {
    let right = safeEdgeFor(SUBMENU, 'right', 10);
    assert.strictEqual(right.x, 200, 'a submenu opened rightward is met at its left edge');
    assert.strictEqual(right.top, 50, 'tolerance grows the edge upward');
    assert.strictEqual(right.bottom, 170, 'and downward');

    let left = safeEdgeFor(SUBMENU, 'left', 10);
    assert.strictEqual(left.x, 360, 'a submenu opened leftward is met at its right edge');
  });

  test('a diagonal aimed at the submenu defers the sibling', function (assert) {
    let edge = safeEdgeFor(SUBMENU, 'right');
    // Down-and-right toward the submenu's lower half: the classic diagonal
    // that crosses the row below the parent item.
    assert.true(
      inSafeTriangle({ x: 150, y: 110 }, { x: 168, y: 126 }, edge),
      'travelling diagonally into the submenu is inside the triangle',
    );
    // Up-and-right toward the submenu's upper half.
    assert.true(
      inSafeTriangle({ x: 150, y: 110 }, { x: 170, y: 95 }, edge),
      'the upward diagonal counts too',
    );
  });

  test('movement away from the submenu does not defer', function (assert) {
    let edge = safeEdgeFor(SUBMENU, 'right');
    assert.false(
      inSafeTriangle({ x: 150, y: 110 }, { x: 150, y: 150 }, edge),
      'straight down the menu is a normal hover, not a diagonal',
    );
    assert.false(
      inSafeTriangle({ x: 150, y: 110 }, { x: 120, y: 130 }, edge),
      'moving left, away from the submenu, is never deferred',
    );
    assert.false(
      inSafeTriangle({ x: 150, y: 110 }, { x: 260, y: 300 }, edge),
      'past the submenu edge and well below it is outside the triangle',
    );
  });

  test('a stationary pointer stops qualifying, so the sibling always wins eventually', function (assert) {
    let edge = safeEdgeFor(SUBMENU, 'right');
    assert.false(
      inSafeTriangle({ x: 168, y: 126 }, { x: 168, y: 126 }, edge),
      'no movement is not travel',
    );
  });

  test('the triangle mirrors for a submenu that flipped to the left', function (assert) {
    let edge = safeEdgeFor(SUBMENU, 'left');
    assert.true(
      inSafeTriangle({ x: 420, y: 110 }, { x: 392, y: 126 }, edge),
      'travelling leftward into a flipped submenu is inside its triangle',
    );
    assert.false(
      inSafeTriangle({ x: 420, y: 110 }, { x: 440, y: 126 }, edge),
      'travelling further right, away from it, is not',
    );
  });

  test('point-in-triangle is inclusive on the edges', function (assert) {
    let a = { x: 0, y: 0 };
    let b = { x: 10, y: 0 };
    let c = { x: 0, y: 10 };
    assert.true(pointInTriangle({ x: 1, y: 1 }, a, b, c), 'interior');
    assert.true(pointInTriangle({ x: 5, y: 0 }, a, b, c), 'on an edge');
    assert.false(pointInTriangle({ x: 6, y: 6 }, a, b, c), 'outside');
  });
});

// ── 2. Shortcuts ─────────────────────────────────────────────────────────

module('Pretui | menu | shortcuts', function () {
  test('one spec renders both platforms', function (assert) {
    assert.strictEqual(formatShortcut('Mod+K', 'apple'), '⌘K');
    assert.strictEqual(formatShortcut('Mod+K', 'other'), 'Ctrl+K');
    assert.strictEqual(formatShortcut('Mod+Shift+P', 'apple'), '⇧⌘P');
    assert.strictEqual(formatShortcut('Mod+Shift+P', 'other'), 'Ctrl+Shift+P');
  });

  test('Apple modifier order is ⌃⌥⇧⌘ regardless of how it was typed', function (assert) {
    assert.strictEqual(formatShortcut('Meta+Shift+Alt+Ctrl+D', 'apple'), '⌃⌥⇧⌘D');
  });

  test('literal faces pass through, so pre-rebuild call sites keep rendering', function (assert) {
    assert.strictEqual(formatShortcut('⌘K', 'apple'), '⌘K');
    assert.strictEqual(formatShortcut('F2', 'other'), 'F2');
    assert.strictEqual(parseShortcut('⌘K', 'apple'), null);
  });

  test('aria-keyshortcuts is the platform-neutral spelling', function (assert) {
    assert.strictEqual(ariaKeyShortcuts('Mod+Shift+P', 'apple'), 'Shift+Meta+P');
    assert.strictEqual(ariaKeyShortcuts('Mod+Shift+P', 'other'), 'Control+Shift+P');
    assert.strictEqual(
      ariaKeyShortcuts('⌘K', 'apple'),
      undefined,
      'a literal face has no spec to announce',
    );
  });

  test('named keys get their glyphs where the platform expects them', function (assert) {
    assert.strictEqual(formatShortcut('ArrowUp', 'other'), '↑', 'arrows are universal');
    assert.strictEqual(formatShortcut('Mod+Backspace', 'apple'), '⌘⌫');
    assert.strictEqual(formatShortcut('Escape', 'other'), 'Esc');
  });
});

// ── 3. Fuzzy matching ────────────────────────────────────────────────────

module('Pretui | menu | fuzzy match', function () {
  test('word-boundary initials beat inner letters', function (assert) {
    let match = fuzzyMatch('cs', 'Copy Selection');
    assert.ok(match, 'matches');
    assert.deepEqual(
      match?.ranges,
      [
        [0, 1],
        [5, 6],
      ],
      'C of Copy and S of Selection, not the s inside "Selection"',
    );
  });

  test('a contiguous prefix outranks a scattered subsequence', function (assert) {
    let prefix = fuzzyMatch('sel', 'Select all');
    let scattered = fuzzyMatch('sel', 'Show every label');
    assert.ok(prefix && scattered, 'both match');
    assert.true(
      (prefix?.score ?? 0) > (scattered?.score ?? 0),
      'the prefix hit scores higher',
    );
  });

  test('a missing character is no match at all', function (assert) {
    assert.strictEqual(fuzzyMatch('zq', 'Copy Selection'), null);
  });

  test('segments reconstruct the original text exactly', function (assert) {
    let match = fuzzyMatch('cs', 'Copy Selection');
    let segments = matchSegments('Copy Selection', match?.ranges ?? []);
    assert.strictEqual(
      segments.map((s) => s.text).join(''),
      'Copy Selection',
      'nothing is lost or duplicated in highlighting',
    );
    assert.deepEqual(
      segments.filter((s) => s.hit).map((s) => s.text),
      ['C', 'S'],
    );
  });
});

// ── 4. Type-ahead ────────────────────────────────────────────────────────

const LABELS = ['Duplicate', 'Delete', 'Details', 'Move', 'Rename'];

module('Pretui | menu | type-ahead', function () {
  test('a single character steps to the NEXT match, so repeats cycle', function (assert) {
    assert.strictEqual(typeaheadIndex(LABELS, 'd', 0), 1, 'Duplicate → Delete');
    assert.strictEqual(typeaheadIndex(LABELS, 'd', 1), 2, 'Delete → Details');
    assert.strictEqual(typeaheadIndex(LABELS, 'd', 2), 0, 'and wraps');
  });

  test('a multi-character buffer narrows without moving off a still-valid match', function (assert) {
    assert.strictEqual(typeaheadIndex(LABELS, 'det', 2), 2, 'Details stays Details');
    assert.strictEqual(typeaheadIndex(LABELS, 'del', 0), 1, 'Delete');
  });

  test('no match returns -1 rather than moving somewhere arbitrary', function (assert) {
    assert.strictEqual(typeaheadIndex(LABELS, 'zz', 0), -1);
  });

  test('the buffer degrades to single characters when no modifier owns its timer', function (assert) {
    let timers = new OwnedTimers();
    let buffer = new TypeaheadBuffer(timers);
    assert.strictEqual(buffer.push('d'), 'd');
    assert.strictEqual(
      buffer.push('e'),
      'e',
      'unowned: no timer is scheduled and the buffer never accumulates',
    );
    buffer.reset();
    timers.adopt();
    assert.strictEqual(buffer.push('d'), 'd');
    assert.strictEqual(buffer.push('e'), 'de', 'owned: it accumulates');
    assert.true(buffer.push('e') === 'dee');
    buffer.reset();
    assert.strictEqual(buffer.value, '');
    timers.release();
  });

  test('a repeated character is reported as cycling, per the APG', function (assert) {
    let timers = new OwnedTimers();
    timers.adopt();
    let buffer = new TypeaheadBuffer(timers);
    buffer.push('d');
    buffer.push('d');
    assert.true(buffer.isCycling, 'dd cycles on d');
    buffer.reset();
    buffer.push('d');
    buffer.push('e');
    assert.false(buffer.isCycling, 'de narrows');
    timers.release();
  });
});

// ── 5. Render proof ──────────────────────────────────────────────────────

class MenuState {
  @tracked bold: boolean | 'mixed' = 'mixed';
  @tracked lastRun = '';
  @tracked paletteOpen = false;

  get items(): MenuEntry[] {
    return [
      { label: 'Duplicate', kbd: 'Mod+D', onSelect: () => (this.lastRun = 'duplicate') },
      { label: 'Rename', needsInput: true, isDefault: true },
      {
        kind: 'toggle',
        label: 'Bold',
        kbd: 'Mod+B',
        checked: this.bold,
        onChange: (next: boolean) => (this.bold = next),
      },
      {
        kind: 'submenu',
        label: 'Share',
        items: [
          { label: 'Copy link', onSelect: () => (this.lastRun = 'copy-link') },
          { label: 'Email', disabled: true },
        ],
      },
      { kind: 'section', label: 'View', items: [{ kind: 'radio', group: 'v', label: 'List', checked: true }] },
      '---',
      { label: 'Delete', destructive: true, disabled: true },
    ];
  }
}

/** textContent with template whitespace collapsed: a highlighted palette row
 * is several text nodes, so its raw textContent is full of newlines. */
function norm(el: Element | null | undefined): string {
  return (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
}
/** Rows a keyed list draws in this order; a new order moves their elements. */
class Rows {
  @tracked order = ['first', 'second', 'third'];
}
/** A controlled menu's open state, starting open. */
class Opened {
  @tracked open = true;
  set = (open: boolean) => (this.open = open);
}

function root(): HTMLElement {
  return document.querySelector('#ember-testing') as HTMLElement;
}
function items(): HTMLElement[] {
  return Array.from(
    root().querySelectorAll('[data-test-pretui-menu-panel] [data-menu-key]'),
  ) as HTMLElement[];
}
function panels(): HTMLElement[] {
  return Array.from(
    root().querySelectorAll('[data-test-pretui-menu-panel]'),
  ) as HTMLElement[];
}
function byLabel(label: string): HTMLElement {
  return items().find((el) => norm(el).startsWith(label)) as HTMLElement;
}
function scroller(): HTMLElement {
  return root().querySelector('[data-test-scroller]') as HTMLElement;
}

/** A menu at the top of a short scroller, so its lower rows sit below the
 * fold and a plain focus() on one scrolls the scroller. This harness applies
 * no component styles, so the panel sits in flow. With them it is
 * position: fixed, and the transform keeps the scroller in its scroll chain. */
const MenuInShortScroller: TemplateOnlyComponent<{ Args: { items: MenuEntry[] } }> = <template>
  {{! template-lint-disable no-inline-styles }}
  <div style='height: 3rem; overflow: auto' data-test-scroller>
    <div style='transform: translateZ(0)'>
      <Menu @items={{@items}}>
        <:trigger as |_open toggle|>
          <button type='button' {{on 'click' toggle}} data-test-trigger>Open</button>
        </:trigger>
      </Menu>
      <div style='height: 40rem'></div>
    </div>
  </div>
</template>;

/** Opens a menu whose panel scrolls its own rows. The panel's stylesheet caps
 * its height, and this harness applies no component styles, so the cap is set
 * here, along with any transform the panel is caught under. */
async function openScrollingPanel(
  state: MenuState,
  transform = '',
): Promise<HTMLElement> {
  await render(
    <template>
      <Menu @items={{state.items}}>
        <:trigger as |_open toggle|>
          <button type='button' {{on 'click' toggle}} data-test-trigger>Open</button>
        </:trigger>
      </Menu>
    </template>,
  );
  await click('[data-test-trigger]');
  let panel = panels()[0];
  panel.style.maxHeight = '3rem';
  panel.style.overflowY = 'auto';
  panel.style.transform = transform;
  return panel;
}
/** Whether `row` lies inside `list`'s box, give or take a pixel of scroll
 * rounding. */
function shows(list: HTMLElement, row: HTMLElement): boolean {
  let box = list.getBoundingClientRect();
  let rect = row.getBoundingClientRect();
  return rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1;
}

module('Pretui | menu | render', function (hooks) {
  setupCardTest(hooks);
  // A hang here would take the whole suite down with it (QUnit never reaches
  // runEnd), which hides everyone else's failures. A per-test deadline turns
  // any hang into an ordinary failure.
  hooks.beforeEach(function (assert) {
    assert.timeout(8000);
  });

  test('a disabled item is dimmed, focusable and announced — never removed from the tab order', async function (assert) {
    let state = new MenuState();
    await render(
      <template>
        <Menu @items={{state.items}} @platform='apple'>
          <:trigger as |open toggle|>
            <button type='button' {{on 'click' toggle}}>{{if open 'Close' 'Open'}}</button>
          </:trigger>
        </Menu>
      </template>,
    );
    await click('button');
    let del = byLabel('Delete');
    assert.strictEqual(del.getAttribute('aria-disabled'), 'true', 'aria-disabled is set');
    assert.false(del.hasAttribute('disabled'), 'the disabled ATTRIBUTE is never used');
    assert.strictEqual(del.tagName, 'LI', 'items are list items, reachable by roving tabindex');
    assert.ok(del.tabIndex === 0 || del.tabIndex === -1, 'it is in the roving set');
  });

  test('the trigger gets the menu-button contract without the caller wiring it', async function (assert) {
    let state = new MenuState();
    await render(
      <template>
        <Menu @items={{state.items}}>
          <:trigger as |open toggle|>
            <button type='button' {{on 'click' toggle}}>{{if open 'Close' 'Open'}}</button>
          </:trigger>
        </Menu>
      </template>,
    );
    let trigger = root().querySelector(
      '.pretui-menu-trigger button',
    ) as HTMLElement;
    assert.strictEqual(trigger.getAttribute('aria-haspopup'), 'menu');
    assert.strictEqual(trigger.getAttribute('aria-expanded'), 'false');
    await click(trigger);
    assert.strictEqual(trigger.getAttribute('aria-expanded'), 'true');
  });

  test('exactly one item is in the tab sequence (roving tabindex)', async function (assert) {
    let state = new MenuState();
    await render(
      <template>
        <Menu @items={{state.items}}>
          <:trigger as |_open toggle|>
            <button type='button' {{on 'click' toggle}}>Open</button>
          </:trigger>
        </Menu>
      </template>,
    );
    await click('button');
    let zero = items().filter((el) => el.tabIndex === 0);
    assert.strictEqual(zero.length, 1, 'one tab stop for the whole menu');
  });

  test('mixed state renders a dash and announces aria-checked="mixed"', async function (assert) {
    let state = new MenuState();
    await render(
      <template>
        <Menu @items={{state.items}}>
          <:trigger as |_open toggle|>
            <button type='button' {{on 'click' toggle}}>Open</button>
          </:trigger>
        </Menu>
      </template>,
    );
    await click('button');
    let bold = byLabel('Bold');
    assert.strictEqual(bold.getAttribute('role'), 'menuitemcheckbox');
    assert.strictEqual(bold.getAttribute('aria-checked'), 'mixed');
    assert.strictEqual(bold.dataset.check, 'mixed');

    // activating a mixed toggle turns it ON (never off), like every OS menu
    await click(bold);
    assert.strictEqual(state.bold, true, 'mixed flips to checked');
  });

  test('an unchecked toggle still carries aria-checked="false"', async function (assert) {
    let state = new MenuState();
    state.bold = false;
    await render(
      <template>
        <Menu @items={{state.items}}>
          <:trigger as |_open toggle|>
            <button type='button' {{on 'click' toggle}}>Open</button>
          </:trigger>
        </Menu>
      </template>,
    );
    await click('button');
    assert.strictEqual(byLabel('Bold').getAttribute('aria-checked'), 'false');
  });

  test('sections become labelled groups and separators get the separator role', async function (assert) {
    let state = new MenuState();
    await render(
      <template>
        <Menu @items={{state.items}}>
          <:trigger as |_open toggle|>
            <button type='button' {{on 'click' toggle}}>Open</button>
          </:trigger>
        </Menu>
      </template>,
    );
    await click('button');
    let group = root().querySelector('[role="group"]') as HTMLElement;
    assert.ok(group, 'a group exists');
    let labelId = group.getAttribute('aria-labelledby');
    assert.strictEqual(
      document.getElementById(labelId ?? '')?.textContent?.trim(),
      'View',
      'the group is named by its visible header',
    );
    assert.ok(root().querySelector('[role="separator"]'), 'the separator has its role');
  });

  test('a footer describes the root panel, and takes no room when its block renders nothing', async function (assert) {
    class FooterState {
      @tracked note: string | undefined = 'Updated 5 min ago';
    }
    let state = new MenuState();
    let footer = new FooterState();
    await render(
      <template>
        <Menu @items={{state.items}}>
          <:trigger as |_open toggle|>
            <button type='button' {{on 'click' toggle}}>Open</button>
          </:trigger>
          <:footer>
            {{#if footer.note}}
              <span data-test-note>{{footer.note}}</span>
            {{/if}}
          </:footer>
        </Menu>
      </template>,
    );
    await click('button');
    let panel = panels()[0]!;
    let footerEl = panel.querySelector('[data-test-pretui-menu-footer]') as HTMLElement;
    assert.strictEqual(
      panel.getAttribute('aria-describedby'),
      footerEl.id,
      'the panel is described by its footer',
    );
    assert.dom(footerEl).hasText('Updated 5 min ago');
    assert.strictEqual(footerEl.getAttribute('role'), 'none', 'the footer is not a row');

    footer.note = undefined;
    await settled();
    assert.strictEqual(getComputedStyle(footerEl).display, 'none', 'an empty footer draws no rule or padding');

    footer.note = 'Created 3 hrs ago';
    await settled();
    assert.notStrictEqual(getComputedStyle(footerEl).display, 'none', 'it comes back with its text');
    assert.dom(footerEl).hasText('Created 3 hrs ago');
  });

  test('the ellipsis convention is applied by the component, not typed by callers', async function (assert) {
    let state = new MenuState();
    await render(
      <template>
        <Menu @items={{state.items}}>
          <:trigger as |_open toggle|>
            <button type='button' {{on 'click' toggle}}>Open</button>
          </:trigger>
        </Menu>
      </template>,
    );
    await click('button');
    assert.ok(
      norm(byLabel('Rename')).includes('…'),
      'needsInput renders U+2026, never three periods',
    );
  });

  test('ArrowRight opens a submenu and ArrowLeft closes exactly one level', async function (assert) {
    let state = new MenuState();
    await render(
      <template>
        <Menu @items={{state.items}}>
          <:trigger as |_open toggle|>
            <button type='button' {{on 'click' toggle}}>Open</button>
          </:trigger>
        </Menu>
      </template>,
    );
    await click('button');
    assert.strictEqual(panels().length, 1, 'one panel to start');

    let share = byLabel('Share');
    assert.strictEqual(share.getAttribute('aria-haspopup'), 'menu');
    assert.strictEqual(share.getAttribute('aria-expanded'), 'false');

    // Walk the roving focus down to Share (Duplicate, Rename, Bold, Share),
    // then open it. Keydown is delegated on the wrapper, so it does not
    // matter which item the event is dispatched on — only where focus is.
    let panel = panels()[0];
    await triggerKeyEvent(panel, 'keydown', 'ArrowDown');
    await triggerKeyEvent(panel, 'keydown', 'ArrowDown');
    await triggerKeyEvent(panel, 'keydown', 'ArrowDown');
    assert.strictEqual(
      norm(document.activeElement).slice(0, 5),
      'Share',
      'ArrowDown walked the roving focus to Share',
    );
    await triggerKeyEvent(panel, 'keydown', 'ArrowRight');
    assert.strictEqual(panels().length, 2, 'the submenu opened');
    assert.strictEqual(
      byLabel('Share').getAttribute('aria-expanded'),
      'true',
      'aria-expanded tracks it',
    );
    assert.ok(
      norm(document.activeElement).startsWith('Copy link'),
      'focus moved to the submenu’s first item',
    );

    await triggerKeyEvent(panel, 'keydown', 'ArrowLeft');
    assert.strictEqual(panels().length, 1, 'ArrowLeft closed one level');
    assert.ok(
      norm(document.activeElement).startsWith('Share'),
      'and returned focus to the parent item',
    );
  });

  test('Escape closes one level, then the whole menu, returning focus to the trigger', async function (assert) {
    let state = new MenuState();
    await render(
      <template>
        <Menu @items={{state.items}}>
          <:trigger as |_open toggle|>
            <button type='button' {{on 'click' toggle}}>Open</button>
          </:trigger>
        </Menu>
      </template>,
    );
    let trigger = root().querySelector('button') as HTMLElement;
    await click(trigger);
    let share = byLabel('Share');
    await click(share);
    await settled();
    assert.strictEqual(panels().length, 2, 'clicking a submenu parent opens it');

    await triggerKeyEvent(document.activeElement as HTMLElement, 'keydown', 'Escape');
    assert.strictEqual(panels().length, 1, 'one level closed, not the whole menu');

    await triggerKeyEvent(document.activeElement as HTMLElement, 'keydown', 'Escape');
    assert.strictEqual(panels().length, 0, 'the menu closed');
    assert.strictEqual(document.activeElement, trigger, 'focus came back to the trigger');
  });

  test('a disabled item does not activate', async function (assert) {
    let state = new MenuState();
    await render(
      <template>
        <Menu @items={{state.items}}>
          <:trigger as |_open toggle|>
            <button type='button' {{on 'click' toggle}}>Open</button>
          </:trigger>
        </Menu>
      </template>,
    );
    await click('button');
    await click(byLabel('Delete'));
    assert.strictEqual(panels().length, 1, 'the menu stays open');
    assert.strictEqual(state.lastRun, '', 'nothing ran');
  });

  test('the open panel draws above a layer stacked over its container', async function (assert) {
    let state = new MenuState();
    // The container takes z-index 1 and a sibling at z-index 2 covers it, the
    // way the dashboard's section rail covers a workspace's site menu. No
    // z-index inside the container can lift the panel past the cover.
    await render(
      <template>
        {{! template-lint-disable no-inline-styles }}
        <div style='position: relative; height: 20rem'>
          <div style='position: relative; z-index: 1'>
            <Menu @items={{state.items}}>
              <:trigger as |_open toggle|>
                <button type='button' {{on 'click' toggle}} data-test-trigger>Open</button>
              </:trigger>
            </Menu>
          </div>
          <div style='position: absolute; inset: 0; z-index: 2' data-test-cover></div>
        </div>
      </template>,
    );
    let centerOf = (el: Element) => {
      let box = el.getBoundingClientRect();
      return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    };
    let topmostAtCenter = (el: Element) => {
      let { x, y } = centerOf(el);
      return document.elementFromPoint(x, y);
    };
    let cover = root().querySelector('[data-test-cover]') as HTMLElement;
    let trigger = root().querySelector('[data-test-trigger]') as HTMLElement;
    assert.strictEqual(topmostAtCenter(trigger), cover, 'the cover draws over the container');

    await click(trigger);
    let item = byLabel('Duplicate');
    let { x, y } = centerOf(item);
    let covered = cover.getBoundingClientRect();
    assert.true(
      x >= covered.left && x <= covered.right && y >= covered.top && y <= covered.bottom,
      'the row opens inside the area the cover spans',
    );
    assert.true(item.contains(topmostAtCenter(item)), 'the open panel draws over the cover');
  });

  test('a menu opened by keyboard near the end of a short scroller scrolls nothing, and stays open', async function (assert) {
    let state = new MenuState();
    await render(
      <template>
        {{! template-lint-disable no-inline-styles }}
        <div style='height: 6rem; overflow: auto' data-test-scroller>
          <div style='height: 4rem'></div>
          <Menu @items={{state.items}}>
            <:trigger as |_open toggle|>
              <button type='button' {{on 'click' toggle}} data-test-trigger>Open</button>
            </:trigger>
          </Menu>
          <div style='height: 40rem'></div>
        </div>
      </template>,
    );
    let scroller = root().querySelector('[data-test-scroller]') as HTMLElement;
    let trigger = root().querySelector('[data-test-trigger]') as HTMLElement;
    await triggerKeyEvent(trigger, 'keydown', 'ArrowDown');
    await visibilityReported(trigger);

    assert.strictEqual(scroller.scrollTop, 0, 'focus moving into the menu scrolled nothing');
    assert.strictEqual(panels().length, 1, 'the menu is still open');
    assert.strictEqual(document.activeElement, byLabel('Duplicate'), 'its first row has focus');
  });

  test('an open menu closes when its trigger scrolls out of view, and focus goes back to the trigger without scrolling to it', async function (assert) {
    let state = new MenuState();
    await render(
      <template>
        {{! template-lint-disable no-inline-styles }}
        <div style='height: 6rem; overflow: auto' data-test-scroller>
          <Menu @items={{state.items}}>
            <:trigger as |_open toggle|>
              <button type='button' {{on 'click' toggle}} data-test-trigger>Open</button>
            </:trigger>
          </Menu>
          <div style='height: 40rem'></div>
        </div>
      </template>,
    );
    let scroller = root().querySelector('[data-test-scroller]') as HTMLElement;
    let trigger = root().querySelector('[data-test-trigger]') as HTMLElement;
    await click(trigger);
    assert.strictEqual(panels().length, 1, 'the menu is open');
    // The menu counts its trigger as in view once that's been reported.
    await visibilityReported(trigger);

    scroller.scrollTop = 320;
    await waitUntil(() => panels().length === 0, { timeoutMessage: 'the menu stayed open' });

    assert.strictEqual(document.activeElement, trigger, 'focus went back to the trigger');
    assert.strictEqual(scroller.scrollTop, 320, 'without scrolling the trigger back into view');
  });

  test('a menu whose trigger is already out of view when it opens stays open', async function (assert) {
    let state = new MenuState();
    let menu = new Opened();
    await render(
      <template>
        {{! template-lint-disable no-inline-styles }}
        <div style='height: 6rem; overflow: auto'>
          <div style='height: 40rem'></div>
          <Menu @items={{state.items}} @open={{menu.open}} @onOpenChange={{menu.set}}>
            <:trigger as |_open toggle|>
              <button type='button' {{on 'click' toggle}} data-test-trigger>Open</button>
            </:trigger>
          </Menu>
        </div>
      </template>,
    );
    await visibilityReported(root().querySelector('[data-test-trigger]') as HTMLElement);

    assert.true(menu.open, 'the menu did not ask to close');
    assert.strictEqual(panels().length, 1, 'the menu is open');
  });

  test('an open menu closes when a keyed list moves its row, and focus goes back to its trigger', async function (assert) {
    let state = new MenuState();
    let rows = new Rows();
    await render(
      <template>
        {{#each rows.order key='@identity' as |row|}}
          <div>
            <Menu @items={{state.items}}>
              <:trigger as |_open toggle|>
                <button type='button' {{on 'click' toggle}} data-test-trigger={{row}}>{{row}}</button>
              </:trigger>
            </Menu>
          </div>
        {{/each}}
      </template>,
    );
    let trigger = root().querySelector('[data-test-trigger="third"]') as HTMLElement;
    await click(trigger);
    assert.strictEqual(panels().length, 1, 'the menu is open');

    // The browser hides a moved popover with no event, and drops the focus
    // inside it.
    rows.order = ['third', 'first', 'second'];
    await waitUntil(() => panels().length === 0, { timeoutMessage: 'the menu stayed open' });

    assert.strictEqual(document.activeElement, trigger, 'focus went back to the trigger');
  });

  test('a menu its owner keeps open is shown again beside its trigger when a keyed list moves its row', async function (assert) {
    let state = new MenuState();
    let rows = new Rows();
    await render(
      <template>
        {{! template-lint-disable no-inline-styles }}
        {{! The start padding keeps an end-aligned panel clear of the window's edge. }}
        <div style='display: flex; gap: 2rem; padding-inline-start: 24rem'>
          {{#each rows.order key='@identity' as |row|}}
            <div style='width: 8rem'>
              <Menu @items={{state.items}} @open={{eq row 'third'}} @align='end'>
                <:trigger as |_open toggle|>
                  <button type='button' {{on 'click' toggle}} data-test-trigger={{row}}>{{row}}</button>
                </:trigger>
              </Menu>
            </div>
          {{/each}}
        </div>
      </template>,
    );
    let trigger = root().querySelector('[data-test-trigger="third"]') as HTMLElement;
    // `@align='end'` lines the panel's end up with the trigger's.
    let endOffset = () =>
      parseFloat(panels()[0].style.left) +
      panels()[0].getBoundingClientRect().width -
      trigger.getBoundingClientRect().right;
    assert.true(Math.abs(endOffset()) < 1, 'the open panel ends where its trigger ends');
    let before = trigger.getBoundingClientRect().left;

    // The browser hides a moved popover with no event.
    rows.order = ['third', 'first', 'second'];
    await waitUntil(() => panels()[0]?.matches(':popover-open'), {
      timeoutMessage: 'the panel stayed hidden',
    });

    assert.notStrictEqual(trigger.getBoundingClientRect().left, before, 'the move took the trigger sideways');
    assert.true(byLabel('Duplicate').getBoundingClientRect().height > 0, 'its rows take up space');
    assert.true(Math.abs(endOffset()) < 1, 'the panel shown again ends where its trigger now ends');
  });

  test('shortcuts are hidden from the name and mirrored into aria-keyshortcuts', async function (assert) {
    let state = new MenuState();
    await render(
      <template>
        <Menu @items={{state.items}} @platform='apple'>
          <:trigger as |_open toggle|>
            <button type='button' {{on 'click' toggle}}>Open</button>
          </:trigger>
        </Menu>
      </template>,
    );
    await click('button');
    let duplicate = byLabel('Duplicate');
    assert.strictEqual(duplicate.getAttribute('aria-keyshortcuts'), 'Meta+D');
    let kbd = duplicate.querySelector('.pretui-menukbd') as HTMLElement;
    assert.strictEqual(kbd.textContent, '⌘D', 'the eye gets the glyph');
    assert.strictEqual(kbd.getAttribute('aria-hidden'), 'true', 'assistive tech does not');
  });

  test('a row draws its icon before the label and its check mark after it', async function (assert) {
    let imageURL = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
    let entries: MenuEntry[] = [
      { label: 'Component', icon: CopyIcon },
      { label: 'Name', icon: 'copy' },
      { kind: 'radio', group: 'g', label: 'Image', iconURL: imageURL, checked: true },
      { kind: 'toggle', label: 'Both', icon: CopyIcon, checked: true },
      { label: 'Neither' },
      { kind: 'submenu', label: 'More', items: [{ label: 'Plain' }] },
    ];
    await render(
      <template>
        <Menu @items={{entries}}>
          <:trigger as |_open toggle|>
            <button type='button' {{on 'click' toggle}}>Open</button>
          </:trigger>
        </Menu>
      </template>,
    );
    await click('button');
    let iconOf = (label: string) =>
      byLabel(label).querySelector('[data-test-pretui-menu-icon]') as HTMLElement;
    assert.dom('svg', iconOf('Component')).exists({ count: 1 }, 'an icon component is drawn');
    assert.dom('svg', iconOf('Name')).exists({ count: 1 }, 'so is a registry name');
    assert.dom('svg', iconOf('Both')).exists({ count: 1 }, 'a checked row draws its icon too');
    assert.dom('img', iconOf('Image')).hasAttribute('src', imageURL).hasAttribute('alt', '');
    assert.dom(iconOf('Neither')).exists('a row without an icon keeps room for one').hasNoText();
    assert.dom(iconOf('Image')).hasAttribute('aria-hidden', 'true');

    let image = byLabel('Image');
    let parts = ['icon', 'label', 'check'].map((part) => `data-test-pretui-menu-${part}`);
    assert.strictEqual(image.dataset.check, 'on', 'the row with an image is still checked');
    assert.deepEqual(
      Array.from(image.querySelectorAll(parts.map((part) => `[${part}]`).join())).map((el) =>
        parts.find((part) => el.hasAttribute(part)),
      ),
      parts,
      'the icon comes before the label and the mark after it',
    );

    await triggerKeyEvent(panels()[0]!, 'keydown', 'End');
    await triggerKeyEvent(panels()[0]!, 'keydown', 'ArrowRight');
    assert.strictEqual(panels().length, 2, 'the submenu is open');
    let plain = byLabel('Plain');
    assert
      .dom('[data-test-pretui-menu-icon], [data-test-pretui-menu-check]', plain)
      .doesNotExist('a level with no icons or checks keeps no room for them');
  });

  test('a second line and trailing text describe an item without joining its name', async function (assert) {
    let FileTypes: TemplateOnlyComponent = <template><ul><li>Card</li><li>Field</li></ul></template>;
    let entries: MenuEntry[] = [
      { label: 'Card Definition', description: 'For making apps', meta: '.GTS' },
      { label: 'Open Code Mode', description: FileTypes },
      { label: 'Cardstack', meta: 'READ ONLY' },
      { label: 'Plain' },
    ];
    await render(
      <template>
        <Menu @items={{entries}}>
          <:trigger as |_open toggle|>
            <button type='button' {{on 'click' toggle}}>Open</button>
          </:trigger>
        </Menu>
      </template>,
    );
    await click('button');
    let read = (label: string, attribute: string) =>
      byLabel(label)
        .getAttribute(attribute)
        ?.split(' ')
        .map((id) => norm(document.getElementById(id)));
    assert.deepEqual(read('Card Definition', 'aria-labelledby'), ['Card Definition']);
    assert.deepEqual(read('Card Definition', 'aria-describedby'), ['For making apps', '.GTS']);
    assert.deepEqual(read('Open Code Mode', 'aria-labelledby'), ['Open Code Mode']);
    assert.deepEqual(read('Open Code Mode', 'aria-describedby'), ['CardField'], 'a component is read as its text');
    assert.deepEqual(read('Cardstack', 'aria-labelledby'), ['Cardstack']);
    assert.deepEqual(read('Cardstack', 'aria-describedby'), ['READ ONLY']);
    assert.strictEqual(read('Plain', 'aria-describedby'), undefined);
  });

  test('hovering a row never scrolls the page around the menu', async function (assert) {
    let state = new MenuState();
    await render(<template><MenuInShortScroller @items={{state.items}} /></template>);
    await click('[data-test-trigger]');
    let last = byLabel('Delete');
    await triggerEvent(last, 'pointerover');
    assert.strictEqual(document.activeElement, last, 'hovering moved focus to the row');
    assert.strictEqual(scroller().scrollTop, 0, 'the page around the menu did not scroll');
  });

  test('arrowing to a row never scrolls the page around the menu', async function (assert) {
    let state = new MenuState();
    await render(<template><MenuInShortScroller @items={{state.items}} /></template>);
    await click('[data-test-trigger]');
    await triggerKeyEvent(panels()[0], 'keydown', 'End');
    assert.strictEqual(document.activeElement, byLabel('Delete'), 'End moved focus to the last row');
    assert.strictEqual(scroller().scrollTop, 0, 'the page around the menu did not scroll');
  });

  test('a long menu keeps the focused row in view inside its own list', async function (assert) {
    let panel = await openScrollingPanel(new MenuState());
    await triggerKeyEvent(panel, 'keydown', 'End');
    assert.true(panel.scrollTop > 0, 'the list scrolled');
    assert.true(shows(panel, byLabel('Delete')), 'the focused row is in view');
  });

  for (let property of ['transform', 'scale']) {
    test(`a menu that scales in through its ${property} property is placed for the size it settles at`, async function (assert) {
      // A panel's stylesheet may scale it in through either property as it
      // opens; this harness applies no component styles, so a scale-in is
      // added here.
      let value = property === 'transform' ? 'scale(0.5)' : '0.5';
      let scaleIn = document.createElement('style');
      scaleIn.textContent =
        `[data-menu-panel] { width: 10rem; transition: ${property} 40ms; } ` +
        `@starting-style { [data-menu-panel] { ${property}: ${value}; } }`;
      document.head.append(scaleIn);
      try {
        let state = new MenuState();
        await render(
          <template>
            {{! template-lint-disable no-inline-styles }}
            <div style='padding-inline-start: 40rem'>
              <Menu @items={{state.items}} @align='end'>
                <:trigger as |_open toggle|>
                  <button type='button' {{on 'click' toggle}} data-test-trigger>Open</button>
                </:trigger>
              </Menu>
            </div>
          </template>,
        );
        await click('[data-test-trigger]');
        let panel = panels()[0];
        let opened = panel.style.left;
        await new Promise((resolve) => setTimeout(resolve, 100));
        // A resize measures the panel again, now that it has settled.
        window.dispatchEvent(new Event('resize'));
        assert.strictEqual(panel.style.left, opened, 'measuring it again leaves it where it opened');
      } finally {
        scaleIn.remove();
      }
    });
  }

  test('a scaled menu scrolls its list far enough to show the focused row', async function (assert) {
    // A panel scales in as it opens, so its rows measure smaller than the
    // distance its list has to scroll.
    let panel = await openScrollingPanel(new MenuState(), 'scale(0.5)');
    await triggerKeyEvent(panel, 'keydown', 'End');
    assert.true(shows(panel, byLabel('Delete')), 'the focused row is in view');
  });

  test('redrawing the rows leaves a scrolled list where it is', async function (assert) {
    let state = new MenuState();
    let panel = await openScrollingPanel(state);
    await triggerKeyEvent(panel, 'keydown', 'End');
    let row = byLabel('Delete');
    panel.scrollTop = 0;
    // New items redraw the rows, which runs the focused row's modifier again
    // while it still has focus.
    state.bold = true;
    await settled();
    assert.strictEqual(document.activeElement, row, 'the row kept focus');
    assert.strictEqual(panel.scrollTop, 0, 'the list stayed where it was scrolled');
  });
});

// ── 6. Command palette ───────────────────────────────────────────────────

function paletteRows(): HTMLElement[] {
  return Array.from(
    root().querySelectorAll('[data-test-pretui-command-palette] [role="option"]'),
  ) as HTMLElement[];
}

module('Pretui | command palette | render', function (hooks) {
  setupCardTest(hooks);
  hooks.beforeEach(function (assert) {
    assert.timeout(8000);
  });

  test('the same tree renders flattened, filtered and scoped', async function (assert) {
    let state = new MenuState();
    let noop = () => {
      state.paletteOpen = false;
    };
    await render(
      <template>
        <CommandPalette
          @items={{state.items}}
          @open={{state.paletteOpen}}
          @onClose={{noop}}
          @platform='apple'
        />
      </template>,
    );
    state.paletteOpen = true;
    await settled();
    assert.true(paletteRows().length > 0, 'rows render from the same MenuNode tree');

    let input = root().querySelector(
      '[data-test-pretui-palette-input]',
    ) as HTMLInputElement;
    assert.strictEqual(input.getAttribute('role'), 'combobox');
    assert.strictEqual(
      input.getAttribute('aria-activedescendant'),
      paletteRows()[0].id,
      'the active row is pointed at, not focused',
    );

    await fillIn(input, 'copy');
    let labels = paletteRows().map(norm);
    assert.true(
      labels.some((l) => l.startsWith('Copy link')),
      'searching reaches INTO submenus — nesting survives flattening',
    );
    assert.ok(
      root().querySelector('.pal-hit'),
      'the matched characters are highlighted',
    );

    await fillIn(input, 'zzzz');
    assert.strictEqual(paletteRows().length, 0, 'no rows');
    assert.ok(root().querySelector('.pal-empty'), 'and an empty state instead');
  });

  test('a description is searched and shown when it is text, and skipped when it is a component', async function (assert) {
    let close = () => {};
    let Details: TemplateOnlyComponent = <template>drawn details</template>;
    let entries: MenuEntry[] = [
      { label: 'Export', description: 'as a spreadsheet' },
      { label: 'Open', description: Details },
    ];
    await render(
      <template>
        <CommandPalette @items={{entries}} @open={{true}} @onClose={{close}} @match='words' />
      </template>,
    );
    assert.deepEqual(paletteRows().map(norm), ['Export as a spreadsheet', 'Open']);
    await fillIn('[data-test-pretui-palette-input]', 'spreadsheet');
    assert.deepEqual(paletteRows().map(norm), ['Export as a spreadsheet']);
  });

  test('a toggle keeps its mixed state in the palette', async function (assert) {
    let state = new MenuState();
    let noop = () => {};
    await render(
      <template>
        <CommandPalette
          @items={{state.items}}
          @open={{state.paletteOpen}}
          @onClose={{noop}}
        />
      </template>,
    );
    state.paletteOpen = true;
    await settled();
    let bold = paletteRows().find((el) =>
      norm(el).startsWith('Bold'),
    ) as HTMLElement;
    assert.strictEqual(
      bold.getAttribute('aria-checked'),
      'mixed',
      'checkbox state is part of the node, not the presentation',
    );
  });

  test('entering a submenu scope leaves a breadcrumb, and Enter runs a command', async function (assert) {
    let state = new MenuState();
    let closed = 0;
    let onClose = () => {
      closed++;
      state.paletteOpen = false;
    };
    await render(
      <template>
        <CommandPalette
          @items={{state.items}}
          @open={{state.paletteOpen}}
          @onClose={{onClose}}
        />
      </template>,
    );
    state.paletteOpen = true;
    await settled();
    let share = paletteRows().find((el) =>
      norm(el).startsWith('Share'),
    ) as HTMLElement;
    await click(share);
    assert.ok(
      root().querySelector('[data-test-pretui-palette-crumbs]'),
      'descending into a submenu shows the scope as a breadcrumb',
    );
    let scoped = paletteRows().map(norm);
    assert.true(
      scoped.some((l) => l.startsWith('Copy link')),
      'the scope shows the submenu’s own items',
    );

    let input = root().querySelector(
      '[data-test-pretui-palette-input]',
    ) as HTMLInputElement;
    await triggerKeyEvent(input, 'keydown', 'Enter');
    assert.strictEqual(state.lastRun, 'copy-link', 'Enter ran the active command');
    assert.strictEqual(closed, 1, 'and the palette closed once');
  });
});

module('Pretui | command palette | noun, match, trigger', function (hooks) {
  setupCardTest(hooks);
  hooks.beforeEach(function (assert) {
    assert.timeout(8000);
  });

  test('matchText: words and prefix drop the weak matches fuzzy keeps', function (assert) {
    assert.ok(matchText('fuzzy', 'ar', 'Share'), 'fuzzy keeps it');
    assert.strictEqual(matchText('words', 'ar', 'Share'), null);
    assert.strictEqual(matchText('prefix', 'ar', 'Share'), null);
    assert.ok(matchText('prefix', 'ar', 'Arrival date'), 'a prefix hit stays');
    assert.deepEqual(matchText('words', 'na ro', 'Room name')?.ranges, [
      [0, 2],
      [5, 7],
    ]);
  });

  test('matchText: words ignores surrounding punctuation', function (assert) {
    assert.ok(matchText('words', 'advanced', 'Open (advanced)'));
    assert.deepEqual(matchText('words', 'advanced', 'Open (advanced)')?.ranges, [[6, 14]]);
    assert.ok(matchText('words', 'rock', 'Rock & roll'));
    assert.deepEqual(matchText('words', 'c++', 'C++')?.ranges, [[0, 1]]);
    assert.deepEqual(matchText('words', '(adv', 'Advanced')?.ranges, [[0, 3]]);
    assert.ok(matchText('words', 'open (', 'Open'), 'a trailing ( keeps a one-word label');
  });

  test('@match prefix still finds a keyword or description by its own start', async function (assert) {
    let items = [
      { label: 'Copy link', keywords: 'url permalink', onSelect: () => {} },
      { label: 'Delete', onSelect: () => {} },
    ];
    let noop = () => {};
    await render(
      <template>
        <CommandPalette
          @items={{items}}
          @open={{true}}
          @onClose={{noop}}
          @match='prefix'
        />
      </template>,
    );
    let input = root().querySelector(
      '[data-test-pretui-palette-input]',
    ) as HTMLInputElement;
    await fillIn(input, 'url');
    assert.strictEqual(paletteRows().length, 1);
    assert.true(norm(paletteRows()[0]).includes('Copy link'));
    await fillIn(input, 'link');
    assert.strictEqual(paletteRows().length, 0, 'a label match is not mid-text');
  });

  test('@resultNoun words the announced count and the empty message', async function (assert) {
    let items = [
      { label: 'Restroom sign', onSelect: () => {} },
      { label: 'Room name', onSelect: () => {} },
    ];
    let noop = () => {};
    await render(
      <template>
        <CommandPalette
          @items={{items}}
          @open={{true}}
          @onClose={{noop}}
          @resultNoun='sign'
          @match='words'
        />
      </template>,
    );
    let input = root().querySelector(
      '[data-test-pretui-palette-input]',
    ) as HTMLInputElement;
    let status = () => norm(root().querySelector('[role="status"]') as HTMLElement);
    await fillIn(input, 'rest');
    assert.strictEqual(status(), '1 sign');
    await fillIn(input, 'zzzz');
    assert.strictEqual(status(), 'No signs');
    assert.strictEqual(
      norm(root().querySelector('[data-test-pretui-palette-empty]') as HTMLElement),
      'No matching signs',
    );
  });

  test('a drag from the query to the backdrop keeps the palette open', async function (assert) {
    let state = new MenuState();
    let closed = 0;
    let onClose = () => closed++;
    await render(
      <template>
        <CommandPalette
          @items={{state.items}}
          @open={{true}}
          @onClose={{onClose}}
        />
      </template>,
    );
    let palette = '[data-test-pretui-command-palette]';
    await triggerEvent(`${palette} input`, 'pointerdown');
    await triggerEvent(palette, 'click');
    assert.strictEqual(closed, 0, 'the drag is not a dismissal');

    await triggerEvent(palette, 'pointerdown');
    await click(palette);
    assert.strictEqual(closed, 1, 'a backdrop click is');
  });

  test('@triggerLabel renders a button that opens the palette', async function (assert) {
    let opened = 0;
    let none: never[] = [];
    let open = () => opened++;
    let noop = () => {};
    await render(
      <template>
        <CommandPalette
          @items={{none}}
          @onOpen={{open}}
          @onClose={{noop}}
          @triggerLabel='Search signs…'
        />
      </template>,
    );
    await click('[data-test-pretui-palette-trigger]');
    assert.strictEqual(opened, 1);
  });
});
