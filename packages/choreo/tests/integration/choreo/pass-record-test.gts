/**
 * ADR 015 §1.1: the engine lets a test or a person reach what a region's
 * pass did without the application exposing it. The devtools report each
 * render pass with the path it took (ADR 019 §1.4) and what it cost, so a
 * harness can hold a region to never disturbing a run and to a pass budget.
 */
import { Choreo } from '@cardstack/choreo';
import {
  nextRun,
  observePasses,
  type PassRecord,
  setupChoreo,
} from '@cardstack/choreo/test-support';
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

class Stage extends Component<{ Args: { seize: (self: Stage) => void } }> {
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
      class='pass-stage'
      style='position:relative;width:600px;height:300px'
      as |c|
    >
      <div
        class='card'
        style={{this.cardStyle}}
        {{motion id='card' role='card'}}
      >
        {{#if this.loaded}}
          <div class='content' {{motion id='content' role='content'}}></div>
        {{/if}}
      </div>
      <span class='tick'>{{this.tick}}</span>
      <c.Move @of={{c.moved}} @spring={{SLOW}} />
    </Choreo>
  </template>
}

module('Integration | choreo | pass record (ADR 015 §1.1)', function (hooks) {
  setupRenderingTest(hooks);
  setupFixtureViewport(hooks);
  setupChoreo(hooks);

  test('every pass reports its path and its cost', async function (assert) {
    const passes: PassRecord[] = [];
    const stop = observePasses((p) => passes.push(p));
    try {
      await render(<template><Stage @seize={{seize}} /></template>);
      const root = document.querySelector<HTMLElement>('.pass-stage')!;
      await settled();
      const first = passes.at(-1);
      assert.ok(first, 'the first render is a pass');
      assert.strictEqual(first!.path, 'none', 'with nothing to play');
      assert.strictEqual(first!.region, root, 'reported for its region');

      passes.length = 0;
      await nextRun(root, () => {
        stage!.left = 300;
      });
      assert.deepEqual(
        passes.map((p) => p.path),
        ['played'],
        'a reflow plays a run',
      );
      assert.false(passes[0]!.replaced, 'the first run replaces nothing');
      assert.true(
        passes[0]!.ms >= 0,
        `and costs something (${passes[0]!.ms} ms)`,
      );
      assert.true(passes[0]!.snapshotMs >= 0, 'snapshotted first');
      assert.true(passes[0]!.inFlight === false, 'no run was in flight');
      assert.true(passes[0]!.barrier > 0, 'in a barrier');
      for (let i = 0; i < 4; i++) {
        await nextFrame();
      }

      passes.length = 0;
      stage!.tick++;
      await rerender();
      assert.deepEqual(
        passes.map((p) => p.path),
        ['fast-keep'],
        'a render that changes no participant is declined before measuring',
      );

      passes.length = 0;
      stage!.loaded = true;
      await rerender();
      assert.deepEqual(
        passes.map((p) => p.path),
        ['ride-keep'],
        'content arriving inside the flyer rides it',
      );

      passes.length = 0;
      stage!.left = 100;
      await rerender();
      assert.deepEqual(
        passes.map((p) => p.path),
        ['played'],
        'a new destination replaces the run',
      );
      assert.true(passes[0]!.replaced, 'and says so');
      assert.true(passes[0]!.inFlight, 'the replaced run was in flight');
      await settled();
      await animationsSettled();
    } finally {
      stop();
    }
  });
});
