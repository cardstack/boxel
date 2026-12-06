/**
 * Measuring in stage space (docs/adr/011-measure-plane-motion-in-stage-space.md).
 *
 * A plane host carries a 3D transform — the camera pulling a stack of planes
 * apart — and a region inside it must still measure, match and move as if the
 * planes were stacked flat. The region gets that through `@space`: every box
 * it reads is read inside `space.read`, which lays the planes out flat for
 * the call. The law: under any tilt, a move pins exactly where the sprite
 * stood and a far match pins the receiver exactly where the sender stood, in
 * stage space, and both land clean.
 */
import { Choreo, type MeasureSpace } from '@cardstack/choreo';
import {
  orphanCount,
  setupChoreo,
  strandedTransforms,
} from '@cardstack/choreo/test-support';
import { find, render, rerender } from '@ember/test-helpers';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { setupRenderingTest } from 'ember-qunit';
import { motion } from 'glimmer-motion';
import { animationsSettled } from 'glimmer-motion/test-support';
import { module, test } from 'qunit';

import { setupFixtureViewport } from '../../helpers/layout-fixture';

/** a stage of planes: `read` lays every plane host flat for the call */
class FlatStage implements MeasureSpace {
  hosts = new Set<HTMLElement>();
  read<T>(fn: () => T): T {
    let saved = [...this.hosts].map((h) => [h, h.style.transform] as const);
    for (let [h] of saved) {
      h.style.transform = 'none';
    }
    try {
      return fn();
    } finally {
      for (let [h, t] of saved) {
        h.style.transform = t;
      }
    }
  }
  /** the box an element has in stage space */
  rectOf(sel: string) {
    let b = this.read(() => (find(sel) as HTMLElement).getBoundingClientRect());
    return { h: b.height, w: b.width, x: b.x, y: b.y };
  }
}

const near = (a: { h: number; w: number; x: number; y: number }, b: typeof a) =>
  Math.abs(a.x - b.x) < 1 &&
  Math.abs(a.y - b.y) < 1 &&
  Math.abs(a.w - b.w) < 1 &&
  Math.abs(a.h - b.h) < 1;

const show = (r: { h: number; w: number; x: number; y: number }) =>
  `(${r.x.toFixed(1)}, ${r.y.toFixed(1)}, ${r.w.toFixed(1)}×${r.h.toFixed(1)})`;

interface Seize {
  Args: { seize?: (self: unknown) => void };
}

/**
 * Stranded transforms inside the regions. A plane host's own tilt is the
 * camera, held on purpose, so the check stops at each region's root.
 */
const stranded = () =>
  [
    ...document.querySelectorAll<HTMLElement>('[data-plane] [data-choreo]'),
  ].flatMap((region) => strandedTransforms(region));

const PLANE =
  'position:absolute;inset:0;width:600px;height:400px;transform-origin:300px 200px';

