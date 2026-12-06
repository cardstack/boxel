/**
 * A copy stands in for its source on every frame (ADR 007 §1.7), so it
 * draws from nothing of the source's. Two ways a clone does: its SVG ids
 * are the source's, and a `url(#…)` reference resolves to the first element
 * in the document with that id, which is the source's (hidden behind the
 * copy, its clip path clips everything away); and a root frozen with the
 * colour `currentcolor` resolved to hands that colour down as a text fill,
 * so text a rule colours differently below is filled with the root's
 * colour instead.
 */
import { copyOf, ownIds, stillOf } from '@cardstack/choreo/copy';
import { render } from '@ember/test-helpers';
import { setupRenderingTest } from 'ember-qunit';
import { module, test } from 'qunit';

import { setupFixtureViewport } from '../../helpers/layout-fixture';

const FILLER = Array.from({ length: 160 }, (_, i) => i);

module('Integration | choreo | copies', function (hooks) {
  setupRenderingTest(hooks);
  setupFixtureViewport(hooks);

  hooks.beforeEach(async function () {
    await render(
      <template>
        <div class='source'>
          <span class='pill'>red</span>
          {{! more elements than a still freezes, as a card full of tiles
            has: what is past the budget inherits from the root }}
          {{#each FILLER}}<i></i>{{/each}}
          <svg width='40' height='40'>
            <defs>
              <clipPath id='bowl'><rect width='40' height='20' /></clipPath>
            </defs>
            <rect
              class='liquid'
              width='40'
              height='40'
              clip-path='url(#bowl)'
            />
            <use href='#bowl' />
          </svg>
        </div>
        <style>
          .source {
            color: rgb(20, 20, 20);
          }
          .source .pill {
            color: rgb(230, 220, 200);
          }
        </style>
      </template>,
    );
  });

  // a still names its ids when a pass takes it to mount (takeStill), not at
  // the press: most are never taken
  const takenStill = (s: HTMLElement) => {
    const still = stillOf(s);
    ownIds(still);
    return still;
  };
  for (const [name, take] of [
    ['a still', takenStill],
    ['a copy', (s: HTMLElement) => copyOf(s)],
  ] as const) {
    test(`${name} draws its clip paths from its own, not the source's`, function (assert) {
      const source = document.querySelector<HTMLElement>('.source')!;
      const copy = take(source);
      document.querySelector('#ember-testing')!.append(copy);
      source.style.visibility = 'hidden';
      const clip = copy.querySelector('clipPath')!;
      assert.notStrictEqual(clip.id, 'bowl', 'the copy names its clip path');
      assert.strictEqual(
        document.querySelectorAll(`[id="${clip.id}"]`).length,
        1,
        'with a name no other element has',
      );
      const liquid = copy.querySelector('.liquid')!;
      assert.strictEqual(liquid.getAttribute('clip-path'), `url(#${clip.id})`);
      assert.true(
        getComputedStyle(liquid).clipPath.includes(clip.id),
        `its frozen style clips to its own too (${getComputedStyle(liquid).clipPath})`,
      );
      assert.strictEqual(
        copy.querySelector('use')!.getAttribute('href'),
        `#${clip.id}`,
      );
      copy.remove();
    });

    test(`${name}'s text below its root keeps its own colour`, function (assert) {
      const source = document.querySelector<HTMLElement>('.source')!;
      const copy = take(source);
      document.querySelector('#ember-testing')!.append(copy);
      const pill = getComputedStyle(copy.querySelector('.pill')!);
      assert.strictEqual(pill.color, 'rgb(230, 220, 200)');
      assert.strictEqual(
        pill.webkitTextFillColor,
        pill.color,
        'its text is filled with its colour, not the root’s',
      );
      copy.remove();
    });
  }
});
