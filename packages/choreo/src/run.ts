/**
 * Play a cue list on the motion-dom engine — as a run you can hold (§4.6).
 *
 * The old executor fired timers and forgot; this one owns a master clock.
 * Cues start when the clock crosses them, a gate parks the clock until
 * `advance()` (§4.1), `time` is settable in either direction (a scrubbed
 * frame is a still), and `speed` scales the whole score. Ambient loops and
 * text deliveries ride the platform's own animations, so a busy probe never
 * mistakes an idle loop for motion.
 *
 * The clock runs in tempo-scaled milliseconds; the public face (`time`,
 * `duration`) speaks seconds at 1×, as Motion's playback controls do.
 */
import { motionSpeed, scaleTransition } from 'glimmer-motion';
import type { AnimationPlaybackControls, VisualElement } from 'motion-dom';
import {
  animateTarget,
  cancelFrame,
  flushKeyframeResolvers,
  frame,
  type FrameData,
  generateLinearEasing,
  mix,
  positionalKeys,
  spring as springGenerator,
  time,
} from 'motion-dom';
import { easingDefinitionToFunction } from 'motion-utils';

import { carryContext } from './copy.ts';
import {
  cssEasing,
  deliver,
  type Delivery,
  keyframesOf,
  withoutMovement,
} from './deliver.ts';
import { sampleThrough, settleThrough } from './path.ts';
import { choreoHostById } from './registry.ts';
import { type MeasureSpace, within } from './space.ts';
import type {
  Camera3DFlight,
  Camera3DState,
  CameraState,
  ChoreoNode,
  Compiled,
  Cue,
  Easing,
  FollowSource,
  GateMark,
  PerformCommand,
  PropValue,
  Rect,
  Sprite,
} from './types.ts';

/** the properties whose mid-flight drive means a sprite is IN SPACE — a
 *  replacement pass must carry these on, never snap them (§3.1) */
const MIDFLIGHT_KEYS = [
  'height',
  'rotate',
  'scale',
  'scaleX',
  'scaleY',
  'width',
  'x',
  'y',
];

/** how fast each value was moving, in units per second, keyed by element then property */
export type Velocities = Map<HTMLElement, Map<string, number>>;

/**
 * Where each ambient loop stood in its cycle, from 0 to 1, keyed by sprite
 * then by the loop's properties (see loopKey).
 */
export type LoopPhases = Map<ChoreoNode, Map<string, number>>;

/** a loop's properties, which tell it apart from another loop on its sprite */
const loopKey = (cue: Cue) =>
  Object.keys(cue.target ?? {})
    .sort()
    .join(',');

/** where releaseForMeasure stands a transform a tween is carrying */
const TRANSFORM_REST: Record<string, PropValue> = {
  scale: 1,
  scaleX: 1,
  scaleY: 1,
  x: 0,
  y: 0,
};

/** a tween a replacement pass carries on: see Run.midfade */
export interface Fade {
  /** score ms until it starts (0 when it is already running) */
  delay: number;
  /** score ms it has left once started */
  remaining: number;
  /** where its values were going */
  to: Record<string, unknown>;
}

export interface Run {
  /** open the gate the run is parked at; mid-segment, complete the segment and park (§4.1) */
  advance(): void;
  /** stop everything; removed sprites are released unless a next run is keeping them (`keep`) */
  cancel(
    keep?: Set<ChoreoNode>,
    continuing?: Map<ChoreoNode, Set<string>>,
  ): void;
  cues: Cue[];
  /** the run's full length in seconds at 1×, gates included */
  readonly duration: number;
  finished: Promise<void>;
  /** nothing left to play: the run completed or was cancelled */
  isDone(): boolean;
  /**
   * The run completed and every cue it has is an ambient loop, still going
   * round. Such a run is done but not over: its loops play on until a pass
   * replaces it.
   */
  isLooping(): boolean;
  /**
   * Where each of this run's ambient loops is in its cycle. A replacement
   * run starts the same loop on the same sprite from there, so an edited
   * timeline retimes a loop rather than sending it back to the top.
   */
  loopPhases(): LoopPhases;
  /**
   * The values other than geometry this run is still TWEENING, or has yet
   * to tween — a fade cut short or not begun — one entry per tween, with
   * where its values were going, the delay left before it starts and the
   * time it had left, in score milliseconds. A tween's value is neither
   * moved nor borrowed, so a cancel stops it where it stands and nothing
   * gives it back: a replacement pass reads this to carry each one on to
   * its end (§3.1). Tweens behind a closed gate are not listed.
   */
  midfade(): Map<ChoreoNode, Fade[]>;
  /**
   * The sprites this run is DRIVING through space right now — an
   * unfinished move/spring/tween writing geometry — with each cue's
   * transition. A replacement pass reads this to complete its score: a
   * flying sprite the new score does not name gets a continuation move
   * instead of a one-frame release to rest (§3.1).
   */
  midflight(): Map<ChoreoNode, Record<string, unknown> | undefined>;
  /** standing at a gate, waiting for advance() — a still, and settled */
  readonly parked: boolean;
  pause(): void;
  /**
   * The run is not advancing itself: paused, parked at a gate, or otherwise
   * held. Its clock belongs to whoever stopped it.
   *
   * A held run keeps writing: inline width, height and transform stay on
   * every sprite it owns, so the geometry the page reports is the run's
   * rather than the stylesheet's. Anything deciding whether the world has
   * changed by measuring it has to know not to trust what it sees.
   */
  readonly paused: boolean;
  play(): void;
  /** put every element this run has touched back to its resting layout NOW */
  releaseForMeasure(): void;
  /** stand back up rested tween values the replacement drives itself (see ChoreoRun.restoreRested) */
  restoreRested(drives: (ve: VisualElement, key: string) => boolean): void;
  /**
   * One build backwards — a presentation's rule. Land PARKED at the previous
   * gate with everything ahead re-closed, and HOLD: a retreat never
   * plays, never self-opens a @delay gate, and the next advance() replays
   * the un-built segment forward. False when nothing stands behind the
   * clock (the caller falls through to whatever "back" means one level
   * out — an outer run, the previous slide).
   */
  retreat(): boolean;
  /** which gate-bounded segment the clock is in */
  readonly segment: number;
  /** playback rate: 1 is normal, 0.5 half, as Motion's controls */
  speed: number;
  /**
   * This run has no end of its own: its score is nothing but OPEN steps, so
   * it holds them — drawing its wires, keeping its holds — until it is
   * cancelled or replaced. A standing run is SETTLED, not in flight: there
   * is nothing to wait for, and `finished` will not resolve until a cancel.
   */
  readonly standing: boolean;
  /** the clock, in seconds at 1× — settable; setting it across a gate parks there */
  time: number;
  /** what every driven value was doing at the moment of interruption */
  velocities: Velocities;
  /**
   * Read the layout as the stylesheet asks for it, with this run's size
   * writes lifted for the span of `read` and put back before anything
   * paints: the inline width and height it borrowed, and the platform
   * animations playing them. Nothing is cancelled, jumped or seeked (ADR
   * 019 §1.3). What else the run writes is transforms and clips, which no
   * offset reads, so a pass can decide a keep from offsets while the run
   * flies or holds.
   */
  withRestSizes<T>(read: () => T): T;
}

interface RunOptions {
  /** where the region's frame stands as this run begins */
  camera?: CameraState;
  /** where the SHOT stands as this run begins — a 3D host's own pose */
  camera3d?: Camera3DState;
  /** the aim point the prior run left applied — see ChoreoRun.cameraAim */
  cameraAim?: { x: number; y: number } | null;
  /** the element the camera transform drives (the region's scene wrapper) */
  cameraFrame?: HTMLElement;
  /**
   * The run replaces one in flight (`ChoreoRun.inFlight`). What it moves is
   * already moving on screen, so its first frame advances like any other
   * instead of standing still.
   */
  continuing?: boolean;
  /**
   * Nothing in this region is staying — every participant it can see is a
   * leaver. See the note in `park`: it decides whether a gate this run stops
   * at is a gate anybody could still open.
   */
  doomed?: boolean;
  inherit?: Velocities;
  /** where the prior run's ambient loops stood, to carry them on from */
  loops?: LoopPhases;
  /**
   * The most animation time, in ms, one painted frame may advance. Unset,
   * a frame advances by the time since the last one (the frame loop caps
   * that at 40 ms). Set, a run behind a long frame slows down rather than
   * skipping: it lands later, and no frame jumps.
   */
  maxFrameStep?: number;
  /** a camera step landed or the run ended: the frame's new resting state */
  onCamera?(state: CameraState): void;
  /**
   * The 3D shot moved. Called every frame a `c.Camera3D` cue changes the
   * pose — including on a scrub, because the pose is sampled from the
   * score rather than remembered from playback. Choreo has no renderer of
   * its own; this is where the host's does the drawing.
   */
  onCamera3D?(state: Camera3DState): void;
  /**
   * A `c.Camera3D` cue began while playing: its whole curve, sampled at
   * even times over its window, for the host to play as platform
   * animations and follow (ADR 007 §1.4). The animations it returns are
   * the cue's: the run cancels them on a scrub, a landing or a
   * replacement, and the host's next write is inline.
   */
  onCamera3DFlight?(flight: Camera3DFlight): Animation[] | undefined;
  /**
   * A `c.Perform` command entered the folded set: dispatch it (§C4).
   * Deferred past the render pass, in time order, once per fold entry.
   */
  onPerform?(command: PerformCommand): void;
  /**
   * The folded set shrank — the clock moved to before a command the host
   * already holds. Reset commanded state; the remaining prefix is
   * re-dispatched, in order, immediately after.
   */
  onPerformReset?(): void;
  onSpriteDone(sprite: Sprite): void;
  /** what a cue's origin reads, taken before the pass wrote (`readOrigins`) */
  origins?: Map<Cue, Record<string, PropValue>>;
  /** the region's elevated layer, where c.Raise promotes the living */
  raisedLayer?: HTMLElement;
  /**
   * Motion is reduced for this run (`prefers-reduced-motion`, through the
   * region's MotionConfig). The score keeps its timing, but nothing it drives
   * travels: a positional value lands at its step's start — through the
   * engine, a loop, a text delivery, a path flight, the camera or a scroll —
   * while
   * opacity and colour still animate. It is the policy glimmer-motion applies
   * to a `{{motion}}` node, held to on the paths Choreo drives itself.
   */
  reduced?: boolean;
  removed: Sprite[];
  /** the space the region measures in; the run's own reads use it too */
  space?: MeasureSpace;
  /** the svg the tethers draw into */
  tetherLayer?: SVGSVGElement;
}

function isSpring(transition: Record<string, unknown> | undefined): boolean {
  if (!transition) {
    return false;
  }
  if (transition['type']) {
    return transition['type'] === 'spring';
  }
  return (
    'bounce' in transition ||
    'damping' in transition ||
    'stiffness' in transition ||
    'visualDuration' in transition
  );
}

/** hand a crop back: its layers clip nothing and stand where they are laid out */
function cropContent(crop: NonNullable<Cue['crop']>): HTMLElement | undefined {
  const inner = crop.layers[crop.layers.length - 1];
  if (!inner) {
    return undefined;
  }
  for (const child of inner.children) {
    if (
      child instanceof HTMLElement &&
      !child.hasAttribute('data-choreo-face')
    ) {
      return child;
    }
  }
  return undefined;
}

function releaseCrop(crop: NonNullable<Cue['crop']>) {
  for (const layer of crop.layers) {
    layer.style.removeProperty('overflow');
    layer.style.removeProperty('transform');
  }
  crop.surface?.style.removeProperty('transform');
  crop.surface?.style.removeProperty('opacity');
  const content = cropContent(crop);
  content?.style.removeProperty('transform');
  content?.style.removeProperty('transform-origin');
}

/**
 * A value as it stands once its cue has landed: a window that ends wide
 * open (a frame's `size: 'surface'` or `'clip'` window, `inset(0px)`) is
 * no clip at all, and is written as none, since an inset of nothing still
 * clips whatever the frame paints past its edge (its shadow, its ring)
 */
function landed(key: string, value: unknown): unknown {
  return key === 'clipPath' &&
    typeof value === 'string' &&
    /^inset\((0(px)?\s*)+(round [^)]*)?\)$/.test(value.trim())
    ? 'none'
    : value;
}

/**
 * Controls that wrap a platform Animation rather than a motion-dom one: the
 * frame clock's hold-back has no tween to move in them, and no private
 * fields to find.
 */
const platformControlled = new WeakSet<AnimationPlaybackControls>();

/**
 * A platform Animation in the controls shape the transport speaks, so
 * setPaused / speed / stopTrack drive it exactly like an engine animation.
 */
function platformControls(animation: Animation): AnimationPlaybackControls {
  const controls = {
    cancel: () => animation.cancel(),
    pause: () => animation.pause(),
    play: () => animation.play(),
    get speed() {
      return animation.playbackRate;
    },
    set speed(rate: number) {
      animation.playbackRate = rate;
    },
    get state() {
      return animation.playState;
    },
    stop: () => animation.cancel(),
    get time() {
      return ((animation.currentTime as number) ?? 0) / 1000;
    },
    set time(seconds: number) {
      animation.currentTime = seconds * 1000;
    },
  } as unknown as AnimationPlaybackControls;
  platformControlled.add(controls);
  return controls;
}

function carryVelocity(
  transition: Record<string, unknown>,
  cue: Cue,
  inherit: Velocities | undefined,
): Record<string, unknown> {
  if (!inherit || !cue.target || !isSpring(transition)) {
    return transition;
  }
  const was =
    inherit.get(cue.sprite.element) ??
    (cue.sprite.counterpart && inherit.get(cue.sprite.counterpart.element));
  if (!was) {
    return transition;
  }
  let out = transition;
  for (const key in cue.target) {
    const velocity = was.get(key);
    if (velocity) {
      if (out === transition) {
        out = { ...transition };
      }
      out[key] = { ...transition, velocity };
    }
  }
  return out;
}

const dash = (key: string) =>
  key.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());

/**
 * What each element's fades and springs last left on it, across runs, with
 * the state the element declared when they did (`data-choreo-state`): a
 * run's end values stand as the author's end state, until the element's
 * declared state changes and no score sets them again (`releaseStale`).
 */
const tweened = new WeakMap<
  VisualElement,
  Map<string, { el: HTMLElement; state: string | null }>
>();

/**
 * Hand back to the stylesheet what a fade or a spring left on these
 * elements for a state they no longer declare, where `targeted` (the keys
 * this pass's score sets on each) does not set it again. Left behind, such
 * a value is an end state the stylesheet does not say, and it stands until
 * something else writes it: a pane faded out and shown again by a render
 * that selected no fade stayed invisible.
 */
export function releaseStale(
  sprites: { element: HTMLElement; node: ChoreoNode }[],
  targeted: Map<ChoreoNode, Set<string>>,
): void {
  for (const { element, node } of sprites) {
    const ve = node.visualElement;
    const keys = ve && tweened.get(ve);
    if (!ve || !keys) {
      continue;
    }
    const state = element.getAttribute('data-choreo-state');
    let released = false;
    for (const [key, left] of keys) {
      if (left.state === state || targeted.get(node)?.has(key)) {
        continue;
      }
      ve.removeValue(key);
      left.el.style.removeProperty(dash(key));
      keys.delete(key);
      released = true;
    }
    if (!keys.size) {
      tweened.delete(ve);
    }
    if (released) {
      ve.render();
    }
  }
}

const noop = () => {};

/**
 * `key`'s computed value on `el`, as the number it is when it is one: a
 * keyframe pair of a string and a number (`['1', 0]`) is one motion will
 * not animate between, and lands at once
 */
function computedValue(el: HTMLElement, key: string): PropValue {
  const value = getComputedStyle(el).getPropertyValue(dash(key));
  if (!value) {
    return 0;
  }
  const number = Number(value);
  return Number.isNaN(number) ? value : number;
}

const SIZES: Record<string, true> = { height: true, width: true };

interface HeldValue {
  had: boolean;
  key: string;
  prior: unknown;
  priorStyle: string;
}

function applyHold(
  ve: VisualElement,
  el: HTMLElement,
  values: Record<string, PropValue>,
): HeldValue[] {
  const held: HeldValue[] = [];
  for (const key in values) {
    const had = ve.hasValue(key);
    const prior = had ? ve.getValue(key)!.get() : undefined;
    const priorStyle = key.startsWith('--')
      ? el.style.getPropertyValue(key)
      : ((el.style as unknown as Record<string, string>)[key] ?? '');
    const mv = ve.getValue(key, values[key]!)!;
    mv.jump(values[key]!);
    held.push({ had, key, prior, priorStyle });
  }
  ve.scheduleRender();
  return held;
}

function releaseHold(ve: VisualElement, el: HTMLElement, held: HeldValue[]) {
  for (const { had, key, prior, priorStyle } of held) {
    if (had) {
      ve.getValue(key)?.jump(prior as PropValue);
    } else {
      ve.removeValue(key);
      if (priorStyle) {
        el.style.setProperty(dash(key), priorStyle);
      } else {
        el.style.removeProperty(dash(key));
      }
    }
  }
  ve.scheduleRender();
}

/**
 * Set a platform animation to `at` ms into its window. Seeked while it is
 * pending, it starts from that time at the first frame the platform
 * paints it, however late that frame comes (a card's slow first render):
 * the first frame shows where the run starts. Until that frame it is
 * behind the run's clock by the wait, which is why a baked track lands
 * when the platform says it has, not when the clock does (platformDone).
 */
function startOn(anim: Animation, at: number, rate: number) {
  anim.playbackRate = rate;
  anim.currentTime = at;
}

/**
 * Whether every platform animation a track plays has reached its end: a
 * finished animation holds its last frame (`fill: both`), so landing the
 * finals inline and cancelling it then is invisible, while cancelling it
 * on the run's clock, while it is still a frame behind, lands it early.
 */
/** two camera shots the same to well under a pixel or a degree */
function sameShot(a: Camera3DState, b: Camera3DState): boolean {
  const near = (x: number, y: number) => Math.abs(x - y) < 1e-6;
  return (
    near(a.dolly, b.dolly) &&
    near(a.pitch, b.pitch) &&
    near(a.x, b.x) &&
    near(a.y, b.y) &&
    near(a.yaw, b.yaw) &&
    near(a.look?.x ?? 0, b.look?.x ?? 0) &&
    near(a.look?.y ?? 0, b.look?.y ?? 0) &&
    near(a.look?.z ?? 0, b.look?.z ?? 0)
  );
}

