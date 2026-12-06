/**
 * Drag across documents (docs/adr/017-carry-across-documents-through-a-broker-onto-a-ghost-layer.md),
 * in one document. Every law runs twice: over direct links (the shortcut)
 * and over MessageChannel loopbacks, the cross-document path, where every
 * message is structured-cloned and the face is redrawn from markup (§1.8).
 *
 * The laws: a drop onto a target that accepts reports one outcome and lets
 * the source go; anything else (no target, Escape, a refusal, an effect the
 * source doesn't permit, a target that fails) is a cancel that restores the
 * source; the source is marked held only once the ghost has drawn it; and
 * the ghost layer is empty when the drag is over.
 */
import { DragBroker } from '@cardstack/choreo/drag-broker';
import type { Carrying } from '@cardstack/choreo/drag-client';
import { DragClient } from '@cardstack/choreo/drag-client';
import {
  composeDrag,
  type DragComposition,
  type DragMode,
} from '@cardstack/choreo/drag-composition';
import { directLinks, DragLink } from '@cardstack/choreo/drag-link';
import type { Carried, Effect, Outcome } from '@cardstack/choreo/drag-protocol';
import { sanitizeFace } from '@cardstack/choreo/ghost-face';
import { GhostLayer, throwFrames } from '@cardstack/choreo/ghost-layer';
import { find, render, waitUntil } from '@ember/test-helpers';
import { setupRenderingTest } from 'ember-qunit';
import { module, test } from 'qunit';

import { setupFixtureViewport } from '../../helpers/layout-fixture';

const SOURCE =
  'position:absolute;left:50px;top:100px;width:100px;height:60px;background:#3a6';
const SHELF =
  'position:absolute;left:400px;top:100px;width:200px;height:150px;background:#36a';
const INSTANT = { fade: 0, home: 0, land: 0 };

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

const press = (el: Element, x: number, y: number) =>
  el.dispatchEvent(
    new PointerEvent('pointerdown', {
      bubbles: true,
      button: 0,
      clientX: x,
      clientY: y,
      pointerId: 1,
    }),
  );

interface Rig {
  accepted: Carried[];
  drag: DragComposition;
  lifted: number;
  outcomes: Outcome[];
  released: string[];
  restored: number;
}

