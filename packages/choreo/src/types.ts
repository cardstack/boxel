/**
 * The vocabulary of a choreography — boxel-motion's Sprite / Changeset /
 * AnimationDefinition, as this binding keeps them. See packages/choreo-gallery/realm/docs/choreography.md.
 */
import type { MotionParticipant } from 'glimmer-motion';

import type { AnchorRef } from './anchors.ts';
import type { BeaconRef } from './beacons.ts';
import type { GestureRef } from './gesture.ts';
import type { ReturnRef } from './press.ts';
import type { Scope } from './scope.ts';
import type { Depth } from './stack.ts';

export type SpriteType = 'inserted' | 'kept' | 'removed';

export interface Rect {
  height: number;
  width: number;
  x: number;
  y: number;
}

/** one measurement of a participant, in the three spaces a step may want it in */
export interface Bounds {
  /** relative to the <Choreo> box — where an orphan is locked */
  context: Rect;
  /** viewport coordinates */
  page: Rect;
  /**
   * The computed background the element wore when this box was taken —
   * captured with the geometry because a removed skin's element is detached
   * by the time a crossing wants to turn its alpha into an actual color
   * (§4.7), and a detached element's computed style is empty.
   */
  paint?: string;
  /** relative to the element's offset parent — where a kept sprite moves */
  parent: Rect;
  /**
   * The box of the element's declared subject at measure time, in page
   * space: a `[data-choreo-substance]` descendant, or the shrink-wrap
   * (`pack="content"`) of the element itself. A shape-matched flight
   * aligns the SUBSTANCE when either end declares one — a crossing matches
   * objects, not slide frames — deriving the undeclared end by fraction.
   */
  substance?: Rect;
}

/** what a choreography needs from one {{motion}} element: a participant of the region it is in */
export type ChoreoNode = MotionParticipant;

export interface Sprite {
  /** this removed sprite's identity was claimed by an arriving element as its counterpart */
  claimed?: boolean;
  /** the removed element an inserted id replaced in the same pass */
  counterpart?: Sprite;
  /**
   * The participant's crop (`data-choreo-crop`): four nested layers, its
   * direct-child chain, sharing its box and corners. A 'clip' move crops
   * with them, translated on the compositor, instead of a clip-path
   */
  crop?: HTMLElement[];
  /** final − initial, parent-relative (kept sprites) */
  delta?: Rect;
  element: HTMLElement;
  /**
   * A copy of the face of the thing a press opened this sprite out of (an
   * opening sprite's origin, a returning one's home), carried inside it,
   * pinned to its top-left corner where its window is pinned: the engine's
   * own, mounted only while a flight to or from that thing plays it
   */
  face?: Sprite;
  /** measured after the render pass (kept, inserted) */
  final?: Bounds;
  /**
   * A raster counterpart's header, travelling on its own (`PressSpec.header`):
   * the old header's face, locked where it was at the press, and a copy of
   * the receiver's new header, locked where it lands; the two cross while
   * one moves from the old box to the new
   */
  header?: { fresh: Sprite; old: Sprite };
  /**
   * A removed sprite's return address: the box of the thing it came out of
   * (a `@press` arrival's source), measured this pass, when that thing is
   * still on screen to go back into
   */
  home?: Bounds;
  id: string | null;
  /** measured before the render pass (kept, removed) */
  initial?: Bounds;
  node: ChoreoNode;
  /**
   * An inserted sprite's origin: the box of the thing a press opened it out
   * of (a `@press` arrival's source), as it stood at the press
   */
  origin?: Bounds;
  /**
   * A solid plate in the colour the face's thing is filled with, mounted
   * under the face: an open fades the face's own content out over it
   * before the plate fades to the card, and a close runs that backwards, so
   * the thing's text and the card's never share a frame (fade through)
   */
  plate?: HTMLElement;
  /**
   * A counterpart that is a still of its own receiver, taken at the press
   * before the pass changed it (`PressSpec.still`): it flies as one unit in
   * the receiver's place and hands over at the landing, never during
   */
  raster?: boolean;
  role: string | null;
  /**
   * The scope it belongs to (ADR 018): a leaver's as it stood before the
   * pass, anything else's as it stands after; absent outside any scope
   */
  scope?: Scope;
  /** far matching: this sprite's identity was received by another region, so its own region lets it go */
  sent?: boolean;
  /**
   * the participant's declared state (`data-choreo-state`) before the
   * pass and after it, when it changed: `null` on the side it had none
   */
  state?: { from: string | null; to: string | null };
  /**
   * The participant's paint-only surface, a direct child marked
   * `data-choreo-surface` (its background, edge and corners): under
   * `size: 'surface'` it scales from the old box to the new while the
   * participant's content only travels
   */
  surface?: {
    element: HTMLElement;
    node: ChoreoNode;
    /** its corner radius, px: every window over the participant keeps it */
    radius: number;
  };
  type: SpriteType;
}

