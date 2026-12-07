/**
 * Carry: picking an item up off one plane of a `PlaneStack`, holding it on
 * another while the pointer moves, and letting it go onto a target, at any
 * camera pose (docs/adr/011-measure-plane-motion-in-stage-space.md §1.6).
 *
 * The carry owns the geometry and nothing else. It keeps where the item was
 * gripped in stage space, places the held element under the pointer on the
 * plane it rides on (and keeps it there while that plane rises or the camera
 * moves), and finds the target the item covers: the one under the item's
 * centre where the pointer's ray meets the plane it drops onto, which is the
 * target the item covers as seen. What is held, and where things stand after
 * a drop, are the app's state; the carry reports a drop and the app decides.
 *
 *   carry = new Carry({
 *     stack, from: 'subject', on: 'carry',
 *     targets: () => slots.map((s) => [s.id, s.box]),
 *     onDrop: (slot) => { … move the card to `slot`, or leave it where it was when null … },
 *   });
 *
 *   <header {{on 'pointerdown' (fn this.lift card)}}>   ← calls carry.lift(event, box)
 *   {{#if this.held}}<div {{carry.hand}}>…</div>{{/if}}  ← on the carry plane
 *
 * Targets can stand on more than one plane (a board's tiles on one, a
 * shelf's slots on another): a target may name its plane, and each is tested
 * where the pointer's ray meets its own plane. A lift may name the plane the
 * item stood on, when that is not `from`.
 *
 * Escape and a cancelled pointer let go with no target.
 *
 * A press that should also select (a card the person may only want to pick
 * out, say, for Quick Look) uses `press` instead of `lift`: the item lifts
 * only once the pointer has travelled `threshold` px while pressed, and a
 * release before that is a click, which lifts nothing.
 */
import { tracked } from '@glimmer/tracking';
import { modifier } from 'ember-modifier';

import type { PlaneStack } from './plane-stack.ts';
import type { StageRect } from './stack-camera.ts';

/** a drop target: what it is, its stage box, and the plane it stands on (default `from`) */
export type CarryTarget<Id extends string, Target> =
  | readonly [Target, StageRect]
  | readonly [Target, StageRect, Id];

export interface CarryOptions<Id extends string, Target> {
  /**
   * What finds the target: the held item's centre (default), which suits
   * targets the size of the item, or the pointer itself, which suits targets
   * of mixed sizes, such as a card carried to a small shelf slot.
   */
  aim?: 'centre' | 'pointer';
  /** the plane items are lifted from and dropped onto, unless they say otherwise */
  from: Id;
  /** the plane a held item rides on */
  on: Id;
  /** let go: the target the item lands in, or null to put it back */
  onDrop: (target: Target | null) => void;
  /** the stack the item is carried across */
  stack: PlaneStack<Id>;
  /**
   * Instead of `targets`: the target at the aimed point, given that point on
   * any plane. For targets that are not boxes, such as the edge of a tile a
   * drop would split.
   */
  targetAt?: (at: (plane: Id) => { x: number; y: number }) => Target | null;
  /** the drop targets, as stage boxes on their planes; read as the pointer moves */
  targets?: () => Iterable<CarryTarget<Id, Target>>;
  /**
   * How far, in px, the pointer must travel while pressed before `press`
   * lifts: the platforms' drag threshold. Default 6
   */
  threshold?: number;
}

export class Carry<Id extends string, Target = string> {
  /** while an item is held, the target it would land in if let go */
  @tracked over: Target | null = null;

  private box: StageRect = { h: 0, w: 0, x: 0, y: 0 };
  private el: HTMLElement | null = null;
  // where the item was gripped, in stage space, relative to its box
  private grab = { x: 0, y: 0 };
  private options: CarryOptions<Id, Target>;
  private pointer = { x: 0, y: 0 };

  constructor(options: CarryOptions<Id, Target>) {
    this.options = options;
  }

