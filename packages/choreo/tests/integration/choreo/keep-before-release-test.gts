/**
 * ADR 019 §1.3: a pass decides whether it keeps the run before it puts
 * anything in flight at rest, and a kept run is never released. That holds
 * for the regions the first ride keep left to the full pipeline: a run
 * somebody holds, a wired view (`@inView`), and a route region.
 */
import { Choreo, type ChoreoRun } from '@cardstack/choreo';
import {
  nextRun,
  observePasses,
  type PassRecord,
  runOf,
  setupChoreo,
} from '@cardstack/choreo/test-support';
import { array, concat } from '@ember/helper';
import { render, rerender, settled } from '@ember/test-helpers';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { setupRenderingTest } from 'ember-qunit';
import { motion } from 'glimmer-motion';
import { animationsSettled } from 'glimmer-motion/test-support';
import { module, test } from 'qunit';

import { setupFixtureViewport } from '../../helpers/layout-fixture';
import { nextFrame } from '../../helpers/motion';

const SLOW = { damping: 26, stiffness: 60 };

let stage: Stage | undefined;
const seize = (s: Stage) => {
  stage = s;
};

interface Args {
  route?: boolean;
  seize: (self: Stage) => void;
}

/** a card that flies, with content that can arrive inside it */
class Stage extends Component<{ Args: Args }> {
  @tracked left = 0;
  @tracked loaded = false;
  /** the card's resting width: a Move with size writes width while it flies */
  @tracked width = 200;
  constructor(owner: unknown, args: Args) {
    super(owner as never, args as never);
    args.seize(this);
  }
  /** the card's resting size comes from its frame, as a stylesheet gives it */
  get frameStyle() {
    return `position:absolute;top:0;left:${this.left}px;width:${this.width}px;height:120px`;
  }
  <template>
    <Choreo
      class='keep-stage'
      style='position:relative;width:600px;height:300px'
      @route={{@route}}
      as |c|
    >
      <div class='frame' style={{this.frameStyle}}>
        <div
          class='card'
          style='width:100%;height:100%'
          {{motion id='card' role='card'}}
        >
          {{#if this.loaded}}
            <div class='content' {{motion id='content' role='content'}}></div>
          {{/if}}
        </div>
      </div>
      <c.Move @of={{c.moved 'card'}} @spring={{SLOW}} @size={{true}} />
      <c.Tween
        @of={{c.inserted 'content'}}
        @opacity={{array 0 1}}
        @duration={{0.2}}
      />
    </Choreo>
  </template>
}

let rows: Rows | undefined;
const seizeRows = (r: Rows) => {
  rows = r;
};

/** a wired list: rows far below the view arrive without the view knowing */
class Rows extends Component<{ Args: { seize: (self: Rows) => void } }> {
  @tracked above = 0;
  @tracked count = 20;
  constructor(owner: unknown, args: { seize: (self: Rows) => void }) {
    super(owner as never, args as never);
    args.seize(this);
  }
  get rows() {
    return Array.from({ length: this.count }, (_, i) => i);
  }
  get aboveStyle() {
    return `height:${this.above}px`;
  }
  <template>
    <div data-scroller style='height:200px;overflow-y:auto'>
      <Choreo class='rows-stage' @inView={{true}} as |c|>
        <div style={{this.aboveStyle}}></div>
        {{#each this.rows as |row|}}
          <div
            data-row={{row}}
            style='height:50px'
            {{motion id=(concat 'row-' row) role='row'}}
          ></div>
        {{/each}}
        <c.Move @of={{c.moved 'row'}} @duration={{1}} @ease='linear' />
      </Choreo>
    </div>
  </template>
}

/** count releases from here on, and the paths the passes take */
function watch(run: ChoreoRun) {
  const seen = { paths: [] as string[], released: 0 };
  const release = run.releaseForMeasure.bind(run);
  run.releaseForMeasure = () => {
    seen.released++;
    release();
  };
  const stop = observePasses((p: PassRecord) => seen.paths.push(p.path));
  return { seen, stop };
}

const cardX = (root: Element) =>
  document.querySelector('.card')!.getBoundingClientRect().x -
  root.getBoundingClientRect().x;
const cardWidth = () =>
  document.querySelector('.card')!.getBoundingClientRect().width;

async function flyCard(route = false) {
  await render(<template><Stage @seize={{seize}} @route={{route}} /></template>);
  const root = document.querySelector<HTMLElement>('.keep-stage')!;
  const run = (await nextRun(root, () => {
    stage!.left = 300;
    stage!.width = 320;
  }))!;
  for (let i = 0; i < 6; i++) {
    await nextFrame();
  }
  return { root, run };
}

module('Integration | choreo | keep before release (ADR 019 §1.3)', function (hooks) {
  setupRenderingTest(hooks);
  setupFixtureViewport(hooks);
  setupChoreo(hooks);

  test('a held run is kept through a render inside its flyer without being released', async function (assert) {
    const { root, run } = await flyCard();
    run.pause();
    await nextFrame();
    const x = cardX(root);
    const width = cardWidth();
    assert.true(x > 0 && x < 300, `held mid-flight (${x})`);
    assert.true(width > 200 && width < 320, `and mid-size (${width})`);
    const { seen, stop } = watch(run);
    try {
      stage!.loaded = true;
      await rerender();
      assert.strictEqual(runOf(root), run, 'the run is kept');
      assert.strictEqual(seen.released, 0, 'never put at rest');
      assert.deepEqual(seen.paths, ['ride-keep'], 'decided before release');
      assert.strictEqual(cardX(root), x, 'the card holds where it was held');
      assert.strictEqual(cardWidth(), width, 'at the size it was held');
      assert.true(run.paused, 'and is still held');
    } finally {
      stop();
    }
    run.play();
    await settled();
    await animationsSettled();
  });

  test('a held run still sees a change to the resting layout under it', async function (assert) {
    const { root, run } = await flyCard();
    run.pause();
    run.time = run.duration - 0.001;
    await nextFrame();
    await nextFrame();
    // a new resting width while the run holds the one it compiled to
    stage!.width = 400;
    await settled();
    assert.notStrictEqual(runOf(root), run, 'a new run compiles the change');
    await settled();
    await animationsSettled();
    assert.strictEqual(Math.round(cardWidth()), 400, 'and the card lands at it');
  });

  test('a route region is kept through a render inside its flyer without being released', async function (assert) {
    const { root, run } = await flyCard(true);
    const before = cardX(root);
    const { seen, stop } = watch(run);
    try {
      stage!.loaded = true;
      await rerender();
      assert.strictEqual(runOf(root), run, 'the run is kept');
      assert.strictEqual(seen.released, 0, 'never put at rest');
      assert.deepEqual(seen.paths, ['ride-keep']);
      const after = cardX(root);
      assert.true(after >= before && after < 299, `flies on (${after}, was ${before})`);
    } finally {
      stop();
    }
    await settled();
    await animationsSettled();
  });

  test('a wired view is kept through an arrival out of its reach without being released', async function (assert) {
    await render(<template><Rows @seize={{seizeRows}} /></template>);
    await nextFrame();
    await nextFrame();
    const root = document.querySelector<HTMLElement>('.rows-stage')!;
    const run = (await nextRun(root, () => {
      rows!.above = 60;
    }))!;
    await nextFrame();
    await nextFrame();
    const { seen, stop } = watch(run);
    try {
      // rows far below the view and its margin arrive: layout places them
      rows!.count = 30;
      await rerender();
      assert.strictEqual(runOf(root), run, 'the run is kept');
      assert.strictEqual(seen.released, 0, 'never put at rest');
      assert.deepEqual(seen.paths, ['ride-keep']);
    } finally {
      stop();
    }
    await settled();
    await animationsSettled();
  });
});
