/**
 * PlaneStack: a CSS 3D stage for `c.Camera3D`. UI drawn on a stack of
 * planes, laid flat at rest and pulled apart in 3D by the camera.
 *
 * A region hands the stack a pose through `@onCamera3D={{stack.apply}}`; the
 * stack writes each plane host's transform from it directly, without a render,
 * and draws each plane's shadow layer from the same numbers. At rest it
 * writes nothing at all, so the stack is plain 2D layout and text renders at
 * native resolution.
 *
 * It is also the regions' `@space`: stage space is the flat layout every plane
 * shares, whatever the camera shows, and a region inside a plane measures in
 * it (docs/adr/011-measure-plane-motion-in-stage-space.md). It converts
 * pointers between the screen and any plane's stage space, and it flies a
 * plane between depths on a step's curve (`rise`).
 *
 *   <div {{stack.rootEl}}>
 *     <div class='stage' {{stack.stageEl}}>
 *       <section class='plane' {{stack.host 'field'}}>…</section>
 *       <section class='plane' {{stack.host 'subject'}}>
 *         <Choreo @space={{stack}} as |c|>…</Choreo>
 *       </section>
 *     </div>
 *     <Choreo @onCamera3D={{stack.apply}} as |cam|>…</Choreo>
 *   </div>
 *
 * The stage is a positioned box covering the viewport; the stack lays each
 * plane host over it (absolute, inset 0, its origin at the top left), which
 * its arithmetic depends on. Elements marked `data-shadow` cast shadows onto the planes below and
 * receive them from the planes above. While the stack is off rest, the stage
 * carries `data-at-rest` false and the root `data-stack-moving`, for CSS that
 * changes only while the stack moves.
 */
import { modifier } from 'ember-modifier';

import { cubicBezier } from './easings.ts';
import { LitShadows } from './lit-shadows.ts';
import { coveredBy, covers, landed, occlude } from './occlusion.ts';
import {
  DEFAULT_LIGHT,
  type Light,
  ShadowLayers,
  type ShadowSource,
} from './shadow-layers.ts';
import type { MeasureSpace } from './space.ts';
import { stackOf, SUBLAYER, SUBLAYER_REACH, sublayerOf } from './stack.ts';
import {
  isRest,
  PERSPECTIVE,
  PLANE_GAP,
  planeCss,
  projection,
  REST_POSE,
  screenToStage,
  spreadOf,
} from './stack-camera.ts';
import type { Camera3DFlight, Camera3DState } from './types.ts';

export interface PlaneStackOptions<Id extends string> {
  /**
   * What casts a shadow, besides `[data-shadow]`: a selector for a shell
   * whose surfaces already say what they are (its glass, its cards). A
   * match inside another match casts nothing of its own.
   */
  casters?: string;
  /** the light the planes cast shadows by (default `DEFAULT_LIGHT`) */
  light?: Light;
  /**
   * Called when the stack's stage mounts, with the stack; return a teardown.
   * Where an app registers the stack with its own tooling.
   */
  onStage?: (stack: PlaneStack<Id>) => (() => void) | void;
  /** the plane the stack spreads around, by index (default 0) */
  origin?: number;
  /** the planes, bottom first */
  planes: readonly Id[];
  /**
   * How shadows are drawn: `'canvas'` paints each plane's shade (the
   * default); `'lit'` stands each shadow as an element the compositor
   * moves, under a light that may stay fixed in the room as the stack turns
   * (`LitShadows`), and plays them on a camera flight's clock.
   */
  shadows?: 'canvas' | 'lit';
}

type Curve = readonly [number, number, number, number];

/** an occluder judged short of the stage is looked at once more, this much later */
const SHORT_RETRY_MS = 250;

/**
 * A plane host is inset over the stage, so its box never comes from what it
 * holds, and nothing on one plane lays out or paints another (ADR 021 §1.3).
 * On a path kept in 3D it drops paint containment, which would flatten the
 * layers standing above it, as it drops isolation there.
 */
const PLANE_CONTAIN = 'strict';
const PLANE_CONTAIN_DEEP = 'size layout style';

export class PlaneStack<Id extends string = string> implements MeasureSpace {
  gapScale = 1;
  /** the plane the stack separates around; it stays where it is drawn flat */
  origin: number;
  pose: Camera3DState = { ...REST_POSE };
  readonly planes: readonly Id[];
  shadowsEnabled = true;

