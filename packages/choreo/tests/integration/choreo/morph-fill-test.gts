import { morphTo } from '@cardstack/choreo/morph';
import { render } from '@ember/test-helpers';
import { setupRenderingTest } from 'ember-qunit';
import { module, test } from 'qunit';

const BUTTON = { x: 0, y: 0, width: 32, height: 32, radius: 8 };
const SCREEN = { x: 0, y: 0, width: 400, height: 300, radius: 0 };

/** a colour's alpha, as the computed style writes it */
function alpha(color: string): number {
  let slash = color.match(/\/\s*([\d.]+)\)/);
  if (slash) {
    return Number(slash[1]);
  }
  let rgba = color.match(/rgba\([^)]*,\s*([\d.]+)\)/);
  return rgba ? Number(rgba[1]) : 1;
}

module('Integration | choreo | morph fill', function (hooks) {
  setupRenderingTest(hooks);

  test('a fill plays on the box’s spring: faint well into the flight, thick late, and clear early on the way back', async function (assert) {
    await render(
      <template>
        {{! its colour comes from a stylesheet, as a glass's does }}
        <style>
          [data-test-glass] {
            background-color: rgb(255 255 255 / 40%);
          }
        </style>
        <div data-test-glass></div>
      </template>,
    );
    let el = document.querySelector<HTMLElement>('[data-test-glass]')!;
    morphTo(el, BUTTON);
    let grow = morphTo(el, { ...SCREEN, fill: '#000' })!;
    grow.pause();
    let end = Number(grow.effect!.getComputedTiming().endTime);
    let at = (a: Animation, f: number) => {
      a.currentTime = end * f;
      return getComputedStyle(el);
    };

    assert.strictEqual(
      alpha(at(grow, 0).backgroundColor),
      0.4,
      'it starts at its stylesheet’s colour',
    );
    let early = at(grow, 0.08);
    assert.true(
      parseFloat(early.width) > 32,
      'the box is already growing early',
    );
    assert.true(
      alpha(early.backgroundColor) < 0.4,
      `while its colour is still faint (${early.backgroundColor})`,
    );
    assert.strictEqual(
      at(grow, 1).backgroundColor,
      'rgb(0, 0, 0)',
      'it lands opaque black',
    );
    grow.finish();
    assert.strictEqual(
      el.style.backgroundColor,
      'rgb(0, 0, 0)',
      'its own style holds the fill',
    );

    let fold = morphTo(el, BUTTON)!;
    fold.pause();
    let leaving = at(fold, 0.2);
    assert.true(
      alpha(leaving.backgroundColor) < 0.8,
      `folding, the black clears early (${leaving.backgroundColor})`,
    );
    assert.true(parseFloat(leaving.width) > 32, 'while the box is still large');
    fold.finish();
    assert.strictEqual(
      el.style.backgroundColor,
      '',
      'landed, it wears its stylesheet’s colour again',
    );
    assert.strictEqual(
      alpha(getComputedStyle(el).backgroundColor),
      0.4,
      'that colour',
    );
  });
});
