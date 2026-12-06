/**
 * Two things a score says by declaration rather than by workaround:
 *
 * - `c.Claim` takes sprites from the generic steps beside it under the
 *   yield rule and plays nothing for them (a face arriving inside its card
 *   is the card's to bring in; the crossing must not fade it a second
 *   time), where a zero-duration Hold used to stand in for the claim;
 * - `@armed={{false}}` takes a step out of the score for a render, said
 *   where the gesture that disarms it is known (ADR 011 §1.7), where a
 *   template condition around the step used to.
 */
import { Choreo } from '@cardstack/choreo';
import { runOf, setupChoreo } from '@cardstack/choreo/test-support';
import { render, settled } from '@ember/test-helpers';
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

class Stage extends Component<{
  Args: { claim?: boolean; seize: (self: Stage) => void };
}> {
  @tracked open = false;
  constructor(owner: unknown, args: { seize: (self: Stage) => void }) {
    super(owner as never, args as never);
    args.seize(this);
  }
  <template>
    <Choreo
      class='claim-stage'
      style='position:relative;width:400px;height:200px'
      as |c|
    >
      {{#if this.open}}
        <div
          class='card'
          style='position:absolute;left:0;top:0;width:200px;height:100px'
          {{motion id='card' role='card'}}
        >
          <div class='face' {{motion id='face' role='face'}}>face</div>
        </div>
      {{/if}}
      <c.Parallel>
        <c.Crossing @duration={{0.3}} @arrive={{0.3}} @leave={{0.3}} />
        {{#if @claim}}
          <c.Claim @of={{c.inserted 'face'}} />
        {{/if}}
      </c.Parallel>
    </Choreo>
  </template>
}

let mover: Mover | undefined;
const seizeMover = (m: Mover) => {
  mover = m;
};

class Mover extends Component<{ Args: { seize: (self: Mover) => void } }> {
  @tracked left = 0;
  @tracked armed = true;
  constructor(owner: unknown, args: { seize: (self: Mover) => void }) {
    super(owner as never, args as never);
    args.seize(this);
  }
  get style() {
    return `position:absolute;top:0;left:${this.left}px;width:100px;height:50px`;
  }
  <template>
    <Choreo
      class='arm-stage'
      style='position:relative;width:400px;height:100px'
      as |c|
    >
      <div class='box' style={{this.style}} {{motion id='box'}}></div>
      <c.Move @of={{c.moved}} @duration={{0.4}} @armed={{this.armed}} />
    </Choreo>
  </template>
}

const opacityOf = (selector: string) =>
  Number(getComputedStyle(document.querySelector(selector)!).opacity);

module('Integration | choreo | claims and arming', function (hooks) {
  setupRenderingTest(hooks);
  setupFixtureViewport(hooks);
  setupChoreo(hooks);

  test('without a claim, the crossing fades an arriving face inside its arriving card', async function (assert) {
    await render(<template><Stage @seize={{seize}} /></template>);
    stage!.open = true;
    await settled();
    await nextFrame();
    assert.true(opacityOf('.face') < 1, `the face is fading in on its own (${opacityOf('.face')})`);
    await animationsSettled();
  });

  test('c.Claim takes the face from the crossing: it arrives with its card, whole', async function (assert) {
    await render(<template><Stage @seize={{seize}} @claim={{true}} /></template>);
    stage!.open = true;
    await settled();
    await nextFrame();
    assert.true(opacityOf('.card') < 1, `the card fades in (${opacityOf('.card')})`);
    assert.strictEqual(opacityOf('.face'), 1, 'the face does not fade on its own');
    const run = runOf(document.querySelector('.claim-stage')!)!;
    assert.notOk(
      run.cues.some((c) => c.sprite.element === document.querySelector('.face')),
      'and the claim compiled to no cue of its own',
    );
    await animationsSettled();
  });

  test('a disarmed step is out of the score; armed again, it plays', async function (assert) {
    await render(<template><Mover @seize={{seizeMover}} /></template>);
    const root = document.querySelector<HTMLElement>('.arm-stage')!;
    mover!.armed = false;
    await settled();
    mover!.left = 200;
    await settled();
    await nextFrame();
    const box = document.querySelector<HTMLElement>('.box')!;
    assert.strictEqual(
      box.getBoundingClientRect().x - root.getBoundingClientRect().x,
      200,
      'disarmed: layout places the box, nothing flies',
    );
    assert.notOk(runOf(root)?.cues.length, 'no cue was compiled');
    mover!.armed = true;
    await settled();
    mover!.left = 0;
    await settled();
    // a platform animation paints its start on its first frame
    await nextFrame();
    await nextFrame();
    const x = box.getBoundingClientRect().x - root.getBoundingClientRect().x;
    assert.true(x > 0 && x < 200, `armed: the box flies (${x})`);
    await animationsSettled();
  });
});
