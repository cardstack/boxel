/**
 * The compiler is pure: a timeline tree and a changeset in, a cue list out.
 * These pin the placement math the constructs proposal specifies —
 * anchors (§4.2), repeat, keyframe values, stagger — without a render.
 */
import { after, at, stackOf, sublayerOf } from '@cardstack/choreo';
import Changeset from '@cardstack/choreo/changeset';
import compile from '@cardstack/choreo/compile';
import type { ChoreoNode, Sprite, TimelineNode } from '@cardstack/choreo/types';
import { module, test } from 'qunit';

function sprite(id: string): Sprite {
  const element = document.createElement('div');
  const node: ChoreoNode = {
    element,
    exitComplete() {},
    id,
    isPresent: true,
    layoutKey: id,
    release() {},
    role: null,
  };
  return { element, id, node, role: null, type: 'kept' };
}

function changeset(...ids: string[]): Changeset {
  return new Changeset([], [], ids.map(sprite));
}

const fade = (over: Partial<TimelineNode> = {}): TimelineNode =>
  ({
    kind: 'tween',
    ms: 500,
    of: { id: 'a' },
    props: { opacity: 0 },
    ...over,
  }) as TimelineNode;

module('Unit | choreo | compile', function () {
  test('nonuniform keyframe times survive compilation and reject ambiguous tracks', function (assert) {
    const cs = changeset('a');
    const times = [0, 0.1, 0.8, 1];
    const node = fade({
      props: { x: [0, 0, 100, 0] },
      times,
      repeat: Infinity,
    });
    const { cues } = compile([node], cs);
    assert.deepEqual(cues[0]!.transition!.times, times);
    assert.strictEqual(cues[0]!.transition!.repeat, Infinity);
    assert.notOk(
      'times' in cues[0]!.target!,
      'timing is not an animated property',
    );
    for (const invalid of [
      [0, 0.5, 1],
      [0, 0.7, 0.4, 1],
      [0, 0, 0.8, 1],
      [0, 0.1, 0.8, 2],
      [0, NaN, 0.8, 1],
    ]) {
      assert.throws(
        () =>
          compile([fade({ props: { x: [0, 0, 100, 0] }, times: invalid })], cs),
        /times must increase/,
      );
    }
    assert.notOk(
      'times' in compile([fade()], cs).cues[0]!.transition!,
      'omission keeps existing timing',
    );
  });

  test('a property function that declines a sprite gives it no cue', function (assert) {
    const cs = changeset('a', 'b');
    // animate 'a' only: a step over both, whose value is a sprite's own
    const only = (s: Sprite) => (s.id === 'a' ? [0, 1] : undefined);
    const { cues } = compile(
      [fade({ of: [{ id: 'a' }, { id: 'b' }], props: { opacity: only } })],
      cs,
    );
    assert.deepEqual(
      cues.map((c) => c.sprite.id),
      ['a'],
      'the declined sprite has no cue',
    );
    assert.deepEqual(cues[0]!.target, { opacity: [0, 1] });
    const mixed = compile(
      [
        fade({
          of: [{ id: 'b' }],
          props: { opacity: only, x: [0, 10] },
        }),
      ],
      cs,
    ).cues;
    assert.deepEqual(
      mixed[0]!.target,
      { x: [0, 10] },
      'a declined property leaves the sprite its others',
    );
  });

  test('an anchored step starts against the named one and is lifted from the flow', function (assert) {
    const cs = changeset('a', 'b', 'c');
    const { cues } = compile(
      [
        {
          children: [
            fade({ name: 'first' }),
            fade({ at: at('first', 0.4), ms: 100, of: { id: 'b' } }),
            fade({ ms: 200, of: { id: 'c' } }),
          ],
          kind: 'sequence',
        },
      ],
      cs,
    );
    const [first, anchored, next] = cues;
    assert.strictEqual(first!.start, 0);
    assert.strictEqual(anchored!.start, 200, 'at 40% of a 500ms step');
    assert.strictEqual(
      next!.start,
      500,
      'the anchored step did not push the sequence',
    );
  });

  test("after 'name' is the step's end plus seconds", function (assert) {
    const cs = changeset('a', 'b');
    const { cues } = compile(
      [
        {
          children: [
            fade({ name: 'first' }),
            fade({ at: after('first', 0.2), ms: 100, of: { id: 'b' } }),
          ],
          kind: 'sequence',
        },
      ],
      cs,
    );
    assert.strictEqual(cues[1]!.start, 700, '500ms end + 0.2s');
  });

  test('a named step records its start with its delay spent', function (assert) {
    const cs = changeset('a', 'b');
    const { cues } = compile(
      [
        {
          children: [
            fade({ delay: 100, name: 'first' }),
            fade({ at: at('first', 1), ms: 100, of: { id: 'b' } }),
          ],
          kind: 'sequence',
        },
      ],
      cs,
    );
    assert.strictEqual(cues[1]!.start, 600, 'at(name, 1) is the real end');
  });

  test('duplicate names and forward references fail, named', function (assert) {
    const cs = changeset('a', 'b');
    assert.throws(
      () =>
        compile(
          [fade({ name: 'x' }), fade({ name: 'x', of: { id: 'b' } })],
          cs,
        ),
      /two steps named 'x'/,
    );
    assert.throws(
      () => compile([fade({ at: at('later') })], cs),
      /anchors point up the score/,
    );
  });

  test('an anchored hold must carry its own duration', function (assert) {
    const cs = changeset('a', 'b');
    assert.throws(
      () =>
        compile(
          [
            {
              children: [
                fade({ name: 'x' }),
                {
                  at: at('x'),
                  kind: 'hold',
                  of: { id: 'b' },
                  props: { zIndex: 2 },
                } as TimelineNode,
              ],
              kind: 'sequence',
            },
          ],
          cs,
        ),
      /anchored hold/,
    );
  });

  test('repeat multiplies the schedule; Infinity occupies one cycle and marks the cue', function (assert) {
    const cs = changeset('a', 'b');
    const { cues } = compile(
      [
        {
          children: [fade({ repeat: 2 }), fade({ ms: 100, of: { id: 'b' } })],
          kind: 'sequence',
        },
      ],
      cs,
    );
    assert.strictEqual(cues[0]!.duration, 1500, 'three plays of 500ms');
    assert.strictEqual(cues[1]!.start, 1500);

    const looped = compile([fade({ repeat: Infinity })], cs).cues;
    assert.true(looped[0]!.loop, 'an ambient loop is marked');
    assert.strictEqual(
      looped[0]!.duration,
      500,
      'and occupies one cycle of the schedule',
    );
  });

  test('a keyframe array is the from-and-to; springs take exactly two', function (assert) {
    const cs = changeset('a');
    const { cues } = compile([fade({ props: { opacity: [0, 1, 0] } })], cs);
    assert.deepEqual(cues[0]!.target!['opacity'], [0, 1, 0]);
    assert.throws(
      () =>
        compile(
          [
            {
              kind: 'spring',
              of: { id: 'a' },
              props: { opacity: [0, 1, 0] },
            } as TimelineNode,
          ],
          cs,
        ),
      /two keyframes/,
    );
  });

  test('stagger ladders the matched sprites and stretches the step', function (assert) {
    const cs = changeset('a', 'b', 'c');
    const { cues } = compile(
      [
        {
          children: [
            fade({ of: {}, stagger: 150 }),
            fade({ ms: 100, of: { id: 'a' } }),
          ],
          kind: 'sequence',
        },
      ],
      cs,
    );
    assert.deepEqual(
      cues.slice(0, 3).map((c) => c.start),
      [0, 150, 300],
    );
    assert.strictEqual(cues[3]!.start, 800, 'the ladder stretches the step');
  });
});