function platformDone(t: Track): boolean {
  return (t.platform ?? []).every((a) => a.playState === 'finished');
}

/** what one cue is doing right now */
interface Track {
  /** camera: the aim point in force when this step began */
  aimFrom?: { x: number; y: number };
  /** camera: this step's own aim point, frozen at its start */
  aimTo?: { x: number; y: number };
  /**
   * target: the pairs playing as platform animations (bakeTarget), each
   * with its eased progress over its own window, so an interruption can
   * read how fast it was going without a motion value having moved
   */
  baked?: Map<string, BakedValue>;
  /** camera: the platform animation flying the region's frame (§6.3) */
  cameraAnimation?: Animation;
  /** camera: where the frame stood when this step began */
  cameraFrom?: CameraState;
  /** camera: eased progress of the live step, for the aim-term lerp */
  cameraP?: number;
  /** camera: the resolved absolute target — relative cues (`by`) resolve
   * against the pose in force at start, absolute cues fill from it */
  cameraTo?: CameraState;
  /** the computed values its origin would read, taken before the pass wrote (`readOrigins`) */
  computed?: Record<string, PropValue>;
  controls?: AnimationPlaybackControls[];
  cue: Cue;
  delivery?: Delivery;
  /** scaled window on the master clock */
  end: number;
  /** camera3d: the shot as this cue began, and where it resolves to */
  from3d?: Camera3DState;
  held?: HeldValue[];
  loopAnimation?: Animation;
  /** how far into its cycle a loop began, in scaled ms: carried from the prior run's loop */
  loopOffset?: number;
  /** where each value stood when this track first started — the scrub-back frame */
  origin?: Record<string, PropValue>;
  /** completed while playing (finals landed / hold released) */
  passed: boolean;
  /** raise: how to put the element back where it was */
  perch?: {
    placeholder: HTMLElement;
    prior: string;
  };
  /** flight: the platform animations this track owns — cancelled before any measure */
  platform?: Animation[];
  /** an attachment refused once (an integrator under an exact clock): never driven again */
  refused?: boolean;
  /** scroll: the container being driven, and where it is headed */
  scrolling?: {
    cancelListener(): void;
    container: HTMLElement;
    from: { left: number; top: number };
    to: { left: number; top: number };
  };
  start: number;
  started: boolean;
  /** camera3d: the shot holds still for the cue's whole span, so nothing is flown */
  still?: boolean;
  /** camera3d: the resolved absolute shot this cue lands on */
  to3d?: Camera3DState;
  /** tether: the wire this step draws */
  wire?: SVGPathElement;
}

/** the values a track writes into the element's transform */
const TRANSFORMS = new Set([
  'x',
  'y',
  'z',
  'scale',
  'scaleX',
  'scaleY',
  'rotate',
  'rotateX',
  'rotateY',
]);

/**
 * The parts of an element's transform in the order motion composes them,
 * so a transform the platform animates composes exactly as the one motion
 * renders inline before and after it
 */
const TRANSFORM_ORDER = [
  'x',
  'y',
  'z',
  'translateX',
  'translateY',
  'translateZ',
  'scale',
  'scaleX',
  'scaleY',
  'rotate',
  'rotateX',
  'rotateY',
  'rotateZ',
  'skew',
  'skewX',
  'skewY',
] as const;

const TRANSFORM_FUNCTION: Record<string, string> = {
  x: 'translateX',
  y: 'translateY',
  z: 'translateZ',
};

/** one transform part as CSS: motion's default units for a bare number */
function transformPart(key: string, value: unknown): string {
  const fn = TRANSFORM_FUNCTION[key] ?? key;
  let v = String(value);
  if (typeof value === 'number') {
    if (key.startsWith('rotate') || key.startsWith('skew')) {
      v += 'deg';
    } else if (!key.startsWith('scale')) {
      v += 'px';
    }
  }
  return `${fn}(${v})`;
}

/** the values a cue's target may play as platform animations (bakeTarget) */
const PLATFORM_KEYS = new Set([
  ...TRANSFORMS,
  'opacity',
  'clipPath',
  'filter',
  'backgroundColor',
  'color',
  'width',
  'height',
]);

const UNITLESS = new Set(['opacity', 'scale', 'scaleX', 'scaleY']);

/** a non-transform value as CSS: a bare number is px unless unitless */
function cssValue(key: string, value: unknown): string {
  return typeof value === 'number' && !UNITLESS.has(key)
    ? `${value}px`
    : String(value);
}

/** a target value playing on the platform: its keyframes and its clock */
interface BakedValue {
  /** the platform animation playing it, whose time is the frame being drawn */
  animation?: Animation;
  /** the value `ms` into its window, for numeric keyframes; undefined otherwise */
  at: (ms: number) => number | undefined;
  /** ms into the track's window before it starts */
  delay: number;
  /** its length in ms */
  ms: number;
}

/**
 * How a target value's transition is read: the cue's, or the one the value
 * has of its own (`transition[key]`: a delayed fade, a carried velocity)
 */
function transitionFor(
  transition: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  const own = transition[key];
  return own && typeof own === 'object' && !Array.isArray(own)
    ? (own as Record<string, unknown>)
    : transition;
}

/**
 * A target value's keyframes as the platform plays them: their offsets
 * (`times`, else evenly spaced), the easing between each pair of them as a
 * linear() over that segment, and the value at any ms for numeric frames.
 * A spring is sampled on the pair's own distance, so a carried velocity
 * (in the value's units per second) means what it says
 */
function bakeFrames(
  transition: Record<string, unknown>,
  frames: PropValue[],
  ms: number,
): { at: BakedValue['at']; easings: string[]; offsets: number[] } | null {
  const n = frames.length;
  // a frame read off the computed style is a string ('12px', '45deg'): its
  // number is the value the platform draws, in motion's default unit
  const numeric = frames.map((f) =>
    typeof f === 'number'
      ? f
      : typeof f === 'string' && /^-?\d*\.?\d+(px|deg)?$/.test(f)
        ? Number.parseFloat(f)
        : Number.NaN,
  );
  const isNumeric = numeric.every((v) => !Number.isNaN(v));
  if (isSpring(transition)) {
    if (n !== 2) {
      return null;
    }
    const a = isNumeric ? numeric[0]! : 0;
    const b = isNumeric ? numeric[1]! : 1;
    const generator = springGenerator({
      ...transition,
      keyframes: [a, b === a ? a + 1 : b],
    } as never);
    const distance = b - a || 1;
    const progress = (t: number) => (generator.next(t).value - a) / distance;
    return {
      at: isNumeric
        ? (t) => a + (b - a) * progress(Math.min(ms, Math.max(0, t)))
        : () => undefined,
      easings: [generateLinearEasing((p: number) => progress(p * ms), ms)],
      offsets: [0, 1],
    };
  }
  const times = transition['times'] as number[] | undefined;
  const offsets =
    times && times.length === n
      ? times
      : frames.map((_, i) => (n > 1 ? i / (n - 1) : 1));
  const ease = easingDefinitionToFunction(
    (transition['ease'] as never) ?? 'easeInOut',
  );
  const easings = offsets.slice(0, -1).map((from, i) => {
    const segment = Math.max(1, (offsets[i + 1]! - from) * ms);
    return generateLinearEasing(ease, segment);
  });
  return {
    at: isNumeric
      ? (t) => {
          const p = ms > 0 ? Math.min(1, Math.max(0, t / ms)) : 1;
          let i = 0;
          while (i < n - 2 && p >= offsets[i + 1]!) {
            i++;
          }
          const span = offsets[i + 1]! - offsets[i]!;
          const local = span > 0 ? (p - offsets[i]!) / span : 1;
          return (
            numeric[i]! +
            (numeric[i + 1]! - numeric[i]!) *
              ease(Math.min(1, Math.max(0, local)))
          );
        }
      : () => undefined,
    easings,
    offsets,
  };
}

let warnedPrivateFields = false;

/** let the next run that misses motion-dom's private fields say so again (a test's reset) */
export function resetRunWarnings() {
  warnedPrivateFields = false;
}

/** the run's frame clock reads motion-dom's private animation fields; say once when they are gone */
function warnPrivateFieldsMoved() {
  if (warnedPrivateFields) {
    return;
  }
  warnedPrivateFields = true;
  console.warn(
    "@cardstack/choreo: motion-dom no longer exposes the animation fields a run's frame clock reads (_animation, startTime, holdTime); a run compiled in a long task will open its tweens that far in, and with @maxFrameStep a long frame will skip them ahead instead of slowing them",
  );
}

export class ChoreoRun implements Run {
  cues: Cue[];
  velocities: Velocities = new Map();
  finished: Promise<void>;

  // deliberately untracked: the clock mutates inside render-adjacent
  // computations (the pass barrier, engine frames), where a tracked write
  // after a read is an error. Reactive mirrors can wrap this handle later.
  private master = 0;
  private playing = true;
  private parkedAt: (GateMark & { opened: boolean }) | null = null;
  private rate = 1;

  private readonly scale = motionSpeed();
  private readonly reduced: boolean;
  readonly standing: boolean;
  private readonly total: number;
  private readonly gates: (GateMark & { opened: boolean })[];
  private tracks: Track[] = [];
  private readonly rowEnd = new Map<Sprite, number>();
  private released = new Set<Sprite>();
  private pending: Set<Sprite>;
  private readonly options: RunOptions;
  private borrowedValues: {
    el: HTMLElement;
    key: string;
    /** what the style ATTRIBUTE already said, restored on release — an
     *  inline declaration removeProperty cannot resurrect */
    prior: string;
    ve: VisualElement;
  }[] = [];
  /** rest is what releaseForMeasure jumps to: 0 for translates, 1 for scales, 'none' for clips */
  private movedValues: {
    key: string;
    rest?: PropValue;
    ve: VisualElement;
  }[] = [];
  /**
   * the transforms in-flight tweens carry, which the last releaseForMeasure
   * rested, so a replacement that drives one can stand it back up
   * (restoreRested)
   */
  private retired: {
    tweened: { key: string; value: unknown; ve: VisualElement }[];
  } = { tweened: [] };
  /**
   * every value this run pinned, for the span of the run and after it: a
   * size carries what the style attribute said before the pin, so a read
   * at rest (withRestSizes) can lift the run's write however the run was
   * driven since (played, released at its end, scrubbed back)
   */
  private owned: {
    el: HTMLElement;
    key: string;
    prior?: string;
    ve: VisualElement;
  }[] = [];
  private cancelled = false;
  private ended = false;
  private resolveFinished!: () => void;
  private ticking = false;
  /**
   * The next tick is the first since the clock started (or resumed): it
   * paints the run where it stands and advances nothing. The frame loop's
   * delta on that tick is the time since ITS last frame, up to 40 ms, so a
   * run started by a render pass would otherwise open with that whole step
   * on its own clock: every cue the clock starts, gates, or drives frame by
   * frame (a camera, a wire, a later cue's start) would begin that far in.
   * The tweens the run started get the same fresh start from holdBack. A
   * run that opens `continuing` skips it.
   */
  private freshClock = false;
  /**
   * The run replaces one in flight and has not painted yet. Its first frame
   * continues a motion already on screen, so it advances like any other
   * frame, the clock and its tweens alike: standing still there would draw
   * the last frame twice. A later start (a resume, a gate) is from rest.
   */
  private continuing = false;
  /** the frame timestamp holdBack saw last; undefined before its first frame */
  private lastStamp: number | undefined;
  /**
   * motion-dom's clock as the run (re)started ticking. That clock holds one
   * reading until the microtask queue next drains, and startTicking reads it
   * in the same synchronous call that started or resumed the run's tweens,
   * so this is the time they were dated from, however long the task ran
   * before it.
   */
  private startedAt = 0;
  private autoTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(compiled: Compiled, options: RunOptions) {
    this.options = options;
    this.continuing = options.continuing ?? false;
    this.reduced = options.reduced ?? false;
    this.camera = options.camera ?? { x: 0, y: 0, zoom: 1 };
    this.camera3d = options.camera3d ?? {
      dolly: 1,
      pitch: 0,
      x: 0,
      y: 0,
      yaw: 0,
    };
    this.initial3d = { ...this.camera3d };
    this.cameraAim = options.cameraAim ?? null;
    // frozen: the fold a random-access seek reconstructs the camera from
    this.initialCamera = { ...this.camera };
    this.initialAim = this.cameraAim ? { ...this.cameraAim } : null;
    this.cues = compiled.cues;
    this.pending = new Set(options.removed);
    const s = this.scale;
    this.gates = compiled.gates.map((g) => ({
      at: g.at * s,
      auto: g.auto === undefined ? undefined : g.auto * s,
      opened: false,
    }));
    this.standing = compiled.open ?? false;
    let total = 0;
    for (const cue of this.cues) {
      const start = cue.start * s;
      const duration = cue.duration * s;
      this.tracks.push({
        computed: options.origins?.get(cue),
        cue,
        end: start + duration,
        passed: false,
        start,
        started: false,
      });
      // an ambient loop plays past the run's end and a STANDING cue has no
      // end at all: neither may lend the run a length
      if (!cue.loop && !cue.standing) {
        total = Math.max(total, start + duration);
      }
      // …and neither may hold a leaver's row open forever
      this.rowEnd.set(
        cue.sprite,
        Math.max(
          this.rowEnd.get(cue.sprite) ?? 0,
          cue.standing ? start : start + duration,
        ),
      );
    }
    for (const g of this.gates) {
      total = Math.max(total, g.at);
    }
    // a counterpart lives at least as long as the sprite that replaced it
    for (const [sprite, end] of this.rowEnd) {
      if (sprite.counterpart) {
        this.rowEnd.set(
          sprite.counterpart,
          Math.max(this.rowEnd.get(sprite.counterpart) ?? 0, end),
        );
      }
    }
    this.total = total;
    this.finished = new Promise<void>((resolve) => {
      this.resolveFinished = resolve;
    });
    this.pinStarts();
    // everything at t=0 starts NOW, synchronously — holds land and first
    // keyframes pin before the browser paints the destination layout
    this.evaluate();
    this.startTicking();
    activeRuns.add(this);
    void this.finished.then(() => {
      activeRuns.delete(this);
      this.unlayer();
    });
  }

  /**
   * Elements promoted to their own compositor layer while they fly, with
   * the will-change each had before. A transform the engine writes each
   * frame on an unpromoted element makes the browser repaint and re-raster
   * it at every step (a scaling sheet with a whole card in it measured ten
   * times the raster); promoted, it is rastered once and the GPU moves the
   * texture. Released when the run settles or is cancelled.
   */
  private layered = new Map<HTMLElement, string>();

  private layer(el: HTMLElement) {
    if (this.layered.has(el)) {
      return;
    }
    this.layered.set(el, el.style.willChange);
    if (!el.style.willChange) {
      el.style.willChange = 'transform';
    }
  }

  private unlayer() {
    for (const [el, prior] of this.layered) {
      el.style.willChange = prior;
    }
    this.layered.clear();
  }

  /* ---- the public face, in seconds at 1× ---- */

  get duration(): number {
    return this.total / this.scale / 1000;
  }

  get paused(): boolean {
    return !this.playing;
  }

  get time(): number {
    return this.master / this.scale / 1000;
  }

  /**
   * The run's motion is under way on screen: it is playing, its clock has
   * not reached its end, and it has painted a frame since it started or
   * resumed, or carries on a run that had. A run compiled and replaced
   * before any frame was never seen moving, so its replacement starts from
   * rest.
   */
  get inFlight(): boolean {
    return (
      this.ticking &&
      this.master < this.total &&
      (this.lastStamp !== undefined || this.continuing)
    );
  }

  set time(seconds: number) {
    this.seekTo(seconds * 1000 * this.scale);
  }

  get speed(): number {
    return this.rate;
  }

  set speed(rate: number) {
    this.rate = rate;
    for (const t of this.tracks) {
      t.controls?.forEach((c) => (c.speed = rate));
      if (t.delivery) {
        t.delivery.speed(rate);
      }
      if (t.loopAnimation) {
        t.loopAnimation.playbackRate = rate;
      }
      if (t.cameraAnimation) {
        t.cameraAnimation.playbackRate = rate;
      }
    }
  }

  get segment(): number {
    let n = 0;
    for (const g of this.gates) {
      if (this.master > g.at || (this.master === g.at && g.opened)) {
        n++;
      }
    }
    return n;
  }

  get parked(): boolean {
    return this.parkedAt !== null;
  }

