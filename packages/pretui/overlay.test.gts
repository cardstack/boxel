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
  settled,
  click,
  triggerEvent,
  triggerKeyEvent,
  waitUntil,
} from '@ember/test-helpers';
import { setupCardTest } from '@cardstack/host/tests/helpers';
import { tracked } from '@glimmer/tracking';
import { htmlSafe } from '@ember/template';
import { modifier } from 'ember-modifier';
import { Button } from './components/button';
import { Dialog } from './components/dialog';
import { Drawer } from './components/drawer';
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
const HIDDEN = htmlSafe('visibility: hidden');

class BodyState {
  @tracked control = false;
  @tracked disabled = false;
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

  test('a Drawer body has no tab stop of its own while Tab reaches a control in it, or while it does not scroll', async function (assert) {
    let state = new BodyState();
    await render(
      <template>
        <Drawer @open={{true}} @onClose={{noop}} @label='Notes'>
          <:default>
            <button type='button' tabindex='-1'>Skipped by Tab</button>
            <button type='button' style={{HIDDEN}}>Hidden</button>
            {{#if state.control}}<button type='button' disabled={{state.disabled}} data-test-edit>Edit</button>{{/if}}
            {{#if state.long}}<p style={{TALL}}>Text</p>{{/if}}
          </:default>
        </Drawer>
      </template>,
    );
    let body = scrollBodies()[0]!;
    let hasStop = () => body.hasAttribute('tabindex');
    await waitUntil(hasStop);
    assert.true(hasStop(), 'controls Tab skips do not count');

    state.control = true;
    await waitUntil(() => !hasStop());
    assert.false(body.hasAttribute('role'), 'no region while a control is there');
    assert.false(body.hasAttribute('aria-label'), 'and no name without a role');

    state.disabled = true;
    await waitUntil(hasStop);
    assert.true(hasStop(), 'a disabled control does not count');

    let writes = 0;
    let observer = new MutationObserver((records) => (writes += records.length));
    observer.observe(body, { attributes: true });
    body.focus();
    state.disabled = false;
    await settled();
    // the body is measured a frame after the change
    for (let i = 0; i < 3; i++) {
      await new Promise(requestAnimationFrame);
    }
    observer.disconnect();
    assert.strictEqual(writes, 0, 'measuring settles');
    assert.true(hasStop(), 'a focused body keeps its stop');
    assert.strictEqual(document.activeElement, body, 'and its focus');
    q('[data-test-edit]')!.focus();
    await waitUntil(() => !hasStop());
    assert.false(hasStop(), 'the stop goes once focus leaves');

    state.control = false;
    await waitUntil(hasStop);
    state.long = false;
    await waitUntil(() => !hasStop());
    assert.false(body.hasAttribute('role'), 'no region once the content fits');
  });

  test('a Drawer body takes a tab stop when its only control is a link that loses its href', async function (assert) {
    let state = new BodyState();
    await render(
      <template>
        <Drawer @open={{true}} @onClose={{noop}} @label='Notes'>
          <:default>
            <Button @href='#notes' @disabled={{state.disabled}}>Open</Button>
            <p style={{TALL}}>Text</p>
          </:default>
        </Drawer>
      </template>,
    );
    let body = scrollBodies()[0]!;
    // let the first measurements pass, so only the link can cause the next one
    for (let i = 0; i < 5; i++) {
      await new Promise(requestAnimationFrame);
    }
    assert.false(body.hasAttribute('tabindex'), 'Tab reaches the link');

    state.disabled = true;
    await waitUntil(() => body.hasAttribute('tabindex'));
    assert.strictEqual(body.tabIndex, 0, 'a disabled link does not count');
  });

  test('a Drawer body takes a tab stop when its only control turns invisible in place', async function (assert) {
    let state = new BodyState();
    await render(
      <template>
        <Drawer @open={{true}} @onClose={{noop}} @label='Notes'>
          <:default>
            <button type='button' style={{if state.disabled HIDDEN}}>Edit</button>
            <p style={{TALL}}>Text</p>
          </:default>
        </Drawer>
      </template>,
    );
    let body = scrollBodies()[0]!;
    // let the first measurements pass, so only the button can cause the next one
    for (let i = 0; i < 5; i++) {
      await new Promise(requestAnimationFrame);
    }
    assert.false(body.hasAttribute('tabindex'), 'Tab reaches the button');

    state.disabled = true;
    await waitUntil(() => body.hasAttribute('tabindex'));
    assert.strictEqual(body.tabIndex, 0, 'an invisible button does not count');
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