for (const mode of ['direct', 'loopback'] as DragMode[]) {
  module(
    `Integration | choreo | drag across documents (${mode})`,
    function (hooks) {
      setupRenderingTest(hooks);
      setupFixtureViewport(hooks);

      let rig: Rig;
      hooks.afterEach(() => rig?.drag.close());

      async function setup(
        opts: {
          accepts?: (c: Carried) => Effect | null;
          adopt?: () => never;
          carried?: Carrying;
        } = {},
      ) {
        let outcomes: Outcome[] = [];
        const drag = composeDrag({
          ghost: { timing: INSTANT },
          mode,
          onOutcome: (o) => outcomes.push(o),
        });
        rig = {
          accepted: [],
          drag,
          lifted: 0,
          outcomes,
          released: [],
          restored: 0,
        };
        const client = drag.surface('board');
        const carried: Carrying = opts.carried ?? {
          effects: ['move', 'copy'],
          items: [{ id: 'card-1' }],
          kind: 'card',
        };
        const accepts = (c: Carried) => {
          rig.accepted.push(c);
          return opts.accepts ? opts.accepts(c) : 'move';
        };
        const onLift = () => rig.lifted++;
        const onRestore = () => rig.restored++;
        const onRelease = (r: { target: string }) =>
          rig.released.push(r.target);
        await render(
          <template>
            <div
              id='source'
              style={{SOURCE}}
              {{client.source
                carried=carried
                onLift=onLift
                onRestore=onRestore
                onRelease=onRelease
              }}
            >card one</div>
            <div
              id='shelf'
              style={{SHELF}}
              {{client.target id='shelf' accepts=accepts adopt=opts.adopt}}
            ></div>
            <div id='ghost' {{drag.ghost.host}}></div>
          </template>,
        );
      }

      /** lift the source, gripped near its left edge */
      async function lift() {
        press(find('#source')!, 60, 110);
        pointer('pointermove', 80, 120);
        await waitUntil(() => rig.lifted === 1 || rig.restored > 0, {
          timeout: 2000,
        });
      }

      async function over(x: number, y: number) {
        pointer('pointermove', x, y);
        await waitUntil(() => rig.drag.broker.active?.target === 'shelf', {
          timeout: 2000,
        });
      }

      async function over_nothing() {
        pointer('pointermove', 250, 400);
        await waitUntil(() => rig.drag.broker.active?.target === null, {
          timeout: 2000,
        });
      }

      async function done() {
        await waitUntil(
          () => !rig.drag.broker.active && !rig.drag.ghost.showing,
          {
            timeout: 2000,
          },
        );
      }

      test('a drop onto a target that accepts reports one outcome and lets the source go', async function (assert) {
        await setup();
        await lift();
        assert.strictEqual(
          find('#source')!.getAttribute('data-drag-source'),
          'held',
          'held once the ghost drew it',
        );
        assert.true(rig.drag.ghost.showing, 'the ghost layer draws it');
        let face = find('#ghost [data-ghost]')!.getAttribute('data-ghost');
        assert.strictEqual(
          face,
          mode === 'direct' ? 'element' : 'html',
          'a same-document face is the element; across the edge it is redrawn from markup',
        );
        await over(500, 175);
        assert.strictEqual(
          find('#shelf')!.getAttribute('data-drag-over'),
          'move',
          'the target shows it would take it',
        );
        pointer('pointerup', 500, 175);
        await done();
        assert.deepEqual(
          rig.outcomes.map((o) =>
            o.kind === 'dropped' ? [o.kind, o.target, o.effect] : [o.kind],
          ),
          [['dropped', 'shelf', 'move']],
          'one outcome, naming the target and the effect',
        );
        assert.deepEqual(
          rig.released,
          ['shelf'],
          'the source is told where it went',
        );
        assert.strictEqual(rig.restored, 0);
        assert.false(
          find('#source')!.hasAttribute('data-drag-source'),
          'the source is no longer held',
        );
        assert.false(
          find('#shelf')!.hasAttribute('data-drag-over'),
          'the target is no longer lit',
        );
        assert.false(rig.drag.ghost.showing, 'the ghost layer is empty');
      });

      test('the record a target sees carries where it stood and the grip', async function (assert) {
        await setup();
        await lift();
        await over(500, 175);
        let seen = rig.accepted[0]!;
        assert.deepEqual(seen.from, { h: 60, w: 100, x: 50, y: 100 });
        assert.deepEqual(seen.grip, { x: 0.1, y: 1 / 6 });
        assert.deepEqual(seen.items, [{ id: 'card-1' }]);
        pointer('pointerup', 500, 175);
        await done();
      });

      test('release over no target is a cancel that restores the source', async function (assert) {
        await setup();
        await lift();
        await over(500, 175);
        await over_nothing();
        pointer('pointerup', 250, 400);
        await done();
        assert.deepEqual(
          rig.outcomes.map((o) => o.kind),
          ['cancelled'],
        );
        assert.strictEqual(rig.restored, 1);
        assert.deepEqual(rig.released, []);
        assert.false(find('#source')!.hasAttribute('data-drag-source'));
      });

      test('Escape cancels', async function (assert) {
        await setup();
        await lift();
        await over(500, 175);
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        await done();
        assert.deepEqual(
          rig.outcomes.map((o) => o.kind),
          ['cancelled'],
        );
        assert.strictEqual(rig.restored, 1);
      });

      test('a target that refuses is no target', async function (assert) {
        await setup({ accepts: () => null });
        await lift();
        pointer('pointermove', 500, 175);
        await waitUntil(() => rig.accepted.length > 0, { timeout: 2000 });
        pointer('pointerup', 500, 175);
        await done();
        assert.deepEqual(
          rig.outcomes.map((o) => o.kind),
          ['cancelled'],
        );
        assert.false(find('#shelf')!.hasAttribute('data-drag-over'));
      });

      test('an effect the source does not permit is refused', async function (assert) {
        await setup({ accepts: () => 'link' });
        await lift();
        pointer('pointermove', 500, 175);
        await waitUntil(() => rig.accepted.length > 0, { timeout: 2000 });
        pointer('pointerup', 500, 175);
        await done();
        assert.deepEqual(
          rig.outcomes.map((o) => o.kind),
          ['cancelled'],
        );
      });

      test('a target that fails to adopt sends it home', async function (assert) {
        await setup({
          adopt: () => {
            throw new Error('no room');
          },
        });
        await lift();
        await over(500, 175);
        pointer('pointerup', 500, 175);
        await done();
        assert.deepEqual(
          rig.outcomes.map((o) => o.kind),
          ['cancelled'],
        );
        assert.strictEqual(rig.restored, 1);
      });

      if (mode === 'loopback') {
        test('nothing live crosses: a record that cannot be cloned never lifts', async function (assert) {
          await setup({
            carried: {
              effects: ['move'],
              items: [
                { id: 'card-1', realm: (() => 'live') as unknown as string },
              ],
              kind: 'card',
            },
          });
          press(find('#source')!, 60, 110);
          pointer('pointermove', 80, 120);
          await waitUntil(() => rig.restored === 1, { timeout: 2000 });
          assert.strictEqual(
            rig.lifted,
            0,
            'the port refused the function, so nothing lifted',
          );
          assert.false(rig.drag.ghost.showing);
          assert.deepEqual(rig.outcomes, [], 'the broker never heard of it');
        });
      }
    },
  );
}