  /**
   * ATTACH: write each attached region's clock from this one's.
   *
   * Several windows may name one region — a film's every beat has a plate
   * window, and the plate is one region re-keyed per beat — so the run
   * resolves ONE governing window per region on every evaluate: the window
   * that holds `now`; else the latest past one, if it holds; else the
   * earliest future one, which stands the child at its head (Remotion's
   * premount: mounted early, clock frozen at `in`). The child's run is
   * paused and told `in + (now − start) × rate`. No history is kept on
   * either side, which is what makes a seek into a window land where
   * playing there would.
   */
  private driveAttachments(now: number) {
    let governing: Map<string, Track> | undefined;
    for (const t of this.tracks) {
      const a = t.cue.attach;
      if (!a || t.refused) {
        continue;
      }
      governing ??= new Map();
      const g = governing.get(a.region);
      if (!g) {
        governing.set(a.region, t);
        continue;
      }
      const rank = (x: Track) =>
        now >= x.start && now < x.end ? 2 : now >= x.end ? 1 : 0;
      const rt = rank(t);
      const rg = rank(g);
      if (
        rt > rg ||
        (rt === rg && rt === 1 && t.end > g.end) ||
        (rt === rg && rt === 0 && t.start < g.start)
      ) {
        governing.set(a.region, t);
      }
    }
    if (!governing) {
      return;
    }
    for (const [region, t] of governing) {
      const a = t.cue.attach!;
      const child = choreoHostById(region)?.currentRun() ?? null;
      if (!child || child === this) {
        continue;
      }
      if (a.exact && child.hasIntegrator()) {
        // refused ONCE, loudly, and never driven: the film goes on, the
        // attachment stands dead, and the error names the region
        t.refused = true;
        console.error(
          `choreo: <Choreo "${region}"> is attached under an exact clock, ` +
            'but its score integrates (a spring or a follow): its state is ' +
            'its history, and a driven clock has none',
        );
        continue;
      }
      let local: number;
      if (now < t.start) {
        local = a.in;
      } else if (now < t.end) {
        local = a.in + ((now - t.start) / 1000 / this.scale) * a.rate;
      } else if (a.end === 'hold') {
        local = a.in + (t.cue.duration / 1000) * a.rate;
      } else {
        continue;
      }
      // PLAY WHEN PLAYING, SEEK WHEN SEEKING. A parent that is playing
      // lets the child play too — natively, on the compositor, as smooth
      // as it ever was — and corrects it only past a frame of drift; a
      // parent that is paused or scrubbed holds the child and writes its
      // clock. Both are the same statement of where the child stands at
      // `now`; only the means differ, and the means is what smoothness
      // is made of.
      const inside = now >= t.start && now < t.end;
      if (this.playing && inside && !this.ended) {
        if (child.paused) {
          child.time = local;
          child.play();
        } else if (Math.abs(child.time - local) > 1 / 30) {
          child.time = local;
        }
        const speed = this.rate * a.rate;
        if (Math.abs(child.speed - speed) > 1e-6) {
          child.speed = speed;
        }
        continue;
      }
      if (!child.paused) {
        child.pause();
      }
      if (Math.abs(child.time - local) > 1e-4) {
        child.time = local;
      }
    }
  }
  /** does this run's score integrate — a spring, a follow — so that its state is its history? */
  hasIntegrator(): boolean {
    return this.tracks.some((t) => t.cue.kind === 'spring' || !!t.cue.derive);
  }
  /**
   * Live visible crop-window rects (plus any carried tile face/plate) for
   * in-flight opening crop tracks (non-handOff). Read right before
   * `releaseForMeasure()` so a mid-flight layout change (e.g. a fresh-loaded
   * card resolving `prefersWideFormat` and widening from 800px to 100%)
   * continues its opening crop and tile-face crossfade seamlessly from the
   * current visible window rather than unclipping or dropping the tile face.
   */
  openingCropRects(): Map<
    ChoreoNode,
    { face?: HTMLElement; plate?: HTMLElement; rect: DOMRect }
  > {
    const out = new Map<
      ChoreoNode,
      { face?: HTMLElement; plate?: HTMLElement; rect: DOMRect }
    >();
    if (this.cancelled || this.ended) {
      return out;
    }
    for (const t of this.tracks) {
      const crop = t.cue.crop;
      if (!crop || crop.handOff) {
        continue;
      }
      const span = Math.max(1, t.end - t.start);
      const platformTime = t.platform?.[0]?.currentTime;
      const ms =
        typeof platformTime === 'number'
          ? Math.min(span, Math.max(0, platformTime))
          : Math.min(span, Math.max(0, this.master - t.start));
      if (ms >= span) {
        continue;
      }
      const base = t.cue.sprite.final?.page;
      if (!base) {
        continue;
      }
      const p = this.cropProgress(t, ms);
      const q = Math.min(1, p);
      const frame = this.cropFrame(t, p);
      const [from, to] = crop.window;
      const w = from.width + (to.width - from.width) * q;
      const h = from.height + (to.height - from.height) * q;
      if (w >= 1 && h >= 1) {
        out.set(t.cue.sprite.node, {
          face: crop.face
            ? (crop.face.element.cloneNode(true) as HTMLElement)
            : undefined,
          plate: crop.face?.plate
            ? (crop.face.plate.element.cloneNode(true) as HTMLElement)
            : undefined,
          rect: new DOMRect(base.x + frame.x, base.y + frame.y, w, h),
        });
      }
    }
    return out;
  }

  isDone(): boolean {
    return this.ended || this.cancelled;
  }
  isLooping(): boolean {
    return (
      this.ended &&
      !this.cancelled &&
      this.tracks.length > 0 &&
      this.tracks.every(
        (t) =>
          t.cue.loop &&
          t.loopAnimation !== undefined &&
          t.loopAnimation.playState !== 'idle',
      )
    );
  }
  /**
   * A text delivery is still standing in for its sprite's text. The clock
   * can end first: a delivery lands on its own platform animations, and the
   * run leaves it to finish its tail rather than cutting it short.
   */
  get delivering(): boolean {
    return (
      !this.cancelled && this.tracks.some((t) => t.delivery?.inFlight === true)
    );
  }

  loopPhases(): LoopPhases {
    const out: LoopPhases = new Map();
    for (const t of this.tracks) {
      const animation = t.loopAnimation;
      if (!animation || animation.playState === 'idle') {
        continue;
      }
      const cycle = Number(animation.effect?.getComputedTiming().duration);
      if (!(cycle > 0)) {
        continue;
      }
      const node = t.cue.sprite.node;
      let phases = out.get(node);
      if (!phases) {
        out.set(node, (phases = new Map()));
      }
      phases.set(
        loopKey(t.cue),
        (Number(animation.currentTime ?? 0) % cycle) / cycle,
      );
    }
    return out;
  }

  midflight(): Map<ChoreoNode, Record<string, unknown> | undefined> {
    const out = new Map<ChoreoNode, Record<string, unknown> | undefined>();
    if (this.isDone()) {
      return out;
    }
    for (const t of this.tracks) {
      const { cue } = t;
      if (!t.started || t.passed) {
        continue;
      }
      const geometry =
        cue.flight !== undefined ||
        (cue.target !== undefined &&
          MIDFLIGHT_KEYS.some((key) => key in cue.target!));
      if (geometry) {
        out.set(cue.sprite.node, cue.transition);
      }
    }
    return out;
  }

