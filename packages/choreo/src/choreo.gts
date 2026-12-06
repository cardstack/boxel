/**
 * <Choreo> — boxel-motion's AnimationContext for glimmer-motion: a region that
 * watches its render passes, hands each one's changeset (inserted / removed /
 * kept participants, with their bounds before and after) to the timeline
 * declared inside it, and plays that timeline on the motion-dom engine.
 *
 *   <Choreo as |c|>
 *     <div {{motion id='a' role='card'}}>…</div>
 *     <c.Sequence>
 *       <c.Tween @of={{c.removed 'card'}} @opacity={{0}} @ms={{200}} />
 *       <c.Move  @of={{c.kept 'card'}} />
 *     </c.Sequence>
 *   </Choreo>
 *
 * packages/choreo-gallery/realm/docs/choreography.md has the whole design and the legacy it descends from.
 */
import { registerDestructor } from '@ember/destroyable';
import type Owner from '@ember/owner';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { consumeTag, VOLATILE_TAG } from '@glimmer/validator';
import { modifier } from 'ember-modifier';
import {
  closestMotionConfig,
  flushPendingMounts,
  keepAsMemory,
  MotionNode,
  motionSpeed,
  postRender,
  readAnimations,
  registerBusyProbe,
  type Shown,
  snapshotOnRender,
  trackScrolls,
} from 'glimmer-motion';

import { type BeaconRef, measureBeacons } from './beacons.ts';
import Changeset from './changeset.ts';
import compile, { continuation, fadeOn } from './compile.ts';
import { carriedContext, copyAfterPaint, copyOf, freezeStats } from './copy.ts';
import {
  passesObserved,
  type PassPath,
  type PassRecord,
  reportPass,
} from './devtools.ts';
import { currentBarrier } from './far.ts';
import {
  hold,
  isHeld,
  join as joinPass,
  leave as leavePass,
  letGo as releaseScrollHold,
  type Pass,
  setBeforeMeasure,
  setPassScheduler,
} from './far.ts';
import { GESTURE, type GestureRef, trackGestures } from './gesture.ts';
import { correctMovesForLayout } from './layout-probe.ts';
import {
  boundsOf as bounds,
  isRendered,
  measure,
  type Snapshot,
} from './measure.ts';
import { MORPH } from './morph.ts';
import {
  pressSpace,
  type PressSpec,
  RETURN_ADDRESS,
  type ReturnRef,
  solidOf,
  takeFace,
  takePress,
  takeStill,
  trackPresses,
  visibleRect,
} from './press.ts';
import {
  type ChoreoHost,
  type ChoreoProvider,
  setChoreoHost,
} from './registry.ts';
import {
  type ChoreoRun,
  execute,
  type LoopPhases,
  readOrigins,
  releaseStale,
} from './run.ts';
import { mayPair, type Scope, scopeOf } from './scope.ts';
import { type MeasureSpace, within } from './space.ts';
import {
  CARRIED,
  declaredOrder,
  type Depth,
  depthOf,
  partOf,
  restack,
  stackOf,
  sublayerOf,
} from './stack.ts';
import {
  Aim,
  Attach,
  Camera,
  Camera3D,
  Claim,
  collect,
  Crossing,
  Follow,
  Frame,
  Gate,
  Hold,
  Move,
  Pan,
  Parallel,
  Perform,
  Raise,
  Scroll,
  Sequence,
  SlowZoom,
  Spring,
  Tether,
  Tween,
  Wait,
} from './steps.gts';
import type {
  Bounds,
  Camera3DFlight,
  Camera3DState,
  CameraState,
  ChoreoNode,
  Cue,
  PerformCommand,
  Query,
  Rect,
  Sprite,
  SpriteType,
  TimelineNode,
} from './types.ts';

/** `{{c.kept 'card'}}` narrows by role; bare `{{c.kept}}` is handed over uncalled, so the function is a Query too */
type Selector = ((role?: string) => Query) & Query;
/** the values that carry a sprite through space: what a move writes */
const MOVED_KEYS = new Set([
  'height',
  'scale',
  'scaleX',
  'scaleY',
  'transform',
  'width',
  'x',
  'y',
]);

/**
 * A participant inside another that moves in the same pass rides it, as
 * one unit (ADR 018 §1.4): its own move is only how it moved within that
 * ancestor, the two measured at the same instant, never its page delta,
 * which already holds the ancestor's. Without this a nested participant
 * flies the ancestor's move a second time inside it, and a pass replayed
 * mid-flight measures that doubled move and feeds it back, so a card's
 * face runs away across the page. Inside an arrival, which has no box of
 * its own before, a nested participant only arrives with it.
 */
function rideAncestors(
  sprites: Sprite[],
  carriers: ReadonlySet<Sprite>,
): boolean {
  // only what the score actually moves carries anything: an ancestor whose
  // box changed but that nothing moves (a pane's presence layer, which only
  // fades) leaves what is in it its own flight (a frame in from its edge)
  const moving = sprites.filter((a) => carriers.has(a));
  if (!moving.length) {
    return false;
  }
  // every rewrite is decided on the boxes as measured, before any changes
  const rides: [Sprite, Bounds][] = [];
  for (const s of sprites) {
    if (s.type !== 'kept' || !s.initial || !s.final) {
      continue;
    }
    let ancestor: Sprite | undefined;
    for (const a of moving) {
      if (
        a !== s &&
        a.element !== s.element &&
        a.element.contains(s.element) &&
        (!ancestor || ancestor.element.contains(a.element))
      ) {
        ancestor = a;
      }
    }
    if (!ancestor?.final) {
      continue;
    }
    const a0 = ancestor.initial?.page;
    const a1 = ancestor.final.page;
    // within an arrival flying in, it had no place of its own: it moved
    // not at all
    const rx = a0 ? s.final.page.x - a1.x - (s.initial.page.x - a0.x) : 0;
    const ry = a0 ? s.final.page.y - a1.y - (s.initial.page.y - a0.y) : 0;
    // where it stands now, less only its own move within the ancestor, at
    // the size it had
    const at = (r: Rect, was: Rect): Rect => ({
      height: was.height,
      width: was.width,
      x: r.x - rx,
      y: r.y - ry,
    });
    rides.push([
      s,
      {
        ...s.initial,
        context: at(s.final.context, s.initial.context),
        page: at(s.final.page, s.initial.page),
        parent: at(s.final.parent, s.initial.parent),
      },
    ]);
  }
  // a participant that already moves only within its ancestor is left be
  const changed = rides.filter(
    ([s, initial]) =>
      Math.abs(initial.page.x - s.initial!.page.x) > 0.5 ||
      Math.abs(initial.page.y - s.initial!.page.y) > 0.5,
  );
  for (const [s, initial] of changed) {
    s.initial = initial;
    s.delta = {
      height: s.final!.page.height - initial.page.height,
      width: s.final!.page.width - initial.page.width,
      x: s.final!.page.x - initial.page.x,
      y: s.final!.page.y - initial.page.y,
    };
  }
  return changed.length > 0;
}

/** the attribute a participant declares its state on (`Sprite.state`) */
const STATE = 'data-choreo-state';

/** a sprite's state change, or none */
function stateChange(from: string | null, to: string | null): Sprite['state'] {
  return from === to ? undefined : { from, to };
}

/** a leaver's lift, read before it is written (see planOrphan) */
interface OrphanPlan {
  /** writes the styles its place gave it onto it (carriedContext) */
  context: () => void;
  height: number;
  host: HTMLElement;
  left: number;
  /**
   * what lingers in it as it fades (`data-choreo-lingers`), each stood where
   * it was inside it: everything else it holds goes at once
   */
  lingering?: { box: Rect; el: HTMLElement }[];
  seat?: { height: number; width: number };
  sprite: Sprite;
  top: number;
  width: number;
}

/**
 * The participants a compiled score moves through space: a move, a sampled
 * flight, a crop flight, or a tween of position or scale
 */
function carriersOf(cues: Cue[]): Set<Sprite> {
  const geometric = (target: Cue['target']) =>
    Boolean(
      target &&
      ['x', 'y', 'scale', 'scaleX', 'scaleY'].some((k) => k in target),
    );
  return new Set(
    cues
      .filter(
        (c) =>
          c.kind === 'move' ||
          c.flight !== undefined ||
          c.crop !== undefined ||
          ((c.kind === 'tween' || c.kind === 'spring') && geometric(c.target)),
      )
      .map((c) => c.sprite),
  );
}

/** a card's still, and its header's two faces, while they stand for it */
interface StillHeld {
  header?: { fresh: ChoreoNode; old: ChoreoNode };
  still: ChoreoNode;
}
const selector = (type?: Query['type']): Selector =>
  Object.assign(
    (role?: string): Query => (role === undefined ? { type } : { role, type }),
    { type },
  );

/** what the region yields: the step components and the sprite queries */
export interface ChoreoContext {
  Aim: typeof Aim;
  Attach: typeof Attach;
  Camera: typeof Camera;
  Camera3D: typeof Camera3D;
  /** take sprites from the generic steps beside it, and play nothing */
  Claim: typeof Claim;
  Crossing: typeof Crossing;
  Follow: typeof Follow;
  Frame: typeof Frame;
  Gate: typeof Gate;
  Hold: typeof Hold;
  Move: typeof Move;
  Pan: typeof Pan;
  Parallel: typeof Parallel;
  Perform: typeof Perform;
  Raise: typeof Raise;
  Scroll: typeof Scroll;
  Sequence: typeof Sequence;
  SlowZoom: typeof SlowZoom;
  Spring: typeof Spring;
  Tether: typeof Tether;
  Tween: typeof Tween;
  Wait: typeof Wait;
  /** open the gate the run is parked at; template-stable, because gates are wired in templates */
  advance: () => void;
  all: Selector;
  /** `c.arriving` — an arrival with nothing on screen it came out of */
  arriving: Selector;
  /** `{{c.beacon 'trash'}}` — a named box to borrow, for Move's @from / @to */
  beacon: (name: string) => BeaconRef;
  /**
   * Where the region's frame stands — tracked, updated when a camera step
   * lands or cancels, deliberately not per frame (§9): app logic may derive
   * from it (the zoom-threshold transmute) without a feedback loop.
   */
  readonly camera: CameraState;
  /** the removed half an arriving element claimed — orphaned, ready to cross-fade */
  counterpart: Selector;
  /** `c.departing` — a leaver with nowhere to go back into */
  departing: Selector;
  /** the live drag as geometry: its pose as a box, its velocity into springs */
  gesture: GestureRef;
  id: (id: string) => Query;
  inserted: Selector;
  kept: Selector;
  moved: Selector;
  /** narrow any query to sprites a viewport can actually see (§4.7) */
  onstage: (query: Query) => Query;
  /** `c.opening` — an arrival that opens out of the thing pressed */
  opening: Selector;
  /** kept only because it claimed a leaver's identity: the receiving half of a counterpart or far match */
  received: Selector;
  removed: Selector;
  /**
   * `{{c.returnAddress}}` — the thing a press opened a sprite out of: an
   * opening sprite's start, for Move's @from, and a returning one's way
   * home, for its @to
   */
  returnAddress: ReturnRef;
  /** removed, with a return address: what it came out of is still there */
  returning: Selector;
  role: (role: string) => Query;
  /** the current pass's run, as a value you can hold — null between passes (§4.6) */
  readonly run: ChoreoRun | null;
  still: Selector;
}

function contextFor(region: Choreo): ChoreoContext {
  return {
    Aim,
    Attach,
    Camera,
    Camera3D,
    Claim,
    Crossing,
    Follow,
    Frame,
    Gate,
    Hold,
    Move,
    Pan,
    Parallel,
    Perform,
    Raise,
    Scroll,
    Sequence,
    SlowZoom,
    Spring,
    Tether,
    Tween,
    Wait,
    advance: () => region.run?.advance(),
    all: selector(),
    beacon: (beacon) => ({ beacon }),
    gesture: GESTURE,
    counterpart: selector('counterpart'),
    id: (id) => ({ id }),
    inserted: selector('inserted'),
    kept: selector('kept'),
    moved: selector('moved'),
    onstage: (query) => ({ ...query, onstage: true }),
    received: selector('received'),
    removed: selector('removed'),
    returnAddress: RETURN_ADDRESS,
    returning: selector('returning'),
    departing: selector('departing'),
    opening: selector('opening'),
    arriving: selector('arriving'),
    role: (role) => ({ role }),
    get camera() {
      return region.cameraState;
    },
    get run() {
      return region.run ?? null;
    },
    still: selector('still'),
  };
}

