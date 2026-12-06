/**
 * Carry: an item lifted off one plane of a PlaneStack, held on another, and
 * let go onto a target (docs/adr/011-measure-plane-motion-in-stage-space.md
 * §1.6). The laws: the held element keeps the grip under the pointer on the
 * plane it rides on; the target is the one under the item's centre where the
 * pointer's ray meets the plane it drops onto, at any camera pose; release
 * reports that target, and Escape reports none.
 *
 * Pointers are given in the stack's own client space: the stack's stage is
 * the viewport, and these tests hold the arithmetic to it directly.
 */
import { Carry, type CarryTarget, PlaneStack } from '@cardstack/choreo';
import { setupChoreo } from '@cardstack/choreo/test-support';
import { find, render, settled } from '@ember/test-helpers';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { setupRenderingTest } from 'ember-qunit';
import { module, test } from 'qunit';

import { setupFixtureViewport } from '../../helpers/layout-fixture';
import { nextFrame } from '../../helpers/motion';

type Plane = 'subject' | 'edge' | 'carry';
const PLANES: Plane[] = ['subject', 'edge', 'carry'];
const TILT = { dolly: 1.1, pitch: 40, x: 0, y: 0, yaw: -20 };
const STAGE = 'position:relative;width:600px;height:400px;overflow:hidden';

/** two targets on the subject plane */
const TARGETS = [
  ['left', { h: 120, w: 100, x: 50, y: 100 }],
  ['right', { h: 120, w: 100, x: 350, y: 100 }],
] as const;
const ITEM = { h: 120, w: 100, x: 50, y: 100 };

const pointer = (type: string, x: number, y: number) =>
  window.dispatchEvent(
    new PointerEvent(type, { button: 0, clientX: x, clientY: y }),
  );