  midfade(): Map<ChoreoNode, Fade[]> {
    const out = new Map<ChoreoNode, Fade[]>();
    if (this.isDone()) {
      return out;
    }
    const now = this.master;
    // the score past a closed gate waits for its advance(): not carried
    const gate = this.gates.find((g) => !g.opened && g.at >= now)?.at;
    // the tracks are timed in scaled ms; a cue's times are score ms
    const scale = this.scale || 1;
    for (const t of this.tracks) {
      const { cue } = t;
      if (
        t.passed ||
        t.end <= now ||
        (gate !== undefined && t.start >= gate && !t.started) ||
        cue.kind !== 'tween' ||
        cue.loop ||
        cue.borrow ||
        !cue.target
      ) {
        continue;
      }
      // Motion ends a tween that repeats an odd number of times, other than
      // as a loop, on its FIRST keyframe (motion-dom's getFinalKeyframe)
      const { repeat, repeatType } = (cue.transition ?? {}) as {
        repeat?: number;
        repeatType?: string;
      };
      const first =
        typeof repeat === 'number' && repeat % 2 === 1 && repeatType !== 'loop';
      const to: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(cue.target)) {
        if (MIDFLIGHT_KEYS.includes(key)) {
          continue;
        }
        const end = Array.isArray(value)
          ? value[first ? 0 : value.length - 1]
          : value;
        if (end !== undefined && end !== null) {
          to[key] = end;
        }
      }
      if (!Object.keys(to).length) {
        continue;
      }
      const begins = Math.max(now, t.start);
      const fades = out.get(cue.sprite.node) ?? [];
      fades.push({
        delay: (begins - now) / scale,
        remaining: (t.end - begins) / scale,
        to,
      });
      out.set(cue.sprite.node, fades);
    }
    return out;
  }

  /* ---- transport ---- */

  pause() {
    if (!this.playing) {
      return;
    }
    this.playing = false;
    this.setPaused(true);
    // a paused parent holds what it drives, where the clock stands
    this.driveAttachments(this.master);
    this.scheduleRestill();
  }

  play() {
    if (this.playing || this.ended || this.cancelled) {
      return;
    }
    if (this.parkedAt) {
      return; // parked is a gate's business; advance() opens it
    }
    this.playing = true;
    this.setPaused(false);
    this.startTicking();
  }

  advance() {
    if (this.ended || this.cancelled) {
      return;
    }
    const gate = this.parkedAt;
    if (gate) {
      // open the gate and go
      gate.opened = true;
      this.parkedAt = null;
      clearTimeout(this.autoTimer);
      this.playing = true;
      this.setPaused(false);
      this.startTicking();
      return;
    }
    // mid-segment: complete it instantly and park at the gate (§4.1) —
    // a presenter's click-through. Past the last gate, complete the run.
    const next = this.gates.find((g) => !g.opened && g.at >= this.master);
    this.seekTo(next ? next.at : this.total);
    if (!next && this.master >= this.total && !this.standing) {
      this.finish();
    }
  }

  retreat(): boolean {
    if (this.cancelled) {
      return false;
    }
    // the boundary behind the clock: parked AT a gate, the build behind
    // is the previous one; mid-segment, it is the start of this segment
    const eps = 1e-6;
    const behind = this.gates.filter((g) => g.at < this.master - eps);
    const target = behind[behind.length - 1];
    if (!target) {
      return false;
    }
    clearTimeout(this.autoTimer);
    // everything at or ahead of the landing replays forward from here —
    // an opened gate left open would let the next advance() sail PAST
    // the un-built segment instead of playing it
    for (const g of this.gates) {
      if (g.at >= target.at) {
        g.opened = false;
      }
    }
    // a finished run has state behind it too: un-end so advance() works.
    // (Leavers a finish released stay released — a retreat un-builds the
    // score, not the exits the region already settled.)
    this.ended = false;
    // Land a half-millisecond SHY of the gate, not on it: a backward
    // still restores a cleared cue's committed finals only when the
    // playhead stands strictly before its start, and half a millisecond
    // is invisible while advance() — which opens the gate first — plays
    // straight through it.
    this.master = Math.max(0, target.at - 0.5);
    this.playing = false;
    this.setPaused(true);
    this.evaluate();
    this.park(target, false);
    return true;
  }

  /* ---- the clock ---- */

  private startTicking() {
    if (this.ticking || !this.playing || this.cancelled || this.ended) {
      return;
    }
    this.ticking = true;
    this.freshClock = !this.continuing;
    this.lastStamp = undefined;
    this.startedAt = time.now();
    // read runs before update: the animations tick after the hold-back.
    // Without a cap, the fresh start is its only business: one frame.
    frame.read(this.holdBack, !!this.options.maxFrameStep);
    frame.update(this.tick, true);
  }

  private stopTicking() {
    if (this.ticking) {
      this.ticking = false;
      this.continuing = false;
      cancelFrame(this.tick);
      cancelFrame(this.holdBack);
    }
  }

  /** what one painted frame advances a running clock: the frame loop's delta, capped */
  private frameStep(data: FrameData) {
    const step = this.options.maxFrameStep;
    return step ? Math.min(data.delta, step) : data.delta;
  }

  /**
   * The fresh start and maxFrameStep for the animations themselves. The
   * run's own clock gets both in tick; the tweens and springs it started
   * run on motion-dom's frame clock, which takes the real time since their
   * start, so they would open and skip on their own. Before they update,
   * each one driven on the main thread has its start moved:
   *
   * - on the first frame the run paints, to this frame, less the progress
   *   it had as the run started. A tween the pass began was dated from
   *   motion-dom's clock, which holds one reading through a synchronous
   *   stretch of work, so a pass late in a long one would date it back to
   *   that reading and its first frame would show that much of it gone; it
   *   opens at zero instead. A tween resuming with the run is dated from
   *   the same reading less its held time, and keeps it. Every way the
   *   clock stops (a pause, a gate, a seek) holds the run's tweens first,
   *   and no gate stands inside a parallel, so no tween is still running
   *   when the clock starts again. A `continuing` run moves them one
   *   ordinary frame further, as its clock moves;
   * - after that, with a cap, on by the time past the cap since the last
   *   frame: it resumes from where the last frame left it, plus one step.
   *   Without a cap this runs on the first frame only.
   *
   * Animations on the compositor (WAAPI) start on the frame that commits
   * them and kept playing through a long frame; they are left alone.
   */
  private holdBack = (data: FrameData) => {
    const step = this.options.maxFrameStep;
    const last = this.lastStamp;
    this.lastStamp = data.timestamp;
    // the first frame of a run continuing one in flight is an ordinary one
    const opening =
      last === undefined && this.continuing ? this.frameStep(data) : 0;
    if (last === undefined) {
      this.continuing = false;
    }
    for (const t of this.tracks) {
      for (const c of t.controls ?? []) {
        if (platformControlled.has(c)) {
          continue;
        }
        // the wrapper's resolved animation, read without the getter that
        // flushes pending keyframes. These are motion-dom's private fields
        // (VENDORED.md lists them for a bump to check). Setting a control's
        // speed as the run starts it resolves it, so from the first frame a
        // control without them means the fields moved, and neither the fresh
        // start nor the cap reaches the tweens.
        const inner = (c as unknown as { _animation?: object })._animation as
          | { holdTime?: number | null; startTime?: number | null }
          | undefined;
        if (
          !inner ||
          (!('animation' in inner) &&
            !('startTime' in inner && 'holdTime' in inner))
        ) {
          warnPrivateFieldsMoved();
        }
        if (
          !inner ||
          'animation' in inner ||
          typeof inner.startTime !== 'number' ||
          inner.holdTime !== null
        ) {
          continue;
        }
        if (last === undefined) {
          const progress = Math.max(0, this.startedAt - inner.startTime);
          inner.startTime = data.timestamp - progress - opening;
        } else if (step && data.timestamp - last > step) {
          inner.startTime += data.timestamp - last - step;
        }
      }
    }
  };

  private tick = (data: FrameData) => {
    if (!this.playing || this.cancelled || this.ended) {
      this.stopTicking();
      return;
    }
    const delta = this.freshClock ? 0 : this.frameStep(data);
    this.freshClock = false;
    const next = this.master + delta * this.rate;
    const gate = this.gates.find(
      (g) => !g.opened && g.at >= this.master && g.at <= next,
    );
    if (gate) {
      this.master = gate.at;
      // the boundary is exclusive: a cue starting AT the gate is the next
      // segment's first word, and must not begin while the run parks
      this.evaluate(gate.at);
      this.park(gate);
      return;
    }
    this.master = next;
    this.evaluate();
    // playing forward is the only clock that releases a leaver — a scrub is
    // a still and must stay reversible
    for (const [sprite, end] of this.rowEnd) {
      if (this.master >= end && !this.released.has(sprite)) {
        this.released.add(sprite);
        if (this.pending.delete(sprite)) {
          this.options.onSpriteDone(sprite);
        }
      }
    }
    // A standing run has played everything it has and still is not over:
    // its open cues are the picture, and they hold until something replaces
    // them. It keeps ticking so the wires it draws keep following.
    // …and not before the platform has: an animation a stalled frame
    // started late is still a frame short of its end when the clock is
    // past it, and landing it then is the pop it was baked to avoid
    if (
      this.master >= this.total &&
      !this.standing &&
      this.tracks.every((t) => !t.started || t.passed || platformDone(t))
    ) {
      this.finish();
    }
  };

  private park(gate: GateMark & { opened?: boolean }, auto = true) {
    (gate as { opened: boolean }).opened = false;
    this.parkedAt = gate as GateMark & { opened: boolean };
    this.playing = false;
    this.stopTicking();
    /**
     * HAND BACK THE LEAVERS, but only when nobody is left to open the gate.
     *
     * `pending` is removed sprites and nothing else — elements a <Presence>
     * is holding in the document only because this run undertook to see them
     * out. Parking stops the clock (above), so from here nothing advances:
     * every row end still ahead of `master` is unreachable, `onSpriteDone`
     * can never fire for it, and `finished` never resolves. The Presence
     * waits on a beat that is not coming.
     *
     * `doomed` is what separates that from an ordinary build, and the
     * distinction is real rather than a hedge. A gated build parks with the
     * same sprites pending and means it: the slide is still on screen, the
     * click is still coming, and the leaver is meant to fly out when it
     * arrives — releasing it there would make the item vanish instead, which
     * is the animation the registration exists to protect. A region where
     * every participant is leaving has no slide left to click on. Nothing
     * stays, so nothing can ask, and the gate is waiting on an event that
     * cannot happen.
     *
     * That is not hypothetical. Rack's score is a gate followed by one
     * parallel over sixty-one tiles, held still until its slider asks — so
     * filtering its card out of the gallery compiled a score that parked at
     * t=0 with all sixty-one of its participants pending and a clock that
     * never moved. Because <Presence> releases its leavers as a BATCH, those
     * sixty-one held all forty cards leaving beside them: under the default
     * mode the survivors never closed up, and under popLayout forty
     * invisible cards stayed lifted over the grid taking clicks meant for
     * the two you could see.
     *
     * A parked run is a STILL, in this file's own words — settled, not in
     * flight. A still is not an exit animation, so there is nothing here to
     * cut short. If the gate is ever opened the elements are simply gone,
     * which is what leaving means.
     */
    if (this.options.doomed) {
      for (const sprite of [...this.pending]) {
        this.pending.delete(sprite);
        this.options.onSpriteDone(sprite);
      }
    }
    // the engine's clock and this one drift by a frame: anything that ends
    // at or before the gate LANDS — a parked segment is complete, exactly
    // (§4.1's click-through rule, applied to the natural arrival too)
    for (const t of this.tracks) {
      if (t.started && !t.cue.loop && !t.cue.hold && t.end <= this.master) {
        this.completeTrack(t);
      }
    }
    this.setPaused(true);
    this.scheduleRestill();
    // a @delay gate opens itself only when the clock ARRIVES forward: a
    // park reached by stepping back holds until the user advances — the
    // presentation rule. Without this, backing onto a self-opening gate
    // replayed the build on its own a beat later.
    if (auto && gate.auto !== undefined) {
      this.autoTimer = setTimeout(() => {
        if (this.parkedAt === gate && !this.cancelled) {
          this.advance();
        }
      }, gate.auto / this.rate);
    }
  }

  private finish() {
    if (this.ended) {
      return;
    }
    this.ended = true;
    this.stopTicking();
    // the windows it drove are past: hold or leave them, per their policy
    this.driveAttachments(this.master);
    this.options.onCamera?.({ ...this.camera });
    // land every remaining final before handing the layout back; ambient
    // loops play on until the next pass cancels them
    for (const t of this.tracks) {
      if (t.started && !t.cue.loop && !t.cue.hold && !t.cue.delivery) {
        this.completeTrack(t);
      }
    }
    // the stylesheet owns the elements again between runs
    this.releaseForMeasure();
    for (const sprite of [...this.pending]) {
      this.pending.delete(sprite);
      this.options.onSpriteDone(sprite);
    }
    this.resolveFinished();
  }

  /* ---- cue lifecycle against the clock ---- */

  private setPaused(paused: boolean) {
    const now = this.master;
    for (const t of this.tracks) {
      if (!t.started) {
        continue;
      }
      // resume only what the clock is inside — an animation kept alive for
      // scrubbing must not play before its start or after its end
      const due = now >= t.start && (now < t.end || t.cue.loop);
      const run = !paused && due;
      // Touch only live animations. An accelerated animation that FINISHED
      // has already committed its finals and been cancelled — and the WAAPI
      // pause procedure RESURRECTS a cancelled animation, parked at zero
      // with fill:both, its FIRST keyframe overriding the committed finals.
      // That is how the Playhead's receipt reappeared at the park: pausing
      // the run paused its long-finished [1→0] spring, which came back as
      // a standing opacity 1. play() on a finished control is the same
      // hazard in the other direction: it restarts the spring from zero.
      t.controls?.forEach((c) => {
        if (run) {
          if (c.state === 'running' || c.state === 'paused') {
            c.play();
          }
        } else if (c.state === 'running') {
          c.pause();
        }
      });
      if (t.delivery) {
        if (paused && now >= t.end) {
          // a tail still playing behind the clock: a still past the cue's
          // window is one in which it has landed, and nothing would resume
          // a held tail, which would leave its stand-in spans up for good
          t.delivery.complete();
        } else {
          (run ? t.delivery.play : t.delivery.pause)();
        }
      }
      if (t.loopAnimation) {
        if (run) {
          t.loopAnimation.play();
        } else {
          t.loopAnimation.pause();
        }
      }
      if (t.cameraAnimation) {
        if (run) {
          t.cameraAnimation.play();
        } else {
          t.cameraAnimation.pause();
        }
      }
    }
  }

  private seekTo(target: number) {
    // setting time across an unopened gate parks at the gate (§4.6)
    const gate = this.gates.find(
      (g) => !g.opened && g.at >= this.master && g.at <= target,
    );
    const clamped = Math.max(0, Math.min(gate ? gate.at : target, this.total));
    this.master = clamped;
    // a finished run seeked back inside itself is a run again: an
    // attachment driven past its window and back must be playable, and
    // a retreat already un-ends for the same reason
    if (this.ended && clamped < this.total) {
      this.ended = false;
    }
    // seeking is a still: hold the transport
    const wasPlaying = this.playing;
    this.playing = false;
    this.setPaused(true);
    this.reconstructCameraAt(gate ? gate.at : Infinity);
    this.evaluate(gate ? gate.at : Infinity);
    if (gate) {
      this.park(gate);
      return;
    }
    if (wasPlaying && !this.ended) {
      this.playing = true;
      this.setPaused(false);
      this.startTicking();
      return;
    }
    this.scheduleRestill();
  }

  /**
   * The one cost WAAPI acceleration charges a scrubbable run: a finished
   * accelerated animation commits its finals asynchronously, and that
   * commit can land AFTER a still's jump and overwrite it. So a still is
   * re-asserted on the two frames after it is entered — by then any
   * pending commit has landed, and the computed frame wins again.
   */
  private restillPending = 0;

  private scheduleRestill() {
    if (this.restillPending > 0) {
      return;
    }
    this.restillPending = 2;
    const pass = () => {
      if (this.playing || this.cancelled) {
        this.restillPending = 0;
        return;
      }
      this.restill();
      this.restillPending -= 1;
      if (this.restillPending > 0) {
        frame.postRender(pass);
      }
    };
    frame.postRender(pass);
  }

  private restill() {
    const now = this.master;
    const rewinds: Track[] = [];
    for (const t of this.tracks) {
      const { cue } = t;
      const ve = cue.sprite.node.visualElement;
      if (!ve || cue.camera || cue.tether) {
        continue;
      }
      if (!t.started && t.origin && now < t.start) {
        // scrubbed back before its start: stand the origin up again —
        // deferred and ordered with the others (see rewind())
        rewinds.push(t);
      } else if (
        t.started &&
        !t.controls &&
        !t.delivery &&
        !t.loopAnimation &&
        (cue.target || cue.flight) &&
        now >= t.start &&
        now < t.end
      ) {
        this.sampleStill(t, now);
      }
    }
    this.rewind(rewinds, now);
  }

  private evaluate(limit = Infinity) {
    const now = this.master;
    const rewinds: Track[] = [];
    /**
     * The shot is FOLDED, not remembered.
     *
     * Every other cue kind owns an element and can be started and rewound
     * in place. A camera3d cue owns one shared triple, and per-cue state
     * does not survive that: seeking back from cue two to inside cue one
     * runs cue one's lerp (correct) and then cue two's rewind (which
     * restores the pose cue two INHERITED — cue one's end), and the
     * second write wins because it comes later in the list. The shot
     * ended up at the boundary value for every seek backwards.
     *
     * So it is recomputed from the score on every evaluate: start at the
     * pose the run inherited, walk the cues in order, and let each one
     * pass through, lerp, or land. A relative cue resolves against
     * whatever the walk has accumulated by the time it is reached, which
     * is precisely "the pose in force at cue start" — and it means a
     * direct seek is identical to having played there, by construction
     * rather than by bookkeeping.
     */
    let shot: Camera3DState | null = null;
    // a camera flight the platform played has ended: the landing is written
    let landed3d = false;
    for (const t of this.tracks) {
      const { cue } = t;
      // a completed track scrubbed back into range plays again; its
      // animation was kept, so only the flag moves
      if (t.passed && now < t.end) {
        t.passed = false;
        if (now < t.start && t.origin) {
          // completed, and the jump cleared its start entirely: its
          // committed finals must not stand — restored with the others
          rewinds.push(t);
        }
      }
      const fill = cue.hold?.fill ?? false;
      const inside =
        now >= t.start && t.start < limit && (now < t.end || cue.loop || fill);
      if (cue.camera) {
        if (inside && !t.started) {
          t.started = true;
          t.cameraFrom = { ...this.camera };
          // Transform-origin is pinned at 0 0, so aiming at P is the
          // translate (1−z)·P and the frame's centre cancels out of the
          // model entirely. The aim point is frozen per cue and lerped
          // from the point in force — a re-aim is smooth by construction,
          // and z = 1 is the identity frame for any aim.
          //
          // A cue with NO origin of its own holds the aim in force rather
          // than recentring: zooming back out of a dive must back straight
          // out of the tile it dived on — an aim lerping toward the centre
          // mid-flight reads as sliding onto the NEIGHBOURING tile first.
          const aimTo = cue.camera.origin ??
            this.cameraAim ??
            cue.camera.centre ?? { x: 0, y: 0 };
          t.aimFrom = this.cameraAim ?? aimTo;
          t.aimTo = aimTo;
          this.cameraAim = aimTo;
          t.cameraTo = ChoreoRun.resolveCameraTo(cue.camera, t.cameraFrom!);
        } else if (!inside && t.started && now < t.start) {
          t.started = false;
          t.cameraTo = undefined;
          t.cameraAnimation?.cancel();
          t.cameraAnimation = undefined;
          if (t.cameraFrom) {
            this.camera = { ...t.cameraFrom };
            this.cameraAim = t.aimFrom ?? null;
            t.cameraP = 0;
            this.applyCamera(t);
          }
        }
        if (t.started && (now < t.end || !t.passed)) {
          // the SHADOW state: interpolated every evaluate regardless of who
          // draws, so interruption, onCamera and the next run always have a
          // current value to read without decomposing a matrix. Past the
          // end, progress is EXACTLY 1 — a spring sampled at its end time is
          // 0.99998 of the way there, and a camera that lands beside its
          // target instead of on it re-arms every subsequent pass: the
          // landing renders, the replay chases the miss, and the equality
          // guard downstream never sees the same state twice.
          const p = now >= t.end ? 1 : this.cameraProgress(t, now - t.start);
          const from = t.cameraFrom!;
          const to = t.cameraTo ?? ChoreoRun.resolveCameraTo(cue.camera, from);
          t.cameraP = p;
          this.camera = {
            x: from.x + (to.x - from.x) * p,
            y: from.y + (to.y - from.y) * p,
            zoom: from.zoom + (to.zoom - from.zoom) * p,
          };
          // the platform draws the frame while playing (§6.3 on WAAPI): the
          // whole scene composites off the main thread. Stills stay inline.
          if (this.playing && now < t.end) {
            if (!t.cameraAnimation) {
              this.startCameraAnimation(t, now);
            } else if (t.cameraAnimation.playState === 'paused') {
              t.cameraAnimation.play();
            }
          } else if (t.cameraAnimation) {
            if (now >= t.end) {
              // landing: the animation ends and the inline style takes over
              this.dropCameraAnimation(t);
            } else {
              t.cameraAnimation.pause();
              t.cameraAnimation.currentTime = Math.max(0, now - t.start);
            }
          }
          this.applyCamera(t);
          if (now >= t.end && this.playing && !t.passed) {
            t.passed = true;
            this.options.onCamera?.({ ...this.camera });
          }
        }
        continue;
      }
      if (cue.camera3d) {
        const from: Camera3DState = shot ?? { ...this.initial3d };
        shot = this.shot3dAt(t, from, now);
        // the platform draws the flight while playing (ADR 007 §1.4): the
        // whole curve, sampled from the same function, is handed to the
        // host once as a flight it plays as platform animations; the shot
        // reported each frame is the host's bookkeeping, not its writes.
        // A scrub, a landing or a replacement cancels the flight, and the
        // host's next write is inline
        const span = t.end - t.start;
        if (
          this.playing &&
          now >= t.start &&
          now < t.end &&
          !t.platform &&
          !t.still &&
          span > 0 &&
          this.options.onCamera3DFlight
        ) {
          const count = 48;
          const samples = Array.from({ length: count + 1 }, (_, i) =>
            this.shot3dAt(t, from, t.start + (span * i) / count),
          );
          // a shot that holds still (the score replayed with the pose it
          // stands at) flies nothing: a flight puts the host's planes in
          // motion for its span, and leaving rest and coming back to it
          // lays the whole page out, twice, for a camera that never moved
          if (samples.every((s) => sameShot(s, samples[0]!))) {
            t.still = true;
            continue;
          }
          const flight = this.options.onCamera3DFlight({
            at: now - t.start,
            ms: span,
            samples,
          });
          if (flight?.length) {
            t.platform = flight;
          }
        } else if (t.platform && (!this.playing || now >= t.end)) {
          t.platform.forEach((a) => a.cancel());
          t.platform = undefined;
          landed3d = true;
        }
        continue;
      }
      if (cue.tether) {
        if (inside && !t.started) {
          t.started = true;
          const layer = this.options.tetherLayer;
          if (layer) {
            t.wire = document.createElementNS(
              'http://www.w3.org/2000/svg',
              'path',
            );
            t.wire.setAttribute('data-choreo-tether', '');
            if (t.cue.tether?.name) {
              t.wire.setAttribute('data-thread', t.cue.tether.name);
            }
            layer.appendChild(t.wire);
          }
        } else if (!inside && t.started) {
          t.started = false;
          t.wire?.remove();
          t.wire = undefined;
        }
        if (t.started && t.wire) {
          // after the engine's own render this frame, so the wire sits
          // inside the boxes as they are painted, not as they were
          this.scheduleTetherDraw();
        }
        continue;
      }
      if (cue.derive) {
        if (inside && !t.started) {
          t.started = true;
          // the keys this cue drives are registered as MOVED, with the
          // rest the author declared: releaseForMeasure then jumps them
          // back before a measurement, the same contract every flight
          // already lives under
          const ve = cue.sprite.node.visualElement;
          if (ve) {
            for (const [key, rest] of Object.entries(cue.derive.rest)) {
              this.movedValues.push({ key, rest, ve });
            }
          }
        } else if (!inside && t.started) {
          t.started = false;
          this.restDerived(t);
        }
        if (t.started) {
          this.drive(t, now);
        }
        continue;
      }
      if (cue.raise) {
        if (inside && !t.started) {
          t.started = true;
          this.promote(t);
        } else if (!inside && t.started) {
          t.started = false;
          this.restore(t);
        }
        continue;
      }
      if (cue.scroll) {
        if (inside && !t.started) {
          t.started = true;
          this.startScroll(t);
        } else if (!inside && t.started && now < t.start) {
          t.started = false;
          this.stopScroll(t, true);
        }
        if (t.started && t.scrolling) {
          // clock-driven in every mode: a scroll has no engine animation
          const p = this.flightlessProgress(t, now - t.start);
          const { container, from, to } = t.scrolling;
          container.scrollTop = from.top + (to.top - from.top) * p;
          container.scrollLeft = from.left + (to.left - from.left) * p;
          if (p >= 1 && this.playing) {
            this.stopScroll(t, false);
          }
        }
        continue;
      }
      if (cue.hold) {
        if (inside && !t.started) {
          t.started = true;
          const ve = cue.sprite.node.visualElement;
          if (ve) {
            t.held = applyHold(ve, cue.sprite.element, cue.hold.values);
          }
        } else if (!inside && t.started) {
          t.started = false;
          const ve = cue.sprite.node.visualElement;
          if (ve && t.held) {
            releaseHold(ve, cue.sprite.element, t.held);
            t.held = undefined;
          }
        }
        continue;
      }
      if (cue.kind === 'wait') {
        continue;
      }
      if (inside && !t.started) {
        this.startTrack(t);
      } else if (
        inside &&
        t.started &&
        this.playing &&
        !t.controls &&
        !t.delivery &&
        !t.loopAnimation &&
        (cue.target || cue.flight)
      ) {
        // a scrub retired the animation; play re-enters the window, so a
        // fresh one carries on from wherever the scrub left the values
        this.startTrack(t);
      } else if (!inside && t.started && now < t.start) {
        // scrubbed back before its start: retire the animation; the
        // origin is restored with the other rewinds AFTER the sweep, in
        // an order that leaves the right one standing (see rewind())
        t.passed = false;
        t.started = false;
        flushKeyframeResolvers();
        this.stopTrack(t);
        t.delivery?.cancel();
        t.delivery = undefined;
        t.loopAnimation?.cancel();
        t.loopAnimation = undefined;
        if (t.origin) {
          rewinds.push(t);
        }
      } else if (
        t.started &&
        now >= t.end &&
        (cue.crop || t.baked) &&
        !t.passed &&
        (!this.playing || platformDone(t))
      ) {
        // a crop flight lands: its platform animations end, the landing is
        // written inline, and a window back to the whole box stands down,
        // so the crop clips nothing at rest. A baked target lands the same
        // way: its finals go onto the motion values in the task that
        // cancels its animations, so a release after its window (a keep's
        // measurement) finds the values where the platform left the picture
        this.completeTrack(t);
      } else if (t.started && now >= t.end && !cue.loop && !this.playing) {
        // scrubbed (or parked) past its end: hold the finals
        this.completeTrack(t);
      } else if (!t.started && !t.passed && now >= t.end && !cue.loop) {
        // Never played and the clock is past it: land finals directly.
        // NOT gated on a paused clock — while playing, a coarse tick (a
        // throttled tab, a long main-thread stall) can jump clean over a
        // track's whole window, and a track that never starts never lands:
        // its seeded first keyframe (an arrival's opacity 0) would stand
        // forever.
        this.jumpFinals(t);
      }
      if (t.started && !this.playing && now >= t.start) {
        if (t.delivery) {
          t.delivery.pause();
          t.delivery.seek(now - t.start);
        } else if (t.loopAnimation) {
          t.loopAnimation.pause();
          const cycle = t.end - t.start;
          t.loopAnimation.currentTime = cycle
            ? (now - t.start + (t.loopOffset ?? 0)) % cycle
            : 0;
        } else if (cue.target || cue.flight) {
          // a still frame is COMPUTED, not driven: the live animation (if
          // any) is retired and every value jumped to its sampled position —
          // deterministic, and immune to animation-lifecycle races
          if (t.controls) {
            flushKeyframeResolvers();
            this.stopTrack(t);
          }
          this.sampleStill(t, now);
        }
      }
    }
    // the folded shot, published once the whole score has been walked and
    // only when it actually moved — a host that redraws on every call
    // would redraw on every evaluate, playing or not
    if (shot) {
      const was = this.camera3d;
      if (
        landed3d ||
        was.yaw !== shot.yaw ||
        was.pitch !== shot.pitch ||
        was.dolly !== shot.dolly ||
        was.x !== shot.x ||
        was.y !== shot.y ||
        was.look?.x !== shot.look?.x ||
        was.look?.y !== shot.look?.y ||
        was.look?.z !== shot.look?.z
      ) {
        this.camera3d = shot;
        this.options.onCamera3D?.({ ...shot });
      }
    }
    this.rewind(rewinds, now);
    this.driveAttachments(now);
    this.foldPerforms(limit);
  }

  /** perform tracks whose commands the host currently holds (see foldPerforms) */
  private performed = new Set<Track>();
  /** dispatches queued for after the render pass, in fold order */
  private pendingPerforms: (PerformCommand | 'reset')[] = [];
  private performFlushBooked = false;

  /**
   * The command fold (§C4): the set of Perform cues at or before the
   * clock IS the commanded state. Every evaluate — a play tick and a seek
   * alike — re-derives the eligible set; growth dispatches the new
   * commands in time order, and any shrink (a backward seek) resets the
   * host first and replays the whole remaining prefix. Commands are
   * idempotent statements of state by contract (`lamp.on`, never a
   * toggle), which is exactly what makes the replay a re-derivation.
   *
   * Dispatches are DEFERRED past the render pass: the constructor's first
   * evaluate runs while Glimmer may still be rendering, and a command
   * exists to mutate application state. A reset collapses the queue — the
   * dropped dispatches were never seen, and the replay that follows
   * restates everything still standing.
   */
  private foldPerforms(limit: number) {
    if (!this.options.onPerform && !this.options.onPerformReset) {
      return;
    }
    const now = this.master;
    const eligible = this.tracks
      .filter((t) => t.cue.perform && now >= t.start && t.start < limit)
      .sort((a, b) => a.start - b.start);
    const held = new Set(eligible);
    if ([...this.performed].some((t) => !held.has(t))) {
      this.performed.clear();
      this.pendingPerforms.length = 0;
      this.pendingPerforms.push('reset');
    }
    for (const t of eligible) {
      if (this.performed.has(t)) {
        continue;
      }
      this.performed.add(t);
      const p = t.cue.perform!;
      this.pendingPerforms.push({
        action: p.action,
        payload: p.payload,
        target: p.target,
        time: t.start / this.scale / 1000,
      });
    }
    if (this.pendingPerforms.length && !this.performFlushBooked) {
      this.performFlushBooked = true;
      frame.postRender(() => {
        this.performFlushBooked = false;
        const queue = this.pendingPerforms;
        this.pendingPerforms = [];
        for (const item of queue) {
          if (item === 'reset') {
            this.options.onPerformReset?.();
          } else {
            this.options.onPerform?.(item);
          }
        }
      });
    }
  }

  /**
   * Stand rewound tracks back on their origins — the part of a backward
   * seek that must be ORDERED. A sprite with sequential cues has one
   * origin per cue, each equal to the previous cue's landing; restored
   * in track order they clobber forward and the sprite ends up standing
   * on its LAST future cue's origin (the Playhead demo's hand parked on
   * 'place' after a scrub to zero; its receipt refusing to dismiss). So:
   * latest-first, which leaves the EARLIEST future cue's origin — the
   * value the timeline actually holds at `now` — standing; and a key
   * that any track AT or BEFORE `now` writes is not touched at all,
   * because that track's own sample or landing is the answer.
   */
  private rewind(rewinds: Track[], now: number) {
    rewinds.sort((a, b) => b.start - a.start);
    for (const t of rewinds) {
      const ve = t.cue.sprite.node.visualElement;
      if (!ve || !t.origin) {
        continue;
      }
      let wrote = false;
      for (const key in t.origin) {
        const owned = this.tracks.some(
          (s) =>
            s !== t &&
            s.start <= now &&
            s.cue.target !== undefined &&
            key in s.cue.target &&
            s.cue.sprite.node.visualElement === ve,
        );
        if (!owned) {
          ve.getValue(key, t.origin[key]!)!.jump(t.origin[key]!);
          wrote = true;
        }
      }
      if (wrote) {
        ve.render();
      }
    }
  }

  /** the eased progress of a plain clock-driven track */
  private flightlessProgress(t: Track, ms: number): number {
    if (this.reduced) {
      // the track lands at its end as its window opens
      return ms > 0 ? 1 : 0;
    }
    const span = t.end - t.start;
    const raw = span > 0 ? Math.min(1, Math.max(0, ms / span)) : 1;
    return easingDefinitionToFunction('easeInOut')(raw);
  }

  /* ---- c.Camera3D: the shot, for a scene Choreo does not draw ---- */

  /**
   * The orbit pose in force. Public for the same reason `camera` is: it is
   * hand-off state, and a replacement run must continue from where this
   * one left the shot rather than snapping back to the framing.
   */
  camera3d: Camera3DState;
  private readonly initial3d: Camera3DState;

  /* ---- c.Camera: the region's frame (§6.3) ---- */

  camera: CameraState;
  /**
   * The aim point P in force, local px. With transform-origin pinned at
   * 0 0, the applied transform is translate(x + (1−z)·P) scale(z) — the
   * frame's centre cancels out of the algebra entirely, so neither a
   * board that reflows mid-cue nor a stage that changes height between
   * cues can move the picture: the formula reads no live DOM at all.
   * z = 1 is the identity for any P. Public because it is hand-off state:
   * the next run lerps from the point THIS run left aimed, exactly as it
   * inherits the camera.
   */
  cameraAim: { x: number; y: number } | null = null;

  /**
   * The absolute pose a camera cue lands on, resolved against the pose it
   * starts from. Absolute fields pass through; missing fields hold; a
   * relative cue (Pan / SlowZoom) offsets and multiplies the pose in
   * force — which is why resolution happens AT START (live) or during the
   * prefix fold (reconstruction), never at compile.
   */
  private static resolveCameraTo(
    cue: NonNullable<Cue['camera']>,
    from: CameraState,
  ): CameraState {
    const { by, to } = cue;
    return {
      x: by?.x !== undefined ? from.x + by.x : (to.x ?? from.x),
      y: by?.y !== undefined ? from.y + by.y : (to.y ?? from.y),
      zoom:
        by?.zoom !== undefined ? from.zoom * by.zoom : (to.zoom ?? from.zoom),
    };
  }

  /**
   * A camera3d cue's shot at `now`: a pure function of the clock, from
   * the pose in force as the cue began (`from`), so it is sampled the
   * same way for a frame, a seek, and the flight the platform plays
   */
  private shot3dAt(t: Track, from: Camera3DState, now: number): Camera3DState {
    const { cue } = t;
    const camera3d = cue.camera3d!;
    const through = camera3d.through;
    if (through?.length) {
      /**
       * A PATH: the pose in force and the waypoints are the control
       * points of a Catmull-Rom spline, sampled at the cue's eased
       * progress. One clock over the whole chain, so the camera
       * CROSSES each waypoint with continuous velocity instead of
       * parking at it — and it stays a pure function of the clock,
       * which no per-frame integrator can claim.
       */
      if (now <= t.start) {
        return from;
      } else {
        const p = now >= t.end ? 1 : this.cameraProgress(t, now - t.start);
        const settle = camera3d.settle;
        const span = t.end - t.start;
        return settle && span > 0
          ? settleThrough(
              from,
              through,
              p,
              camera3d.tension,
              (settle * 1000) / span,
            )
          : sampleThrough(from, through, p, camera3d.tension);
      }
    }
    const want = camera3d.to;
    const fromLook = from.look;
    const to = camera3d.by
      ? {
          dolly: from.dolly * (want.dolly ?? 1),
          look: want.look
            ? {
                x: (fromLook?.x ?? 0) + want.look.x,
                y: (fromLook?.y ?? 0) + want.look.y,
                z: (fromLook?.z ?? 0) + want.look.z,
              }
            : fromLook,
          pitch: from.pitch + (want.pitch ?? 0),
          x: from.x + (want.x ?? 0),
          y: from.y + (want.y ?? 0),
          yaw: from.yaw + (want.yaw ?? 0),
        }
      : {
          dolly: want.dolly ?? from.dolly,
          look: want.look ?? fromLook,
          pitch: want.pitch ?? from.pitch,
          x: want.x ?? from.x,
          y: want.y ?? from.y,
          yaw: want.yaw ?? from.yaw,
        };
    if (now <= t.start) {
      return from; // not yet: the walk passes straight through
    }
    const p = now >= t.end ? 1 : this.cameraProgress(t, now - t.start);
    const result: Camera3DState = {
      dolly: from.dolly + (to.dolly - from.dolly) * p,
      pitch: from.pitch + (to.pitch - from.pitch) * p,
      x: from.x + (to.x - from.x) * p,
      y: from.y + (to.y - from.y) * p,
      yaw: from.yaw + (to.yaw - from.yaw) * p,
    };
    // the aim tweens with the pose: one clock, no side-channel
    if (to.look || fromLook) {
      const a = fromLook ?? { x: 0, y: 0, z: 0 };
      const b = to.look ?? a;
      result.look = {
        x: a.x + (b.x - a.x) * p,
        y: a.y + (b.y - a.y) * p,
        z: a.z + (b.z - a.z) * p,
      };
    }
    return result;
  }

  private cameraProgress(t: Track, ms: number): number {
    if (this.reduced) {
      // the shot cuts at the step's start rather than travelling
      return ms > 0 ? 1 : 0;
    }
    const span = t.end - t.start;
    const raw = span > 0 ? Math.min(1, Math.max(0, ms / span)) : 1;
    const transition = t.cue.transition as
      | (Record<string, unknown> & { ease?: unknown })
      | undefined;
    if (isSpring(transition)) {
      const generator = springGenerator({
        keyframes: [0, 100],
        ...(transition ?? {}),
      } as never);
      return generator.next(ms / this.scale).value / 100;
    }
    return easingDefinitionToFunction(
      (transition?.ease as never) ?? 'easeInOut',
    )(raw);
  }

  /**
   * The camera and aim this run inherited, frozen at construction — the
   * fold origin every reconstruction starts from. Public because a
   * replacement run that re-executes the SAME score must inherit this
   * origin, not the pose in force: the pose in force is what the score's
   * prefix already produced, and folding the prefix from it applies every
   * relative cue twice (the world-dock law).
   */
  readonly initialCamera: CameraState;
  readonly initialAim: { x: number; y: number } | null;

  /**
   * Rebuild the camera fold from the score prefix before a seek's still
   * (packages/choreo-gallery/realm/design/external-clock-camera-seek-handoff.md). Forward playback folds
   * each camera cue's landing into the run's cumulative camera as the
   * clock crosses it — but a random-access seek can jump clean over a
   * window, and a cue that never starts never folds: the clock reads `t`
   * while the picture holds an earlier shot. So every camera track's
   * bookkeeping (started, cameraFrom, aimFrom/aimTo, cameraP) is
   * re-derived here in timeline order from the run's initial camera;
   * evaluate() then recomputes exactly the numbers forward playback would
   * have produced, and play-after-scrub resumes from them. Pure
   * arithmetic over frozen numbers, like the rest of the camera: no DOM
   * is read, so backward and repeated seeks agree to the pixel.
   */
  private reconstructCameraAt(limit: number) {
    const cams = this.tracks.filter((t) => t.cue.camera);
    if (!cams.length) {
      return;
    }
    const now = this.master;
    cams.sort((a, b) => a.start - b.start);
    const state = { ...this.initialCamera };
    let aim = this.initialAim ? { ...this.initialAim } : null;
    for (const t of cams) {
      if (!(now >= t.start && t.start < limit)) {
        // ahead of the playhead (or behind an unopened gate): this shot
        // contributes nothing, and whatever it acquired on an earlier
        // pass is stale — including a platform animation mid-flight
        t.started = false;
        t.passed = false;
        t.cameraP = 0;
        t.cameraTo = undefined;
        t.aimFrom = aim ?? undefined;
        t.aimTo = aim ?? undefined;
        t.cameraAnimation?.cancel();
        t.cameraAnimation = undefined;
        continue;
      }
      const cue = t.cue.camera!;
      // the same aim algebra evaluate() uses at a live start: a cue with
      // no origin of its own holds the point in force
      const aimTo = cue.origin ?? aim ?? cue.centre ?? { x: 0, y: 0 };
      t.started = true;
      // passed is cleared so evaluate() re-applies this shot's still —
      // a track that had already passed under live play paints nothing
      t.passed = false;
      t.cameraFrom = { ...state };
      t.cameraTo = ChoreoRun.resolveCameraTo(cue, t.cameraFrom);
      t.aimFrom = aim ?? aimTo;
      t.aimTo = aimTo;
      aim = aimTo;
      if (now >= t.end) {
        state.x = t.cameraTo.x;
        state.y = t.cameraTo.y;
        state.zoom = t.cameraTo.zoom;
        t.cameraP = 1;
        // its flight is over: the inline still owns the frame again
        t.cameraAnimation?.cancel();
        t.cameraAnimation = undefined;
      }
    }
    this.camera = state;
    this.cameraAim = aim;
    // evaluate() repaints through every started track; only a seek that
    // leaves NO shot behind the playhead must put the frame back itself,
    // or the last-painted transform would stand at a time before any cue
    if (!cams.some((t) => t.started)) {
      this.applyCamera(cams[0]!);
    }
  }

  /**
   * The damped counter-scale (§6.4): steady sprites scale with the host but
   * not 1:1 — pow(z, .30) zoomed out so they stay readable, pow(z, .70)
   * zoomed in so they don't feel stuck, clamped to what the eye tolerates.
   */
  private static damped(zoom: number): number {
    const target = Math.min(
      1.8,
      Math.max(0.85, Math.pow(zoom, zoom < 1 ? 0.3 : 0.7)),
    );
    return target / zoom;
  }

  /**
   * The frame's APPLIED transform for a camera state at aim progress `p`.
   *
   * Transform-origin is pinned at 0 0, so the applied transform is
   * translate(x + (1−z)·P) scale(z) with P the lerped aim point — pure
   * arithmetic over frozen numbers. Nothing here reads the DOM, so a board
   * that reflows mid-cue cannot move the camera, and every boundary
   * (landing, re-aim, next run) agrees to the pixel. At z = 1 the aim term
   * vanishes: an unpanned camera is EXACTLY the identity.
   */
  private appliedCamera(
    t: Track,
    state: CameraState,
    p: number,
  ): { x: number; y: number; zoom: number } {
    const from = t.aimFrom ?? t.aimTo ?? { x: 0, y: 0 };
    const to = t.aimTo ?? from;
    const aim = {
      x: from.x + (to.x - from.x) * p,
      y: from.y + (to.y - from.y) * p,
    };
    return {
      x: state.x + (1 - state.zoom) * aim.x,
      y: state.y + (1 - state.zoom) * aim.y,
      zoom: state.zoom,
    };
  }

  private static cameraCss(a: { x: number; y: number; zoom: number }): string {
    return a.zoom === 1 && a.x === 0 && a.y === 0
      ? ''
      : `translate(${a.x}px, ${a.y}px) scale(${a.zoom})`;
  }

  /**
   * Fly the region's frame on the platform: two transform keyframes and the
   * eased clock pre-sampled into a linear() easing. The biggest layer in the
   * region composites off the main thread for the whole move.
   */
  private startCameraAnimation(t: Track, now: number) {
    const host = this.options.cameraFrame;
    const from = t.cameraFrom;
    const cue = t.cue.camera;
    if (!host || !from || !cue) {
      return;
    }
    const final: CameraState =
      t.cameraTo ?? ChoreoRun.resolveCameraTo(cue, from);
    const span = Math.max(1, t.end - t.start);
    const anim = host.animate(
      [
        {
          transform:
            ChoreoRun.cameraCss(this.appliedCamera(t, from, 0)) || 'none',
        },
        {
          transform:
            ChoreoRun.cameraCss(this.appliedCamera(t, final, 1)) || 'none',
        },
      ],
      {
        duration: span,
        easing: generateLinearEasing(
          (p: number) => this.cameraProgress(t, p * span),
          span,
        ),
        fill: 'both',
      },
    );
    startOn(anim, Math.max(0, now - t.start), this.rate);
    t.cameraAnimation = anim;
  }

  /**
   * Retire the frame's platform animation and hand the picture back to
   * inline style, written from the shadow state — so a cancel mid-zoom
   * freezes exactly where the eye was, and a landing holds its final.
   */
  private dropCameraAnimation(t: Track) {
    if (!t.cameraAnimation) {
      return;
    }
    t.cameraAnimation.cancel();
    t.cameraAnimation = undefined;
    this.applyCamera(t);
  }

  private applyCamera(t: Track) {
    const frame = this.options.cameraFrame;
    if (!frame) {
      return;
    }
    const { zoom } = this.camera;
    // the origin is PINNED at 0 0 — a percentage origin is a live DOM
    // quantity, and a stage that changes height would move the picture
    frame.style.transformOrigin = '0px 0px';
    // the frame is the author's own region element: at identity, leave no
    // trace — a resting transform would quietly become a containing block.
    // While a platform animation owns the frame, the inline write is
    // skipped: the animation overrides it anyway, and the stale value would
    // flash when the animation is cancelled.
    if (!t.cameraAnimation) {
      frame.style.transform = ChoreoRun.cameraCss(
        this.appliedCamera(t, this.camera, t.cameraP ?? 1),
      );
    }
    for (const sprite of t.cue.camera?.steady ?? []) {
      const ve = sprite.node.visualElement;
      if (ve) {
        const counter = ChoreoRun.damped(zoom);
        ve.getValue('scale', counter)!.set(counter);
      }
    }
  }

  /* ---- c.Tether: the wire that follows (§6.1) ---- */

  private tetherDrawScheduled = false;

  private scheduleTetherDraw() {
    if (this.tetherDrawScheduled) {
      return;
    }
    this.tetherDrawScheduled = true;
    frame.postRender(() => {
      this.tetherDrawScheduled = false;
      for (const t of this.tracks) {
        if (t.started && t.wire) {
          this.drawTether(t);
        }
      }
    });
  }

  /**
   * One frame of a derived value (§4.10): compose the context from the
   * pass's measurements, hand it to the author's function, write what
   * comes back.
   *
   * Nothing here touches the DOM — that is the design, not an
   * optimisation (packages/choreo-gallery/realm/docs/postmortem-follow.md). The resting boxes were
   * measured by the pass with every moved value released, and a source's
   * `now` is its resting box composed with the motion values driving it
   * this frame: JS-side numbers, not a measurement. So a follower is pure
   * BY CONSTRUCTION — there is no live box in reach, it cannot read back
   * its own output, and it cannot force a style recalculation in the
   * middle of a move. It is also correct under INTERRUPTION for free: a
   * replacement run's pass re-measures, so a run born mid-flight computes
   * from rests that are right immediately, with no "last frame" to
   * disagree with.
   *
   * `set`, not an animation: a derived value IS the frame, so there is
   * nothing to interpolate toward and nothing the compositor could be
   * given — this is the main-thread cost the step charges, and the reason
   * it is the same cost `c.Tether` already pays.
   */
  private drive(t: Track, now: number) {
    const derive = t.cue.derive;
    const ve = t.cue.sprite.node.visualElement;
    if (!derive || !ve) {
      return;
    }
    const sources: FollowSource[] = derive.sources.map(
      ({ from, sprite, to }) => {
        const sv = sprite.node.visualElement;
        const num = (key: string): number | undefined =>
          sv ? this.driving(sv, key) : undefined;
        // composed about the centre (motion's default origin): a scaling
        // source reports the box it paints, not the box it laid out
        const sx = num('scaleX') ?? num('scale') ?? 1;
        const sy = num('scaleY') ?? num('scale') ?? 1;
        const width = to.width * sx;
        const height = to.height * sy;
        return {
          from,
          now: {
            height,
            width,
            x: to.x + (num('x') ?? 0) + (to.width - width) / 2,
            y: to.y + (num('y') ?? 0) + (to.height - height) / 2,
          },
          to,
        };
      },
    );
    const span = t.end - t.start;
    const values = derive.read({
      camera: { ...this.camera },
      p: span > 0 ? Math.max(0, Math.min(1, (now - t.start) / span)) : 1,
      rest: { ...derive.restBox },
      sources,
      t: now / 1000,
    });
    for (const [key, value] of Object.entries(values)) {
      ve.getValue(key, value)!.set(value);
    }
    // rendered NOW, not scheduled: a scheduled render lands in motion's
    // own render step, a hop later than the synchronous pin the move it
    // follows just did, and that hop is a visible one-frame flash.
    ve.render();
  }

  /**
   * What `key` on `ve` is this frame: the value the platform is drawing,
   * when a baked target is driving it (the motion value stands at the
   * start until the track completes), else the motion value's own
   */
  private driving(ve: VisualElement, key: string): number | undefined {
    for (const t of this.tracks) {
      const b = t.baked?.get(key);
      if (
        !b ||
        !t.started ||
        t.passed ||
        t.cue.sprite.node.visualElement !== ve
      ) {
        continue;
      }
      const at = (b.animation?.currentTime as number | null) ?? 0;
      return b.at(at - b.delay);
    }
    const value = ve.getValue(key)?.get();
    return typeof value === 'number' ? value : undefined;
  }

  /** the window closed (or was scrubbed out of): put the declared rest back */
  private restDerived(t: Track) {
    const rest = t.cue.derive?.rest;
    const ve = t.cue.sprite.node.visualElement;
    if (!rest || !ve) {
      return;
    }
    for (const [key, value] of Object.entries(rest)) {
      ve.getValue(key, value)!.jump(value);
    }
    ve.render();
  }

  private drawTether(t: Track) {
    const layer = this.options.tetherLayer;
    const tether = t.cue.tether;
    if (!layer || !tether || !t.wire) {
      return;
    }
    // the svg rides the camera with the scene, so client coordinates are
    // mapped through its screen CTM — a wire drawn in user units lands on
    // its sprites at any zoom, not only at identity
    const wire = t.wire;
    within(this.options.space, () =>
      this.drawTetherInSpace(layer, tether, wire),
    );
  }

  private drawTetherInSpace(
    layer: SVGSVGElement,
    tether: NonNullable<Track['cue']['tether']>,
    wire: SVGPathElement,
  ) {
    const inverse = layer.getScreenCTM()?.inverse();
    const box = layer.getBoundingClientRect();
    const toLocal = (clientX: number, clientY: number) => {
      if (!inverse) {
        return { x: clientX - box.left, y: clientY - box.top };
      }
      const p = new DOMPoint(clientX, clientY).matrixTransform(inverse);
      return { x: p.x, y: p.y };
    };
    const rectOf = (sprite: Sprite | null): Rect | null => {
      const el = sprite?.element;
      if (!el?.isConnected) {
        return null;
      }
      const r = el.getBoundingClientRect();
      const tl = toLocal(r.left, r.top);
      const br = toLocal(r.right, r.bottom);
      return {
        height: br.y - tl.y,
        width: br.x - tl.x,
        x: tl.x,
        y: tl.y,
      };
    };
    const a = rectOf(tether.from);
    const b = rectOf(tether.to);
    if (a && b) {
      wire.setAttribute('d', tether.path(a, b));
    }
  }

  /* ---- c.Raise: the elevated layer (§6.3) ---- */

  /**
   * The scale between the layer's own pixels and the screen's, per axis.
   *
   * A promotion reads client rects and writes LOCAL pixels, and every
   * transform above the region — a camera zoom, a page crossing carrying the
   * whole scene, any ancestor with a scale on it — sits between the two. Read
   * off the layer itself: its rect is what the screen shows, its offset size
   * is what its own coordinate system calls that. Dividing by the camera zoom
   * alone would catch the region's own transform and miss everything outside
   * it, which is the double-scale the tether draw already dodges by mapping
   * through the screen CTM.
   */
  private static layerScale(el: HTMLElement, box: DOMRect) {
    return {
      x: el.offsetWidth ? box.width / el.offsetWidth : 1,
      y: el.offsetHeight ? box.height / el.offsetHeight : 1,
    };
  }

  private promote(t: Track) {
    const layer = this.options.raisedLayer;
    const el = t.cue.sprite.element;
    if (!layer || !el.isConnected || t.perch) {
      return;
    }
    const [box, layerBox] = within(this.options.space, () => [
      el.getBoundingClientRect(),
      layer.getBoundingClientRect(),
    ]);
    const s = ChoreoRun.layerScale(layer, layerBox);
    const width = box.width / s.x;
    const height = box.height / s.y;
    // the slot holds: siblings must not reflow under a lifted sprite
    const placeholder = document.createElement(el.tagName);
    placeholder.setAttribute('aria-hidden', 'true');
    placeholder.style.cssText = `visibility:hidden;width:${width}px;height:${height}px;margin:0;flex:none`;
    const prior = el.style.cssText;
    // lifted, it keeps what its place gave it; put back, its style is
    // restored (ADR 007 §1.7)
    carryContext(el, { deep: false });
    el.parentNode?.insertBefore(placeholder, el);
    layer.appendChild(el);
    el.style.position = 'absolute';
    el.style.left = `${(box.left - layerBox.left) / s.x}px`;
    el.style.top = `${(box.top - layerBox.top) / s.y}px`;
    el.style.width = `${width}px`;
    el.style.height = `${height}px`;
    el.style.margin = '0';
    if (t.cue.raise?.shadow) {
      el.style.filter = 'drop-shadow(0 18px 24px rgba(0,0,0,0.35))';
    }
    t.perch = { placeholder, prior };
  }

  private restore(t: Track) {
    const el = t.cue.sprite.element;
    const perch = t.perch;
    if (!perch) {
      return;
    }
    t.perch = undefined;
    perch.placeholder.parentNode?.replaceChild(el, perch.placeholder);
    el.style.cssText = perch.prior;
    t.cue.sprite.node.visualElement?.scheduleRender();
  }

  /* ---- c.Scroll: the container as a step (§6.1) ---- */

  private startScroll(t: Track) {
    const el = t.cue.sprite.element;
    let container: HTMLElement | null = el.parentElement;
    while (container) {
      const cs = getComputedStyle(container);
      if (/(auto|scroll)/.test(cs.overflowY + cs.overflowX)) {
        break;
      }
      container = container.parentElement;
    }
    if (!container) {
      return;
    }
    const [box, cBox] = within(this.options.space, () => [
      el.getBoundingClientRect(),
      container.getBoundingClientRect(),
    ]);
    // scrollTop/scrollLeft are LAYOUT pixels; the rect deltas carry every
    // transform above the container (the region's camera, a crossing
    // scaling the whole stage) and must have it divided back out — the
    // raise and the orphan lock live by the same rule
    const s = ChoreoRun.layerScale(container, cBox);
    const align = t.cue.scroll!.align;
    const offsetY = (box.top - cBox.top) / s.y + container.scrollTop;
    const offsetX = (box.left - cBox.left) / s.x + container.scrollLeft;
    const factor = align === 'center' ? 0.5 : align === 'end' ? 1 : 0;
    const to = {
      left: Math.max(
        0,
        offsetX - (container.clientWidth - box.width / s.x) * factor,
      ),
      top: Math.max(
        0,
        offsetY - (container.clientHeight - box.height / s.y) * factor,
      ),
    };
    // the user's own wheel takes the container back: the step cancels, the
    // run survives (§8.2)
    const onWheel = () => this.stopScroll(t, false);
    container.addEventListener('wheel', onWheel, { passive: true });
    container.addEventListener('touchmove', onWheel, { passive: true });
    t.scrolling = {
      cancelListener: () => {
        container.removeEventListener('wheel', onWheel);
        container.removeEventListener('touchmove', onWheel);
      },
      container,
      from: { left: container.scrollLeft, top: container.scrollTop },
      to,
    };
  }

  private stopScroll(t: Track, rewind: boolean) {
    const s = t.scrolling;
    if (!s) {
      return;
    }
    t.scrolling = undefined;
    s.cancelListener();
    if (rewind) {
      s.container.scrollTop = s.from.top;
      s.container.scrollLeft = s.from.left;
    }
  }

  /** stop a track's animations at the value level — an async animation
   *  cancelled before it resolves stays 'idle' forever if only the controls
   *  are stopped, and its value then reads as animating for good */
  private stopTrack(t: Track) {
    t.controls?.forEach((c) => c.stop());
    t.controls = undefined;
    t.platform?.forEach((a) => a.cancel());
    t.platform = undefined;
    t.baked = undefined;
    if (t.cue.crop) {
      releaseCrop(t.cue.crop);
    }
    const ve = t.cue.sprite.node.visualElement;
    if (ve && t.cue.target) {
      for (const key in t.cue.target) {
        ve.getValue(key)?.stop();
      }
    }
  }

  /** land a cue's end values without ever having played it */
  private jumpFinals(t: Track) {
    const { cue } = t;
    const ve = cue.sprite.node.visualElement;
    if (!ve || (!cue.target && !cue.flight)) {
      return;
    }
    if (cue.flight) {
      // the platform owned the journey; the landing is written inline
      this.applyFlight(t, 1);
      ve.render();
      if (!cue.target) {
        t.passed = true;
        return;
      }
    }
    if (cue.crop) {
      this.applyCrop(t, cue.duration * this.scale);
    }
    if (!t.origin) {
      // capture where things stood first, so a scrub back can undo this
      const origin: Record<string, PropValue> = {};
      for (const key in cue.target) {
        const value = cue.target[key];
        if (Array.isArray(value)) {
          origin[key] = value[0] as PropValue;
        } else {
          const held = ve.getValue(key)?.get();
          origin[key] =
            held !== undefined
              ? (held as PropValue)
              : (t.computed?.[key] ?? computedValue(cue.sprite.element, key));
        }
      }
      t.origin = origin;
      t.computed = undefined;
    }
    t.passed = true;
    for (const key in cue.target) {
      const raw = cue.target[key];
      const end = Array.isArray(raw) ? raw[raw.length - 1] : raw;
      ve.getValue(key, end as PropValue)!.jump(end as PropValue);
    }
    ve.render();
  }

  private startTrack(t: Track) {
    const { cue } = t;
    const ve = cue.sprite.node.visualElement;
    if (!ve) {
      return;
    }
    t.started = true;
    t.passed = false;
    if (
      cue.flight ||
      (cue.target && Object.keys(cue.target).some((k) => TRANSFORMS.has(k)))
    ) {
      this.layer(cue.sprite.element);
    }
    if (cue.target && !t.origin) {
      const origin: Record<string, PropValue> = {};
      for (const key in cue.target) {
        const value = cue.target[key];
        if (Array.isArray(value)) {
          origin[key] = value[0] as PropValue;
        } else {
          const held = ve.getValue(key)?.get();
          const latest = (
            ve.latestValues as Record<string, PropValue | undefined>
          )[key];
          origin[key] =
            held !== undefined
              ? (held as PropValue)
              : latest !== undefined
                ? latest
                : (t.computed?.[key] ?? computedValue(cue.sprite.element, key));
        }
      }
      t.origin = origin;
      t.computed = undefined;
    }
    if (cue.delivery) {
      // The sprite has stood pinned at its FIRST keyframes since the run
      // began (pinStarts) so a build-in sits hidden until its window. From
      // here the split's slots carry those keyframes each in their own
      // window, and they are the sprite's children — so the container must
      // step aside to its END values now, or its pinned opacity would
      // multiply every slot to nothing. land() leaves it in the same place.
      for (const key in cue.target) {
        const raw = cue.target[key];
        if (Array.isArray(raw)) {
          const end = raw[raw.length - 1] as PropValue;
          ve.getValue(key, end)!.jump(end);
        }
      }
      ve.render();
      t.delivery = deliver(cue, this.scale, this.reduced);
      if (!this.playing) {
        t.delivery.pause();
      }
      return;
    }
    if (cue.loop) {
      // an ambient loop rides the platform: the engine's probes stay quiet,
      // and its phase is the run clock's remainder (§4.5), carried on from
      // where the prior run's same loop stood. Reduced, it keeps only what
      // does not travel — possibly nothing: an empty effect that still holds
      // the loop's place on the clock
      const target = this.reduced ? withoutMovement(cue.target) : cue.target;
      const el = cue.sprite.element;
      const cycle = t.end - t.start;
      const phase = this.options.loops?.get(cue.sprite.node)?.get(loopKey(cue));
      t.loopOffset = phase === undefined ? undefined : phase * cycle;
      const times = cue.transition?.times as number[] | undefined;
      const segmentEase = cssEasing(
        cue.transition?.ease as Easing | undefined,
        cycle,
      );
      t.loopAnimation = el.animate(
        keyframesOf(
          target ?? {},
          Object.keys(target ?? {}).length ? times : undefined,
          segmentEase,
        ),
        {
          duration: Math.max(1, cycle),
          easing: times ? 'linear' : segmentEase,
          iterations: Infinity,
        },
      );
      // where the run clock says the loop is, as a still seeks it: a loop
      // that starts a tick after its cue is already that far round
      t.loopAnimation.currentTime =
        (Math.max(0, this.master - t.start) + (t.loopOffset ?? 0)) %
        Math.max(1, cycle);
      t.loopAnimation.playbackRate = this.rate;
      if (!this.playing) {
        t.loopAnimation.pause();
      }
      return;
    }
    if (cue.flight) {
      this.startFlight(t);
      return;
    }
    if (cue.crop) {
      this.startCrop(t);
      return;
    }
    if (!cue.target) {
      return;
    }
    if (!this.playing) {
      // born inside a still: no animation at all — stop() before the async
      // keyframe resolution is dropped, and the resolver revives the
      // animation a frame later. A still is computed, never driven.
      this.sampleStill(t, this.master);
      return;
    }
    const transition = carryVelocity(
      scaleTransition(
        // the run's decision, not each node's: a node settles its own as it
        // mounts, and one mounted before the policy changed would otherwise
        // go on travelling, or go on jumping, against the rest of the run
        { ...cue.transition, reduceMotion: this.reduced } as never,
        this.scale,
      ) as Record<string, unknown>,
      cue,
      this.options.inherit,
    );
    // Playback rides the platform (ADR 007 §1.4): every pair the platform
    // can animate plays as a platform animation, baked from the cue's
    // spring or curve into one linear() easing and set to the run's clock,
    // like a flight's travel and a crop's window, so a blocked main thread
    // delays nothing the compositor owns (a card stepping forward under a
    // card closing, written per frame by the value engine, froze for the
    // length of every stall). What the platform cannot take is left to the
    // engine, which accelerates what it can of it. The cost is one race:
    // a finished accelerated animation commits its finals asynchronously,
    // which can land AFTER a scrub's jump and overwrite it. Stills pay for
    // the acceleration by re-asserting themselves on the frames after they
    // are entered (scheduleRestill).
    if (this.bakeTarget(t, transition)) {
      return;
    }
    const target: Record<string, unknown> = { ...cue.target };
    t.controls = animateTarget(ve, {
      ...target,
      transition,
    } as never);
    for (const c of t.controls) {
      c.speed = this.rate;
    }
  }

  /**
   * Play a cue's target as platform animations, when every pair of it can
   * be one: a transform part, an opacity, a clip path, a filter, a colour
   * or a size, from one value to another. The transform parts compose into
   * one `transform` animation in motion's own order, with every other part
   * the element holds carried along as a constant, so the platform's
   * transform is the one motion renders inline before and after it. Each
   * pair takes the cue's spring or curve, or its own (`transition[key]`),
   * as a linear() easing over its own window; a spring is sampled on the
   * pair's distance, so a carried velocity holds. The motion values stay
   * where the start pinned them until the track completes, which lands the
   * finals on them in the same task that cancels the animations.
   */
  private bakeTarget(
    t: Track,
    transition: Record<string, unknown> | undefined,
  ): boolean {
    const { cue } = t;
    const ve = cue.sprite.node.visualElement;
    const target = cue.target;
    if (
      !ve ||
      !target ||
      !transition ||
      // a capped clock is the engine's: the platform runs on real time
      this.options.maxFrameStep !== undefined ||
      transition['repeat'] !== undefined
    ) {
      return false;
    }
    const values = new Map<string, PropValue[]>();
    for (const key in target) {
      const raw = target[key];
      if (!PLATFORM_KEYS.has(key)) {
        return false;
      }
      let frames: PropValue[] = Array.isArray(raw)
        ? (raw as PropValue[])
        : [t.origin?.[key] as PropValue, raw as PropValue];
      if (frames.length < 2 || frames.some((f) => f === undefined)) {
        return false;
      }
      if (this.reduced && positionalKeys.has(key)) {
        // reduced motion: a value that moves a box lands as the window
        // opens, and holds there, on the platform like the fades beside it
        frames = [frames[frames.length - 1]!, frames[frames.length - 1]!];
      }
      values.set(key, frames);
    }
    if (!values.size) {
      return false;
    }
    const span = Math.max(1, t.end - t.start);
    const at = Math.max(0, this.master - t.start);
    const el = cue.sprite.element;
    const windows = new Map<
      string,
      BakedValue & { easings: string[]; offsets: number[] }
    >();
    for (const [key, frames] of values) {
      const own = transitionFor(transition, key);
      const delay = ((own['delay'] as number | undefined) ?? 0) * 1000;
      const ms = Math.max(
        1,
        own['duration'] !== undefined
          ? (own['duration'] as number) * 1000
          : span - delay,
      );
      const baked = bakeFrames(own, frames, ms);
      if (!baked) {
        return false;
      }
      windows.set(key, { delay, ms, ...baked });
    }
    const transforms = [...values.keys()].filter((k) => TRANSFORMS.has(k));
    // one animation composes every transform part, so they share one clock
    // and one set of keyframes. Parts on windows of their own (a spring is
    // baked on each part's distance, so x and y ease differently) are
    // sampled onto one: every part's own value at each shared keyframe,
    // linear between them, close enough together to read as the curve
    let shared:
      | (BakedValue & {
          easings: string[];
          offsets: number[];
          value: (key: string, i: number) => number | undefined;
        })
      | undefined;
    if (transforms.length > 1) {
      const first = windows.get(transforms[0]!)!;
      const apart = transforms.slice(1).some((key) => {
        const w = windows.get(key)!;
        return (
          w.delay !== first.delay ||
          w.ms !== first.ms ||
          w.offsets.join() !== first.offsets.join() ||
          w.easings.join() !== first.easings.join()
        );
      });
      if (apart) {
        if (transforms.some((key) => windows.get(key)!.at(0) === undefined)) {
          return false;
        }
        const parts = transforms.map((key) => windows.get(key)!);
        const start = Math.min(...parts.map((w) => w.delay));
        const end = Math.max(...parts.map((w) => w.delay + w.ms));
        const ms = Math.max(1, end - start);
        const count = Math.max(2, Math.min(120, Math.ceil(ms / 8)));
        const offsets = Array.from({ length: count + 1 }, (_, i) => i / count);
        shared = {
          at: () => undefined,
          delay: start,
          easings: ['linear'],
          ms,
          offsets,
          value: (key, i) => {
            const w = windows.get(key)!;
            return w.at(start + offsets[i]! * ms - w.delay);
          },
        };
      }
    }
    const play = (
      frames: Keyframe[],
      window: BakedValue & { easings: string[]; offsets: number[] },
    ): Animation => {
      const anim = el.animate(
        frames.map((frame, i) => ({
          ...frame,
          // the easing between each keyframe and the next, baked
          easing: window.easings[Math.min(i, window.easings.length - 1)],
          offset: window.offsets[i],
        })),
        { delay: window.delay, duration: window.ms, fill: 'both' },
      );
      startOn(anim, at, this.rate);
      (t.platform ??= []).push(anim);
      return anim;
    };
    const baked = new Map<string, BakedValue>();
    if (transforms.length) {
      const window = shared ?? windows.get(transforms[0]!)!;
      const latest = ve.latestValues as Record<string, unknown>;
      const compose = (i: number) =>
        TRANSFORM_ORDER.map((key) => {
          const frames = values.get(key);
          const value = !frames
            ? latest[key]
            : shared
              ? shared.value(key, i)
              : frames[Math.min(i, frames.length - 1)];
          return value === undefined ? '' : transformPart(key, value);
        })
          .filter(Boolean)
          .join(' ') || 'none';
      const animation = play(
        window.offsets.map((_, i) => ({ transform: compose(i) })),
        window,
      );
      for (const key of transforms) {
        baked.set(key, { ...windows.get(key)!, animation });
      }
    }
    for (const [key, frames] of values) {
      if (TRANSFORMS.has(key)) {
        continue;
      }
      const window = windows.get(key)!;
      // a keyframe names its property as the style object does
      // (`clipPath`): the dashed name is silently no property at all, and
      // the animation plays nothing (a card widening to its full width at
      // once, its window never opening)
      window.animation = play(
        frames.map((value) => ({ [key]: cssValue(key, value) })),
        window,
      );
      baked.set(key, window);
    }
    t.baked = baked;
    t.controls = (t.platform ?? []).map(platformControls);
    return true;
  }

  /**
   * A crop flight's eased progress, `ms` (run clock) into its window: the
   * spring or curve of the move, one value for everything in the flight
   */
  private cropProgress(t: Track, ms: number): number {
    if (this.reduced) {
      return ms > 0 ? 1 : 0;
    }
    const span = t.end - t.start;
    const transition = t.cue.transition as
      | (Record<string, unknown> & { ease?: unknown })
      | undefined;
    if (isSpring(transition)) {
      const generator = springGenerator({
        keyframes: [0, 1000],
        ...(transition ?? {}),
        velocity: 0,
      } as never);
      return generator.next(Math.max(0, ms) / this.scale).value / 1000;
    }
    const raw = span > 0 ? Math.min(1, Math.max(0, ms / span)) : 1;
    return easingDefinitionToFunction(
      (transition?.ease as never) ?? 'easeInOut',
    )(raw);
  }

  /**
   * Everything a crop flight writes at progress `p`: the travel, each layer
   * translated so one of its corners sits on that corner of the window, and
   * the carried face's scale. All transforms, so the compositor plays them
   */
  private cropFrame(t: Track, p: number) {
    const crop = t.cue.crop!;
    // the travel takes the spring's overshoot; a size cannot, since the
    // window can never be bigger than the box its layers are cut from
    const q = Math.min(1, p);
    const lerp = (a: number, b: number, by = q) => a + (b - a) * by;
    const [from, to] = crop.window;
    const dx = lerp(from.width, to.width) - crop.box.width;
    const dy = lerp(from.height, to.height) - crop.box.height;
    const leg = (key: 'x' | 'y') => {
      const raw = t.cue.target?.[key];
      return Array.isArray(raw)
        ? lerp(Number(raw[0]), Number(raw[raw.length - 1]), p)
        : 0;
    };
    const w = lerp(from.width, to.width);
    const h = lerp(from.height, to.height);
    const contentScale = w / (crop.box.width || 1);
    return {
      contentScale,
      face: crop.face && lerp(crop.face.scale[0], crop.face.scale[1]),
      surface: `scale(${contentScale}, ${h / (crop.box.height || 1)})`,
      layers: [
        [dx, 0],
        [0, dy],
        [-dx, 0],
        [0, -dy],
      ].map(([x, y]) => `translate(${x}px, ${y}px)`),
      x: leg('x'),
      y: leg('y'),
    };
  }

  /**
   * An opacity on a fade inside a crop flight (the face's, the plate's),
   * `ms` (run clock) in; the fade is in ms of the cue's own duration
   */
  private cropFadeAt(
    t: Track,
    fade: { delay: number; duration: number },
    [a, b]: [number, number],
    ms: number,
  ): number {
    const k = (t.end - t.start) / (t.cue.duration || 1);
    const local = (ms - fade.delay * k) / Math.max(1, fade.duration * k);
    const q = Math.min(1, Math.max(0, local));
    const eased = easingDefinitionToFunction([0.33, 0, 0.2, 1] as never)(q);
    return a + (b - a) * eased;
  }

  /** the same fade as platform keyframes, on the flight's linear clock */
  private cropFadeFrames(
    t: Track,
    fade: { delay: number; duration: number },
    [a, b]: [number, number],
  ): Keyframe[] {
    const span = Math.max(1, t.end - t.start);
    const k = span / (t.cue.duration || 1);
    const from = Math.min(1, (fade.delay * k) / span);
    const to = Math.min(1, ((fade.delay + fade.duration) * k) / span);
    return [
      { offset: 0, opacity: a },
      { easing: 'cubic-bezier(0.33, 0, 0.2, 1)', offset: from, opacity: a },
      { offset: Math.max(from, to), opacity: b },
      { offset: 1, opacity: b },
    ];
  }

  /** draw a crop flight `ms` (run clock) in, inline: stills and landings */
  private applyCrop(t: Track, ms: number) {
    const crop = t.cue.crop!;
    const ve = t.cue.sprite.node.visualElement;
    const span = t.end - t.start;
    const p = ms >= span ? 1 : this.cropProgress(t, ms);
    const frame = this.cropFrame(t, p);
    ve?.getValue('x', frame.x)!.jump(frame.x);
    ve?.getValue('y', frame.y)!.jump(frame.y);
    ve?.render();
    const landed =
      p >= 1 &&
      crop.window[1].width >= crop.box.width &&
      crop.window[1].height >= crop.box.height;
    // the face stands where the flight leaves it, landed too: its platform
    // animations are gone, and it stays in the card until the run is
    // replaced, so a landed open must leave it faded out
    if (crop.face) {
      const { face } = crop;
      face.element.style.transform = `scale(${frame.face})`;
      // landed by the clock: the travel's spring passes 1 before it ends
      face.element.style.opacity = String(
        ms >= span
          ? face.opacity[1]
          : this.cropFadeAt(t, face.fade, face.opacity, ms),
      );
      if (face.plate) {
        face.plate.element.style.opacity = String(
          ms >= span
            ? face.opacity[1]
            : this.cropFadeAt(t, face.plate.fade, face.opacity, ms),
        );
      }
    }
    if (crop.handOff) {
      t.cue.sprite.element.style.opacity = String(
        ms >= span ? 0 : this.cropFadeAt(t, crop.handOff, [1, 0], ms),
      );
    }
    if (landed) {
      // the window is the whole box again: the crop stands down
      releaseCrop(crop);
      return;
    }
    if (crop.surface) {
      crop.surface.style.transform = frame.surface;
    }
    const content = cropContent(crop);
    if (content && Math.abs(frame.contentScale - 1) > 0.001) {
      content.style.transformOrigin = '0 0';
      content.style.transform = `scale(${frame.contentScale})`;
    }
    crop.layers.forEach((layer, i) => {
      layer.style.overflow = 'hidden';
      layer.style.transform = frame.layers[i]!;
    });
  }

  /**
   * Play a crop flight (Cue.crop) on the platform: the travel, the four
   * layers and the carried face as transform and opacity animations, baked
   * from one eased clock into one linear() easing and set to one time, so
   * the compositor runs them together and a blocked main thread can never
   * pull them apart
   */
  private startCrop(t: Track) {
    const { cue } = t;
    const crop = cue.crop!;
    if (!this.playing) {
      this.applyCrop(t, this.master - t.start);
      return;
    }
    const span = Math.max(1, t.end - t.start);
    const easing = generateLinearEasing(
      (p: number) => this.cropProgress(t, p * span),
      span,
    );
    // sizes stop at the end of the window; the travel overshoots and settles
    const sized = generateLinearEasing(
      (p: number) => Math.min(1, this.cropProgress(t, p * span)),
      span,
    );
    const at = Math.min(span, Math.max(0, this.master - t.start));
    const [start, end] = [this.cropFrame(t, 0), this.cropFrame(t, 1)];
    const play = (el: HTMLElement, frames: Keyframe[], ease = easing) => {
      const anim = el.animate(frames, {
        duration: span,
        easing: ease,
        fill: 'both',
      });
      startOn(anim, at, this.rate);
      (t.platform ??= []).push(anim);
      return anim;
    };
    const move = (f: { x: number; y: number }) =>
      `translate(${f.x}px, ${f.y}px)`;
    play(cue.sprite.element, [
      { transform: move(start) },
      { transform: move(end) },
    ]);
    if (crop.surface) {
      play(
        crop.surface,
        [{ transform: start.surface }, { transform: end.surface }],
        sized,
      );
      // On open (lifting off a flat tile), bloom the elevated card surface &
      // shadow smoothly from 0 -> 1 instead of snapping a heavy drop shadow
      // onto the flat tile on frame 0. On close, dissolve the elevation shadow
      // smoothly to 0 as the card descends to desk level, before hand-off.
      if (!crop.handOff) {
        play(
          crop.surface,
          [
            { offset: 0, opacity: 0 },
            { easing: 'cubic-bezier(0.33, 0, 0.2, 1)', offset: 0.38, opacity: 1 },
            { offset: 1, opacity: 1 },
          ],
          'linear',
        );
      } else {
        play(
          crop.surface,
          [
            { offset: 0, opacity: 1 },
            { offset: 0.45, opacity: 1 },
            { easing: 'cubic-bezier(0.4, 0, 0.2, 1)', offset: 0.85, opacity: 0 },
            { offset: 1, opacity: 0 },
          ],
          'linear',
        );
      }
    }
    // Width-locked uniform scale on the card content inside the rounded-corner
    // window: the entire card width fits cleanly inside the tile from frame 0
    // with zero clipped right-edge controls and zero text stretching.
    const content = cropContent(crop);
    if (content && Math.abs(start.contentScale - end.contentScale) > 0.001) {
      content.style.transformOrigin = '0 0';
      play(
        content,
        [
          { transform: `scale(${start.contentScale})` },
          { transform: `scale(${end.contentScale})` },
        ],
        sized,
      );
    }
    crop.layers.forEach((layer, i) => {
      layer.style.overflow = 'hidden';
      play(
        layer,
        [{ transform: start.layers[i] }, { transform: end.layers[i] }],
        sized,
      );
    });
    if (crop.face) {
      const face = crop.face;
      play(
        face.element,
        [
          { transform: `scale(${start.face})` },
          { transform: `scale(${end.face})` },
        ],
        sized,
      );
      play(
        face.element,
        this.cropFadeFrames(t, face.fade, face.opacity),
        'linear',
      );
      if (face.plate) {
        play(
          face.plate.element,
          this.cropFadeFrames(t, face.plate.fade, face.opacity),
          'linear',
        );
      }
    }
    if (crop.handOff) {
      play(
        cue.sprite.element,
        this.cropFadeFrames(t, crop.handOff, [1, 0]),
        'linear',
      );
    }
    t.controls = (t.platform ?? []).map(platformControls);
  }

  /** put the sprite at progress `p` of its sampled flight path (§4.4) */
  private applyFlight(t: Track, p: number) {
    const { cue } = t;
    const ve = cue.sprite.node.visualElement;
    const flight = cue.flight;
    if (!ve || !flight) {
      return;
    }
    const pts = flight.points;
    const at = Math.min(
      pts.length - 1 - 1e-9,
      Math.max(0, p) * (pts.length - 1),
    );
    const index = Math.floor(at);
    const local = at - index;
    const a = pts[index]!;
    const b = pts[Math.min(index + 1, pts.length - 1)]!;
    const x = a.x + (b.x - a.x) * local - flight.rest.x;
    const y = a.y + (b.y - a.y) * local - flight.rest.y;
    ve.getValue('x', x)!.set(x);
    ve.getValue('y', y)!.set(y);
    if (flight.rotate !== undefined) {
      const angle =
        (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI +
        (typeof flight.rotate === 'number' ? flight.rotate : 0);
      ve.getValue('rotate', angle)!.set(angle);
    }
  }

  /** the eased progress a flight sits at, `ms` into its window */
  private flightProgress(t: Track, ms: number): number {
    if (this.reduced) {
      // the sprite lands at the path's end as its window opens
      return ms > 0 ? 1 : 0;
    }
    const span = t.end - t.start;
    const raw = span > 0 ? Math.min(1, Math.max(0, ms / span)) : 1;
    const transition = t.cue.transition as
      | (Record<string, unknown> & { ease?: unknown })
      | undefined;
    if (isSpring(transition)) {
      const pts = t.cue.flight!.points;
      const end = pts[pts.length - 1]!;
      const distance = Math.hypot(end.x, end.y) || 1;
      const generator = springGenerator({
        keyframes: [0, distance],
        ...(transition ?? {}),
      } as never);
      return generator.next(ms / this.scale).value / distance;
    }
    return easingDefinitionToFunction(
      (transition?.ease as never) ?? 'easeInOut',
    )(raw);
  }

  /**
   * The sampled path as platform keyframes: each point becomes a transform,
   * uniformly spaced (the points were sampled uniformly in progress), and
   * the eased clock rides the animation's easing instead of per-frame JS.
   */
  private flightKeyframes(t: Track): Keyframe[] {
    const flight = t.cue.flight!;
    const pts = flight.points;
    const frames: Keyframe[] = [];
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i]!;
      let transform = `translate(${p.x - flight.rest.x}px, ${p.y - flight.rest.y}px)`;
      if (flight.rotate !== undefined) {
        const a = pts[Math.max(0, i - 1)]!;
        const b = pts[Math.min(pts.length - 1, i + 1)]!;
        const angle =
          (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI +
          (typeof flight.rotate === 'number' ? flight.rotate : 0);
        transform += ` rotate(${angle}deg)`;
      }
      frames.push({ transform });
    }
    return frames;
  }

  private startFlight(t: Track) {
    const { cue } = t;
    const ve = cue.sprite.node.visualElement;
    if (!ve) {
      return;
    }
    if (!this.playing) {
      // born inside a still: computed, never driven, like every other cue
      this.sampleStill(t, this.master);
      return;
    }
    const span = Math.max(1, t.end - t.start);
    const controls: AnimationPlaybackControls[] = [];
    // The journey rides the platform (§6.2's move, made early): the
    // pre-sampled path IS a keyframe list, and the eased clock — spring or
    // tween — pre-samples into a linear() easing, so the compositor flies
    // the box while the main thread stays free.
    const anim = cue.sprite.element.animate(this.flightKeyframes(t), {
      duration: span,
      easing: generateLinearEasing(
        (p: number) => this.flightProgress(t, p * span),
        span,
      ),
      fill: 'both',
    });
    startOn(
      anim,
      Math.min(span, Math.max(0, this.master - t.start)),
      this.rate,
    );
    (t.platform ??= []).push(anim);
    controls.push(platformControls(anim));
    // the size pairs ride the platform with it (bakeTarget); what the
    // platform cannot take rides the engine
    if (cue.target && Object.keys(cue.target).length) {
      const transition = scaleTransition(
        { ...cue.transition, onUpdate: noop } as never,
        this.scale,
      ) as Record<string, unknown>;
      if (this.bakeTarget(t, transition)) {
        // bakeTarget took every platform animation, the travel included
        controls.length = 0;
        controls.push(...t.controls!);
      } else {
        controls.push(
          ...animateTarget(ve, { ...cue.target, transition } as never),
        );
      }
    }
    for (const c of controls) {
      c.speed = this.rate;
    }
    t.controls = controls;
  }

  /** compute one still frame of a cue and jump the values onto the element */
  private sampleStill(t: Track, now: number) {
    const { cue } = t;
    const ve = cue.sprite.node.visualElement;
    if (!ve || (!cue.target && !cue.flight)) {
      return;
    }
    if (cue.crop) {
      this.applyCrop(t, now - t.start);
      return;
    }
    if (cue.flight) {
      this.applyFlight(t, this.flightProgress(t, now - t.start));
      ve.render();
      if (!cue.target) {
        return;
      }
    }
    const span = t.end - t.start;
    const p = span > 0 ? Math.min(1, Math.max(0, (now - t.start) / span)) : 1;
    const transition = cue.transition as
      | (Record<string, unknown> & { ease?: unknown; type?: string })
      | undefined;
    const sprung = isSpring(transition);
    const ease = sprung
      ? null
      : easingDefinitionToFunction((transition?.ease as never) ?? 'easeInOut');
    for (const key in cue.target) {
      // a value with a transition of its own (`transition[key]`, a delayed
      // fade inside a flight) is drawn on that one, as playback draws it,
      // so a still matches the frame a live run would show
      const own = transition?.[key];
      const keyed =
        own && typeof own === 'object' && !Array.isArray(own)
          ? (own as Record<string, unknown> & { ease?: unknown })
          : null;
      const kt = keyed ?? transition;
      const kSprung = keyed ? isSpring(keyed) : sprung;
      const kEase = keyed
        ? kSprung
          ? null
          : easingDefinitionToFunction((keyed.ease as never) ?? 'easeInOut')
        : ease;
      const delay = keyed
        ? ((keyed['delay'] as number | undefined) ?? 0) * 1000 * this.scale
        : 0;
      const kElapsed = Math.max(0, now - t.start - delay);
      const kSpan =
        keyed?.['duration'] !== undefined
          ? (keyed['duration'] as number) * 1000 * this.scale
          : span - delay;
      const kP = keyed
        ? kSpan > 0
          ? Math.min(1, Math.max(0, kElapsed / kSpan))
          : 1
        : p;
      const raw = cue.target[key];
      let frames: PropValue[] = Array.isArray(raw)
        ? (raw as PropValue[])
        : [t.origin?.[key] ?? 0, raw as PropValue];
      if (this.reduced && positionalKeys.has(key)) {
        // reduced motion: a still draws what playback plays (bakeTarget),
        // a value that moves a box already at its end once its window opens
        const end = frames[frames.length - 1]!;
        frames = [end, end];
      }
      const numeric = frames.map((f) => parseFloat(String(f)));
      if (numeric.some((n) => Number.isNaN(n))) {
        // colors and complex strings mix as playback mixes them (motion's
        // own mixer), so a still matches the frame a live run would draw;
        // values with no common shape fall back to the mixer's snap
        const segments = frames.length - 1;
        if (segments < 1) {
          ve.getValue(key, frames[0]!)!.jump(frames[0]!);
          continue;
        }
        let at: number;
        if (kSprung) {
          const generator = springGenerator({
            keyframes: [0, segments],
            ...(kt ?? {}),
          } as never);
          at = generator.next(kElapsed).value;
        } else {
          at = (kEase ? kEase(kP) : kP) * segments;
        }
        at = Math.min(segments - 1e-9, Math.max(0, at));
        const index = Math.floor(at);
        const value = mix(
          frames[index]! as never,
          frames[index + 1]! as never,
        )(at - index) as PropValue;
        ve.getValue(key, value)!.jump(value);
        continue;
      }
      let value: number;
      if (kSprung) {
        const generator = springGenerator({
          keyframes: [numeric[0]!, numeric[numeric.length - 1]!],
          ...(kt ?? {}),
        } as never);
        value = generator.next(kElapsed).value;
      } else {
        const times = Array.isArray(raw)
          ? (kt?.['times'] as number[] | undefined)
          : undefined;
        const eased = kEase ? kEase(kP) : kP;
        const segments = numeric.length - 1;
        const at = Math.min(segments - 1e-9, eased * segments);
        const index = times
          ? kP >= 1
            ? segments - 1
            : Math.max(0, times.findIndex((time) => time > kP) - 1)
          : Math.max(0, Math.floor(at));
        const progress = times
          ? kP >= 1
            ? 1
            : (kP - times[index]!) / (times[index + 1]! - times[index]!)
          : at - index;
        const local = times && kEase ? kEase(progress) : progress;
        value =
          numeric[index]! + (numeric[index + 1]! - numeric[index]!) * local;
      }
      ve.getValue(key, value)!.jump(value);
    }
    ve.render();
  }

  private completeTrack(t: Track) {
    const { cue } = t;
    if (t.passed) {
      return;
    }
    t.passed = true;
    // the animation survives, parked on its last frame — a scrub back only
    // has to move its time
    // setting a paused animation's time to its duration finishes and resets
    // it — so a completed track is stopped outright and its finals jumped;
    // a scrub back re-creates it from the recorded origin
    t.started = false;
    flushKeyframeResolvers();
    this.stopTrack(t);
    if (t.delivery) {
      // a delivery mid-split when the scrub crossed its end: finish it —
      // end values land and the sprite's own text nodes come back
      t.delivery.complete();
      t.delivery = undefined;
    }
    const ve = cue.sprite.node.visualElement;
    if (ve && cue.flight) {
      // the platform animation is cancelled above; land the journey inline
      this.applyFlight(t, 1);
      ve.render();
    }
    if (ve && cue.target) {
      for (const key in cue.target) {
        const raw = cue.target[key];
        const end = landed(key, Array.isArray(raw) ? raw[raw.length - 1] : raw);
        ve.getValue(key, end as PropValue)!.jump(end as PropValue);
      }
      ve.render();
    }
    if (cue.crop) {
      this.applyCrop(t, t.end - t.start);
    }
  }

  /* ---- starting values, velocities, and giving the layout back ---- */

  private pinStarts() {
    const pinned = new Set<string>();
    const rendered = new Set<VisualElement>();
    for (const t of [...this.tracks].sort((a, b) => a.start - b.start)) {
      const cue = t.cue;
      const ve = cue.sprite.node.visualElement;
      if (!ve || cue.loop) {
        continue;
      }
      if (cue.flight) {
        this.movedValues.push({ key: 'x', ve }, { key: 'y', ve });
        this.owned.push(
          { el: cue.sprite.element, key: 'x', ve },
          { el: cue.sprite.element, key: 'y', ve },
        );
        if (cue.flight.rotate !== undefined) {
          this.movedValues.push({ key: 'rotate', ve });
        }
        // stand the sprite on the path's first point before first paint
        this.applyFlight({ ...t }, 0);
        rendered.add(ve);
      }
      if (!cue.target) {
        continue;
      }
      // what a fade or a spring leaves on an element that stays is its end
      // state for the state the element declares now (`releaseStale`)
      if (
        (cue.kind === 'tween' || cue.kind === 'spring') &&
        !cue.borrow &&
        !cue.delivery &&
        cue.sprite.type !== 'removed'
      ) {
        let keys = tweened.get(ve);
        if (!keys) {
          tweened.set(ve, (keys = new Map()));
        }
        const state = cue.sprite.element.getAttribute('data-choreo-state');
        for (const key in cue.target) {
          keys.set(key, { el: cue.sprite.element, state });
        }
      }
      for (const key in cue.target) {
        const value = cue.target[key];
        if (!Array.isArray(value) || value[0] === undefined) {
          continue;
        }
        const seen = `${cue.sprite.node.layoutKey}:${key}`;
        if (pinned.has(seen)) {
          continue;
        }
        pinned.add(seen);
        this.owned.push({
          el: cue.sprite.element,
          key,
          prior:
            key in SIZES
              ? cue.sprite.element.style.getPropertyValue(dash(key))
              : undefined,
          ve,
        });
        if (cue.kind === 'move') {
          if (key in SIZES) {
            if (!ve.hasValue(key)) {
              this.borrowedValues.push({
                el: cue.sprite.element,
                key,
                prior: cue.sprite.element.style.getPropertyValue(dash(key)),
                ve,
              });
            }
          } else {
            this.movedValues.push({
              key,
              rest: key.startsWith('scale')
                ? 1
                : key === 'clipPath'
                  ? 'none'
                  : 0,
              ve,
            });
          }
        } else if (cue.borrow && !ve.hasValue(key)) {
          // the cue only borrows this value (the crossfade's color-carry):
          // returned — inline style removed — when the run releases, so the
          // stylesheet's own declaration stands again
          this.borrowedValues.push({
            el: cue.sprite.element,
            key,
            prior: cue.sprite.element.style.getPropertyValue(dash(key)),
            ve,
          });
        }
        ve.getValue(key, value[0] as PropValue)!.jump(value[0] as PropValue);
        rendered.add(ve);
      }
    }
    rendered.forEach((ve) => ve.render());
  }

  private sampleVelocities() {
    // a value the platform is animating has not moved its motion value: its
    // speed is read off its baked clock instead, where the run stands now
    const baked = new Map<HTMLElement, Map<string, number>>();
    for (const t of this.tracks) {
      if (!t.baked || !t.started || t.passed) {
        continue;
      }
      const el = t.cue.sprite.element;
      const elapsed = this.master - t.start;
      for (const [key, b] of t.baked) {
        const local = elapsed - b.delay;
        if (local <= 0 || local >= b.ms) {
          continue;
        }
        const now = b.at(local);
        const next = b.at(local + 1);
        if (now === undefined || next === undefined) {
          continue;
        }
        let byKey = baked.get(el);
        if (!byKey) {
          baked.set(el, (byKey = new Map()));
        }
        byKey.set(key, (next - now) * 1000);
      }
    }
    for (const { ve, el, key } of this.owned) {
      let byKey = this.velocities.get(el);
      if (byKey?.has(key)) {
        continue;
      }
      const velocity =
        baked.get(el)?.get(key) ?? ve.getValue(key)?.getVelocity();
      if (!velocity) {
        continue;
      }
      if (!byKey) {
        this.velocities.set(el, (byKey = new Map()));
      }
      byKey.set(key, velocity);
    }
  }

  withRestSizes<T>(read: () => T): T {
    const inline: { el: HTMLElement; key: string; was: string }[] = [];
    for (const { el, key, prior, ve } of this.owned) {
      if (!(key in SIZES) || prior === undefined) {
        continue;
      }
      // the inline declaration is lifted only while it is the run's own
      // write: a render that rewrote the style attribute since (an inline
      // width the template sets) left the stylesheet's new rest there, and
      // the run's write with it
      const was = el.style.getPropertyValue(dash(key));
      const written = parseFloat(String(ve.getValue(key)?.get() ?? ''));
      if (
        !was.endsWith('px') ||
        Number.isNaN(written) ||
        Math.abs(parseFloat(was) - written) > 0.01
      ) {
        continue;
      }
      inline.push({ el, key, was });
      if (prior) {
        el.style.setProperty(dash(key), prior);
      } else {
        el.style.removeProperty(dash(key));
      }
    }
    const lifted: { animation: Animation; effect: AnimationEffect | null }[] =
      [];
    for (const t of this.tracks) {
      if (!t.baked) {
        continue;
      }
      for (const [key, b] of t.baked) {
        if (key in SIZES && b.animation && b.animation.effect) {
          lifted.push({ animation: b.animation, effect: b.animation.effect });
          b.animation.effect = null;
        }
      }
    }
    try {
      return read();
    } finally {
      for (const { animation, effect } of lifted) {
        animation.effect = effect;
      }
      for (const { el, key, was } of inline) {
        if (was) {
          el.style.setProperty(dash(key), was);
        } else {
          el.style.removeProperty(dash(key));
        }
      }
    }
  }

  releaseForMeasure() {
    this.sampleVelocities();
    // a baked target is drawn by the platform while its motion value
    // stands at the start: before its animation goes, the value takes what
    // is painted, so whatever carries it on (a continuation, a carried-on
    // fade, a tween that drives it again) starts where it is seen
    for (const t of this.tracks) {
      const ve = t.cue.sprite.node.visualElement;
      if (!t.baked || !t.started || t.passed || !ve) {
        continue;
      }
      const elapsed = this.master - t.start;
      for (const [key, b] of t.baked) {
        const local = elapsed - b.delay;
        const painted = local > 0 && local < b.ms ? b.at(local) : undefined;
        if (painted !== undefined) {
          // a value the platform alone has drawn has no motion value yet
          ve.getValue(key, painted)!.jump(painted);
        }
      }
    }
    // platform animations override inline style, and a measurement must see
    // the resting layout — every native is cancelled before anything reads
    for (const t of this.tracks) {
      t.platform?.forEach((a) => a.cancel());
      t.platform = undefined;
      this.dropCameraAnimation(t);
    }
    const touched = new Set<VisualElement>();
    this.retired = { tweened: [] };
    for (const { ve, el, key, prior } of this.borrowedValues.splice(0)) {
      ve.removeValue(key);
      if (prior) {
        el.style.setProperty(dash(key), prior);
      } else {
        el.style.removeProperty(dash(key));
      }
      touched.add(ve);
    }
    for (const { ve, key, rest } of this.movedValues.splice(0)) {
      ve.getValue(key)?.jump(rest ?? 0);
      touched.add(ve);
    }
    // A transform a tween or spring is still carrying (an entrance's scale,
    // a slide's y) is part of the picture, not of the layout: measured with
    // it on, the final box would be the one it paints mid-way, and a move
    // the next score plays from it would land short and snap. So it rests
    // for the measurement too. A keep is decided before the release (the ride, the fast keep), so a kept run is never rested; a
    // replacement either moves the sprite from its painted box, carries it
    // on to rest (the region's continuity cues), or, when a new tween drives
    // the same value, stands it back up for that tween to carry on from
    // (restoreRested). A cancelled run is past measuring: its values stay
    // where they are painted for whatever takes them over.
    const now = this.master;
    const rested = new Set<string>();
    for (const t of this.cancelled ? [] : this.tracks) {
      const { cue } = t;
      const ve = cue.sprite.node.visualElement;
      if (
        !ve ||
        t.passed ||
        t.end <= now ||
        cue.loop ||
        (cue.kind !== 'tween' && cue.kind !== 'spring') ||
        !cue.target
      ) {
        continue;
      }
      for (const key of Object.keys(cue.target)) {
        const rest = TRANSFORM_REST[key];
        const seen = `${cue.sprite.node.layoutKey}:${key}`;
        if (rest === undefined || rested.has(seen) || !ve.hasValue(key)) {
          continue;
        }
        rested.add(seen);
        const value = ve.getValue(key)!;
        // a baked target's value took what is painted above
        this.retired.tweened.push({ key, value: value.get(), ve });
        value.jump(rest);
        touched.add(ve);
      }
    }
    touched.forEach((ve) => ve.render());
  }

  /**
   * Stand back up the in-flight tween values the last measure rested, where
   * the replacement score drives the same value with a tween or spring of
   * its own: that tween starts from the value on the element, which has to
   * be the one painted, not its rest. Values nothing new drives stay
   * rested, for a continuation to carry on (restoring those too would
   * compound a continuation's scaleX/scaleY with a restored scale).
   */
  restoreRested(drives: (ve: VisualElement, key: string) => boolean) {
    const touched = new Set<VisualElement>();
    for (const { key, value, ve } of this.retired.tweened) {
      if (value !== undefined && drives(ve, key)) {
        ve.getValue(key)?.jump(value as PropValue);
        touched.add(ve);
      }
    }
    touched.forEach((ve) => ve.render());
  }

  /**
   * `keep`: the elements the run replacing this one names, whose leavers
   * stay. `continuing`: the keys that run sets on each, which it carries on
   * from where they stand; every other fade or spring cut off here lands.
   */
  cancel(keep?: Set<ChoreoNode>, continuing?: Map<ChoreoNode, Set<string>>) {
    if (this.cancelled) {
      return;
    }
    this.cancelled = true;
    activeRuns.delete(this);
    this.unlayer();
    this.stopTicking();
    clearTimeout(this.autoTimer);
    // a cancelled run's queued commands die with it: the replacement run
    // re-derives the commanded state from its own clock
    this.pendingPerforms.length = 0;
    this.options.onCamera?.({ ...this.camera });
    // resolve everything first: a stop() issued before the async keyframe
    // resolution is dropped, and the revived animation leaves its value
    // reading as animating forever — the probe never settles
    flushKeyframeResolvers();
    this.sampleVelocities();
    for (const t of this.tracks) {
      this.stopTrack(t);
      // an arrival that was still fading, sliding or springing in lands:
      // the run that replaces this one sees it as already there and never
      // finishes it, so a half-arrived value would stand for good. A
      // receiver is an arrival too (a card that received its identity from
      // another screenset, crossfading in over the face it replaced): the
      // replacement reads it as kept, with no fade of its own to finish
      //
      // So does every other fade or spring on an element that stays, unless
      // the replacement carries that value on: cut off where it stood, the
      // value is one no run owns and no stylesheet says, half a fade for
      // good (a pane half faded out, a card half faded in)
      if (
        (t.cue.kind === 'tween' || t.cue.kind === 'spring') &&
        !t.cue.loop &&
        (t.cue.sprite.type === 'inserted' ||
          t.cue.sprite.counterpart !== undefined ||
          (t.cue.sprite.type !== 'removed' &&
            !Object.keys(t.cue.target ?? {}).every((key) =>
              continuing?.get(t.cue.sprite.node)?.has(key),
            )))
      ) {
        this.jumpFinals(t);
      }
      t.delivery?.cancel();
      t.loopAnimation?.cancel();
      this.dropCameraAnimation(t);
      this.restore(t);
      this.stopScroll(t, false);
      t.wire?.remove();
      t.wire = undefined;
      const ve = t.cue.sprite.node.visualElement;
      if (t.held && ve) {
        releaseHold(ve, t.cue.sprite.element, t.held);
        t.held = undefined;
      }
    }
    this.releaseForMeasure();
    for (const sprite of [...this.pending]) {
      if (keep?.has(sprite.node)) {
        this.pending.delete(sprite);
      } else {
        this.pending.delete(sprite);
        this.options.onSpriteDone(sprite);
      }
    }
    this.resolveFinished();
  }
}

