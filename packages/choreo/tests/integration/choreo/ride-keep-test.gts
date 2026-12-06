/**
 * ADR 018 §1.4, last rule: a pass that changes nothing but what is inside
 * something in flight keeps the flight. Keeping it must be invisible, and
 * the only way a keep is invisible on every frame is that it touches no
 * animation: the run is never put at rest to measure, and never stood back
 * up. A card loading its content renders many times while it opens, and
 * every one of those keeps is a frame that would show whatever the
 * standing-up got wrong.
 */
import { Choreo, type ChoreoRun } from '@cardstack/choreo';
import {
  nextRun,
  orphanCount,
  runOf,
  setupChoreo,
} from '@cardstack/choreo/test-support';
import { array } from '@ember/helper';
import { render, rerender, settled } from '@ember/test-helpers';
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

/** slow enough that the card is still well short of its landing after a few frames */
const SLOW = { damping: 26, stiffness: 60 };

class Stage extends Component<{ Args: { seize: (self: Stage) => void } }> {
  @tracked left = 0;
  /** content arriving inside the card */
  @tracked loaded = false;
  /** the card's face re-created in place: a new element, the same identity */
  @tracked faceKey = 0;
  /** the face grows: what is inside the card reflows */
  @tracked tall = false;
  /** a neighbour outside the card, re-placed */
  @tracked neighbourTop = 200;
  /** something arriving outside the card */
  @tracked extra = false;
  constructor(owner: unknown, args: { seize: (self: Stage) => void }) {
    super(owner as never, args as never);
    args.seize(this);
  }
  get cardStyle() {
    return `position:absolute;top:0;left:${this.left}px;width:200px;height:120px`;
  }
  get neighbourStyle() {
    return `position:absolute;top:${this.neighbourTop}px;left:0;width:100px;height:40px`;
  }
  <template>
    <Choreo
      class='ride-stage'
      style='position:relative;width:600px;height:300px'
      as |c|
    >
      <div
        class='card'
        style={{this.cardStyle}}
        {{motion id='card' role='card'}}
      >
        {{#each (array this.faceKey) key='@identity'}}
          <div
            class='face {{if this.tall "is-tall"}}'
            {{motion id='face' role='face'}}
          >face</div>
        {{/each}}
        {{#if this.loaded}}
          <div class='content' {{motion id='content' role='content'}}></div>
        {{/if}}
      </div>
      <div
        class='neighbour'
        style={{this.neighbourStyle}}
        {{motion id='neighbour' role='neighbour'}}
      ></div>
      {{#if this.extra}}
        <div class='extra' {{motion id='extra' role='extra'}}></div>
      {{/if}}
      <c.Move @of={{c.moved}} @spring={{SLOW}} />
      <c.Tween
        @of={{c.inserted 'content'}}
        @opacity={{array 0 1}}
        @duration={{0.2}}
      />
    </Choreo>
    <style>
      .ride-stage .face {
        margin-top: 24px;
        height: 60px;
      }
      .ride-stage .face.is-tall {
        height: 80px;
      }
      .ride-stage .content,
      .ride-stage .extra {
        height: 20px;
      }
    </style>
  </template>
}

const cardX = (root: Element) =>
  document.querySelector('.card')!.getBoundingClientRect().x -
  root.getBoundingClientRect().x;

/** count the run's releases from here on: a kept run has none */
function watch(run: ChoreoRun) {
  const counts = { released: 0 };
  const release = run.releaseForMeasure.bind(run);
  run.releaseForMeasure = () => {
    counts.released++;
    release();
  };
  return counts;
}

async function flyCard() {
  await render(<template><Stage @seize={{seize}} /></template>);
  const root = document.querySelector<HTMLElement>('.ride-stage')!;
  const run = (await nextRun(root, () => {
    stage!.left = 300;
  }))!;
  for (let i = 0; i < 6; i++) {
    await nextFrame();
  }
  return { root, run };
}

module('Integration | choreo | ride keep (ADR 018 §1.4)', function (hooks) {
  setupRenderingTest(hooks);
  setupFixtureViewport(hooks);
  setupChoreo(hooks);

  test('content arriving inside a flying card keeps the run without touching it', async function (assert) {
    const { root, run } = await flyCard();
    const before = cardX(root);
    assert.true(before > 0 && before < 300, `mid-flight (${before})`);
    const counts = watch(run);
    stage!.loaded = true;
    await rerender();
    assert.strictEqual(runOf(root), run, 'the run is kept');
    assert.deepEqual(counts, { released: 0 }, 'never put at rest');
    const after = cardX(root);
    assert.true(
      after >= before && after < 299,
      `the card flies on (${after}, was ${before})`,
    );
    await nextFrame();
    await nextFrame();
    const later = cardX(root);
    assert.true(later > after, `and on (${later})`);
    assert.ok(document.querySelector('.content'), 'the content is there');
    await settled();
    await animationsSettled();
    assert.strictEqual(
      Math.round(cardX(root)),
      300,
      'and the card lands where it was going',
    );
  });

  test('a face re-created inside a flying card: the old one leaves with no flight of its own, the run untouched', async function (assert) {
    const { root, run } = await flyCard();
    const counts = watch(run);
    stage!.faceKey++;
    await rerender();
    assert.strictEqual(runOf(root), run, 'the run is kept');
    assert.deepEqual(counts, { released: 0 });
    assert.strictEqual(
      document.querySelectorAll('.face').length,
      1,
      'one face: the old one is gone',
    );
    assert.strictEqual(orphanCount(root), 0, 'and not kept aloft');
    await settled();
    await animationsSettled();
    assert.strictEqual(orphanCount(root), 0);
  });

  test('what is inside the flyer reflowing keeps the run without touching it', async function (assert) {
    const { root, run } = await flyCard();
    const counts = watch(run);
    stage!.tall = true;
    await rerender();
    assert.strictEqual(runOf(root), run);
    assert.deepEqual(counts, { released: 0 });
    await settled();
    await animationsSettled();
  });

  test('a neighbour re-placed around the flyer is a real move: the run is replaced', async function (assert) {
    const { root, run } = await flyCard();
    stage!.neighbourTop = 240;
    await rerender();
    const replaced = runOf(root);
    assert.ok(replaced, 'a run plays');
    assert.notStrictEqual(replaced, run, 'and it is a new one');
    await settled();
    await animationsSettled();
    assert.strictEqual(
      Math.round(cardX(root)),
      300,
      'the card still lands where it was going',
    );
    assert.strictEqual(
      Math.round(
        document.querySelector('.neighbour')!.getBoundingClientRect().y -
          root.getBoundingClientRect().y,
      ),
      240,
      'and the neighbour where it was put',
    );
  });

  test('an arrival outside the flyer takes the full pass', async function (assert) {
    const { root, run } = await flyCard();
    const counts = watch(run);
    stage!.extra = true;
    await rerender();
    assert.true(
      counts.released > 0 || runOf(root) !== run,
      'the pass measured the change',
    );
    await settled();
    await animationsSettled();
    assert.strictEqual(Math.round(cardX(root)), 300);
  });
});