/**
 * boxel-motion's spritesFor criteria, plus the boundsDelta filter from its
 * motion-study and the two halves of a counterpart pair. `received` is a kept
 * sprite that arrived this pass carrying a counterpart — the receiving half of
 * counterpart or far matching; `counterpart` is the removed half it claimed.
 * Both exist so a step can address exactly the flight passes and none of the
 * ordinary ones: a kept query also matches a sprite whose bounds merely
 * changed, which is every resize the region ever sees.
 */
export interface Query {
  id?: string;
  /**
   * The slide rule (§4.7): only animate what a viewport can see.
   * A removed sprite is judged against where it stood when the old scene
   * was on screen (its initial box, measured before any crossing scroll);
   * everything else against where it will stand (its final box, measured
   * after). Sprites entirely outside the window are simply not selected —
   * a leaver nobody can watch drops without a frame, an arrival below the
   * fold just stands.
   */
  onstage?: boolean;
  role?: string;
  /**
   * Only sprites whose declared state (`data-choreo-state`) changed this
   * pass, from one of `from` to one of `to` where given: a pane's
   * presence layer going from away to placed takes a timing of its own,
   * and the generic crossing beside it yields the sprite (the yield rule)
   * without the role changing per render.
   */
  state?: { from?: string | string[]; to?: string | string[] };
  type?:
    | SpriteType
    | 'moved'
    | 'still'
    | 'received'
    | 'counterpart'
    /** removed and claimed by nobody: what only the old scene had */
    | 'departed'
    /** removed, unclaimed, with a return address to go back into */
    | 'returning'
    | 'departing'
    /** inserted out of a press: it opens out of the thing pressed */
    | 'opening'
    /** inserted from nowhere on screen: the rest of the ARRIVES */
    | 'arriving';
}

export type PropValue = number | string;
/** a property target: one value, or a keyframe array (a round trip is an array that returns) */
export type PropTarget = PropValue | PropValue[];
/** a step property: a target, or a function of the sprite and the whole changeset */
export type PropSource =
  | PropTarget
  /** computed per sprite; `undefined` declines it: no cue this pass */
  | ((sprite: Sprite, changeset: ChangesetLike) => PropTarget | undefined);

export interface ChangesetLike {
  all: Sprite[];
  /** the box a `{{beacon}}` claimed this pass, or null */
  beacon(name: string): Bounds | null;
  /** the region's declared depth (`<Choreo @depth>`, ADR 014 §1.4); absent, the default */
  depth?: Depth;
  /** something happened this pass a choreography could animate */
  dirty: boolean;
  /**
   * The region frame's own size in LOCAL pixels, from the same final
   * layout every sprite was measured in — the camera's centre reference.
   */
  frame?: { height: number; width: number };
  /**
   * The color the page actually shows behind this region — the nearest
   * ancestor with a real background. What a semi-transparent skin's alpha
   * is blended against when a crossing turns it into an actual color.
   */
  ground?: string;
  inserted: Sprite[];
  kept: Sprite[];
  /**
   * The camera zoom the world was measured under (§6.3): page-space boxes
   * carry the frame's transform, local inline values do not, and this is
   * the ratio between the two spaces. Absent means 1 — the frame at rest.
   */
  measureZoom?: number;
  removed: Sprite[];
  sprite(query: Query | Query[]): Sprite | null;
  sprites(query: Query | Query[]): Sprite[];
}

