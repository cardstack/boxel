/**
 * boxel-motion's OrchestrationMatrix, as a cue list: the timeline tree becomes
 * one (sprite, start, duration) per step per sprite. Sequences add, parallels
 * overlay; a spring's length is computed with the engine's own generator so a
 * sequence can follow one — the thing the legacy could not do.
 */
import {
  calcGeneratorDuration,
  maxGeneratorDuration,
  spring,
} from 'motion-dom';

import type { AnchorRef } from './anchors.ts';
import { gestureBounds, gestureVelocity, isGestureRef } from './gesture.ts';
import { isReturnRef } from './press.ts';
import { type Depth, stackOf, UNDER } from './stack.ts';
import type {
  Block,
  Bounds,
  ChangesetLike,
  Compiled,
  Cue,
  DeliveryOrder,
  FlightPath,
  GateMark,
  HoldStep,
  MoveStep,
  PropSource,
  PropTarget,
  PropValue,
  Query,
  Rect,
  SpringSpec,
  SpringStep,
  Sprite,
  Step,
  TimelineNode,
  TweenStep,
} from './types.ts';

const isBlock = (node: TimelineNode): node is Block =>
  node.kind === 'sequence' || node.kind === 'parallel';
const isGate = (node: TimelineNode): node is import('./types.ts').GateNode =>
  node.kind === 'gate';

const DEFAULT_SPRING: SpringSpec = { damping: 30, stiffness: 300 };

/**
 * What `c.Follow` is allowed to drive: paint, never layout. See the throw
 * in the 'follow' case for why the line is drawn exactly here.
 */
const DERIVABLE = new Set([
  'filter',
  'opacity',
  'rotate',
  'rotateX',
  'rotateY',
  'rotateZ',
  'scale',
  'scaleX',
  'scaleY',
  'skewX',
  'skewY',
  'x',
  'y',
  'z',
]);

/** the shared offstage <svg> that path geometry is sampled inside */
let pathHost: SVGSVGElement | undefined;
function samplePath(d: string, samples = 64): { x: number; y: number }[] {
  if (!pathHost) {
    pathHost = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    pathHost.setAttribute('aria-hidden', 'true');
    pathHost.style.cssText =
      'position:absolute;width:0;height:0;overflow:hidden';
    document.body.appendChild(pathHost);
  }
  const el = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  el.setAttribute('d', d);
  pathHost.appendChild(el);
  try {
    const length = el.getTotalLength();
    return Array.from({ length: samples + 1 }, (_, i) => {
      const pt = el.getPointAtLength((length * i) / samples);
      return { x: pt.x, y: pt.y };
    });
  } finally {
    el.remove();
  }
}

/**
 * Similarity-map a drawn path so its start is the sprite's start and its end
 * is the measured landing (§4.4): the path bends the journey, never the
 * destination. Complex multiplication: m = D / v rotates and scales the
 * author's stroke onto the real displacement.
 */
function mapFlight(
  raw: { x: number; y: number }[],
  dx: number,
  dy: number,
): { x: number; y: number }[] {
  const s0 = raw[0]!;
  const e = raw[raw.length - 1]!;
  const vx = e.x - s0.x;
  const vy = e.y - s0.y;
  const mag = vx * vx + vy * vy;
  if (mag < 1e-6) {
    // a degenerate stroke: fall back to the straight line
    return raw.map((_, i) => ({
      x: (dx * i) / (raw.length - 1),
      y: (dy * i) / (raw.length - 1),
    }));
  }
  // m = (dx + i·dy) / (vx + i·vy)
  const mr = (dx * vx + dy * vy) / mag;
  const mi = (dy * vx - dx * vy) / mag;
  return raw.map((pt) => {
    const px = pt.x - s0.x;
    const py = pt.y - s0.y;
    return { x: px * mr - py * mi, y: px * mi + py * mr };
  });
}

const resolve = (
  v: PropSource,
  sprite: Sprite,
  cs: ChangesetLike,
): PropTarget | undefined => (typeof v === 'function' ? v(sprite, cs) : v);

const single = (v: PropTarget): PropValue => (Array.isArray(v) ? v[0]! : v);

const num = (v: unknown): number => {
  if (typeof v === 'number') {
    return v;
  }
  const n = parseFloat(String(v));
  return Number.isNaN(n) ? 0 : n;
};

/** the value a spring starts from when the step does not say: the engine's, else the computed style's */
function currentValue(sprite: Sprite, key: string): number {
  const ve = sprite.node.visualElement;
  if (ve?.hasValue(key)) {
    return num(ve.getValue(key)!.get());
  }
  const latest = (ve?.latestValues as Record<string, unknown> | undefined)?.[
    key
  ];
  if (latest !== undefined) {
    return num(latest);
  }
  const computed = getComputedStyle(sprite.element).getPropertyValue(
    key.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase()),
  );
  return num(computed);
}

function springDuration(from: number, to: number, spec: SpringSpec): number {
  if (from === to) {
    return 0;
  }
  const generator = spring({ keyframes: [from, to], ...spec });
  return Math.min(calcGeneratorDuration(generator), maxGeneratorDuration);
}

/** a cue before it is placed on the run's clock; `offset` is its rung of the stagger ladder */
type Unplaced = Omit<Cue, 'start'> & { offset: number };

/**
 * The rung each index takes on the stagger ladder, under a delivery order.
 * 'center' delivers from the middle outward; 'random' shuffles per run —
 * seeded input is the native driver's requirement, not this one's.
 */
export function ladder(n: number, order: DeliveryOrder): number[] {
  const ranks = Array.from({ length: n }, (_, i) => i);
  switch (order) {
    case 'reverse':
      return ranks.map((i) => n - 1 - i);
    case 'center': {
      const mid = (n - 1) / 2;
      const byDistance = [...ranks].sort(
        (a, b) => Math.abs(a - mid) - Math.abs(b - mid),
      );
      const out = new Array<number>(n);
      byDistance.forEach((index, rank) => (out[index] = rank));
      return out;
    }
    case 'random': {
      const shuffled = [...ranks];
      for (let i = n - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
      }
      const out = new Array<number>(n);
      shuffled.forEach((index, rank) => (out[index] = rank));
      return out;
    }
    default:
      return ranks;
  }
}

interface Resolved {
  cues: Unplaced[];
  /** the step's own length, delay included */
  duration: number;
  /** a hold without @ms: its window is its block's span */
  open: boolean;
}

function resolveTarget(
  step: SpringStep | TweenStep,
  sprite: Sprite,
  cs: ChangesetLike,
): { longest: number; target: Record<string, unknown> } {
  const target: Record<string, unknown> = {};
  let longest = 0;
  for (const key in step.props) {
    const to = resolve(step.props[key]!, sprite, cs);
    // a property function may decline a sprite: nothing of it to animate
    // this pass, so it gets no cue rather than a cue to `undefined`
    if (to === undefined) {
      continue;
    }
    // A keyframe array is the from-and-to (and any waypoints) in one value —
    // `@opacity={{array 0 1}}` — which is why there is no property-hash @from.
    if (Array.isArray(to)) {
      if (step.kind === 'spring' && to.length > 2) {
        throw new Error(
          'choreo: a spring animates between two keyframes; ' +
            `\`${key}\` was given ${to.length}`,
        );
      }
      target[key] = to;
      if (step.kind === 'spring') {
        longest = Math.max(
          longest,
          springDuration(
            num(to[0]),
            num(to[to.length - 1]),
            step.spring ?? DEFAULT_SPRING,
          ),
        );
      }
    } else {
      target[key] = to;
      if (step.kind === 'spring') {
        longest = Math.max(
          longest,
          springDuration(
            currentValue(sprite, key),
            num(to),
            step.spring ?? DEFAULT_SPRING,
          ),
        );
      }
    }
  }
  return { longest, target };
}

/**
 * The two boxes a shape-matched flight aligns: the declared subjects
 * ([data-choreo-substance], or pack="content" ink) when either end has
 * one — a crossing matches OBJECTS, not slide frames — with the undeclared
 * end derived by fraction (content laid out proportionally keeps one
 * fraction at both scales; the return trip's card, whose demo has not
 * boarded yet, has nothing to measure). Neither end declared: the frames
 * themselves.
 */
function matchBoxes(
  initial: Bounds,
  final: Bounds,
  from: Rect,
  to: Rect,
  z: number,
): { from: Rect; to: Rect } {
  const subI = initial.substance && descale(initial.substance, z);
  const subF = final.substance && descale(final.substance, z);
  if (!subI && !subF) {
    return { from, to };
  }
  const map = (s: Rect, a: Rect, b: Rect): Rect => ({
    height: (s.height / (a.height || 1)) * b.height,
    width: (s.width / (a.width || 1)) * b.width,
    x: b.x + ((s.x - a.x) / (a.width || 1)) * b.width,
    y: b.y + ((s.y - a.y) / (a.height || 1)) * b.height,
  });
  return {
    from: subI ?? map(subF!, to, from),
    to: subF ?? map(subI!, from, to),
  };
}

const centreOf = (r: Rect) => ({
  x: r.x + r.width / 2,
  y: r.y + r.height / 2,
});

/** a page-space box, divided back into local space by the measure-time zoom */
function descale(r: Rect, z: number): Rect {
  return z === 1
    ? r
    : { height: r.height / z, width: r.width / z, x: r.x / z, y: r.y / z };
}

/**
 * A clip window keeps the corners of the frame it crops: an `inset()`
 * without `round` would cut a rounded card square for the whole flight
 */
/** the window an element's clip-path cuts now: top, right, bottom, left */
function insetOf(el: Element | undefined): [number, number, number, number] {
  const clip = el ? getComputedStyle(el).clipPath : '';
  const m = /^inset\(([^)]*?)(?:\s+round[^)]*)?\)$/.exec(clip ?? '');
  if (!m) {
    return [0, 0, 0, 0];
  }
  const v = m[1]!
    .trim()
    .split(/\s+/)
    .map((x) => parseFloat(x) || 0);
  const [t = 0, r = t, b = t, l = r] = v;
  return [t, r, b, l];
}