module('Integration | choreo | carry', function (hooks) {
  setupRenderingTest(hooks);
  setupFixtureViewport(hooks);
  setupChoreo(hooks);

  async function setup(
    pose?: typeof TILT,
    targets: () => Iterable<CarryTarget<Plane, string>> = () => TARGETS,
  ) {
    const stack = new PlaneStack<Plane>({ planes: PLANES });
    const drops: (string | null)[] = [];
    class App extends Component {
      @tracked held = false;
      carry = new Carry<Plane, string>({
        from: 'subject',
        on: 'carry',
        onDrop: (target) => {
          drops.push(target);
          this.held = false;
        },
        stack,
        targets,
      });
      constructor(o: unknown, a: object) {
        super(o as never, a);
        app = this;
      }
      <template>
        <div style={{STAGE}} {{stack.stageEl}}>
          <section id='subject' {{stack.host 'subject'}}></section>
          <section {{stack.host 'carry'}}>
            {{#if this.held}}
              <div id='hand' {{this.carry.hand}}></div>
            {{/if}}
          </section>
        </div>
      </template>
    }
    let app: App | undefined;
    await render(<template><App /></template>);
    if (pose) {
      stack.apply(pose);
    }
    return { app: app!, drops, stack };
  }

  async function lift(
    app: { carry: Carry<Plane, string>; held: boolean },
    x: number,
    y: number,
  ) {
    app.held = app.carry.lift(
      new PointerEvent('pointerdown', { button: 0, clientX: x, clientY: y }),
      ITEM,
    );
    await settled();
  }

  const handBox = () => {
    const el = find('#hand') as HTMLElement;
    return [el.style.left, el.style.top, el.style.width, el.style.height];
  };

  test('the stack lays every plane host over the stage', async function (assert) {
    await setup();
    const host = find('#subject') as HTMLElement;
    assert.deepEqual(
      [host.style.position, host.style.inset, host.style.transformOrigin],
      ['absolute', '0px', '0px 0px'],
    );
  });

  test('flat, the held item follows the pointer from where it was gripped', async function (assert) {
    const { app, drops } = await setup();
    await lift(app, 70, 110);
    assert.deepEqual(
      handBox(),
      ['50px', '100px', '100px', '120px'],
      'it stands where it was lifted',
    );
    assert.strictEqual(app.carry.over, 'left', 'over the target it came from');

    pointer('pointermove', 370, 130);
    await settled();
    assert.deepEqual(
      handBox(),
      ['350px', '120px', '100px', '120px'],
      'the grip stays under the pointer',
    );
    assert.strictEqual(app.carry.over, 'right');

    pointer('pointerup', 370, 130);
    await settled();
    assert.deepEqual(drops, ['right'], 'release reports the target');
    assert.notOk(find('#hand'));
    assert.strictEqual(app.carry.over, null);
  });

  test('tilted, the target is where the pointer meets the plane the item drops onto', async function (assert) {
    const { app, drops, stack } = await setup(TILT);
    // grip the item 20px in from its top left, where the subject plane draws it
    const grip = stack.toScreen('subject', 70, 120);
    await lift(app, grip.x, grip.y);
    // aim so the item's centre stands over the right target's centre on the
    // subject plane, as a person aiming at what they see would
    const aim = stack.toScreen('subject', 400 - 50 + 20, 160 - 60 + 20);
    pointer('pointermove', aim.x, aim.y);
    await nextFrame();
    assert.strictEqual(app.carry.over, 'right');

    const el = find('#hand') as HTMLElement;
    const left = parseFloat(el.style.left);
    const top = parseFloat(el.style.top);
    const held = stack.toScreen('carry', left + 20, top + 20);
    assert.ok(
      Math.abs(held.x - aim.x) < 0.01 && Math.abs(held.y - aim.y) < 0.01,
      'on its own plane, the grip is drawn under the pointer',
    );

    pointer('pointerup', aim.x, aim.y);
    await settled();
    assert.deepEqual(drops, ['right']);
  });

  test('tilted, a target on another plane is found where the pointer meets that plane', async function (assert) {
    // a shelf slot on the edge plane, above the subject plane
    const SHELF = { h: 120, w: 100, x: 350, y: 250 };
    const { app, drops, stack } = await setup(TILT, () => [
      ['shelf', SHELF, 'edge'],
      ...TARGETS,
    ]);
    const grip = stack.toScreen('subject', 70, 120);
    await lift(app, grip.x, grip.y);
    // aim at the shelf slot as drawn on the edge plane
    const aim = stack.toScreen('edge', 400 - 50 + 20, 310 - 60 + 20);
    pointer('pointermove', aim.x, aim.y);
    await nextFrame();
    assert.strictEqual(app.carry.over, 'shelf');
    pointer('pointerup', aim.x, aim.y);
    await settled();
    assert.deepEqual(drops, ['shelf']);
  });

  test('aiming with the pointer finds the target under the pointer, not the item', async function (assert) {
    const stack = new PlaneStack<Plane>({ planes: PLANES });
    const carry = new Carry<Plane, string>({
      aim: 'pointer',
      from: 'subject',
      on: 'carry',
      onDrop: () => {},
      stack,
      targets: () => [['small', { h: 20, w: 20, x: 300, y: 300 }]],
    });
    // gripped at the top of a tall item: its centre is far below the pointer
    carry.lift(
      new PointerEvent('pointerdown', {
        button: 0,
        clientX: 310,
        clientY: 310,
      }),
      { h: 300, w: 100, x: 260, y: 300 },
    );
    assert.strictEqual(carry.over, 'small');
  });

  test('targetAt maps the aimed point to any target', async function (assert) {
    const stack = new PlaneStack<Plane>({ planes: PLANES });
    const carry = new Carry<Plane, string>({
      aim: 'pointer',
      from: 'subject',
      on: 'carry',
      onDrop: () => {},
      stack,
      targetAt: (at) => {
        const p = at('subject');
        return p.x < 300 ? 'left half' : 'right half';
      },
    });
    carry.lift(
      new PointerEvent('pointerdown', { button: 0, clientX: 420, clientY: 50 }),
      { h: 100, w: 100, x: 400, y: 0 },
    );
    assert.strictEqual(carry.over, 'right half');
  });

  test('Escape lets go with no target', async function (assert) {
    const { app, drops } = await setup();
    await lift(app, 70, 110);
    pointer('pointermove', 370, 130);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await settled();
    assert.deepEqual(drops, [null]);
    assert.notOk(find('#hand'));
  });

  test('only the primary button lifts', async function (assert) {
    const { app } = await setup();
    assert.false(
      app.carry.lift(
        new PointerEvent('pointerdown', {
          button: 2,
          clientX: 70,
          clientY: 110,
        }),
        ITEM,
      ),
    );
  });
});
