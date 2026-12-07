/**
 * A participant declares its state on `data-choreo-state`, and the engine
 * reads the change from the snapshot to the measure: a kept sprite whose
 * state changed carries it (`Sprite.state`), a query selects by it
 * (`state: { from, to }`), and a step so written takes the sprite from
 * the generic crossing beside it (the yield rule) without the role
 * changing per render, which is how a pane's presence layer gets a timing
 * of its own (ADR 012 §1.7).
 */
import { Choreo } from '@cardstack/choreo';
import { nextRun, runOf, setupChoreo } from '@cardstack/choreo/test-support';
import { array, hash } from '@ember/helper';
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

class Stage extends Component<{ Args: { seize: (self: Stage) => void } }> {
  @tracked presence: 'out' | 'placed' = 'out';
  @tracked tick = 0;
  constructor(owner: unknown, args: { seize: (self: Stage) => void }) {
    super(owner as never, args as never);
    args.seize(this);
  }
  get paneStyle() {
    return `position:absolute;top:0;left:${this.presence === 'placed' ? 0 : -200}px;width:200px;height:100px`;
  }
  <template>
    <Choreo
      class='state-stage'
      style='position:relative;width:400px;height:200px'
      as |c|
    >
      <div
        class='pane'
        style={{this.paneStyle}}
        data-choreo-state={{this.presence}}
        {{motion id='pane' role='pane'}}
      ></div>
      <span class='tick'>{{this.tick}}</span>
      <c.Parallel>
        <c.Crossing @movers='moved' @duration={{0.3}} />
        {{! the pane placed: its own, slower timing, and a fade }}
        <c.Tween
          @of={{hash role='pane' type='moved' state=(hash to='placed')}}
          @opacity={{array 0 1}}
          @duration={{0.6}}
        />
      </c.Parallel>
    </Choreo>
  </template>
}

module('Integration | choreo | declared state', function (hooks) {
  setupRenderingTest(hooks);
  setupFixtureViewport(hooks);
  setupChoreo(hooks);

  test('a kept sprite carries its state change, and a query selects by it', async function (assert) {
    await render(<template><Stage @seize={{seize}} /></template>);
    const root = document.querySelector<HTMLElement>('.state-stage')!;
    const run = (await nextRun(root, () => {
      stage!.presence = 'placed';
    }))!;
    const pane = document.querySelector('.pane')!;
    const own = run.cues.filter((c) => c.sprite.element === pane);
    assert.ok(own.length, 'the pane has cues');
    assert.deepEqual(
      own[0]!.sprite.state,
      { from: 'out', to: 'placed' },
      'the sprite carries the change',
    );
    assert.ok(
      own.some((c) => c.target && 'opacity' in c.target),
      'the state step plays its fade',
    );
    assert.strictEqual(
      Math.round(own.reduce((max, c) => Math.max(max, c.duration), 0)),
      600,
      `the pane moves on its own timing, not the crossing's (${own.map((c) => c.duration).join(', ')})`,
    );
    await settled();
    await animationsSettled();
  });

  test('a render that changes a state is not kept as noise', async function (assert) {
    await render(<template><Stage @seize={{seize}} /></template>);
    const root = document.querySelector<HTMLElement>('.state-stage')!;
    const first = (await nextRun(root, () => {
      stage!.presence = 'placed';
    }))!;
    await nextFrame();
    stage!.tick++;
    await rerender();
    assert.strictEqual(
      runOf(root),
      first,
      'a render that changes nothing keeps the run',
    );
    stage!.presence = 'out';
    await rerender();
    assert.notStrictEqual(runOf(root), first, 'a state change replaces it');
    await settled();
    await animationsSettled();
  });
});