/** an element's own corner, for a window cut on it */
function radiusOf(el: Element | undefined): number | undefined {
  if (!el) {
    return undefined;
  }
  return parseFloat(getComputedStyle(el).borderTopLeftRadius) || undefined;
}

function rounded(value: unknown, radius: number | undefined): unknown {
  if (!radius || radius <= 0) {
    return value;
  }
  const corner = (v: unknown) =>
    typeof v === 'string' && v.startsWith('inset(') && !v.includes('round')
      ? `${v.slice(0, -1)} round ${radius.toFixed(2)}px)`
      : v;
  return Array.isArray(value) ? value.map(corner) : corner(value);
}

function resolveMove(
  step: MoveStep,
  sprite: Sprite,
  cs: ChangesetLike,
):
  | {
      /** the window's sizes and the crop's box, under 'clip' with a crop */
      crop?: {
        box: { height: number; width: number };
        window: [
          { height: number; width: number },
          { height: number; width: number },
        ];
      };
      flight?: FlightPath;
      longest: number;
      /** the surface's own move under `size: 'surface'` */
      surface?: Record<string, unknown>;
      target: Record<string, unknown>;
      velocity?: { x: number; y: number };
    }
  | 'still'
  | null {
  // A beacon — or the live gesture — rewrites one end of the flight. `@from`
  // gives an inserted sprite a start it never had (out of the compose button,
  // or from wherever the finger let go); `@to` gives a removed one an end it
  // never reaches. Everything after this is the ordinary FLIP — rewriting the
  // bounds IS the whole implementation. A name nothing claimed leaves that
  // end alone.
  const size = (sprite.final ?? sprite.initial)?.page ?? {
    height: 0,
    width: 0,
    x: 0,
    y: 0,
  };
  const hot = step.from && isGestureRef(step.from);
  const borrowedFrom = step.from
    ? hot
      ? gestureBounds(size)
      : isReturnRef(step.from)
        ? (sprite.origin ?? null)
        : cs.beacon((step.from as { beacon: string }).beacon)
    : null;
  const borrowedTo = step.to
    ? isReturnRef(step.to)
      ? (sprite.home ?? null)
      : cs.beacon(step.to.beacon)
    : null;
  const initial = borrowedFrom ?? sprite.initial;
  const final = borrowedTo ?? sprite.final;
  if (!initial || !final) {
    return null;
  }
  // Page space by default: the one space two regions agree on, and the region
  // itself can move in the very pass that moves its children. 'parent'
  // resolves against the sprite's own container instead (§6.1). Either way,
  // the measurement was taken through the camera's transform and the values
  // will be written as local inline pixels — so both boxes are divided back
  // by the zoom the world was measured under (§6.3).
  const z = cs.measureZoom ?? 1;
  const parentSpace = step.space === 'parent' && !borrowedFrom && !borrowedTo;
  const from = descale(parentSpace ? initial.parent : initial.page, z);
  const to = descale(parentSpace ? final.parent : final.page, z);
  const target: Record<string, unknown> = {};
  const pairs: [number, number][] = [];
  // 'scale' matches shape by transform (MoveStep.size): position runs
  // centre-to-centre over the MATCH boxes — the declared subjects when
  // either end has one, the frames otherwise. Layout modes run
  // corner-to-corner with the real size animating alongside.
  // A live framed card shifting horizontally into a side-by-side column at the
  // same height (e.g. 1-stack <-> 2-stack split/merge) keeps full height via
  // `surface` instead of uniform-scaling its height in half.
  const sideBySideResize =
    step.size === 'crop' &&
    sprite.type !== 'removed' &&
    !sprite.counterpart &&
    Boolean(sprite.surface) &&
    Math.abs(centreOf(to).x - centreOf(from).x) > 5 &&
    Math.abs(to.height - from.height) < 2 &&
    Math.abs(to.width - from.width) > 1;
  const effectiveSize = sideBySideResize ? 'surface' : step.size;
  const frameMode = effectiveSize === 'frame';
  const scaleMode =
    effectiveSize === 'scale' ||
    effectiveSize === 'crop' ||
    effectiveSize === 'uniform';
  const surfaceCenter = effectiveSize === 'surface-center';
  const cropMode = effectiveSize === 'crop';
  const uniformMode = cropMode || effectiveSize === 'uniform';
  const m = scaleMode ? matchBoxes(initial, final, from, to, z) : null;
  const dx = m
    ? centreOf(m.to).x - centreOf(m.from).x
    : surfaceCenter || frameMode
      ? centreOf(to).x - centreOf(from).x
      : to.x - from.x;
  // 'crop' and 'uniform' pin the TOPS of the two subjects, not their centres
  const dy = m
    ? uniformMode
      ? m.to.y - m.from.y
      : centreOf(m.to).y - centreOf(m.from).y
    : to.y - from.y;
  /**
   * Which end the element is actually sitting on decides the sign.
   *
   * The usual FLIP case is a kept sprite: the pass has already put it at its
   * destination, so it is pulled back by the delta and animated to zero. A
   * REMOVED sprite is the other way round — the region has locked it in the
   * orphan layer at the place it was, so it starts at zero and travels the
   * delta. That is the only case that can have a `final` at all, and it only
   * has one because a beacon lent it one.
   */
  const holdsStart = sprite.type === 'removed';
  const leg = (d: number): [number, number] => (holdsStart ? [0, d] : [-d, 0]);
  let flight: FlightPath | undefined;
  if (step.path && (dx !== 0 || dy !== 0)) {
    // the path owns position; FLIP still owns size
    flight = {
      points: mapFlight(samplePath(step.path), dx, dy),
      rest: holdsStart ? { x: 0, y: 0 } : { x: dx, y: dy },
      rotate: step.rotate,
    };
    pairs.push(leg(Math.hypot(dx, dy)));
  } else if (m) {
    // The transform scales about the element's own centre, so an
    // off-centre match box needs a correction on the translate: the
    // flight pins the MATCH box — the subject — through the move, and
    // the frame simply comes along. With frame-matching the correction
    // is zero and this is the plain centre-to-centre leg.
    //
    // 'crop' (the matching-snapshot rule, §4.7): the scale is UNIFORM
    // and derived from WIDTH alone — the entering subject is stretched
    // or shrunk to the exiting subject's width, filling it, never
    // matched by cover — with the tops pinned and any vertical overflow
    // carried by an animated crop window that pays at the BOTTOM only.
    // Nothing ever stretches; 'scale' stretches per axis instead, and
    // the crossfade hides it.
    const uniform = uniformMode;
    const rx = m.from.width / (m.to.width || 1) || 1;
    const ry = m.from.height / (m.to.height || 1) || 1;
    const su = rx;
    const sx = uniform ? su : rx;
    const sy = uniform ? su : ry;
    const fx = holdsStart ? 1 / sx : sx;
    const fy = holdsStart ? 1 / sy : sy;
    const anchor = centreOf(holdsStart ? from : to);
    const matched = holdsStart ? m.from : m.to;
    // the pinned point: top-centre under 'crop'/'uniform', centre under 'scale'
    const pinned = uniform
      ? { x: centreOf(matched).x, y: matched.y }
      : centreOf(matched);
    const cx = (1 - fx) * (pinned.x - anchor.x);
    const cy = (1 - fy) * (pinned.y - anchor.y);
    const x = holdsStart ? dx + cx : -dx + cx;
    const y = holdsStart ? dy + cy : -dy + cy;
    if (x !== 0) {
      target['x'] = holdsStart ? [0, x] : [x, 0];
      pairs.push(holdsStart ? [0, x] : [x, 0]);
    }
    if (y !== 0) {
      target['y'] = holdsStart ? [0, y] : [y, 0];
      pairs.push(holdsStart ? [0, y] : [y, 0]);
    }
    if (uniform) {
      if (fx !== 1) {
        target['scale'] = holdsStart ? [1, fx] : [fx, 1];
        // a spring's length is read from every value it carries: a match
        // that only scales (its centers already agree) still has a flight to time
        pairs.push(holdsStart ? [1, fx] : [fx, 1]);
      }
      if (cropMode) {
        // the crop window at the FAR pose: the other end's SUBJECT sets
        // the floor — anything of this element that runs past that
        // subject's bottom is cropped, and nothing else is. Pulled back
        // through the transform into this element's own space.
        const frame = holdsStart ? from : to;
        const window = holdsStart ? m.to : m.from;
        const f = holdsStart ? fx : sx;
        const d = { x, y };
        const pre = (edge: number) => anchor.y + (edge - anchor.y - d.y) / f;
        const clamp = (v: number) => Math.max(0, v);
        const b = clamp(frame.y + frame.height - pre(window.y + window.height));
        if (b > 0.5) {
          const far = `inset(0px 0px ${b.toFixed(2)}px 0px)`;
          const rest = 'inset(0px 0px 0px 0px)';
          target['clipPath'] = holdsStart ? [rest, far] : [far, rest];
        }
      }
    } else {
      if (fx !== 1) {
        target['scaleX'] = holdsStart ? [1, fx] : [fx, 1];
        pairs.push(holdsStart ? [1, fx] : [fx, 1]);
      }
      if (fy !== 1) {
        target['scaleY'] = holdsStart ? [1, fy] : [fy, 1];
        pairs.push(holdsStart ? [1, fy] : [fy, 1]);
      }
    }
  } else {
    if (dx !== 0) {
      target['x'] = leg(dx);
      pairs.push(leg(dx));
    }
    if (dy !== 0) {
      target['y'] = leg(dy);
      pairs.push(leg(dy));
    }
  }
  let surface: Record<string, unknown> | undefined;
  let crop:
    | {
        box: { height: number; width: number };
        window: [
          { height: number; width: number },
          { height: number; width: number },
        ];
      }
    | undefined;
  if (scaleMode) {
    // handled above: the match block owns both translation and scale
  } else if (frameMode && !holdsStart) {
    // 'frame': 100% GPU-composited card resize (zero per-frame width/height
    // layout animation). When crop layers are present, the outer card holds
    // the wider box once for the flight while GPU transforms crop the body
    // below the header, scale the paint-only surface, and translate each
    // `[data-choreo-pin]` header element (realm icon, title, actions)
    // independently at 1:1 scale.
    if (sprite.crop && sprite.crop.length >= 3) {
      const W = Math.max(from.width, to.width);
      const sameColumn = Math.abs(centreOf(to).x - centreOf(from).x) <= 5;
      const toCenterX = to.x + to.width / 2;
      const boxLeft = toCenterX - W / 2;
      const x0 = sameColumn ? 0 : from.x - boxLeft;
      const x1 = sameColumn ? 0 : to.x - boxLeft;
      if (Math.abs(x0) > 0.5 || Math.abs(x1) > 0.5) {
        target['x'] = [x0, x1];
        pairs.push([x0, x1]);
      } else {
        delete target['x'];
      }
      if (Math.abs(from.width - to.width) > 0.5) {
        pairs.push([from.width, to.width]);
      }
      if (Math.abs(from.height - to.height) > 0.5) {
        pairs.push([from.height, to.height]);
      }
    } else {
      if (Math.abs(from.width - to.width) > 0.5) {
        target['width'] = [from.width, to.width];
        pairs.push([from.width, to.width]);
      }
      if (Math.abs(from.height - to.height) > 0.5) {
        target['height'] = [from.height, to.height];
        pairs.push([from.height, to.height]);
      }
    }
  } else if (surfaceCenter && !holdsStart && sprite.surface) {
    // 'surface-center': horizontally-centered sizing for centered stack cards.
    // - Growing horizontally (uncovering a buried card, e.g. 666px -> 1200px):
    //   uniform scale (`from.width / to.width` -> 1, always < 1) pinned to
    //   top-centre so the entire card zooms up cleanly with zero cropping,
    //   zero horizontal shift, and zero text stretch.
    // - Shrinking horizontally (burying a card, e.g. 1200px -> 666px):
    //   only the paint-only surface scales symmetrically about horizontal
    //   centre (`x: [dw / 2, 0]` + `scaleX`) while content stays dead centre
    //   at 1:1 scale (never blowing up 1.8x or shifting left/right).
    const dw = to.width - from.width;
    const dh = to.height - from.height;
    if (dw > 0.5 && to.width > 0) {
      const s = from.width / to.width;
      const cy = (1 - s) * (-to.height / 2);
      const y = -dy + cy;
      if (y !== 0) {
        target['y'] = [y, 0];
        pairs.push([y, 0]);
      }
      target['scale'] = [s, 1];
      pairs.push([s, 1]);
    } else {
      surface = {};
      if (dw < -0.5 && to.width > 0) {
        const sx = from.width / to.width;
        surface['x'] = [dw / 2, 0];
        surface['scaleX'] = [sx, 1];
        pairs.push([sx, 1]);
      }
      if (dh < -0.5 && to.height > 0) {
        const sy = from.height / to.height;
        surface['scaleY'] = [sy, 1];
        pairs.push([sy, 1]);
      }
      if (!Object.keys(surface).length) {
        surface = undefined;
      }
    }
  } else if (effectiveSize === 'surface' && !holdsStart && sprite.surface) {
    // 'surface': the participant is laid out once at its new size and only
    // travels; its change of size is seen whole and no text ever scales.
    // Each axis takes the one mechanism that cannot disagree with itself:
    // on an axis it GROWS on, one window opens over the whole participant,
    // surface and content alike, so the content can never show past the
    // paint; on an axis it SHRINKS on, the content already fits and only
    // the paint-only surface scales down from the old box, and the window
    // stands wide open there for the whole flight so it never clips it.
    const dw = to.width - from.width;
    const dh = to.height - from.height;
    const px = (v: number) => v.toFixed(2);
    // a shrinking axis keeps its window open by the surface's overflow
    const openX = dw < 0 ? px(dw) : '0';
    const openY = dh < 0 ? px(dh) : '0';
    if (dw > 0.5 || dh > 0.5) {
      target['clipPath'] = [
        `inset(0px ${dw > 0 ? px(dw) : openX}px ${dh > 0 ? px(dh) : openY}px 0px)`,
        `inset(0px ${openX}px ${openY}px 0px)`,
      ];
    }
    surface = {};
    if (dw < -0.5 && to.width > 0) {
      const sx = from.width / to.width;
      surface['scaleX'] = [sx, 1];
      pairs.push([sx, 1]);
    }
    if (dh < -0.5 && to.height > 0) {
      const sy = from.height / to.height;
      surface['scaleY'] = [sy, 1];
      pairs.push([sy, 1]);
    }
    if (!Object.keys(surface).length) {
      surface = undefined;
    }
    if (dw > 0.5) {
      pairs.push([0, dw]);
    }
    if (dh > 0.5) {
      pairs.push([0, dh]);
    }
  } else if (step.size === 'clip' && sprite.crop) {
    // 'clip' over a crop: the same window, made by the crop's four layers
    // on the compositor rather than a clip-path the main thread samples
    // (Cue.crop). The participant stands at whichever end it is laid out
    // at; the window runs from the old size to the new, pinned top-left
    const box = holdsStart ? from : to;
    const size = (r: Rect) => ({
      height: Math.min(r.height, box.height),
      width: Math.min(r.width, box.width),
    });
    crop = {
      box: { height: box.height, width: box.width },
      window: [size(from), size(to)],
    };
    if (from.width !== to.width) {
      pairs.push([from.width, to.width]);
    }
    if (from.height !== to.height) {
      pairs.push([from.height, to.height]);
    }
  } else if (
    step.size === 'clip' ||
    step.size === 'surface' ||
    surfaceCenter
  ) {
    // 'clip': the element stands at its new size, laid out once, and the
    // frame's change is a window: it starts as big as the old box (where
    // it can, since a clip can only hide) and opens to the new one,
    // top-left pinned, while the translate carries it. Nothing scales, so
    // text and cards never do. On an axis the element lands SMALLER on, a
    // clip can show nothing of the old box, so that axis closes from the
    // old size as a layout size, baked like any size pair (ADR 012 §1.7:
    // a frame that lands smaller closes from its old box, never snaps).
    // Either way the change of size is a distance, so a frame that only
    // changes size still compiles to a cue
    const grow = (a: number, b: number) => Math.max(0, a - b).toFixed(2);
    const rest = 'inset(0px 0px 0px 0px)';
    const big = holdsStart ? from : to;
    const small = holdsStart ? to : from;
    const far = `inset(0px ${grow(big.width, small.width)}px ${grow(big.height, small.height)}px 0px)`;
    if (far !== 'inset(0px 0.00px 0.00px 0px)') {
      target['clipPath'] = holdsStart ? [rest, far] : [far, rest];
      pairs.push([
        0,
        Math.max(big.width - small.width, big.height - small.height),
      ]);
    }
    if (!holdsStart) {
      if (to.width < from.width - 0.5) {
        target['width'] = [from.width, to.width];
        pairs.push([from.width, to.width]);
      }
      if (to.height < from.height - 0.5) {
        target['height'] = [from.height, to.height];
        pairs.push([from.height, to.height]);
      }
    }
  } else if (step.size !== false) {
    if (from.width !== to.width) {
      target['width'] = [from.width, to.width];
      pairs.push([from.width, to.width]);
    }
    if (from.height !== to.height) {
      target['height'] = [from.height, to.height];
      pairs.push([from.height, to.height]);
    }
  }
  if (!pairs.length) {
    // both ends are known and they are the same box: nothing to animate
    return 'still';
  }
  let longest = step.ms ?? 0;
  if (step.ms === undefined) {
    const spec = step.spring ?? DEFAULT_SPRING;
    for (const [a, b] of pairs) {
      longest = Math.max(longest, springDuration(a, b, spec));
    }
  }
  if (target['clipPath'] !== undefined) {
    target['clipPath'] = rounded(target['clipPath'], sprite.surface?.radius);
  }
  return {
    crop,
    flight,
    longest,
    surface,
    target,
    // a hot start leaves at the speed it was thrown (§6.1)
    velocity: hot ? gestureVelocity() : undefined,
  };
}