module('Integration | choreo | stage space', function (hooks) {
  setupRenderingTest(hooks);
  setupFixtureViewport(hooks);
  setupChoreo(hooks);

  test('a move inside a tilted plane pins and lands in stage space', async function (assert) {
    const stage = new FlatStage();
    class App extends Component<Seize> {
      @tracked right = false;
      constructor(owner: unknown, args: Seize['Args']) {
        super(owner as never, args as never);
        args.seize?.(this);
      }
      plane = (el: HTMLElement) => stage.hosts.add(el);
      get left() {
        return this.right ? 380 : 40;
      }
      <template>
        <div
          style='position:relative;width:600px;height:400px;perspective:1200px'
        >
          <div
            data-plane
            style='{{PLANE}};transform:rotateX(50deg) rotateZ(-30deg)'
            {{registerHost this.plane}}
          >
            <Choreo @space={{stage}} style='position:absolute;inset:0' as |c|>
              <div
                data-piece
                style='position:absolute;top:60px;left:{{this.left}}px;width:120px;height:80px;background:#0af'
                {{motion id='piece' role='piece'}}
              ></div>
              <c.Move @of={{c.moved 'piece'}} @duration={{0.2}} />
            </Choreo>
          </div>
        </div>
      </template>
    }
    let app: App | undefined;
    const seize = (self: unknown) => (app = self as App);
    await render(<template><App @seize={{seize}} /></template>);
    await animationsSettled();

    let before = stage.rectOf('[data-piece]');
    app!.right = true;
    // the pin is read the instant the run starts, before a frame has played
    await rerender();
    let pinned = stage.rectOf('[data-piece]');
    assert.true(
      near(pinned, before),
      `pins where it stood in stage space: before ${show(before)}, pinned ${show(pinned)}`,
    );

    await animationsSettled();
    let landed = stage.rectOf('[data-piece]');
    assert.true(
      Math.abs(landed.x - (before.x + 340)) < 1 &&
        Math.abs(landed.y - before.y) < 1,
      `lands at its new layout box: ${show(landed)}`,
    );
    assert.deepEqual(stranded(), [], 'no stranded transform');
    assert.strictEqual(orphanCount(), 0, 'no orphans');
  });

  test('a far match between planes at different depths pins the receiver where the sender stood', async function (assert) {
    const stage = new FlatStage();
    class App extends Component<Seize> {
      @tracked home = true;
      constructor(owner: unknown, args: Seize['Args']) {
        super(owner as never, args as never);
        args.seize?.(this);
      }
      plane = (el: HTMLElement) => stage.hosts.add(el);
      <template>
        <div
          style='position:relative;width:600px;height:400px;perspective:1200px'
        >
          <div
            data-plane='a'
            style='{{PLANE}};transform:rotateX(50deg) rotateZ(-30deg) translateZ(-120px)'
            {{registerHost this.plane}}
          >
            <Choreo @space={{stage}} style='position:absolute;inset:0' as |a|>
              {{#if this.home}}
                <div
                  data-piece='a'
                  style='position:absolute;top:60px;left:40px;width:120px;height:80px;background:#0af'
                  {{motion id='piece' role='piece'}}
                ></div>
              {{/if}}
              <a.Tween
                @of={{a.removed 'piece'}}
                @opacity={{0}}
                @duration={{0.05}}
              />
            </Choreo>
          </div>
          <div
            data-plane='b'
            style='{{PLANE}};transform:rotateX(50deg) rotateZ(-30deg) translateZ(160px)'
            {{registerHost this.plane}}
          >
            <Choreo @space={{stage}} style='position:absolute;inset:0' as |b|>
              <div
                style='position:absolute;top:360px;left:560px;width:10px;height:10px'
                {{motion id='b-anchor' role='anchor'}}
              ></div>
              {{#unless this.home}}
                <div
                  data-piece='b'
                  style='position:absolute;top:220px;left:380px;width:120px;height:80px;background:#fa0'
                  {{motion id='piece' role='piece'}}
                ></div>
              {{/unless}}
              <b.Move @of={{b.received 'piece'}} @duration={{0.2}} />
            </Choreo>
          </div>
        </div>
      </template>
    }
    let app: App | undefined;
    const seize = (self: unknown) => (app = self as App);
    await render(<template><App @seize={{seize}} /></template>);
    await animationsSettled();

    let sent = stage.rectOf('[data-piece="a"]');
    app!.home = false;
    await rerender();
    let pinned = stage.rectOf('[data-piece="b"]');
    assert.true(
      near(pinned, sent),
      `the receiver pins where the sender stood in stage space: sent ${show(sent)}, pinned ${show(pinned)}`,
    );

    await animationsSettled();
    let landed = stage.rectOf('[data-piece="b"]');
    assert.true(
      Math.abs(landed.x - (sent.x + 340)) < 1 &&
        Math.abs(landed.y - (sent.y + 160)) < 1,
      `the receiver lands at its own layout box: ${show(landed)}`,
    );
    assert.deepEqual(stranded(), [], 'no stranded transform');
    assert.strictEqual(orphanCount(), 0, 'no orphans');
  });
});

import { modifier } from 'ember-modifier';

const registerHost = modifier(
  (el: HTMLElement, [register]: [(el: HTMLElement) => unknown]) => {
    register(el);
  },
);
