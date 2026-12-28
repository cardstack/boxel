// Pretui — proof of the React-dialect alias layer on the overlay territory.
// Placement is the axis four kits spell four ways (Radix `side`+`align`,
// Mantine `position`, Vaul/shadcn `direction`, everyone else `placement`),
// so most of this file exercises the resolver directly as a pure function —
// the popup's actual placement lands in inline top/left, which `boxel test`
// cannot meaningfully assert.

import { module, test } from 'qunit';
import { on } from '@ember/modifier';
import {
  render,
  click,
  settled,
  triggerEvent,
  triggerKeyEvent,
  waitUntil,
} from '@ember/test-helpers';
import { setupCardTest } from '@cardstack/host/tests/helpers';
import { tracked } from '@glimmer/tracking';
import { htmlSafe } from '@ember/template';
import { modifier } from 'ember-modifier';
import { Dialog } from './components/dialog';
import { Drawer } from './components/drawer';
import { Menu } from './components/menu';
import { Popover } from './components/popover';
import { resolveDrawerPlacement, resolveOpen, resolvePlacement } from './internal/overlay';

class Sink {
  @tracked last: unknown = undefined;
  @tracked calls = 0;
  take = (v: unknown) => {
    this.last = v;
    this.calls += 1;
  };
}

const noop = () => {};

function q(sel: string): HTMLElement | null {
  return document.querySelector(sel);
}

const TALL = htmlSafe('height: 400px');
const WIDE = htmlSafe('width: 4000px; height: 10px');

class BodyState {
  @tracked open = true;
  @tracked long = true;
}