/** parse a computed rgb()/rgba() color into channels, or null */
function rgbOf(
  css: string | undefined,
): { a: number; b: number; g: number; r: number } | null {
  if (!css) {
    return null;
  }
  const m = /^rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)$/.exec(
    css,
  );
  if (!m) {
    return null;
  }
  return {
    a: m[4] === undefined ? 1 : parseFloat(m[4]),
    b: parseFloat(m[3]!),
    g: parseFloat(m[2]!),
    r: parseFloat(m[1]!),
  };
}

/**
 * A skin's EFFECTIVE color: its background alpha-blended against the ground
 * it stood on — opacity turned into an actual color (§4.7). Null when the
 * skin has no visible background (type over transparency crossfades as
 * opacity, there is nothing to solidify) or wears a color this parser does
 * not speak, in which case the crossfade stays a plain dissolve.
 */
function effective(
  paint: string | undefined,
  ground: string | undefined,
): string | null {
  const src = rgbOf(paint);
  if (!src || src.a === 0) {
    return null;
  }
  if (src.a === 1) {
    return `rgb(${src.r}, ${src.g}, ${src.b})`;
  }
  const dst = rgbOf(ground);
  if (!dst) {
    return null;
  }
  const mix = (s: number, d: number) => Math.round(s * src.a + d * (1 - src.a));
  return `rgb(${mix(src.r, dst.r)}, ${mix(src.g, dst.g)}, ${mix(src.b, dst.b)})`;
}

/**
 * A still's header travelling on its own (`Sprite.header`): one move from
 * the box it had at the press to the box the new header lands in, scaled
 * uniformly (top left pinned, so its text never stretches), on the flight's
 * own curve; the old face goes out over the first part of it and a copy of
 * the new one comes in, so the two texts never sit over each other, and the
 * copy hands over to the live header at the landing as the still does.
 */