export interface SpringSpec {
  bounce?: number;
  damping?: number;
  mass?: number;
  /** how far from the target still counts as arrived (the legacy's restDisplacementThreshold) */
  restDelta?: number;
  /** how slow still counts as stopped (the legacy's restVelocityThreshold) */
  restSpeed?: number;
  stiffness?: number;
  /** present so the `spring` helper's output fits both `@spring=` and `transition=` */
  type?: 'spring';
  velocity?: number;
  visualDuration?: number;
}

interface StepBase {
  /** start against a named step instead of this step's place in its block */
  at?: AnchorRef;
  /**
   * Sprites this step takes from the generic steps beside it without
   * naming them in `of`: a declared claim under the yield rule. A face
   * that arrives inside its card is claimed from the crossing, which would
   * fade it in a second time inside the card, by the step that plays the
   * face's own swap, and nothing else has to be said about it.
   */
  claims?: Query | Query[];
  /**
   * Milliseconds before the step starts, inside its slot. The template speaks
   * seconds (`@delay={{0.2}}`, as Motion does); the step components convert at
   * the boundary, and everything from here down is one ms clock.
   */
  delay?: number;
  /**
   * The yield rule (§4.7): a generic step surrenders any sprite that a
   * specific (non-generic) step in the same timeline also names. That is
   * how "a special exit that is NOT just a dissolve" is said — write the
   * step, and the canned dissolve yields the sprite entirely.
   *
   * A COMPOSITE step should mark the children it generates generic. It is
   * what makes an opinionated default feel like a default rather than a
   * cage: whoever uses the composite can override one role by writing a
   * plain step beside it, and needs no exclusion syntax to do it. Steps
   * written directly in a template are never generic — saying it there
   * would mean "ignore me if anyone else asks".
   */
  generic?: boolean;
  /** a label other steps may anchor against (`@at={{at 'name'}}`) */
  name?: string;
  of: Query | Query[];
  /**
   * Milliseconds between one matched sprite and the next, in the order the
   * query returned them (seconds in the template). The step's own length grows
   * by the whole ladder, so a sequence still waits for the last sprite.
   */
  stagger?: number;
}

/** a named engine easing, a cubic-bezier as four numbers, or any function of 0..1 */
export type Easing = string | readonly number[] | ((t: number) => number);

/** Delivery: what the unit of delivery is, and in what order */
export type DeliveryBy = 'character' | 'item' | 'paragraph' | 'word';
export type DeliveryOrder = 'center' | 'forward' | 'random' | 'reverse';

export interface TweenStep extends StepBase {
  /** split a text sprite's delivery; 'item' (default) delivers whole sprites */
  by?: DeliveryBy;
  ease?: Easing;
  kind: 'tween';
  ms: number;
  order?: DeliveryOrder;
  props: Record<string, PropSource>;
  /** extra plays after the first; Infinity is an ambient loop, phase on the run clock */
  repeat?: number;
  repeatType?: 'loop' | 'mirror' | 'reverse';
  /** Normalized keyframe offsets; omitted means evenly spaced. */
  times?: number[];
}
export interface SpringStep extends StepBase {
  by?: DeliveryBy;
  kind: 'spring';
  order?: DeliveryOrder;
  props: Record<string, PropSource>;
  spring?: SpringSpec;
}
export interface MoveStep extends StepBase {
  ease?: Easing;
  /**
   * borrow a beacon's box — or the live gesture, or the thing a press opened
   * the sprite out of — as the start of the move
   */
  from?: BeaconRef | GestureRef | ReturnRef;
  kind: 'move';
  ms?: number;
  /**
   * An SVG path for the journey, drawn from where the sprite stands (§4.4).
   * The path is similarity-mapped so its start is the sprite's start and its
   * end is the measured landing — the path bends the journey, never the
   * destination.
   */
  path?: string;
  /** 'auto' orients along the tangent; a number adds a constant offset to it */
  rotate?: 'auto' | number;
  /** animate width/height as well as position (default true) */
  /**
   * `false` skips size; `'scale'` matches shape by TRANSFORM about the
   * centre instead of animating layout width/height — a flight that must
   * not reflow the scene around it (the crossing's receiver was
   * stretching its whole grid row). Content distorts through the flight
   * exactly as a crossing's does; the crossfade hides it. `'crop'` is
   * iOS's rule instead: UNIFORM scale, matched by cover, with the aspect
   * mismatch carried by an animated crop window — the old box at liftoff,
   * the element's own at landing — so nothing ever stretches.
   * `'clip'` neither scales nor writes layout: the element stands at its
   * new size and a window the old box's size opens or closes to it, for a
   * frame whose content must lay out once and never scale.
   */
  size?:
    | boolean
    | 'crop'
    | 'scale'
    | 'uniform'
    | 'clip'
    | 'surface'
    | 'surface-center'
    | 'frame';
  /**
   * Which space the delta is measured in (§6.1). 'page' (default) is the
   * one space two regions agree on; 'parent' resolves the flight against
   * the sprite's own (possibly animating) container.
   */
  space?: 'page' | 'parent';
  spring?: SpringSpec;
  /** the counterpart-skin policy: cross mid-flight, carry to the landing, or neither (§6.3) */
  swap?: 'during' | 'none' | 'settle';
  /**
   * borrow a beacon's box as the end of the move instead of where the sprite
   * landed, or its return address: the thing it came out of
   */
  to?: BeaconRef | ReturnRef;
}
export interface HoldStep extends StepBase {
  /** keep the values after the window instead of releasing them */
  fill?: boolean;
  kind: 'hold';
  /** the window; without it, the enclosing block's span */
  ms?: number;
  props: Record<string, PropSource>;
}
/**
 * The steps that have no subject. A wait is a hole in a sequence and a
 * tether reads only its two ends — neither has anything to say about the
 * sprite `of` would name, and requiring one meant every author wrote
 * `@of={{c.all}}`: a query run on every pass to answer a question nothing
 * asks, and a lie about what the step reads. Absent, the step produces one
 * cue rather than one per sprite.
 */
