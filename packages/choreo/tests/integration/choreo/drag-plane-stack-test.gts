/**
 * Drag on a plane stack (ADR 017 §1.2, §1.5; ADR 011 §1.6): the ghost layer
 * stands on the stack's topmost plane, and a surface finds its target with
 * Carry's stage-space test. Under a tilted camera the two laws Carry kept
 * still hold, in both link modes: the target is the one under the item's
 * centre where the pointer's ray meets the plane it drops onto, and the
 * grip is drawn under the pointer on the plane the ghost rides.
 */
import {
  composeDrag,
  type DragMode,
  type Outcome,
  planeSpace,
  PlaneStack,
  stageResolve,
} from '@cardstack/choreo';
import type { Carrying } from '@cardstack/choreo/drag-client';
import { setupChoreo } from '@cardstack/choreo/test-support';
import { find, render, waitUntil } from '@ember/test-helpers';
import { setupRenderingTest } from 'ember-qunit';
import { module, test } from 'qunit';

import { setupFixtureViewport } from '../../helpers/layout-fixture';

type Plane = 'subject' | 'edge' | 'carry';
const PLANES: Plane[] = ['subject', 'edge', 'carry'];
const TILT = { dolly: 1.1, pitch: 40, x: 0, y: 0, yaw: -20 };
const STAGE = 'position:relative;width:600px;height:400px;overflow:hidden';
const TARGETS = [
  ['left', { h: 120, w: 100, x: 50, y: 100 }],
  ['right', { h: 120, w: 100, x: 350, y: 100 }],
] as const;
const ITEM = { h: 120, w: 100, x: 50, y: 100 };
const ITEM_STYLE =
  'position:absolute;left:50px;top:100px;width:100px;height:120px;background:#3a6';

const pointer = (type: string, x: number, y: number) =>
  window.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      button: 0,
      clientX: x,
      clientY: y,
      pointerId: 1,
    }),
  );

for (const mode of ['direct', 'loopback'] as DragMode[]) {
  module(
    `Integration | choreo | drag on a plane stack (${mode})`,
    function (hooks) {
      setupRenderingTest(hooks);
      setupFixtureViewport(hooks);
      setupChoreo(hooks);

      test('tilted, the target is where the pointer meets its plane, and the grip stays under the pointer', async function (assert) {
        const stack = new PlaneStack<Plane>({ planes: PLANES });
        const outcomes: Outcome[] = [];
        const drag = composeDrag({
          ghost: {
            space: planeSpace(stack, 'carry'),
            timing: { fade: 0, home: 0, land: 0 },
          },
          mode,
          onOutcome: (o) => outcomes.push(o),
        });
        const client = drag.surface('stage', {
          accepts: () => 'move',
          adopt: (_target, carried) => carried.from,
          resolve: stageResolve<Plane, string>({
            from: 'subject',
            stack,
            targets: () => TARGETS,
          }),
        });
        const carried: Carrying = {
          effects: ['move'],
          items: [{ id: 'item' }],
          kind: 'card',
        };
        await render(
          <template>
            <div style={{STAGE}} {{stack.stageEl}}>
              <section {{stack.host 'subject'}}>
                <div id='item' style={{ITEM_STYLE}}></div>
              </section>
              <section {{stack.host 'carry'}}>
                <div id='ghost' {{drag.ghost.host}}></div>
              </section>
            </div>
          </template>,
        );
        stack.apply(TILT);
        try {
          // grip the item 20px in from its top left, where the subject plane draws it
          const grip = stack.toScreen('subject', 70, 120);
          const corner = stack.toScreen('subject', ITEM.x, ITEM.y);
          const item = find('#item') as HTMLElement;
          client.press(
            new PointerEvent('pointerdown', {
              button: 0,
              clientX: grip.x,
              clientY: grip.y,
              pointerId: 1,
            }),
            item,
            {
              carried,
              from: { ...ITEM, x: corner.x, y: corner.y },
              // the grip in stage space, as a plane-stack source measures it
              grip: { x: 20 / ITEM.w, y: 20 / ITEM.h },
            },
          );
          pointer('pointermove', grip.x + 10, grip.y);
          await waitUntil(() => drag.ghost.showing, { timeout: 2000 });

          // aim so the item's centre stands over the right target's centre on
          // the subject plane, as a person aiming at what they see would
          const aim = stack.toScreen('subject', 400 - 50 + 20, 160 - 60 + 20);
          pointer('pointermove', aim.x, aim.y);
          await waitUntil(() => drag.broker.active?.target === 'right', {
            timeout: 2000,
          });
          assert.strictEqual(drag.broker.active?.target, 'right');

          const ghost = find('#ghost [data-ghost]') as HTMLElement;
          const m = /translate\(([-\d.]+)px, ([-\d.]+)px\)/.exec(
            ghost.style.transform,
          );
          assert.ok(m, 'the ghost stands at a place on its plane');
          const held = stack.toScreen(
            'carry',
            parseFloat(m![1]!) + 20,
            parseFloat(m![2]!) + 20,
          );
          assert.ok(
            Math.abs(held.x - aim.x) < 0.01 && Math.abs(held.y - aim.y) < 0.01,
            `on its own plane, the grip is drawn under the pointer (${held.x},${held.y} vs ${aim.x},${aim.y})`,
          );

          pointer('pointerup', aim.x, aim.y);
          await waitUntil(() => outcomes.length > 0 && !drag.ghost.showing, {
            timeout: 2000,
          });
          assert.deepEqual(
            outcomes.map((o) => (o.kind === 'dropped' ? o.target : o.kind)),
            ['right'],
          );
        } finally {
          drag.close();
        }
      });
    },
  );
}