function headerCues(
  header: NonNullable<Sprite['header']>,
  offset: number,
  longest: number,
  transition: Record<string, unknown>,
  zoom: number,
): Unplaced[] {
  const from = header.old.initial?.page;
  const to = header.fresh.initial?.page;
  if (!from || !to || !from.width || !to.width) {
    return [];
  }
  const dx = (to.x - from.x) / zoom;
  const dy = (to.y - from.y) / zoom;
  const k = to.width / from.width;
  const across = { duration: longest / 1000, ease: 'linear' as const };
  return [
    {
      duration: longest,
      kind: 'tween',
      offset,
      sprite: header.old,
      target: { scale: [1, k], x: [0, dx], y: [0, dy] },
      transition,
    },
    {
      duration: longest,
      kind: 'tween',
      offset,
      sprite: header.old,
      target: { opacity: [1, 1, 0, 0] },
      transition: { ...across, times: [0, 0.08, 0.32, 1] },
    },
    ...(dy !== 0
      ? [
          {
            duration: longest,
            kind: 'tween' as const,
            offset,
            sprite: header.fresh,
            target: { y: [-dy, 0] },
            transition,
          },
        ]
      : []),
    {
      duration: longest,
      kind: 'tween',
      offset,
      sprite: header.fresh,
      target: { opacity: [0, 0, 1, 1] },
      transition: { ...across, times: [0, 0.16, 0.45, 1] },
    },
    {
      duration: HAND_OVER_MS,
      kind: 'tween',
      offset: offset + longest,
      sprite: header.fresh,
      target: { opacity: [1, 0] },
      transition: { duration: HAND_OVER_MS / 1000, ease: 'easeOut' },
    },
  ];
}

/**
 * Above what it crosses for the span of a flight home (ADR 014 §1.4): the
 * orphan layer, or the crop scope a leaver stays in, would otherwise paint
 * it under the very thing it goes back into.
 */
const aloft = (
  sprite: Sprite,
  offset: number,
  duration: number,
  depth: Depth | undefined,
): Unplaced => ({
  duration,
  hold: { fill: false, values: { zIndex: stackOf('home', 0, depth) } },
  kind: 'hold',
  offset,
  sprite,
});

/**
 * The face of the thing a card opens out of, or goes back into, carried
 * inside the card (`Sprite.face`): pinned where the card's window is
 * pinned, it scales uniformly with the window's width on the flight's own
 * transition, so the card's window crops it and it can never drift from
 * it. Opening, it covers the window at the start, so the first frame is
 * the thing, and fades out while the window is still small; closing, it
 * fades in while the card is still large and is whole well before it lands
 * at the thing's own size in its own box, over the thing itself. The fades
 * are fractions of the flight's span, which a spring front-loads: on a
 * typical one, both are done by about 85% of the travel, so the two faces
 * never cross at the thing's small size.
 */
const FACE_FADE = { close: [0.08, 0.3], open: [0.1, 0.3] } as const;
/**
 * Fade through, in fractions of the flight: with a plate in the thing's
 * fill under the face, an open fades the face's content out over the plate
 * while the window is still small, then fades the plate to the card; a
 * close runs the mirror: the plate in over the card while the card is still
 * large, so its header never shows in a small window, then the face in over
 * the plate as the window comes down to the thing's size.
 * The thing's text and the card's never share a frame
 */
// Direct two-bitmap crossfade on a synchronized ease-out flight:
// - open: fitted tile bitmap blends directly out (0.08..0.42) over the
//   uniformly scaling live card bitmap as it lifts out of the tile slot.
// - close: shrinking card stays crisp through the main descent (0..0.55),
//   then the scaled-up fitted tile bitmap blends directly in across the
//   final ~25-30% (0.55..0.85) before settling cleanly into the tile well.
const FADE_THROUGH = {
  close: { face: [0.55, 0.85], plate: [0.55, 0.85] },
  open: { face: [0.08, 0.42], plate: [0.08, 0.42] },
} as const;
/**
 * A close's hand-off (Cue.crop.handOff), as fractions of the flight's span:
 * once the scaled-up fitted tile has blended in over the landing well,
 * dissolve the flyer cleanly (0.80 -> 0.98) into the live tile underneath.
 */
const HAND_OFF = [0.8, 0.98] as const;

/** ms a still of a receiver fades over it at the landing, as the receiver shows */
const HAND_OVER_MS = 120;

const fadeThrough = (
  face: Unplaced,
  plate: HTMLElement | undefined,
  way: 'close' | 'open',
  longest: number,
) => {
  if (!plate) {
    return { fade: faceFade(face, longest) };
  }
  const span = ([from, to]: readonly [number, number]) => ({
    delay: longest * from,
    duration: longest * (to - from),
  });
  return {
    fade: span(FADE_THROUGH[way].face),
    plate: { element: plate, fade: span(FADE_THROUGH[way].plate) },
  };
};

/** a face cue's fade, in ms from the flight's start */
const faceFade = (face: Unplaced, longest: number) => {
  const fade = (face.transition as { opacity: { delay: number } })[
    'opacity'
  ] as { delay: number; duration: number };
  return {
    delay: Math.min(longest, fade.delay * 1000),
    duration: fade.duration * 1000,
  };
};
const faceCue = (
  face: Sprite,
  way: 'close' | 'open',
  k: number,
  offset: number,
  longest: number,
  transition: Record<string, unknown>,
): Unplaced => {
  const [from, to] = FACE_FADE[way];
  return {
    duration: longest,
    kind: 'tween',
    offset,
    sprite: face,
    target: {
      opacity: way === 'open' ? [1, 0] : [0, 1],
      scale: way === 'open' ? [1, k] : [k, 1],
    },
    transition: {
      ...transition,
      opacity: {
        delay: (longest / 1000) * from,
        duration: (longest / 1000) * (to - from),
        ease: [0.33, 0, 0.2, 1],
        type: 'tween',
      },
    },
  };
};

const tweenTransition = (step: MoveStep | TweenStep, ms: number) => ({
  duration: ms / 1000,
  ease: step.ease ?? 'easeInOut',
  type: 'tween',
  ...('times' in step && step.times ? { times: step.times } : {}),
});
const springTransition = (spec: SpringSpec | undefined) => ({
  ...(spec ?? DEFAULT_SPRING),
  type: 'spring',
});