interface SubjectlessBase extends Omit<StepBase, 'of'> {
  of?: Query | Query[];
}

export interface WaitStep extends SubjectlessBase {
  kind: 'wait';
  ms: number;
}

/**
 * A semantic command on the timeline (§C4): dispatched once as playback
 * crosses its time, included by a seek that lands past it, excluded — via
 * reset-and-replay — by a seek that lands before it. A command is an
 * idempotent statement of state (`lightbox.open`), never a time-sensitive
 * toggle: the fold re-derives the commanded state from the clock, so a
 * command may be dispatched again whenever the state is re-derived.
 */
export interface PerformStep extends SubjectlessBase {
  action: string;
  kind: 'perform';
  payload?: unknown;
  target?: string;
}

/** a `c.Perform` command as the run hands it to the host's dispatcher */
export interface PerformCommand {
  action: string;
  payload?: unknown;
  target?: string;
  /** the command's place on the run's clock, seconds at 1× */
  time: number;
}
/** scroll the sprite's container so the sprite lands at @align (§6.1) */
export interface ScrollStep extends StepBase {
  align?: 'center' | 'end' | 'start';
  kind: 'scroll';
  ms?: number;
}

/**
 * Promote the sprites to the region's elevated layer for the window (§6.3):
 * above every stacking context and overflow clip in the region. `z-index`
 * cannot say this; a real layer can.
 */
export interface RaiseStep extends StepBase {
  kind: 'raise';
  /** the window; without it, the enclosing block's span */
  ms?: number;
  /** cast on the layer below — the tray's shadow on the plane beneath */
  shadow?: boolean;
}

/**
 * The region's frame as a timeline step (§6.3): zoom and pan the scene,
 * `@origin` aiming at a sprite, `@steady` naming sprites that keep their
 * size (damped by default — the relative-scale research's curves, §6.4).
 */
export interface CameraStep extends StepBase {
  /**
   * Dive on this sprite and centre it: the library computes zoom AND pan
   * from the sprite's rest-layout box and the frame's own size — the same
   * measurement space FLIP uses, so it is correct even when the click
   * lands mid-flight on a different tile. `null` (as opposed to absent)
   * says "fit nothing": back to the resting identity. `@zoom` alongside
   * overrides the computed magnification but keeps the centring.
   */
  /** recentre on this sprite, zoom held — the Aim preset's field */
  aim?: Query;
  ease?: Easing;
  fit?: Query | null;
  kind: 'camera';
  /**
   * With `fit`: the fraction of the frame the sprite fills once centred,
   * on whichever axis fits first. Defaults to 0.72.
   */
  margin?: number;
  ms?: number;
  /** aim the zoom at this sprite's centre — held in place, not recentred */
  origin?: Query;
  /** shift the pose in force by this many px — the Pan preset's field */
  panBy?: { x?: number; y?: number };
  spring?: SpringSpec;
  /** sprites that hold their size against the zoom, damped */
  steady?: Query | Query[];
  x?: number;
  y?: number;
  zoom?: number;
  /** multiply the zoom in force by this factor — the SlowZoom preset */
  zoomBy?: number;
}

