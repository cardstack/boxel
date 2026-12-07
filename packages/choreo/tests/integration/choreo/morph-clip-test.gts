import { morphTo } from '@cardstack/choreo/morph';
import { render } from '@ember/test-helpers';
import { setupRenderingTest } from 'ember-qunit';
import { module, test } from 'qunit';

const BUTTON = { x: 10, y: 10, width: 32, height: 32, radius: 8 };
const SCREEN = { x: 0, y: 0, width: 400, height: 300, radius: 0 };

/** every property an animation on it plays */
function played(el: HTMLElement): string[] {
  let props = new Set<string>();
  for (let a of el.getAnimations()) {
    for (let frame of (a.effect as KeyframeEffect).getKeyframes()) {
      for (let key of Object.keys(frame)) {
        if (
          !['offset', 'easing', 'composite', 'computedOffset'].includes(key)
        ) {
          props.add(key);
        }
      }
    }
  }
  return [...props].sort();
}

module('Integration | choreo | morph by clip', function (hooks) {
  setupRenderingTest(hooks);

  test('via clip, a box grows and folds by its clip window alone, laid out once, and lands at its own box', async function (assert) {
    await render(
      <template>
        <div data-test-glass></div>
      </template>,
    );
    let el = document.querySelector<HTMLElement>('[data-test-glass]')!;
    morphTo(el, BUTTON, { via: 'clip' });

    let grow = morphTo(el, { ...SCREEN, fill: '#000' }, { via: 'clip' })!;
    assert.deepEqual(
      played(el),
      ['backgroundColor', 'clipPath'],
      'growing plays its window and its fill, no box',
    );
    assert.strictEqual(
      el.style.width,
      '400px',
      'laid out once, at the box it grows to',
    );
    grow.pause();
    grow.currentTime = 0;
    assert.strictEqual(
      el.offsetWidth,
      400,
      'its layout holds through the flight',
    );
    grow.finish();
    await grow.finished;

    let fold = morphTo(el, BUTTON, { via: 'clip' })!;
    assert.deepEqual(played(el), ['backgroundColor', 'clipPath']);
    assert.strictEqual(
      el.style.width,
      '400px',
      'folding, it stays laid out at the larger box',
    );
    fold.finish();
    await fold.finished;
    await Promise.resolve();
    assert.deepEqual(
      [el.style.left, el.style.width, el.style.borderRadius, el.style.clipPath],
      ['10px', '32px', '8px', ''],
      'landed, it is laid out at its own box, unclipped',
    );
  });

  test('with a scale, a box only shown or not plays transform and opacity alone', async function (assert) {
    await render(
      <template>
        <div data-test-page></div>
      </template>,
    );
    let el = document.querySelector<HTMLElement>('[data-test-page]')!;
    morphTo(el, { ...SCREEN, opacity: 0 }, { scale: 0.94 });
    morphTo(el, { ...SCREEN, opacity: 1 }, { scale: 0.94 });
    assert.deepEqual(played(el), ['opacity', 'transform']);
    let frames = (
      el.getAnimations()[0]!.effect as KeyframeEffect
    ).getKeyframes();
    assert.strictEqual(
      frames[0]!.transform,
      'scale(0.94)',
      'it arrives from its scale',
    );
  });
});
