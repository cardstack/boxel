/**
 * Lit shadows (`PlaneStack({ shadows: 'lit' })`): a light fixed in the room
 * turns against the planes as the camera does, so the shadows slide across
 * what they fall on; each shadow is an element the compositor moves, written
 * inline at rest and on a gesture, and played on a camera flight's clock.
 */
import {
  Choreo,
  type Light,
  lightAt,
  PlaneStack,
  REST_POSE,
} from '@cardstack/choreo';
import { setupChoreo } from '@cardstack/choreo/test-support';
import { render, settled } from '@ember/test-helpers';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { setupRenderingTest } from 'ember-qunit';
import { motion } from 'glimmer-motion';
import { animationsSettled } from 'glimmer-motion/test-support';
import { module, test } from 'qunit';

import { setupFixtureViewport } from '../../helpers/layout-fixture';
import { nextFrame } from '../../helpers/motion';

type Plane = 'ground' | 'subject';
const PLANES: Plane[] = ['ground', 'subject'];
const ROOM: Light = { fixed: 'view', x: -0.6, y: -0.975, z: 0.4 };
const TILT = { dolly: 1.1, pitch: 50, x: 0, y: 0, yaw: -30 };
const STAGE = 'position:relative;width:600px;height:400px;overflow:hidden';
const PLANE_STYLE = 'position:absolute;inset:0;transform-origin:0 0';
const GROUND = 'position:absolute;inset:0';
const CARD =
  'position:absolute;left:150px;top:100px;width:200px;height:120px;border-radius:14px';

let scene: Scene | undefined;
const seize = (s: Scene) => {
  scene = s;
};

class Scene extends Component<{
  Args: { seize: (self: Scene) => void; stack: PlaneStack<Plane> };
}> {
  @tracked take = 0;
  @tracked yaw = 0;
  @tracked pitch = 0;
  constructor(
    owner: unknown,
    args: { seize: (self: Scene) => void; stack: PlaneStack<Plane> },
  ) {
    super(owner as never, args as never);
    args.seize(this);
  }
  <template>
    <div id='stage' style={{STAGE}} {{@stack.stageEl}}>
      <section style={{PLANE_STYLE}} {{@stack.host 'ground'}}>
        <div style={{GROUND}} data-shadow></div>
      </section>
      <section style={{PLANE_STYLE}} {{@stack.host 'subject'}}>
        <div style={{CARD}} data-shadow></div>
      </section>
    </div>
    <Choreo
      @onCamera3D={{@stack.apply}}
      @onCamera3DFlight={{@stack.flight}}
      as |c|
    >
      <div data-take={{this.take}} {{motion id='take'}}></div>
      <c.Camera3D
        @yaw={{this.yaw}}
        @pitch={{this.pitch}}
        @duration={{0.6}}
        @ease='linear'
      />
    </Choreo>
  </template>
}

const ground = () =>
  document.querySelector<HTMLElement>(
    '#stage > section:first-child [data-choreo-shadows]',
  )!;
const sprites = () => [
  ...ground().querySelectorAll<HTMLElement>(':scope > div > canvas'),
];

module('Integration | choreo | lit shadows', function (hooks) {
  setupRenderingTest(hooks);
  setupFixtureViewport(hooks);
  setupChoreo(hooks);

  test('a light fixed in the room turns against the planes', function (assert) {
    assert.deepEqual(
      lightAt(ROOM, REST_POSE),
      { x: ROOM.x, y: ROOM.y, z: ROOM.z },
      'at rest the room and the stack agree',
    );
    const turned = lightAt(ROOM, TILT);
    assert.notStrictEqual(
      Math.round(turned.x * 100),
      Math.round(ROOM.x * 100),
      'turned, the light crosses the planes another way',
    );
    const fixed = { x: -0.16, y: -0.26, z: 1 };
    assert.deepEqual(
      lightAt(fixed, TILT),
      fixed,
      'a light fixed to the stack turns with it',
    );
  });

  test('the shadows stand with the pose, and slide as it turns', async function (assert) {
    const stack = new PlaneStack<Plane>({
      light: ROOM,
      origin: 0,
      planes: PLANES,
      shadows: 'lit',
    });
    await render(
      <template><Scene @seize={{seize}} @stack={{stack}} /></template>,
    );
    await nextFrame();
    await nextFrame();
    assert.true(ground().hidden, 'flat, there is no shadow');
    // built while the page is idle, ahead of any pose
    for (let i = 0; i < 90 && !sprites().length; i++) {
      await nextFrame();
    }
    assert.true(sprites().length > 0, 'but it is drawn, ready to lift off');

    stack.apply(TILT);
    await nextFrame();
    await nextFrame();
    assert.false(ground().hidden, 'spread, the card casts onto the ground');
    assert.true(sprites().length > 0, 'as elements');
    const at = sprites()[0]!.style.translate;
    assert.true(
      Number(sprites()[0]!.style.opacity) > 0,
      'with some darkness',
    );

    stack.apply({ ...TILT, yaw: 30 });
    await nextFrame();
    await nextFrame();
    assert.notStrictEqual(
      sprites()[0]!.style.translate,
      at,
      'swung the other way, the shadow slides',
    );

    stack.apply(REST_POSE);
    await nextFrame();
    await nextFrame();
    assert.true(ground().hidden, 'and gone again at rest');
  });

  test('a camera flight plays the shadows on its clock, and lands them inline', async function (assert) {
    const stack = new PlaneStack<Plane>({
      light: ROOM,
      origin: 0,
      planes: PLANES,
      shadows: 'lit',
    });
    await render(
      <template><Scene @seize={{seize}} @stack={{stack}} /></template>,
    );
    scene!.pitch = TILT.pitch;
    scene!.yaw = TILT.yaw;
    scene!.take = 1;
    await settled();
    await nextFrame();
    await nextFrame();
    assert.false(ground().hidden, 'the shadows show as the flight spreads');
    const flying = sprites().flatMap((el) => el.getAnimations());
    assert.true(flying.length > 0, 'each one an animation');
    const host = document.querySelector('#stage > section')!;
    const clock = host.getAnimations()[0]!;
    assert.true(
      flying.every(
        (a) => Math.abs((a.currentTime as number) - (clock.currentTime as number)) < 20,
      ),
      'on the hosts’ clock',
    );

    await settled();
    await animationsSettled();
    assert.strictEqual(
      sprites().flatMap((el) => el.getAnimations()).length,
      0,
      'the animations are gone',
    );
    assert.true(
      sprites().every((el) => el.style.translate !== '' && Number(el.style.opacity) > 0),
      'and the landing is written inline',
    );
  });
});
