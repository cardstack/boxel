// Pretui — SplitPanes unit tests.
//
// Run with `boxel test`; deployment leaves `*.test.gts` off the realm.
// The test harness delivers no stylesheet, so a pane's size is read from the
// flex-grow it's given, and a divider's from its ARIA value. The drag tests
// measure the panes' boxes, as the component does, to turn percent into px.
import { module, test } from 'qunit';
import { tracked } from '@glimmer/tracking';
import {
  doubleClick,
  render,
  settled,
  triggerKeyEvent,
} from '@ember/test-helpers';
import { setupCardTest } from '@cardstack/host/tests/helpers';
import { SplitPanes } from './split-panes';

const HANDLE = '[data-test-pretui-split-handle]';

function root(): HTMLElement {
  return document.querySelector('[data-test-pretui-split-panes]')!;
}

function handles(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(HANDLE)];
}

function panes(): HTMLElement[] {
  return [
    ...document.querySelectorAll<HTMLElement>('[data-test-pretui-split-pane]'),
  ];
}

function sizes(): number[] {
  return panes().map((pane) => Number(pane.style.flexGrow));
}

// [aria-valuenow, aria-valuemin, aria-valuemax]
function position(handle = handles()[0]!): number[] {
  return ['now', 'min', 'max'].map((name) =>
    Number(handle.getAttribute(`aria-value${name}`)),
  );
}

async function press(
  key: string,
  options: { altKey?: boolean; shiftKey?: boolean } = {},
  handle = handles()[0]!,
) {
  await triggerKeyEvent(handle, 'keydown', key, options);
}

// Turns a percent of the group into screen px, from the panes' real boxes.
function pxFor(percent: number, vertical = false): number {
  let length = panes().reduce((sum, pane) => {
    let { height, width } = pane.getBoundingClientRect();
    return sum + (vertical ? height : width);
  }, 0);
  return (percent / 100) * length;
}

// The primary button is held from pointerdown until pointerup, as in a real
// drag, unless `buttons` says otherwise.
async function pointer(
  type: string,
  along = 0,
  {
    buttons = type === 'pointerdown' || type === 'pointermove' ? 1 : 0,
    pointerId = 1,
    pointerType = 'mouse',
    target = handles()[0]!,
    vertical = false,
  } = {},
) {
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      buttons,
      pointerId,
      pointerType,
      clientX: vertical ? 0 : 1000 + along,
      clientY: vertical ? 1000 + along : 0,
    }),
  );
  await settled();
}

function rounded(): number[] {
  return sizes().map((size) => Math.round(size * 100) / 100);
}