interface Signature {
  Args: {
    /**
     * WHERE THE SHOT STANDS BEFORE THE FIRST RUN. A `@through` spline
     * prepends the pose in force, and with no prior run that pose is the
     * default rig — dolly 1, yaw 0 — somewhere no film ever authored. A
     * host that hard-opens on a known pose (it seated its own scene there
     * before the score existed) declares it here, and the first segment
     * starts from the shot instead of travelling to it. Read once, before
     * the first run; after that the pose in force is the run's own.
     */
    camera3dFrom?: Camera3DState;
    /** outline the region and its participants; console.table each run */
    debug?: boolean;
    /**
     * The scene's depth, back to front (ADR 014 §1.4): declared by the
     * orchestration that plays it, and the only source of every z-index the
     * region writes. Absent, `DEFAULT_DEPTH`
     */
    depth?: Depth;
    /**
     * Freeze what is inside this region for the span of each run: `@quiet`,
     * and more. Every animation inside that is running when the run starts
     * pauses, and so does every CSS animation or transition that starts
     * while it flies; each region nested inside sits its passes out (as
     * `@idle` does), its own run paused where it stands, and a nested pass
     * measured with the crossing lands at rest; media inside pauses. All of
     * it is given back together when the run that survives lands. What a
     * card does inside a stack waits while the stack moves it.
     */
    freeze?: boolean;
    id?: string;
    /**
     * Sit this region out of render passes: while true it takes no snapshot
     * and joins no barrier, so it plays nothing and costs nothing, and its
     * participants stay registered and its block stays rendered. A page with
     * many regions of which few can change at once (a message per region in
     * a long transcript) keeps the rest idle; the pass that sets it back to
     * false is the first one the region watches again.
     */
    idle?: boolean;
    /**
     * Wire only what can be seen: the region measures and animates only the
     * participants inside its scroller's view, or close enough to it
     * (`@inViewMargin` views beyond each edge, default 1) that a move may
     * bring them on screen. The rest are left to layout: no snapshot, no
     * measuring, no motion. A participant coming within the margin is wired
     * and one leaving it unwired, and neither counts as an arrival or a
     * removal. A pass that moves something farther than the margin is a
     * jump, not a change, and lands as layout puts it: animating it would
     * fly blocks past ones that were never wired.
     */
    inView?: boolean;
    inViewMargin?: number;
    /**
     * The most animation time, in ms, one painted frame may advance: a run
     * behind a long frame slows down instead of skipping ahead, so nothing
     * jumps on a busy page. Unset, a frame advances by the time since the
     * last one (up to 40 ms).
     */
    maxFrameStep?: number;
    /**
     * A `c.Camera3D` cue moved the shot. Called every frame it changes —
     * scrubs included, since the pose is sampled from the score — with a
     * pose the host applies to whatever it is drawing with.
     */
    onCamera3D?: (state: Camera3DState) => void;
    /**
     * a `c.Camera3D` cue began while playing: its curve, for the host to
     * play as platform animations (`PlaneStack.flight`) and follow
     */
    onCamera3DFlight?: (flight: Camera3DFlight) => Animation[] | undefined;
    /**
     * The dispatcher for `<c.Perform>` commands (§C4). Called once per
     * command as the run's clock comes to include it — during forward
     * playback as the clock crosses it, after a seek that lands past it,
     * and again for the whole remaining prefix after a backward fold.
     * Dispatches are deferred past the render pass, so a command may
     * mutate tracked state freely.
     */
    onPerform?: (command: PerformCommand) => void;
    /**
     * The backward half of the fold: the clock moved to before a command
     * the host already holds. Reset every commanded state here; the run
     * re-dispatches the remaining prefix, in order, immediately after.
     */
    onPerformReset?: () => void;
    /**
     * What comes out of a press (ADR 012 §1.14): when exactly one participant
     * of this `role` arrives in a pass, just after a press inside the region
     * on something matching `source`, it came out of that thing. Its own face
     * is lifted as a skin and paired with the arrival as its counterpart, so
     * the flight that moves pairs (the crossing) carries the source's
     * face into the arrival; and the thing becomes the arrival's return
     * address, so when it leaves it can go back in (`c.returning`,
     * `{{c.returnAddress}}`).
     */
    press?: PressSpec;
    /**
     * Freeze the rest of the page for the span of each run (§4.7): when a
     * run starts, every animation in the document that is running AT THAT
     * MOMENT — and that the run itself does not own — is paused, and played
     * again when the run lands or is cancelled. The run's own animations
     * are exempt by construction: the sweep happens before they exist.
     * Pausing is not stopping — a loop resumes exactly where it was, which
     * is what makes this safe to do to work the region did not write.
     * Animations that START during the run are not caught; gating those is
     * the host's job (the crossing flag the gallery's entrances check).
     */
    quiet?: boolean;
    /**
     * Treat a subtree swap as one crossing pass (§4.7): scroll intent is
     * applied inside the pass — after the swap renders, before final bounds
     * are measured — and the tempo control's zero means no run at all. The
     * region stays router-agnostic (§9): any swap qualifies, however the
     * host caused it.
     */
    route?: boolean;
    /** where the arriving scene wants the window: the top, or wherever the thunk says */
    scroll?: 'top' | (() => number);
    /**
     * The space this region measures in, when it isn't the page: a region
     * inside one plane of a 3D stack measures as if the planes were stacked
     * flat, so its moves and far matches land exactly at any camera pose.
     * Every box the region reads is read inside `space.read`. Without it,
     * the region measures the page, as always.
     */
    space?: MeasureSpace;
  };
  Blocks: { default: [ChoreoContext] };
  Element: HTMLDivElement;
}

/**
 * The participant a press's skin stands for: a copy of the source the engine
 * made, with a motion node of its own so a run can play it like any leaver.
 * Detached when it is made, it belongs to no host: only the region holds it,
 * and dropping it releases the node.
 */
function skinNode(element: HTMLElement): ChoreoNode {
  const node = new MotionNode();
  node.update(element, {});
  flushPendingMounts();
  return node;
}

/**
 * A copy of a thing's face, for a flyer to carry inside it (`Sprite.face`):
 * laid out at the size the thing had at the press (by this pass, what the
 * press opened may already have reflowed it), pinned to the flyer's
 * top-left corner, scaled about it, and inert. It is built sharp: the
 * thing's corners and edge belong to the container it stood in, and in
 * flight the flyer's own window is its container, so a copy never brings
 * corners that would scale with it and miss the flyer's.
 */
function faceOf(
  source: HTMLElement,
  size: { height: number; width: number },
  { seenAtStart }: { seenAtStart: boolean },
): HTMLElement {
  // the thing exactly, laid out at its own size and zoomed to its box
  // (ADR 007 §1.7): copied as the pointer went down, where it could be;
  // otherwise now, or, for a face that comes in over the flight (a card
  // going back into the thing), once the flight's first frame has painted
  const face =
    takeFace(source, size) ??
    (seenAtStart ? copyOf(source, size) : copyAfterPaint(source, size));
  face.setAttribute('data-choreo-face', '');
  Object.assign(face.style, {
    borderRadius: '0',
    boxShadow: 'none',
    boxSizing: 'border-box',
    left: '0',
    margin: '0',
    pointerEvents: 'none',
    position: 'absolute',
    top: '0',
    transformOrigin: '0 0',
    // above the flyer's own content, over its plate (ADR 014 §1.4)
    zIndex: String(CARRIED.face),
  });
  if (!face.style.width) {
    face.style.width = `${size.width}px`;
    face.style.height = `${size.height}px`;
  }
  return face;
}

/**
 * The colour a thing is seen in: the deepest of it and its first few
 * levels of descendants that paints an opaque background over most of it,
 * the most specific fill (a tile inside its card container). A thing with
 * no fill of its own (a bare button, a link) is seen on what it sits on,
 * so it takes the nearest opaque background behind it: the plate must
 * always cover, or a carried face crossfades over the content it replaces.
 */
function paintOf(source: HTMLElement): string | undefined {
  const box = source.getBoundingClientRect();
  const area = box.width * box.height;
  if (!area) {
    return undefined;
  }
  let found: string | undefined;
  let level: Element[] = [source];
  for (let depth = 0; depth < 4 && level.length; depth++) {
    for (const el of level) {
      const bg = solidOf(el);
      const r = el.getBoundingClientRect();
      if (bg && r.width * r.height >= area * 0.7) {
        found = bg;
      }
    }
    level = level.flatMap((el) => [...el.children]);
  }
  for (let at = source.parentElement; !found && at; at = at.parentElement) {
    found = solidOf(at);
  }
  return found;
}

/** the solid plate under a face (`Sprite.plate`), in the thing's fill */
function plateOf(paint: string | undefined): HTMLElement | undefined {
  if (!paint) {
    return undefined;
  }
  const plate = document.createElement('div');
  plate.setAttribute('aria-hidden', 'true');
  plate.setAttribute('data-choreo-face', '');
  Object.assign(plate.style, {
    background: paint,
    inset: '0',
    pointerEvents: 'none',
    position: 'absolute',
    zIndex: String(CARRIED.plate),
  });
  return plate;
}

/**
 * A participant's paint-only surface (`data-choreo-surface`, a direct
 * child) gets a motion node of its own, made once per element and kept
 * while the element lives, so `size: 'surface'` can scale it apart from the
 * participant's content.
 */
const surfaceNodes = new WeakMap<
  HTMLElement,
  { node: ChoreoNode; radius: number }
>();

function surfaceOf(
  element: HTMLElement,
): { element: HTMLElement; node: ChoreoNode; radius: number } | undefined {
  const surface = element.querySelector<HTMLElement>(
    ':scope > [data-choreo-surface]',
  );
  if (!surface) {
    return undefined;
  }
  let known = surfaceNodes.get(surface);
  if (!known) {
    known = { node: skinNode(surface), radius: 0 };
    surfaceNodes.set(surface, known);
  }
  // read while it is on the page; a leaver keeps the corners it had
  if (surface.isConnected) {
    known.radius =
      parseFloat(getComputedStyle(surface).borderTopLeftRadius) || 0;
  }
  return { element: surface, node: known.node, radius: known.radius };
}

/**
 * A participant's crop (`data-choreo-crop`): four nested layers, its
 * direct-child chain, or none
 */
function cropOf(element: HTMLElement): HTMLElement[] | undefined {
  const layers: HTMLElement[] = [];
  let at: HTMLElement = element;
  while (layers.length < 4) {
    const next = at.querySelector<HTMLElement>(':scope > [data-choreo-crop]');
    if (!next) {
      return undefined;
    }
    layers.push(next);
    at = next;
  }
  return layers;
}

/**
 * Two live participants of one region under one id are one identity to
 * the pass: paired with each other, one painted mid-flight by the other's
 * move. Nothing breaks loudly, so the region says so, once per id.
 */
const warnedIds = new Set<string>();
function warnSharedIds(participants: Iterable<ChoreoNode>) {
  const seen = new Set<string>();
  for (const node of participants) {
    if (!node.id || !node.element?.isConnected) {
      continue;
    }
    if (seen.has(node.id) && !warnedIds.has(node.id)) {
      warnedIds.add(node.id);
      console.warn(
        `choreo: two participants share the id '${node.id}' in one region; they will be paired as one`,
      );
    }
    seen.add(node.id);
  }
}

let debugStyle: HTMLStyleElement | undefined;

/**
 * A fingerprint of the collected timeline tree, for telling an EDIT from
 * noise while a run's own orphans are aloft. Mid-flight, compiled cues are
 * value-laden (every re-measure shifts them), so sameScore cannot answer
 * "did the author change the timeline?" — but the tree can: it is template
 * state, identical under noise, different under any real edit. Functions
 * (property sources) print by identity: a fresh function is a change we
 * cannot disprove, and recompiling is the safe answer.
 */
const fnIds = new WeakMap<object, number>();
let nextFnId = 0;
/**
 * A timeline's shape: its print with every function the same. Selectors
 * and property functions are fresh closures on every render, so the print
 * changes on a render that edited nothing; an edit still changes this
 */
function treeShape(tree: unknown): string {
  return JSON.stringify(tree, (_key, value: unknown) =>
    typeof value === 'function' ? 'fn' : value,
  );
}

function treePrint(tree: unknown): string {
  return JSON.stringify(tree, (_key, value: unknown) => {
    if (typeof value === 'function') {
      let id = fnIds.get(value);
      if (id === undefined) {
        fnIds.set(value, (id = ++nextFnId));
      }
      return `fn#${id}`;
    }
    return value;
  });
}

/**
 * The color the page actually shows behind this region — the nearest
 * ancestor (the region itself included) wearing a background with any
 * alpha at all. What a crossing blends a semi-transparent skin against
 * when it turns opacity into an actual color (§4.7). Undefined when the
 * whole chain is transparent; the crossfade then stays a plain dissolve.
 */
function groundOf(root: Element): string | undefined {
  let el: Element | null = root;
  while (el) {
    const bg = getComputedStyle(el).backgroundColor;
    if (bg && bg !== 'transparent' && !/rgba\([^)]*,\s*0\)$/.test(bg)) {
      return bg;
    }
    el = el.parentElement;
  }
  return undefined;
}

/**
 * Whether motion is reduced for a region, by the MotionConfig it sits in:
 * `'user'` (glimmer-motion's default) follows `prefers-reduced-motion`,
 * `'always'` and `'never'` decide outright. Read as each run begins, so a
 * preference changed mid-session holds from the next pass.
 */