function resolveStep(
  step: Step,
  cs: ChangesetLike,
  exclude?: ReadonlySet<Sprite>,
): Resolved {
  // a step with no `of` (a wait, a tether) still needs A sprite to hang its
  // cue on — the run keys its bookkeeping by sprite — so it takes the
  // first the changeset offers and produces exactly one cue
  const sprites = cs
    .sprites(step.of ?? {})
    .filter((s) => !exclude || !exclude.has(s));
  const delay = step.delay ?? 0;
  const cues: Unplaced[] = [];
  const stagger = step.stagger ?? 0;
  /** text delivery: the sprite is split and the ladder happens INSIDE the
   *  step's span, so the sprites themselves are not laddered */
  const splitting =
    (step.kind === 'tween' || step.kind === 'spring') &&
    step.by !== undefined &&
    step.by !== 'item';
  const order =
    step.kind === 'tween' || step.kind === 'spring'
      ? (step.order ?? 'forward')
      : 'forward';
  const ranks = splitting ? [] : ladder(sprites.length, order);
  let longest = 0;
  let open = false;
  for (const [index, sprite] of sprites.entries()) {
    // a camera or tether is a statement about the scene, not a sprite:
    // one cue regardless of what `of` matched — as is any step that named
    // no subject at all
    if (
      (step.kind === 'camera' ||
        step.kind === 'camera3d' ||
        step.kind === 'tether' ||
        step.of === undefined) &&
      index > 0
    ) {
      break;
    }
    // each sprite starts one rung later than the one before it — in the
    // order the query returned them (document order), reordered by @order
    const offset = splitting ? 0 : stagger * (ranks[index] ?? index);
    switch (step.kind) {
      case 'tween': {
        const { target } = resolveTarget(step, sprite, cs);
        if (step.times !== undefined) {
          const times = step.times;
          if (
            times.length < 2 ||
            times[0] !== 0 ||
            times[times.length - 1] !== 1 ||
            times.some(
              (time, i) =>
                !Number.isFinite(time) ||
                time < 0 ||
                time > 1 ||
                (i > 0 && time <= times[i - 1]!),
            ) ||
            Object.values(target).some(
              (value) => Array.isArray(value) && value.length !== times.length,
            )
          ) {
            throw new Error(
              'choreo: Tween times must increase from 0 to 1 and match every keyframe array',
            );
          }
        }
        if (Object.keys(target).length) {
          // an infinite repeat is an ambient loop: it occupies one cycle of
          // the schedule and keeps playing past the run's end
          const loop = step.repeat === Infinity;
          const plays = loop ? 1 : 1 + (step.repeat ?? 0);
          const length = step.ms * plays;
          const transition: Record<string, unknown> = tweenTransition(
            step,
            step.ms,
          );
          if (step.repeat) {
            transition['repeat'] = step.repeat;
            transition['repeatType'] = step.repeatType ?? 'loop';
          }
          cues.push({
            delivery: splitting ? { by: step.by!, order, stagger } : undefined,
            duration: length,
            kind: 'tween',
            loop: loop || undefined,
            offset,
            sprite,
            target,
            transition,
          });
          longest = Math.max(longest, offset + (loop ? step.ms : length));
        }
        break;
      }
      case 'spring': {
        const { target, longest: d } = resolveTarget(step, sprite, cs);
        if (Object.keys(target).length) {
          cues.push({
            delivery: splitting ? { by: step.by!, order, stagger } : undefined,
            duration: d,
            kind: 'spring',
            offset,
            sprite,
            target,
            transition: springTransition(step.spring),
          });
          longest = Math.max(longest, offset + d);
        }
        break;
      }
      case 'move': {
        const r = resolveMove(step, sprite, cs);
        if (r === 'still') {
          // A leaver already standing where it lands still lands for as long
          // as the score says: a timed move names it for its duration, the
          // same as one that travels. Without this it vanishes at once, and
          // whatever waits on its landing (a card held unseen until the hand
          // settles onto it) waits with nothing on screen.
          if (sprite.type === 'removed' && step.ms !== undefined) {
            cues.push({
              duration: step.ms,
              hold: { fill: false, values: {} },
              kind: 'hold',
              offset,
              sprite,
            });
            longest = Math.max(longest, offset + step.ms);
          }
        } else if (r) {
          const transition: Record<string, unknown> =
            step.ms === undefined
              ? springTransition(step.spring)
              : tweenTransition(step, step.ms);
          if (r.velocity && step.ms === undefined) {
            // the engine reads transition[key] in preference to the whole
            if (r.target['x']) {
              transition['x'] = { ...transition, velocity: r.velocity.x };
            }
            if (r.target['y']) {
              transition['y'] = { ...transition, velocity: r.velocity.y };
            }
          }
          const thing =
            step.from && isReturnRef(step.from)
              ? sprite.origin
              : step.to && isReturnRef(step.to)
                ? sprite.home
                : undefined;
          const card = thing === sprite.origin ? sprite.final : sprite.initial;
          const face =
            sprite.face && thing && card && thing.page.width > 0
              ? faceCue(
                  sprite.face,
                  thing === sprite.origin ? 'open' : 'close',
                  card.page.width / thing.page.width,
                  offset,
                  r.longest,
                  transition,
                )
              : undefined;
          cues.push({
            // over a crop, the face rides the crop's own clock (Cue.crop)
            crop:
              r.crop && sprite.crop
                ? {
                    ...r.crop,
                    face: face && {
                      element: face.sprite.element,
                      ...fadeThrough(
                        face,
                        sprite.plate,
                        thing === sprite.origin ? 'open' : 'close',
                        r.longest,
                      ),
                      opacity: face.target!['opacity'] as [number, number],
                      scale: face.target!['scale'] as [number, number],
                    },
                    handOff:
                      face && thing === sprite.home
                        ? {
                            delay: r.longest * HAND_OFF[0],
                            duration: r.longest * (HAND_OFF[1] - HAND_OFF[0]),
                          }
                        : undefined,
                    layers: sprite.crop,
                    surface: sprite.surface?.element,
                  }
                : undefined,
            duration: r.longest,
            flight: r.flight,
            kind: 'move',
            offset,
            sprite,
            target: r.target,
            transition,
          });
          if (step.to && isReturnRef(step.to) && sprite.home) {
            // home is in the region's content and the leaver flies in the
            // orphan layer, under it: held above it, it is seen going in
            cues.push(aloft(sprite, offset, r.longest, cs.depth));
          }
          if (face && !(r.crop && sprite.crop)) {
            cues.push(face);
          }
          if (
            step.size === 'frame' &&
            sprite.type !== 'removed' &&
            sprite.initial &&
            sprite.final
          ) {
            const z = cs.measureZoom ?? 1;
            const from = descale(sprite.initial.page, z);
            const to = descale(sprite.final.page, z);
            const W = Math.max(from.width, to.width);
            const H = Math.max(from.height, to.height);
            if (
              sprite.crop &&
              sprite.crop.length >= 3 &&
              (Math.abs(from.width - to.width) > 0.5 ||
                Math.abs(from.height - to.height) > 0.5) &&
              W > 0 &&
              H > 0
            ) {
              const sameColumn =
                Math.abs(centreOf(to).x - centreOf(from).x) <= 5;
              const l0 = sameColumn ? (W - from.width) / 2 : 0;
              const r0 = sameColumn ? (W - from.width) / 2 : W - from.width;
              const l1 = sameColumn ? (W - to.width) / 2 : 0;
              const r1 = sameColumn ? (W - to.width) / 2 : W - to.width;
              const b0 = H - from.height;
              const b1 = H - to.height;

              // Hold the card at its wider/taller box once for the flight so
              // zero width/height layout runs per frame.
              if (to.width < from.width - 0.5 || to.height < from.height - 0.5) {
                const holdValues: Record<string, PropValue> = {
                  maxWidth: 'none',
                };
                if (to.width < from.width - 0.5) {
                  holdValues['width'] = `${W.toFixed(2)}px`;
                }
                if (to.height < from.height - 0.5) {
                  holdValues['height'] = `${H.toFixed(2)}px`;
                }
                cues.push({
                  duration: r.longest,
                  hold: { fill: false, values: holdValues },
                  kind: 'hold',
                  offset,
                  sprite,
                });
              }

              const childSprite = (el: HTMLElement): Sprite => ({
                element: el,
                id: null,
                node: { ...sprite.node, element: el, id: null },
                role: null,
                type: 'kept',
              });

              // GPU crop layers 0 (left), 1 (right + bottom), 2 (counter-translate)
              const [layer0, layer1, layer2] = sprite.crop;
              const s0 = childSprite(layer0!);
              const s1 = childSprite(layer1!);
              const s2 = childSprite(layer2!);
              cues.push(
                {
                  duration: r.longest,
                  hold: { fill: false, values: { overflow: 'hidden' } },
                  kind: 'hold',
                  offset,
                  sprite: s0,
                },
                {
                  duration: r.longest,
                  kind: 'move',
                  offset,
                  sprite: s0,
                  target: { x: [l0, l1] },
                  transition,
                },
                {
                  duration: r.longest,
                  hold: { fill: false, values: { overflow: 'hidden' } },
                  kind: 'hold',
                  offset,
                  sprite: s1,
                },
                {
                  duration: r.longest,
                  kind: 'move',
                  offset,
                  sprite: s1,
                  target: {
                    x: [-(l0 + r0), -(l1 + r1)],
                    y: [-b0, -b1],
                  },
                  transition,
                },
                {
                  duration: r.longest,
                  kind: 'move',
                  offset,
                  sprite: s2,
                  target: { x: [r0, r1], y: [b0, b1] },
                  transition,
                },
              );

              // Paint-only card surface carries rounded border + shadow on GPU
              if (sprite.surface) {
                cues.push({
                  duration: r.longest,
                  kind: 'move',
                  offset,
                  sprite: childSprite(sprite.surface.element),
                  target: {
                    scaleX: [(W - l0 - r0) / W, (W - l1 - r1) / W],
                    scaleY: [(H - b0) / H, (H - b1) / H],
                    x: [l0, l1],
                  },
                  transition,
                });
              }

              // Independent GPU translateX for each pinned header element
              // (realm icon left, title center, actions right) at 1:1 scale
              const headerEl = sprite.element.querySelector<HTMLElement>(
                '[data-stack-item-header]',
              );
              if (headerEl) {
                const pinMoves: [string, number, number][] = [
                  ['left', l0, l1],
                  ['center', (l0 - r0) / 2, (l1 - r1) / 2],
                  ['right', -r0, -r1],
                ];
                for (const [pin, startX, endX] of pinMoves) {
                  if (Math.abs(startX) < 0.5 && Math.abs(endX) < 0.5) {
                    continue;
                  }
                  const el = headerEl.querySelector<HTMLElement>(
                    `[data-choreo-pin="${pin}"]`,
                  );
                  if (el) {
                    cues.push({
                      duration: r.longest,
                      kind: 'move',
                      offset,
                      sprite: childSprite(el),
                      target: { x: [startX, endX] },
                      transition,
                    });
                  }
                }
              }
            }
          }
          if (r.surface && sprite.surface) {
            // the surface is its own participant for the run: a move whose
            // scales rest at 1, released like any flight's
            cues.push({
              duration: r.longest,
              kind: 'move',
              offset,
              sprite: {
                element: sprite.surface.element,
                id: null,
                node: sprite.surface.node,
                role: null,
                type: 'kept',
              },
              target: r.surface,
              transition,
            });
          }
          longest = Math.max(longest, offset + r.longest);
          // the counterpart-skin policy (§6.3): the claimed leaver rides the
          // same flight, and the two skins swap during it or at its landing
          const cp = sprite.counterpart;
          // a still of the receiver itself is carried whole and handed over
          // at the landing: crossing over during the flight would show the
          // live element laid out in its new form, which is what it spares
          const swap = cp?.raster ? 'settle' : (step.swap ?? 'during');
          // Glass reshapes; it never fades. A surface marked
          // `data-choreo-frost` is frosted glass, and glass faded with
          // opacity shows the sharp world through it in proportion, a double
          // exposure. Its old skin is the glass alone: it travels top-left
          // pinned with no scale, its window closing onto the receiver's box,
          // opaque and UNDER the receiver, which carries every face and row
          // that moves; the receiver's own window ('clip') opens wherever it
          // is the larger, so from the first frame it covers the skin there.
          // At the landing the two are one box, and the skin is dropped.
          const frost =
            cp?.element?.hasAttribute('data-choreo-frost') &&
            sprite.element?.hasAttribute('data-choreo-frost');
          if (
            frost &&
            cp &&
            !cp.sent &&
            swap !== 'none' &&
            sprite.final &&
            cp.initial
          ) {
            const cpz = cs.measureZoom ?? 1;
            const from = descale(cp.initial.page, cpz);
            const to = descale(sprite.final.page, cpz);
            const px = (v: number) => Math.max(0, v).toFixed(2);
            // a skin a replaced run left mid-close goes on from the window
            // it stands at, never reopening
            const [t, ir, b, l] = insetOf(cp.element);
            const glass: Record<string, unknown> = {
              clipPath: rounded(
                [
                  `inset(${px(t)}px ${px(ir)}px ${px(b)}px ${px(l)}px)`,
                  `inset(${px(t)}px ${px(from.width - l - to.width)}px ${px(from.height - t - to.height)}px ${px(l)}px)`,
                ],
                cp.surface?.radius ?? radiusOf(cp.element),
              ),
            };
            const dx = to.x - (from.x + l);
            const dy = to.y - (from.y + t);
            if (Math.abs(dx) > 0.5) {
              glass['x'] = [0, dx];
            }
            if (Math.abs(dy) > 0.5) {
              glass['y'] = [0, dy];
            }
            cues.push({
              duration: r.longest,
              kind: 'move',
              offset,
              sprite: cp,
              target: glass,
              transition,
            });
            cues.push({
              duration: r.longest,
              hold: {
                fill: false,
                values: { zIndex: UNDER },
              },
              kind: 'hold',
              offset,
              sprite: cp,
            });
            // one glass at a time: where the receiver lands inside the skin,
            // the closing skin is the glass and the receiver draws only what
            // it carries over it; where the receiver is the larger, it is the
            // glass from the first frame and the skin under it is not drawn
            const inside =
              to.width <= from.width - l - ir + 0.5 &&
              to.height <= from.height - t - b + 0.5;
            cues.push({
              duration: r.longest,
              hold: {
                fill: false,
                values: inside
                  ? {
                      backdropFilter: 'none',
                      backgroundColor: 'transparent',
                      backgroundImage: 'none',
                      boxShadow: 'none',
                      transition: 'none',
                      WebkitBackdropFilter: 'none',
                    }
                  : { opacity: 0 },
              },
              kind: 'hold',
              offset,
              sprite: inside ? sprite : cp,
            });
          } else if (
            cp &&
            !cp.sent &&
            swap !== 'none' &&
            sprite.final &&
            cp.initial
          ) {
            const cpz = cs.measureZoom ?? 1;
            const from = descale(cp.initial.page, cpz);
            const to = descale(sprite.final.page, cpz);
            const cpTarget: Record<string, unknown> = {};
            // under 'clip' the live receiver never scales, but its old skin
            // is the engine's own layer (a leaver, or a press's copy of its
            // source): it rides as under 'crop', one uniform scale and a
            // window of its own, so the source's face grows into the card
            if (
              step.size === 'scale' ||
              step.size === 'crop' ||
              step.size === 'clip' ||
              step.size === 'surface' ||
              step.size === 'surface-center'
            ) {
              // the old skin rides the same match-box flight as its
              // receiver, mirrored: identity at its own seat, landing with
              // its SUBJECT on the receiver's — transform only, layout
              // untouched, and the same off-centre correction (see the
              // receiver's match block). Under 'crop' the scale is
              // uniform and its own crop window closes to the receiver's
              // frame as it lands.
              const crop =
                step.size === 'crop' ||
                step.size === 'clip' ||
                step.size === 'surface' ||
                step.size === 'surface-center';
              const cpm = matchBoxes(cp.initial, sprite.final, from, to, cpz);
              const mf = centreOf(cpm.from);
              const mt = centreOf(cpm.to);
              const anchor = centreOf(from);
              const rx = cpm.to.width / (cpm.from.width || 1) || 1;
              const ry = cpm.to.height / (cpm.from.height || 1) || 1;
              // width-derived and top-pinned under 'crop', as on the
              // receiver: the exiting subject lands at the ENTERING
              // subject's width, tops together (the rule is symmetric)
              const eu = rx;
              const ex = crop ? eu : rx;
              const ey = crop ? eu : ry;
              const dxe = mt.x - anchor.x - ex * (mf.x - anchor.x);
              const dye = crop
                ? cpm.to.y - anchor.y - ey * (cpm.from.y - anchor.y)
                : mt.y - anchor.y - ey * (mf.y - anchor.y);
              if (dxe !== 0) {
                cpTarget['x'] = [0, dxe];
              }
              if (dye !== 0) {
                cpTarget['y'] = [0, dye];
              }
              if (crop) {
                if (ex !== 1) {
                  cpTarget['scale'] = [1, ex];
                }
                // the receiver's SUBJECT sets the floor here too
                const pre = (edge: number) =>
                  anchor.y + (edge - anchor.y - dye) / ex;
                const clamp = (v: number) => Math.max(0, v);
                const cb = clamp(
                  from.y + from.height - pre(cpm.to.y + cpm.to.height),
                );
                if (cb > 0.5) {
                  cpTarget['clipPath'] = rounded(
                    [
                      'inset(0px 0px 0px 0px)',
                      `inset(0px 0px ${cb.toFixed(2)}px 0px)`,
                    ],
                    cp.surface?.radius,
                  );
                }
              } else {
                if (ex !== 1) {
                  cpTarget['scaleX'] = [1, ex];
                }
                if (ey !== 1) {
                  cpTarget['scaleY'] = [1, ey];
                }
              }
            } else {
              if (to.x !== from.x) {
                cpTarget['x'] = [0, to.x - from.x];
              }
              if (to.y !== from.y) {
                cpTarget['y'] = [0, to.y - from.y];
              }
              if (step.size !== false) {
                if (from.width !== to.width) {
                  cpTarget['width'] = [from.width, to.width];
                }
                if (from.height !== to.height) {
                  cpTarget['height'] = [from.height, to.height];
                }
              }
            }
            if (Object.keys(cpTarget).length) {
              cues.push({
                duration: r.longest,
                kind: 'move',
                offset,
                sprite: cp,
                target: cpTarget,
                transition,
              });
            }
            if (swap === 'during') {
              // Both skins cross over the one flying box. A symmetric
              // opacity crossfade composites each against whatever stands
              // behind it, and mid-fade the pair sums short of solid — the
              // ground leaks through and the box visibly dips. So when both
              // skins wore a real background, alpha is turned into an
              // actual color (§4.7): the receiver holds opacity 1 wearing a
              // SOLID that tweens between the two skins' effective colors,
              // the old skin dissolves ABOVE it, and on landing the solid
              // is handed back to the stylesheet's own alpha (Cue.borrow).
              const oldSkin = effective(cp.initial?.paint, cs.ground);
              const newSkin = effective(sprite.final?.paint, cs.ground);
              const fade = {
                duration: r.longest / 1000,
                ease: 'easeInOut',
              };
              if (oldSkin && newSkin) {
                cues.push({
                  borrow: true,
                  duration: r.longest,
                  kind: 'tween',
                  offset,
                  sprite,
                  target: { backgroundColor: [oldSkin, newSkin] },
                  transition: fade,
                });
                cues.push({
                  duration: r.longest,
                  hold: {
                    fill: false,
                    values: { zIndex: stackOf('counterpart', 0, cs.depth) },
                  },
                  kind: 'hold',
                  offset,
                  sprite: cp,
                });
              } else {
                cues.push({
                  duration: r.longest,
                  kind: 'tween',
                  offset,
                  sprite,
                  target: { opacity: [0, 1] },
                  transition: fade,
                });
              }
              cues.push({
                duration: r.longest,
                kind: 'tween',
                offset,
                sprite: cp,
                target: { opacity: [1, 0] },
                transition: fade,
              });
            } else {
              // 'settle': the old rendering is carried whole; the swap is
              // the landing itself — the receiver hides for the flight and
              // the released hold reveals it as the leaver is dropped
              cues.push({
                duration: r.longest,
                hold: { fill: false, values: { opacity: 0 } },
                kind: 'hold',
                offset,
                sprite,
              });
              if (cp.raster) {
                // a still of the receiver itself lands exactly over it: it
                // fades as the receiver is revealed under it, so the old face
                // crosses into the new one at the landing instead of standing
                // over it until the run ends
                cues.push({
                  duration: HAND_OVER_MS,
                  kind: 'tween',
                  offset: offset + r.longest,
                  sprite: cp,
                  target: { opacity: [1, 0] },
                  transition: {
                    duration: HAND_OVER_MS / 1000,
                    ease: 'easeOut',
                  },
                });
                longest = Math.max(longest, offset + r.longest + HAND_OVER_MS);
                if (cp.header) {
                  cues.push(
                    ...headerCues(
                      cp.header,
                      offset,
                      r.longest,
                      transition,
                      cs.measureZoom ?? 1,
                    ),
                  );
                }
              }
            }
          }
        }
        break;
      }
      case 'hold': {
        const values: Record<string, PropValue> = {};
        for (const key in (step as HoldStep).props) {
          const to = resolve(step.props[key]!, sprite, cs);
          // a declined property holds nothing, as it animates nothing
          if (to !== undefined) {
            values[key] = single(to);
          }
        }
        cues.push({
          duration: step.ms ?? 0,
          hold: { fill: step.fill ?? false, values },
          kind: 'hold',
          offset,
          sprite,
        });
        if (step.ms === undefined) {
          open = true;
        } else {
          longest = Math.max(longest, offset + step.ms);
        }
        break;
      }
      case 'camera': {
        const ms = step.ms ?? 600;
        // fit mode is DECLARED, not inferred: `fit: null` (fit nothing)
        // still means the step owns the whole pose and returns it to rest
        const fitting = step.fit !== undefined;
        const aiming = step.aim !== undefined;
        const aimQuery = fitting ? step.fit : (step.aim ?? step.origin);
        const originSprite = aimQuery ? cs.sprite(aimQuery) : null;
        const box =
          originSprite?.final?.context ?? originSprite?.initial?.context;
        // context space carries the frame's transform (context = zoom ×
        // local), and transform-origin is written in LOCAL pixels — divide
        // back by the zoom the world was measured under (§6.3)
        const oz = cs.measureZoom ?? 1;
        const origin = box
          ? {
              x: (box.x + box.width / 2) / oz,
              y: (box.y + box.height / 2) / oz,
            }
          : undefined;
        let to = { x: step.x, y: step.y, zoom: step.zoom };
        // relative direction (Pan / SlowZoom): nothing absolute compiles —
        // the run resolves the target against the pose in force at start
        const by =
          step.panBy || step.zoomBy !== undefined
            ? { x: step.panBy?.x, y: step.panBy?.y, zoom: step.zoomBy }
            : undefined;
        if (aiming && !fitting) {
          // Aim: the fit centring WITHOUT the fit zoom — x/y land the
          // target on the frame's centre, zoom stays whatever it was
          to =
            box && origin && cs.frame
              ? {
                  x: cs.frame.width / 2 - origin.x,
                  y: cs.frame.height / 2 - origin.y,
                  zoom: undefined,
                }
              : { x: 0, y: 0, zoom: 1 };
        }
        if (fitting) {
          if (box && origin && cs.frame) {
            // Fit-and-centre, from the same rest-layout measurement FLIP
            // uses — never the painted box, so a click that lands mid-zoom
            // on a DIFFERENT tile still computes against rest geometry.
            // The margin is the sprite's share of the frame on whichever
            // axis fits first; the pan solves x + P = centre, since the
            // applied transform holds the aim point P at x + P (§6.3).
            const zoom =
              step.zoom ??
              (step.margin ?? 0.72) *
                Math.min(
                  (cs.frame.width * oz) / box.width,
                  (cs.frame.height * oz) / box.height,
                );
            to = {
              x: cs.frame.width / 2 - origin.x,
              y: cs.frame.height / 2 - origin.y,
              zoom,
            };
          } else {
            // fit nothing (null, or the sprite has left): the resting frame
            to = { x: 0, y: 0, zoom: 1 };
          }
        }
        cues.push({
          camera: {
            by,
            // centre and origin from the SAME final layout: the aim term
            // (origin − centre) is frozen numbers the run lerps — a board
            // that reflows mid-cue cannot move the camera
            centre: cs.frame
              ? { x: cs.frame.width / 2, y: cs.frame.height / 2 }
              : undefined,
            origin,
            steady: step.steady ? cs.sprites(step.steady) : [],
            to,
          },
          duration: ms,
          kind: 'camera',
          offset,
          sprite,
          transition: step.spring
            ? springTransition(step.spring)
            : { duration: ms / 1000, ease: step.ease ?? 'easeInOut' },
        });
        longest = Math.max(longest, offset + ms);
        break;
      }
      case 'camera3d': {
        const ms = step.ms ?? 600;
        cues.push({
          camera3d: {
            by: step.by,
            settle: step.settle,
            tension: step.tension,
            through: step.through,
            to: {
              dolly: step.dolly,
              look: step.look,
              pitch: step.pitch,
              x: step.x,
              y: step.y,
              yaw: step.yaw,
            },
          },
          duration: ms,
          kind: 'camera3d',
          offset,
          sprite,
          transition: step.spring
            ? springTransition(step.spring)
            : { duration: ms / 1000, ease: step.ease ?? 'easeInOut' },
        });
        longest = Math.max(longest, offset + ms);
        break;
      }
      case 'tether': {
        cues.push({
          duration: step.ms ?? 0,
          kind: 'tether',
          offset,
          sprite,
          tether: {
            from: cs.sprites(step.from)[0] ?? null,
            name: step.name,
            path: step.path,
            to: cs.sprites(step.to)[0] ?? null,
          },
        });
        if (step.ms === undefined) {
          open = true;
        } else {
          longest = Math.max(longest, offset + step.ms);
        }
        break;
      }
      case 'follow': {
        // A derived write may only touch what the compositor treats as
        // paint, never layout: the region's fast keep declines a pass by
        // fingerprinting every participant's offsetLeft/Top/Width/Height,
        // so a follower writing real width would fail that fingerprint on
        // every frame and replace the run once per frame — the jitter the
        // fast keep exists to prevent. Caught here, where the author can
        // still read the name.
        for (const key of Object.keys(step.rest)) {
          if (!DERIVABLE.has(key)) {
            throw new Error(
              `choreo: c.Follow cannot drive '${key}' — a derived value is ` +
                'computed every frame, so it may only write transform, ' +
                'opacity and filter properties, never layout',
            );
          }
        }
        // The geometry a follower computes from is the PASS's, not the
        // page's: resting boxes measured while every moved value stood
        // released (releaseForMeasure), taken here into region space. The
        // run never measures for a follower again — see drive(). A sprite
        // the pass could not measure simply compiles no follow.
        const fz = cs.measureZoom ?? 1;
        const inZ = (r: Rect): Rect => ({
          height: r.height / fz,
          width: r.width / fz,
          x: r.x / fz,
          y: r.y / fz,
        });
        const restBounds = sprite.final ?? sprite.initial;
        if (!restBounds) {
          break;
        }
        const followed: { from: Rect; sprite: Sprite; to: Rect }[] = [];
        for (const source of cs.sprites(step.to)) {
          const toB = source.final ?? source.initial;
          const fromB = source.initial ?? source.final;
          if (toB && fromB) {
            followed.push({
              from: inZ(fromB.context),
              sprite: source,
              to: inZ(toB.context),
            });
          }
        }
        const ms = step.ms;
        cues.push({
          derive: {
            read: step.read,
            rest: step.rest,
            restBox: inZ(restBounds.context),
            sources: followed,
          },
          duration: ms ?? 0,
          kind: 'follow',
          offset,
          sprite,
        });
        if (ms === undefined) {
          open = true;
        } else {
          longest = Math.max(longest, offset + ms);
        }
        break;
      }
      case 'scroll': {
        const ms = step.ms ?? 420;
        cues.push({
          duration: ms,
          kind: 'scroll',
          offset,
          scroll: { align: step.align ?? 'center' },
          sprite,
        });
        longest = Math.max(longest, offset + ms);
        break;
      }
      case 'raise': {
        cues.push({
          duration: step.ms ?? 0,
          kind: 'raise',
          offset,
          raise: { shadow: step.shadow ?? false },
          sprite,
        });
        if (step.ms === undefined) {
          open = true;
        } else {
          longest = Math.max(longest, offset + step.ms);
        }
        break;
      }
      case 'attach':
        cues.push({
          attach: {
            end: step.end ?? 'hold',
            exact: step.exact ?? false,
            in: step.in ?? 0,
            rate: step.rate ?? 1,
            region: step.region,
          },
          duration: step.ms,
          kind: 'attach',
          offset,
          sprite,
        });
        longest = Math.max(longest, offset + step.ms);
        break;
      case 'wait':
        cues.push({ duration: step.ms, kind: 'wait', offset, sprite });
        longest = Math.max(longest, offset + step.ms);
        break;
      case 'perform':
        cues.push({
          duration: 0,
          kind: 'perform',
          offset,
          perform: {
            action: step.action,
            payload: step.payload,
            target: step.target,
          },
          sprite,
        });
        longest = Math.max(longest, offset);
        break;
    }
  }
  return { cues, duration: cues.length ? delay + longest : 0, open };
}

