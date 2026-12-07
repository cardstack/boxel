/**
 * Opening out of a thing and closing back into it, checked by seeking the
 * run (ADR 015): the operator stack's contract, in a fixture.
 *
 * A card opens out of a tile pressed on the card below, and the tile is gone
 * in the very pass that opens it (the card under it narrows into its compact
 * face), as it is in a narrow stack slot; closing, the tile is back, found by
 * its name, and the card goes back into it.
 */
import { Choreo } from '@cardstack/choreo';
import {
  nextRun,
  observePasses,
  type PassRecord,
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
import { nextFrame } from '../../helpers/motion';

const PRESS = {
  identity: 'data-thing',
  role: 'card',
  skin: false,
  source: '[data-thing]',
};

/** one face per state, so a change of state is a new face */
const faceOf = (loaded: boolean) => [loaded ? 'loaded' : 'opened'];

let stage: Stage | undefined;
const seize = (s: Stage) => {
  stage = s;
};

class Stage extends Component<{ Args: { seize: (self: Stage) => void } }> {
  @tracked opened = false;
  /** the opened card's face, re-created as it loads, as a card's face is */
  @tracked loaded = false;
  /** a value beside the card that no participant's layout reads */
  @tracked note = 0;
  constructor(owner: unknown, args: { seize: (self: Stage) => void }) {
    super(owner as never, args as never);
    args.seize(this);
  }
  open = () => {
    this.opened = true;
  };
  <template>
    <Choreo
      class='stage'
      @press={{PRESS}}
      style='position:relative;width:600px;height:400px'
      as |c|
    >
      <span class='note'>{{this.note}}</span>
      <div class='below'>
        {{! the tile is only there while nothing is opened over its card }}
        {{#unless this.opened}}
          <button
            type='button'
            class='tile'
            data-thing='rose'
            {{on 'click' this.open}}
          >
            <span class='name'>Rose</span>
            <span class='hex'>#ff4f9a</span>
          </button>
        {{/unless}}
      </div>
      {{#if this.opened}}
        <article class='card' {{motion id='rose' role='card'}}>
          <div class='crop' data-choreo-crop>
            <div class='crop' data-choreo-crop>
              <div class='crop' data-choreo-crop>
                <div class='crop' data-choreo-crop>
                  <div class='frame'>
                    {{#each (faceOf this.loaded) key='@identity' as |state|}}
                      <h1 class='title' {{motion id='rose-face' role='face'}}>
                        Rose,
                        {{state}}
                      </h1>
                    {{/each}}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </article>
      {{/if}}
      <c.Move
        @of={{c.opening 'card'}}
        @from={{c.returnAddress}}
        @size='clip'
        @duration={{0.4}}
        @ease='linear'
      />
      {{! what two states share moves by the region's crossing, as the
          operator's slot crossing does }}
      <c.Crossing @movers='moved' @size='surface' @duration={{0.4}} />
      <c.Move
        @of={{c.returning 'card'}}
        @to={{c.returnAddress}}
        @size='clip'
        @duration={{0.4}}
        @ease='linear'
      />
    </Choreo>
    <style>
      .stage .note {
        position: absolute;
        right: 0;
        bottom: 0;
        width: 40px;
      }
      .stage .below {
        position: absolute;
        inset: 0;
        background: #fff;
      }
      .stage .tile {
        position: absolute;
        left: 40px;
        top: 60px;
        width: 160px;
        height: 56px;
        display: flex;
        flex-direction: column;
        justify-content: flex-end;
        padding: 6px 10px;
        border: 0;
        border-radius: 10px;
        background: #ff4f9a;
        color: #fff;
        font: 600 14px/1.2 system-ui;
        text-align: left;
      }
      .stage .card {
        position: absolute;
        left: 20px;
        top: 20px;
        width: 520px;
        height: 320px;
      }
      .stage .crop {
        position: absolute;
        inset: 0;
        border-radius: 16px;
      }
      .stage .frame {
        position: absolute;
        inset: 0;
        background: #fde;
        color: #111;
        font: 600 28px system-ui;
        padding: 24px;
      }
    </style>
  </template>
}

const box = (el: Element | null) => {
  const r = el!.getBoundingClientRect();
  return [r.x, r.y, r.width, r.height].map((v) => Math.round(v));
};
const opacityOf = (el: Element | null) =>
  el ? Number(getComputedStyle(el).opacity) : NaN;
const face = () =>
  document.querySelector(
    '[data-choreo-face][data-thing]',
  ) as HTMLElement | null;
const plate = () =>
  [...document.querySelectorAll<HTMLElement>('[data-choreo-face]')].find(
    (el) => !el.hasAttribute('data-thing'),
  ) ?? null;

module('Integration | choreo | press flight', function (hooks) {
  setupRenderingTest(hooks);
  setupFixtureViewport(hooks);
  setupChoreo(hooks);

  async function openRose(assert: Assert) {
    await render(<template><Stage @seize={{seize}} /></template>);
    const tile = document.querySelector('.tile:not([data-choreo-face])')!;
    const pressed = box(tile);
    const root = document.querySelector('.stage')!;
    const run = await nextRun(root, () => {
      const r = tile.getBoundingClientRect();
      const at = {
        bubbles: true,
        button: 0,
        clientX: r.x + r.width / 2,
        clientY: r.y + r.height / 2,
        isPrimary: true,
        pointerId: 1,
      };
      tile.dispatchEvent(new PointerEvent('pointerdown', at));
      (tile as HTMLElement).click();
    });
    assert.ok(run, 'the press opens the card with a run');
    return { pressed, root, run: run! };
  }

  test('a card opens out of a thing that is gone by the pass that opens it', async function (assert) {
    const { pressed, run } = await openRose(assert);
    assert.notOk(
      document.querySelector('.tile:not([data-choreo-face])'),
      'the tile is gone',
    );
    await seekRun(run, 0);
    assert.deepEqual(
      box(face()),
      pressed,
      'the first frame is the thing, where it was pressed',
    );
    assert.strictEqual(opacityOf(face()), 1, "the thing's face shows");
    await seekRun(run, 0.6);
    assert.strictEqual(
      opacityOf(face()),
      0,
      'the face is gone as the card shows',
    );
    run.play();
    await settled();
    await animationsSettled();
  });

  test('a render mid-flight (the card loading) keeps the card opening through its window', async function (assert) {
    const { root, run } = await openRose(assert);
    const card = document.querySelector('.card')!;
    await seekRun(run, 0.2);
    stage!.loaded = true;
    await settled();
    const now = runOf(root as HTMLElement) ?? run;
    const cue = now.cues.find((c) => c.sprite.element === card);
    assert.ok(cue?.crop, 'the card still opens through its window');
    assert.notOk(
      now.cues.some(
        (c) => c.sprite.element === card && !c.crop && c.kind === 'move',
      ),
      'and is not moved whole, its full size, the rest of the way',
    );
    now.play();
    await settled();
    await animationsSettled();
  });

  test('a card that loads as it opens is kept the whole way, and lands with no face left', async function (assert) {
    const { root, run } = await openRose(assert);
    assert.ok(face(), 'the thing rides in as a face');
    await nextFrame();
    await nextFrame();

    const paths: string[] = [];
    const stop = observePasses((p: PassRecord) => paths.push(p.path));
    try {
      // the card's face is re-created as it loads, inside the flying card
      stage!.loaded = true;
      await settled();
      await nextFrame();
      // then a render beside it that nothing in the region reads
      stage!.note = 1;
      await settled();
      await nextFrame();
    } finally {
      stop();
    }
    assert.deepEqual(
      paths,
      ['ride-keep', 'fast-keep'],
      'the load is kept on the ride, and the render after it on the fast path',
    );
    assert.strictEqual(
      runOf(root as HTMLElement),
      run,
      'the run that opened the card is the one still flying it',
    );

    await settled();
    await animationsSettled();
    assert.true(run.isDone(), 'it lands');
    assert.strictEqual(
      document.querySelectorAll('[data-choreo-face]').length,
      0,
      'with no face or plate left in the page',
    );
  });

  test("closing copies the thing's face once the flight's first frame has painted, not in the pass", async function (assert) {
    const { root, run: opened } = await openRose(assert);
    opened.play();
    await settled();
    await animationsSettled();

    // only a freeze writes the face's colour
    let inPass: { frozen: boolean; hidden: boolean } | undefined;
    const stop = observePasses((p) => {
      const copy = face();
      if (p.path === 'played' && copy && !inPass) {
        inPass = {
          frozen: copy.style.getPropertyValue('color') !== '',
          hidden: copy.style.visibility === 'hidden',
        };
      }
    });
    let run;
    try {
      run = await nextRun(root, () => {
        stage!.opened = false;
      });
    } finally {
      stop();
    }
    assert.ok(run, 'closing runs');
    assert.deepEqual(
      inPass,
      { frozen: false, hidden: true },
      'the pass mounts the face bare and hidden',
    );

    // the flight's first frame painted, as it has before the face shows
    await new Promise((done) => requestAnimationFrame(() => setTimeout(done)));
    await seekRun(run!, 1);
    const copy = face()!;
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
      copy.style.position,
      'absolute',
      'pinned in the flyer as it was mounted, over what the freeze wrote',
    );

    run!.play();
    await settled();
    await animationsSettled();
  });

  test('closing never shows the card and the thing at once, and hands over to the thing', async function (assert) {
    const { root, run: opened } = await openRose(assert);
    opened.play();
    await settled();
    await animationsSettled();

    const run = await nextRun(root, () => {
      stage!.opened = false;
    });
    assert.ok(run, 'closing runs');
    await settled();
    const tile = document.querySelector('.tile:not([data-choreo-face])')!;

    // early: the card itself stays visible with no solid plate flash
    await seekRun(run!, 0.2);
    assert.strictEqual(opacityOf(plate()), 0, 'no early plate flash');
    assert.strictEqual(opacityOf(face()), 0, 'the face is not up yet');

    // late: the face and plate blend in together before hand-off
    await seekRun(run!, 0.85);
    assert.strictEqual(opacityOf(plate()), 1, 'plate covers card before hand-off');
    assert.strictEqual(opacityOf(face()), 1, 'face is full before hand-off');

    // landed: the face is the thing exactly, where the thing stands
    await seekRun(run!, 1);
    const faceName = face()!.querySelector('.name');
    const tileName = tile.querySelector('.name');
    assert.deepEqual(
      box(faceName),
      box(tileName),
      "the face's text is the thing's",
    );

    // the hand-off: the flyer fades out over the thing itself across [0.8, 0.98]
    const flyer = document.querySelector('[data-choreo-orphan]');
    await seekRun(run!, 0.75);
    const before = opacityOf(flyer);
    await seekRun(run!, 0.89);
    const during = opacityOf(flyer);
    await seekRun(run!, 0.99);
    const after = opacityOf(flyer);
    assert.strictEqual(before, 1, 'whole before the hand-off');
    assert.ok(during > 0 && during < 1, `fading during it (${during})`);
    assert.strictEqual(after, 0, 'gone once the thing has taken over');

    run!.play();
    await settled();
    await animationsSettled();
  });
});
