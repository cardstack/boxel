/**
 * A card stepping back as one unit (ADR 007 §1.5, `PressSpec.still`),
 * checked by seeking the run (ADR 015): a press on a card opens another
 * over it, and the covered card narrows into its buried form in the same
 * pass. The engine flies the still the press took of it, as it was before
 * the press, scaled as one unit and never laid out again, inside its own
 * stack at its own depth; the live card, already buried, is unseen until
 * the landing, and shows there.
 */
import {
  Choreo,
  DEFAULT_DEPTH,
  type Depth,
  depthOf,
  partOf,
  stackOf,
} from '@cardstack/choreo';
import {
  nextRun,
  observePasses,
  orphanCount,
  runOf,
  seekRun,
  setupChoreo,
} from '@cardstack/choreo/test-support';
import { on } from '@ember/modifier';
import { render, settled } from '@ember/test-helpers';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { setupRenderingTest } from 'ember-qunit';
import { motion } from 'glimmer-motion';
import { animationsSettled } from 'glimmer-motion/test-support';
import { module, test } from 'qunit';

import { setupFixtureViewport } from '../../helpers/layout-fixture';

const PRESS = {
  identity: 'data-thing',
  role: 'card',
  skin: false,
  source: '[data-thing]',
  still: '[data-card]',
  header: '.head',
};

/** a depth with the card's header under its body: a declared order, not a default */
const DEPTH: Depth = {
  over: ['received', 'counterpart', 'home'],
  within: ['live', 'header', 'still'],
};

/** the top card fills the stack; a card behind it narrows and shows its header */
const TOP = 'left:0;top:40px;width:520px;height:300px;z-index:2';
const BACK = 'left:40px;top:0;width:440px;height:300px;z-index:1';

let stage: Stage | undefined;
const seize = (s: Stage) => {
  stage = s;
};