  private atRest = true;
  /**
   * Elements standing a fraction of a plane gap above their plane (sub-plane
   * depth, ADR 014): a group drawn as a stack of planes within its plane
   */
  private sublayers = new Map<HTMLElement, number>();
  /** the ancestors kept 3D so a sublayer's depth reaches its plane */
  private deepPaths = new Set<HTMLElement>();
  /**
   * Crop scopes with layers in depth: a scope's own crop (its clip-path)
   * would flatten them, so while depth shows it is lifted off the scope and
   * put on each layer in it, and on the layer its leavers are locked in
   */
  private scopes = new Map<
    HTMLElement,
    { crop: string; layer?: HTMLElement }
  >();
  private cropsDirty = false;
  private writingCrops = false;
  private cropsQueued = false;
  private depthQueued = false;
  /**
   * What arrived while a plane descended, riding it down to its own depth:
   * a card dropped from the hand lands from the hand's height (ADR 014 §1.7)
   */
  private riders = new Map<HTMLElement, { on: Id; plane: Id }>();
  /**
   * Occluders that say they cover the stage, and what each has taken out
   * of rendering while it does (`occlude`)
   */
  private occluders = new Map<HTMLElement, (() => void) | null>();
  /** planes moving down the stack, which an arrival may ride */
  private descending = new Set<Id>();
  /** where a risen plane sinks to when it is let go, if not where it rose from */
  private landing = new Map<Id, number>();
  /**
   * Each plane's depth flight: a platform animation of the host's transform,
   * sampled from the curve (ADR 007 §1.4), so planes fly at once and a
   * blocked main thread delays nothing the compositor owns. The stack
   * follows the animation's own clock each frame for what it keeps beside
   * it: the fractional depth riders and shadows read.
   */
  private depthFlights = new Map<
    Id,
    {
      animation: Animation;
      ease: (t: number) => number;
      from: number;
      ms: number;
      to: number;
    }
  >();
  /** the frame that follows the depth flights' clocks */
  private depthFrame = 0;
  /**
   * The camera flight the platform is playing (`flight`): every host's
   * transform and every raised layer's depth as keyframes sampled from
   * the cue's curve, on one clock. While it plays the stack writes none
   * of them; it follows the clock for the pose that projections, riders
   * and shadows read, and lands or lets go when the run cancels it.
   */
  private cameraFlight: {
    animations: Animation[];
    clock: Animation;
    ms: number;
    samples: Camera3DState[];
  } | null = null;
  private cameraFrame = 0;
  // A host's depth while it moves between planes, as a fractional index.
  private depths = new Map<Id, number>();
  private flat = false;
  private frameListeners = new Set<() => void>();
  private frame = 0;
  // Read once per resize, never per frame: reading a box right after writing
  // a transform forces a style flush, once per plane, every frame.
  private height = window.innerHeight;
  private hosts = new Map<Id, HTMLElement>();
  private observed = new WeakSet<Element>();
  private onStage: PlaneStackOptions<Id>['onStage'];
  // Flagged once when the stack leaves rest, so CSS can change what only
  // matters while it moves. Nothing but the plane transforms is written per
  // frame; an inherited custom property, for one, would restyle every element
  // under the stage on every frame.
  private root: HTMLElement | null = null;
  private shadows: ShadowLayers | LitShadows;
  private casters: string;
  private sourceSizes: ResizeObserver | null = null;
  // The shadow casters' boxes in stage space, measured only when they may
  // have changed: layout moved, or the engine is playing a move. A camera
  // frame alone never reads layout, since stage space doesn't depend on the
  // camera, and a read right after the frame's transform writes would force a
  // style flush.
  private sources: ShadowSource[] = [];
  private sourcesDirty = true;
  private sourceTree: MutationObserver | null = null;
  private stage: HTMLElement | null = null;
  private width = window.innerWidth;

  constructor({
    casters,
    light,
    onStage,
    origin = 0,
    planes,
    shadows = 'canvas',
  }: PlaneStackOptions<Id>) {
    this.shadows =
      shadows === 'lit'
        ? new LitShadows(light ?? DEFAULT_LIGHT)
        : new ShadowLayers(light);
    this.casters = casters ? `[data-shadow], ${casters}` : '[data-shadow]';
    this.planes = planes;
    this.origin = origin;
    this.onStage = onStage;
  }

  rootEl = modifier((el: HTMLElement) => {
    this.root = el;
    el.toggleAttribute('data-stack-moving', !this.atRest);
    return () => {
      this.root = null;
    };
  });

  stageEl = modifier((el: HTMLElement) => {
    this.stage = el;
    const observer = new ResizeObserver(() => {
      this.width = el.clientWidth;
      this.height = el.clientHeight;
      this.apply(this.pose);
    });
    observer.observe(el);
    this.sourceSizes = new ResizeObserver(() => this.invalidateSources());
    // the shadows' own elements coming and going change no caster
    this.sourceTree = new MutationObserver((records) => {
      if (
        records.some(
          (r) => !(r.target as Element).closest?.('[data-choreo-shadows]'),
        )
      ) {
        this.invalidateSources();
      }
    });
    this.sourceTree.observe(el, { childList: true, subtree: true });
    this.width = el.clientWidth;
    this.height = el.clientHeight;
    this.atRest = !isRest(this.pose);
    this.apply(this.pose);
    this.schedulePrepare();
    const unregister = this.onStage?.(this);
    return () => {
      unregister?.();
      observer.disconnect();
      cancelAnimationFrame(this.frame);
      cancelAnimationFrame(this.depthFrame);
      cancelAnimationFrame(this.cameraFrame);
      for (const flight of this.depthFlights.values()) {
        flight.animation.cancel();
      }
      this.depthFlights.clear();
      this.cameraFlight?.animations.forEach((a) => a.cancel());
      this.cameraFlight = null;
      cancelIdle(this.prepareTask);
      this.sourceSizes?.disconnect();
      this.sourceTree?.disconnect();
      this.stage = null;
    };
  });

  host = modifier((el: HTMLElement, [id]: [Id]) => {
    this.hosts.set(id, el);
    // every plane lies over the stage, so a box names the same place on each
    el.style.position = 'absolute';
    el.style.inset = '0';
    el.style.transformOrigin = '0 0';
    el.style.willChange = this.atRest ? '' : 'transform';
    el.style.contain = this.deepPaths.has(el)
      ? PLANE_CONTAIN_DEEP
      : PLANE_CONTAIN;
    this.write(id, el);
    const detach = this.shadows.attach(id, el);
    return () => {
      detach();
      if (this.hosts.get(id) === el) {
        this.hosts.delete(id);
      }
    };
  });

  /**
   * Directive: when this element appears, its plane rises from plane `from`
   * to plane `to` over `rise` seconds; when it leaves, its plane sinks back to
   * `from` over `sink` seconds, while Choreo flies the leaving copy to where it
   * lands. Both on `curve`, the curve the flight's step uses, so a carried
   * element rises off the plane it was lifted from, settles back down onto it,
   * and never jumps between depths.
   */
  rise = modifier(
    (
      _el: HTMLElement,
      [id, from, to, rise, sink, curve]: [
        Id,
        number,
        number,
        number,
        number,
        Curve,
      ],
    ) => {
      this.animateDepth(id, from, to, rise, curve);
      return () => {
        const land = this.landing.get(id) ?? from;
        this.landing.delete(id);
        this.animateDepth(id, this.indexOf(id), land, sink, curve);
      };
    },
  );

  /**
   * Directive: keep plane `id` at depth `index`, flying there over `duration`
   * seconds on `curve` whenever `index` changes. A plane that changes depth
   * as state changes (an edge plane rising toward the camera as the board
   * takes focus) declares it here, where it is drawn, and the stack runs it.
   */
  depth = modifier(
    (
      _el: HTMLElement,
      [id, index, duration, curve]: [Id, number, number, Curve],
    ) => {
      if (index !== this.indexOf(id)) {
        this.animateDepth(id, this.indexOf(id), index, duration, curve);
      }
    },
  );