module('Pretui | components/split-panes', function (hooks) {
  setupCardTest(hooks);

  test('each divider is a named, focusable separator that reports its position', async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{30}} @minSize={{20}} @collapsible={{false}}>
            <div data-test-left>nav</div>
          </Panel>
          <Handle aria-label='Resize nav' />
          <Panel @minSize={{10}} @collapsible={{false}}>
            <div data-test-right>body</div>
          </Panel>
        </SplitPanes>
      </template>,
    );
    assert.dom('[data-test-left]', root()).hasText('nav');
    assert.dom('[data-test-right]', root()).hasText('body');
    assert.deepEqual(
      sizes(),
      [30, 70],
      'a pane with no default fills the rest',
    );
    assert.dom(HANDLE).hasAttribute('role', 'separator');
    assert.dom(HANDLE).hasAttribute('tabindex', '0');
    assert.dom(HANDLE).hasAttribute('aria-label', 'Resize nav');
    assert.dom(HANDLE).hasAttribute('aria-orientation', 'vertical');
    assert.deepEqual(position(), [30, 20, 90]);
  });

  test('the arrow keys along the split move the divider, and Shift moves it further', async function (assert) {
    let layouts: number[][] = [];
    let record = (layout: number[]) => layouts.push(layout);
    await render(
      <template>
        <SplitPanes @onLayoutChange={{record}} as |Panel Handle|>
          <Panel @defaultSize={{40}}>a</Panel>
          <Handle />
          <Panel @defaultSize={{60}}>b</Panel>
        </SplitPanes>
      </template>,
    );
    assert.dom(HANDLE).hasAttribute('aria-label', 'Resize panes');
    await press('ArrowRight');
    assert.deepEqual(sizes(), [45, 55]);
    assert.strictEqual(position()[0], 45);
    await press('ArrowLeft', { shiftKey: true });
    assert.deepEqual(sizes(), [25, 75]);
    await press('ArrowDown');
    await press('ArrowRight', { altKey: true });
    assert.deepEqual(sizes(), [25, 75], 'other keys leave it alone');
    assert.deepEqual(layouts, [
      [40, 60],
      [45, 55],
      [25, 75],
    ]);
  });

  test('a vertical split is moved by Up and Down', async function (assert) {
    await render(
      <template>
        <SplitPanes @orientation='vertical' as |Panel Handle|>
          <Panel @defaultSize={{50}}>a</Panel>
          <Handle />
          <Panel @defaultSize={{50}}>b</Panel>
        </SplitPanes>
      </template>,
    );
    assert.dom(root()).hasAttribute('data-orientation', 'vertical');
    assert.dom(HANDLE).hasAttribute('aria-orientation', 'horizontal');
    await press('ArrowRight');
    assert.deepEqual(sizes(), [50, 50]);
    await press('ArrowDown');
    assert.deepEqual(sizes(), [55, 45]);
    await press('ArrowUp', { shiftKey: true });
    assert.deepEqual(sizes(), [35, 65]);
  });

  test('@bordered={{false}} marks its own handles borderless, not those of a nested split', async function (assert) {
    await render(
      <template>
        <SplitPanes @bordered={{false}} as |Panel Handle|>
          <Panel>a</Panel>
          <Handle data-test-outer />
          <Panel>
            <SplitPanes as |InnerPanel InnerHandle|>
              <InnerPanel>b</InnerPanel>
              <InnerHandle data-test-inner />
              <InnerPanel>c</InnerPanel>
            </SplitPanes>
          </Panel>
        </SplitPanes>
      </template>,
    );
    assert.dom('[data-test-outer]').hasAttribute('data-borderless', 'true');
    assert.dom('[data-test-inner]').doesNotHaveAttribute('data-borderless');
  });

  test('in a right-to-left context the arrow keys follow the screen', async function (assert) {
    await render(
      <template>
        <div dir='rtl'>
          <SplitPanes as |Panel Handle|>
            <Panel @defaultSize={{40}}>a</Panel>
            <Handle />
            <Panel @defaultSize={{60}}>b</Panel>
          </SplitPanes>
        </div>
      </template>,
    );
    await press('ArrowRight');
    assert.deepEqual(sizes(), [35, 65], 'the first pane is on the right');
    await press('ArrowLeft');
    assert.deepEqual(sizes(), [40, 60]);
  });

  test('a collapsible pane closes below its minimum, opens at it, and is inert while closed', async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{22}} @minSize={{20}}>a</Panel>
          <Handle />
          <Panel @defaultSize={{78}} @maxSize={{100}}>b</Panel>
        </SplitPanes>
      </template>,
    );
    await press('ArrowLeft');
    assert.deepEqual(sizes(), [0, 100]);
    assert.deepEqual(
      panes().map((pane) => pane.inert),
      [true, false],
    );
    await press('ArrowRight');
    assert.deepEqual(sizes(), [20, 80]);
    assert.false(panes()[0]!.inert);
  });

  test('Home and End go to the limits, which a maximum on either pane sets', async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{40}} @maxSize={{70}}>a</Panel>
          <Handle />
          <Panel @defaultSize={{60}} @maxSize={{85}}>b</Panel>
        </SplitPanes>
      </template>,
    );
    assert.deepEqual(position(), [40, 15, 70]);
    await press('Home');
    assert.deepEqual(sizes(), [15, 85]);
    await press('End');
    assert.deepEqual(sizes(), [70, 30]);
    assert.deepEqual(position(), [70, 15, 70], 'the limits stay put');
  });

  test('with three panes the limits count every pane, and going to one disturbs no more panes than it needs to', async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{30}} @minSize={{20}} @collapsible={{false}}>
            a
          </Panel>
          <Handle />
          <Panel @defaultSize={{40}} @minSize={{10}} @collapsible={{false}}>
            b
          </Panel>
          <Handle />
          <Panel @defaultSize={{30}} @minSize={{10}} @collapsible={{false}}>
            c
          </Panel>
        </SplitPanes>
      </template>,
    );
    let [first, second] = handles();
    assert.deepEqual(position(first), [30, 20, 80]);
    assert.deepEqual(position(second), [40, 10, 60]);
    await press('Home', {}, second);
    assert.deepEqual(sizes(), [30, 10, 60]);
    await press('End', {}, first);
    assert.deepEqual(sizes(), [80, 10, 10]);
  });

  test('the limits count the panes past a closed one', async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel
            @defaultSize={{45}}
            @minSize={{15}}
            @maxSize={{60}}
            @collapsible={{false}}
          >a</Panel>
          <Handle />
          <Panel @defaultSize={{35}} @minSize={{20}} @maxSize={{40}}>b</Panel>
          <Handle />
          <Panel @defaultSize={{0}} @minSize={{30}}>c</Panel>
          <Handle />
          <Panel @defaultSize={{20}} @maxSize={{40}}>d</Panel>
        </SplitPanes>
      </template>,
    );
    let min = position()[1]!;
    await press('Home');
    assert.strictEqual(sizes()[0], min);
    await press('ArrowLeft');
    assert.strictEqual(sizes()[0], min, 'nothing goes further');
    assert.strictEqual(min, 20);
  });

  test('an arrow key reaches a limit that a full step would overshoot', async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{35}} @maxSize={{40}}>a</Panel>
          <Handle />
          <Panel @defaultSize={{65}} @minSize={{62}}>b</Panel>
        </SplitPanes>
      </template>,
    );
    assert.strictEqual(position()[2], 38);
    await press('ArrowRight');
    assert.deepEqual(sizes(), [38, 62]);
  });

  test('an arrow key goes past a size the panes refuse to the nearest one they take', async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{50}}>a</Panel>
          <Handle />
          <Panel @defaultSize={{50}} @maxSize={{50}}>b</Panel>
          <Handle />
          <Panel @defaultSize={{0}} @minSize={{30}}>c</Panel>
        </SplitPanes>
      </template>,
    );
    await press('ArrowLeft');
    assert.deepEqual(sizes(), [20, 50, 30]);
  });

  test('a double-click or Enter closes the first pane and reopens it at its size', async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{40}}>a</Panel>
          <Handle />
          <Panel @defaultSize={{60}}>b</Panel>
        </SplitPanes>
      </template>,
    );
    // From a size other than the default, which it would otherwise open at
    await press('ArrowRight');
    await doubleClick(HANDLE);
    assert.deepEqual(sizes(), [0, 100]);
    await doubleClick(HANDLE);
    assert.deepEqual(sizes(), [45, 55]);
    await press('Enter');
    assert.deepEqual(sizes(), [0, 100]);
    await press('Enter');
    assert.deepEqual(sizes(), [45, 55]);
  });

  test('a closed pane still reopens when moving another divider has made its old size impossible', async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{60}} @maxSize={{70}}>a</Panel>
          <Handle />
          <Panel @defaultSize={{30}} @minSize={{30}}>b</Panel>
          <Handle />
          <Panel @defaultSize={{10}} @minSize={{10}}>c</Panel>
        </SplitPanes>
      </template>,
    );
    let [first, second] = handles();
    await doubleClick(first!);
    await press('ArrowLeft', {}, second);
    await press('ArrowLeft', {}, second);
    assert.deepEqual(sizes(), [0, 80, 20]);
    await doubleClick(first!);
    assert.deepEqual(sizes(), [60, 30, 10]);
  });

  test('a pane closed by a run of arrow presses reopens at the size it had before them', async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{20}}>a</Panel>
          <Handle />
          <Panel @defaultSize={{80}}>b</Panel>
        </SplitPanes>
      </template>,
    );
    await press('ArrowRight');
    for (let i = 0; i < 6; i++) {
      await press('ArrowLeft');
    }
    assert.deepEqual(sizes(), [0, 100]);
    await press('Enter');
    assert.deepEqual(sizes(), [25, 75]);
  });

  test('a pane reopens at the size it had, not its default, when the panes beyond its neighbor must make room', async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{30}}>a</Panel>
          <Handle />
          <Panel @defaultSize={{40}} @minSize={{30}}>b</Panel>
          <Handle />
          <Panel @defaultSize={{30}}>c</Panel>
        </SplitPanes>
      </template>,
    );
    let [first, second] = handles();
    await press('ArrowRight', {}, first);
    await press('ArrowRight', {}, first);
    await press('Enter', {}, first);
    assert.deepEqual(sizes(), [0, 70, 30]);
    await press('ArrowLeft', { shiftKey: true }, second);
    assert.deepEqual(sizes(), [0, 50, 50]);
    await press('Enter', {}, first);
    assert.deepEqual(sizes(), [40, 30, 30]);
  });

  test('reopening a pane never closes another one that fits beside it', async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{60}}>a</Panel>
          <Handle />
          <Panel @defaultSize={{30}} @minSize={{30}}>b</Panel>
          <Handle />
          <Panel @defaultSize={{10}} @minSize={{10}}>c</Panel>
        </SplitPanes>
      </template>,
    );
    let [first, second] = handles();
    await doubleClick(first!);
    await press('ArrowLeft', {}, second);
    await press('ArrowLeft', {}, second);
    assert.deepEqual(sizes(), [0, 80, 20]);
    await doubleClick(first!);
    assert.deepEqual(sizes(), [60, 30, 10]);
  });

  test("panes whose minimums don't fit together take turns", async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{100}} @minSize={{60}}>a</Panel>
          <Handle />
          <Panel @defaultSize={{0}} @minSize={{60}}>b</Panel>
        </SplitPanes>
      </template>,
    );
    await doubleClick(HANDLE);
    assert.deepEqual(sizes(), [0, 100]);
    await doubleClick(HANDLE);
    assert.deepEqual(sizes(), [100, 0]);
  });

  test("a pane doesn't start closed when the others can't fill its room", async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{0}} @minSize={{15}}>a</Panel>
          <Handle />
          <Panel @maxSize={{90}}>b</Panel>
        </SplitPanes>
      </template>,
    );
    assert.deepEqual(sizes(), [15, 85]);
    await press('ArrowRight');
    assert.deepEqual(sizes(), [20, 80]);
  });

  test('only a pane whose default is 0 starts closed when the panes fit', async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @minSize={{40}} @collapsible={{false}}>a</Panel>
          <Handle />
          <Panel @minSize={{30}}>b</Panel>
          <Handle />
          <Panel>c</Panel>
          <Handle />
          <Panel @defaultSize={{0}} @minSize={{10}}>d</Panel>
        </SplitPanes>
      </template>,
    );
    assert.deepEqual(rounded(), [40, 30, 30, 0]);
  });

  test("a double-click leaves a pane that can't close as it is", async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{40}} @minSize={{20}} @collapsible={{false}}>
            a
          </Panel>
          <Handle />
          <Panel @defaultSize={{60}}>b</Panel>
        </SplitPanes>
      </template>,
    );
    await doubleClick(HANDLE);
    assert.deepEqual(sizes(), [40, 60]);
  });

  test('a lone pane fills the group, even one that starts closed', async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel|>
          <Panel @defaultSize={{0}}>a</Panel>
        </SplitPanes>
      </template>,
    );
    assert.deepEqual(sizes(), [100]);
    assert.false(panes()[0]!.inert);
  });

  test('@reverseCollapse closes the last of two panes', async function (assert) {
    await render(
      <template>
        <SplitPanes @reverseCollapse={{true}} as |Panel Handle|>
          <Panel @defaultSize={{40}}>a</Panel>
          <Handle />
          <Panel @defaultSize={{60}}>b</Panel>
        </SplitPanes>
      </template>,
    );
    await doubleClick(HANDLE);
    assert.deepEqual(sizes(), [100, 0]);
    await doubleClick(HANDLE);
    assert.deepEqual(sizes(), [40, 60]);
  });

  test('with four panes the outer dividers close the end panes and the middle one closes nothing', async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{10}}>a</Panel>
          <Handle />
          <Panel @defaultSize={{20}}>b</Panel>
          <Handle />
          <Panel @defaultSize={{30}}>c</Panel>
          <Handle />
          <Panel @defaultSize={{40}}>d</Panel>
        </SplitPanes>
      </template>,
    );
    let [first, middle, last] = handles();
    await doubleClick(middle!);
    assert.deepEqual(sizes(), [10, 20, 30, 40]);
    await doubleClick(first!);
    assert.deepEqual(sizes(), [0, 30, 30, 40]);
    await doubleClick(last!);
    assert.deepEqual(sizes(), [0, 30, 70, 0]);
  });

  test('a pane that started closed opens at its minimum, or at half the group', async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{0}} @minSize={{15}}>a</Panel>
          <Handle />
          <Panel @defaultSize={{100}}>b</Panel>
        </SplitPanes>
      </template>,
    );
    await doubleClick(HANDLE);
    assert.deepEqual(sizes(), [15, 85]);

    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{0}}>a</Panel>
          <Handle />
          <Panel @defaultSize={{100}}>b</Panel>
        </SplitPanes>
      </template>,
    );
    await doubleClick(HANDLE);
    assert.deepEqual(sizes(), [50, 50]);
  });

  test("a pane that started closed takes no more than the other panes can give, and stays closed when that's under its minimum", async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{0}}>a</Panel>
          <Handle />
          <Panel @defaultSize={{100}} @minSize={{60}}>b</Panel>
        </SplitPanes>
      </template>,
    );
    await doubleClick(HANDLE);
    assert.deepEqual(sizes(), [40, 60]);

    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{0}} @minSize={{30}}>a</Panel>
          <Handle />
          <Panel @defaultSize={{100}} @minSize={{80}}>b</Panel>
        </SplitPanes>
      </template>,
    );
    await doubleClick(HANDLE);
    assert.deepEqual(sizes(), [0, 100]);
  });

  test('opening a pane beside sizes that need rounding leaves the dividers movable', async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{0}}>a</Panel>
          <Handle />
          <Panel @defaultSize={{33.3333333333}}>b</Panel>
          <Handle />
          <Panel @defaultSize={{66.6666666667}}>c</Panel>
        </SplitPanes>
      </template>,
    );
    await doubleClick(HANDLE);
    assert.deepEqual(sizes().map(Math.round), [50, 17, 33]);
    await press('ArrowLeft');
    assert.deepEqual(sizes().map(Math.round), [45, 22, 33]);
  });

  test('a divider pushes past a pane at its minimum to the ones beyond it', async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{40}}>a</Panel>
          <Handle />
          <Panel @defaultSize={{20}} @minSize={{15}} @collapsible={{false}}>
            b
          </Panel>
          <Handle />
          <Panel @defaultSize={{40}}>c</Panel>
        </SplitPanes>
      </template>,
    );
    await press('ArrowRight', { shiftKey: true });
    assert.deepEqual(sizes(), [60, 15, 25]);
  });

  test('a pane added between two others takes its place in order', async function (assert) {
    class State {
      @tracked showMiddle = false;
    }
    let state = new State();
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{20}}>a</Panel>
          <Handle />
          {{#if state.showMiddle}}
            <Panel @defaultSize={{30}}>b</Panel>
            <Handle />
          {{/if}}
          <Panel>c</Panel>
        </SplitPanes>
      </template>,
    );
    assert.deepEqual(sizes(), [20, 80]);

    state.showMiddle = true;
    await settled();
    assert.deepEqual(sizes(), [20, 30, 50]);
    await press('ArrowRight', {}, handles()[1]);
    assert.deepEqual(sizes(), [20, 35, 45]);

    state.showMiddle = false;
    await settled();
    assert.deepEqual(sizes(), [20, 80]);
  });

  test('a split nested in a pane moves on its own', async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{40}}>
            <SplitPanes @orientation='vertical' as |InnerPanel InnerHandle|>
              <InnerPanel @defaultSize={{70}}>a</InnerPanel>
              <InnerHandle data-test-inner />
              <InnerPanel @defaultSize={{30}}>b</InnerPanel>
            </SplitPanes>
          </Panel>
          <Handle data-test-outer />
          <Panel @defaultSize={{60}}>c</Panel>
        </SplitPanes>
      </template>,
    );
    let inner = document.querySelector<HTMLElement>('[data-test-inner]')!;
    let outer = document.querySelector<HTMLElement>('[data-test-outer]')!;
    await press('ArrowDown', {}, inner);
    assert.strictEqual(position(inner)[0], 75);
    assert.strictEqual(position(outer)[0], 40);
    await press('ArrowRight', {}, outer);
    assert.strictEqual(position(inner)[0], 75);
    assert.strictEqual(position(outer)[0], 45);
  });

  test('a drag moves the divider with the pointer until the release', async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{40}}>a</Panel>
          <Handle />
          <Panel @defaultSize={{60}} @minSize={{20}} @collapsible={{false}}>
            b
          </Panel>
        </SplitPanes>
      </template>,
    );
    await pointer('pointerdown');
    assert.strictEqual(document.activeElement, handles()[0], 'it takes focus');
    await pointer('pointermove', pxFor(10));
    assert.deepEqual(rounded(), [50, 50]);
    assert.dom(HANDLE).hasAttribute('data-dragging', 'true');
    await pointer('pointermove', pxFor(70));
    assert.deepEqual(rounded(), [80, 20], "it stops at the pane's minimum");
    await pointer('pointermove', pxFor(-15));
    assert.deepEqual(rounded(), [25, 75], 'measured from the press');
    await pointer('pointerup', pxFor(-15));
    await pointer('pointermove', pxFor(20));
    assert.deepEqual(rounded(), [25, 75]);
    assert.dom(HANDLE).doesNotHaveAttribute('data-dragging');
  });

  test('a vertical split drags along the block axis, and a right-to-left one follows the screen', async function (assert) {
    await render(
      <template>
        <SplitPanes @orientation='vertical' as |Panel Handle|>
          <Panel @defaultSize={{40}}><p>a</p><p>a</p><p>a</p></Panel>
          <Handle />
          <Panel @defaultSize={{60}}><p>b</p><p>b</p><p>b</p></Panel>
        </SplitPanes>
      </template>,
    );
    await pointer('pointerdown', 0, { vertical: true });
    await pointer('pointermove', pxFor(20, true), { vertical: true });
    assert.deepEqual(rounded(), [60, 40]);

    await render(
      <template>
        <div dir='rtl'>
          <SplitPanes as |Panel Handle|>
            <Panel @defaultSize={{40}}>a</Panel>
            <Handle />
            <Panel @defaultSize={{60}}>b</Panel>
          </SplitPanes>
        </div>
      </template>,
    );
    await pointer('pointerdown');
    await pointer('pointermove', pxFor(20));
    assert.deepEqual(rounded(), [20, 80]);
  });

  test('a press that only wobbles is a click, and a finger may wobble further', async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{40}}>a</Panel>
          <Handle />
          <Panel @defaultSize={{60}}>b</Panel>
        </SplitPanes>
      </template>,
    );
    for (let [pointerType, wobble, drag] of [
      ['mouse', 3, 5],
      ['touch', 9, 11],
    ] as const) {
      let before = sizes();
      await pointer('pointerdown', 0, { pointerType });
      await pointer('pointermove', wobble, { pointerType });
      assert.deepEqual(sizes(), before, `${pointerType} moves ${wobble}px`);
      await pointer('pointermove', drag, { pointerType });
      assert.notDeepEqual(sizes(), before, `${pointerType} moves ${drag}px`);
      await pointer('pointerup', drag, { pointerType });
    }
  });

  test('a pane closed by a drag reopens at the size it had before the drag', async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{40}}>a</Panel>
          <Handle />
          <Panel @defaultSize={{60}}>b</Panel>
        </SplitPanes>
      </template>,
    );
    await press('ArrowRight');
    await pointer('pointerdown');
    await pointer('pointermove', pxFor(-30));
    await pointer('pointermove', pxFor(-60));
    await pointer('pointerup', pxFor(-60));
    assert.deepEqual(rounded(), [0, 100]);

    // Pulled out and back in one drag, it keeps that size.
    await pointer('pointerdown');
    await pointer('pointermove', pxFor(10));
    assert.deepEqual(rounded(), [10, 90]);
    await pointer('pointermove', 0);
    await pointer('pointerup', 0);
    assert.deepEqual(rounded(), [0, 100]);
    await doubleClick(HANDLE);
    assert.deepEqual(rounded(), [45, 55]);
  });

  test('while one divider is dragged, a press on another does nothing', async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{30}}>a</Panel>
          <Handle />
          <Panel @defaultSize={{40}}>b</Panel>
          <Handle />
          <Panel @defaultSize={{30}}>c</Panel>
        </SplitPanes>
      </template>,
    );
    let second = { pointerId: 2, target: handles()[1]! };
    await pointer('pointerdown');
    await pointer('pointermove', pxFor(10));
    await pointer('pointerdown', 0, second);
    await pointer('pointermove', pxFor(10), second);
    assert.deepEqual(rounded(), [40, 30, 30]);
    await pointer('pointerup', pxFor(10));
    await pointer('pointerdown', 0, second);
    await pointer('pointermove', pxFor(10), second);
    assert.deepEqual(rounded(), [40, 40, 20], 'the release frees the other');
  });

  test('one fast move takes a drag as far as the panes allow', async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{35}} @maxSize={{40}}>a</Panel>
          <Handle />
          <Panel @defaultSize={{65}} @minSize={{62}}>b</Panel>
        </SplitPanes>
      </template>,
    );
    await pointer('pointerdown');
    await pointer('pointermove', pxFor(30));
    assert.deepEqual(rounded(), [38, 62]);
    await pointer('pointermove', pxFor(-10));
    assert.deepEqual(rounded(), [25, 75], 'and it still follows the pointer');
    await pointer('pointerup');
  });

  test('a second pointer leaves a drag alone, and a missed release ends it', async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{40}}>a</Panel>
          <Handle />
          <Panel @defaultSize={{60}}>b</Panel>
        </SplitPanes>
      </template>,
    );
    await pointer('pointerdown');
    await pointer('pointerdown', pxFor(30), { pointerId: 2 });
    await pointer('pointermove', pxFor(30), { pointerId: 2 });
    assert.deepEqual(rounded(), [40, 60]);
    await pointer('pointermove', pxFor(10));
    assert.deepEqual(rounded(), [50, 50]);
    await pointer('pointermove', pxFor(20), { buttons: 0 });
    await pointer('pointermove', pxFor(20));
    assert.deepEqual(rounded(), [50, 50]);
  });

  test('a pane added during a drag ends it', async function (assert) {
    class State {
      @tracked showLast = false;
    }
    let state = new State();
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{40}}>a</Panel>
          <Handle />
          <Panel @defaultSize={{40}}>b</Panel>
          {{#if state.showLast}}
            <Handle />
            <Panel @defaultSize={{20}}>c</Panel>
          {{/if}}
        </SplitPanes>
      </template>,
    );
    await pointer('pointerdown');
    await pointer('pointermove', pxFor(10));
    assert.deepEqual(rounded(), [60, 40]);
    state.showLast = true;
    await settled();
    await pointer('pointermove', pxFor(-30));
    await pointer('pointerup', pxFor(-30));
    assert.deepEqual(rounded(), [40, 40, 20]);
  });

  test('a drag whose capture is lost ends, and frees the other dividers', async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{30}}>a</Panel>
          <Handle />
          <Panel @defaultSize={{40}}>b</Panel>
          <Handle />
          <Panel @defaultSize={{30}}>c</Panel>
        </SplitPanes>
      </template>,
    );
    for (let type of ['lostpointercapture', 'pointercancel']) {
      let before = rounded();
      await pointer('pointerdown');
      await pointer('pointermove', pxFor(5));
      await pointer(type, pxFor(5));
      await pointer('pointermove', pxFor(15));
      assert.strictEqual(rounded()[0], before[0]! + 5, `${type} ends it`);
    }
    let second = { pointerId: 2, target: handles()[1]! };
    await pointer('pointerdown', 0, second);
    await pointer('pointermove', pxFor(10), second);
    assert.deepEqual(rounded(), [40, 40, 20]);
  });

  test("rounding never closes a pane that's at its minimum", async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel @defaultSize={{20}} @minSize={{20}}>a</Panel>
          <Handle />
          <Panel>b</Panel>
          <Handle />
          <Panel>c</Panel>
          <Handle />
          <Panel>d</Panel>
        </SplitPanes>
      </template>,
    );
    assert.deepEqual(rounded(), [20, 26.67, 26.67, 26.67]);
  });

  test('rounding never leaves a pane open with no visible size', async function (assert) {
    await render(
      <template>
        <SplitPanes as |Panel Handle|>
          <Panel>a</Panel>
          <Handle />
          <Panel>b</Panel>
          <Handle />
          <Panel>c</Panel>
          <Handle />
          <Panel>d</Panel>
          <Handle />
          <Panel>e</Panel>
          <Handle />
          <Panel>f</Panel>
        </SplitPanes>
      </template>,
    );
    await press('End');
    assert.deepEqual(
      panes().map((pane) => pane.inert),
      [false, true, true, true, true, true],
    );
  });
});
