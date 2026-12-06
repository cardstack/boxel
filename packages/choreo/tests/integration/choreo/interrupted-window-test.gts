/**
 * A frame widening by `size: 'surface'` opens a window over itself (a
 * clip that starts at its old width): however its run is interrupted, by
 * a render that replays the pass or by another change that replaces the
 * run, the frame ends unclipped (ADR 007).
 */
import { Choreo } from '@cardstack/choreo';
import { setupChoreo } from '@cardstack/choreo/test-support';
import { render, settled } from '@ember/test-helpers';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { setupRenderingTest } from 'ember-qunit';
import { motion } from 'glimmer-motion';
import { animationsSettled } from 'glimmer-motion/test-support';
import { module, test } from 'qunit';

import { setupFixtureViewport } from '../../helpers/layout-fixture';

let stage: Stage | undefined;
const seize = (s: Stage) => {
  stage = s;
};

const SLOW = { damping: 30, stiffness: 40, type: 'spring' } as const;

class Stage extends Component<{ Args: { seize: (self: Stage) => void } }> {
  @tracked width = 200;
  @tracked tick = 0;
  @tracked notes: string[] = [];
  constructor(owner: unknown, args: { seize: (self: Stage) => void }) {
    super(owner as never, args as never);
    args.seize(this);
  }
  get frameStyle() {
    return `position:absolute;left:0;top:0;height:100px;width:${this.width}px`;
  }
  <template>
    <Choreo
      class='stage'
      style='position:relative;width:600px;height:300px'
      as |c|
    >
      <div
        class='frame'
        style={{this.frameStyle}}
        data-tick={{this.tick}}
        {{motion id='frame' role='frame'}}
      >
        <div class='surface' data-choreo-surface></div>
        frame
      </div>
      {{#each this.notes key='@identity' as |n|}}
        <span class='note' {{motion id=n role='note'}}>{{n}}</span>
      {{/each}}
      <c.Move @of={{c.moved 'frame'}} @size='surface' @spring={{SLOW}} />
    </Choreo>
    <style>
      .stage .note {
        position: absolute;
        top: 200px;
      }
    </style>
  </template>
}

const clipOf = () =>
  getComputedStyle(document.querySelector('.frame')!).clipPath;

module('Integration | choreo | interrupted window', function (hooks) {
  setupRenderingTest(hooks);
  setupFixtureViewport(hooks);
  setupChoreo(hooks);

  test('a render mid-flight leaves the widened frame unclipped', async function (assert) {
    await render(<template><Stage @seize={{seize}} /></template>);
    stage!.width = 400;
    await new Promise((r) => setTimeout(r, 60));
    assert.notStrictEqual(clipOf(), 'none', 'the window is opening');
    stage!.tick++;
    await settled();
    await animationsSettled();
    assert.strictEqual(clipOf(), 'none', 'the frame ends unclipped');
  });

  test('another change mid-flight leaves the widened frame unclipped', async function (assert) {
    await render(<template><Stage @seize={{seize}} /></template>);
    stage!.width = 400;
    await new Promise((r) => setTimeout(r, 60));
    stage!.notes = ['a'];
    await settled();
    await animationsSettled();
    assert.strictEqual(clipOf(), 'none', 'the frame ends unclipped');
  });

  test('a second widening mid-flight leaves the frame unclipped', async function (assert) {
    await render(<template><Stage @seize={{seize}} /></template>);
    stage!.width = 300;
    await new Promise((r) => setTimeout(r, 60));
    stage!.width = 500;
    await settled();
    await animationsSettled();
    assert.strictEqual(clipOf(), 'none', 'the frame ends unclipped');
  });
});
