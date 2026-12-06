/**
 * PlaneStack: a CSS 3D stage for `c.Camera3D`
 * (docs/adr/011-measure-plane-motion-in-stage-space.md). The laws: the
 * stack's arithmetic agrees with what CSS paints, so a stage point it
 * projects is where the browser draws it and a pointer it inverts lands back
 * on that point; `read` lays every plane flat; a plane it carries between
 * depths gets there and back on the curve it is given; and shadows exist only
 * while the stack stands apart.
 */
import { PlaneStack, REST_POSE } from '@cardstack/choreo';
import { setupChoreo } from '@cardstack/choreo/test-support';
import { find, render, settled } from '@ember/test-helpers';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { setupRenderingTest } from 'ember-qunit';
import { module, test } from 'qunit';

import { setupFixtureViewport } from '../../helpers/layout-fixture';
import { nextFrame, sleep } from '../../helpers/motion';

type Plane = 'ground' | 'subject' | 'carry';
const PLANES: Plane[] = ['ground', 'subject', 'carry'];
const TILT = { dolly: 1.1, pitch: 40, x: 0, y: 0, yaw: -20 };
const LINEAR = [0, 0, 1, 1] as const;

const STAGE = 'position:relative;width:600px;height:400px;overflow:hidden';
const PLANE_STYLE = 'position:absolute;inset:0;transform-origin:0 0';
/** a 10px marker at stage (120, 80) */
const MARK =
  'position:absolute;left:120px;top:80px;width:10px;height:10px;background:#0af';

const centre = (r: DOMRect) => ({
  x: r.x + r.width / 2,
  y: r.y + r.height / 2,
});