import { ladder } from '@cardstack/choreo/compile';
import { windows } from '@cardstack/choreo/deliver';

module('Unit | choreo | compile | surface size', function () {
  const box = (x: number, width: number) => {
    const r = { height: 100, width, x, y: 0 };
    return { context: r, page: r, parent: r };
  };
  function framed(from: number[], to: number[]): Sprite {
    const s = sprite('card');
    const element = document.createElement('div');
    s.surface = { element, node: { ...s.node, element, id: null }, radius: 0 };
    s.initial = box(from[0]!, from[1]!);
    s.final = box(to[0]!, to[1]!);
    return s;
  }
  const move = (): TimelineNode =>
    ({
      kind: 'move',
      ms: 320,
      of: { id: 'card' },
      size: 'surface',
    }) as TimelineNode;

  test('a frame landing narrower scales its surface; its content only travels', function (assert) {
    const s = framed([0, 300], [50, 200]);
    const { cues } = compile([move()], new Changeset([], [], [s]));
    const [content, surface] = cues;
    assert.strictEqual(cues.length, 2, 'the content and its surface');
    assert.deepEqual(content!.target!['x'], [-50, 0], 'the content travels');
    assert.notOk('scaleX' in content!.target!, 'the content never scales');
    assert.notOk(
      'clipPath' in content!.target!,
      'landing smaller, the content already fits',
    );
    assert.strictEqual(surface!.sprite.element, s.surface!.element);
    assert.deepEqual(surface!.target!['scaleX'], [1.5, 1]);
    assert.notOk('scaleY' in surface!.target!, 'the height did not change');
  });

  test('a frame landing wider opens one window over its surface and content alike', function (assert) {
    const s = framed([50, 200], [0, 300]);
    const { cues } = compile([move()], new Changeset([], [], [s]));
    assert.strictEqual(cues.length, 1, 'the surface does not scale');
    assert.deepEqual(cues[0]!.target!['clipPath'], [
      'inset(0px 100.00px 0px 0px)',
      'inset(0px 0px 0px 0px)',
    ]);
  });

  test('growing one way and shrinking the other, the window stays open where the surface scales', function (assert) {
    const s = framed([0, 300], [0, 200]);
    s.initial = {
      context: { height: 100, width: 300, x: 0, y: 0 },
      page: { height: 100, width: 300, x: 0, y: 0 },
      parent: { height: 100, width: 300, x: 0, y: 0 },
    };
    s.final = {
      context: { height: 160, width: 200, x: 0, y: 0 },
      page: { height: 160, width: 200, x: 0, y: 0 },
      parent: { height: 160, width: 200, x: 0, y: 0 },
    };
    const { cues } = compile([move()], new Changeset([], [], [s]));
    const [content, surface] = cues;
    assert.deepEqual(content!.target!['clipPath'], [
      'inset(0px -100.00px 60.00px 0px)',
      'inset(0px -100.00px 0px 0px)',
    ]);
    assert.deepEqual(surface!.target!['scaleX'], [1.5, 1]);
    assert.notOk(
      'scaleY' in surface!.target!,
      'it grows in height: the window shows it',
    );
  });

  test("a frame's window keeps its corners", function (assert) {
    const s = framed([50, 200], [0, 300]);
    s.surface!.radius = 12;
    const { cues } = compile([move()], new Changeset([], [], [s]));
    assert.deepEqual(cues[0]!.target!['clipPath'], [
      'inset(0px 100.00px 0px 0px round 12.00px)',
      'inset(0px 0px 0px 0px round 12.00px)',
    ]);
  });

  test("a frame without a surface moves as under 'clip'", function (assert) {
    const s = framed([0, 300], [50, 200]);
    s.surface = undefined;
    const { cues } = compile([move()], new Changeset([], [], [s]));
    assert.strictEqual(cues.length, 1);
    assert.notOk('scaleX' in cues[0]!.target!);
  });
});

