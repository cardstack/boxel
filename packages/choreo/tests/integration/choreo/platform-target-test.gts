/**
 * ADR 007 §1.4: playback runs in the browser's native mechanisms. A cue's
 * target (a move's travel and scale, a tween's opacity) plays as platform
 * animations baked from its spring or curve, like a flight's path, so a
 * blocked main thread delays nothing the compositor owns; and the values
 * land exactly where the cue said when the run ends.
 */
import { Choreo } from '@cardstack/choreo';
import { nextRun, setupChoreo } from '@cardstack/choreo/test-support';
import { array } from '@ember/helper';
import { render, settled } from '@ember/test-helpers';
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

const SLOW = { damping: 26, stiffness: 60 };

class Stage extends Component<{ Args: { seize: (self: Stage) => void } }> {
  @tracked left = 0;
  @tracked top = 0;
  @tracked width = 200;
  @tracked shown = true;
  constructor(owner: unknown, args: { seize: (self: Stage) => void }) {
    super(owner as never, args as never);
    args.seize(this);
  }
  get cardStyle() {
    return `position:absolute;top:${this.top}px;left:${this.left}px;width:${this.width}px;height:120px`;
  }
  <template>
    <Choreo
      class='platform-stage'
      style='position:relative;width:600px;height:300px'
      as |c|
    >
      <div
        class='card'
        style={{this.cardStyle}}
        {{motion id='card' role='card'}}
      ></div>
      {{#if this.shown}}
        <div class='note' {{motion id='note' role='note'}}></div>
      {{/if}}
      <c.Move @of={{c.moved 'card'}} @size='clip' @spring={{SLOW}} />
      <c.Tween
        @of={{c.removed 'note'}}
        @y={{array 0 18}}
        @opacity={{0}}
        @duration={{0.6}}
        @ease='linear'
      />
    </Choreo>
    <style>
      .platform-stage .note {
        position: absolute;
        top: 150px;
        left: 0;
        width: 100px;
        height: 40px;
      }
    </style>
  </template>
}

const animated = (el: Element, property: string) =>
  el
    .getAnimations()
    .filter((a) =>
      (a.effect as KeyframeEffect).getKeyframes().some((k) => property in k),
    );

const cardX = (root: Element) =>
  document.querySelector('.card')!.getBoundingClientRect().x -
  root.getBoundingClientRect().x;

module(
  'Integration | choreo | a target plays on the platform (ADR 007 §1.4)',
  function (hooks) {
    setupRenderingTest(hooks);
    setupFixtureViewport(hooks);
    setupChoreo(hooks);

    test('a move travels as one transform animation, and lands exactly', async function (assert) {
      await render(<template><Stage @seize={{seize}} /></template>);
      const root = document.querySelector<HTMLElement>('.platform-stage')!;
      await nextRun(root, () => {
        stage!.left = 300;
      });
      // a platform animation paints its start on its first frame
      await nextFrame();
      await nextFrame();
      const card = document.querySelector('.card')!;
      const transforms = animated(card, 'transform');
      assert.strictEqual(
        transforms.length,
        1,
        'the travel is one running platform animation',
      );
      assert.strictEqual(transforms[0]!.playState, 'running');
      const x = cardX(root);
      assert.true(x > 0 && x < 300, `mid-flight (${x})`);
      await settled();
      await animationsSettled();
      assert.strictEqual(card.getAnimations().length, 0, 'none at rest');
      assert.strictEqual(Math.round(cardX(root)), 300, 'landed');
      assert.strictEqual(
        getComputedStyle(card).transform,
        'none',
        'with nothing left on it',
      );
    });

    test('a move whose parts spring over different distances still travels as one transform animation', async function (assert) {
      await render(<template><Stage @seize={{seize}} /></template>);
      const root = document.querySelector<HTMLElement>('.platform-stage')!;
      // a spring is baked on each part's own distance, so x and y ease
      // apart, and are sampled onto one clock
      await nextRun(root, () => {
        stage!.left = 300;
        stage!.top = 40;
      });
      await nextFrame();
      await nextFrame();
      const card = document.querySelector('.card')!;
      const transforms = animated(card, 'transform');
      assert.strictEqual(transforms.length, 1, 'one platform animation');
      assert.strictEqual(transforms[0]!.playState, 'running');
      await settled();
      await animationsSettled();
      const box = card.getBoundingClientRect();
      const at = root.getBoundingClientRect();
      assert.strictEqual(Math.round(box.x - at.x), 300, 'landed across');
      assert.strictEqual(Math.round(box.y - at.y), 40, 'and down');
    });

    test('a leaver fades and drops as platform animations, from where it stood', async function (assert) {
      await render(<template><Stage @seize={{seize}} /></template>);
      const root = document.querySelector<HTMLElement>('.platform-stage')!;
      await nextRun(root, () => {
        stage!.shown = false;
      });
      await nextFrame();
      const note = document.querySelector('.note')!;
      assert.strictEqual(animated(note, 'opacity').length, 1, 'the fade');
      assert.strictEqual(animated(note, 'transform').length, 1, 'the drop');
      const opacity = animated(note, 'opacity')[0]!.effect as KeyframeEffect;
      assert.deepEqual(
        opacity.getKeyframes().map((k) => k['opacity']),
        ['1', '0'],
        'from where it stood to the target',
      );
      for (let i = 0; i < 12; i++) {
        await nextFrame();
      }
      const mid = Number(getComputedStyle(note).opacity);
      assert.true(
        mid > 0 && mid < 0.9,
        `mid-leave it is part way faded (${mid})`,
      );
      await settled();
      await animationsSettled();
      assert.notOk(document.querySelector('.note'), 'and it is gone');
    });

    test('a card widening through its window plays the window as a platform animation', async function (assert) {
      await render(<template><Stage @seize={{seize}} /></template>);
      const root = document.querySelector<HTMLElement>('.platform-stage')!;
      // widening as it moves, as a card stepping forward under a closing
      // card does: its window opens from the old width to the new
      await nextRun(root, () => {
        stage!.left = 100;
        stage!.width = 360;
      });
      for (let i = 0; i < 6; i++) {
        await nextFrame();
      }
      const card = document.querySelector<HTMLElement>('.card')!;
      const clips = animated(card, 'clipPath');
      assert.strictEqual(
        clips.length,
        1,
        'the window is one platform animation',
      );
      // the window stands part way open: neither the closed start the run
      // pinned inline nor the open end. A keyframe naming its property by
      // its dashed name animates nothing, and the card shows whole at once
      const clip = getComputedStyle(card).clipPath;
      const right = /inset\(0px ([\d.]+)px/.exec(clip);
      assert.true(
        right !== null && Number(right[1]) > 1 && Number(right[1]) < 159,
        `mid-flight the window is part way open (${clip})`,
      );
      await settled();
      await animationsSettled();
      assert.strictEqual(card.getAnimations().length, 0, 'none at rest');
      assert.strictEqual(
        Math.round(card.getBoundingClientRect().width),
        360,
        'and the card stands at its full width',
      );
    });

    test('a move interrupted carries its speed into the move that replaces it', async function (assert) {
      await render(<template><Stage @seize={{seize}} /></template>);
      const root = document.querySelector<HTMLElement>('.platform-stage')!;
      const first = await nextRun(root, () => {
        stage!.left = 300;
      });
      for (let i = 0; i < 8; i++) {
        await nextFrame();
      }
      const before = cardX(root);
      assert.true(
        before > 20 && before < 280,
        `well into the move (${before})`,
      );
      const second = await nextRun(root, () => {
        stage!.left = 400;
      });
      assert.notStrictEqual(second, first, 'a new run');
      const carried = first!.velocities.get(document.querySelector('.card')!);
      assert.ok(
        carried && (carried.get('x') ?? 0) > 0,
        `the interrupted move handed over its speed (${carried?.get('x')})`,
      );
      await nextFrame();
      await nextFrame();
      const after = cardX(root);
      assert.true(after > before, `and the card keeps going (${after})`);
      await settled();
      await animationsSettled();
      assert.strictEqual(Math.round(cardX(root)), 400);
    });
  },
);
