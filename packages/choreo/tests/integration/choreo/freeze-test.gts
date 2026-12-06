/**
 * A freezing region (`@freeze`) holds what is inside it for the span of its
 * run: a region nested inside lands its changes at rest, whether they come
 * with the run's own pass or while it flies, and a CSS animation that
 * starts meanwhile waits. Once the run lands, everything is given back and
 * the nested region animates its next change as usual. A card's own motion
 * waits while the stack moves the card.
 */
import { Choreo } from '@cardstack/choreo';
import { setupChoreo } from '@cardstack/choreo/test-support';
import { render, settled } from '@ember/test-helpers';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { setupRenderingTest } from 'ember-qunit';
import { motion } from 'glimmer-motion';
import { module, test } from 'qunit';

import { setupFixtureViewport } from '../../helpers/layout-fixture';

let stage: Stage | undefined;
const seize = (s: Stage) => {
  stage = s;
};

class Stage extends Component<{ Args: { seize: (self: Stage) => void } }> {
  @tracked outer = 0;
  @tracked inner = 0;
  @tracked pulse = false;
  constructor(owner: unknown, args: { seize: (self: Stage) => void }) {
    super(owner as never, args as never);
    args.seize(this);
  }
  get outerStyle() {
    return `height:${this.outer}px`;
  }
  get innerStyle() {
    return `height:${this.inner}px`;
  }
  <template>
    <style>
      @keyframes freeze-test-pulse {
        to {
          opacity: 0.2;
        }
      }
      [data-pulse].on {
        animation: freeze-test-pulse 10s linear;
      }
    </style>
    <Choreo style='position:relative' @freeze={{true}} as |c|>
      <div style={{this.outerStyle}}></div>
      <div
        data-outer
        style='height:40px;background:#0af'
        {{motion id='outer'}}
      ></div>
      <div data-pulse class={{if this.pulse 'on'}}></div>
      <Choreo style='position:relative' as |n|>
        <div style={{this.innerStyle}}></div>
        <div
          data-inner
          style='height:40px;background:#fa0'
          {{motion id='inner'}}
        ></div>
        <n.Move @of={{n.all}} @duration={{0.4}} @ease='linear' />
      </Choreo>
      <c.Move @of={{c.all}} @duration={{0.4}} @ease='linear' />
    </Choreo>
  </template>
}

/** a move FLIPs: the box carries a transform while it travels */
function moving(selector: string): boolean {
  let el = document.querySelector(selector) as HTMLElement;
  let transform = getComputedStyle(el).transform;
  return transform !== 'none' && transform !== '';
}

function pulse(): Animation | undefined {
  return document.querySelector('[data-pulse]')!.getAnimations()[0];
}

const nextFrame = () =>
  new Promise((resolve) => requestAnimationFrame(resolve));

/** the freezing region's run has landed (the pulse would keep a settle waiting) */
async function landed() {
  while (moving('[data-outer]')) {
    await nextFrame();
  }
  await nextFrame();
}

module('Integration | choreo | freeze', function (hooks) {
  setupRenderingTest(hooks);
  setupFixtureViewport(hooks);
  setupChoreo(hooks);

  hooks.afterEach(() => {
    stage = undefined;
  });

  test('a nested region changed with the run lands at rest while the run flies', async function (assert) {
    await render(<template><Stage @seize={{seize}} /></template>);
    stage!.outer = 100;
    stage!.inner = 50;
    await nextFrame();
    assert.true(moving('[data-outer]'), 'the freezing region plays its run');
    assert.false(moving('[data-inner]'), 'the nested region plays nothing');
    await settled();
  });

  test('a nested region changed during the run lands at rest, and animates once it lands', async function (assert) {
    await render(<template><Stage @seize={{seize}} /></template>);
    stage!.outer = 100;
    await nextFrame();
    assert.true(moving('[data-outer]'), 'the run flies');
    stage!.inner = 50;
    await nextFrame();
    assert.false(moving('[data-inner]'), 'held: the nested change lands');
    await landed();
    stage!.inner = 120;
    await nextFrame();
    assert.true(
      moving('[data-inner]'),
      'given back: the nested region animates its next change',
    );
    await settled();
  });

  test('a CSS animation that starts while the run flies waits for it', async function (assert) {
    await render(<template><Stage @seize={{seize}} /></template>);
    stage!.outer = 100;
    await nextFrame();
    stage!.pulse = true;
    await nextFrame();
    await nextFrame();
    assert.strictEqual(pulse()?.playState, 'paused', 'it waits');
    await landed();
    assert.strictEqual(
      pulse()?.playState,
      'running',
      'and plays once the run lands',
    );
    stage!.pulse = false;
    await settled();
  });
});