/**
 * Geometry continuously derived from sprites (§6.1): every frame of the run
 * (and every scrubbed still), `@path` receives both endpoints' boxes,
 * region-relative, and returns the path data the tether draws.
 */
/**
 * An orbit pose, in the terms a shoot uses rather than a matrix: where the
 * eye stands relative to the subject.
 *
 * Choreo does not own a 3D renderer and should not pretend to. What it owns
 * is TIME — the ordering, the easing, and the guarantee that a pose is a
 * pure function of the clock — so `Camera3D` carries intent and the host
 * applies it to whatever it is actually drawing with: three.js, a CSS 3D
 * stage, anything that can take three numbers. That is the same split the
 * composition doc asks for (§ "The second primitive: camera"): the preset
 * expands into one seekable step, and an adapter does the drawing.
 */
export interface Camera3DState {
  /** distance as a multiple of the host's own framing; 1 is "as framed" */
  dolly: number;
  /**
   * The orbit's CENTRE, in the host's own scene units — the missing sixth
   * number the Sylva spike had to route around the score as Perform cues.
   * A pose with an implied centre works while a scene has one subject; the
   * moment it has several, the centre must move, and it must move ON THE
   * CLOCK: part of the tweened pose, reconstructible by a scrub, not a
   * side-channel with an easing of its own. Optional, so every host that
   * never aims (the mockup's phone is always the centre) is untouched.
   */
  look?: { x: number; y: number; z: number };
  /** degrees above the subject */
  pitch: number;
  /**
   * Truck and pedestal, as fractions of the subject's framed height.
   *
   * Dolly alone cannot hold a tall subject in frame: push in on a phone
   * and its top leaves the picture. A real operator moves the camera
   * sideways and up as they push, so the part being read stays centred —
   * these are that move, and they are what makes a close-up legible
   * rather than a crop.
   */
  x: number;
  y: number;
  /** degrees around it */
  yaw: number;
}

/**
 * One waypoint on a `@through` path. Anything omitted carries forward from
 * the previous waypoint (and, for the first, from the pose in force), the
 * way keyframe holds work everywhere else.
 */
/** a camera3d cue's curve, for a host to play as platform animations (run.ts) */
export interface Camera3DFlight {
  /** ms into the window the flight begins at: where the run's clock stands */
  at: number;
  /** the window's length in ms */
  ms: number;
  /** the shot at even times over the window, the first at its start and the last at its end */
  samples: Camera3DState[];
}

export interface Camera3DWaypoint {
  /**
   * A SPLICE. This waypoint is the first frame of a NEW SHOT: the path
   * splits here, each side is sampled as its own clamped spline, and the
   * pose is a step function at this waypoint's own instant — the outgoing
   * shot plays through the seam, the incoming one begins exactly on it,
   * and nothing interpolates across. Time is not redistributed, so cues
   * anchored to waypoint moments keep their clock. A cut on the FIRST
   * waypoint drops the pose-in-force seed: the score opens already inside
   * its first shot. See packages/choreo-gallery/realm/docs/choreo-splices.md.
   */
  cut?: boolean;
  dolly?: number;
  look?: { x: number; y: number; z: number };
  pitch?: number;
  x?: number;
  y?: number;
  yaw?: number;
}

