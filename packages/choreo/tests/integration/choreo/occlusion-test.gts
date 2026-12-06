/**
 * Occlusion (ADR 020 §1.2): an opaque surface that covers the stage takes
 * what it covers out of rendering, kept as it is, and gives it back the
 * moment it stops covering. The laws: it occludes only once it stands opaque
 * over the whole stage with the stack at rest; it covers the planes below
 * its own and what comes before it on its own plane, never what comes after;
 * and what it covers is unreachable meanwhile, and as it was afterwards.
 */
import { PlaneStack } from '@cardstack/choreo';
import { setupChoreo } from '@cardstack/choreo/test-support';
import { find, render } from '@ember/test-helpers';
import { setupRenderingTest } from 'ember-qunit';
import { module, test } from 'qunit';

import { setupFixtureViewport } from '../../helpers/layout-fixture';
import { nextFrame } from '../../helpers/motion';

type Plane = 'ground' | 'chrome' | 'carry';
const PLANES: Plane[] = ['ground', 'chrome', 'carry'];

const STAGE = 'position:relative;width:600px;height:400px;overflow:hidden';
const PLANE_STYLE = 'position:absolute;inset:0;transform-origin:0 0';
const SMALL = 'position:absolute;left:10px;top:10px;width:40px;height:40px';
const SMALL_BLACK = `${SMALL};background:#000`;
const FULL = 'position:absolute;inset:0;background:#000';
const CLEAR = 'position:absolute;inset:0;background:rgb(0 0 0 / 50%)';

const occluded = (selector: string) =>
  (find(selector) as HTMLElement).hasAttribute('data-choreo-occluded');

async function frames(n: number) {
  for (let i = 0; i < n; i++) {
    await nextFrame();
  }
}

module('Integration | choreo | occlusion', function (hooks) {
  setupRenderingTest(hooks);
  setupFixtureViewport(hooks);
  setupChoreo(hooks);

  test('an opaque surface over the whole stage takes what is under it out of rendering, and gives it back at once', async function (assert) {
    const stack = new PlaneStack<Plane>({ planes: PLANES });
    await render(
      <template>
        <div id='stage' style={{STAGE}} {{stack.stageEl}}>
          <section id='ground' style={{PLANE_STYLE}} {{stack.host 'ground'}}>
            <div style={{SMALL}}></div>
          </section>
          <section id='chrome' style={{PLANE_STYLE}} {{stack.host 'chrome'}}>
            <div id='before' style={{SMALL}}></div>
            <div id='plane' style={{FULL}}></div>
            <div id='after' style={{SMALL}}></div>
          </section>
          <section id='carry' style={{PLANE_STYLE}} {{stack.host 'carry'}}>
          </section>
        </div>
      </template>,
    );
    const plane = find('#plane') as HTMLElement;
    const before = find('#before') as HTMLElement;
    before.inert = false;

    // a black `rgb()`, opaque
    const withdraw = stack.occlude(plane, true);
    await frames(3);
    assert.true(occluded('#ground'), 'the plane below is taken out');
    assert.true(occluded('#before'), 'and what comes before it on its own');
    assert.true(before.inert, 'out of reach');
    assert.strictEqual(
      getComputedStyle(before).visibility,
      'hidden',
      'and not drawn',
    );
    assert.false(occluded('#after'), 'what comes after it, over it, stays');
    assert.false(occluded('#carry'), 'and so do the planes above');
    assert.strictEqual(
      plane.getAttribute('data-choreo-occluder'),
      'covering',
      'the devtools see it covering',
    );

    stack.occlude(plane, false);
    assert.false(
      occluded('#ground') || occluded('#before'),
      'it stops covering, and everything is back in the same frame',
    );
    assert.false(before.inert, 'reachable as it was');
    withdraw();
  });

  test('a surface short of the stage, or not opaque, occludes nothing', async function (assert) {
    const stack = new PlaneStack<Plane>({ planes: PLANES });
    await render(
      <template>
        <div style={{STAGE}} {{stack.stageEl}}>
          <section id='ground' style={{PLANE_STYLE}} {{stack.host 'ground'}}>
          </section>
          <section style={{PLANE_STYLE}} {{stack.host 'chrome'}}>
            <div id='small' style={{SMALL_BLACK}}></div>
            <div id='clear' style={{CLEAR}}></div>
          </section>
          <section style={{PLANE_STYLE}} {{stack.host 'carry'}}></section>
        </div>
      </template>,
    );
    stack.occlude(find('#small') as HTMLElement, true);
    stack.occlude(find('#clear') as HTMLElement, true);
    await frames(3);
    assert.false(occluded('#ground'), 'nothing under them is taken out');
    assert.strictEqual(
      find('#clear')?.getAttribute('data-choreo-occluder'),
      'short',
    );
  });

  test('the stack pulled apart in 3D shows what an occluder covers', async function (assert) {
    const stack = new PlaneStack<Plane>({ planes: PLANES });
    await render(
      <template>
        <div style={{STAGE}} {{stack.stageEl}}>
          <section id='ground' style={{PLANE_STYLE}} {{stack.host 'ground'}}>
          </section>
          <section style={{PLANE_STYLE}} {{stack.host 'chrome'}}>
            <div id='plane' style={{FULL}}></div>
          </section>
          <section style={{PLANE_STYLE}} {{stack.host 'carry'}}></section>
        </div>
      </template>,
    );
    stack.occlude(find('#plane') as HTMLElement, true);
    await frames(3);
    assert.true(occluded('#ground'), 'flat, it is covered');
    stack.apply({ dolly: 1.1, pitch: 40, x: 0, y: 0, yaw: -20 });
    assert.false(occluded('#ground'), 'apart, it shows');
    stack.apply({ dolly: 1, pitch: 0, x: 0, y: 0, yaw: 0 });
    await frames(2);
    assert.true(occluded('#ground'), 'flat again, covered again');
  });
});