  /** the camera pose to write: hand this to a region's `@onCamera3D` */
  apply = (pose: Camera3DState): void => {
    this.pose = pose;
    const rest = isRest(pose);
    if (rest !== this.atRest) {
      this.enterRest(rest);
    }
    if (this.cameraFlight && this.flightOver()) {
      this.dropCameraFlight();
    }
    if (this.cameraFlight) {
      // the platform is writing the hosts: this pose is bookkeeping for
      // what projects and casts by it
      this.frameMoved();
      this.scheduleShadows();
      return;
    }
    for (const [id, el] of this.hosts) {
      this.write(id, el);
    }
    this.writeDepth();
    this.frameMoved();
    this.scheduleShadows();
  };

  /**
   * A `c.Camera3D` cue's curve, to play as platform animations: hand this
   * to a region's `@onCamera3DFlight`. Every host takes its transform at
   * each sample as keyframes, every raised layer its depth, on one clock
   * set to where the run stands (ADR 007 §1.4). The animations are the
   * cue's: the run cancels them on a scrub, a landing or a replacement,
   * and the stack's next write is inline (`apply`).
   */
  flight = (f: Camera3DFlight): Animation[] | undefined => {
    const { ms, samples } = f;
    if (!this.stage || samples.length < 2 || ms <= 0) {
      return undefined;
    }
    this.dropCameraFlight();
    // the casters are read before any host flies: a read lays the hosts
    // flat by lifting a flight it knows of, and this one isn't yet
    const lit = this.shadowsEnabled && this.shadows instanceof LitShadows;
    if (lit && this.sourcesDirty) {
      this.measureSources();
    }
    const animations: Animation[] = [];
    const offsets = samples.map((_, i) => i / (samples.length - 1));
    const options: KeyframeAnimationOptions = { duration: ms, fill: 'both' };
    const at = Math.max(0, Math.min(ms, f.at));
    // the stack stands apart for the span: the perspective and the hints
    // a moving stack carries
    if (this.atRest) {
      this.enterRest(false);
    }
    for (const [id, el] of this.hosts) {
      const depthFlight = this.depthFlights.get(id);
      const frames = samples.map((pose, i) => ({
        easing: 'linear',
        offset: offsets[i],
        transform: planeCss(
          pose,
          depthFlight
            ? this.depthAt(depthFlight, at + ms * offsets[i]!)
            : this.indexOf(id),
          this.width,
          this.height,
          this.gapScale,
          this.origin,
        ),
      }));
      if (depthFlight) {
        // one transform per host: the depth flight's own animation gives
        // way to the combined one, which its follow reads instead
        depthFlight.animation.cancel();
      }
      const a = el.animate(frames, options);
      a.currentTime = at;
      if (depthFlight) {
        depthFlight.animation = a;
      }
      animations.push(a);
    }
    const fit = this.fit();
    for (const [el, fraction] of this.sublayers) {
      const frames = samples.map((pose, i) => ({
        easing: 'linear',
        offset: offsets[i],
        translate: `0 0 ${(fraction * fit * PLANE_GAP * spreadOf(pose) * this.gapScale).toFixed(2)}px`,
      }));
      const a = el.animate(frames, options);
      a.currentTime = at;
      animations.push(a);
    }
    if (!animations.length) {
      return undefined;
    }
    if (lit) {
      animations.push(
        ...(this.shadows as LitShadows).flight(
          this.shadowFrame(spreadOf(this.pose) * this.gapScale),
          samples,
          options,
          at,
        ),
      );
    }
    // the platform draws the hosts for the span: their inline transforms
    // go, so nothing the stack writes while it flies touches their style,
    // and the landing writes them back before the animations go
    // (`dropCameraFlight`)
    for (const el of this.hosts.values()) {
      el.style.transform = '';
    }
    this.cameraFlight = { animations, clock: animations[0]!, ms, samples };
    this.followCamera();
    return animations;
  };

  /** the depth a flight stands at `ms` into the camera flight's window */
  private depthAt(
    flight: {
      ease: (t: number) => number;
      from: number;
      ms: number;
      to: number;
    },
    ms: number,
  ): number {
    const t = Math.min(1, Math.max(0, ms / flight.ms));
    return flight.from + (flight.to - flight.from) * flight.ease(t);
  }

  /** the camera flight's animations are gone or done: the run cancelled them, or they finished */
  private flightOver(): boolean {
    const flight = this.cameraFlight;
    return (
      !flight ||
      flight.animations.some((a) => a.playState === 'idle') ||
      flight.animations.every((a) => a.playState === 'finished')
    );
  }

  /** stop following the camera flight; the next write is inline */
  private dropCameraFlight(): void {
    const flight = this.cameraFlight;
    if (!flight) {
      return;
    }
    this.cameraFlight = null;
    cancelAnimationFrame(this.cameraFrame);
    // the pose is written inline before the animations go, so no frame
    // shows the hosts without it
    for (const [id, el] of this.hosts) {
      this.write(id, el);
    }
    this.writeDepth();
    this.renderShadows();
    for (const a of flight.animations) {
      if (a.playState !== 'idle') {
        a.cancel();
      }
    }
  }