export interface Camera3DStep extends StepBase {
  /** add to the pose in force instead of replacing it — Pan's rule, in 3D */
  by?: boolean;
  dolly?: number;
  ease?: Easing;
  kind: 'camera3d';
  /** the orbit centre this shot aims at — see Camera3DState.look */
  look?: { x: number; y: number; z: number };
  ms?: number;
  pitch?: number;
  /**
   * SMOOTHING, in seconds of the cue's own clock: the reported pose is a
   * centred average of the path over a window this wide, which takes the
   * curvature step out of every waypoint without a spring and without
   * lag. It stays a pure function of the clock, so a scrub and a render
   * agree with a play. The window tapers to nothing at a `cut` and at
   * either end of the path, so cuts stay hard and the landing is exact.
   * A quarter of the gap between waypoints is a good starting point;
   * much more and the path stops visiting them.
   */
  settle?: number;
  spring?: SpringSpec;
  /**
   * A PATH, not a pair: the shot runs from the pose in force THROUGH these
   * waypoints on one clock, sampled along a Catmull-Rom spline in pose
   * space — so the camera crosses every waypoint with continuous velocity
   * instead of parking at each one, which no chain of two-point tweens can
   * do without hand-matched eases. The step's own pose args are ignored
   * when this is present; the last waypoint is the destination. `@by` does
   * not combine with it, and the ease applies to progress along the WHOLE
   * path ('linear' is usually what a path wants — the spline is the shape).
   * Yaw is interpolated numerically: unwrap it in the waypoints, the way
   * any tween here expects.
   */
  /**
   * How tight a `@through` path holds its line: 0 is classic Catmull-Rom
   * (lively, will sway), 1 is piecewise-linear, and the default 0.5 is a
   * camera operator's steady hand.
   */
  tension?: number;
  through?: Camera3DWaypoint[];
  /** truck / pedestal, in fractions of the framed height */
  x?: number;
  y?: number;
  yaw?: number;
}

export interface TetherStep extends SubjectlessBase {
  from: Query;
  kind: 'tether';
  /** the window; without it, the enclosing block's span */
  ms?: number;
  path: (from: Rect, to: Rect) => string;
  to: Query;
}

/**
 * One source of a derived value: the boxes the PASS measured, in region
 * space, named for which box each one is — because the distinction
 * between resting and live geometry is the whole correctness argument
 * (packages/choreo-gallery/realm/docs/postmortem-follow.md). `from` and `to` are resting layout, where
 * the stylesheet put the sprite on either side of this change; `now` is
 * `to` composed with the transform the run is driving this frame. None
 * of the three is read from the page while the run plays.
 */
export interface FollowSource {
  /** its resting box before this change (equal to `to` when it did not move) */
  from: Rect;
  /** where the run holds it THIS frame — arithmetic, not a measurement */
  now: Rect;
  /** its resting box after the change — where the run will land it */
  to: Rect;
}

/**
 * What a derived value is computed FROM, handed to `@read` every frame
 * and every scrubbed still. All geometry comes from the pass's own
 * measurements, region-relative, so a follower lands on its source at
 * any camera zoom — and never touches the page while it runs.
 */
export interface DeriveContext {
  /** where the region's frame stands this frame */
  camera: CameraState;
  /** 0..1 across this step's own window */
  p: number;
  /** the driven sprite's own RESTING box — it never contains what the follower writes */
  rest: Rect;
  /** the sprites named by `@to`, in the order the query returned them */
  sources: FollowSource[];
  /** seconds on the run's clock */
  t: number;
}

/**
 * A value derived from the scene rather than interpolated between two
 * keyframes (§4.10) — a badge that rides a flying card, a label held
 * upright under a rotating parent, a readout that tracks a box.
 *
 * `@read` is pure BY CONSTRUCTION: it is handed boxes the pass already
 * measured — never the live page — so there is no way for a follower to
 * read back what it just wrote, and nothing it does can force a style
 * recalculation mid-move. It must still be a pure function of its
 * context: the run is scrubbable in both directions, and a derived value
 * with memory would make a seek irreproducible. It is computed on the
 * main thread every frame — a follower can never be handed to the
 * compositor — and it may only write transform, opacity and filter
 * properties, because a derived write that changed layout would fail the
 * region's fast keep on every frame.
 */
export interface FollowStep extends StepBase {
  kind: 'follow';
  /** the window; without it, the enclosing block's span */
  ms?: number;
  read: (ctx: DeriveContext) => Record<string, PropValue>;
  /** what each written property is at rest, so a measure pass can undo it */
  rest: Record<string, PropValue>;
  /** what to read — one query, however many sprites it returns */
  to: Query | Query[];
}