/** every live run, for the test helpers that drive gates and clocks */
export const activeRuns = new Set<ChoreoRun>();

export function execute(compiled: Compiled, options: RunOptions): ChoreoRun {
  return new ChoreoRun(compiled, options);
}

/**
 * Where every cue with a target stands now, for the keys the engine holds
 * no value of: read by the region before the pass writes anything (the
 * lifts, the run's start), while the page is clean from the measure, and
 * handed to the run as `RunOptions.origins`. A track's origin read at its
 * start, after another track's write, laid the page's style out again:
 * 31 ms of a switch's start over thirty tracks. A track whose key is held
 * or latest by its start takes that instead, so only a value the engine
 * never touched comes from here.
 */
export function readOrigins(
  compiled: Compiled,
  origins = new Map<Cue, Record<string, PropValue>>(),
): Map<Cue, Record<string, PropValue>> {
  for (const cue of compiled.cues) {
    const ve = cue.sprite.node.visualElement;
    // a leaver already out of the document is lifted back in by the pass
    // (placeOrphan), and read by a second call once the lifts stand: the
    // cues read already are passed in, and only the rest are read
    if (
      !cue.target ||
      !ve ||
      !cue.sprite.element.isConnected ||
      origins.has(cue)
    ) {
      continue;
    }
    let computed: Record<string, PropValue> | undefined;
    for (const key in cue.target) {
      if (
        Array.isArray(cue.target[key]) ||
        ve.getValue(key)?.get() !== undefined ||
        (ve.latestValues as Record<string, PropValue | undefined>)[key] !==
          undefined
      ) {
        continue;
      }
      computed ??= {};
      computed[key] = computedValue(cue.sprite.element, key);
    }
    if (computed) {
      origins.set(cue, computed);
    }
  }
  return origins;
}