  /**
   * Each frame the camera flight plays: read where its clock stands, keep
   * the pose that projections, riders and shadows read, and land it once
   * the platform has finished it or the run has cancelled it
   */
  private followCamera(): void {
    cancelAnimationFrame(this.cameraFrame);
    const flight = this.cameraFlight;
    if (!flight) {
      return;
    }
    if (this.flightOver()) {
      // land on the last pose the run reported, or the curve's end
      const finished = flight.animations.every(
        (a) => a.playState === 'finished',
      );
      if (finished) {
        this.pose = flight.samples[flight.samples.length - 1]!;
      }
      this.dropCameraFlight();
      this.frameMoved();
      this.scheduleShadows();
      return;
    }
    const time = flight.clock.currentTime;
    if (typeof time === 'number') {
      const t = Math.min(1, Math.max(0, time / flight.ms));
      const n = flight.samples.length - 1;
      const i = Math.min(n - 1, Math.floor(t * n));
      const f = t * n - i;
      const a = flight.samples[i]!;
      const b = flight.samples[i + 1]!;
      this.pose = {
        dolly: a.dolly + (b.dolly - a.dolly) * f,
        pitch: a.pitch + (b.pitch - a.pitch) * f,
        x: a.x + (b.x - a.x) * f,
        y: a.y + (b.y - a.y) * f,
        yaw: a.yaw + (b.yaw - a.yaw) * f,
      };
      for (const id of this.depthFlights.keys()) {
        const depthFlight = this.depthFlights.get(id)!;
        this.depths.set(id, this.depthAt(depthFlight, time));
      }
    }
    this.frameMoved();
    this.scheduleShadows();
    this.cameraFrame = requestAnimationFrame(() => this.followCamera());
  }

  /** the plane index a host stands at, fractional while its depth moves */
  indexOf(id: Id): number {
    return this.depths.get(id) ?? this.planes.indexOf(id);
  }

  /** what a debugging probe reads each frame: the camera and every plane's depth */
  inspect(): {
    atRest: boolean;
    depths: Record<string, number>;
    origin: number;
    pose: Camera3DState;
  } {
    const depths: Record<string, number> = {};
    for (const id of this.hosts.keys()) {
      depths[id] = this.indexOf(id);
    }
    return {
      atRest: this.atRest,
      depths,
      origin: this.origin,
      pose: this.pose,
    };
  }

  /**
   * Call `fn` after the stack moves a plane: every camera frame, and every
   * frame a plane's depth changes. Whatever is placed by projection (an item
   * held under the pointer) re-projects here, so it stays put on screen.
   * Returns the unsubscribe.
   */
  onFrame(fn: () => void): () => void {
    this.frameListeners.add(fn);
    return () => this.frameListeners.delete(fn);
  }

  /** layout moved without a resize or a mutation: re-measure the shadows */
  invalidate(): void {
    this.invalidateSources();
  }

  /**
   * Stage space (`@space`): run `fn` with every plane laid flat, then put the
   * camera back. Synchronous, so nothing paints flat. Re-entrant: a region
   * measuring inside another's read is already flat.
   */
  read<T>(fn: () => T): T {
    if (this.atRest || this.flat) {
      return fn();
    }
    this.flat = true;
    // While a camera flight plays, the hosts carry no inline transform (the
    // platform draws them, `flight`): lifting the flight's effects lays them
    // flat with no style written, so a read mid-flight leaves nothing for a
    // style observer to answer
    const flying = this.cameraFlight !== null;
    if (!flying) {
      for (const el of this.hosts.values()) {
        el.style.transform = 'none';
      }
    }
    // a depth flight on the platform overrides the inline transform: its
    // effect is lifted for the read and put back, the animation untouched
    const lifted: { animation: Animation; effect: AnimationEffect }[] = [];
    for (const animation of [
      ...[...this.depthFlights.values()].map((f) => f.animation),
      ...(this.cameraFlight?.animations ?? []),
    ]) {
      if (animation.effect && !lifted.some((l) => l.animation === animation)) {
        lifted.push({ animation, effect: animation.effect });
        animation.effect = null;
      }
    }
    for (const el of [...this.sublayers.keys(), ...this.riders.keys()]) {
      el.style.translate = '';
    }
    try {
      return fn();
    } finally {
      this.flat = false;
      for (const { animation, effect } of lifted) {
        animation.effect = effect;
      }
      if (!flying) {
        for (const [id, el] of this.hosts) {
          this.write(id, el);
        }
      }
      this.writeDepth();
    }
  }

  setGapScale(scale: number): void {
    this.gapScale = scale;
    this.apply(this.pose);
  }

  setShadows(on: boolean): void {
    this.shadowsEnabled = on;
    this.apply(this.pose);
  }

  get size(): { height: number; width: number } {
    return { height: this.height, width: this.width };
  }

  /** a stage point on one plane to the screen: the inverse of `toStage` */
  toScreen(id: Id, x: number, y: number): { x: number; y: number } {
    if (this.atRest) {
      return { x, y };
    }
    const p = projection(
      this.pose,
      this.indexOf(id),
      this.width,
      this.height,
      this.gapScale,
      this.origin,
    ).transformPoint(new DOMPoint(x, y, 0, 1));
    return { x: p.x / p.w, y: p.y / p.w };
  }

  /** a pointer in stage space on one plane: where its ray meets that plane */
  toStage(id: Id, clientX: number, clientY: number): { x: number; y: number } {
    return screenToStage(
      this.pose,
      this.indexOf(id),
      this.width,
      this.height,
      clientX,
      clientY,
      this.gapScale,
      this.origin,
    );
  }

  /**
   * Fly plane `id` from depth `from` to depth `to`. At rest the depth is set
   * at once, since a flat stack shows no depth, and it holds, so the stack
   * spreads with every plane where it belongs; under reduced motion it is set
   * at once too.
   */
  private animateDepth(
    id: Id,
    from: number,
    to: number,
    duration: number,
    curve: Curve,
  ): void {
    this.depthFlights.get(id)?.animation.cancel();
    this.depthFlights.delete(id);
    if (to < from) {
      this.descending.add(id);
    } else {
      this.descending.delete(id);
    }
    const settle = (depth: number, done: boolean) => {
      if (done && depth === this.planes.indexOf(id)) {
        // back at its own depth: nothing to override
        this.depths.delete(id);
      } else {
        this.depths.set(id, depth);
      }
      const el = this.hosts.get(id);
      if (el) {
        this.write(id, el);
      }
      if (done) {
        this.descending.delete(id);
        for (const [rider, ride] of this.riders) {
          if (ride.plane === id) {
            this.riders.delete(rider);
          }
        }
      }
      if (this.riders.size || done) {
        this.writeDepth();
      }
      this.frameMoved();
      this.sourcesDirty = true;
      this.scheduleShadows();
    };
    const el = this.hosts.get(id);
    if (this.atRest || duration <= 0 || reducedMotion() || !el) {
      settle(to, true);
      return;
    }
    const ease = cubicBezier(curve);
    const ms = duration * 1000;
    // the flight rides the platform: the host's transform at each sampled
    // depth along the curve, as keyframes, so the compositor flies the
    // plane while the main thread is free. The stack follows the
    // animation's clock for its own bookkeeping (followDepths)
    const flight = {
      animation: null as unknown as Animation,
      ease,
      from,
      ms,
      to,
    };
    const animation = el.animate(this.depthKeyframes(flight), {
      duration: ms,
      fill: 'both',
    });
    flight.animation = animation;
    this.depthFlights.set(id, flight);
    settle(from, false);
    this.followDepths();
    // the landing on the platform's own word, not a frame later: a test
    // or a host that waits for the animations to settle reads the plane
    // at its new depth as soon as they have
    void animation.finished
      .then(() => {
        if (this.depthFlights.get(id)?.animation === animation) {
          this.followDepths();
        }
      })
      .catch(() => undefined);
  }