function reducesMotion(root: Element): boolean {
  const policy = closestMotionConfig(root).reducedMotion ?? 'user';
  if (policy !== 'user') {
    return policy === 'always';
  }
  return (
    typeof matchMedia === 'function' &&
    matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/**
 * The barrier books one post-render callback for every region taking part in a
 * pass. `joinPass(this)` is where the region's PassHost contract (measurePass /
 * planPass) is type-checked — it is not on the class, because a `.gts` class
 * header cannot carry two `implements` clauses through the build.
 */
/** whether an element scrolls its content on either axis */
function scrolls(el: Element): boolean {
  const { overflowX, overflowY } = getComputedStyle(el);
  return [overflowX, overflowY].some(
    (o) => o === 'auto' || o === 'scroll' || o === 'overlay',
  );
}

/**
 * The nearest ancestor that scrolls vertically: what `@inView` calls the view.
 * Stops at a `position: fixed` boundary (which does not move with the document
 * scroller) and returns `'fixed'` so `scroller()` knows not to fall back to
 * `document.scrollingElement`.
 */
function scrollerOf(el: Element): HTMLElement | 'fixed' | null {
  for (let p: Element | null = el; p; p = p.parentElement) {
    const cs = getComputedStyle(p);
    if (p !== el) {
      // while <html> lets its overflow show, <body>'s overflow is the
      // viewport's: <body> never scrolls, the document does
      if (
        p !== document.body ||
        getComputedStyle(document.documentElement).overflowY !== 'visible'
      ) {
        const overflow = cs.overflowY;
        if (
          overflow === 'auto' ||
          overflow === 'scroll' ||
          overflow === 'overlay'
        ) {
          return p as HTMLElement;
        }
      }
    }
    if (cs.position === 'fixed') {
      return 'fixed';
    }
  }
  return null;
}

setPassScheduler((run) => postRender(run));
setBeforeMeasure(() => flushPendingMounts());

/** every region mounted, so a freezing one can find those inside it */
const regions = new Set<Choreo>();
/** the regions a render's first region snapshotted ahead, until the render ends */
let snapshotBatch: Set<Choreo> | null = null;

export class Choreo extends Component<Signature> implements ChoreoHost {
  private element?: HTMLDivElement;
  private orphanLayer?: HTMLDivElement;
  private raisedLayer?: HTMLDivElement;
  private tetherLayer?: SVGSVGElement;
  /** tracked mirror of the frame's resting state — see ChoreoContext.camera */
  @tracked cameraState: CameraState = { x: 0, y: 0, zoom: 1 };
  /**
   * The same state, untracked, for the pass pipeline itself. A pass runs
   * inside computations that must not CONSUME the tracked mirror — a pass
   * that read it would be invalidated by the very landing it causes, and
   * the region would render forever.
   */
  /** where a c.Camera3D left the shot, carried between runs — seeded by
   *  `@camera3dFrom` when the host knows its own opening pose */
  private resting3d: Camera3DState = this.args.camera3dFrom
    ? { ...this.args.camera3dFrom }
    : {
        dolly: 1,
        pitch: 0,
        x: 0,
        y: 0,
        yaw: 0,
      };
  private restingCamera: CameraState = { x: 0, y: 0, zoom: 1 };
  private participants = new Set<ChoreoNode>();
  /** registered since the last pass */
  private arrived = new Set<ChoreoNode>();
  /** destroyed before the pass that removed them has been processed */
  private claimed = new Set<ChoreoNode>();
  /** removed participants this region is keeping alive in its orphan layer */
  /** every beacon name this region's score has read, so a pass measures
   *  those beacons and not the whole page's */
  readonly beaconNames = new Set<string>();
  private orphans = new Set<ChoreoNode>();
  /** participants whose Presence is letting them go: removed once, not on every pass while they leave */
  private leaving = new Set<ChoreoNode>();
  private snapshots = new Map<ChoreoNode, Snapshot>();
  /** the stylesheet animations the region showed before the render, for the memories of what it removes */
  private shownAnimations: Shown['animations'] = new Map();
  /** every scroll offset inside the region, kept as it scrolls: a removed element has lost its own */
  private scrolls?: Shown['scrolls'];
  /** participants with no layout box before this pass (display: none) */
  private unrendered = new Set<ChoreoNode>();
  /** the whole region had no layout box before this pass (hidden by an ancestor) */
  private covered = false;
  /** where the run stopped by a cover had its loops: the next run carries them on */
  private coveredLoops?: LoopPhases;
  /**
   * The participants that stood inside something the run was flying when
   * this pass's snapshot was taken: a leaver among them left from inside
   * the flight (see rideKeep), which cannot be asked of it once detached
   */
  private withinFlyer = new Set<ChoreoNode>();
  /**
   * Each participant's crop scope (`data-choreo-clip`), read before the
   * render removes anything: a leaver stays inside the scope it left, so
   * the scope still crops it and it stacks among what it left (ADR 014)
   */
  private clipScopes = new Map<ChoreoNode, HTMLElement>();
  /**
   * The scope each participant stands in, as of when it mounted or the last
   * pass settled (ADR 018). A leaver pairs as what it was: read at the
   * snapshot instead, a scope an ancestor renamed in the same render (the
   * snapshot is taken mid-render, after the ancestors) would already be
   * the new one
   */
  private scopes = new WeakMap<ChoreoNode, Scope | undefined>();

  /** record the scope `node` stands in now, as it mounts */
  private standIn(node: ChoreoNode) {
    if (node.element) {
      this.scopes.set(node, scopeOf(node.element));
    }
  }
  /** where each orphan was locked: the orphan layer, or its crop scope */
  private liftedInto = new Map<ChoreoNode, HTMLElement>();
  private rootSnapshot?: DOMRect;
  private passPending = false;
  private rendered = false;
  run?: ChoreoRun;
  private context = contextFor(this);
  /** the last changeset this region built — read it from a property function or a test */
  changeset?: Changeset;

  constructor(owner: Owner, args: Signature['Args']) {
    super(owner, args);
    trackGestures();
    trackPresses();
    regions.add(this);
    // what `animationsSettled()` waits for: a pass announced but not yet run,
    // or a timeline still playing. Orphans are deliberately not counted — a
    // leaver stranded in the layer is a bug, and a probe that reported it
    // would turn every one of those into a timeout instead of a failed
    // assertion with a name on it.
    const stopProbe = registerBusyProbe(() => {
      if (this.passPending) {
        return `<Choreo${this.args.id ? ` ${this.args.id}` : ''}> pass pending`;
      }
      // parked is a still and STANDING is an annotation that is simply on
      // (a score of nothing but open steps never ends): both are settled,
      // and a probe that called either one "in flight" would turn every
      // wire the page leaves up into a suite-wide timeout
      if (
        this.run &&
        !this.run.isDone() &&
        !this.run.parked &&
        !this.run.standing
      ) {
        return `<Choreo${this.args.id ? ` ${this.args.id}` : ''}> run in flight`;
      }
      // the clock can end before a text delivery has given its sprite's
      // text back; until it has, stand-in spans are still in the DOM
      if (this.run?.delivering) {
        return `<Choreo${this.args.id ? ` ${this.args.id}` : ''}> delivery in flight`;
      }
      return false;
    });
    registerDestructor(this, () => {
      stopProbe();
      leavePass(this);
      this.run?.cancel();
      this.run = undefined;
      this.dropFaces();
      // a quiet region must not take its pause to the grave
      this.unquiet();
      this.thaw();
      regions.delete(this);
      this.viewObserver?.disconnect();
      this.snapshots.clear();
      this.unrendered.clear();
      this.coveredLoops = undefined;
      for (const node of [...this.orphans, ...this.claimed]) {
        this.drop(node);
      }
    });
  }

  /* ---- ChoreoHost ---- */

  /** SPIKE (Lane): providers from outside the markup, appended to every collected tree */
  private contributors = new Set<ChoreoProvider>();
  contribute(provider: ChoreoProvider) {
    this.contributors.add(provider);
    return () => {
      this.contributors.delete(provider);
    };
  }
  /** the run an attachment drives: the one playing or holding, none between runs */
  currentRun(): ChoreoRun | null {
    return this.run ?? null;
  }
  /** the region's own steps in document order, then whatever was contributed from outside */
  private collectTree(root: Element): TimelineNode[] {
    const tree = collect(root);
    for (const provider of this.contributors) {
      tree.push(provider.node());
    }
    return tree;
  }
  register(node: ChoreoNode) {
    this.participants.add(node);
    this.standIn(node);
    this.arrived.add(node);
    this.watchView(node);
    if (this.args.debug && node.element) {
      (node.element as HTMLElement).style.outline = '1px dotted #16a34a';
      // the seam lints (§5.3): inside a region the timeline is the only
      // animation authority, and Presence double-retains participants
      if (node.ownAnimation) {
        console.warn(
          `choreo: participant '${node.id ?? node.role}' carries its own ` +
            'animate/exit/initial — a second scheduler beside the timeline',
        );
      }
      if (node.presenceManaged) {
        console.warn(
          `choreo: participant '${node.id ?? node.role}' is inside a ` +
            '<Presence> — the region already retains its own leavers',
        );
      }
    }
    return () => {
      // a destroyed participant may still be claimed (below); the sets that decide that survive until drop()
      this.participants.delete(node);
      this.arrived.delete(node);
      this.unwatchView(node);
    };
  }

  /** sat out a pass since the last one it watched (`@idle`) */
  private slept = false;

  /* ---- @inView: what is wired ---- */

  /** participants inside the view or its margin, as the observer last saw them */
  private nearView = new Set<ChoreoNode>();
  /** what the last pass animated: kept wired until a pass lets it go, so a
   *  block that leaves the margin mid-flight is not cut loose halfway */
  private flying = new Set<ChoreoNode>();
  private viewNodes = new WeakMap<Element, ChoreoNode>();
  private viewObserver?: IntersectionObserver;
  private viewRoot: HTMLElement | null = null;
  /** the `@inViewMargin` the current observer was made with */
  private viewMarginUsed?: number;

  private get viewMargin() {
    return this.args.inViewMargin ?? 1;
  }

  private watchView(node: ChoreoNode) {
    const el = node.element;
    if (!this.args.inView || !el) {
      return;
    }
    if (!this.viewObserver) {
      const s = this.element ? scrollerOf(this.element) : null;
      this.viewRoot = s === 'fixed' ? null : s;
      this.viewMarginUsed = this.viewMargin;
      this.viewObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const seen = this.viewNodes.get(entry.target);
            if (!seen) {
              continue;
            }
            if (entry.isIntersecting) {
              this.nearView.add(seen);
            } else {
              this.nearView.delete(seen);
            }
          }
        },
        {
          root: this.viewRoot,
          rootMargin: `${this.viewMargin * 100}% 0px`,
        },
      );
    }
    this.viewNodes.set(el, node);
    this.viewObserver.observe(el);
  }

  private unwatchView(node: ChoreoNode) {
    this.nearView.delete(node);
    if (node.element) {
      this.viewObserver?.unobserve(node.element);
    }
  }

  /**
   * `@inView` and `@inViewMargin` can change after participants registered:
   * switched on (or given a new margin), the region observes every current
   * participant and wires the ones already near the view now (the observer
   * reports only after the next frame); switched off, it lets the observer
   * go and wires everything again.
   */
  private syncViewWatch() {
    if (
      this.args.inView &&
      this.viewObserver &&
      this.viewMarginUsed !== this.viewMargin
    ) {
      // the observer's margin is fixed when it is made: a new margin makes a
      // new observer
      this.viewObserver.disconnect();
      this.viewObserver = undefined;
      this.nearView.clear();
    }
    if (this.args.inView && !this.viewObserver) {
      for (const node of this.participants) {
        this.watchView(node);
      }
      if (this.viewObserver) {
        const near = this.nearViewBand();
        for (const node of this.participants) {
          const r = node.element && measure(node.element)?.el;
          if (r && r.bottom >= near.top && r.top <= near.bottom) {
            this.nearView.add(node);
          }
        }
      }
    } else if (!this.args.inView && this.viewObserver) {
      this.viewObserver.disconnect();
      this.viewObserver = undefined;
      this.viewRoot = null;
      this.nearView.clear();
      this.flying.clear();
    }
  }

  /** the view and its margin, in viewport px; read once per pass */
  private nearViewBand() {
    const r = this.viewRoot
      ? this.viewRoot.getBoundingClientRect()
      : { bottom: window.innerHeight, top: 0 };
    const height = r.bottom - r.top;
    const margin = height * this.viewMargin;
    return { bottom: r.bottom + margin, margin, top: r.top - margin };
  }

  claim(node: ChoreoNode) {
    if (this.orphans.has(node)) {
      return true;
    }
    if (this.passPending) {
      // its pass has not been processed yet: decide then
      this.claimed.add(node);
      return true;
    }
    return false;
  }

  /* ---- the render pass ---- */

  /* eslint-disable ember/no-side-effects -- this getter IS the render hook: boxel-motion's render detector,
     re-evaluated on every render pass before the DOM is patched (React's getSnapshotBeforeUpdate slot) */
  get renderDetector(): undefined {
    consumeTag(VOLATILE_TAG);
    // A region is a layout boundary as well: projecting participants
    // (`layout` / `layoutId`) snapshot here too, so `{{motion layout=true}}`
    // works inside a <Choreo> without a <LayoutGroup> wrapped around it.
    snapshotOnRender();
    // inside a region whose run is freezing it, the region sits out as idle
    if (this.args.idle || (this.element && isHeld(this.element))) {
      this.slept = true;
      return undefined;
    }
    if (this.slept) {
      // what arrived while the region sat out was never watched arriving:
      // waking must not replay it. This pass's own arrivals register after
      // this, as its modifiers install.
      this.slept = false;
      this.arrived.clear();
    }
    if (!this.passPending) {
      this.passPending = true;
      this.syncViewWatch();
      if (!snapshotBatch) {
        this.snapshotAhead();
      }
      const clock = passesObserved() ? performance.now() : undefined;
      this.snapshotLayoutMs = 0;
      if (this.takenAhead) {
        this.takenAhead = false;
      } else {
        this.snapshot();
      }
      if (clock !== undefined) {
        this.passClock = {
          ms: 0,
          snapshotLayoutMs: this.snapshotLayoutMs,
          snapshotMs: performance.now() - clock,
        };
      }
      // every region announces here, while Glimmer is still rendering, so the
      // barrier knows the whole cast before anybody measures
      joinPass(this);
    }
    return undefined;
  }
  /* eslint-enable ember/no-side-effects */

  /** this region's snapshot was taken ahead, by the render's first region */
  private takenAhead = false;

  /**
   * The first region a render reaches snapshots every other region too,
   * before the render patches anything below it (ADR 019 §1.2). Glimmer
   * patches the DOM as it walks down, so a region reached later would read a
   * page its render has already changed: each such read lays the page out
   * again in the middle of the render, a layout the render then dirties and
   * the frame makes once more. Taken together, at most the first read lays
   * anything out.
   */
  private snapshotAhead() {
    const batch = new Set<Choreo>();
    snapshotBatch = batch;
    postRender(() => {
      for (const region of batch) {
        region.takenAhead = false;
      }
      if (snapshotBatch === batch) {
        snapshotBatch = null;
      }
    });
    for (const region of regions) {
      const el = region.element;
      if (
        region === this ||
        region.passPending ||
        !el ||
        region.args.idle ||
        isHeld(el)
      ) {
        continue;
      }
      region.snapshot();
      region.takenAhead = true;
      batch.add(region);
    }
  }

  /* ---- the devtools' account of a pass (ADR 015 §1.1) ---- */

  /** what this pass has cost so far, kept only while somebody listens */
  /** the snapshot's first read, when it is a layout of the page */
  private snapshotLayoutMs = 0;
  private passClock?: {
    at?: number;
    change?: PassRecord['change'];
    cost?: PassRecord['cost'];
    declined?: PassRecord['declined'];
    finishStart?: number;
    firstReadLayoutMs?: number;
    inFlight?: boolean;
    layoutMs?: number;
    measureMs?: number;
    ms: number;
    snapshotLayoutMs: number;
    snapshotMs: number;
  };
  /** the path the pass in hand took, set where it is decided */
  private passPath?: PassPath;
  /** the timeline tree this pass collected, handed from the measure to the finish */
  private passTree?: TimelineNode[];
  private passReplaced = false;

  /** the pass is decided: tell whoever listens, and forget it */
  private reportPassTaken(path: PassPath) {
    const clock = this.passClock;
    this.passClock = undefined;
    this.passPath = undefined;
    const replaced = this.passReplaced;
    this.passReplaced = false;
    if (!clock || clock.at === undefined || !this.element) {
      return;
    }
    const record: PassRecord = {
      at: clock.at,
      barrier: currentBarrier(),
      change: clock.change,
      cost: clock.cost,
      declined: clock.declined,
      inFlight: clock.inFlight ?? false,
      firstReadLayoutMs: clock.firstReadLayoutMs,
      ms: clock.ms,
      path,
      region: this.element,
      replaced,
      snapshotLayoutMs: clock.snapshotLayoutMs,
      snapshotMs: clock.snapshotMs,
    };
    reportPass(record);
  }

  private snapshot() {
    within(this.args.space, () => this.snapshotInSpace());
  }

  private snapshotInSpace() {
    this.snapshots.clear();
    this.clipScopes.clear();
    this.withinFlyer.clear();
    this.states.clear();
    this.unrendered.clear();
    this.covered = !!this.element && !isRendered(this.element);
    if (this.covered) {
      // the whole region is hidden (a buried stack card): nothing in it has
      // a box. If it is still hidden when the pass measures, the pass is
      // declined; if it is shown by then, the pass measures it then.
      return;
    }
    const firstRead = passesObserved() ? performance.now() : 0;
    this.rootSnapshot = this.element?.getBoundingClientRect();
    if (firstRead) {
      this.snapshotLayoutMs = performance.now() - firstRead;
    }
    this.shownAnimations = this.element
      ? readAnimations(this.element)
      : new Map();
    const wired = this.args.inView ? this.nearView : undefined;
    // what the run in charge flies, as it stands before this render: a
    // participant the render takes away is detached by the time the pass
    // asks where it stood (rideKeep)
    const flyers =
      this.run && !this.run.isDone()
        ? this.flyers.filter((f) => f.isConnected)
        : [];
    for (const node of this.participants) {
      const el = node.element;
      if (
        el?.isConnected &&
        !this.orphans.has(node) &&
        (!wired || wired.has(node) || this.flying.has(node))
      ) {
        const snap = measure(el);
        if (snap) {
          this.snapshots.set(node, snap);
        } else {
          this.unrendered.add(node);
        }
        this.states.set(node, el.getAttribute(STATE));
        if (flyers.some((f) => f !== el && f.contains(el))) {
          this.withinFlyer.add(node);
        }
        const scope =
          el.parentElement?.closest<HTMLElement>('[data-choreo-clip]');
        if (scope && this.element?.contains(scope)) {
          this.clipScopes.set(node, scope);
        }
      }
    }
  }

  /**
   * A pass on a region hidden by an ancestor plays nothing: arrivals were
   * never seen arriving, and leavers go now. A <Presence>-managed leaver
   * belongs to its Presence, as on any pass with nothing to play, unless
   * the run that played its exit is stopped here.
   *
   * The run in flight is stopped too. Nobody can see it, and a run left
   * going under the cover keeps its clock ticking and writing every frame
   * (a standing tether redraws its wire on each one). Its loops' phases
   * are kept, so the run that follows the cover carries them on.
   */
  private declineUnseen() {
    const run = this.run;
    if (run) {
      this.coveredLoops = run.loopPhases();
      run.cancel();
      this.run = undefined;
      this.unquiet();
    }
    this.arrived.clear();
    this.snapshots.clear();
    this.unrendered.clear();
    for (const node of [...this.claimed, ...this.orphans]) {
      this.drop(node);
    }
    for (const node of this.participants) {
      if (
        !node.isPresent &&
        (!node.presenceManaged || (run && this.leaving.has(node)))
      ) {
        // a leaver whose exit the stopped run was playing completes it now
        this.leaving.delete(node);
        node.exitComplete();
      }
    }
  }

  /** phase 1: what changed this pass, measured — nothing is played yet */
  measurePass(): Pass | undefined {
    if (this.passClock) {
      this.passClock.at = performance.now();
    } else if (passesObserved()) {
      this.passClock = {
        at: performance.now(),
        ms: 0,
        snapshotLayoutMs: 0,
        snapshotMs: 0,
      };
    }
    const clock = this.passClock;
    if (clock) {
      clock.inFlight = Boolean(this.run && !this.run.isDone());
      freezeStats.elements = 0;
      freezeStats.ms = 0;
    }
    const pass = within(this.args.space, () => this.measurePassInSpace());
    if (clock) {
      clock.ms += performance.now() - clock.at!;
    }
    if (!pass) {
      this.reportPassTaken(this.passPath ?? 'fast-keep');
    }
    return pass;
  }

  private measurePassInSpace(): Pass | undefined {
    this.passPending = false;
    const root = this.element;
    if (!root) {
      this.passPath = 'none';
      return undefined;
    }
    if (!isRendered(root)) {
      // hidden by an ancestor: none of this is seen, so none of it plays.
      // What arrived or changed meanwhile lands as layout puts it when the
      // region is shown again, as on waking (@idle).
      this.declineUnseen();
      this.passPath = 'none';
      return undefined;
    }
    if (this.covered) {
      // shown again since the snapshot: nothing moved while nobody could
      // see it, so each participant starts the pass where it now is
      this.snapshot();
    }
    // THE FAST PATH: a volatile re-pass that cannot change the run. On a
    // busy page every app render replays every region's pass, and the full
    // pipeline is destructive even when its verdict is "keep" — release
    // puts the world at rest (stopping the very animations it measures
    // around), and standing them back up once per frame IS the jitter the
    // keep exists to prevent. So a pass with no arrivals, no new leavers
    // and the same timeline tree is declined before anything is touched:
    // the run plays on, undisturbed.
    // the timeline tree is read once for the pass: the keeps print it, the
    // full pipeline compiles it
    const tree = this.collectTree(root);
    this.passTree = tree;
    if (this.passClock) {
      // the keeps' first read lays the page out, which the browser does
      // before its next paint regardless: taken here, so it is told apart
      const layoutStart = performance.now();
      root.getBoundingClientRect();
      this.passClock.firstReadLayoutMs = performance.now() - layoutStart;
    }
    if (this.fastKeep(tree)) {
      this.passPath = 'fast-keep';
      return undefined;
    }
    // THE RIDE: a pass that changed nothing but what is inside something
    // the run is flying keeps the run (ADR 018 §1.4), and it is decided
    // HERE, before the release below, because a keep decided after it is
    // not invisible: the release puts the run's world at rest, and standing
    // it back up (reassert) re-enters every in-flight animation on the
    // engine's and the platform's clocks, each re-entry a chance to paint
    // one frame wrong. A card loading its content renders ten to thirty
    // times while it opens, and that was the flicker.
    const ride = this.rideKeep(root, tree);
    if (ride) {
      return ride;
    }
    // `initial` was captured before the DOM changed, with any in-flight Move's
    // values still on the elements — that is what was on screen. `final` must
    // be the layout the stylesheet actually asks for, so put everything the
    // last run touched back to rest before measuring anything.
    const measureStart = this.passClock ? performance.now() : 0;
    const openingCrops = this.run?.openingCropRects();
    this.run?.releaseForMeasure();
    // @route: scroll is part of the move (§4.7) — the window is placed where
    // the arriving scene wants it after the swap renders and BEFORE final
    // bounds are measured, so every landing is measured where it will live
    if (this.args.route && this.arrived.size && this.snapshots.size) {
      // the hold comes off first, so @scroll reads the page as it is
      releaseScrollHold(document.scrollingElement);
      const intent = this.args.scroll ?? 'top';
      const y = intent === 'top' ? 0 : intent();
      window.scrollTo(0, y);
    }
    const before = this.rootSnapshot ?? root.getBoundingClientRect();
    const layoutStart = this.passClock ? performance.now() : 0;
    const after = root.getBoundingClientRect();
    if (this.passClock) {
      this.passClock.layoutMs = performance.now() - layoutStart;
    }
    const inserted: Sprite[] = [];
    const removed: Sprite[] = [];
    const kept: Sprite[] = [];
    const sprite = (
      node: ChoreoNode,
      type: SpriteType,
      initial?: Bounds,
      final?: Bounds,
    ): Sprite => ({
      delta:
        initial && final
          ? {
              height: final.page.height - initial.page.height,
              width: final.page.width - initial.page.width,
              x: final.page.x - initial.page.x,
              y: final.page.y - initial.page.y,
            }
          : undefined,
      element: node.element as HTMLElement,
      final,
      id: node.id,
      initial,
      node,
      role: node.role,
      state: stateChange(
        this.states.get(node) ?? null,
        type === 'removed' ? null : (node.element?.getAttribute(STATE) ?? null),
      ),
      // a leaver is in the scope it stood in before the pass (its element
      // may already be detached, or its scope's name changed); anything
      // else in the one it stands in now
      scope:
        type === 'removed'
          ? this.scopes.get(node)
          : node.element
            ? scopeOf(node.element)
            : undefined,
      type,
    });
    const near = this.args.inView ? this.nearViewBand() : undefined;
    // an arrival, or one shown again (a fold opening): it arrives where it
    // now lives. One that arrives hidden has nowhere to land yet.
    const arrive = (node: ChoreoNode, el: Element) => {
      const now = measure(el);
      if (!now) {
        return;
      }
      if (near) {
        if (now.el.bottom < near.top || now.el.top > near.bottom) {
          // it lands out of reach of the view: layout places it
          return;
        }
        // wired now: the observer reports only after the next frame
        this.nearView.add(node);
      }
      inserted.push(sprite(node, 'inserted', undefined, bounds(now, after)));
    };
    const candidates = new Set([
      ...this.participants,
      ...this.claimed,
      ...this.orphans,
    ]);
    warnSharedIds(this.participants);
    for (const node of candidates) {
      const el = node.element;
      if (!el) {
        continue;
      }
      const snap = this.snapshots.get(node);
      if (this.orphans.has(node)) {
        // still in flight from an earlier run: addressable again as removed
        const prior = this.orphanBounds.get(node);
        removed.push(sprite(node, 'removed', prior));
      } else if (this.arrived.has(node)) {
        arrive(node, el);
      } else if (!el.isConnected || this.claimed.has(node)) {
        if (this.leaving.has(node)) {
          // its Presence has let it go — we already played its exit
          this.leaving.delete(node);
          this.drop(node);
        } else if (snap) {
          removed.push(sprite(node, 'removed', bounds(snap, before)));
        } else if (this.claimed.has(node)) {
          this.drop(node);
        }
      } else if (!node.isPresent) {
        if (!this.leaving.has(node) && (snap || this.unrendered.has(node))) {
          // one that leaves while hidden has no box to fade from, but its
          // exit still has to complete
          this.leaving.add(node);
          removed.push(sprite(node, 'removed', snap && bounds(snap, before)));
        }
      } else if (this.unrendered.has(node)) {
        arrive(node, el);
      } else if (snap) {
        this.leaving.delete(node);
        const now = measure(el);
        if (now) {
          kept.push(
            sprite(node, 'kept', bounds(snap, before), bounds(now, after)),
          );
        }
        // else hidden this pass: it has no box to move to, and nothing to fade
      }
    }
    // an inserted id that matches a removed one: the new element carries the old as its counterpart
    for (const s of inserted) {
      if (s.id === null) {
        continue;
      }
      const old = removed.find(
        (r) => r.id === s.id && !r.counterpart && mayPair(r, s),
      );
      if (old) {
        old.claimed = true;
        s.counterpart = old;
        s.initial = old.initial;
        s.type = 'kept';
        s.delta = s.initial &&
          s.final && {
            height: s.final.page.height - s.initial.page.height,
            width: s.final.page.width - s.initial.page.width,
            x: s.final.page.x - s.initial.page.x,
            y: s.final.page.y - s.initial.page.y,
          };
      }
    }
    // a pass that replaces a run while a frosted skin is still closing onto
    // its receiver (a dock that makes the row beside it re-negotiate) gets
    // the skin back as a leaver: paired with its receiver again, it goes on
    // closing as glass instead of dissolving as a leaver would
    for (const s of kept) {
      if (
        s.id === null ||
        s.counterpart ||
        !s.element.hasAttribute('data-choreo-frost')
      ) {
        continue;
      }
      const old = removed.find(
        (r) =>
          r.id === s.id &&
          !r.counterpart &&
          !r.claimed &&
          r.element.hasAttribute('data-choreo-frost') &&
          r.element.closest('[data-choreo-orphans]'),
      );
      if (old) {
        old.claimed = true;
        s.counterpart = old;
      }
    }
    if (this.args.press?.still) {
      this.takeStillsInto(root, after, kept, removed, sprite);
    }
    if (this.args.press) {
      this.takePressInto(
        this.args.press,
        root,
        after,
        inserted,
        removed,
        sprite,
      );
    }
    if (openingCrops?.size) {
      for (const s of kept) {
        const info = openingCrops.get(s.node);
        if (info && !s.origin) {
          s.origin = bounds(
            { el: info.rect, paint: '', parent: after },
            after,
          );
          if (info.face) {
            s.face = sprite(skinNode(info.face), 'kept');
          }
          if (info.plate) {
            s.plate = info.plate;
          }
        }
      }
    }
    this.markReturns(removed, after, sprite);
    for (const s of [...kept, ...inserted, ...removed]) {
      if (s.type !== 'removed') {
        this.stand(s.element);
      }
      s.crop = cropOf(s.element);
      s.surface = surfaceOf(s.element);
    }
    // a jump: something moved farther than the margin, past blocks that
    // were never wired. It lands as layout puts it; what was leaving goes now.
    if (near && kept.some((s) => Math.abs(s.delta?.y ?? 0) > near.margin)) {
      for (const s of removed) {
        this.drop(s.node);
      }
      inserted.length = 0;
      kept.length = 0;
      removed.length = 0;
    }
    if (near) {
      this.flying = new Set(
        [
          ...inserted,
          ...kept.filter((s) => s.delta && (s.delta.x || s.delta.y)),
        ].map((s) => s.node),
      );
    }
    this.arrived.clear();
    this.snapshots.clear();
    this.unrendered.clear();
    const claimed = [...this.claimed];
    this.claimed.clear();
    // the barrier now pairs any id inserted here against the same id removed in
    // ANOTHER region, before planPass compiles a timeline against the result
    // what each participant stands in once this pass has settled is the
    // scope it leaves from on a later one
    for (const s of [...kept, ...inserted]) {
      this.scopes.set(s.node, s.scope);
    }
    if (this.passClock) {
      this.passClock.measureMs = performance.now() - measureStart;
    }
    return {
      after,
      claimed,
      host: this,
      inserted,
      kept,
      removed,
      root,
      rootSize: { height: root.offsetHeight, width: root.offsetWidth },
    };
  }

  /**
   * Where each arrival that came out of a press came from, by id: its
   * return address while it stands, held weakly so a source that goes away
   * takes the address with it
   */
  private returns = new Map<
    string,
    {
      at: { height: number; width: number; x: number; y: number };
      /** how to find the thing again if its element re-rendered away */
      identity?: { attribute: string; name: string; source: string };
      source: WeakRef<Element>;
    }
  >();

  /**
   * A press inside the region just opened exactly one arrival of the
   * declared role: lift a skin of the thing pressed, pair it with the
   * arrival as its counterpart (the leaving half of a crossing), and keep
   * the thing as the arrival's return address. The skin is the engine's
   * own layer, a copy: the source itself never moves.
   */
  private takePressInto(
    spec: PressSpec,
    root: HTMLElement,
    after: DOMRect,
    inserted: Sprite[],
    removed: Sprite[],
    sprite: (
      node: ChoreoNode,
      type: SpriteType,
      initial?: Bounds,
      final?: Bounds,
    ) => Sprite,
  ) {
    const arrivals = inserted.filter(
      (s) => s.type === 'inserted' && !s.counterpart && s.role === spec.role,
    );
    if (arrivals.length !== 1) {
      return;
    }
    const arrival = arrivals[0]!;
    const pressed = takePress(root, spec.source, spec.identity);
    const source = pressed?.element as HTMLElement | undefined;
    if (
      !pressed ||
      !source ||
      !arrival.id ||
      arrival.element.contains(source)
    ) {
      return;
    }
    // the source as it was pressed: by this pass, what it opened may have
    // already moved it (the card it is on stepping back into a stack)
    const now = measure(source);
    if (!now && !pressed.box) {
      // no box, and none read at the press: nothing to come out of
      return;
    }
    const initial = bounds(
      pressed.box
        ? { parent: pressed.box, ...now, el: pressed.box }
        : (now as Snapshot),
      after,
    );
    // the address is the thing's box as it was pressed, in the region's
    // space: it stands there again when the card it is on is back on top,
    // whatever that card's own layout is doing on the frame it comes back
    const name = spec.identity
      ? (source.closest(`[${spec.identity}]`)?.getAttribute(spec.identity) ??
        undefined)
      : undefined;
    const address = {
      at: initial.context,
      identity:
        name !== undefined && spec.identity
          ? { attribute: spec.identity, name, source: spec.source }
          : undefined,
      source: new WeakRef(source),
    };
    if (initial.page.width < 1 || initial.page.height < 1) {
      return;
    }
    if (spec.skin === false) {
      // not paired: the arrival opens out of the thing by its own steps
      // (`c.opening`, Move @from the return address), the thing's face
      // inside it, and closing, it goes back in the same way
      arrival.origin = initial;
      arrival.face = sprite(
        skinNode(faceOf(source, address.at, { seenAtStart: true })),
        'kept',
      );
      arrival.plate = plateOf(
        source.isConnected ? paintOf(source) : pressed.fill,
      );
      this.returns.set(arrival.id, address);
      return;
    }
    const skin = copyOf(source);
    const old = sprite(skinNode(skin), 'removed', initial);
    old.claimed = true;
    removed.push(old);
    arrival.counterpart = old;
    arrival.initial = initial;
    arrival.type = 'kept';
    arrival.delta = arrival.final && {
      height: arrival.final.page.height - initial.page.height,
      width: arrival.final.page.width - initial.page.width,
      x: arrival.final.page.x - initial.page.x,
      y: arrival.final.page.y - initial.page.y,
    };
    this.returns.set(arrival.id, address);
  }

  /**
   * A participant a press was on, moved and narrowed by the pass that
   * answers the press (a card covered by what it opened, stepping back into
   * its stack): the still the press took of it flies in its place, as one
   * unit, scaled and never laid out again, and the live element, already in
   * its new form, is held unseen until the landing (`raster`, compile's
   * 'settle'). The still is locked inside the participant's own layer (the
   * wrapper that declares its order), over the live element by the
   * region's depth (`within`), so it stands exactly where its card stands:
   * behind what covered it, in front of what is behind it, at its depth
   * when depth shows, and cropped as its card is. The still's header, when
   * the press declares one, travels on its own to where the new header
   * lands, crossing into a copy of it.
   */
  private takeStillsInto(
    root: HTMLElement,
    after: DOMRect,
    kept: Sprite[],
    removed: Sprite[],
    sprite: (
      node: ChoreoNode,
      type: SpriteType,
      initial?: Bounds,
      final?: Bounds,
    ) => Sprite,
  ) {
    const depth = this.depth;
    // a pass replayed while a still is in flight (every app render replays
    // the region's pass) rebuilds its sprites: the still comes back as a
    // leaver from its layer, and is paired with its card again, its header
    // with it
    for (const s of kept) {
      const held = this.stillFor.get(s.node);
      const old = held && removed.find((r) => r.node === held.still);
      if (old && !s.counterpart) {
        const stillWidth = old.initial?.page.width ?? 0;
        const targetWidth = s.final?.page.width ?? 0;
        const parts = held.header;
        const from = parts && removed.find((r) => r.node === parts.old);
        const to = parts && removed.find((r) => r.node === parts.fresh);
        if (stillWidth > targetWidth + 1 && old.initial) {
          // Carry the still's current painted box onto `s.initial` so `s`
          // stays in `c.moved` and both the still and its header crossfade
          // finish cleanly across a mid-flight re-render.
          s.initial = old.initial;
          old.claimed = true;
          old.raster = true;
          s.counterpart = old;
          if (from && to) {
            from.claimed = true;
            to.claimed = true;
            old.header = { fresh: to, old: from };
          }
        } else {
          // Still has already reached target width: drop it and its headers
          // immediately so the live buried card and header are never covered
          // by a stranded still across a mid-flight re-render.
          for (const orphan of [old, from, to]) {
            if (orphan) {
              this.drop(orphan.node);
              const idx = removed.indexOf(orphan);
              if (idx !== -1) {
                removed.splice(idx, 1);
              }
            }
          }
        }
      }
    }
    for (const s of kept) {
      const { initial, final } = s;
      if (s.counterpart || !initial || !final) {
        continue;
      }
      if (final.page.width >= initial.page.width - 0.5) {
        continue;
      }
      // A card shifting sideways into a side-by-side column at the same height
      // (e.g. 1-stack -> 2-stack split) is a responsive panel resize, not an
      // in-place bury: skip taking a still so it stays full-height live DOM.
      const cxFrom = initial.page.x + initial.page.width / 2;
      const cxTo = final.page.x + final.page.width / 2;
      if (
        Math.abs(cxTo - cxFrom) > 5 &&
        Math.abs(final.page.height - initial.page.height) < 2
      ) {
        continue;
      }
      const taken = takeStill(root, s.element);
      if (!taken) {
        continue;
      }
      const layer = s.element.closest<HTMLElement>('[data-choreo-order]');
      const home = layer && this.element?.contains(layer) ? layer : undefined;
      const lock = (el: HTMLElement, part: 'still' | 'header') => {
        el.style.zIndex = String(partOf(part, depth));
        if (part === 'header') {
          // scaled from its top left, so it moves and scales as one box
          el.style.transformOrigin = '0 0';
        }
        const node = skinNode(el);
        if (home) {
          this.lockIn.set(node, home);
        } else {
          const scope = this.clipScopes.get(s.node);
          if (scope) {
            this.clipScopes.set(node, scope);
          }
        }
        return node;
      };
      const node = lock(taken.copy, 'still');
      const old = sprite(node, 'removed', initial);
      old.claimed = true;
      old.raster = true;
      removed.push(old);
      s.counterpart = old;
      const held: StillHeld = { still: node };
      // the header: its face as it was pressed, and the new one copied
      const fresh = taken.header
        ? s.element.querySelector<HTMLElement>(taken.header.selector)
        : null;
      const freshBox = fresh ? measure(fresh) : undefined;
      if (taken.header && fresh && freshBox) {
        const was = bounds({ ...freshBox, el: taken.header.box }, after);
        const now = bounds(freshBox, after);
        const from = sprite(lock(taken.header.copy, 'header'), 'removed', was);
        // the new face comes in over the flight's later part, so its copy
        // is frozen after the flight's first frame has painted
        const to = sprite(
          lock(copyAfterPaint(fresh), 'header'),
          'removed',
          now,
        );
        from.claimed = true;
        to.claimed = true;
        removed.push(from, to);
        old.header = { fresh: to, old: from };
        held.header = { fresh: to.node, old: from.node };
      }
      this.stillFor.set(s.node, held);
      return;
    }
  }

  /** the region's declared depth, checked (ADR 014 §1.4) */
  private get depth(): Depth {
    return depthOf(this.args.depth);
  }

  /**
   * What a lifted thing is locked in instead of the region's layer or its
   * crop scope's: a still, and its header's two faces, in the layer of the
   * participant they stand for
   */
  private lockIn = new Map<ChoreoNode, HTMLElement>();

  /** the still each card steps back as, by the card's node, until the still is dropped */
  private stillFor = new Map<ChoreoNode, StillHeld>();

  /**
   * A leaver that came out of a press goes back in, when the thing it came
   * out of is still there to receive it: the box that thing had when it was
   * pressed, placed against the region as it stands now, is the leaver's
   * `home`. Read once; the address is spent either way.
   */
  private markReturns(
    removed: Sprite[],
    after: DOMRect,
    sprite: (node: ChoreoNode, type: SpriteType) => Sprite,
  ) {
    for (const s of removed) {
      if (!s.id || s.claimed || s.sent) {
        continue;
      }
      const address = this.returns.get(s.id);
      this.returns.delete(s.id);
      if (!address) {
        continue;
      }
      // the thing itself, or, if its element re-rendered away, the thing of
      // the same name in the region, never one inside the leaver
      let thing = address.source.deref() as HTMLElement | undefined;
      if (!thing?.isConnected && address.identity && this.element) {
        const { attribute, name, source } = address.identity;
        const candidates = [
          ...this.element.querySelectorAll<HTMLElement>(source),
        ].filter(
          (el) =>
            el.closest(`[${attribute}]`)?.getAttribute(attribute) === name &&
            !s.element.contains(el) &&
            !el.closest('[data-choreo-orphan], [data-choreo-orphans]'),
        );
        // the element that carries the name itself, over one inside it
        thing =
          candidates.find((el) => el.getAttribute(attribute) === name) ??
          candidates[0];
      }
      if (!thing?.isConnected) {
        continue;
      }
      const { at } = address;
      const rawLive = thing.getBoundingClientRect();
      let live: DOMRect | null = rawLive;
      if (rawLive.width >= 1 && rawLive.height >= 1) {
        live = visibleRect(thing, this.element, rawLive);
        // If the tile is now completely scrolled out of its scroll container,
        // skip the return flight so the card departs cleanly instead of flying
        // to an off-screen location.
        if (!live) {
          continue;
        }
      }
      const targetRect =
        live && live.width >= 1 && live.height >= 1
          ? live
          : new DOMRect(after.x + at.x, after.y + at.y, at.width, at.height);
      const liveAt = {
        height: targetRect.height,
        width: targetRect.width,
        x: targetRect.x - after.x,
        y: targetRect.y - after.y,
      };
      s.home = bounds(
        {
          el: targetRect,
          paint: '',
          parent: after,
        },
        after,
      );
      s.face = sprite(
        skinNode(faceOf(thing, liveAt, { seenAtStart: false })),
        'kept',
      );
      s.plate = plateOf(paintOf(thing));
    }
  }

  private cachedScroller?: HTMLElement | null;
  private cachedScrollerFor?: Element;

  /**
   * the scroller whose scroll height the barrier holds while this region
   * measures: the nearest scrolling ancestor, or the document when there is
   * none
   */
  scroller(): HTMLElement | null {
    if (!this.element) {
      return null;
    }
    if (
      this.cachedScrollerFor === this.element &&
      this.cachedScroller !== undefined &&
      (this.cachedScroller === null || this.cachedScroller.isConnected)
    ) {
      return this.cachedScroller;
    }
    const s = scrollerOf(this.element);
    const found =
      s === 'fixed'
        ? null
        : (s ?? (document.scrollingElement as HTMLElement | null));
    this.cachedScrollerFor = this.element;
    this.cachedScroller = found;
    return found;
  }

  /**
   * phase 3: identities are settled — compile this region's timeline and
   * read everything its run starts from, writing nothing; the writes come
   * back as the play, which the barrier calls once every region has read.
   * A region that read after another's writes laid the page out again.
   */
  planPass(pass: Pass): () => void {
    const clock = this.passClock;
    const start = clock ? performance.now() : 0;
    if (clock) {
      clock.finishStart = start;
    }
    const play = within(this.args.space, () => this.planPassInSpace(pass));
    if (clock) {
      clock.ms += performance.now() - start;
    }
    return () => {
      const playStart = clock ? performance.now() : 0;
      this.ride(pass);
      within(this.args.space, play);
      if (clock) {
        clock.ms += performance.now() - playStart;
        if (clock.cost) {
          clock.cost.tailMs =
            clock.ms -
            clock.cost.measureMs -
            clock.cost.prepareMs -
            clock.cost.compileMs -
            clock.cost.executeMs -
            clock.cost.restyleMs;
        }
      }
      this.reportPassTaken(this.passPath ?? 'played');
    };
  }

  /**
   * A thing received this pass, from a region on a plane on its way down
   * (the hand), rides that plane down to its own depth (ADR 014 §1.7);
   * something merely inserted meanwhile does not. Run once identities are
   * matched, since only then is a receiver known.
   */
  private ride(pass: Pass) {
    for (const s of [...pass.kept, ...pass.inserted]) {
      if (!s.counterpart) {
        continue;
      }
      const rider = s.element.closest<HTMLElement>('[data-choreo-rides]');
      const rides = rider?.getAttribute('data-choreo-rides');
      if (rider && rides && this.element?.contains(rider)) {
        this.args.space?.ride?.(rider, rides);
      }
    }
  }

  private planPassInSpace(pass: Pass): () => void {
    const { claimed, inserted, kept, root } = pass;
    if (pass.ride) {
      this.passPath = 'ride-keep';
      // the run flies on, untouched (rideKeep): its leavers left inside a
      // flyer, received elsewhere or not, and what arrived in one rides it
      return () => {
        for (const node of claimed) {
          this.drop(node);
        }
        for (const s of pass.removed) {
          this.finish(s);
        }
      };
    }
    // a sprite whose identity was received by another region is not leaving:
    // the element that carries it on is already being animated over there
    const removed = pass.removed.filter((s) => !s.sent);
    const letSent = () => {
      for (const s of pass.removed) {
        if (s.sent) {
          this.finish(s);
        }
      }
    };
    // read at the measure, before any region's finish wrote a style: a read
    // here would lay the page out again for every region that follows one
    // that played (the page's layout, forced twice a barrier)
    const after = pass.after ?? root.getBoundingClientRect();
    // The zoom every box below was measured under (§6.3) — read from the
    // PAINTED frame, never from the run's bookkeeping. While a camera cue
    // flies on WAAPI the shadow value is one rAF behind the compositor,
    // and inside a fast cue that one frame is the whole flight: fitted
    // zooms cancel the mismatch, but translate targets keep it forever,
    // and a chain of replacement passes compounds it (the reel's loop
    // seams landed every shot hundreds of pixels off, differently per
    // loop). getComputedStyle samples the same frozen timeline the rects
    // above were measured under, so zoom and boxes are one measurement.
    //
    // It is the TOTAL scale between the page and this region's local
    // space: the root's painted width over its LAYOUT width, not the
    // region's own camera alone. Those two are the same number right up
    // until something above the region is scaled, and then they are not.
    // An ancestor `transform: scale(s)` multiplies every box this pass
    // measures while the run still writes local pixels, so every flight
    // is off by exactly s — a region inside a scale(1.5) card starts its
    // flights a thousand pixels from where they belong. Reading the
    // root's own rect subsumes the camera and everything above it in one
    // measurement, taken in the same window as the boxes.
    const layoutWidth = pass.rootSize?.width ?? root.offsetWidth;
    const shadow = this.run?.camera.zoom ?? this.restingCamera.zoom;
    const painted = layoutWidth > 0 ? after.width / layoutWidth : 0;
    // …snapped to the exact bookkeeping value whenever the two agree: the
    // layout width is an integer, and letting that quantisation into the
    // divide gives two passes of the same still landings a thousandth of
    // a pixel apart. The painted value only OVERRULES the shadow when
    // they genuinely diverge — which now means "something outside is
    // scaling us" as well as "the camera is mid-cue".
    const measureZoom =
      !painted || Math.abs(painted - shadow) < 0.004 ? shadow : painted;
    const changeset = new Changeset(
      inserted.filter((s) => s.type === 'inserted'),
      removed,
      [...kept, ...inserted.filter((s) => s.type === 'kept')],
      // measured in the same window as `final`, and re-measured every pass: a
      // beacon can move without this region rendering at all
      // the beacons this score has asked for before, measured now; a name it
      // asks for the first time is measured when the step reads it (Glimmer
      // reads a step's args as it compiles, after this)
      measureBeacons(after, this.beaconNames),
      measureZoom,
      // the frame's own size in the same final layout, local pixels — the
      // camera's centre reference, so aim terms are internally consistent
      {
        height: after.height / measureZoom,
        width: after.width / measureZoom,
      },
      () => groundOf(root),
      (name) => {
        this.beaconNames.add(name);
        // read when a step asks, which can be after the play returns
        return within(
          this.args.space,
          () => measureBeacons(after, [name]).get(name) ?? null,
        );
      },
    );
    changeset.depth = this.depth;
    this.changeset = changeset;

    const firstRender = !this.rendered;
    this.rendered = true;
    // instant means instant on a crossing: no run, not a zero-length run;
    // and a MotionConfig that skips animations makes every pass instant,
    // whatever was flying landing where it rests
    const skips = closestMotionConfig(root).skipAnimations === true;
    if (skips) {
      this.run?.cancel();
      this.run = undefined;
    }
    if (skips || (this.args.route && motionSpeed() === 0)) {
      return () => {
        letSent();
        for (const node of claimed) {
          this.drop(node);
        }
        for (const s of removed) {
          this.finish(s);
        }
      };
    }
    // A pass whose changeset is all-kept still runs its timeline (§3.1):
    // the share badge, the hot wire — a Hold with a lifetime fired by an
    // event that inserts, removes and moves nothing. Steps that select
    // change (inserted / removed / moved) produce no cues on such a pass.
    const tree = firstRender ? [] : (this.passTree ?? this.collectTree(root));
    this.passTree = undefined;
    const clock = this.passClock;
    if (clock) {
      const name = (s: Sprite) =>
        `${
          s.id ??
          s.role ??
          `${s.element.tagName.toLowerCase()}.${s.element.className.toString().split(' ')[0] ?? ''}`
        }${s.delta ? `@${Math.round(s.delta.x)},${Math.round(s.delta.y)},${Math.round(s.delta.width)}x${Math.round(s.delta.height)}` : ''}`;
      const moved = changeset
        .sprites({ type: 'moved' })
        .filter(
          (s) =>
            !this.flyers.some((f) => f === s.element || f.contains(s.element)),
        );
      clock.change = {
        inserted: inserted.slice(0, 6).map(name),
        moved: moved.slice(0, 6).map(name),
        // the run's own orphans re-enter every pass as leavers on purpose
        removed: removed
          .filter((s) => !this.orphans.has(s.node))
          .slice(0, 6)
          .map(name),
      };
      clock.cost = {
        compileMs: 0,
        executeMs: 0,
        freezeMs: freezeStats.ms,
        frozenElements: freezeStats.elements,
        layoutMs: clock.layoutMs ?? 0,
        measureMs: clock.measureMs ?? 0,
        restyleMs: 0,
        prepareMs:
          clock.finishStart === undefined
            ? 0
            : performance.now() - clock.finishStart,
        tailMs: 0,
      };
    }
    const compileStart = clock ? performance.now() : 0;
    let compiled = tree.length
      ? compile(tree, changeset)
      : { cues: [], gates: [] };
    // what the score moves carries what is inside it (ADR 018 §1.4): known
    // only once it is compiled, so a nested participant is re-resolved
    // against the carriers, and the score compiled again on what changed
    if (
      tree.length &&
      rideAncestors(
        [...changeset.kept, ...changeset.inserted],
        carriersOf(compiled.cues),
      )
    ) {
      compiled = compile(tree, changeset);
    }
    if (clock?.cost) {
      clock.cost.compileMs = performance.now() - compileStart;
    }
    const cues = compiled.cues;
    // CONTINUITY (§3.1): sprites the prior run is still driving through
    // space, which this new score does not name, would be dropped to
    // rest in ONE FRAME — the whole-bay snap every conditional timeline
    // had to hand-patch with a `c.moved` twin. The changeset already
    // reads a flying sprite as kept-and-moved (its initial is the painted
    // box, by design), so the score is completed rather than overridden:
    // each gets a continuation move from where it is painted to its rest.
    // Before the empty-score bail on purpose — a timeline that un-renders
    // mid-flight compiles NOTHING, and that bail neither cancels the run
    // nor reasserts the world: the release itself was the snap. A sprite
    // that merely REFLOWED is untouched — it was never driven.
    if (this.run && !this.run.isDone()) {
      // A sprite the new score already MOVES or HOLDS in place needs no
      // continuation: its move starts from the painted box, and its hold
      // decides where it stands. One the score names only for something
      // else (a fade, a hold on opacity) still needs carrying through space,
      // or a transform the prior run was tweening (an entrance's scale)
      // would be left where the release put it.
      const scored = new Set(
        cues
          .filter(
            (c) =>
              c.flight !== undefined ||
              [
                ...Object.keys(c.target ?? {}),
                ...Object.keys(c.hold?.values ?? {}),
              ].some((key) => MOVED_KEYS.has(key)),
          )
          .map((c) => c.sprite.node),
      );
      for (const [node, transition] of this.run.midflight()) {
        if (scored.has(node)) {
          continue;
        }
        const s = changeset.kept.find((k) => k.node === node);
        if (!s) {
          continue;
        }
        const cue = continuation(s, changeset, transition);
        if (cue) {
          cues.push(cue);
        }
      }
      // the same for a tween cut short: a fade the new score does not take
      // over is carried on to its end, never left where the cancel stops it
      for (const [node, fades] of this.run.midfade()) {
        const s = changeset.kept.find((k) => k.node === node);
        if (!s) {
          continue;
        }
        const driven = new Set(
          cues
            .filter((c) => c.sprite.node === node)
            .flatMap((c) => [
              ...Object.keys(c.target ?? {}),
              ...Object.keys(c.hold?.values ?? {}),
            ]),
        );
        for (const fade of fades) {
          const to = Object.fromEntries(
            Object.entries(fade.to).filter(([key]) => !driven.has(key)),
          );
          if (Object.keys(to).length) {
            cues.push(fadeOn(s, to, fade.remaining, fade.delay));
          }
        }
      }
    }
    // a Move that animates sizes translates from where layout puts each
    // box at the flight's start sizes, not from its final box
    correctMovesForLayout(cues, measureZoom);
    // a value a new tween or spring takes over carries on from where it is
    // painted: stood back up where the measure rested it, as the run is
    // replaced (a write, so it waits for the play)
    const takesOver = (ve: unknown, key: string) =>
      cues.some(
        (c) =>
          (c.kind === 'tween' || c.kind === 'spring') &&
          c.sprite.node.visualElement === ve &&
          c.target !== undefined &&
          key in c.target,
      );
    // the keys this pass's score sets on each element, which a cut-off run
    // carries on rather than lands, and which a value an earlier fade left
    // for a state the element no longer declares is not handed back over
    const targeted = new Map<ChoreoNode, Set<string>>();
    for (const cue of cues) {
      if (!cue.target) {
        continue;
      }
      let keys = targeted.get(cue.sprite.node);
      if (!keys) {
        targeted.set(cue.sprite.node, (keys = new Set()));
      }
      for (const key in cue.target) {
        keys.add(key);
      }
    }
    // the elements whose declared state this pass changed
    const restated = [...kept, ...inserted].filter(
      (s) => s.state && s.state.from !== s.state.to,
    );
    if (!cues.length) {
      let letGo = false;
      // What the run is flying was measured standing at its rest, and the
      // score names it no more: the layout went back to where it is
      // painted (a change undone before the flight's first frame showed,
      // which a platform animation paints at its start). Left flying, the
      // run would carry it from a start that is no longer where it was,
      // to a landing it already stands on; it is let go, and the picture
      // is the rest it stands at
      if (this.run && !this.run.isDone()) {
        const driven = [...this.run.midflight().keys()];
        if (
          driven.length &&
          driven.every((node) =>
            kept.some(
              (k) =>
                k.node === node &&
                (!k.delta ||
                  (k.delta.x === 0 &&
                    k.delta.y === 0 &&
                    k.delta.width === 0 &&
                    k.delta.height === 0)),
            ),
          )
        ) {
          letGo = true;
          this.passPath = 'let-go';
        }
      }
      this.passPath ??= 'none';
      return () => {
        letSent();
        if (letGo) {
          this.run?.cancel();
        }
        releaseStale(restated, targeted);
        // nothing to play: let every leaver go now
        for (const node of claimed) {
          this.drop(node);
        }
        for (const s of removed) {
          // §5.3, from the other side of the seam: on a pass this region
          // declines to animate, a <Presence>-managed leaver still mid-exit
          // belongs to its Presence — calling exitComplete here would cut
          // that animation short. The region stands aside; when the exit
          // ends, Presence unmounts the element and it leaves for real.
          if (
            s.node.presenceManaged &&
            !s.node.isPresent &&
            s.element.isConnected &&
            !this.orphans.has(s.node)
          ) {
            this.leaving.delete(s.node);
            continue;
          }
          this.finish(s);
        }
      };
    }
    // What reaches here with a run in flight replaces it: every keep is
    // decided before the release (fastKeep, rideKeep), and a run released
    // to measure is never stood back up (ADR 019 §1.3). The replacement
    // carries the flight on (§1.5): the changeset read each flyer with its
    // painted box as its initial, and the velocities were sampled before
    // the release.
    // the removed participants the run names stay; the rest go now
    const named = new Set(cues.map((c) => c.sprite));
    for (const s of [...kept, ...inserted]) {
      if (s.counterpart && named.has(s)) {
        named.add(s.counterpart);
      }
    }
    const prior = this.run;
    const print = treePrint(tree);
    // Which camera the replacement starts from is decided by WHAT it is.
    // The same score recompiled mid-run is a re-execution of the same
    // timeline: it inherits the prior run's fold origin, so a seek's
    // reconstruction folds the score's prefix once and only once —
    // handing it the pose in force would fold every relative cue on top
    // of the pose that cue already produced, and the world doubles
    // (world-dock-test). A NEW score responds to the world as it stands:
    // it starts from the pose actually applied, which mid-flight is the
    // prior run's live shadow, not the last landed state.
    const inherited =
      prior !== undefined && !prior.isDone()
        ? print === this.scorePrint
          ? { aim: prior.initialAim, camera: prior.initialCamera }
          : { aim: prior.cameraAim, camera: prior.camera }
        : { aim: prior?.cameraAim ?? null, camera: this.restingCamera };
    // the shot carries run to run for the same reason the frame does: a
    // replacement pass must continue the move, not snap back to framing
    const shot3d =
      prior !== undefined && !prior.isDone() ? prior.camera3d : this.resting3d;
    // an ambient loop outlives its run's end, so a done run's loops are
    // still going round: the replacement carries each on from where it is
    // rather than sending it back to the top — read before cancel stops them
    const loops = prior?.loopPhases() ?? this.coveredLoops;
    this.coveredLoops = undefined;
    // a run in flight is motion on screen: its replacement carries that on
    // through its first frame rather than standing still on it — read
    // before cancel ends the run
    const continuing = prior?.inFlight ?? false;
    this.passReplaced = prior !== undefined && !prior.isDone();
    // every lift is read before anything is written (the prior run's
    // cancel, the leavers let go, the run's start): the layout the measure
    // forced is the one these read, and nothing lays the page out again
    const frame = {
      now: within(this.args.space, () => root.getBoundingClientRect()),
      size: pass.rootSize ?? {
        height: root.offsetHeight,
        width: root.offsetWidth,
      },
    };
    const lifts: (OrphanPlan | undefined)[] = removed.map((s) =>
      named.has(s) && (!s.element.isConnected || claimed.includes(s.node))
        ? this.planOrphan(s, removed, s.claimed === true, frame)
        : undefined,
    );
    // taken here, with the world released and measured and nothing yet
    // written: the resting layout this run is about to fly away from (see
    // fastKeep). Read after the run's writes and the lifts, these would
    // lay the page out a second time for the pass
    this.scorePrint = print;
    this.scoreShape = treeShape(tree);
    this.layoutPrint = this.layoutOf();
    this.flyers = [...carriersOf(cues)].map((c) => c.element);
    this.layoutAroundFlyers = this.layoutOf(this.flyers);
    this.flyerSizes = this.flyerSizesOf(this.flyers);
    // and where each cue's values stand, for the run's scrub-back origins:
    // read at the run's start, after the lifts, each read laid the page's
    // style out again
    const origins = readOrigins(compiled);
    return () => {
      letSent();
      prior?.restoreRested(takesOver);
      prior?.cancel(new Set([...named].map((s) => s.node)), targeted);
      releaseStale(restated, targeted);
      removed.forEach((s, i) => {
        const lift = lifts[i];
        if (lift) {
          this.placeOrphan(lift);
        } else if (!named.has(s)) {
          this.finish(s);
        }
      });
      // the leavers just lifted back in, read together: a lifted subtree is
      // styled afresh (a workspace's tile, 1,600 elements, ~50 ms), work
      // its first paint needs regardless, done here once, not by whichever
      // track starts first between the run's writes
      const restyleStart = clock ? performance.now() : 0;
      readOrigins(compiled, origins);
      if (clock?.cost) {
        clock.cost.restyleMs = performance.now() - restyleStart;
      }
      if (this.args.debug) {
        // the hierarchy lint (§6.3): a removed participant no step names will
        // simply vanish — the uncanny valley the deck warns about
        for (const s of removed) {
          if (!named.has(s)) {
            console.warn(
              `choreo: removed participant '${s.id ?? s.role}' is named by ` +
                'no step — it vanishes without a frame',
            );
          }
        }
        this.log(changeset, cues);
      }
      // @quiet: pause everything running RIGHT NOW — the run's own animations
      // do not exist yet, so they are exempt by construction. Accumulated,
      // not replaced: an interrupted run's replacement sweeps again, and
      // everything resumes together when the run that survives settles.
      if (this.args.quiet || this.args.freeze) {
        this.quiet();
      }
      if (this.args.freeze) {
        this.freeze();
      }
      // a face the score plays rides inside its flyer for as long as this run
      // is the region's (see `Sprite.face`): a landed run can still be
      // scrubbed back, so it goes when the run is replaced, not when it lands
      this.dropFaces();
      for (const s of [...inserted, ...removed]) {
        if (
          s.face &&
          cues.some(
            (c) =>
              c.sprite === s.face || c.crop?.face?.element === s.face!.element,
          )
        ) {
          // inside the innermost crop layer, so the window crops it; the plate
          // under the face
          const within = s.crop?.at(-1) ?? s.element;
          if (s.plate && cues.some((c) => c.crop?.face?.plate)) {
            within.append(s.plate);
            this.plates.push(s.plate);
          }
          within.append(s.face.element);
          this.faces.push(s.face);
        }
      }
      const executeStart = clock ? performance.now() : 0;
      this.run = execute(compiled, {
        camera: { ...inherited.camera },
        origins,
        camera3d: { ...shot3d },
        cameraFrame: this.element,
        reduced: this.element ? reducesMotion(this.element) : false,
        // the aim point in force carries run to run, so a re-aim lerps from
        // what is actually applied rather than assuming an unaimed frame —
        // except a same-score re-execution, which carries the fold origin
        cameraAim: inherited.aim,
        // updated at step boundaries only — a still value app logic can
        // read. Guarded by equality: the landing itself renders, the render
        // is an all-kept pass, and the pass replays the camera step — an
        // unguarded set would revalidate forever.
        onCamera3D: (state) => {
          this.resting3d = state;
          this.args.onCamera3D?.(state);
        },
        onCamera3DFlight: this.args.onCamera3DFlight,
        onCamera: (state) => {
          const prior = this.restingCamera;
          this.restingCamera = state;
          if (
            prior.zoom !== state.zoom ||
            prior.x !== state.x ||
            prior.y !== state.y
          ) {
            // the library's own host hook — the Ember adapter installs the
            // runloop's afterRender behind it, and this file stays host-blind
            postRender(() => (this.cameraState = state));
          }
        },
        raisedLayer: this.raisedLayer,
        space: this.args.space,
        tetherLayer: this.tetherLayer,
        continuing,
        // ember-animated's continuity, in the terms motion-dom offers: it sums a
        // corrective curve onto the one it interrupted, which transfers velocity
        // implicitly; a spring takes a velocity outright, so the run that is
        // being replaced hands over how fast everything was going.
        inherit: prior?.velocities,
        loops,
        onPerform: this.args.onPerform,
        onPerformReset: this.args.onPerformReset,
        onSpriteDone: (s) => this.finish(s),
        removed: removed.filter((s) => named.has(s)),
        // nothing in this region is staying: no participant kept, none
        // arriving, and every one it can see on its way out. A region in that
        // state is not watching a departure, it is inside one — see `park`.
        doomed: !kept.length && !inserted.length && removed.length > 0,
        maxFrameStep: this.args.maxFrameStep,
      });
      if (clock?.cost) {
        clock.cost.executeMs = performance.now() - executeStart;
        clock.cost.freezeMs = freezeStats.ms;
        clock.cost.frozenElements = freezeStats.elements;
      }

      if (this.args.quiet || this.args.freeze) {
        const run = this.run;
        void run.finished.then(() => {
          // only the run still in charge hands the page back — a cancelled
          // one was replaced, and its replacement holds the pause
          if (this.run === run) {
            this.unquiet();
            this.thaw();
          }
        });
      }
      // a run that lands has no more use for its faces: they go with it, as
      // the engine's other copies do (ADR 007 §1.2), not with the next run,
      // which may never come. Seeking a run never lands it, so a run held
      // to be sought keeps them (a replaced one hands them to dropFaces)
      if (this.faces.length) {
        const run = this.run;
        void run.finished.then(() => {
          if (this.run === run && run.isDone()) {
            this.dropFaces();
          }
        });
      }
    };
  }

  /** the faces the current run's flyers carry (`Sprite.face`) */
  private faces: Sprite[] = [];
  /** and the plates under them (`Sprite.plate`) */
  private plates: HTMLElement[] = [];

  private dropFaces() {
    for (const face of this.faces) {
      face.element.remove();
      face.node.release();
    }
    this.faces = [];
    for (const plate of this.plates) {
      plate.remove();
    }
    this.plates = [];
  }

  /* ---- orphans: a removed participant kept alive, locked where it was ---- */

  private orphanBounds = new Map<ChoreoNode, Bounds>();

  /** each participant's declared state (`data-choreo-state`) at the snapshot */
  private states = new Map<ChoreoNode, string | null>();

  /** the fingerprint of the tree the current run compiled from (see treePrint) */
  private scorePrint?: string;

  /** the layout every participant stood in when the run compiled (see layoutPrint) */
  private layoutPrint?: string;
  /** the shape of the timeline the run in charge was compiled from */
  private scoreShape?: string;
  /** what the run in charge flies, and the layout around it when it began */
  private flyers: Element[] = [];
  private layoutAroundFlyers?: string;
  /** and the flyers' own resting sizes then */
  private flyerSizes?: string;

  /**
   * Where the stylesheet puts each participant, as a string.
   *
   * `offsetLeft/Top/Width/Height` and NOT a bounding rect, because the
   * difference is the whole point: a rect includes the transform a flight
   * is writing, so a moving element reads as different on every frame,
   * while offsets are the box layout asked for — steady under a transform,
   * and different the moment something actually reflows. Integers, too,
   * which quietly forgives the sub-pixel noise a busy page generates.
   *
   * A Move that animates real width/height (`@size={{true}}`) does change
   * these, so such a run never takes the fast path. That is the honest
   * answer rather than a missed optimisation: a run writing layout cannot
   * be told apart from a page writing layout without measuring.
   *
   * Offsets are accumulated up the offset chain to the region, not read
   * at the participant alone, because what a render moves may be an
   * ANCESTOR that is no participant of anything — Escort's seat, one
   * positioned wrapper carrying three participants. Read flat, the
   * fingerprint was blind to exactly the reflow a retarget makes, the
   * pass was declined, and the old run played on against the moved
   * layout: card, badge and shadow teleported a whole bay, together. The
   * walk stops at the region's edge so the page above it stays out of the
   * print — a busy neighbour reflowing above the region must not cancel
   * its runs.
   */
  private layoutOf(
    within?: readonly Element[],
    except?: ReadonlySet<ChoreoNode>,
  ): string {
    const root = this.element;
    const parts: string[] = [];
    // participants share their offset chains (a card's parts, a list's
    // rows), so each link of a chain is read once per print
    const offsets = new Map<HTMLElement, [number, number]>();
    const offsetIn = (el: HTMLElement): [number, number] => {
      const known = offsets.get(el);
      if (known) {
        return known;
      }
      let at: [number, number] = [0, 0];
      if (el !== root && root?.contains(el)) {
        const parent = el.offsetParent;
        const [x, y] =
          parent instanceof HTMLElement ? offsetIn(parent) : [0, 0];
        at = [x + el.offsetLeft, y + el.offsetTop];
      }
      offsets.set(el, at);
      return at;
    };
    for (const node of this.participants) {
      const el = node.element as HTMLElement | undefined | null;
      if (!el || !el.isConnected || except?.has(node)) {
        continue;
      }
      // what is inside a flyer reflows with its content as it flies (a
      // card loading): only the layout around the flyers is asked about.
      // A flyer itself is asked where it stands, not how big it is: its
      // size is the run's while it flies, and is asked separately, at rest
      // (flyerSizesOf)
      if (within?.some((f) => f !== el && f.contains(el))) {
        continue;
      }
      const flyer = within?.includes(el) ?? false;
      const [x, y] = offsetIn(el);
      parts.push(
        `${node.id ?? node.role ?? ''}@${x},${y},` +
          (flyer ? 'flying' : `${el.offsetWidth},${el.offsetHeight}`),
      );
    }
    // where each participant stands, not in what order they registered: a
    // participant re-registers as its element is re-created (a card's face
    // swapping loading for loaded), which moves it in the set, and a print
    // in that order read a render that moved nothing as a reflow, replacing
    // the run flying the card in
    parts.sort();
    // A scroll moves every participant in page space and none of them in
    // the offsets above, so the scroll offset of the scroller the region
    // sits in is part of where its participants stand: a follow settled into
    // a pass mid-run is a real move, and the run is recompiled to carry it.
    // The walk stops at that scroller (the document's own scroll counts only
    // when no element scroller holds the region), so scrolling an outer
    // scroller or the page around it does not cancel the region's runs, for
    // the same reason the offset walk above stops at the region's edge.
    let sx = 0;
    let sy = 0;
    for (let a = root?.parentElement; a; a = a.parentElement) {
      sx += a.scrollLeft;
      sy += a.scrollTop;
      if (a !== document.documentElement && scrolls(a)) {
        break;
      }
    }
    parts.push(`scroll@${Math.round(sx)},${Math.round(sy)}`);
    return parts.join('|');
  }

  /** the flyers' own layout sizes, which layoutOf leaves out */
  private flyerSizesOf(flyers: readonly Element[]): string {
    return flyers
      .map(
        (f) =>
          `${(f as HTMLElement).offsetWidth},${(f as HTMLElement).offsetHeight}`,
      )
      .join('|');
  }

  /**
   * Can this pass be declined outright? Only while a run is in flight, and
   * only when nothing the pass could discover would change it: no arrivals,
   * no retentions pending, every participant either present or already a
   * known leaver, the collected timeline tree fingerprints identical to the
   * one the run compiled from (an EDIT always replays), and every
   * participant standing in the same layout box it compiled in (a REFLOW
   * always replays — it is what a Move is FOR). Anything else takes the
   * full pipeline.
   */
  private fastKeep(tree: TimelineNode[]): boolean {
    const why = (reason: string) => {
      if (this.passClock) {
        this.passClock.declined = { fast: reason, ride: '' };
      }
      return false;
    };
    // a run of nothing but ambient loops stays in flight while they go
    // round: a loop lends its run no length, so without this every later
    // render would replace the run and restart each loop
    if (!this.run || (this.run.isDone() && !this.run.isLooping())) {
      return why('no run');
    }
    if (this.claimed.size) {
      return why('claimed');
    }
    if (this.arrived.size) {
      return why('arrived');
    }
    // A held run keeps writing: inline width and height stay on every
    // sprite it owns, so a parked run reports the pose it compiled to and
    // a genuine change to the resting layout would read as nothing. The
    // layout is read with the run's size writes lifted (withRestSizes),
    // which touches no animation (ADR 019 §1.3).
    for (const node of this.participants) {
      const el = node.element;
      if (!el || !el.isConnected) {
        return why('detached');
      }
      if (
        !node.isPresent &&
        !this.leaving.has(node) &&
        !this.orphans.has(node)
      ) {
        return why('presence');
      }
      // a declared state that changed is a change a score may name
      if (
        this.states.has(node) &&
        this.states.get(node) !== el.getAttribute(STATE)
      ) {
        return why('state');
      }
    }
    if (treePrint(tree) !== this.scorePrint) {
      return why('tree');
    }
    // a standing run (a score of nothing but open steps: wires, holds) is
    // a statement about the scene, not a flight from a layout: a reflow
    // under it is redrawn by its own steps, and only an edit replays it
    if (
      !this.run.standing &&
      this.run.withRestSizes(() => this.layoutOf()) !== this.layoutPrint
    ) {
      return why('layout');
    }
    return true;
  }

  /**
   * ADR 018 §1.4's last rule, decided before anything is released: a pass
   * that changes nothing but what is inside something the run is flying
   * (a card's content loading mid-flight, its face re-created) keeps the
   * run, and the run is not touched. Everything the rule needs is known
   * without measuring the rest pose: where each arrival stands (inside a
   * flyer), where each leaver stood (inside one, read at the snapshot),
   * the timeline's shape (an edit always replays), and whether the layout
   * around the flyers still stands, read from offsets, which a transform
   * never moves (see layoutOf), with the run's own size writes lifted for
   * the read (withRestSizes), so a held run is decided the same way. A
   * run with nothing in flight (fades alone, or a leaver still aloft) is
   * kept by the same reads when nothing arrived and nothing left: while
   * its orphans are aloft a recompiled score is not authoritative (ADR
   * 019 §1.4). A pass this declines takes the full pipeline, which
   * replaces the run: a Presence letting a participant go or taking one
   * back, an arrival or a leaver outside the flyers, a reflow around them.
   *
   * The pass it returns plays nothing (`ride`): its leavers are handed to
   * the match, so a region elsewhere can receive one that left the flight
   * for it, and are let go either way.
   */
  private rideKeep(root: HTMLElement, tree: TimelineNode[]): Pass | undefined {
    const run = this.run;
    const before = this.rootSnapshot;
    const why = (reason: string) => {
      if (this.passClock?.declined) {
        this.passClock.declined.ride = reason;
      }
      return undefined;
    };
    if (!run || run.isDone() || !before) {
      return why('no run');
    }
    const flyers = this.flyers.filter((f) => f.isConnected);
    const inside = (el: Element) =>
      flyers.some((f) => f !== el && f.contains(el));
    // @inView: an arrival landing out of reach of the view is placed by
    // layout, and is no arrival to the score
    const near = this.args.inView ? this.nearViewBand() : undefined;
    const placed: ChoreoNode[] = [];
    for (const node of this.arrived) {
      const el = node.element;
      if (!el?.isConnected) {
        return why('detached');
      }
      if (inside(el)) {
        continue;
      }
      if (near) {
        const r = el.getBoundingClientRect();
        if (r.bottom < near.top || r.top > near.bottom) {
          placed.push(node);
          continue;
        }
      }
      return why('arrived');
    }
    for (const node of this.participants) {
      const el = node.element;
      if (!el?.isConnected) {
        return undefined;
      }
      // a Presence letting a participant go, or taking one back: the full
      // pipeline's business
      const leaving = this.leaving.has(node);
      if (node.isPresent ? leaving : !leaving) {
        return why('presence');
      }
      // so is a declared state that changed (`data-choreo-state`)
      if (
        this.states.has(node) &&
        this.states.get(node) !== el.getAttribute(STATE)
      ) {
        return why('state');
      }
    }
    const leavers: ChoreoNode[] = [];
    for (const node of this.claimed) {
      if (this.leaving.has(node) || !this.snapshots.has(node)) {
        continue;
      }
      if (!this.withinFlyer.has(node)) {
        return why('claimed');
      }
      leavers.push(node);
    }
    if (treeShape(tree) !== this.scoreShape) {
      return why('tree');
    }
    // the layout around the flyers, and the flyers' own resting sizes,
    // read with the run's size writes lifted: a flyer's size is the run's
    // to show while something arrives or leaves inside it (a content-sized
    // card growing as it loads), and otherwise a resting size that changed
    // is a new destination
    const arrivedInside = this.arrived.size > placed.length;
    // what layout placed out of the view's reach was not in the layout the
    // run compiled against, and is no change to it
    const placedSet = new Set(placed);
    const stands =
      run.standing ||
      run.withRestSizes(
        () =>
          this.layoutOf(flyers, placedSet) === this.layoutAroundFlyers &&
          (arrivedInside ||
            leavers.length > 0 ||
            this.flyerSizesOf(flyers) === this.flyerSizes),
      );
    if (!stands) {
      return why('layout');
    }
    // what changed inside the flyers is the run's to carry now, so it is
    // what the fast keep asks the next pass about; left at the run's start,
    // every pass after this one read it as a reflow and took the ride keep
    this.layoutPrint = run.withRestSizes(() => this.layoutOf());
    if (near) {
      // wired now, as the full pipeline wires what arrives within the band
      for (const node of this.arrived) {
        if (!placed.includes(node)) {
          this.nearView.add(node);
        }
      }
    }
    // what this pass's render may have rewritten is stood again (ADR 014
    // §1.8), as every pass does for what it keeps
    for (const node of this.participants) {
      if (node.element) {
        this.stand(node.element as HTMLElement);
      }
    }
    const removed = leavers.map(
      (node): Sprite => ({
        element: node.element as HTMLElement,
        id: node.id,
        initial: bounds(this.snapshots.get(node)!, before),
        node,
        role: node.role,
        scope: this.scopes.get(node),
        type: 'removed',
      }),
    );
    this.arrived.clear();
    this.snapshots.clear();
    this.unrendered.clear();
    const claimed = [...this.claimed];
    this.claimed.clear();
    return {
      claimed,
      host: this,
      inserted: [],
      kept: [],
      removed,
      ride: true,
      root,
    };
  }

  /* ---- @quiet: the rest of the page, paused for the span of a run ---- */

  /** what quiet() paused, accumulated across replaced runs, resumed as one */
  private quieted: Animation[] = [];

  private quiet() {
    // what plays inside this region's world, not the page's: the document's
    // list enumerated every plane's animations for a reel's own pause
    const root = this.element;
    if (!root) {
      return;
    }
    for (const animation of root.getAnimations({ subtree: true })) {
      // a morph is a box catching up with its own layout, in no run: it plays on
      if (animation.playState === 'running' && animation.id !== MORPH) {
        animation.pause();
        this.quieted.push(animation);
      }
    }
  }

  /* ---- @freeze: what is inside, held for the span of a run ---- */

  /** the release of the hold, the runs and media paused, while frozen */
  private frozen?: {
    media: HTMLMediaElement[];
    release: () => void;
    runs: ChoreoRun[];
  };

  /** a freezing region's first pass plays nothing (its mount): it holds nothing */
  freezes(): boolean {
    return Boolean(this.args.freeze) && this.rendered;
  }

  /** a pass measured inside a freezing region: nothing plays, it lands at rest */
  holdPass(pass: Pass) {
    for (const s of pass.removed) {
      this.drop(s.node);
    }
    for (const node of pass.claimed) {
      this.drop(node);
    }
    // the measure released the run in charge to rest: it lands there
    this.run?.cancel();
    this.run = undefined;
    // held or not, the region has rendered: its next pass is no mount
    this.rendered = true;
    // awake again, it replays nothing that arrived meanwhile
    this.slept = true;
    this.reportPassTaken('held');
  }

  private freeze() {
    const root = this.element;
    if (!root || this.frozen) {
      return; // a replacement run inherits the hold its first run took
    }
    // what starts inside while the run flies waits for it too
    const late = (event: AnimationEvent | TransitionEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) {
        return;
      }
      for (const animation of target.getAnimations({ subtree: true })) {
        const css = animation as CSSAnimation & CSSTransition;
        if (
          animation.playState === 'running' &&
          animation.id !== MORPH &&
          (event instanceof AnimationEvent
            ? css.animationName === event.animationName
            : css.transitionProperty === event.propertyName)
        ) {
          animation.pause();
          this.quieted.push(animation);
        }
      }
    };
    root.addEventListener('animationstart', late, true);
    root.addEventListener('transitionrun', late, true);
    const runs: ChoreoRun[] = [];
    for (const region of regions) {
      const el = region.element;
      const run = region.run;
      if (
        region !== this &&
        el &&
        root.contains(el) &&
        run &&
        !run.isDone() &&
        !run.paused
      ) {
        run.pause();
        runs.push(run);
      }
    }
    const media = [
      ...root.querySelectorAll<HTMLMediaElement>('video, audio'),
    ].filter((m) => !m.paused);
    media.forEach((m) => m.pause());
    const release = hold(root);
    this.frozen = {
      media,
      runs,
      release: () => {
        release();
        root.removeEventListener('animationstart', late, true);
        root.removeEventListener('transitionrun', late, true);
      },
    };
  }

  private thaw() {
    const frozen = this.frozen;
    if (!frozen) {
      return;
    }
    this.frozen = undefined;
    frozen.release();
    frozen.runs.forEach((run) => run.play());
    frozen.media.forEach((m) => void m.play().catch(() => undefined));
  }

  private unquiet() {
    for (const animation of this.quieted.splice(0)) {
      try {
        animation.play();
      } catch {
        // an animation whose element left with the old scene: nothing to resume
      }
    }
  }

  /**
   * What lifting a leaver into a layer of the engine's needs read before
   * anything is written (planOrphan), and the writes that place it
   * (placeOrphan): one pass may lift several, and a read between writes
   * lays the page out again for each
   */
  private planOrphan(
    s: Sprite,
    removed: Sprite[],
    extract: boolean,
    frame: { now: DOMRect; size: { height: number; width: number } },
  ): OrphanPlan | undefined {
    // Only the topmost removed element is moved; what it contains comes with
    // it — EXCEPT a claimed skin. Its whole job is to cross inside the flight,
    // and riding a fading ancestor instead is the View Transitions nesting
    // rule (never name a container of named things) sneaking back in. A
    // claimed sprite is lifted out of the doomed subtree; both end up locked
    // to the same page coordinates in the same layer, so the lift is
    // invisible — all it leaves behind is a hole in the ancestor, which is
    // exactly where the eye expects one while the skin is elsewhere.
    const inside = removed.some(
      (o) =>
        o !== s && o.element !== s.element && o.element.contains(s.element),
    );
    if ((inside && !extract) || !s.initial) {
      return undefined;
    }
    const layer = this.orphanLayer;
    if (!layer || !this.element) {
      return undefined;
    }
    // Page measurements carry every transform above the region — its own
    // camera, and whatever is carrying the whole region this frame (a
    // page crossing scaling the stage). The lock is written as LOCAL
    // pixels inside the equally-transformed orphan layer, so the scale
    // must come back out or it is applied twice and the leaver jumps the
    // moment it is lifted — the raise learned this same rule.
    const { now, size } = frame;
    const sx = size.width ? now.width / size.width : 1;
    const sy = size.height ? now.height / size.height : 1;
    // a leaver that left a crop scope still standing is locked inside it:
    // the scope keeps cropping it, and it stacks among what it left, never
    // over a neighbouring scope; otherwise it goes to the region's layer
    const scope = this.clipScopes.get(s.node);
    const own = this.lockIn.get(s.node);
    const host = own?.isConnected
      ? own
      : scope?.isConnected
        ? (this.args.space?.scopeLayer?.(
            scope,
            stackOf('home', 0, this.depth),
          ) ?? scope)
        : layer;
    const box =
      host === layer
        ? now
        : within(this.args.space, () => host.getBoundingClientRect());
    const hx =
      host === layer ? sx : host.offsetWidth ? box.width / host.offsetWidth : 1;
    const hy =
      host === layer
        ? sy
        : host.offsetHeight
          ? box.height / host.offsetHeight
          : 1;
    // locked where it was ON THE PAGE: the region itself may have moved in the same pass
    const { page } = s.initial;
    const lingering = this.lingeringIn(s, removed, page, hx, hy);
    return {
      // out of its place it keeps what its place gave it (ADR 007 §1.7)
      context: carriedContext(s.element),
      height: page.height / hy,
      host,
      left: (page.x - box.left) / hx,
      lingering,
      // hold the seat: the ancestor is itself a leaver, and without this
      // its remaining children reflow into the gap mid-fade. The
      // placeholder lives only inside that doomed subtree, so it leaves
      // with it.
      seat: inside
        ? {
            height: s.initial.page.height / sy,
            width: s.initial.page.width / sx,
          }
        : undefined,
      sprite: s,
      top: (page.y - box.top) / hy,
      width: page.width / hx,
    };
  }

  /**
   * A leaver's own participants marked `data-choreo-lingers`, outermost
   * only, each with its box inside the leaver as it stood before the
   * render. A heavy leaver (a board of thousands of elements) fades as only
   * these and its own paint: what else it holds goes the moment it leaves,
   * and is never styled again in the layer it is lifted into.
   */
  private lingeringIn(
    s: Sprite,
    removed: Sprite[],
    page: Rect,
    hx: number,
    hy: number,
  ): OrphanPlan['lingering'] {
    const marked = removed.filter(
      (o) =>
        o !== s &&
        o.initial &&
        o.element.hasAttribute('data-choreo-lingers') &&
        s.element.contains(o.element),
    );
    if (!marked.length) {
      return undefined;
    }
    return marked
      .filter(
        (o) =>
          !marked.some(
            (other) => other !== o && other.element.contains(o.element),
          ),
      )
      .map((o) => {
        const at = o.initial!.page;
        return {
          box: {
            height: at.height / hy,
            width: at.width / hx,
            x: (at.x - page.x) / hx,
            y: (at.y - page.y) / hy,
          },
          el: o.element,
        };
      });
  }

  private placeOrphan(plan: OrphanPlan) {
    const { context, height, host, left, seat, sprite: s, top, width } = plan;
    const el = s.element;
    if (plan.lingering) {
      // before it is back in the page, so what goes at once is never styled:
      // each lingering part stands at its old box in the leaver, out of
      // what it was laid out in, and the rest is gone
      const content = [...el.children];
      const kept = new Set<Element>();
      for (const { box, el: part } of plan.lingering) {
        part.style.position = 'absolute';
        part.style.left = `${box.x}px`;
        part.style.top = `${box.y}px`;
        part.style.width = `${box.width}px`;
        part.style.height = `${box.height}px`;
        part.style.margin = '0';
        part.style.boxSizing = 'border-box';
        el.appendChild(part);
        kept.add(part);
      }
      for (const child of content) {
        if (!kept.has(child) && child instanceof HTMLElement) {
          child.style.display = 'none';
        }
      }
    }
    if (seat) {
      const placeholder = document.createElement('div');
      placeholder.style.width = `${seat.width}px`;
      placeholder.style.height = `${seat.height}px`;
      el.parentElement?.insertBefore(placeholder, el);
    }
    context();
    el.style.position = 'absolute';
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    el.style.width = `${width}px`;
    el.style.minWidth = '0';
    el.style.maxWidth = 'none';
    el.style.height = `${height}px`;
    el.style.boxSizing = 'border-box';
    el.style.margin = '0';
    el.setAttribute('data-choreo-orphan', '');
    // a memory of the old scene: inert, held at the frame it showed, and one
    // texture transformed rather than a subtree re-rastered per frame
    keepAsMemory(
      el,
      { animations: this.shownAnimations, scrolls: this.scrolls ?? new Map() },
      () => host.appendChild(el),
    );
    this.liftedInto.set(s.node, host);
    this.orphans.add(s.node);
    this.orphanBounds.set(s.node, s.initial!);
  }

  /**
   * Stand a participant at rest by its declared order (ADR 014 §1.4): the
   * layer that declares it (the participant, or the wrapper it sits in) is
   * stacked by it, and stood that far above its plane when the plane stack
   * shows depth, so a group is a stack of planes within its plane
   */
  private stand(element: HTMLElement) {
    const layer = element.closest<HTMLElement>('[data-choreo-order]');
    if (!layer || !this.element?.contains(layer)) {
      return;
    }
    restack(layer);
    const order = declaredOrder(layer);
    if (order !== undefined) {
      this.args.space?.sublayer?.(layer, sublayerOf(order));
    }
  }

  /** a removed sprite's row has ended */
  private finish(s: Sprite) {
    // a face stays seekable while its run is the region's (see dropFaces)
    if (this.faces.includes(s)) {
      return;
    }
    if (this.orphans.has(s.node) || this.participants.has(s.node)) {
      if (!s.element.isConnected || this.orphans.has(s.node)) {
        this.drop(s.node);
      } else if (!s.node.isPresent) {
        s.node.exitComplete();
      }
    } else {
      this.drop(s.node);
    }
  }

  private drop(node: ChoreoNode) {
    const el = node.element;
    if (
      el &&
      this.orphans.has(node) &&
      el.parentElement === this.liftedInto.get(node)
    ) {
      el.remove();
    }
    this.liftedInto.delete(node);
    this.orphans.delete(node);
    this.orphanBounds.delete(node);
    this.claimed.delete(node);
    this.leaving.delete(node);
    this.participants.delete(node);
    for (const [card, held] of this.stillFor) {
      if (
        card === node ||
        held.still === node ||
        held.header?.old === node ||
        held.header?.fresh === node
      ) {
        this.stillFor.delete(card);
      }
    }
    this.lockIn.delete(node);
    node.release();
  }

  /* ---- debug ---- */

  private log(changeset: Changeset, cues: Cue[]) {
    const id = this.args.id ?? '';
    const row = (s: Sprite) => ({
      choreo: id,
      final: s.final ? JSON.stringify(s.final.context) : null,
      id: s.id,
      initial: s.initial ? JSON.stringify(s.initial.context) : null,
      role: s.role,
      type: s.type,
    });
    console.table(changeset.all.map(row));
    console.table(
      cues.map((c) => ({
        choreo: id,
        duration: Math.round(c.duration),
        sprite: c.sprite.id ?? c.sprite.role,
        start: Math.round(c.start),
        step: c.kind,
        values: JSON.stringify(c.target ?? c.hold?.values ?? null),
      })),
    );
  }

  /* ---- template ---- */

  host = modifier((el: HTMLDivElement) => {
    this.element = el;
    setChoreoHost(el, this);
    // a region that takes presses reads them in its own space
    const releasePresses = this.args.press
      ? pressSpace(
          el,
          this.args.space,
          this.args.press.still,
          this.args.press.header,
          this.args.press.skin === false ? this.args.press.source : undefined,
        )
      : undefined;
    const scrolls = trackScrolls(el);
    this.scrolls = scrolls.scrolls;
    if (getComputedStyle(el).position === 'static') {
      el.style.position = 'relative';
    }
    if (this.args.debug) {
      el.style.outline = '1px dashed #2563eb';
      if (!debugStyle) {
        debugStyle = document.createElement('style');
        debugStyle.textContent =
          '[data-choreo-orphans] > * { outline: 1px dotted #dc2626 !important; }';
        document.head.appendChild(debugStyle);
      }
    }
    return () => {
      releasePresses?.();
      scrolls.stop();
      setChoreoHost(el, undefined);
      this.element = undefined;
    };
  });

  layer = modifier((el: HTMLDivElement) => {
    this.orphanLayer = el;
    return () => {
      this.orphanLayer = undefined;
    };
  });

  raised = modifier((el: HTMLDivElement) => {
    this.raisedLayer = el;
    return () => {
      this.raisedLayer = undefined;
    };
  });

  tethers = modifier((el: SVGSVGElement) => {
    this.tetherLayer = el;
    return () => {
      this.tetherLayer = undefined;
    };
  });

  /**
   * The host is the scene: participants are its DIRECT children, so the
   * author's own grid/flex layout on the region element applies to them —
   * a wrapper here would silently unhook every gap and track. c.Camera
   * therefore drives the host element itself (§6.3), and the overlay
   * layers ride the frame with the content they annotate.
   */
  <template>
    {{this.renderDetector}}
    {{! the render-detector marker goes after the splat, so a caller cannot drop it: glimmer-motion's ungrouped-layout check finds the region by it }}
    <div
      data-choreo={{if @id @id ''}}
      data-motion-host
      {{this.host}}
      ...attributes
      data-motion-render-detector
    >
      <div
        data-choreo-orphans
        style='position:absolute;inset:0;pointer-events:none;overflow:visible'
        {{this.layer}}
      ></div>
      {{! the elevated layer: where c.Raise promotes the living — above every
          stacking context and clip in the region (§6.3) }}
      <div
        data-choreo-raised
        style='position:absolute;inset:0;pointer-events:none;overflow:visible;z-index:2147483000'
        {{this.raised}}
      ></div>
      {{! the wires: geometry drawn between sprites, every frame (§6.1) }}
      <svg
        data-choreo-tethers
        style='position:absolute;inset:0;width:100%;height:100%;pointer-events:none;overflow:visible'
        {{this.tethers}}
      ></svg>
      {{yield this.context}}
    </div>
  </template>
}

export default Choreo;