module('Integration | choreo | plane stack', function (hooks) {
  setupRenderingTest(hooks);
  setupFixtureViewport(hooks);
  setupChoreo(hooks);

  test('a stage point projects where CSS paints it, and a pointer there inverts back to it', async function (assert) {
    const stack = new PlaneStack<Plane>({ origin: 1, planes: PLANES });
    await render(
      <template>
        <div id='stage' style={{STAGE}} {{stack.stageEl}}>
          <section style={{PLANE_STYLE}} {{stack.host 'ground'}}></section>
          <section style={{PLANE_STYLE}} {{stack.host 'subject'}}>
            <div id='mark' style={{MARK}}></div>
          </section>
          <section style={{PLANE_STYLE}} {{stack.host 'carry'}}></section>
        </div>
      </template>,
    );
    stack.apply(TILT);
    await nextFrame();

    const stage = (find('#stage') as HTMLElement).getBoundingClientRect();
    const painted = centre(
      (find('#mark') as HTMLElement).getBoundingClientRect(),
    );
    const projected = stack.toScreen('subject', 125, 85);
    assert.ok(
      Math.abs(projected.x + stage.x - painted.x) < 1 &&
        Math.abs(projected.y + stage.y - painted.y) < 1,
      `projected (${projected.x.toFixed(1)}, ${projected.y.toFixed(1)}) where CSS painted (${(painted.x - stage.x).toFixed(1)}, ${(painted.y - stage.y).toFixed(1)})`,
    );

    for (const plane of PLANES) {
      const screen = stack.toScreen(plane, 300, 120);
      const back = stack.toStage(plane, screen.x, screen.y);
      assert.ok(
        Math.abs(back.x - 300) < 0.01 && Math.abs(back.y - 120) < 0.01,
        `${plane}: the pointer inverts back to its stage point`,
      );
    }

    const flat = stack.read(() =>
      (find('#mark') as HTMLElement).getBoundingClientRect(),
    );
    assert.deepEqual(
      [flat.x - stage.x, flat.y - stage.y, flat.width],
      [120, 80, 10],
      'read lays the planes flat: the stage box, whatever the camera shows',
    );
    assert.notStrictEqual(
      (find('#mark') as HTMLElement).parentElement!.style.transform,
      'none',
      'and puts the camera back after',
    );
  });

  test('rise carries a plane up on its curve, and sinks it back when its element leaves', async function (assert) {
    const stack = new PlaneStack<Plane>({ origin: 1, planes: PLANES });
    class App extends Component {
      @tracked held = false;
      constructor(o: unknown, a: object) {
        super(o as never, a);
        app = this;
      }
      <template>
        <div style={{STAGE}} {{stack.stageEl}}>
          <section style={{PLANE_STYLE}} {{stack.host 'subject'}}></section>
          <section style={{PLANE_STYLE}} {{stack.host 'carry'}}>
            {{#if this.held}}
              <div {{stack.rise 'carry' 1 2 0.2 0.2 LINEAR}}></div>
            {{/if}}
          </section>
        </div>
      </template>
    }
    let app: App | undefined;
    await render(<template><App /></template>);
    stack.apply(TILT);
    assert.strictEqual(
      stack.indexOf('carry'),
      2,
      'a plane stands at its own index',
    );

    app!.held = true;
    await settled();
    assert.ok(
      stack.indexOf('carry') < 1.5,
      'it starts from the plane it rises off',
    );
    await sleep(100);
    const mid = stack.indexOf('carry');
    assert.ok(
      mid > 1.2 && mid < 1.8,
      `halfway up at half time (${mid.toFixed(2)})`,
    );
    await sleep(160);
    assert.strictEqual(
      stack.indexOf('carry'),
      2,
      'and lands on the plane it rises to',
    );

    app!.held = false;
    await settled();
    await sleep(260);
    assert.strictEqual(
      stack.indexOf('carry'),
      1,
      'when its element leaves, it settles back onto the plane it rose off',
    );
  });

  test('depth flies a plane to a new depth whenever its index changes, and holds it at rest', async function (assert) {
    const stack = new PlaneStack<Plane>({ origin: 1, planes: PLANES });
    class App extends Component {
      @tracked depth = 1;
      constructor(o: unknown, a: object) {
        super(o as never, a);
        app = this;
      }
      <template>
        <div style={{STAGE}} {{stack.stageEl}}>
          <section style={{PLANE_STYLE}} {{stack.host 'subject'}}>
            <div {{stack.depth 'subject' this.depth 0.2 LINEAR}}></div>
          </section>
        </div>
      </template>
    }
    let app: App | undefined;
    await render(<template><App /></template>);

    app!.depth = 2;
    await settled();
    assert.strictEqual(
      stack.indexOf('subject'),
      2,
      'at rest the depth is set at once',
    );
    stack.apply(TILT);
    assert.strictEqual(
      stack.indexOf('subject'),
      2,
      'and holds as the stack spreads',
    );

    app!.depth = 1;
    await settled();
    await sleep(100);
    const mid = stack.indexOf('subject');
    assert.ok(mid > 1.2 && mid < 1.8, `spread, it flies (${mid.toFixed(2)})`);
    await sleep(160);
    assert.strictEqual(
      stack.indexOf('subject'),
      1,
      'and lands on its own plane',
    );
  });

  test('shadows fall onto a lower plane only while the stack stands apart', async function (assert) {
    const stack = new PlaneStack<Plane>({ origin: 1, planes: PLANES });
    await render(
      <template>
        <div style={{STAGE}} {{stack.stageEl}}>
          <section id='ground' style={{PLANE_STYLE}} {{stack.host 'ground'}}>
            <div style='position:absolute;inset:0' data-shadow></div>
          </section>
          <section style={{PLANE_STYLE}} {{stack.host 'subject'}}>
            <div
              style='position:absolute;left:100px;top:100px;width:200px;height:120px;border-radius:14px'
              data-shadow
            ></div>
          </section>
        </div>
      </template>,
    );
    const layer = () =>
      (find('#ground') as HTMLElement).querySelector('canvas')!;
    await nextFrame();
    await nextFrame();
    assert.true(layer().hidden, 'flat, there is no shadow');

    stack.apply(TILT);
    await nextFrame();
    await nextFrame();
    assert.false(layer().hidden, 'spread, the card casts onto the ground');
    assert.strictEqual(
      layer().parentElement!.firstElementChild,
      layer(),
      'drawn in its own plane, under every plane above it',
    );

    stack.apply(REST_POSE);
    await nextFrame();
    await nextFrame();
    assert.true(layer().hidden, 'and gone again at rest');
  });
});