  /** the host's transform at each sampled depth of a flight, linear between samples */
  private depthKeyframes(flight: {
    ease: (t: number) => number;
    from: number;
    to: number;
  }): Keyframe[] {
    const samples = 24;
    const frames: Keyframe[] = [];
    for (let i = 0; i <= samples; i++) {
      const t = i / samples;
      const depth = flight.from + (flight.to - flight.from) * flight.ease(t);
      frames.push({
        easing: 'linear',
        offset: t,
        transform: planeCss(
          this.pose,
          depth,
          this.width,
          this.height,
          this.gapScale,
          this.origin,
        ),
      });
    }
    return frames;
  }

  /**
   * Each frame a depth flight plays: read where its animation stands, keep
   * the fractional depth that riders, projections and shadows read, and
   * land it once the platform has finished it. Nothing of the host's is
   * written here while it flies.
   */
  private followDepths(): void {
    cancelAnimationFrame(this.depthFrame);
    if (!this.depthFlights.size) {
      return;
    }
    if (this.cameraFlight) {
      // the camera flight's follow reads the depths off its own clock,
      // and its landing writes every host
      this.depthFrame = requestAnimationFrame(() => this.followDepths());
      return;
    }
    for (const [id, flight] of [...this.depthFlights]) {
      const { animation, ease, from, ms, to } = flight;
      const time = animation.currentTime;
      const t =
        animation.playState === 'finished' || typeof time !== 'number'
          ? 1
          : Math.min(1, Math.max(0, time / ms));
      const done = t >= 1;
      const depth = done ? to : from + (to - from) * ease(t);
      if (done) {
        this.depthFlights.delete(id);
      }
      this.depths.set(id, depth);
      if (done) {
        if (depth === this.planes.indexOf(id)) {
          this.depths.delete(id);
        }
        const el = this.hosts.get(id);
        if (el) {
          // the landing is written inline before the animation goes, so no
          // frame shows the host without it
          this.write(id, el);
          animation.cancel();
        }
        this.descending.delete(id);
        for (const [rider, ride] of this.riders) {
          if (ride.plane === id) {
            this.riders.delete(rider);
          }
        }
      }
      if (this.riders.size || done) {
        this.writeDepth();
      }
      this.frameMoved();
      this.sourcesDirty = true;
      this.scheduleShadows();
    }
    if (this.depthFlights.size) {
      this.depthFrame = requestAnimationFrame(() => this.followDepths());
    }
  }

  /** the engine is playing a finite animation somewhere on the stack */
  private engineMoving(): boolean {
    const own = new Set([
      ...[...this.depthFlights.values()].map((flight) => flight.animation),
      ...(this.cameraFlight?.animations ?? []),
    ]);
    return (
      this.stage
        ?.getAnimations({ subtree: true })
        .some(
          (a) =>
            !own.has(a) &&
            a.playState === 'running' &&
            a.effect?.getComputedTiming().endTime !== Infinity,
        ) ?? false
    );
  }

  // What changes only when the stack leaves or returns to rest. While it
  // moves, each plane is a promoted layer that the compositor scales rather
  // than re-rasterizing at every new size; at rest the hint goes, so text is
  // rasterized sharp again.
  private enterRest(rest: boolean): void {
    this.atRest = rest;
    // pulled apart in 3D, the planes under an occluder show: they render
    // again, and are covered again once the stack is back at rest
    for (const el of this.occluders.keys()) {
      if (rest) {
        // judged a frame on, once the planes are written flat again
        requestAnimationFrame(() => this.coverUnder(el));
      } else {
        this.uncover(el);
      }
    }
    if (this.stage) {
      this.stage.style.perspective = rest ? '' : `${PERSPECTIVE}px`;
      this.stage.toggleAttribute('data-at-rest', rest);
    }
    this.root?.toggleAttribute('data-stack-moving', !rest);
    for (const el of this.hosts.values()) {
      el.style.willChange = rest ? '' : 'transform';
    }
    this.cropsDirty = true;
  }

  private frameMoved(): void {
    for (const fn of this.frameListeners) {
      fn();
    }
  }

  private invalidateSources(): void {
    this.sourcesDirty = true;
    if (!this.atRest || this.lifted.size) {
      this.scheduleShadows();
    } else {
      this.schedulePrepare();
    }
  }

  private prepareTask = 0;

  /**
   * At rest, lit shadows are built while the page is idle, whenever what
   * casts may have changed: a camera flight then lifts off with them drawn,
   * instead of reading layout and rastering blurs in its first frame. Only
   * when the page is truly idle: flat, nothing shows them, and a flight
   * measures what is stale as it lifts off, so work that may never be
   * drawn never takes a frame from what the hand is doing. Where there is
   * no idle callback (Safari) nothing is built ahead
   */
  private schedulePrepare(): void {
    if (
      !(this.shadows instanceof LitShadows) ||
      !this.shadowsEnabled ||
      typeof requestIdleCallback !== 'function'
    ) {
      return;
    }
    cancelIdle(this.prepareTask);
    const step = (startIndex: number) => {
      this.prepareTask = whenIdle((deadline) => {
        if (
          !this.atRest ||
          !this.stage ||
          !(this.shadows instanceof LitShadows)
        ) {
          return;
        }
        if (this.sourcesDirty) {
          this.measureSources();
        }
        if (deadline.timeRemaining() < 4) {
          step(startIndex);
          return;
        }
        const next = this.shadows.prepare(
          this.shadowFrame(0),
          deadline,
          startIndex,
        );
        if (next >= 0) {
          step(next);
        }
      });
    };
    step(0);
  }

