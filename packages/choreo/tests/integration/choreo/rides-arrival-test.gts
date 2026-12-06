/**
 * ADR 018 §1.4, the far match's side: a participant inside an arrival that
 * is itself paired across regions (a card flying from one region into
 * another) is not paired on its own with its namesake in the region left.
 * It arrives with the card, as one unit; a flight of its own would start
 * from wherever the old region stood, inside a card already flying.
 */
import { Choreo } from '@cardstack/choreo';
import { nextRun, seekRun, setupChoreo } from '@cardstack/choreo/test-support';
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

class Stage extends Component<{ Args: { seize: (self: Stage) => void } }> {
  @tracked inLeft = true;
  constructor(owner: unknown, args: { seize: (self: Stage) => void }) {
    super(owner as never, args as never);
    args.seize(this);
  }
  <template>
    <div style='display:flex;gap:100px'>
      <Choreo
        class='left'
        style='position:relative;width:300px;height:300px'
        as |c|
      >
        {{#if this.inLeft}}
          <div class='card' {{motion id='card' role='card'}}>
            <div class='face' {{motion id='face' role='face'}}>face</div>
          </div>
        {{/if}}
        <c.Move @of={{c.moved}} @duration={{0.4}} @ease='linear' />
      </Choreo>
      <Choreo
        class='right'
        style='position:relative;width:300px;height:300px'
        as |c|
      >
        {{#unless this.inLeft}}
          <div class='card' {{motion id='card' role='card'}}>
            <div class='face' {{motion id='face' role='face'}}>face</div>
          </div>
        {{/unless}}
        <c.Move @of={{c.moved}} @duration={{0.4}} @ease='linear' />
      </Choreo>
    </div>
    <style>
      .card {
        position: absolute;
        top: 20px;
        left: 20px;
        width: 200px;
        height: 120px;
      }
      .card .face {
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

module(
  'Integration | choreo | rides arrival (ADR 018 §1.4, far match)',
  function (hooks) {
    setupRenderingTest(hooks);
    setupFixtureViewport(hooks);
    setupChoreo(hooks);

    test('a face inside a card flying from one region into another rides the card', async function (assert) {
      await render(<template><Stage @seize={{seize}} /></template>);
      const rest = offset();
      const leftX = at('.card').x;
      const right = document.querySelector('.right')!;
      const run = await nextRun(right, () => {
        stage!.inLeft = false;
      });
      assert.ok(run, 'the card flies into the right region');
      await seekRun(run!, 0.5);
      const x = at('.card').x;
      assert.true(
        x > leftX + 10 && x < right.getBoundingClientRect().x + 20 - 10,
        `the card is mid-flight (${x})`,
      );
      assert.deepEqual(
        offset(),
        rest,
        'the face stands where it does in the card',
      );
      assert.strictEqual(
        getComputedStyle(document.querySelector('.face')!).transform,
        'none',
        'the face has no flight of its own',
      );
      run!.play();
      await settled();
      await animationsSettled();
      assert.deepEqual(offset(), rest, 'and it lands there');
      assert.strictEqual(
        document.querySelectorAll('.face').length,
        1,
        'one face, the arrival; the old one is let go',
      );
    });
  },
);