export default function compile(
  tree: TimelineNode[],
  cs: ChangesetLike,
): Compiled {
  // The yield rule (§4.7): a sprite a SPECIFIC step names belongs to that
  // step — the canned crossing's generic children surrender it, so "a
  // special exit that is not just a dissolve" is one sibling step, not a
  // query-exclusion syntax. Only property steps with a selective query
  // claim: a camera or a scroll is a statement about the scene, and an
  // unqualified `of` (match everything) is not a choice of sprite.
  const explicit = new Set<Sprite>();
  const declared = (claims: Query | Query[] | undefined) => {
    for (const q of claims === undefined ? [] : [claims].flat()) {
      for (const s of cs.sprites(q)) {
        explicit.add(s);
      }
    }
  };
  const claim = (node: TimelineNode) => {
    if (isGate(node)) {
      return;
    }
    // a declared claim takes its sprites whatever the node is: a block
    // (c.Claim, a composite's whole group) or a step
    declared(node.claims);
    if (isBlock(node)) {
      node.children.forEach(claim);
      return;
    }
    if (
      node.generic ||
      (node.kind !== 'tween' &&
        node.kind !== 'spring' &&
        node.kind !== 'move' &&
        node.kind !== 'hold')
    ) {
      return;
    }
    const q = node.of;
    const selective = Array.isArray(q)
      ? q.length > 0
      : q.id !== undefined ||
        q.role !== undefined ||
        q.type !== undefined ||
        q.state !== undefined;
    if (!selective) {
      return;
    }
    for (const s of cs.sprites(q)) {
      explicit.add(s);
    }
  };
  tree.forEach(claim);

  const resolved = new Map<Step, Resolved>();
  const of = (step: Step) => {
    let r = resolved.get(step);
    if (!r) {
      r = resolveStep(step, cs, step.generic ? explicit : undefined);
      resolved.set(step, r);
    }
    return r;
  };
  /**
   * A node's own length, anchoring aside — for a block, the span its
   * children occupy, which is what a `@name` on it promises to anyone who
   * anchors against it.
   */
  const extent = (node: TimelineNode): number => {
    if (isGate(node)) {
      return 0;
    }
    if (!isBlock(node)) {
      return of(node).duration;
    }
    return node.kind === 'sequence'
      ? node.children.reduce((sum, c) => sum + measure(c), 0)
      : node.children.reduce((max, c) => Math.max(max, measure(c)), 0);
  };
  /** what a node contributes to its parent's flow */
  const measure = (node: TimelineNode): number => {
    if (isGate(node)) {
      return 0;
    }
    // an anchored step or BLOCK is lifted out of its parent's flow: it
    // neither pushes a sequence forward nor stretches a block's span (§4.2)
    if (node.at) {
      return 0;
    }
    // a step's own duration already counts its delay; a block's does not,
    // because the delay is spent before its children begin
    return isBlock(node) ? (node.delay ?? 0) + extent(node) : of(node).duration;
  };
  const out: Cue[] = [];
  // duplicate names are an authoring error, caught before anything is placed
  const seen = new Set<string>();
  const checkNames = (node: TimelineNode) => {
    if (isGate(node)) {
      return;
    }
    // one namespace: a block and a step cannot share a name, or `@at` would
    // have two answers
    if (node.name) {
      if (seen.has(node.name)) {
        throw new Error(`choreo: two steps named '${node.name}'`);
      }
      seen.add(node.name);
    }
    if (isBlock(node)) {
      node.children.forEach(checkNames);
    }
  };
  tree.forEach(checkNames);
  /** where each named step landed: when it starts (delay spent) and how long it plays */
  const names = new Map<string, { duration: number; start: number }>();
  const gates: GateMark[] = [];
  /**
   * A pause is a total order (§4.1): a gate may only stand in a sequence
   * that no parallel contains — including the implicit parallel that is the
   * region's root when it has more than one top-level node.
   */
  const forbidGates = (node: TimelineNode) => {
    if (isGate(node)) {
      throw new Error(
        'choreo: a gate inside a parallel has no meaning — a pause is a ' +
          'total order; only an uncontained sequence can hold one',
      );
    }
    if (isBlock(node)) {
      node.children.forEach(forbidGates);
    }
  };
  /**
   * The whole score's span — computed BEFORE anything is placed, because an
   * open step's window depends on it.
   *
   * A score of nothing but open steps measures zero, and an open step's
   * window is "the enclosing block's span" — so the annotation the author
   * asked to be simply ON compiled to a zero-length run that ended on the
   * frame it was born. That is not a short wire, it is no wire; the app
   * that hit it wrote `ms: 3_600_000` to get an hour of clock out of a
   * step whose real lifetime is the scene's. So a score with no length of
   * its own does not borrow zero: its open cues STAND (§4.6), and the run
   * holds them until it is cancelled or replaced.
   */
  const root = measure({ children: tree, kind: 'parallel' });
  const standingScore = root === 0;
  /** did any cue actually take the standing window? */
  let stood = false;
  /** span: the time a hold without @duration is allowed to last from `start` */
  const place = (node: TimelineNode, start: number, span: number) => {
    if (isGate(node)) {
      gates.push({ at: start, auto: node.ms });
      return;
    }
    /** where an anchored node begins — the same arithmetic for a step and a block */
    const anchored = (ref: AnchorRef) => {
      const target = names.get(ref.anchor);
      if (!target) {
        throw new Error(
          `choreo: @at names '${ref.anchor}', which is not a step ` +
            'above this one — anchors point up the score',
        );
      }
      return ref.edge === 'end'
        ? target.start + target.duration + (ref.delay ?? 0) * 1000
        : target.start + (ref.progress ?? 0) * target.duration;
    };
    if (!isBlock(node)) {
      const r = of(node);
      const delay = node.delay ?? 0;
      let base = start;
      if (node.at) {
        if (r.open) {
          throw new Error(
            'choreo: an anchored hold needs its own @duration — lifted out ' +
              'of its block, it has no span to borrow',
          );
        }
        base = anchored(node.at);
      }
      if (node.name) {
        names.set(node.name, {
          duration: Math.max(0, r.duration - delay),
          start: base + delay,
        });
      }
      for (const cue of r.cues) {
        const { offset, ...rest } = cue;
        // `follow` belongs in this list for the same reason the other three
        // do — FollowStep.ms is documented as "the window; without it, the
        // enclosing block's span" — and was simply missed.
        const borrows =
          r.open &&
          (cue.kind === 'hold' ||
            cue.kind === 'raise' ||
            cue.kind === 'tether' ||
            cue.kind === 'follow');
        if (borrows && standingScore) {
          stood = true;
        }
        out.push({
          ...rest,
          duration: borrows
            ? standingScore
              ? Infinity
              : Math.max(0, span - delay - offset)
            : cue.duration,
          standing: borrows && standingScore ? true : undefined,
          start: base + delay + offset,
        });
      }
      return;
    }
    // a block answers to the anchor system on a step's terms: it can be
    // pointed at (`@name`), it can point (`@at`), and its delay is spent
    // inside its own slot before its children begin
    const total = extent(node);
    const from = (node.at ? anchored(node.at) : start) + (node.delay ?? 0);
    if (node.name) {
      // recorded BEFORE the children are placed, so a child may anchor
      // against the block it is in — `@at={{at 'intro' 0.5}}` reads the
      // same from inside as from outside
      names.set(node.name, { duration: total, start: from });
    }
    if (node.kind === 'sequence') {
      let offset = 0;
      for (const child of node.children) {
        place(child, from + offset, total - offset);
        offset += measure(child);
      }
      return;
    }
    // a parallel: every child at once — and no gate anywhere under it
    node.children.forEach(forbidGates);
    for (const child of node.children) {
      place(child, from, total);
    }
  };
  if (tree.length > 1) {
    tree.forEach(forbidGates);
  }
  for (const node of tree) {
    place(node, 0, root);
  }
  gates.sort((a, b) => a.at - b.at);
  const derived = out.filter((cue) => cue.derive);
  if (!derived.length) {
    return { cues: out, gates, open: stood };
  }
  // A follower's `now` is composed from whatever is driving its source
  // THIS frame, so it has to be evaluated after that driver has written
  // its frame. Cues are walked in order, so derived ones sort last —
  // stably, which keeps two followers in the order they were written.
  const nameOf = (sprite: Sprite) => sprite.id ?? sprite.role ?? 'a sprite';
  const drivenBy = new Map<Sprite, Cue>();
  for (const cue of derived) {
    drivenBy.set(cue.sprite, cue);
  }
  for (const cue of derived) {
    for (const source of cue.derive!.sources) {
      if (drivenBy.has(source.sprite)) {
        // Chains are resolvable in principle — a topological sort would do
        // it — but they are refused for now rather than half-supported: a
        // cycle inside one would be a frame loop with no honest answer,
        // and nothing yet needs the depth.
        throw new Error(
          `choreo: c.Follow on '${nameOf(cue.sprite)}' reads ` +
            `'${nameOf(source.sprite)}', which is itself derived — a follower may ` +
            'not follow a follower',
        );
      }
    }
  }
  return {
    cues: [...out.filter((cue) => !cue.derive), ...derived],
    gates,
    open: stood,
  };
}

