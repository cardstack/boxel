/**
 * No value a fade or a spring wrote outlives what it was for (ADR 007
 * §1.4). A run's end values stand as the author's end state while the
 * element declares the state they were written for; once its declared
 * state (`data-choreo-state`) changes and no score sets them again, the
 * stylesheet speaks for it. And a fade cut off by a run that does not carry
 * it on lands, rather than stopping half way. Left behind, either is a
 * value no run owns: a pane faded out and shown again by a render that
 * selected no fade stayed invisible (environment 5's file tree, missing
 * after a screenset switch).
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
  /** the pane's presence, which the stylesheet shows or hides */
  @tracked out = false;
  /** whether this render's score fades the pane */
  @tracked fade = true;
  @tracked nudge = 0;
  /** an arrival: a new participant, so a new score and a new run */
  @tracked extra = false;
  constructor(owner: unknown, args: { seize: (self: Stage) => void }) {
    super(owner as never, args as never);
    args.seize(this);
  }
  get otherStyle() {
    return `position:absolute;top:200px;left:${this.nudge}px;width:40px;height:40px`;
  }
  <template>
    <Choreo
      class='owns-stage'
      style='position:relative;width:600px;height:300px'
      as |c|
    >
      <div
        class='pane {{if this.out "is-out"}}'
        data-choreo-state={{if this.out 'out' 'placed'}}
        style='position:absolute;top:0;left:0;width:200px;height:120px'
        {{motion id='pane' role='pane'}}
      ></div>
      <div class='other' style={{this.otherStyle}} {{motion id='other'}}></div>
      {{#if this.extra}}
        <div
          class='extra'
          style='position:absolute;top:200px;left:300px;width:40px;height:40px'
          {{motion id='extra' role='extra'}}
        ></div>
      {{/if}}
      <c.Parallel>
        {{#if this.fade}}
          <c.Tween
            @of={{c.kept 'pane'}}
            @opacity={{if this.out (array 1 0) (array 0 1)}}
            @duration={{0.6}}
            @ease='linear'
          />
        {{/if}}
        <c.Move @of={{c.moved 'other'}} @duration={{0.2}} @ease='linear' />
        <c.Tween
          @of={{c.inserted 'extra'}}
          @opacity={{array 0 1}}
          @duration={{0.2}}
          @ease='linear'
        />
      </c.Parallel>
    </Choreo>
    <style>
      .owns-stage .pane {
        background: #333;
      }
      .owns-stage .pane.is-out {
        opacity: 0;
      }
    </style>
  </template>
}

const pane = () => document.querySelector<HTMLElement>('.owns-stage .pane')!;
const opacity = () => Number(getComputedStyle(pane()).opacity);

module(
  'Integration | choreo | no faded value outlives what it was for',
  function (hooks) {
    setupRenderingTest(hooks);
    setupFixtureViewport(hooks);
    setupChoreo(hooks);

    async function landed() {
      await settled();
      await animationsSettled();
    }

    test('a faded value goes once the state it was for does, with no fade to set it', async function (assert) {
      await render(<template><Stage @seize={{seize}} /></template>);
      const root = document.querySelector<HTMLElement>('.owns-stage')!;
      await nextRun(root, () => {
        stage!.out = true;
      });
      await landed();
      assert.strictEqual(opacity(), 0, 'faded out');

      // shown again by a render whose score fades nothing
      stage!.fade = false;
      stage!.out = false;
      await landed();
      assert.strictEqual(pane().style.opacity, '', 'no inline opacity is left');
      assert.strictEqual(opacity(), 1, 'the stylesheet shows it again');
    });

    test('a fade cut off by a run that does not drive it is carried on to its end', async function (assert) {
      await render(<template><Stage @seize={{seize}} /></template>);
      const root = document.querySelector<HTMLElement>('.owns-stage')!;
      await nextRun(root, () => {
        stage!.out = true;
      });
      await nextFrame();
      await nextFrame();
      const mid = opacity();
      assert.true(mid > 0 && mid < 1, `fading out (${mid})`);

      // a pass that replaces the run and selects no fade for the pane
      const replacement = await nextRun(root, () => {
        stage!.fade = false;
        stage!.extra = true;
      });
      assert.ok(replacement, 'the pass replaced the run');
      await nextFrame();
      // carried on from where it is painted (a carried-on fade), never sent
      // back toward where it started
      const after = opacity();
      assert.true(
        after <= mid,
        `the cut fade goes on toward its end (${after})`,
      );
      await landed();
      assert.strictEqual(opacity(), 0, 'the fade landed: the pane is out');
    });

    test('a fade cut off by a run that turns it back ends where that run does', async function (assert) {
      await render(<template><Stage @seize={{seize}} /></template>);
      const root = document.querySelector<HTMLElement>('.owns-stage')!;
      await nextRun(root, () => {
        stage!.out = true;
      });
      await nextFrame();
      await nextFrame();

      // the state turns back while the fade is under way, and the new run
      // fades the pane in
      await nextRun(root, () => {
        stage!.out = false;
      });
      await landed();
      assert.strictEqual(opacity(), 1, 'the pane is shown');
    });
  },
);