class Stage extends Component<{ Args: { seize: (self: Stage) => void } }> {
  /** the cards, bottom first; the last is on top */
  @tracked cards: string[] = ['rose'];
  /** an arrival elsewhere in the region, mid-flight: a full pass, replayed */
  @tracked tick = 0;
  /** the region's depth; the default unless a test injects one */
  @tracked depth: Depth | undefined;
  constructor(owner: unknown, args: { seize: (self: Stage) => void }) {
    super(owner as never, args as never);
    args.seize(this);
  }
  open = () => {
    this.cards = [...this.cards, 'violet'];
  };
  nudge = () => {
    // a press that changes nothing about the card it is on
  };
  isTop = (id: string) => this.cards[this.cards.length - 1] === id;
  layerStyle = (id: string) => (this.isTop(id) ? TOP : BACK);
  <template>
    <Choreo
      class='stage'
      @press={{PRESS}}
      @depth={{this.depth}}
      style='position:relative;width:600px;height:400px'
      as |c|
    >
      {{! an arrival elsewhere in the region: a pass with a real change }}
      {{#if this.tick}}
        <span class='note' {{motion id='note' role='note'}}>note</span>
      {{/if}}
      <div class='stack' data-choreo-clip>
        {{#each this.cards key='@identity' as |id index|}}
          <div
            class='layer'
            style={{this.layerStyle id}}
            data-choreo-order={{index}}
          >
            <article class='card' data-card={{id}} {{motion id=id role='card'}}>
              <div class='surface' data-choreo-surface></div>
              <div class='frame'>
                <div class='head'>{{id}}
                  {{if (this.isTop id) 'on top' 'buried'}}</div>
                {{#if (this.isTop id)}}
                  <h1 class='title'>{{id}}, on top</h1>
                  <button
                    type='button'
                    class='tile'
                    data-thing='{{id}}-tile'
                    {{on 'click' this.open}}
                  >open</button>
                  <button
                    type='button'
                    class='nudge'
                    {{on 'click' this.nudge}}
                  >nudge</button>
                {{else}}
                  <h2 class='header'>{{id}}, buried</h2>
                {{/if}}
              </div>
            </article>
          </div>
        {{/each}}
      </div>
      <c.Move
        @of={{c.opening 'card'}}
        @from={{c.returnAddress}}
        @size='clip'
        @duration={{0.4}}
        @ease='linear'
      />
      <c.Crossing
        @movers='moved'
        @size='surface'
        @duration={{0.4}}
        @ease='linear'
      />
    </Choreo>
    <style>
      .stage .stack {
        position: absolute;
        inset: 20px;
        overflow: hidden;
      }
      .stage .layer {
        position: absolute;
      }
      .stage .card {
        position: absolute;
        inset: 0;
      }
      .stage .surface {
        position: absolute;
        inset: 0;
        background: #fff;
        border-radius: 16px;
      }
      .stage .head {
        height: 24px;
        font: 600 14px system-ui;
      }
      .stage .frame {
        position: absolute;
        inset: 0;
        padding: 20px;
        font: 600 20px system-ui;
      }
    </style>
  </template>
}

const live = (id: string) =>
  document.querySelector<HTMLElement>(
    `.stack .layer [data-card="${id}"]:not([data-choreo-still])`,
  );
const still = () => document.querySelector<HTMLElement>('[data-choreo-still]');
const opacityOf = (el: Element | null) =>
  el ? Number(getComputedStyle(el).opacity) : NaN;
/** the uniform scale a transform applies, 1 when none */
const scaleOf = (el: Element) => {
  const t = getComputedStyle(el).transform;
  return t === 'none' ? 1 : new DOMMatrix(t).a;
};

module('Integration | choreo | press still', function (hooks) {
  setupRenderingTest(hooks);
  setupFixtureViewport(hooks);
  setupChoreo(hooks);

  async function press(selector: string) {
    await render(<template><Stage @seize={{seize}} /></template>);
    const target = document.querySelector<HTMLElement>(selector)!;
    const root = document.querySelector('.stage')!;
    const run = await nextRun(root, () => {
      const r = target.getBoundingClientRect();
      target.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          button: 0,
          clientX: r.x + r.width / 2,
          clientY: r.y + r.height / 2,
          isPrimary: true,
          pointerId: 1,
        }),
      );
      target.click();
    });
    return { root, run };
  }

  test('the covered card flies as the still the press took, scaled as one unit, and the buried card shows at the landing', async function (assert) {
    const { run } = await press('.tile');
    assert.ok(run, 'the press opens a card with a run');

    await seekRun(run!, 0.5);
    const s = still();
    assert.ok(s, 'a still of the covered card flies');
    assert.true(
      s!.textContent!.includes('rose, on top'),
      'it shows the card as it was before the press',
    );
    assert.strictEqual(
      s!.parentElement?.getAttribute('data-choreo-order'),
      '0',
      "it is locked in its own card's layer, inside its stack, cropped by it",
    );
    assert.strictEqual(
      s!.style.zIndex,
      String(partOf('still')),
      'over the live card inside that layer, by the depth',
    );
    const layerZ = (order: string) =>
      Number(
        getComputedStyle(
          document.querySelector(`.stack > [data-choreo-order="${order}"]`)!,
        ).zIndex,
      );
    assert.true(
      layerZ('0') < layerZ('1'),
      'its layer stands behind the layer of the card that covered it',
    );
    const old = document.querySelector<HTMLElement>(
      '[data-choreo-still-header]',
    );
    assert.ok(old, "the still's header travels on its own");
    assert.strictEqual(
      old!.parentElement,
      s!.parentElement,
      'in the same layer, over the still',
    );
    assert.true(
      Number(old!.style.zIndex) > Number(s!.style.zIndex),
      'the header over the body',
    );
    assert.strictEqual(
      getComputedStyle(s!.querySelector('.head')!).visibility,
      'hidden',
      'the still keeps an unseen header in its place',
    );
    assert.strictEqual(
      s!.offsetWidth,
      520,
      'it is never laid out again: its layout width is its old one',
    );
    const k = scaleOf(s!);
    assert.ok(
      k < 1 && k > 440 / 520,
      `mid-flight it is scaled between its two widths as one unit (${k})`,
    );
    assert.strictEqual(
      opacityOf(live('rose')),
      0,
      'the live card, already buried, is unseen during the flight',
    );
    assert.true(
      live('rose')!.textContent!.includes('rose, buried'),
      'the live card is in its new form',
    );

    // the hand-over: the flight lands at 0.4 s of a 0.52 s run, and the still
    // fades over the live card, which shows under it from the landing
    await seekRun(run!, 0.46 / 0.52);
    const fading = opacityOf(still());
    assert.ok(
      fading > 0 && fading < 1,
      `just past the landing the still is fading out (${fading})`,
    );
    assert.strictEqual(
      opacityOf(live('rose')),
      1,
      'and the buried card shows under it',
    );

    run!.play();
    await settled();
    await animationsSettled();
    assert.notOk(still(), 'the still is gone once it has handed over');
    assert.notOk(
      document.querySelector('[data-choreo-still-header]'),
      'and its header',
    );
    assert.strictEqual(opacityOf(live('rose')), 1, 'the buried card shows');
    assert.strictEqual(orphanCount(), 0, 'nothing is left in flight');
    // the opening flight's own face of the pressed tile stays mounted while
    // its run can still be seeked; what is live in the stack must be at rest
    const transformed = [
      ...document.querySelectorAll<HTMLElement>(
        '.stack .layer, .stack .layer *',
      ),
    ].filter(
      (el) =>
        !el.closest('[data-choreo-face], [data-choreo-orphan]') &&
        getComputedStyle(el).transform !== 'none',
    );
    assert.deepEqual(
      transformed.map((el) => el.className),
      [],
      'nothing live in the stack is left transformed',
    );
    const tile = document.querySelector('.layer [data-card="violet"] .tile');
    assert.strictEqual(
      getComputedStyle(tile!).transform,
      'none',
      'the new top card stands untransformed',
    );
    assert.strictEqual(
      getComputedStyle(live('rose')!).transform,
      'none',
      'the buried card stands untransformed',
    );
  });

  test("the new header's copy is frozen once the flight's first frame has painted, not by the pass", async function (assert) {
    // the copy of the header the card lands with, beside the still's own;
    // only a freeze writes its colour
    const fresh = () =>
      document.querySelector<HTMLElement>(
        '[data-choreo-order] > .head[inert]:not([data-choreo-still-header])',
      );
    let inPass: { frozen: boolean; hidden: boolean } | undefined;
    const stop = observePasses((p) => {
      const copy = fresh();
      if (p.path === 'played' && copy && !inPass) {
        inPass = {
          frozen: copy.style.getPropertyValue('color') !== '',
          hidden: copy.style.visibility === 'hidden',
        };
      }
    });
    let run;
    try {
      ({ run } = await press('.tile'));
    } finally {
      stop();
    }
    assert.ok(run, 'the press opens a card with a run');
    assert.deepEqual(
      inPass,
      { frozen: false, hidden: true },
      'the pass mounts it bare and hidden',
    );

    // the flight's first frame painted, as it has long before the copy
    // shows, a third of the way in
    await new Promise((done) => requestAnimationFrame(() => setTimeout(done)));
    await seekRun(run!, 0.9);
    const copy = fresh()!;
    assert.true(
      copy.style.getPropertyValue('color') !== '',
      'by the time it shows it is frozen',
    );
    assert.notStrictEqual(
      getComputedStyle(copy).visibility,
      'hidden',
      'and seen',
    );
    assert.strictEqual(
      copy.style.zIndex,
      String(partOf('header')),
      'the layer it was locked in stands over what the freeze wrote',
    );

    run!.play();
    await settled();
    await animationsSettled();
  });

  test('a render mid-flight replays the pass, and the still stays paired with its card', async function (assert) {
    const { run } = await press('.tile');
    assert.ok(run, 'the press opens a card with a run');
    await seekRun(run!, 0.2);
    stage!.tick++;
    await settled();
    const replayed = runOf(document.querySelector('.stage')!);
    await seekRun(replayed ?? run!, 0.5);
    const s = still();
    assert.ok(s, 'the still is still in flight');
    assert.ok(scaleOf(s!) < 1, 'and still scaled as one unit');
    assert.strictEqual(
      opacityOf(live('rose')),
      0,
      'the live card is still held unseen',
    );
    (replayed ?? run!).play();
    await settled();
    await animationsSettled();
    assert.notOk(still(), 'the still is gone after the landing');
    assert.strictEqual(opacityOf(live('rose')), 1);
    assert.strictEqual(orphanCount(), 0);
  });

  test('a press that narrows nothing takes no still into its run', async function (assert) {
    await press('.nudge');
    await settled();
    await animationsSettled();
    assert.notOk(still(), 'no still flies');
    assert.strictEqual(stage!.cards.length, 1);
    assert.strictEqual(opacityOf(live('rose')), 1);
  });

  test('the region stacks a still by the depth injected into it', async function (assert) {
    await render(<template><Stage @seize={{seize}} /></template>);
    stage!.depth = DEPTH;
    await settled();
    const target = document.querySelector<HTMLElement>('.tile')!;
    const root = document.querySelector('.stage')!;
    const run = await nextRun(root, () => {
      target.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, isPrimary: true }),
      );
      target.click();
    });
    await seekRun(run!, 0.5);
    const s = still()!;
    const head = document.querySelector<HTMLElement>(
      '[data-choreo-still-header]',
    )!;
    assert.strictEqual(s.style.zIndex, String(partOf('still', DEPTH)));
    assert.true(
      Number(head.style.zIndex) < Number(s.style.zIndex),
      'the declared order puts the header under the body',
    );
    run!.play();
    await settled();
    await animationsSettled();
  });
});

module('Unit | choreo | depth', function () {
  test('a z-index comes from the declared depth', function (assert) {
    const flipped: Depth = {
      over: ['home', 'counterpart', 'received'],
      within: ['still', 'header', 'live'],
    };
    assert.true(stackOf('home') > stackOf('received'), 'the default');
    assert.true(
      stackOf('home', 0, flipped) < stackOf('received', 0, flipped),
      'a declared order wins',
    );
    assert.strictEqual(
      stackOf('rest', 3, flipped),
      stackOf('rest', 3),
      "rest is the group's own order, whatever the depth",
    );
    assert.strictEqual(partOf('live', flipped), 3);
    assert.strictEqual(depthOf(undefined), DEFAULT_DEPTH);
    assert.throws(
      () => depthOf({ over: ['home'], within: ['live'] } as unknown as Depth),
      /names each/,
      'a depth that leaves a kind out is refused',
    );
  });
});
