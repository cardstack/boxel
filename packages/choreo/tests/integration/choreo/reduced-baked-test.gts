/**
 * ADR 007 §1.4 under reduced motion: the engine's reduced policy lands
 * positions and plays the fades, and both ride the platform. Reduced
 * motion used to turn baking off, which put every fade back on the value
 * engine, written each frame on the main thread.
 */
import { Choreo } from '@cardstack/choreo';
import { setupChoreo } from '@cardstack/choreo/test-support';
import { array } from '@ember/helper';
import { render, settled } from '@ember/test-helpers';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { setupRenderingTest } from 'ember-qunit';
import { motion, MotionConfig } from 'glimmer-motion';
import { animationsSettled } from 'glimmer-motion/test-support';
import { module, test } from 'qunit';

import { setupFixtureViewport } from '../../helpers/layout-fixture';
import { nextFrame } from '../../helpers/motion';

let stage: Stage | undefined;
const seize = (s: Stage) => {
  stage = s;
};

class Stage extends Component<{ Args: { seize: (self: Stage) => void } }> {
  @tracked shown = false;
  constructor(owner: unknown, args: { seize: (self: Stage) => void }) {
    super(owner as never, args as never);
    args.seize(this);
  }
  <template>
    <MotionConfig @reducedMotion='always'>
      <Choreo
        class='reduced-stage'
        style='position:relative;width:400px;height:200px'
        as |c|
      >
        {{#if this.shown}}
          <div
            class='box'
            style='position:absolute;left:0;top:0;width:100px;height:50px'
            {{motion id='box'}}
          ></div>
        {{/if}}
        <c.Tween
          @of={{c.inserted}}
          @x={{array -80 0}}
          @opacity={{array 0 1}}
          @duration={{0.4}}
        />
      </Choreo>
    </MotionConfig>
  </template>
}

/** the properties each running platform animation on `el` drives, with their first and last keyframe values */
function platformTracks(el: Element): Record<string, [unknown, unknown]> {
  const out: Record<string, [unknown, unknown]> = {};
  for (const a of el.getAnimations()) {
    const frames = (a.effect as KeyframeEffect).getKeyframes();
    for (const key of Object.keys(frames[0] ?? {})) {
      if (['offset', 'computedOffset', 'easing', 'composite'].includes(key)) {
        continue;
      }
      out[key] = [frames[0]![key], frames[frames.length - 1]![key]];
    }
  }
  return out;
}

module(
  'Integration | choreo | reduced motion rides the platform',
  function (hooks) {
    setupRenderingTest(hooks);
    setupFixtureViewport(hooks);
    setupChoreo(hooks);

    test('the fade plays as a platform animation and the position is landed on it', async function (assert) {
      await render(<template><Stage @seize={{seize}} /></template>);
      stage!.shown = true;
      await settled();
      await nextFrame();
      const box = document.querySelector('.box')!;
      const tracks = platformTracks(box);
      assert.deepEqual(
        tracks['opacity'],
        ['0', '1'],
        `the fade is the platform's (${JSON.stringify(tracks)})`,
      );
      assert.ok(tracks['transform'], 'the position rides the same platform');
      assert.strictEqual(
        tracks['transform']![0],
        tracks['transform']![1],
        'landed from the start: it does not travel',
      );
      assert.true(
        Number(getComputedStyle(box).opacity) < 1,
        'and it is fading in',
      );
      await settled();
      await animationsSettled();
      assert.strictEqual(getComputedStyle(box).opacity, '1');
    });
  },
);
