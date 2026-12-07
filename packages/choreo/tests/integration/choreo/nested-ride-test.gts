/**
 * ADR 018 §1.4: a participant inside another that moves in the same pass
 * rides it. Checked by seeking the run (ADR 015): a card moving across its
 * region carries its face, and the face has no move of its own, mid-flight
 * or after a render replays the pass.
 */
import { Choreo } from '@cardstack/choreo';
import {
  nextRun,
  runOf,
  seekRun,
  setupChoreo,
} from '@cardstack/choreo/test-support';
import { array } from '@ember/helper';
import { render, rerender, settled } from '@ember/test-helpers';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { setupRenderingTest } from 'ember-qunit';
import { motion } from 'glimmer-motion';
import { animationsSettled } from 'glimmer-motion/test-support';
import { module, test } from 'qunit';

import { setupFixtureViewport } from '../../helpers/layout-fixture';
import { nextFrame } from '../../helpers/motion';

let stage: Stage | undefined;
const seize = (s: Stage) => {
  stage = s;
};

const SLOW = { damping: 26, stiffness: 60 };

class Stage extends Component<{
  Args: { seize: (self: Stage) => void; spring?: typeof SLOW };
}> {
  @tracked left = 0;
  @tracked loaded = false;
  @tracked tick = 0;
  constructor(owner: unknown, args: { seize: (self: Stage) => void }) {
    super(owner as never, args as never);
    args.seize(this);
  }
  get cardStyle() {
    return `position:absolute;top:0;left:${this.left}px;width:200px;height:120px`;
  }
  <template>
    <Choreo
      class='stage'
      style='position:relative;width:600px;height:300px'
      as |c|
    >
      <div
        class='card'
        style={{this.cardStyle}}
        {{motion id='card' role='card'}}
      >
        <div
          class='face'
          data-tick={{this.tick}}
          {{motion id='face' role='face'}}
        >face</div>
        {{#if this.loaded}}
          <div class='content' {{motion id='content' role='content'}}></div>
        {{/if}}
      </div>
      {{#if @spring}}
        <c.Move @of={{c.moved}} @spring={{@spring}} />
      {{else}}
        <c.Move @of={{c.moved}} @duration={{0.4}} @ease='linear' />
      {{/if}}
    </Choreo>
    <style>
      .stage .face {
        margin-top: 24px;
        height: 60px;
      }
    </style>
  </template>
}

const at = (selector: string) =>
  document.querySelector(selector)!.getBoundingClientRect();
const offset = () => ({
  x: at('.face').x - at('.card').x,
  y: at('.face').y - at('.card').y,
});

module('Integration | choreo | nested ride (ADR 018 §1.4)', function (hooks) {
  setupRenderingTest(hooks);
  setupFixtureViewport(hooks);
  setupChoreo(hooks);

  test('§1.4: a face inside a moving card rides it, with no move of its own', async function (assert) {
    await render(<template><Stage @seize={{seize}} /></template>);
    const rest = offset();
    const root = document.querySelector('.stage')!;
    const run = await nextRun(root, () => {
      stage!.left = 300;
    });
    assert.ok(run, 'the card moves');
    await seekRun(run!, 0.5);
    assert.true(
      at('.card').x > 0 && at('.card').x < 300 + root.getBoundingClientRect().x,
      'the card is mid-flight',
    );
    assert.deepEqual(
      offset(),
      rest,
      'the face stands where it does in the card',
    );
    assert.strictEqual(
      getComputedStyle(document.querySelector('.face')!).transform,
      'none',
      'the face has no move of its own',
    );
    run!.play();
    await settled();
    await animationsSettled();
    assert.deepEqual(offset(), rest, 'and it lands there');
  });

  test('§1.4: a render that replays the pass mid-flight gives the face no move', async function (assert) {
    await render(<template><Stage @seize={{seize}} /></template>);
    const rest = offset();
    const root = document.querySelector('.stage')!;
    const run = await nextRun(root, () => {
      stage!.left = 300;
    });
    await seekRun(run!, 0.4);
    stage!.tick++;
    await settled();
    const replayed = runOf(root as HTMLElement) ?? run!;
    await seekRun(replayed, 0.6);
    assert.deepEqual(
      offset(),
      rest,
      'the face still stands where it does in the card',
    );
    replayed.play();
    await settled();
    await animationsSettled();
    assert.deepEqual(offset(), rest, 'and it lands there');
    assert.strictEqual(
      getComputedStyle(document.querySelector('.face')!).transform,
      'none',
    );
  });

  test('a render the run is kept through paints the flight, never the rest pose', async function (assert) {
    // a spring, so the card is moved by motion values, which a pass's
    // measurement would jump to rest
    await render(
      <template><Stage @seize={{seize}} @spring={{SLOW}} /></template>,
    );
    const root = document.querySelector('.stage')!;
    const run = await nextRun(root, () => {
      stage!.left = 300;
    });
    for (let i = 0; i < 6; i++) {
      await nextFrame();
    }
    const before = at('.card').x - root.getBoundingClientRect().x;
    assert.true(before > 0 && before < 300, `mid-flight (${before})`);
    // content arriving inside the flying card keeps the run (ADR 018
    // §1.4), and keeping it is invisible: the run's world is never put at
    // rest to measure, so there is no rest pose for any frame to paint,
    // and nothing to stand back up. Were it released, the DOM as the keep
    // leaves it is what the frame paints, whenever in the frame the pass
    // falls
    let released = 0;
    const release = run!.releaseForMeasure.bind(run!);
    run!.releaseForMeasure = () => {
      released++;
      release();
    };
    stage!.loaded = true;
    await rerender();
    assert.strictEqual(runOf(root as HTMLElement), run, 'the run is kept');
    assert.strictEqual(released, 0, 'without ever being put at rest');
    const after = at('.card').x - root.getBoundingClientRect().x;
    assert.true(
      after >= before && after < 299,
      `straight after the keep the card stands in flight, not at its landing (${after}, was ${before})`,
    );
    await settled();
    await animationsSettled();
  });

  test('§1.4: an ancestor the score only fades carries nothing: what is in it keeps its own flight', async function (assert) {
    await render(<template><Pane @seize={{seizePane}} /></template>);
    const root = document.querySelector('.pane-stage')!;
    const run = await nextRun(root, () => {
      pane!.open = true;
    });
    assert.ok(run, 'the pane opens');
    await seekRun(run!, 0.5);
    const frame = document
      .querySelector('.pane-frame')!
      .getBoundingClientRect();
    const rest = document
      .querySelector('.pane-presence')!
      .getBoundingClientRect();
    assert.true(
      frame.x < rest.x - 10,
      `the frame is still on its way in from the left edge (${Math.round(frame.x - rest.x)})`,
    );
    run!.play();
    await settled();
    await animationsSettled();
    assert.strictEqual(
      getComputedStyle(document.querySelector('.pane-frame')!).transform,
      'none',
      'and it lands',
    );
  });
});

let pane: Pane | undefined;
const seizePane = (s: Pane) => {
  pane = s;
};

/** a pane's presence layer, which changes box as it opens and only fades, holding the frame that flies in */
class Pane extends Component<{ Args: { seize: (self: Pane) => void } }> {
  @tracked open = false;
  constructor(owner: unknown, args: { seize: (self: Pane) => void }) {
    super(owner as never, args as never);
    args.seize(this);
  }
  get presenceStyle() {
    return this.open
      ? 'position:absolute;left:200px;top:0;width:200px;height:200px'
      : 'position:absolute;left:0;top:0;width:100px;height:200px';
  }
  <template>
    <Choreo
      class='pane-stage'
      style='position:relative;width:600px;height:300px'
      as |c|
    >
      <div
        class='pane-presence'
        style={{this.presenceStyle}}
        {{motion id='presence' role='presence'}}
      >
        <div class='pane-frame' {{motion id='frame' role='frame'}}>frame</div>
      </div>
      <c.Tween
        @of={{c.kept 'presence'}}
        @opacity={{array 0.5 1}}
        @duration={{0.4}}
      />
      <c.Move @of={{c.moved 'frame'}} @duration={{0.4}} @ease='linear' />
    </Choreo>
    <style>
      .pane-stage .pane-frame {
        position: absolute;
        inset: 0;
      }
    </style>
  </template>
}