/**
 * ATTACH — drive another region's run over a window of this one's clock
 * (packages/choreo-gallery/realm/design/film-graph/CONSTRUCTS.md, construct 1). The child is named by its
 * `@id`; while the window is open its run is paused and told the time,
 * `in + (now − start) × rate`, on every evaluate — so the child is a pure
 * function of the parent's clock and a seek into the window lands it
 * where playing there would. Past the window the end policy holds it at
 * its tail (`hold`) or leaves it to whoever unmounts it (`remove`).
 * Under `exact`, a child whose score integrates (a spring, a follow) is
 * refused: an integrator's state is its history, and a driven clock has
 * none.
 */
export interface AttachStep extends SubjectlessBase {
  /** past the window: stand the child at its tail, or leave it alone */
  end?: 'hold' | 'remove';
  /** refuse a child that cannot be driven exactly */
  exact?: boolean;
  /** seconds into the child's run at the window's head */
  in?: number;
  kind: 'attach';
  /** the window on this run's clock, ms */
  ms: number;
  /** the child's seconds per parent second */
  rate?: number;
  /** the region to drive: its `@id` */
  region: string;
}

export type Step =
  | AttachStep
  | Camera3DStep
  | CameraStep
  | FollowStep
  | HoldStep
  | MoveStep
  | PerformStep
  | RaiseStep
  | ScrollStep
  | SpringStep
  | TetherStep
  | TweenStep
  | WaitStep;

/** park the run until advance(); `ms` opens it by itself (§4.1) */
export interface GateNode {
  kind: 'gate';
  /** self-open delay, ms (template: `@delay` seconds) */
  ms?: number;
}

export interface Block {
  /**
   * Start against a named step or block instead of this block's place in
   * its own block's flow. An anchored block lifts out exactly as an
   * anchored step does (§4.2): it neither pushes a sequence forward nor
   * stretches its parent's span.
   */
  at?: AnchorRef;
  children: TimelineNode[];
  /** sprites the block takes from the generic steps beside it (see StepBase) */
  claims?: Query | Query[];
  /**
   * Milliseconds before the block's contents start, inside its slot. The
   * template speaks seconds; the block component converts at the boundary.
   */
  delay?: number;
  kind: 'parallel' | 'sequence';
  /**
   * A label other steps may anchor against — the block's span is its
   * contents, so `{{after 'intro'}}` means after the LONGEST thing in it.
   * This is what makes a composite step (a `node()` that returns a block —
   * `c.Crossing`, and anything an author writes) something the rest of the
   * score can point at, rather than an opaque lump.
   */
  name?: string;
}
export type TimelineNode = Block | GateNode | Step;

/** a gate, placed on the run's clock */
export interface GateMark {
  at: number;
  /** self-open: resume this long after parking, unadvanced */
  auto?: number;
}

export interface Compiled {
  cues: Cue[];
  gates: GateMark[];
  /**
   * The score has no length of its own: every cue in it is an OPEN step
   * (a tether, hold, raise or follow without `@duration`) and there is no
   * enclosing span for them to borrow. Such a score is an annotation that
   * is simply on, and its run stands rather than ending — see Cue.standing.
   */
  open?: boolean;
}

/** where the region's frame stands — yielded, tracked, updated at step boundaries */
export interface CameraState {
  x: number;
  y: number;
  zoom: number;
}

/** a sampled flight path: points at even progress, in the sprite's own space */
export interface FlightPath {
  points: { x: number; y: number }[];
  /** what the element's x/y are at rest, to subtract for kept sprites */
  rest: { x: number; y: number };
  /** tangent-follow: degrees added on top when a number was given */
  rotate?: 'auto' | number;
}