/**
 * A replacement pass's continuity cue (§3.1): the prior run was driving
 * this sprite through space and the new score does not name it. Unnamed
 * it would be released to its rest in one frame — the whole-bay snap —
 * so the region completes the score: one shape-matched move from the
 * painted box (which is what a mid-flight sprite's `initial` IS, by
 * design) to its rest. Transform-only, so a continuation can never
 * reflow the scene it is tidying; on the interrupted cue's own spring
 * when it had one, so the carry-on keeps the flight's character.
 */
export function continuation(
  sprite: Sprite,
  cs: ChangesetLike,
  inherited?: Record<string, unknown>,
): Cue | null {
  const step: MoveStep = { kind: 'move', of: {}, size: 'scale' };
  const r = resolveMove(step, sprite, cs);
  if (!r || r === 'still') {
    return null;
  }
  // inherit only a spring's character: a tween's fixed duration was cut
  // for a different distance and would land wrong on this one
  const springy =
    inherited &&
    (inherited['type'] === 'spring' ||
      'stiffness' in inherited ||
      'visualDuration' in inherited ||
      'bounce' in inherited);
  return {
    duration: r.longest,
    flight: r.flight,
    kind: 'move',
    sprite,
    start: 0,
    target: r.target,
    transition: springy ? inherited : springTransition(undefined),
  };
}

