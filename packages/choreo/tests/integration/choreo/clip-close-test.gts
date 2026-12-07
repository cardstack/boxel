/**
 * ADR 012 §1.7, under `@size='clip'` with no crop layers: a frame that
 * lands smaller closes from its old box rather than standing at its new
 * size from the first frame, and a frame that only changes size still
 * compiles to a cue rather than snapping.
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
  @tracked left = 0;
  @tracked width = 300;
  constructor(owner: unknown, args: { seize: (self: Stage) => void }) {
    super(owner as never, args as never);
    args.seize(this);
  }
  get frameStyle() {
    return `position:absolute;top:0;left:${this.left}px;width:${this.width}px;height:120px`;
  }
  <template>
    <Choreo
      class='clip-stage'
      style='position:relative;width:600px;height:300px'
      as |c|
    >
      <div class='frame' style={{this.frameStyle}}>
        <div
          class='card'
          style='width:100%;height:100%'
          {{motion id='card' role='card'}}
        ></div>
      </div>
      <c.Move @of={{c.moved 'card'}} @size='clip' @duration={{0.4}} />
    </Choreo>
  </template>
}

const cardWidth = () =>
  document.querySelector('.card')!.getBoundingClientRect().width;

module(
  'Integration | choreo | clip without a crop (ADR 012 §1.7)',
  function (hooks) {
    setupRenderingTest(hooks);
    setupFixtureViewport(hooks);
    setupChoreo(hooks);

    test('a frame that lands smaller closes from its old box', async function (assert) {
      await render(<template><Stage @seize={{seize}} /></template>);
      const root = document.querySelector<HTMLElement>('.clip-stage')!;
      const run = await nextRun(root, () => {
        stage!.left = 100;
        stage!.width = 150;
      });
      assert.ok(run, 'the change compiles a run');
      await seekRun(run!, 0.5);
      const mid = cardWidth();
      assert.true(
        mid > 160 && mid < 290,
        `mid-flight the card is between its old and new width (${mid})`,
      );
      await seekRun(run!, 1);
      assert.strictEqual(
        Math.round(cardWidth()),
        150,
        'and lands at the new one',
      );
      run!.play();
      await settled();
      await animationsSettled();
      assert.strictEqual(Math.round(cardWidth()), 150);
    });

    test('a resize with no travel is still a cue: the window opens from the old box', async function (assert) {
      await render(<template><Stage @seize={{seize}} /></template>);
      const root = document.querySelector<HTMLElement>('.clip-stage')!;
      const run = await nextRun(root, () => {
        stage!.width = 450;
      });
      assert.ok(run, 'a pure resize compiles a run');
      assert.ok(
        run!.cues.some(
          (c) => c.sprite.element === document.querySelector('.card'),
        ),
        'with a cue for the frame',
      );
      await seekRun(run!, 0.5);
      const clip = getComputedStyle(document.querySelector('.card')!).clipPath;
      assert.true(
        clip !== 'none' && /inset/.test(clip),
        `the window is part-way open (${clip})`,
      );
      await seekRun(run!, 1);
      run!.play();
      await settled();
      await animationsSettled();
      assert.strictEqual(Math.round(cardWidth()), 450);
    });
  },
);