/** one resolved thing to do to one sprite, in milliseconds from the run's start */
export interface Cue {
  /**
   * These values are BORROWED, not owned: the run removes them — motion
   * value and inline style both — when it ends or is released, so the
   * stylesheet's own declaration stands again. The crossing's color-carry
   * uses this: the solid it paints mid-flight is handed back to the real
   * alpha blend on landing.
   */
  attach?: {
    end: 'hold' | 'remove';
    exact: boolean;
    in: number;
    rate: number;
    region: string;
  };
  borrow?: boolean;
  /** camera: drive the region's frame */
  camera?: {
    /** relative move: resolved against the pose in force at cue start */
    by?: { x?: number; y?: number; zoom?: number };
    /** the frame's centre in the same final layout `origin` was measured in */
    centre?: { x: number; y: number };
    origin?: { x: number; y: number };
    steady: Sprite[];
    to: { x?: number; y?: number; zoom?: number };
  };
  /** camera3d: hand an orbit pose to the host, every frame it changes */
  camera3d?: {
    by?: boolean;
    /** smoothing window for a `through` path, seconds — see Camera3DStep */
    settle?: number;
    tension?: number;
    through?: Camera3DWaypoint[];
    to: {
      dolly?: number;
      look?: { x: number; y: number; z: number };
      pitch?: number;
      x?: number;
      y?: number;
      yaw?: number;
    };
  };
  /**
   * A 'clip' move over a participant with a crop: the window runs from one
   * size to another, pinned top-left in the participant's own box, and the
   * travel, the crop's layers and any carried face play as one platform
   * animation group on one baked clock (run.ts, startCrop)
   */
  crop?: {
    /** the participant's laid-out size: the crop's layers are this big */
    box: { height: number; width: number };
    /** the face carried inside, its scale and its fade */
    face?: {
      element: HTMLElement;
      fade: { delay: number; duration: number };
      opacity: [number, number];
      /** the solid plate under the face, and its own fade */
      plate?: {
        element: HTMLElement;
        fade: { delay: number; duration: number };
      };
      scale: [number, number];
    };
    /**
     * A close's hand-off: the flyer itself fades out over the end of its
     * flight, over the thing it goes back into, standing beneath it at
     * home, so the thing's own type, colour and corners cross in rather
     * than switching on at the landing
     */
    handOff?: { delay: number; duration: number };
    layers: HTMLElement[];
    /**
     * the participant's paint-only surface, outside the crop: it scales
     * with the window, so its edge and cast shade go with the card
     */
    surface?: HTMLElement;
    window: [
      { height: number; width: number },
      { height: number; width: number },
    ];
  };
  /** text delivery: the run splits the sprite and plays the slots inside `duration` */
  delivery?: { by: DeliveryBy; order: DeliveryOrder; stagger: number };
  /** follow: compute this sprite's values from the pass's measurements, every frame */
  derive?: {
    read: (ctx: DeriveContext) => Record<string, PropValue>;
    rest: Record<string, PropValue>;
    /** the follower's own resting box, region space, from the pass */
    restBox: Rect;
    /** each source's measured ends, with the sprite whose transform composes `now` */
    sources: { from: Rect; sprite: Sprite; to: Rect }[];
  };
  duration: number;
  /** move: travel along this sampled path instead of the straight line */
  flight?: FlightPath;
  /** hold: the values to set (and whether to keep them) */
  hold?: { fill: boolean; values: Record<string, PropValue> };
  kind: Step['kind'];
  /** an infinite-repeat tween: plays past the run's end, excluded from its length */
  loop?: boolean;
  /** perform: the semantic command the fold dispatches at this cue's time */
  perform?: { action: string; payload?: unknown; target?: string };
  /** raise: promote to the elevated layer for the window */
  raise?: { shadow: boolean };
  /** scroll: animate the sprite's scroll container to this alignment */
  scroll?: { align: 'center' | 'end' | 'start' };
  sprite: Sprite;
  /**
   * An open step in a score with no span to borrow: it holds from its start
   * until the run is cancelled or replaced, and its (infinite) duration is
   * excluded from the run's length. The standing wire, the standing raise —
   * an annotation whose lifetime is the scene's, not a step's.
   */
  standing?: boolean;
  start: number;
  /** tween / spring / move: the engine target… */
  target?: Record<string, unknown>;
  /** tether: draw between these two, every frame */
  tether?: {
    from: Sprite | null;
    /** the step's @name, forwarded so the path can be styled per wire */
    name?: string;
    path: (from: Rect, to: Rect) => string;
    to: Sprite | null;
  };
  /** …and its transition, without the delay the start supplies */
  transition?: Record<string, unknown>;
}