module('Pretui | React-dialect aliases — overlay', function (hooks) {
  setupCardTest(hooks);

  test('resolvePlacement folds side+align, position and logical edges into @placement', function (assert) {
    assert.strictEqual(
      resolvePlacement({ placement: 'top-end' }, 'bottom-start'),
      'top-end',
      'the house spelling passes through untouched',
    );
    assert.strictEqual(
      resolvePlacement({ side: 'top', align: 'end' }, 'bottom-start'),
      'top-end',
      "Radix's split pair composes",
    );
    assert.strictEqual(
      resolvePlacement({ side: 'right' }, 'bottom-start'),
      'right',
      'a bare side centres, as Radix does',
    );
    assert.strictEqual(
      resolvePlacement({ position: 'bottom-start' }, 'top'),
      'bottom-start',
      "Mantine's composite `position`",
    );
    assert.strictEqual(
      resolvePlacement({ placement: 'start' }, 'bottom'),
      'left',
      'logical start → left in LTR',
    );
    assert.strictEqual(
      resolvePlacement({ placement: 'inline-end' }, 'bottom'),
      'right',
      'inline-end survives the hyphen split intact',
    );
    assert.strictEqual(
      resolvePlacement({ placement: 'sideways' }, 'bottom-start'),
      'bottom-start',
      'an unrecognised placement falls back instead of positioning nowhere',
    );
    assert.strictEqual(
      resolvePlacement({}, 'bottom-start'),
      'bottom-start',
      'nothing supplied keeps the default',
    );
  });

  test('resolveDrawerPlacement maps physical edges onto the logical pair', function (assert) {
    assert.strictEqual(resolveDrawerPlacement({ placement: 'right' }), 'end');
    assert.strictEqual(resolveDrawerPlacement({ direction: 'left' }), 'start');
    assert.strictEqual(
      resolveDrawerPlacement({ position: 'bottom' }),
      'bottom',
    );
    assert.strictEqual(
      resolveDrawerPlacement({ side: 'top' }),
      'end',
      'a Drawer has no top edge; the unsupported value falls back',
    );
  });

  test('resolveOpen accepts isOpen and opened', function (assert) {
    assert.strictEqual(resolveOpen({ isOpen: true }), true);
    assert.strictEqual(resolveOpen({ opened: false }), false);
    assert.strictEqual(resolveOpen({ open: false, isOpen: true }), false);
    assert.strictEqual(resolveOpen({}), undefined);
  });

  test('Dialog accepts isOpen, lg and onOpenChange', async function (assert) {
    let sink = new Sink();
    await render(<template>
      <Dialog @isOpen={{true}} @size='lg' @onOpenChange={{sink.take}}>
        <:title>Confirm</:title>
        <:default>Body</:default>
      </Dialog>
    </template>);
    let dialog = q('[data-test-pretui-dialog]') as HTMLDialogElement;
    assert.true(dialog.open, '@isOpen opened it');
    assert.strictEqual(dialog.dataset['size'], 'l', 'lg → l');

    await click(dialog);
    assert.strictEqual(
      sink.last,
      false,
      '@onOpenChange(false) fired on a backdrop dismiss — no @onClose passed, ' +
        'rather than a hard TypeError',
    );
  });

  test('Drawer accepts direction=left and onOpenChange', async function (assert) {
    let sink = new Sink();
    await render(<template>
      <Drawer @opened={{true}} @direction='left' @onOpenChange={{sink.take}}>
        <:default>Panel</:default>
      </Drawer>
    </template>);
    let drawer = q('[data-test-pretui-drawer]') as HTMLDialogElement;
    assert.true(drawer.open, '@opened opened it');
    assert.strictEqual(
      drawer.dataset['placement'],
      'start',
      'direction=left → the logical start edge',
    );
    await click(drawer);
    assert.strictEqual(sink.last, false, '@onOpenChange fired');
  });

  // A press inside the panel released on the backdrop, such as a text
  // selection that runs past the edge, clicks their common ancestor: the
  // <dialog> itself.
  test('a drag from inside the panel to the backdrop dismisses neither Dialog nor Drawer', async function (assert) {
    let sink = new Sink();
    await render(
      <template>
        <Dialog @open={{true}} @onOpenChange={{sink.take}} @label='Dialog'>
          <:default><p data-test-dialog-text>Text</p></:default>
        </Dialog>
        <Drawer @open={{true}} @onOpenChange={{sink.take}} @label='Drawer'>
          <:default><p data-test-drawer-text>Text</p></:default>
        </Drawer>
      </template>,
    );
    for (let [text, panel] of [
      ['[data-test-dialog-text]', '[data-test-pretui-dialog]'],
      ['[data-test-drawer-text]', '[data-test-pretui-drawer]'],
    ] as const) {
      sink.calls = 0;
      await triggerEvent(text, 'pointerdown');
      await triggerEvent(panel, 'pointerup');
      await triggerEvent(panel, 'click');
      assert.strictEqual(sink.calls, 0, `${panel} stays open after the drag`);

      await triggerEvent(panel, 'pointerdown');
      await click(panel);
      assert.strictEqual(sink.calls, 1, `${panel} closes on a backdrop click`);

      q(text)!.addEventListener('pointerdown', (e) => e.stopPropagation());
      await triggerEvent(text, 'pointerdown');
      await triggerEvent(panel, 'click');
      assert.strictEqual(
        sink.calls,
        1,
        `${panel} sees a press whose propagation its content stops`,
      );
    }
  });

  test('Drawer wraps its content in the scrolling body', async function (assert) {
    await render(<template>
      <Drawer @open={{true}} @onClose={{noop}} @label='Long drawer'>
        <:default><p data-test-line>Line</p></:default>
      </Drawer>
    </template>);
    // the harness delivers no stylesheet, so the scrollbar clearance itself is checked in a real render
    assert.dom('[data-test-pretui-drawer-body] [data-test-line]').exists();
  });

  // Scoped styles are inert in this harness, so the body's box is set inline.
  function scrollBodies() {
    let bodies = Array.from(
      document.querySelectorAll<HTMLElement>('[data-test-pretui-drawer-body]'),
    );
    for (let body of bodies) {
      body.style.height = '50px';
      body.style.overflowY = 'auto';
    }
    return bodies;
  }

  // The body is measured a frame after a change.
  async function frames() {
    for (let i = 0; i < 3; i++) {
      await new Promise(requestAnimationFrame);
    }
  }

  test('a Drawer body that scrolls only text is a named region with a tab stop', async function (assert) {
    await render(
      <template>
        <Drawer @open={{true}} @onClose={{noop}}>
          <:title>Release notes</:title>
          <:default><p style={{TALL}}>Text</p></:default>
        </Drawer>
        <Drawer @open={{true}} @onClose={{noop}} @label='Terms' @placement='start'>
          <:title>Read these</:title>
          <:default><p style={{TALL}}>Text</p></:default>
        </Drawer>
        <Drawer @open={{true}} @onClose={{noop}} @placement='bottom'>
          <:default><p style={{TALL}}>Text</p></:default>
        </Drawer>
      </template>,
    );
    let bodies = scrollBodies();
    await waitUntil(() => bodies.every((body) => body.tabIndex === 0));
    assert.deepEqual(
      bodies.map((body) => body.getAttribute('role')),
      ['region', 'region', 'region'],
    );
    assert.deepEqual(
      bodies.map(
        (body) =>
          body.getAttribute('aria-label') ??
          document
            .getElementById(body.getAttribute('aria-labelledby') ?? '')
            ?.textContent?.trim(),
      ),
      ['Release notes', 'Terms', 'Drawer content'],
      'named by the title, by @label over the title, and without either',
    );
  });

  test('a Drawer body has a tab stop while it scrolls, also with a control in it, and loses it once it fits', async function (assert) {
    let state = new BodyState();
    await render(
      <template>
        <Drawer @open={{true}} @onClose={{noop}} @label='Notes'>
          <:default>
            <button type='button' data-test-edit>Edit</button>
            {{#if state.long}}<p style={{TALL}}>Text</p>{{/if}}
          </:default>
        </Drawer>
      </template>,
    );
    let body = scrollBodies()[0]!;
    let hasStop = () => body.hasAttribute('tabindex');
    await waitUntil(hasStop);
    assert.strictEqual(body.getAttribute('role'), 'region');

    let writes = 0;
    let observer = new MutationObserver((records) => (writes += records.length));
    observer.observe(body, { attributes: true });
    // a content change measures again, with the same answer
    q('[data-test-edit]')!.append(' all');
    await frames();
    observer.disconnect();
    assert.strictEqual(writes, 0, 'measuring settles');

    body.focus();
    state.long = false;
    await settled();
    await frames();
    assert.true(hasStop(), 'a focused body keeps its stop');
    assert.strictEqual(document.activeElement, body, 'and its focus');
    q('[data-test-edit]')!.focus();
    await waitUntil(() => !hasStop());
    assert.false(body.hasAttribute('role'), 'no region once the content fits');
    assert.false(body.hasAttribute('aria-label'), 'and no name without a role');
  });

  test('a Drawer body that scrolls only sideways has a tab stop', async function (assert) {
    await render(
      <template>
        <Drawer @open={{true}} @onClose={{noop}} @label='Notes'>
          <:default><div style={{WIDE}}></div></:default>
        </Drawer>
      </template>,
    );
    let body = scrollBodies()[0]!;
    await frames();
    assert.true(body.scrollHeight <= body.clientHeight, 'it fits in height');
    assert.strictEqual(body.getAttribute('tabindex'), '0');
    assert.strictEqual(body.getAttribute('role'), 'region');
  });

  test('a Drawer body has no tab stop when the drawer opens again', async function (assert) {
    let state = new BodyState();
    await render(
      <template>
        <Drawer @open={{state.open}} @onClose={{noop}} @label='Notes'>
          <:default><p style={{TALL}}>Text</p></:default>
        </Drawer>
      </template>,
    );
    let body = scrollBodies()[0]!;
    await waitUntil(() => body.hasAttribute('tabindex'));

    // what showModal() finds, which picks the initial focus from it
    let dialog = q('[data-test-pretui-drawer]') as HTMLDialogElement;
    let stopAtOpen: boolean | undefined;
    dialog.showModal = () => {
      stopAtOpen = body.hasAttribute('tabindex');
      HTMLDialogElement.prototype.showModal.call(dialog);
    };
    state.open = false;
    // not a frame, so no measurement runs in between
    while (dialog.open) {
      await Promise.resolve();
    }
    state.open = true;
    await waitUntil(() => stopAtOpen !== undefined);
    assert.false(stopAtOpen);
    await waitUntil(() => body.hasAttribute('tabindex'));
    assert.strictEqual(body.tabIndex, 0, 'and has it once open');
  });

  test('Popover is now a hybrid: defaultOpen + onOpenChange, uncontrolled still works', async function (assert) {
    let sink = new Sink();
    await render(<template>
      <Popover @defaultOpen={{true}} @side='top' @onOpenChange={{sink.take}}>
        <:trigger as |open toggle|>
          <button type='button' data-test-pop-trigger {{on 'click' toggle}}>
            {{if open 'Close' 'Open'}}
          </button>
        </:trigger>
        <:default>Panel body</:default>
      </Popover>
    </template>);
    assert.ok(
      q('[data-test-pretui-popover-panel]'),
      '@defaultOpen opened it without a controlled arg',
    );
    await click('[data-test-pop-trigger]');
    assert.strictEqual(sink.calls, 1, '@onOpenChange fired on close');
    assert.strictEqual(sink.last, false, '…with the next open state');
    assert.notOk(
      q('[data-test-pretui-popover-panel]'),
      'uncontrolled state still moves on its own',
    );
  });

  test('Popover honours a controlled @open', async function (assert) {
    let sink = new Sink();
    await render(<template>
      <Popover @open={{true}} @onOpenChange={{sink.take}}>
        <:trigger as |open toggle|>
          <button type='button' data-test-pop2-trigger {{on 'click' toggle}}>
            {{if open 'Close' 'Open'}}
          </button>
        </:trigger>
        <:default>Panel body</:default>
      </Popover>
    </template>);
    await click('[data-test-pop2-trigger]');
    assert.strictEqual(sink.last, false, 'the parent is told');
    assert.ok(
      q('[data-test-pretui-popover-panel]'),
      'but the panel stays open until the parent says otherwise',
    );
  });
});

module('Pretui | overlay naming and focus', function (hooks) {
  setupCardTest(hooks);

  test('Dialog and Drawer are named by their title unless @label names them', async function (assert) {
    await render(
      <template>
        <Dialog @open={{true}} @onClose={{noop}}>
          <:title>Delete project</:title>
          <:default>Body</:default>
        </Dialog>
        <Drawer @open={{true}} @onClose={{noop}} @label='Filters'>
          <:title>Refine results</:title>
          <:default>Panel</:default>
        </Drawer>
      </template>,
    );
    let dialog = q('[data-test-pretui-dialog]') as HTMLDialogElement;
    let titleId = dialog.getAttribute('aria-labelledby');
    assert.ok(titleId, 'the dialog points at a title');
    assert.strictEqual(
      document.getElementById(titleId!)?.textContent?.trim(),
      'Delete project',
      '…whose text is the <:title> block',
    );
    let drawer = q('[data-test-pretui-drawer]') as HTMLDialogElement;
    assert.strictEqual(drawer.getAttribute('aria-label'), 'Filters');
    assert.false(
      drawer.hasAttribute('aria-labelledby'),
      '@label wins: aria-labelledby would outrank aria-label in the name',
    );
  });

  test('Popover moves focus into the panel when its trigger opens it', async function (assert) {
    await render(
      <template>
        <Popover @label='Share'>
          <:trigger as |open toggle|>
            <button type='button' data-test-pop3-trigger {{on 'click' toggle}}>
              {{if open 'Close' 'Open'}}
            </button>
          </:trigger>
          <:default>
            <button type='button' tabindex='-1'>Skipped</button>
            <button type='button' data-test-pop3-first>Copy link</button>
          </:default>
        </Popover>
        <Popover @defaultOpen={{true}} @label='Already open'>
          <:trigger>
            <button type='button'>Trigger</button>
          </:trigger>
          <:default>
            <button type='button' data-test-pop4-first>Inside</button>
          </:default>
        </Popover>
      </template>,
    );
    await new Promise((resolve) => requestAnimationFrame(resolve));
    assert
      .dom('[data-test-pop4-first]')
      .isNotFocused('a panel rendered open does not take focus');

    await click('[data-test-pop3-trigger]');
    await waitUntil(
      () => document.activeElement === q('[data-test-pop3-first]'),
    );
    assert
      .dom('[data-test-pop3-first]')
      .isFocused('the first control the keyboard can reach takes focus');

    await triggerKeyEvent('[data-test-pop3-first]', 'keydown', 'Escape');
    assert
      .dom('[data-test-pop3-trigger]')
      .isFocused('Escape hands focus back to the trigger');
  });

  test('Popover focus skips a hidden control and leaves one that focused itself', async function (assert) {
    const focusOnInsert = modifier((el: HTMLElement) => el.focus());
    const hide = modifier((el: HTMLElement) => {
      el.style.visibility = 'hidden';
    });
    await render(
      <template>
        <Popover @label='Hidden first'>
          <:trigger as |_open toggle|>
            <button type='button' data-test-pop7-trigger {{on 'click' toggle}}>
              Open
            </button>
          </:trigger>
          <:default>
            <button type='button' {{hide}}>Hidden</button>
            <button type='button' data-test-pop7-visible>Visible</button>
          </:default>
        </Popover>
        <Popover @label='Search'>
          <:trigger as |_open toggle|>
            <button type='button' data-test-pop8-trigger {{on 'click' toggle}}>
              Open
            </button>
          </:trigger>
          <:default>
            <button type='button'>Filter</button>
            <input aria-label='Search' data-test-pop8-search {{focusOnInsert}} />
          </:default>
        </Popover>
      </template>,
    );
    let frame = () => new Promise((resolve) => requestAnimationFrame(resolve));

    await click('[data-test-pop7-trigger]');
    await frame();
    await frame();
    assert
      .dom('[data-test-pop7-visible]')
      .isFocused('a control that ignores focus() is passed over');
    await triggerKeyEvent('[data-test-pop7-visible]', 'keydown', 'Escape');
    assert.notOk(q('[data-test-pretui-popover-panel]'), 'Escape closes the first popover');
    assert.dom('[data-test-pop7-trigger]').isFocused();

    await click('[data-test-pop8-trigger]');
    await frame();
    await frame();
    assert
      .dom('[data-test-pop8-search]')
      .isFocused('a control that focused itself on insert keeps focus');
  });

  test('Popover focus: a panel with no control takes it, a declined open does not', async function (assert) {
    class Parent {
      @tracked open = false;
      decline = () => {};
      openLater = () => (this.open = true);
    }
    let parent = new Parent();
    let frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    await render(
      <template>
        <Popover @label='Note'>
          <:trigger as |open toggle|>
            <button type='button' data-test-pop5-trigger {{on 'click' toggle}}>
              {{if open 'Close' 'Open'}}
            </button>
          </:trigger>
          <:default>Plain text only</:default>
        </Popover>
        <Popover
          @open={{parent.open}}
          @onOpenChange={{parent.decline}}
          @label='Controlled'
        >
          <:trigger as |_open toggle|>
            <button type='button' data-test-pop6-trigger {{on 'click' toggle}}>
              Ask
            </button>
          </:trigger>
          <:default>
            <button type='button' data-test-pop6-inside>Inside</button>
          </:default>
        </Popover>
        <button
          type='button'
          data-test-pop6-elsewhere
          {{on 'click' parent.openLater}}
        >Open from elsewhere</button>
      </template>,
    );

    await click('[data-test-pop5-trigger]');
    let panel = q(
      '[data-test-pretui-popover-panel]',
    ) as HTMLElement;
    await waitUntil(() => document.activeElement === panel);
    assert.strictEqual(
      document.activeElement,
      panel,
      'the panel itself takes focus when it holds no control',
    );
    await triggerKeyEvent(panel, 'keydown', 'Escape');

    await click('[data-test-pop6-trigger]');
    assert
      .dom('[data-test-pop6-inside]')
      .doesNotExist('the parent declined the open');
    await frame();
    await frame();
    await click('[data-test-pop6-elsewhere]');
    await frame();
    await frame();
    assert
      .dom('[data-test-pop6-inside]')
      .isNotFocused('an open the parent starts later leaves focus where it is');
    assert.dom('[data-test-pop6-elsewhere]').isFocused();
  });
});

class Reorder {
  @tracked ids = ['a', 'b'];
  @tracked open = false;
  @tracked nestedOpen = false;
  @tracked outsideOpen = false;
  show = () => (this.open = true);
  hide = () => (this.open = false);
  showNested = () => (this.nestedOpen = true);
  hideNested = () => (this.nestedOpen = false);
  showOutside = () => (this.outsideOpen = true);
  hideOutside = () => (this.outsideOpen = false);
  // Sorting `b` ahead moves `a`, the item that holds the modal.
  move = async () => {
    this.ids = ['b', 'a'];
    await settled();
  };
}

const isA = (id: string) => id === 'a';

const SHARE_MENU = [
  { label: 'Rename' },
  {
    kind: 'submenu' as const,
    label: 'Share',
    items: [{ label: 'Copy link' }, { label: 'Email' }],
  },
];

module('Pretui | a modal whose ancestor moves', function (hooks) {
  setupCardTest(hooks);

  function assertModalOnTop(assert: Assert, selector: string, message: string) {
    let el = q(selector) as HTMLDialogElement;
    assert.true(el.matches(':modal'), `${message}: it is modal`);
    let { left, top, width, height } = el.getBoundingClientRect();
    assert.true(
      el.contains(
        document.elementFromPoint(left + width / 2, top + height / 2),
      ),
      `${message}: it is on top`,
    );
  }

  test('Dialog stays modal, with its focus, and says nothing about it', async function (assert) {
    let state = new Reorder();
    let events: string[] = [];
    let note = (e: Event) => events.push(e.type);
    await render(
      <template>
        <button type='button' data-test-behind>Behind</button>
        <ul>
          {{#each state.ids key='@identity' as |id|}}
            <li data-test-item={{id}}>
              {{#if (isA id)}}
                <button
                  type='button'
                  data-test-opener
                  {{on 'click' state.show}}
                >Open</button>
                <Dialog
                  @open={{state.open}}
                  @onClose={{state.hide}}
                  @label='Rename'
                  {{on 'close' note}}
                  {{on 'cancel' note}}
                >
                  <button type='button'>First</button>
                  <input aria-label='Name' data-test-name />
                </Dialog>
              {{/if}}
            </li>
          {{/each}}
        </ul>
      </template>,
    );
    let opener = q('[data-test-opener]')!;
    opener.focus();
    await click(opener);
    q('[data-test-name]')!.focus();
    let item = q('[data-test-item="a"]')!;

    // `boxel test` loads no scoped styles, so the opening transition is here.
    let style = document.createElement('style');
    style.textContent = `
      [data-test-pretui-dialog] { transition: opacity 10s; }
      @starting-style { [data-test-pretui-dialog][open] { opacity: 0; } }`;
    item.append(style);

    let moved: Node[] = [];
    let watcher = new MutationObserver((records) =>
      moved.push(...records.flatMap((r) => [...r.addedNodes])),
    );
    watcher.observe(item.parentElement!, { childList: true });
    await state.move();
    watcher.disconnect();

    assert.true(
      moved.includes(item),
      'the list moved the item with the dialog',
    );
    assertModalOnTop(assert, '[data-test-pretui-dialog]', 'after the move');
    assert.dom('[data-test-name]').isFocused('focus is where it was');
    let dialog = q('[data-test-pretui-dialog]')!;
    assert.strictEqual(
      getComputedStyle(dialog).opacity,
      '1',
      'the opening transition does not play again',
    );
    q('[data-test-behind]')!.focus();
    assert
      .dom('[data-test-behind]')
      .isNotFocused('the page behind it is still inert');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(events, [], 'no close or cancel event fired');

    state.hide();
    await settled();
    assert.dom('[data-test-opener]').isFocused('closing returns focus');
  });

  test('dialogs opened on top of a moved one stay on top', async function (assert) {
    let state = new Reorder();
    let closed = 0;
    let onClosed = () => closed++;
    await render(
      <template>
        <button type='button' data-test-opener>Open</button>
        <Dialog
          @open={{state.outsideOpen}}
          @label='Outside the list'
          data-test-outside
          {{on 'close' onClosed}}
        >
          <input aria-label='Outside' data-test-outside-input />
        </Dialog>
        {{#each state.ids key='@identity' as |id|}}
          <div>
            {{#if (isA id)}}
              <Dialog @open={{state.open}} @label='Outer' data-test-outer>
                <button type='button'>First</button>
                <button type='button' data-test-outer-button>Outer</button>
                <Dialog
                  @open={{state.nestedOpen}}
                  @label='Nested'
                  data-test-nested
                >
                  <input aria-label='Nested' data-test-nested-input />
                </Dialog>
              </Dialog>
            {{/if}}
          </div>
        {{/each}}
      </template>,
    );
    q('[data-test-opener]')!.focus();
    state.show();
    await settled();
    q('[data-test-outer-button]')!.focus();
    state.showNested();
    await settled();

    state.showOutside();
    await settled();

    await state.move();
    assertModalOnTop(assert, '[data-test-outside]', 'outside the list');
    assert.dom('[data-test-outside-input]').isFocused();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.strictEqual(closed, 0, 'its close listener hears nothing');

    state.hideOutside();
    await settled();
    assertModalOnTop(assert, '[data-test-nested]', 'nested');
    assert.dom('[data-test-nested-input]').isFocused();
    assert.true(q('[data-test-outer]')!.matches(':modal'), 'outer is modal');

    state.hideNested();
    await settled();
    assert.dom('[data-test-outer-button]').isFocused('focus returns to outer');
    state.hide();
    await settled();
    assert.dom('[data-test-opener]').isFocused('focus returns to the page');
  });

  test('a dialog on top of a moved one keeps its scroll position', async function (assert) {
    let state = new Reorder();
    await render(
      <template>
        {{! template-lint-disable no-inline-styles }}
        <Dialog @open={{state.outsideOpen}} @label='Outside' data-test-outside>
          <button type='button'>Top</button>
          <div
            style='height: 100px; overflow: auto; scroll-behavior: smooth'
            data-test-scroller
          >
            <div style='height: 3000px'></div>
          </div>
          <div style='height: 3000px'></div>
        </Dialog>
        {{#each state.ids key='@identity' as |id|}}
          <div>
            {{#if (isA id)}}
              <Dialog @open={{state.open}} @label='Moved'>Moved</Dialog>
            {{/if}}
          </div>
        {{/each}}
      </template>,
    );
    state.show();
    await settled();
    state.showOutside();
    await settled();
    let outside = q('[data-test-outside]')!;
    let scroller = q('[data-test-scroller]')!;
    outside.scrollTop = 900;
    scroller.scrollTo({ top: 700, behavior: 'instant' });

    await state.move();
    assertModalOnTop(assert, '[data-test-outside]', 'after the move');
    assert.strictEqual(outside.scrollTop, 900, 'the dialog is where it was');
    assert.strictEqual(scroller.scrollTop, 700, 'and so is a list inside it');
  });

  test('a moved dialog scrolls back to its focused field', async function (assert) {
    let state = new Reorder();
    await render(
      <template>
        {{! template-lint-disable no-inline-styles }}
        {{#each state.ids key='@identity' as |id|}}
          <div>
            {{#if (isA id)}}
              <Dialog @open={{state.open}} @label='Moved' data-test-moved>
                <button type='button'>Top</button>
                <div style='height: 3000px'></div>
                <input aria-label='Low' data-test-low />
              </Dialog>
            {{/if}}
          </div>
        {{/each}}
      </template>,
    );
    state.show();
    await settled();
    let low = q('[data-test-low]')!;
    low.focus();
    let inView = () => {
      let box = q('[data-test-moved]')!.getBoundingClientRect();
      let { top, bottom } = low.getBoundingClientRect();
      return top >= box.top && bottom <= box.bottom;
    };
    // WebKit scrolls to a focused field after focus() returns.
    await waitUntil(inView);

    // The browser resets the dialog's scroll position as it moves.
    await state.move();
    await waitUntil(inView);
    assert.dom(low).isFocused();
    assert.true(inView(), 'the field is in view');
  });

  test('a menu open in a dialog on top of a moved one stays open above it', async function (assert) {
    let state = new Reorder();
    let changes: boolean[] = [];
    let onOpenChange = (open: boolean) => changes.push(open);
    await render(
      <template>
        <Dialog @open={{state.outsideOpen}} @label='Outside' data-test-outside>
          <Menu @items={{SHARE_MENU}} @onOpenChange={{onOpenChange}}>
            <:trigger as |_open toggle|>
              <button
                type='button'
                data-test-menu-trigger
                {{on 'click' toggle}}
              >Actions</button>
            </:trigger>
          </Menu>
        </Dialog>
        {{#each state.ids key='@identity' as |id|}}
          <div data-test-item={{id}}>
            {{#if (isA id)}}
              <Dialog @open={{state.open}} @label='Moved'>Moved</Dialog>
            {{/if}}
          </div>
        {{/each}}
      </template>,
    );
    state.show();
    await settled();
    state.showOutside();
    await settled();
    await click('[data-test-menu-trigger]');
    let menu = q('[data-test-pretui-menu-panel="0"]')!;
    await click(menu.querySelectorAll<HTMLElement>('[data-menu-key]')[1]!);
    await waitUntil(() => q('[data-test-pretui-menu-panel="1"]'));
    let submenu = q('[data-test-pretui-menu-panel="1"]')!;
    let item = submenu.querySelector<HTMLElement>('[data-menu-key]')!;
    item.focus();

    // Both panels in the dialog's middle, so only their order decides which
    // one is on top. `boxel test` loads no scoped styles, so the opening
    // transition is here too.
    let style = document.createElement('style');
    style.textContent = `
      [data-test-pretui-menu-panel] {
        inset: 0 !important; margin: auto !important; transition: opacity 10s;
      }
      [data-test-pretui-menu-panel='0'] { width: 300px; height: 300px; }
      [data-test-pretui-menu-panel='1'] { width: 100px; height: 100px; }
      @starting-style {
        [data-test-pretui-menu-panel]:popover-open { opacity: 0; }
      }`;
    q('[data-test-item="b"]')!.append(style);
    let middle = { x: innerWidth / 2, y: innerHeight / 2 };
    let at = (offset: number) =>
      document.elementFromPoint(middle.x + offset, middle.y + offset);
    assert.true(submenu.contains(at(0)), 'the submenu starts on top');
    changes.length = 0;

    await state.move();
    assert.true(q('[data-test-outside]')!.matches(':modal'), 'still modal');
    assert.true(menu.contains(at(-100)), 'the menu is above the dialog');
    assert.true(submenu.contains(at(0)), 'the submenu is above the menu');
    assert.strictEqual(document.activeElement, item, 'its item keeps focus');
    assert.strictEqual(
      getComputedStyle(menu).opacity,
      '1',
      'its opening transition does not play again',
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(changes, [], 'it never asked to close or open');
    assert.true(
      menu.isConnected && submenu.isConnected,
      'both levels are still open',
    );
  });

  test('a dialog the browser closed counts as newly opened next time', async function (assert) {
    let state = new Reorder();
    await render(
      <template>
        <Dialog @open={{state.outsideOpen}} @label='Outside' data-test-outside>
          <input aria-label='Outside' />
        </Dialog>
        {{#each state.ids key='@identity' as |id|}}
          <div>
            {{#if (isA id)}}
              <Dialog @open={{state.open}} @label='Moved'>
                <input aria-label='Moved' />
              </Dialog>
            {{/if}}
          </div>
        {{/each}}
      </template>,
    );
    state.showOutside();
    await settled();
    // What Chrome does with an Escape it doesn't let the page cancel.
    (q('[data-test-outside]') as HTMLDialogElement).close();
    state.hideOutside();
    await settled();
    state.show();
    await settled();
    state.showOutside();
    await settled();

    await state.move();
    assertModalOnTop(assert, '[data-test-outside]', 'the last one opened');
  });

  test('Drawer stays modal', async function (assert) {
    let state = new Reorder();
    await render(
      <template>
        {{#each state.ids key='@identity' as |id|}}
          <div>
            {{#if (isA id)}}
              <Drawer @open={{true}} @label='Filters'>Panel</Drawer>
            {{/if}}
          </div>
        {{/each}}
      </template>,
    );
    await state.move();
    assert.true(q('[data-test-pretui-drawer]')!.matches(':modal'));
  });
});
