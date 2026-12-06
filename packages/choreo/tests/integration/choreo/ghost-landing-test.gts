/**
 * The ghost's landing as a run (ADR 012 §1.7, ADR 017 §1.2): a dropped
 * card is the card itself flying from where the hand let go, never a
 * second copy. The ghost layer joins the render the drop causes as a
 * leaver with the carried identity; the region that shows the card where
 * it landed receives it, flies it from the ghost's box with the ghost's
 * face as its old skin, and the ghost goes at once. Nothing in the
 * application hides the card or waits for the ghost.
 */
import { Choreo } from '@cardstack/choreo';
import type { Carrying } from '@cardstack/choreo/drag-client';
import type { DragComposition } from '@cardstack/choreo/drag-composition';
import { composeDrag } from '@cardstack/choreo/drag-composition';
import type { Carried, Outcome } from '@cardstack/choreo/drag-protocol';
import { runOf, setupChoreo } from '@cardstack/choreo/test-support';
import { htmlSafe } from '@ember/template';
import { find, render, settled, waitUntil } from '@ember/test-helpers';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { setupRenderingTest } from 'ember-qunit';
import { motion } from 'glimmer-motion';
import { animationsSettled } from 'glimmer-motion/test-support';
import { module, test } from 'qunit';

import { setupFixtureViewport } from '../../helpers/layout-fixture';
import { nextFrame } from '../../helpers/motion';

const COLUMN_A = htmlSafe('position:absolute;top:0;width:200px;height:300px;left:0');
const COLUMN_B = htmlSafe('position:absolute;top:0;width:200px;height:300px;left:400px');
const CARD = htmlSafe('position:absolute;left:20px;top:20px;width:160px;height:80px;background:#3a6');
const CARRIED: Carrying = { effects: ['move'], items: [{ id: 'card-1' }], kind: 'card' };

const pointer = (type: string, x: number, y: number) =>
  window.dispatchEvent(
    new PointerEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y, pointerId: 1 }),
  );
const press = (el: Element, x: number, y: number) =>
  el.dispatchEvent(
    new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: x, clientY: y, pointerId: 1 }),
  );

let board: Board | undefined;
const seize = (b: Board) => {
  board = b;
};

/** two columns in one region; the card is in one or the other */
class Board extends Component<{
  Args: { composedDrag: DragComposition; seize: (self: Board) => void };
}> {
  @tracked column: 'a' | 'b' = 'a';
  lifted = 0;
  constructor(
    owner: unknown,
    args: { composedDrag: DragComposition; seize: (self: Board) => void },
  ) {
    super(owner as never, args as never);
    args.seize(this);
  }
  onLift = () => {
    this.lifted++;
  };
  accepts = (_c: Carried) => 'move' as const;
  get client() {
    return this.args.composedDrag.surface('board');
  }
  <template>
    <Choreo class='ghost-stage' style='position:relative;width:600px;height:300px' as |c|>
      <div id='a' style={{COLUMN_A}} {{this.client.target id='a' accepts=this.accepts}}>
        {{#if (this.in 'a')}}
          <div
            class='card'
            style={{CARD}}
            {{motion id='card-1' role='card'}}
            {{this.client.source carried=CARRIED onLift=this.onLift}}
          >card</div>
        {{/if}}
      </div>
      <div id='b' style={{COLUMN_B}} {{this.client.target id='b' accepts=this.accepts}}>
        {{#if (this.in 'b')}}
          <div
            class='card'
            style={{CARD}}
            {{motion id='card-1' role='card'}}
            {{this.client.source carried=CARRIED onLift=this.onLift}}
          >card</div>
        {{/if}}
      </div>
      <c.Crossing @movers='moved' @duration={{0.4}} @leave={{0.1}} @arrive={{0.1}} />
    </Choreo>
    <div id='ghost' {{@composedDrag.ghost.host}}></div>
  </template>
  in = (column: 'a' | 'b') => this.column === column;
}

module('Integration | choreo | the ghost lands as a run', function (hooks) {
  setupRenderingTest(hooks);
  setupFixtureViewport(hooks);
  setupChoreo(hooks);

  let drag: DragComposition | undefined;
  hooks.afterEach(() => drag?.close());

  test("a dropped card flies from the ghost's box as itself, and the ghost goes at once", async function (assert) {
    const outcomes: Outcome[] = [];
    const composed = composeDrag({
      ghost: { timing: { fade: 0, home: 0, land: 400 } },
      mode: 'direct',
      onOutcome: (o) => {
        outcomes.push(o);
        if (o.kind === 'dropped') {
          board!.column = o.target as 'a' | 'b';
        }
      },
    });
    drag = composed;
    await render(
      <template><Board @composedDrag={{composed}} @seize={{seize}} /></template>,
    );
    const region = find('.ghost-stage')!;
    const cardA = find('#a .card')!;
    press(cardA, 60, 50);
    pointer('pointermove', 80, 60);
    await waitUntil(() => board!.lifted === 1, { timeout: 2000 });
    assert.true(composed.ghost.showing, 'the ghost draws the card in hand');
    pointer('pointermove', 480, 150);
    await waitUntil(() => composed.broker.active?.target === 'b', { timeout: 2000 });
    const ghostBox = find('#ghost [data-ghost]')!.getBoundingClientRect();
    pointer('pointerup', 480, 150);
    await waitUntil(() => outcomes.length === 1, { timeout: 2000 });
    await settled();
    const run = runOf(region as HTMLElement);
    assert.ok(run && !run.isDone(), 'the board plays a run for the drop');
    const cue = run!.cues.find((c) => c.sprite.id === 'card-1' && c.kind === 'move');
    assert.ok(cue, 'the card itself moves');
    assert.strictEqual(cue!.sprite.counterpart?.role, 'ghost', "received from the ghost: the ghost's face is its old skin");
    assert.true(
      Math.abs(cue!.sprite.initial!.page.x - ghostBox.x) < 2 &&
        Math.abs(cue!.sprite.initial!.page.y - ghostBox.y) < 2,
      `from where the hand let go (${cue!.sprite.initial!.page.x.toFixed(0)},${cue!.sprite.initial!.page.y.toFixed(0)} vs the ghost at ${ghostBox.x.toFixed(0)},${ghostBox.y.toFixed(0)})`,
    );
    await nextFrame();
    assert.false(composed.ghost.showing, 'the ghost is gone: it has nothing to land');
    const card = find('#b .card')!;
    assert.notStrictEqual(getComputedStyle(card).visibility, 'hidden', 'and the card is never hidden');
    await settled();
    await animationsSettled();
    assert.ok(find('#b .card'), 'the card stands in its new column');
    assert.false(composed.ghost.showing);
  });
});