module('Unit | choreo | delivery math', function () {
  test('the ladder orders delivery: forward, reverse, center', function (assert) {
    assert.deepEqual(ladder(4, 'forward'), [0, 1, 2, 3]);
    assert.deepEqual(ladder(4, 'reverse'), [3, 2, 1, 0]);
    assert.deepEqual(
      ladder(5, 'center'),
      [3, 1, 0, 2, 4],
      'middle first, outward',
    );
  });

  test('windows: @stagger spaces starts and the remainder is the window', function (assert) {
    const w = windows(3, 1000, 150);
    assert.deepEqual(
      w.map((x) => x.at),
      [0, 150, 300],
    );
    assert.strictEqual(w[0]!.ms, 700, 'span minus the offsets');
  });

  test('windows: without @stagger, the 0.55-of-span policy from builds.ts', function (assert) {
    const w = windows(3, 1000, 0);
    assert.strictEqual(w[0]!.ms, 550);
    assert.deepEqual(
      w.map((x) => Math.round(x.at)),
      [0, 225, 450],
    );
  });
});

module('Unit | choreo | compile | press address', function () {
  const box = (x: number, y: number, width: number, height: number) => {
    const r = { height, width, x, y };
    return { context: r, page: r, parent: r };
  };

  test('an arrival opens out of the thing pressed, its window opening from that box', function (assert) {
    const card = { ...sprite('card'), type: 'inserted' as const };
    card.final = box(0, 0, 400, 300);
    card.origin = box(20, 200, 100, 50);
    const node = {
      from: { returnAddress: true },
      kind: 'move',
      ms: 300,
      of: { type: 'opening' },
      size: 'clip',
    } as TimelineNode;
    const { cues } = compile([node], new Changeset([card], [], []));
    assert.strictEqual(cues.length, 1, 'one flight, no copy of the thing');
    assert.deepEqual(cues[0]!.target!['x'], [20, 0], 'from the pressed box');
    assert.deepEqual(cues[0]!.target!['y'], [200, 0]);
    assert.deepEqual(cues[0]!.target!['clipPath'], [
      'inset(0px 300.00px 250.00px 0px)',
      'inset(0px 0px 0px 0px)',
    ]);
  });

  test('a card going home flies above the region, into the thing itself', function (assert) {
    const card = { ...sprite('card'), type: 'removed' as const };
    card.initial = box(0, 0, 400, 300);
    card.home = box(20, 200, 100, 50);
    const node = {
      kind: 'move',
      ms: 300,
      of: { type: 'returning' },
      size: 'clip',
      to: { returnAddress: true },
    } as TimelineNode;
    const { cues } = compile([node], new Changeset([], [card], []));
    const flight = cues.find((c) => c.kind === 'move')!;
    assert.deepEqual(flight.target!['x'], [0, 20]);
    const held = cues.find((c) => c.kind === 'hold' && c.sprite === card)!;
    assert.strictEqual(
      held.hold!.values['zIndex'],
      stackOf('home'),
      'held in the home stratum, over what it crosses, for the flight',
    );
    assert.strictEqual(cues.length, 2, 'no copy of the thing flies');
  });

  test('the thing grows into the card: its face rides inside it, scaling with the window', function (assert) {
    const card = { ...sprite('card'), type: 'inserted' as const };
    card.final = box(0, 0, 400, 300);
    card.origin = box(20, 200, 100, 50);
    card.face = { ...sprite('face'), id: null };
    const node = {
      from: { returnAddress: true },
      kind: 'move',
      ms: 300,
      of: { type: 'opening' },
      size: 'clip',
    } as TimelineNode;
    const { cues } = compile([node], new Changeset([card], [], []));
    const face = cues.find((c) => c.sprite === card.face)!;
    assert.deepEqual(
      face.target!['scale'],
      [1, 4],
      "the thing at its size, then the card's width",
    );
    assert.deepEqual(
      face.target!['opacity'],
      [1, 0],
      'the first frame is the thing',
    );
    assert.notOk('x' in face.target!, 'it travels with the card, inside it');
    assert.strictEqual(face.start, cues[0]!.start, "on the flight's own clock");
  });

  test("the card shrinks into the thing: its face lands at the thing's size", function (assert) {
    const card = { ...sprite('card'), type: 'removed' as const };
    card.initial = box(0, 0, 400, 300);
    card.home = box(20, 200, 100, 50);
    card.face = { ...sprite('face'), id: null };
    const node = {
      kind: 'move',
      ms: 300,
      of: { type: 'returning' },
      size: 'clip',
      to: { returnAddress: true },
    } as TimelineNode;
    const { cues } = compile([node], new Changeset([], [card], []));
    const face = cues.find((c) => c.sprite === card.face)!;
    assert.deepEqual(face.target!['scale'], [4, 1]);
    assert.deepEqual(
      face.target!['opacity'],
      [0, 1],
      'the last frame is the thing',
    );
  });

  test('the selectors split arrivals by whether a press opened them', function (assert) {
    const opened = {
      ...sprite('a'),
      type: 'inserted' as const,
      origin: box(0, 0, 1, 1),
    };
    const plain = { ...sprite('b'), type: 'inserted' as const };
    const cs = new Changeset([opened, plain], [], []);
    assert.deepEqual(cs.sprites({ type: 'opening' }), [opened]);
    assert.deepEqual(cs.sprites({ type: 'arriving' }), [plain]);
  });
});