  /** the elements standing lifted off their planes (`lift`) */
  private lifted = new Set<HTMLElement>();

  /**
   * Directive: stand this element `gaps` plane gaps above its plane, for its
   * shadow: it casts onto the planes below as if it stood that high, at any
   * pose, flat included, at full darkness. Something moved to the next plane
   * to make room, such as a pane that slides over the board, reads as in
   * front by its shadow alone. Zero puts it back on its plane.
   */
  lift = modifier((el: HTMLElement, [gaps]: [number]) => {
    if (gaps > 0) {
      el.dataset['shadowLift'] = String(gaps);
      el.setAttribute('data-shadow', '');
      this.lifted.add(el);
    } else {
      delete el.dataset['shadowLift'];
      this.lifted.delete(el);
    }
    this.invalidateSources();
    this.scheduleShadows();
    return () => {
      this.lifted.delete(el);
      this.invalidateSources();
      this.scheduleShadows();
    };
  });

  /**
   * The casters' boxes in stage space: read with the planes laid flat, so
   * they include whatever transform the engine has a caster flying with. A
   * caster that can't be seen casts nothing, such as a card held unseen while
   * the copy in hand settles onto it.
   */
  private measureSources(): void {
    this.sourcesDirty = false;
    const stage = this.stage;
    if (!stage) {
      return;
    }
    const casters: { el: HTMLElement; index: number; plane: Id }[] = [];
    for (const plane of this.planes) {
      const host = this.hosts.get(plane);
      if (!host) {
        continue;
      }
      for (const el of host.querySelectorAll<HTMLElement>(this.casters)) {
        // a surface inside a caster on the same plane is part of it
        const outer = el.parentElement?.closest(this.casters);
        if (outer && host.contains(outer)) {
          continue;
        }
        // observing reports once at once, so only newcomers are observed
        if (!this.observed.has(el)) {
          this.observed.add(el);
          this.sourceSizes?.observe(el);
        }
        if (
          el.checkVisibility({
            opacityProperty: true,
            visibilityProperty: true,
          })
        ) {
          casters.push({ el, index: this.indexOf(plane), plane });
        }
      }
    }
    this.sources = this.read(() => {
      const origin = stage.getBoundingClientRect();
      return casters.flatMap(({ el, index, plane }) => {
        const r = el.getBoundingClientRect();
        return r.width && r.height
          ? [
              {
                el,
                index,
                plane,
                lift: parseFloat(el.dataset['shadowLift'] ?? '') || 0,
                radius:
                  parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0,
                rect: {
                  height: r.height,
                  width: r.width,
                  x: r.x - origin.x,
                  y: r.y - origin.y,
                },
              },
            ]
          : [];
      });
    });
  }

  private renderShadows(): void {
    if (this.cameraFlight && this.shadows instanceof LitShadows) {
      // the flight's own animations stand the shadows on its clock
      return;
    }
    const spread = spreadOf(this.pose) * this.gapScale;
    if (!this.shadowsEnabled || (spread < 0.002 && !this.lifted.size)) {
      this.shadows.hide();
      return;
    }
    if (this.sourcesDirty) {
      this.measureSources();
    }
    this.shadows.render(this.shadowFrame(spread));
    // a shadow follows its caster through a move the engine plays, then stops
    // measuring once the move ends
    if (this.engineMoving()) {
      this.invalidateSources();
    }
  }

  private shadowFrame(spread: number) {
    return {
      depthOf: (plane: string) => this.indexOf(plane as Id),
      gapScale: this.gapScale,
      height: this.height,
      pose: this.pose,
      sources: this.sources,
      spread,
      width: this.width,
    };
  }

  // Shadows exist only while the planes stand apart; flat, the layers stay
  // hidden. One paint per frame, whoever asked for it.
  private scheduleShadows(): void {
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(() => this.renderShadows());
  }

  /** stand `el` `fraction` of a plane gap above its plane (`MeasureSpace.sublayer`) */
  sublayer(el: HTMLElement, fraction: number): void {
    if (fraction > 0) {
      this.sublayers.set(el, fraction);
    } else if (this.sublayers.delete(el)) {
      el.style.translate = '';
    } else {
      return;
    }
    const scope = el.parentElement?.closest<HTMLElement>('[data-choreo-clip]');
    if (scope) {
      this.scopeOf(scope);
    }
    // a region stands its layers on every pass, the pass a render may have
    // rewritten their styles or moved them in: the depth and crops are
    // written again once, after the pass, before the frame paints
    this.cropsDirty = true;
    if (!this.depthQueued) {
      this.depthQueued = true;
      queueMicrotask(() => {
        this.depthQueued = false;
        this.writeDepth();
      });
    }
  }

  /**
   * `el` arrived where it lands from plane `plane` (`MeasureSpace.ride`): if
   * that plane is on its way down, `el` rides it, standing at its depth
   * until the plane sinks below `el`'s own
   */
  ride(el: HTMLElement, plane: string): void {
    const id = plane as Id;
    const on = this.planeOf(el);
    if (!this.descending.has(id) || on === undefined || this.riders.has(el)) {
      return;
    }
    this.riders.set(el, { on, plane: id });
    this.writeDepth();
  }

  /** let risen plane `id` sink to `depth` when it is let go, not where it rose from */
  land(id: Id, depth: number): void {
    this.landing.set(id, depth);
  }

  /** how far above its plane, in planes, a layer of order `order` stands */
  orderDepth(order: number): number {
    return sublayerOf(order) * this.fit();
  }

