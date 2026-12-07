/**
 * A receiver's fade lands when its run is replaced: an element that took
 * its identity from one that left (a card arriving from another screenset,
 * crossfading in over the face it replaced) is a kept sprite to the run
 * that replaces this one, with no fade of its own to finish, so the
 * cancelled run lands it, as it does an inserted arrival's.
 */
import { Choreo } from '@cardstack/choreo';
import { nextRun, setupChoreo } from '@cardstack/choreo/test-support';
import { array } from '@ember/helper';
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

class Stage extends Component<{ Args: { seize: (self: Stage) => void } }> {
  @tracked swapped = false;
  @tracked nudge = 0;
  constructor(owner: unknown, args: { seize: (self: Stage) => void }) {
    super(owner as never, args as never);
    args.seize(this);
  }
  get otherStyle() {
    return `position:absolute;top:200px;left:${this.nudge}px;width:40px;height:40px`;
  }
  <template>
    <Choreo
      class='received-stage'
      style='position:relative;width:600px;height:300px'
      as |c|
    >
      {{#if this.swapped}}
        <div
          class='face new'
          style='position:absolute;top:0;left:200px;width:200px;height:120px'
          {{motion id='card' role='card'}}
        ></div>
      {{else}}
        <div
          class='face old'
          style='position:absolute;top:0;left:0;width:100px;height:60px'
          {{motion id='card' role='card'}}
        ></div>
      {{/if}}
      <div class='other' style={{this.otherStyle}} {{motion id='other'}}></div>
      <c.Parallel>
        <c.Move @of={{c.moved 'card'}} @duration={{0.6}} @ease='linear' />
        <c.Tween
          @of={{c.received 'card'}}
          @opacity={{array 0 1}}
          @duration={{0.6}}
          @ease='linear'
        />
        <c.Move @of={{c.moved 'other'}} @duration={{0.2}} @ease='linear' />
      </c.Parallel>
    </Choreo>
  </template>
}

module('Integration | choreo | a received fade lands', function (hooks) {
  setupRenderingTest(hooks);
  setupFixtureViewport(hooks);
  setupChoreo(hooks);

  test('a run replaced mid-fade leaves its receiver seen', async function (assert) {
    await render(<template><Stage @seize={{seize}} /></template>);
    const root = document.querySelector<HTMLElement>('.received-stage')!;
    await nextRun(root, () => {
      stage!.swapped = true;
    });
    await nextFrame();
    await nextFrame();
    const face = document.querySelector<HTMLElement>('.face.new')!;
    const mid = Number(getComputedStyle(face).opacity);
    assert.true(mid < 1, `fading in (${mid})`);
    // another participant moves: a pass that replaces the run, and reads
    // the receiver as kept
    await nextRun(root, () => {
      stage!.nudge = 120;
    });
    await settled();
    await animationsSettled();
    assert.strictEqual(
      getComputedStyle(face).opacity,
      '1',
      'the receiver stands seen once everything has landed',
    );
  });
});