/**
 * A replacement pass's continuity cue for a cut-short tween (§3.1): the
 * prior run was taking these values (an opacity, mostly) somewhere and the
 * new score does not. Stopped where they stood they would stay there for
 * good — a fade-in frozen at a few percent — so the region carries each on
 * from its painted value to where it was going, over the time it had left,
 * after the delay it had left (a staggered arrival that had not begun).
 */
export function fadeOn(
  sprite: Sprite,
  to: Record<string, unknown>,
  remaining: number,
  delay = 0,
): Cue {
  return {
    duration: remaining,
    kind: 'tween',
    sprite,
    start: delay,
    target: { ...to },
    transition: { duration: remaining / 1000, ease: 'easeOut' },
  };
}

/* ---- score identity: is this compile the one already in flight? ---- */

/**
 * Whether two compiled scores are the SAME statement — used by the region
 * to keep an in-flight run when an unrelated render replays the pass (the
 * render detector is volatile by design, so on a busy page every region
 * re-passes on every app render; a neighbouring demo writing tracked state
 * per frame must not restart this region's clock).
 *
 * The comparison is deliberately conservative. A FLIGHT is measured off the
 * page and is not comparable by value: any cue carrying one makes the scores
 * different, and the pass replays exactly as it always did. Values that ARE
 * comparable (targets, transitions, delivery plans, holds, camera aims)
 * compare structurally, so an edit that retimes or re-aims anything replays.
 *
 * Tethers, raises and scrolls used to be lumped in with flights, and that was
 * wrong in a way that only showed up on standing annotations: a wire that is
 * simply ON was recompiled to the identical statement on every pass and, being
 * declared different every time, had its run torn down and rebuilt — the path
 * element removed from the layer and a new one appended, sixty times a second
 * on a busy page. None of the three carries measured geometry in its cue: a
 * tether is two sprites and a function, a raise is a sprite and a flag, a
 * scroll is a sprite and an alignment. They compare by IDENTITY, which is
 * exactly what "the same statement" means for them — and it matters most for
 * the scroll, where replacing the cue is a visible restart of the scroll.
 */
export function sameScore(a: Cue[], b: Cue[]): boolean {
  return a.length === b.length && a.every((cue, i) => sameCue(cue, b[i]!));
}

function sameCue(a: Cue, b: Cue): boolean {
  if (
    a.kind !== b.kind ||
    a.sprite.node !== b.sprite.node ||
    a.start !== b.start ||
    a.duration !== b.duration ||
    (a.loop ?? false) !== (b.loop ?? false)
  ) {
    return false;
  }
  if (a.flight || b.flight) {
    return false;
  }
  if (a.tether || b.tether) {
    // the same two ends, drawn by the same function, under the same name
    if (
      !a.tether ||
      !b.tether ||
      a.tether.from?.node !== b.tether.from?.node ||
      a.tether.to?.node !== b.tether.to?.node ||
      a.tether.path !== b.tether.path ||
      a.tether.name !== b.tether.name
    ) {
      return false;
    }
  }
  if (a.raise || b.raise) {
    if (!a.raise || !b.raise || a.raise.shadow !== b.raise.shadow) {
      return false;
    }
  }
  if (a.attach || b.attach) {
    if (
      !a.attach ||
      !b.attach ||
      a.attach.region !== b.attach.region ||
      a.attach.in !== b.attach.in ||
      a.attach.rate !== b.attach.rate ||
      a.attach.end !== b.attach.end
    ) {
      return false;
    }
  }
  if (a.scroll || b.scroll) {
    if (!a.scroll || !b.scroll || a.scroll.align !== b.scroll.align) {
      return false;
    }
  }
  const plain = (v: unknown) => JSON.stringify(v ?? null);
  // steady rides Sprite objects (cyclic); its cast size stands in for it
  const cam = (c: Cue['camera']) =>
    c
      ? {
          centre: c.centre ?? null,
          origin: c.origin ?? null,
          steady: c.steady.length,
          to: c.to,
        }
      : null;
  return (
    plain(a.target) === plain(b.target) &&
    plain(a.transition) === plain(b.transition) &&
    plain(a.delivery) === plain(b.delivery) &&
    plain(a.hold) === plain(b.hold) &&
    plain(cam(a.camera)) === plain(cam(b.camera)) &&
    // the 3D shot is part of the score, not decoration on it: two cues
    // that agree on everything else and disagree about where the lens
    // goes are different cues, and a run kept across that difference
    // plays the old path under the new film
    plain(a.camera3d) === plain(b.camera3d)
  );
}