  /** how far above its plane, in planes, the layer holding `el` stands */
  layerDepth(el: Element | null): number {
    for (let at = el; at; at = at.parentElement) {
      const fraction = this.sublayers.get(at as HTMLElement);
      if (fraction !== undefined) {
        return fraction * this.fit();
      }
    }
    return 0;
  }

  /** a tall group closes up so its top layer stays well below the next plane */
  private fit(): number {
    const tallest = Math.max(0, ...this.sublayers.values()) + SUBLAYER;
    return Math.min(1, SUBLAYER_REACH / tallest);
  }

  /**
   * An element that covers the stage, or stops covering it. While it does,
   * and once it has landed opaque over the whole stage with the stack at
   * rest, what it covers stops rendering: the planes below its own, and
   * what comes before it on its own plane (see `occlusion.ts`). When it
   * stops, everything comes back at once, before it leaves. Returns what
   * withdraws it.
   *
   *   {{someModifier (fn stack.occlude) covering}}  →  stack.occlude(el, covering)
   */
  occlude = (el: HTMLElement, covering: boolean): (() => void) => {
    this.uncover(el);
    this.occluders.delete(el);
    if (!covering) {
      el.removeAttribute('data-choreo-occluder');
      return () => undefined;
    }
    this.occluders.set(el, null);
    // what it is doing, for the devtools: landing, covering, or standing
    // short of the stage
    el.setAttribute('data-choreo-occluder', 'landing');
    // it is judged once it has landed, by how it stands then: the motion
    // that brings it in has started a frame on, and is waited for by its
    // own promise, never by looking every frame (each look reads its style
    // and box, and with the page changing under it that is a layout of the
    // whole page). Standing short, it is looked at once more
    requestAnimationFrame(() => {
      void landed(el).then(() =>
        requestAnimationFrame(() => {
          if (!this.coverUnder(el)) {
            setTimeout(() => this.coverUnder(el), SHORT_RETRY_MS);
          }
        }),
      );
    });
    return () => {
      this.uncover(el);
      this.occluders.delete(el);
      el.removeAttribute('data-choreo-occluder');
    };
  };

  /** takes what it covers out of rendering, if it covers; says whether it does */
  private coverUnder(el: HTMLElement): boolean {
    if (!this.occluders.has(el) || this.occluders.get(el)) {
      return Boolean(this.occluders.get(el));
    }
    if (!this.atRest || !this.stage) {
      return false;
    }
    const plane = this.planeOf(el);
    const host = plane ? this.hosts.get(plane) : undefined;
    if (!plane || !host || !covers(el, this.stage.getBoundingClientRect())) {
      el.setAttribute('data-choreo-occluder', 'short');
      return false;
    }
    el.setAttribute('data-choreo-occluder', 'covering');
    const index = this.planes.indexOf(plane);
    const below = this.planes
      .slice(0, index)
      .map((id) => this.hosts.get(id))
      .filter((h): h is HTMLElement => Boolean(h));
    this.occluders.set(el, occlude(coveredBy(el, host, below)));
    return true;
  }

  private uncover(el: HTMLElement): void {
    const restore = this.occluders.get(el);
    if (restore) {
      restore();
      this.occluders.set(el, null);
    }
  }

  /** the plane an element is drawn on */
  private planeOf(el: Element): Id | undefined {
    for (let at: Element | null = el; at; at = at.parentElement) {
      for (const [id, host] of this.hosts) {
        if (host === at) {
          return id;
        }
      }
    }
    return undefined;
  }

  /** the layer a scope's leavers are locked in (`MeasureSpace.scopeLayer`) */
  scopeLayer(
    scope: HTMLElement,
    zIndex: number = stackOf('home'),
  ): HTMLElement {
    const entry = this.scopeOf(scope);
    if (!entry.layer?.isConnected) {
      const layer = document.createElement('div');
      layer.setAttribute('data-choreo-scope-layer', '');
      Object.assign(layer.style, {
        inset: '0',
        pointerEvents: 'none',
        position: 'absolute',
        zIndex: String(zIndex),
      });
      scope.append(layer);
      entry.layer = layer;
    }
    this.cropsDirty = true;
    this.writeDepth();
    return entry.layer;
  }

  private scopeOf(scope: HTMLElement): { crop: string; layer?: HTMLElement } {
    let entry = this.scopes.get(scope);
    if (!entry) {
      // the crop the scope declares, read before depth ever lifts it off
      const crop = getComputedStyle(scope).clipPath;
      entry = { crop: crop === 'none' ? '' : crop };
      this.scopes.set(scope, entry);
    }
    return entry;
  }

  /**
   * Write sub-plane depth: each sublayer's translate from the camera's
   * spread, the 3D path from it to its plane, and the crops it needs. At
   * rest, or measuring flat, all of it comes off and the plane is plain 2D.
   */
  private writeDepth(): void {
    for (const el of this.sublayers.keys()) {
      if (!el.isConnected) {
        this.sublayers.delete(el);
        this.cropsDirty = true;
      }
    }
    for (const scope of this.scopes.keys()) {
      if (!scope.isConnected) {
        this.scopes.delete(scope);
      }
    }
    for (const el of this.riders.keys()) {
      if (!el.isConnected) {
        this.riders.delete(el);
      }
    }
    const raised = new Set([...this.sublayers.keys(), ...this.riders.keys()]);
    const deep = !this.atRest && !this.flat && raised.size > 0;
    const gap = PLANE_GAP * spreadOf(this.pose) * this.gapScale;
    // the path from each sublayer up to its plane host keeps 3D, and the
    // host trades isolation for it: off rest its transform already contains
    // its shadow layer, and isolation would flatten the plane's depth
    const path = new Set<HTMLElement>();
    if (deep) {
      for (const el of raised) {
        for (let at = el.parentElement; at; at = at.parentElement) {
          path.add(at);
          if ([...this.hosts.values()].includes(at)) {
            break;
          }
        }
      }
    }
    for (const el of this.deepPaths) {
      if (!path.has(el)) {
        el.style.transformStyle = '';
        if ([...this.hosts.values()].includes(el)) {
          el.style.isolation = 'isolate';
          el.style.contain = PLANE_CONTAIN;
        }
      }
    }
    for (const el of path) {
      el.style.transformStyle = 'preserve-3d';
      if ([...this.hosts.values()].includes(el)) {
        el.style.isolation = 'auto';
        // paint containment flattens, as isolation does (ADR 021 §1.3)
        el.style.contain = PLANE_CONTAIN_DEEP;
      }
    }
    this.deepPaths = path;
    const fit = this.fit();
    let top = 0;
    for (const el of raised) {
      const own = (this.sublayers.get(el) ?? 0) * fit;
      const ride = this.riders.get(el);
      // a rider stands at the plane it rides until that plane is below it
      const depth = ride
        ? Math.max(own, this.indexOf(ride.plane) - this.indexOf(ride.on))
        : own;
      el.style.translate =
        deep && depth > 0 ? `0 0 ${(depth * gap).toFixed(2)}px` : '';
      if (!ride) {
        top = Math.max(top, own);
      }
    }
    for (const entry of this.scopes.values()) {
      if (entry.layer) {
        // a leaver stands over every layer of its scope, in depth too
        entry.layer.style.translate = deep
          ? `0 0 ${((top + SUBLAYER * fit) * gap).toFixed(2)}px`
          : '';
      }
    }
    if (
      this.cropsDirty ||
      [...this.scopes.keys()].some(
        (scope) => deep !== (scope.dataset['choreoDeep'] === ''),
      )
    ) {
      this.queueCrops();
    }
  }

