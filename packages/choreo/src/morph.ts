/**
 * `{{morph box}}`: a box that reshapes where it stands.
 *
 * The element is placed absolutely at `box` (its offset parent's space), and
 * whenever the box changes, the engine plays the change as one Web
 * Animation of its left, top, width, height and corner, from where it stands
 * now to the new box, on a spring. Its opacity plays apart: a part going
 * away leaves at once and fast; a part arriving fades in near the landing,
 * so it rides its box in rather than flying in:
 *
 *   <div class='glass' {{morph (hash x=4 y=4 width=224 height=180 radius=14)}}>
 *
 * It never scales. A FLIP flight scales a box to fake its size and corrects
 * its children back, and a corner, a padding or a rim drawn inside it is
 * drawn at the wrong size until it lands; a morphed box is laid out at its
 * real size every frame, so its corner, its frost and whatever it clips stay
 * true the whole way. It suits a box with little inside it to lay out: a
 * glass, whose parts are placed on their own.
 *
 * Its first box is set without motion. A change that comes mid-flight starts
 * from the box as it stands. The element's own style always holds the final
 * box, so state never waits on the animation (ADR 007 §1.1), and under
 * reduced motion the box is simply set.
 *
 * A box that is large, or holds much to lay out, can travel by its clip
 * instead (`via='clip'`): for the flight it is laid out once, at whichever of
 * its two boxes holds the other, and a clip window (`clip-path: inset(…
 * round r)`) plays between them, so nothing is laid out again on any frame;
 * a shrinking box takes its smaller box when it lands. Boxes neither of
 * which holds the other travel as boxes. And a box that stays where it is,
 * only shown or not, can arrive from a scale and leave to it with its fade
 * (`scale`): transform and opacity, which the compositor plays alone.
 */
import { modifier } from 'ember-modifier';
import { closestMotionConfig, registerBusyProbe } from 'glimmer-motion';

import { springEasing } from './deliver.ts';
import type { SpringSpec } from './types.ts';

export interface MorphBox {
  /**
   * Its background colour, when it changes with the box: it plays on the
   * box's own spring, so a glass can thicken as it grows. Absent, the box
   * wears its stylesheet's colour, and a change back to that plays too
   */
  fill?: string;
  height: number;
  /** 0 to 1; a box that is not shown fades where it stands */
  opacity?: number;
  radius?: number;
  width: number;
  x: number;
  y: number;
}

export interface MorphOptions {
  /**
   * How a change of opacity plays, apart from the box: what goes leaves
   * first and fast, what comes arrives near the landing. Seconds; `delay` is
   * a fraction of the box's flight.
   */
  fade?: { delay?: number; in?: number; out?: number };
  /** the change lands at once, with nothing played: a scroll */
  instant?: boolean;
  /**
   * The change is a switch, not a move: what the component shows in one
   * place is swapped for something else (a docked panel switching orgs).
   * Nothing travels: every box lands at once, and a box that lands somewhere
   * new, shown, fades in there quickly.
   */
  jump?: boolean;
  /**
   * Shown, it arrives from this scale with its fade, and leaves to it: for a
   * box that stays where it is and is only shown or not (its origin is its
   * stylesheet's `transform-origin`)
   */
  scale?: number;
  spring?: SpringSpec;
  /**
   * How a change of box travels: as the box (the default), or by a clip
   * window over the larger of the two, laid out once
   */
  via?: 'box' | 'clip';
}

/** an arrival fades in over this, from this far through the flight */
const FADE_IN = 0.22;
const FADE_DELAY = 0.35;
/** a leaver is gone in this */
const FADE_OUT = 0.12;
const EASE_FADE = 'cubic-bezier(0.33, 0, 0.2, 1)';
const EASE_LEAVE = 'cubic-bezier(0.4, 0, 1, 1)';

/** every morph in flight, so a settle waits for them (`animationsSettled`) */
const flying = new Set<Animation>();
registerBusyProbe(
  () => flying.size > 0 && `${flying.size} morph animation(s) in flight`,
);

const moving = new WeakMap<Element, Animation>();
const fading = new WeakMap<Element, Animation>();
const placed = new WeakMap<Element, MorphBox>();

const px = (n: number) => `${n}px`;

function boxOf(box: MorphBox): Keyframe {
  return {
    left: px(box.x),
    top: px(box.y),
    width: px(Math.max(0, box.width)),
    height: px(Math.max(0, box.height)),
    borderRadius: px(box.radius ?? 0),
  };
}

function sameBox(a: MorphBox, b: MorphBox): boolean {
  return (
    a.x === b.x &&
    a.y === b.y &&
    a.width === b.width &&
    a.height === b.height &&
    (a.radius ?? 0) === (b.radius ?? 0) &&
    a.fill === b.fill
  );
}