module('Integration | choreo | drag deadlines', function (hooks) {
  setupRenderingTest(hooks);
  setupFixtureViewport(hooks);

  test('a ghost layer that never answers fails the lift by its deadline, and the source restores', async function (assert) {
    let outcomes: Outcome[] = [];
    let broker = new DragBroker({
      deadline: 50,
      onOutcome: (o) => outcomes.push(o),
    });
    // a ghost end that hears nothing
    broker.connectGhost(new DragLink(true, () => undefined));
    let [toSurface, surfaceEnd] = directLinks();
    broker.connectSurface('board', toSurface, () => ({
      h: 660,
      w: 1000,
      x: 0,
      y: 0,
    }));
    const client = new DragClient(surfaceEnd);
    let restored = 0;
    const carried: Carrying = {
      effects: ['move'],
      items: [{ id: 'a' }],
      kind: 'card',
    };
    const onRestore = () => restored++;
    await render(
      <template>
        <div
          id='source'
          style={{SOURCE}}
          {{client.source carried=carried onRestore=onRestore}}
        ></div>
      </template>,
    );
    press(find('#source')!, 60, 110);
    pointer('pointermove', 80, 120);
    await waitUntil(() => restored === 1, { timeout: 2000 });
    assert.strictEqual(restored, 1, 'restored once the deadline passed');
    assert.false(
      find('#source')!.hasAttribute('data-drag-source'),
      'never marked held',
    );
    assert.strictEqual(broker.active, null, 'the broker is idle again');
    pointer('pointerup', 80, 120);
    // the layer is never used, but the type is part of the composition's surface
    assert.ok(GhostLayer);
  });
});

module('Integration | choreo | ghost send', function (hooks) {
  setupRenderingTest(hooks);
  setupFixtureViewport(hooks);

  test('a sent copy is drawn at once, apart from a lift, and gone once it has arrived', async function (assert) {
    const drag = composeDrag({ onOutcome: () => undefined });
    await render(
      <template>
        <div id='source' style={{SOURCE}}>Barolo</div>
        <div id='ghost' {{drag.ghost.host}}></div>
      </template>,
    );
    let sent = drag.ghost.send(
      find('#source')!,
      { h: 60, w: 100, x: 50, y: 100 },
      { h: 20, w: 20, x: 500, y: 40 },
      { peel: 20, travel: 60 },
    );
    let face = find('#ghost [data-ghost]') as HTMLElement | null;
    assert.ok(face, 'a face is drawn at once');
    assert.true(face!.hasAttribute('data-sent'), 'marked as sent, not lifted');
    assert.strictEqual(
      face!.textContent?.trim(),
      'Barolo',
      'a copy of the element',
    );
    assert.ok(find('#source'), 'the element stays where it is');
    await sent;
    assert.false(drag.ghost.showing, 'arrived, the layer is empty');
  });

  test('a throw arcs over the line, shrinks whole into the target, and fades going in', function (assert) {
    let a = { h: 60, w: 100, x: 50, y: 100 };
    let b = { h: 20, w: 20, x: 500, y: 40 };
    let frames = throwFrames(a, b, { arc: 50, radius: 8 });
    let at = (f: Keyframe) =>
      String(f['transform'])
        .match(/-?[\d.]+/g)!
        .map(Number);
    let [x0, y0, k0] = at(frames[0]!);
    let [x1, y1, k1] = at(frames[frames.length - 1]!);
    assert.deepEqual([x0, y0, k0], [50, 100, 1], 'it leaves from the element');
    assert.strictEqual(k1, 0.2, 'one scale for both axes: the target’s fit');
    assert.deepEqual([x1, y1], [500, 44], 'centred in the target');
    let top = Math.min(...frames.map((f) => at(f)[1]!));
    assert.true(top < 40, 'it rises above both ends: an arc');
    assert.strictEqual(frames[0]!['opacity'], 1);
    assert.strictEqual(frames[frames.length - 1]!['opacity'], 0, 'gone into it');
    assert.strictEqual(
      frames[frames.length - 1]!['borderRadius'],
      '50px',
      'its corner rounds to the target’s circle',
    );
  });
});

module('Unit | choreo | ghost face', function () {
  const html = (f: DocumentFragment) => {
    let d = document.createElement('div');
    d.append(f);
    return d.innerHTML;
  };

  test('a face keeps structure, classes, styles and images', function (assert) {
    let out = html(
      sanitizeFace(
        '<div class="card" style="color: red"><img src="https://x.test/a.png" alt="a"><img src="data:image/png;base64,AAAA"><b>Title</b></div>',
      ),
    );
    assert.true(out.includes('class="card"'));
    assert.true(out.includes('style="color: red"'));
    assert.true(out.includes('src="https://x.test/a.png"'));
    assert.true(out.includes('src="data:image/png;base64,AAAA"'));
    assert.true(out.includes('<b>Title</b>'));
  });

  test('a face loses scripts, frames, handlers and URLs that run code', function (assert) {
    let out = html(
      sanitizeFace(
        '<div onclick="steal()"><script>steal()</script><iframe src="https://x.test"></iframe>' +
          '<img src="x" onerror="steal()"><a href="javascript:steal()">a</a>' +
          '<img src="javascript:steal()"><span style="background:url(https://x.test/t)">s</span>' +
          '<svg><a xlink:href="javascript:steal()"><text>t</text></a></svg><style>body{}</style></div>',
      ),
    );
    assert.false(
      /steal|script|iframe|onerror|onclick|javascript|url\(|<style/i.test(out),
      out,
    );
    assert.true(out.includes('<a>a</a>'), 'the link stays, without its href');
  });
});
