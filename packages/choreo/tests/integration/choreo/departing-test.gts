/**
 * A leaver with nowhere to go back into (`c.departing`) leaves by its own
 * score: it drops and fades. Its fade must paint on every frame of the
 * leave, and a render landing meanwhile must not stand it back up, or the
 * leaver holds fully opaque and blinks out when it is dropped.
 */
import { Choreo } from '@cardstack/choreo';
import { nextRun, runOf, setupChoreo } from '@cardstack/choreo/test-support';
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

interface Args {
  /** the card arrives by its own fade first, as a card restored on screen does */
  arrive?: boolean;
  seize: (self: Stage) => void;
}

class Stage extends Component<{ Args: Args }> {
  @tracked shown = this.args.arrive ? false : true;
  @tracked loaded = false;
  constructor(owner: unknown, args: Args) {
    super(owner as never, args as never);
    args.seize(this);
  }
  <template>
    <Choreo
      class='leave-stage'
      style='position:relative;width:400px;height:300px'
      as |c|
    >
      <div
        class='under'
        style={{if this.shown 'left:0px' 'left:120px'}}
        {{motion id='under' role='under'}}
      >
        {{#if this.loaded}}
          <div class='more' {{motion id='more' role='more'}}></div>
        {{/if}}
      </div>
      {{#if this.shown}}
        <div class='leaver' {{motion id='leaver' role='card'}}></div>
      {{/if}}
      <c.Tween
        @of={{c.departing 'card'}}
        @y={{array 0 18}}
        @opacity={{0}}
        @duration={{0.6}}
        @ease='linear'
      />
      {{! the card under steps forward as the leaver goes, as a stack's does }}
      <c.Move @of={{c.moved 'under'}} @duration={{0.6}} @ease='linear' />
      <c.Tween
        @of={{c.arriving 'card'}}
        @opacity={{array 0 1}}
        @duration={{0.2}}
      />
      <c.Tween
        @of={{c.inserted 'more'}}
        @opacity={{array 0 1}}
        @duration={{0.2}}
      />
    </Choreo>
    <style>
      .leave-stage .leaver,
      .leave-stage .under {
        position: absolute;
        top: 0;
        left: 0;
        width: 200px;
        height: 120px;
      }
      .leave-stage .more {
        height: 20px;
      }
    </style>
  </template>
}

const leaverOpacity = () => {
  const el = document.querySelector<HTMLElement>('.leaver');
  return el ? Number(getComputedStyle(el).opacity) : undefined;
};

module('Integration | choreo | departing', function (hooks) {
  setupRenderingTest(hooks);
  setupFixtureViewport(hooks);
  setupChoreo(hooks);

  test('a leaver with nowhere to go fades as it drops', async function (assert) {
    await render(<template><Stage @seize={{seize}} /></template>);
    const root = document.querySelector('.leave-stage')!;
    const run = await nextRun(root, () => {
      stage!.shown = false;
    });
    assert.ok(run, 'the leave plays');
    for (let i = 0; i < 18; i++) {
      await nextFrame();
    }
    const mid = leaverOpacity();
    assert.true(
      mid !== undefined && mid < 0.9 && mid > 0,
      `mid-leave it is part way faded (${mid})`,
    );
    await settled();
    await animationsSettled();
  });

  test('a leaver that arrived by its own fade fades out again, from where it stands', async function (assert) {
    await render(
      <template><Stage @seize={{seize}} @arrive={{true}} /></template>,
    );
    const root = document.querySelector('.leave-stage')!;
    await nextRun(root, () => {
      stage!.shown = true;
    });
    await settled();
    await animationsSettled();
    assert.strictEqual(leaverOpacity(), 1, 'it arrived');
    await nextRun(root, () => {
      stage!.shown = false;
    });
    await nextFrame();
    await nextFrame();
    const first = leaverOpacity();
    assert.true(
      first !== undefined && first > 0.8,
      `as the leave begins it is still seen (${first})`,
    );
    for (let i = 0; i < 16; i++) {
      await nextFrame();
    }
    const mid = leaverOpacity();
    assert.true(
      mid !== undefined && mid < 0.9 && mid > 0,
      `mid-leave it is part way faded (${mid})`,
    );
    await settled();
    await animationsSettled();
  });

  test('a render landing before the leave paints a frame does not land its fade at once', async function (assert) {
    await render(<template><Stage @seize={{seize}} /></template>);
    const root = document.querySelector('.leave-stage')!;
    await nextRun(root, () => {
      stage!.shown = false;
    });
    // content arriving inside the card under, which is flying too, straight
    // after the run starts and before it has painted a frame: the run is
    // kept, and the fade must go on from where it stood, not land at once
    const started = runOf(root as HTMLElement);
    stage!.loaded = true;
    await rerender();
    assert.strictEqual(runOf(root as HTMLElement), started, 'the run is kept');
    await nextFrame();
    await nextFrame();
    const early = leaverOpacity();
    assert.true(
      early !== undefined && early > 0.15,
      `two frames on it is still seen (${early})`,
    );
    for (let i = 0; i < 6; i++) {
      await nextFrame();
    }
    const later = leaverOpacity();
    assert.true(
      later !== undefined && later < early!,
      `and it goes on fading (${later})`,
    );
    await settled();
    await animationsSettled();
  });

  test('a render landing mid-leave does not stand the leaver back up', async function (assert) {
    await render(<template><Stage @seize={{seize}} /></template>);
    const root = document.querySelector('.leave-stage')!;
    const run = await nextRun(root, () => {
      stage!.shown = false;
    });
    for (let i = 0; i < 12; i++) {
      await nextFrame();
    }
    const before = leaverOpacity()!;
    let released = 0;
    const release = run!.releaseForMeasure.bind(run!);
    run!.releaseForMeasure = () => {
      released++;
      release();
    };
    stage!.loaded = true;
    await rerender();
    const after = leaverOpacity();
    assert.true(
      runOf(root as HTMLElement) !== run || released === 0,
      'a kept run was never put at rest',
    );
    assert.true(
      after !== undefined && after < 0.99,
      `straight after the pass the leaver is still faded (${after}, was ${before})`,
    );
    for (let i = 0; i < 6; i++) {
      await nextFrame();
    }
    const later = leaverOpacity();
    assert.true(
      later !== undefined && later < before,
      `and it goes on fading (${later}, was ${before})`,
    );
    await settled();
    await animationsSettled();
  });
});