  /**
   * Directive for the held element, drawn on the `on` plane: it stands where
   * the item was lifted, follows the pointer, and lets go on release.
   */
  hand = modifier((el: HTMLElement) => {
    this.el = el;
    this.place();
    const unframe = this.options.stack.onFrame(() => this.follow());
    const move = (e: PointerEvent) => {
      this.pointer = { x: e.clientX, y: e.clientY };
      this.follow();
    };
    const up = () => this.release(this.targetUnder());
    const cancel = () => this.release(null);
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        cancel();
      }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', key);
    return () => {
      unframe();
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('keydown', key);
      this.el = null;
    };
  });

  /**
   * A press on an item that may become a carry: it lifts, and `onLift` runs,
   * once the pointer has travelled the threshold while still pressed; a
   * release before then is a click, and nothing lifts. Returns false for a
   * press that can't lift (not the primary button).
   */
  press(
    event: PointerEvent,
    box: StageRect,
    onLift: () => void,
    plane: Id = this.options.from,
  ): boolean {
    if (event.button !== 0) {
      return false;
    }
    const threshold = this.options.threshold ?? 6;
    const from = { x: event.clientX, y: event.clientY };
    const stop = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
    };
    const move = (e: PointerEvent) => {
      if (Math.hypot(e.clientX - from.x, e.clientY - from.y) < threshold) {
        return;
      }
      stop();
      // gripped where the press began, so the item doesn't jump to the
      // pointer; it follows from here
      if (this.lift(event, box, plane)) {
        this.pointer = { x: e.clientX, y: e.clientY };
        onLift();
      }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
    return true;
  }

  /**
   * Start a carry from a press on an item standing at `box`, in stage space
   * on `plane` (default `from`). Returns false for a press that can't lift
   * (not the primary button); the app shows the held element only when it
   * returns true.
   */
  lift(
    event: PointerEvent,
    box: StageRect,
    plane: Id = this.options.from,
  ): boolean {
    if (event.button !== 0) {
      return false;
    }
    event.preventDefault();
    const p = this.options.stack.toStage(plane, event.clientX, event.clientY);
    this.grab = { x: p.x - box.x, y: p.y - box.y };
    this.box = { ...box };
    this.pointer = { x: event.clientX, y: event.clientY };
    this.over = this.targetUnder();
    return true;
  }

  /** the held item under the pointer, on the plane it rides on as it stands now */
  private follow(): void {
    if (!this.el) {
      return;
    }
    const { on, stack } = this.options;
    const p = stack.toStage(on, this.pointer.x, this.pointer.y);
    this.box = { ...this.box, x: p.x - this.grab.x, y: p.y - this.grab.y };
    this.place();
    const over = this.targetUnder();
    if (over !== this.over) {
      this.over = over;
    }
  }

  private place(): void {
    const el = this.el;
    if (!el) {
      return;
    }
    el.style.left = `${this.box.x}px`;
    el.style.top = `${this.box.y}px`;
    el.style.width = `${this.box.w}px`;
    el.style.height = `${this.box.h}px`;
    this.options.stack.invalidate();
  }

  private release(target: Target | null): void {
    if (!this.el) {
      return;
    }
    this.el = null;
    this.over = null;
    this.options.onDrop(target);
  }

  private targetUnder(): Target | null {
    return stageTarget(this.options, this.pointer, this.grab, this.box);
  }
}

/** what finds a target: the parts of a carry's options the test reads */
export type StageTargeting<Id extends string, Target> = Pick<
  CarryOptions<Id, Target>,
  'aim' | 'from' | 'stack' | 'targetAt' | 'targets'
>;

/**
 * The first target under the aim (the item's centre, or the pointer) where
 * the pointer's ray meets that target's plane: the target aimed at as seen
 * (ADR 011 §1.6). Straight down from the plane it rides on would be a plane
 * gap's parallax away once the camera tilts; flat, the two are the same
 * point. `grab` is where the item was gripped, in stage space relative to
 * its box, and `size` the box's stage size.
 */
export function stageTarget<Id extends string, Target>(
  options: StageTargeting<Id, Target>,
  pointer: { x: number; y: number },
  grab: { x: number; y: number },
  size: { h: number; w: number },
): Target | null {
  const { aim = 'centre', from, stack, targetAt, targets } = options;
  const centres = new Map<Id, { x: number; y: number }>();
  const centreOn = (plane: Id) => {
    let c = centres.get(plane);
    if (!c) {
      const at = stack.toStage(plane, pointer.x, pointer.y);
      c =
        aim === 'pointer'
          ? at
          : { x: at.x - grab.x + size.w / 2, y: at.y - grab.y + size.h / 2 };
      centres.set(plane, c);
    }
    return c;
  };
  if (targetAt) {
    return targetAt(centreOn);
  }
  for (const [target, r, plane = from] of targets?.() ?? []) {
    const { x, y } = centreOn(plane);
    if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) {
      return target;
    }
  }
  return null;
}

/**
 * Carry's target test as a drag client's `resolve` (ADR 017 §1.5): the
 * surface under the pointer finds its own target, in stage space. The
 * carried record's box gives the size, its grip the grab; its sizes are
 * read as stage sizes, which is what a plane-stack source sends.
 */
export function stageResolve<Id extends string, Target extends string>(
  options: StageTargeting<Id, Target>,
): (
  point: { x: number; y: number },
  carried: { from: { h: number; w: number }; grip: { x: number; y: number } },
) => Target | null {
  return (point, { from, grip }) =>
    stageTarget(
      options,
      point,
      { x: grip.x * from.w, y: grip.y * from.h },
      from,
    );
}