module('Unit | choreo | stack', function () {
  test('strata stand apart, and order ranks within a stratum', function (assert) {
    assert.true(
      stackOf('rest', 9) < stackOf('received'),
      'rest under a crossing',
    );
    assert.true(stackOf('received', 9) < stackOf('counterpart'));
    assert.true(stackOf('counterpart', 9) < stackOf('home'), 'home over all');
    assert.true(stackOf('rest', 1) < stackOf('rest', 2), 'order within');
    assert.strictEqual(stackOf('rest', -4), stackOf('rest', 0), 'clamped');
  });

  test('a layer stands above its plane by its order, inside the gap', function (assert) {
    assert.true(sublayerOf(0) > 0, 'even the back layer stands off its plane');
    assert.true(sublayerOf(0) < sublayerOf(1), 'order rises in depth');
    assert.strictEqual(sublayerOf(-2), sublayerOf(0), 'clamped');
    assert.true(
      sublayerOf(2) < 1,
      'a deck of three stays under the next plane',
    );
  });
});

module('Unit | choreo | compile | frame GPU crop', function () {
  function framedCard(
    from: [number, number],
    to: [number, number],
  ): {
    centerPin: HTMLElement;
    layers: HTMLElement[];
    leftPin: HTMLElement;
    rightPin: HTMLElement;
    sprite: Sprite;
    surface: HTMLElement;
  } {
    const s = sprite('card');
    const surface = document.createElement('div');
    const layers = [
      document.createElement('div'),
      document.createElement('div'),
      document.createElement('div'),
    ];
    const header = document.createElement('header');
    header.setAttribute('data-stack-item-header', '');
    const leftPin = document.createElement('div');
    leftPin.setAttribute('data-choreo-pin', 'left');
    const centerPin = document.createElement('div');
    centerPin.setAttribute('data-choreo-pin', 'center');
    const rightPin = document.createElement('div');
    rightPin.setAttribute('data-choreo-pin', 'right');
    header.append(leftPin, centerPin, rightPin);
    s.element.append(header);
    s.surface = { element: surface, node: { ...s.node, element: surface, id: null }, radius: 0 };
    s.crop = layers;
    const makeBox = (x: number, y: number, width: number, height: number) => ({
      context: { height, width, x, y },
      page: { height, width, x, y },
      parent: { height, width, x, y },
    });
    s.initial = makeBox(from[0], 0, from[1], 800);
    s.final = makeBox(to[0], 0, to[1], 800);
    return { centerPin, layers, leftPin, rightPin, sprite: s, surface };
  }

  const frameMove = (): TimelineNode =>
    ({
      kind: 'move',
      ms: 430,
      of: { id: 'card' },
      size: 'frame',
    }) as TimelineNode;

  test('same-column shrink uses GPU crop layers and independent header pins with zero per-frame width tween', function (assert) {
    // 1200px centered at 720 -> 666px centered at 720
    const { centerPin, layers, leftPin, rightPin, sprite: s, surface } =
      framedCard([120, 1200], [387, 666]);
    const { cues } = compile([frameMove()], new Changeset([], [], [s]));

    const cardMove = cues.find(
      (c) => c.kind === 'move' && c.sprite.element === s.element,
    );
    assert.ok(cardMove, 'emits card move cue');
    assert.notOk('width' in (cardMove!.target ?? {}), 'no per-frame width animation');
    assert.notOk('x' in (cardMove!.target ?? {}), 'centered card stays at dx = 0');

    const widthHold = cues.find(
      (c) => c.kind === 'hold' && c.sprite.element === s.element,
    );
    assert.strictEqual(widthHold?.hold?.values['width'], '1200.00px');
    assert.strictEqual(widthHold?.hold?.values['maxWidth'], 'none');

    const l0Move = cues.find(
      (c) => c.kind === 'move' && c.sprite.element === layers[0],
    );
    assert.deepEqual(l0Move?.target?.['x'], [0, 267], 'left crop layer closes symmetrically');

    const surfaceMove = cues.find(
      (c) => c.kind === 'move' && c.sprite.element === surface,
    );
    assert.deepEqual(surfaceMove?.target?.['x'], [0, 267]);

    const leftMove = cues.find(
      (c) => c.kind === 'move' && c.sprite.element === leftPin,
    );
    const centerMove = cues.find(
      (c) => c.kind === 'move' && c.sprite.element === centerPin,
    );
    const rightMove = cues.find(
      (c) => c.kind === 'move' && c.sprite.element === rightPin,
    );
    assert.deepEqual(leftMove?.target?.['x'], [0, 267], 'realm icon tracks left edge');
    assert.notOk(centerMove, 'centered title needs no x shift in same-column resize');
    assert.deepEqual(rightMove?.target?.['x'], [-0, -267], 'actions track right edge');
  });

  test('side-by-side split pins left edge and glides center title and right actions on GPU', function (assert) {
    // 1392px at left=24 -> 684px at left=24 (1-stack -> 2-stack left column)
    const { centerPin, leftPin, rightPin, sprite: s } = framedCard(
      [24, 1392],
      [24, 684],
    );
    const { cues } = compile([frameMove()], new Changeset([], [], [s]));

    const leftMove = cues.find(
      (c) => c.kind === 'move' && c.sprite.element === leftPin,
    );
    const centerMove = cues.find(
      (c) => c.kind === 'move' && c.sprite.element === centerPin,
    );
    const rightMove = cues.find(
      (c) => c.kind === 'move' && c.sprite.element === rightPin,
    );
    assert.notOk(leftMove, 'realm icon stays pinned at left edge');
    assert.deepEqual(centerMove?.target?.['x'], [0, -354], 'title glides to left column center');
    assert.deepEqual(rightMove?.target?.['x'], [-0, -708], 'actions glide with right edge');
  });
});