/**
 * Motion is reduced as the nearest MotionConfig says ('always', 'never'), or
 * as the person's setting does ('user', the default); a config that skips
 * animations skips these too
 */
function reducedMotion(el: Element): boolean {
  let config = closestMotionConfig(el);
  if (config.skipAnimations || config.reducedMotion === 'always') {
    return true;
  }
  if (config.reducedMotion === 'never') {
    return false;
  }
  return Boolean(
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches,
  );
}

/**
 * Every morph's animations carry this id: a region's @quiet leaves them
 * playing, since a morph is a box catching up with its own layout, in no
 * scene's run
 */
export const MORPH = 'morph';

/** the box as it is drawn now, mid-flight or at rest, and its colour when that plays too */
function standing(el: HTMLElement, painted: boolean): Keyframe {
  let cs = getComputedStyle(el);
  return {
    left: cs.left,
    top: cs.top,
    width: cs.width,
    height: cs.height,
    borderRadius: cs.borderTopLeftRadius,
    ...(painted ? { backgroundColor: cs.backgroundColor } : {}),
  };
}

/**
 * The fill's curve, a keyframe of colour alone between the box's two: going
 * to a fill it is still faint well into the flight and thickens late, as
 * the box nears its size; leaving one it thins early, so the box clears as
 * it starts to fold
 */
function curve(box: MorphBox, from: Keyframe, to: Keyframe): Keyframe {
  let thickening = box.fill !== undefined;
  let fill = String(thickening ? to.backgroundColor : from.backgroundColor);
  return {
    offset: thickening ? FILL_LATE : 1 - FILL_LATE,
    backgroundColor: `color-mix(in srgb, ${fill} ${FILL_FAINT}%, transparent)`,
  };
}
/** how far through the flight the fill is still faint, and how faint */
const FILL_LATE = 0.45;
const FILL_FAINT = 22;

/**
 * Its fill, or, when it had one, its stylesheet's colour again; a box that
 * never has a fill keeps whatever colour it is given
 */
function paint(el: HTMLElement, box: MorphBox, last: MorphBox | undefined) {
  if (box.fill !== undefined || last?.fill !== undefined) {
    el.style.backgroundColor = box.fill ?? '';
  }
}

function settle(map: WeakMap<Element, Animation>, el: Element, a: Animation) {
  a.id = MORPH;
  map.set(el, a);
  flying.add(a);
  let done = () => flying.delete(a);
  a.addEventListener('finish', done);
  a.addEventListener('cancel', done);
  a.finished
    .then(() => {
      if (map.get(el) === a) {
        map.delete(el);
      }
    })
    .catch(() => {
      // cancelled by the next change, which plays from where this one stood
    });
}

/** where the box is laid out, from its own style */
function laidOut(el: HTMLElement): MorphBox {
  let st = el.style;
  return {
    x: parseFloat(st.left) || 0,
    y: parseFloat(st.top) || 0,
    width: parseFloat(st.width) || 0,
    height: parseFloat(st.height) || 0,
    radius: parseFloat(st.borderRadius) || 0,
  };
}

/** the window a clip leaves of a box laid out at `frame`, as it is drawn now */
function shown(el: HTMLElement, frame: MorphBox): MorphBox {
  let clip = getComputedStyle(el).clipPath;
  let m = /inset\(([^)]*?)(?:\s+round\s+([\d.]+)px)?\)/.exec(clip);
  if (!m) {
    return frame;
  }
  let [t = 0, r = t, b = t, l = r] = m[1]!
    .trim()
    .split(/\s+/)
    .map((v) => parseFloat(v));
  return {
    x: frame.x + l,
    y: frame.y + t,
    width: frame.width - l - r,
    height: frame.height - t - b,
    radius: m[2] ? parseFloat(m[2]) : 0,
  };
}

const holds = (a: MorphBox, b: MorphBox) =>
  a.x <= b.x + 0.5 &&
  a.y <= b.y + 0.5 &&
  a.x + a.width >= b.x + b.width - 0.5 &&
  a.y + a.height >= b.y + b.height - 0.5;

/** `inner`'s window in `frame`, as a clip */
function windowOf(inner: MorphBox, frame: MorphBox): string {
  let t = inner.y - frame.y;
  let l = inner.x - frame.x;
  let r = frame.x + frame.width - (inner.x + inner.width);
  let b = frame.y + frame.height - (inner.y + inner.height);
  return `inset(${px(t)} ${px(r)} ${px(b)} ${px(l)} round ${px(inner.radius ?? 0)})`;
}

/**
 * The box's change played by its clip: laid out once at the larger box, the
 * window travelling between the two; undefined when neither holds the other
 */