  /**
   * The crops are written once, in a microtask after whatever asked for
   * them: a pass lifts a leaver into a scope's layer, stands its layers and
   * flies its planes in one synchronous barrier, and a crop reads every
   * layer's box, which laid the page out in the middle of it (30 ms of a
   * close's barrier) and again at the frame. After the barrier the one
   * layout the frame needs serves the crops too, and nothing paints in
   * between.
   */
  private queueCrops(): void {
    if (this.cropsQueued || this.writingCrops) {
      return;
    }
    this.cropsQueued = true;
    queueMicrotask(() => {
      this.cropsQueued = false;
      this.flushCrops();
    });
  }

  private flushCrops(): void {
    const dirty = this.cropsDirty;
    this.cropsDirty = false;
    const raised = [...this.sublayers.keys(), ...this.riders.keys()].some(
      (el) => el.isConnected,
    );
    const deep = !this.atRest && !this.flat && raised;
    // writing a crop measures flat, and the measure ends by writing depth
    // again: that inner write leaves the crops alone
    this.writingCrops = true;
    try {
      for (const [scope, entry] of this.scopes) {
        if (
          scope.isConnected &&
          (dirty || deep !== (scope.dataset['choreoDeep'] === ''))
        ) {
          this.writeCrops(scope, entry, deep);
        }
      }
    } finally {
      this.writingCrops = false;
    }
  }

  /**
   * A scope's crop, flat on the scope, or in depth on each layer in it,
   * translated into that layer's own box so it crops exactly where the
   * scope would have
   */
  private writeCrops(
    scope: HTMLElement,
    entry: { crop: string; layer?: HTMLElement },
    deep: boolean,
  ): void {
    const layers = [...this.sublayers.keys()].filter((el) =>
      scope.contains(el),
    );
    scope.toggleAttribute('data-choreo-deep', deep);
    if (!deep || !entry.crop) {
      scope.style.clipPath = '';
      for (const el of layers) {
        el.style.clipPath = '';
      }
      if (entry.layer) {
        entry.layer.style.clipPath = entry.crop;
      }
      return;
    }
    const inset = parseInset(entry.crop);
    scope.style.clipPath = 'none';
    if (entry.layer) {
      entry.layer.style.clipPath = entry.crop;
    }
    if (!inset) {
      return;
    }
    const boxes = this.read(() => ({
      layers: layers.map((el) => el.getBoundingClientRect()),
      scope: scope.getBoundingClientRect(),
    }));
    const s = boxes.scope;
    const window = {
      bottom: s.bottom - inset.bottom,
      left: s.left + inset.left,
      right: s.right - inset.right,
      top: s.top + inset.top,
    };
    layers.forEach((el, i) => {
      const b = boxes.layers[i]!;
      el.style.clipPath = `inset(${(window.top - b.top).toFixed(2)}px ${(
        b.right - window.right
      ).toFixed(2)}px ${(b.bottom - window.bottom).toFixed(2)}px ${(
        window.left - b.left
      ).toFixed(2)}px)`;
    });
  }

  private write(id: Id, el: HTMLElement): void {
    if (this.atRest) {
      el.style.transform = '';
      return;
    }
    // a host in a depth flight takes the pose through its keyframes, on the
    // clock it already has
    const flight = this.depthFlights.get(id);
    if (flight && !this.flat) {
      (flight.animation.effect as KeyframeEffect | null)?.setKeyframes(
        this.depthKeyframes(flight),
      );
    }
    el.style.transform = planeCss(
      this.pose,
      this.indexOf(id),
      this.width,
      this.height,
      this.gapScale,
      this.origin,
    );
  }
}

/** run `fn` when the page is idle, never by a deadline */
function whenIdle(fn: (deadline: IdleDeadline) => void): number {
  return requestIdleCallback(fn);
}

function cancelIdle(id: number): void {
  if (typeof cancelIdleCallback === 'function') {
    cancelIdleCallback(id);
  } else {
    clearTimeout(id);
  }
}

function reducedMotion(): boolean {
  return (
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
  );
}

/** a px `inset()` crop's four edges; anything else is left as it is */
function parseInset(
  crop: string,
): { bottom: number; left: number; right: number; top: number } | undefined {
  const m = /^inset\(([^)]*)\)$/.exec(crop.trim());
  if (!m || /round/.test(m[1]!)) {
    return undefined;
  }
  const v = m[1]!
    .trim()
    .split(/\s+/)
    .map((x) => parseFloat(x));
  if (v.some((n) => Number.isNaN(n)) || !v.length) {
    return undefined;
  }
  const [top, right = top, bottom = top, left = right] = v as [
    number,
    number?,
    number?,
    number?,
  ];
  return { bottom, left, right, top };
}