function clipTo(
  el: HTMLElement,
  box: MorphBox,
  last: MorphBox,
  timing: { easing: string; ms: number },
): Animation | undefined {
  let frameNow = laidOut(el);
  let from = moving.get(el) ? shown(el, frameNow) : last;
  let frame = holds(box, from) ? box : holds(from, box) ? from : undefined;
  if (!frame) {
    return undefined;
  }
  let painted = last.fill !== undefined || box.fill !== undefined;
  let fromColor = painted ? getComputedStyle(el).backgroundColor : undefined;
  moving.get(el)?.cancel();
  Object.assign(el.style, boxOf({ ...frame, radius: 0 }));
  el.style.clipPath = '';
  let start: Keyframe = { clipPath: windowOf(from, frame) };
  let end: Keyframe = { clipPath: windowOf(box, frame) };
  let frames: Keyframe[] = [start, end];
  if (painted) {
    start.backgroundColor = fromColor;
    paint(el, box, last);
    end.backgroundColor = getComputedStyle(el).backgroundColor;
    frames = [start, curve(box, start, end), end];
  }
  let a = el.animate(frames, {
    duration: timing.ms,
    easing: timing.easing,
  });
  settle(moving, el, a);
  // landed, it is laid out at its own box, with nothing clipped
  a.finished
    .then(() => {
      if (moving.get(el) === undefined && placed.get(el) === box) {
        Object.assign(el.style, boxOf(box));
        el.style.clipPath = '';
      }
    })
    .catch(() => undefined);
  return a;
}

export function morphTo(
  el: HTMLElement,
  box: MorphBox,
  options: MorphOptions = {},
): Animation | undefined {
  let last = placed.get(el);
  let opacity = box.opacity ?? 1;
  el.style.position = 'absolute';
  placed.set(el, box);
  if (!last || options.instant || reducedMotion(el)) {
    moving.get(el)?.cancel();
    fading.get(el)?.cancel();
    Object.assign(el.style, boxOf(box));
    el.style.clipPath = '';
    paint(el, box, last);
    el.style.opacity = String(opacity);
    return undefined;
  }
  if (options.jump) {
    moving.get(el)?.cancel();
    fading.get(el)?.cancel();
    let moved = !sameBox(last, box);
    Object.assign(el.style, boxOf(box));
    paint(el, box, last);
    el.style.opacity = String(opacity);
    if (moved && opacity > 0) {
      settle(
        fading,
        el,
        el.animate([{ opacity: '0' }, { opacity: String(opacity) }], {
          duration: 1000 * FADE_OUT,
          easing: EASE_FADE,
        }),
      );
    }
    return undefined;
  }
  let { easing, ms } = springEasing(options.spring);

  let clipped =
    !sameBox(last, box) && options.via === 'clip'
      ? clipTo(el, box, last, { easing, ms })
      : undefined;
  if (!sameBox(last, box) && !clipped) {
    el.style.clipPath = '';
    let painted = last.fill !== undefined || box.fill !== undefined;
    let from = standing(el, painted);
    let to = boxOf(box);
    moving.get(el)?.cancel();
    Object.assign(el.style, to);
    let frames: Keyframe[] = [from, to];
    if (painted) {
      // the colour it lands on, read with nothing playing: its fill, or
      // the stylesheet's when it goes back to that
      paint(el, box, last);
      to.backgroundColor = getComputedStyle(el).backgroundColor;
      frames = [from, curve(box, from, to), to];
    }
    settle(moving, el, el.animate(frames, { duration: ms, easing }));
  }

  if ((last.opacity ?? 1) !== opacity) {
    let from = getComputedStyle(el).opacity;
    fading.get(el)?.cancel();
    el.style.opacity = String(opacity);
    let arriving = opacity > Number(from);
    let fade = options.fade ?? {};
    // with a scale, it comes from it and goes to it as it fades
    let scaled = options.scale
      ? arriving
        ? [{ transform: `scale(${options.scale})` }, { transform: 'none' }]
        : [{ transform: 'none' }, { transform: `scale(${options.scale})` }]
      : [{}, {}];
    settle(
      fading,
      el,
      el.animate(
        [
          { opacity: from, ...scaled[0] },
          { opacity: String(opacity), ...scaled[1] },
        ],
        {
          duration:
            1000 * (arriving ? (fade.in ?? FADE_IN) : (fade.out ?? FADE_OUT)),
          delay: arriving ? ms * (fade.delay ?? FADE_DELAY) : 0,
          easing: arriving ? EASE_FADE : EASE_LEAVE,
          fill: 'backwards',
        },
      ),
    );
  }
  return moving.get(el);
}

interface MorphSignature {
  Args: {
    Named: MorphOptions;
    Positional: [MorphBox];
  };
  Element: HTMLElement;
}

export const morph = modifier<MorphSignature>((el, [box], named) => {
  morphTo(el, box, named);
});

export default morph;
