/**
 * GhostLayer: where what is carried is drawn (ADR 017 §1.2). It stands in
 * the topmost document of its composition, in the browser's top layer (a
 * manual popover), so it is above every surface without a z-index (ADR 014
 * §1.2), and it takes no input.
 *
 *   ghost = new GhostLayer(link, { timing: { land: DURATION.land, … } });
 *   <div {{ghost.host}}></div>
 *
 * It draws only from the face it is sent (§1.3, §1.4):
 *
 * - `element`: a clone of the source's element, in this document's own
 *   styles, found by its ref; only when the source shares this document.
 * - `html`: sanitized markup in a shadow root, with its CSS, so a card's
 *   styles can't reach the page or the page's the face.
 * - `chip`: a title and a count.
 *
 * It follows the broker's geometry directly, and plays landing and going
 * home as native animations from the app's timing (ADR 007 §1.4, ADR 011
 * §1.3), fading as it arrives so the redraw under it is hidden. Motion
 * never holds up state: the broker has reported the outcome before the
 * ghost lands.
 */
import { modifier } from 'ember-modifier';

import type { DragLink } from './drag-link.ts';
import type { Carried, GhostFace, Point, Rect } from './drag-protocol.ts';
import { join, type Pass, type PassHost } from './far.ts';
import { faceElement, sanitizeFace } from './ghost-face.ts';
import { boundsOf, measure } from './measure.ts';
import type { PlaneStack } from './plane-stack.ts';
import type { ChoreoNode, Sprite } from './types.ts';

/**
 * Where the layer stands when it isn't the browser's top layer: a plane of
 * a plane stack, the topmost (ADR 017 §1.2). Page points are converted into
 * it, so the face keeps its grip under the pointer at any camera pose, the
 * way Carry's hand did (ADR 011 §1.6).
 */
export interface GhostSpace {
  /**
   * read `fn` with the space laid flat, as a region in it measures (a plane
   * stack's `read`): where the face stands for a region that receives it
   */
  measure?: <T>(fn: () => T) => T;
  /** called while the space moves (a plane rising, the camera turning) */
  onFrame?: (fn: () => void) => () => void;
  /** after the face moves: what the space must redraw, such as shadows */
  placed?: () => void;
  /** a page point in the layer's own coordinates */
  toLocal: (p: Point) => Point;
}

export interface GhostLayerOptions {
  /** the easing of landing and going home (a CSS easing) */
  ease?: string;
  /** the face casts a shadow onto the planes below (`data-shadow`) */
  shadow?: boolean;
  /** a plane to stand on, instead of the top layer */
  space?: GhostSpace;
  /** durations, in ms */
  timing?: { fade?: number; home?: number; land?: number };
}

/** how a sent copy flies (`GhostLayer.send`) */
export interface SendOptions {
  /** how high the arc rises over the straight line, px; by default, with the distance */
  arc?: number;
  /** the peel off the element, ms */
  peel?: number;
  /** the throw, ms */
  travel?: number;
}

/** how many frames a throw is sampled in */
const THROW_FRAMES = 24;

/** ease in and out: the throw leaves gently, speeds, and slows into the target */
const easeInOut = (t: number) =>
  t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;

/**
 * The frames of a throw from box `a` into box `b`: its centre along a
 * quadratic arc rising over both ends; shrinking whole (one scale for both
 * axes) to fit `b`, most of it early, so what flies is a thumbnail; its
 * corner rounding toward `b`'s circle; fading over its last stretch. The
 * frames place the box by its corner (`transform-origin: 0 0`).
 */
export function throwFrames(
  a: Rect,
  b: Rect,
  { arc, radius = 12 }: { arc?: number; radius?: number } = {},
): Keyframe[] {
  let k = Math.min(b.w / Math.max(1, a.w), b.h / Math.max(1, a.h));
  let start = { x: a.x + a.w / 2, y: a.y + a.h / 2 };
  let end = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
  let distance = Math.hypot(end.x - start.x, end.y - start.y);
  let rise = arc ?? Math.min(160, Math.max(40, distance * 0.3));
  let control = {
    x: (start.x + end.x) / 2,
    y: Math.min(start.y, end.y) - rise,
  };
  let circle = Math.min(b.w, b.h) / 2;
  let frames: Keyframe[] = [];
  for (let i = 0; i <= THROW_FRAMES; i++) {
    let u = i / THROW_FRAMES;
    let t = easeInOut(u);
    let m = 1 - t;
    let cx = m * m * start.x + 2 * m * t * control.x + t * t * end.x;
    let cy = m * m * start.y + 2 * m * t * control.y + t * t * end.y;
    // shrinks ahead of its travel: a thumbnail by the top of the arc
    let scale = k + (1 - k) * (1 - u) * (1 - u);
    let corner = radius + (circle - radius) * t * t;
    frames.push({
      offset: u,
      transform: `translate(${cx - (a.w * scale) / 2}px, ${
        cy - (a.h * scale) / 2
      }px) scale(${scale})`,
      borderRadius: `${corner / scale}px`,
      // whole until it reaches the target, then gone into it
      opacity: u < 0.88 ? 1 : (1 - u) / 0.12,
    });
  }
  return frames;
}

const UNSAFE_CSS = /url\s*\(|expression\s*\(|@import|javascript:/i;

/** a copy of an element, as a face: filling the ghost's box */
function cloneFace(el: Element): HTMLElement {
  let clone = el.cloneNode(true) as HTMLElement;
  clone.removeAttribute('id');
  clone.style.margin = '0';
  clone.style.width = '100%';
  clone.style.height = '100%';
  clone.style.boxSizing = 'border-box';
  return clone;
}

/** how quickly the face eases into a new shape: the time constant, ms */
const SHAPE_TAU = 70;

const LAYER_STYLE = [
  'position: fixed',
  'inset: 0',
  'width: 100%',
  'height: 100%',
  'margin: 0',
  'padding: 0',
  'border: 0',
  'background: transparent',
  'overflow: visible',
  'pointer-events: none',
].join(';');

export class GhostLayer implements PassHost {
  private grip: Point | null = null;
  private item: HTMLElement | null = null;
  /**
   * The drop under way: the face as a leaver with the carried identity,
   * handed to the render pass the drop causes (ADR 019 §1.2's match). A
   * region that shows the item where it landed receives it, and the item
   * itself flies from the face's box; the face then goes at once.
   */
  private offered: Sprite | null = null;
  /** a region received the drop: the face has nothing to land */
  private received = false;
  private options: GhostLayerOptions;
  private point: Point | null = null;
  /** where the face stands, in the layer's own coordinates */
  private rect: Rect = { h: 0, w: 0, x: 0, y: 0 };
  /** the last box the broker gave, in page space */
  private target: Rect = { h: 0, w: 0, x: 0, y: 0 };
  /**
   * The face's size as drawn, easing toward the target's: a target that
   * previews where the item would land gives the face that shape, and it
   * grows or shrinks into it rather than jumping
   */
  private shape: { h: number; w: number } | null = null;
  private shaping: { frame: number; last: number } | null = null;
  private root: HTMLElement | null = null;
  private unframe: (() => void) | null = null;

  constructor(link: DragLink, options: GhostLayerOptions = {}) {
    this.options = options;
    link.on<{ face: GhostFace; rect: Rect }>('show', (b) =>
      this.show(b.face, b.rect),
    );
    link.on<{
      accepting?: boolean;
      grip?: Point;
      point?: Point;
      rect: Rect;
    }>('follow', (b) => {
      this.point = b.point ?? null;
      this.grip = b.grip ?? null;
      this.follow(b.rect);
      if (this.item) {
        this.item.dataset['accepting'] = String(Boolean(b.accepting));
      }
    });
    link.on<{ carried: Carried; rect: Rect }>('dropping', (b) =>
      this.offer(b.carried),
    );
    link.on<{ rect: Rect }>('land', (b) => this.land(b.rect));
    link.on<{ rect: Rect }>('home', (b) => this.settle(b.rect));
    link.on('hide', () => this.clear());
  }

  /** the drop is decided: join the render it causes as the carried item's leaver */
  private offer(carried: Carried): void {
    let item = this.item;
    let root = this.root;
    let id = carried.items[0]?.id;
    if (!item || !root || !id) {
      return;
    }
    let read = this.options.space?.measure ?? (<T>(fn: () => T) => fn());
    let box = read(() => measure(item));
    if (!box) {
      // the carried item has no box (hidden): there is nothing to lift
      return;
    }
    let initial = read(() => boundsOf(box!, root.getBoundingClientRect()));
    let node: ChoreoNode = {
      element: item,
      exitComplete: () => undefined,
      id,
      isPresent: false,
      layoutKey: `ghost:${id}`,
      release: () => undefined,
      role: 'ghost',
    };
    this.offered = {
      element: item,
      id,
      initial,
      node,
      role: 'ghost',
      type: 'removed',
    };
    this.received = false;
    join(this);
  }

  /** phase 1 of the barrier: the face, as a leaver */
  measurePass(): Pass | undefined {
    let root = this.root;
    if (!this.offered || !root) {
      this.offered = null;
      return undefined;
    }
    return {
      claimed: [],
      host: this,
      inserted: [],
      kept: [],
      removed: [this.offered],
      root,
    };
  }

  /** phase 3: received somewhere, the face goes; otherwise it lands itself */
  planPass(pass: Pass): void {
    this.received = pass.removed.some((s) => s.sent);
    this.offered = null;
    if (this.received) {
      // after the barrier: the region that received it copies the face as
      // the item's old skin while it is still here
      queueMicrotask(() => {
        if (this.received) {
          this.clear();
        }
      });
    }
  }

  /** the broker's landing: nothing to do once a region flew the item */
  private async land(to: Rect): Promise<void> {
    if (this.received) {
      this.received = false;
      this.clear();
      return;
    }
    await this.settle(to);
  }

  /** the layer's element, in the topmost document */
  host = modifier((el: HTMLElement) => {
    this.root = el;
    el.style.cssText = this.options.space
      ? LAYER_STYLE.replace('position: fixed', 'position: absolute')
      : LAYER_STYLE;
    el.dataset['ghostLayer'] = '';
    return () => {
      this.clear();
      if (this.root === el) {
        this.root = null;
      }
    };
  });

  /**
   * Draw the face again, from `el`: what is carried now shows as `el` does,
   * such as the format the target under it would show the item in. Only an
   * element face is redrawn, and only while one is drawn.
   */
  redraw(el: Element): void {
    let item = this.item;
    if (!item || item.dataset['ghost'] !== 'element') {
      return;
    }
    item.replaceChildren(cloneFace(el));
    // the face is already lifted: an app's lift pose holds rather than
    // playing again on the new face (`[data-ghost][data-redrawn] > *`)
    item.dataset['redrawn'] = '';
  }

  /**
   * Send a copy of `el` from one page rect into another, with no hand: a
   * thrown copy, for an item that goes somewhere by a key or a command (a
   * card copied to a clipboard) rather than by a drag. The copy peels off
   * the element, which stays where it is, then travels on an arc, by
   * transform alone so nothing in it reflows, shrinking whole into the
   * target and rounding toward its corner, and fades as it goes in.
   * Answers once it has arrived. Nothing is sent while a carry's face is
   * drawn.
   */
  async send(
    el: Element,
    from: Rect,
    to: Rect,
    options: SendOptions = {},
  ): Promise<void> {
    if (this.item || !this.root) {
      return;
    }
    let item = this.create('element');
    // its own flight, not a lift: an app's lift pose leaves it be
    item.dataset['sent'] = '';
    item.append(cloneFace(el));
    this.mount(item);
    // it flies on its own clock, not the pointer's or the space's
    this.unframe?.();
    this.unframe = null;
    let a = this.local(from);
    let b = this.local(to);
    this.rect = a;
    item.style.width = `${a.w}px`;
    item.style.height = `${a.h}px`;
    item.style.transformOrigin = '0 0';
    item.style.transform = `translate(${a.x}px, ${a.y}px)`;
    let radius = parseFloat(getComputedStyle(el).borderRadius) || 0;
    let reduced = this.reduced;
    let peel = reduced ? 0 : (options.peel ?? 140);
    let travel = reduced ? 0 : (options.travel ?? 460);
    let face = item.firstElementChild as HTMLElement | null;
    if (face) {
      // the face clips itself and keeps its corner, so its peel shows
      face.style.overflow = 'hidden';
      face.style.borderRadius = 'inherit';
      // peeled off: it grows a little, tilts and casts a shadow, then
      // squares up as it flies
      face.animate(
        [
          { boxShadow: 'none', transform: 'none' },
          {
            boxShadow: 'var(--ghost-send-shadow, 0 18px 40px rgb(0 0 0 / 22%))',
            offset: peel / Math.max(1, peel + travel),
            transform: 'scale(1.04) rotate(-2deg)',
          },
          {
            boxShadow: 'var(--ghost-send-shadow, 0 18px 40px rgb(0 0 0 / 22%))',
            transform: 'none',
          },
        ],
        { duration: peel + travel, easing: 'ease-out', fill: 'forwards' },
      );
    }
    item.style.borderRadius = `${radius}px`;
    let flight = item.animate(throwFrames(a, b, { arc: options.arc, radius }), {
      delay: peel,
      duration: travel,
      easing: 'linear',
      fill: 'both',
    });
    await flight.finished.catch(() => undefined);
    if (this.item === item) {
      this.clear();
    }
  }

  /** whether anything is drawn: for tests and tooling */
  get showing(): boolean {
    return Boolean(this.item);
  }

  private get reduced(): boolean {
    return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  }

  private show(face: GhostFace, rect: Rect): { drawn: string } {
    let root = this.root;
    if (!root) {
      throw new Error('the ghost layer has no host');
    }
    this.clear();
    let item = this.create(face.type);
    this.draw(item, face);
    if (item.dataset['ghost'] !== 'element') {
      // a redrawn face has no styles of the page's: it gets a card's box,
      // clipped, in the colours the page offers through these properties
      item.style.overflow = 'hidden';
      item.style.borderRadius = 'var(--ghost-face-radius, 12px)';
      item.style.background = 'var(--ghost-face-background, Canvas)';
      item.style.color = 'var(--ghost-face-color, CanvasText)';
      item.style.font = 'var(--ghost-face-font, 13px/1.35 system-ui)';
    }
    this.mount(item);
    this.follow(rect);
    return { drawn: item.dataset['ghost'] ?? face.type };
  }

  /** a face's box, empty */
  private create(type: string): HTMLElement {
    let item = document.createElement('div');
    item.dataset['ghost'] = type;
    item.style.cssText =
      'position:absolute;left:0;top:0;box-sizing:border-box;pointer-events:none;';
    if (this.options.shadow) {
      item.dataset['shadow'] = '';
    }
    return item;
  }

  /** a face put on the layer, following its space as that moves */
  private mount(item: HTMLElement): void {
    let root = this.root!;
    root.append(item);
    this.item = item;
    this.point = null;
    let space = this.options.space;
    if (space) {
      this.unframe =
        space.onFrame?.(() => this.follow(this.rect, true)) ?? null;
    } else if (!root.matches(':popover-open') && 'showPopover' in root) {
      root.setAttribute('popover', 'manual');
      root.showPopover();
    }
  }

  private draw(item: HTMLElement, face: GhostFace): void {
    if (face.type === 'element') {
      let el = faceElement(face.ref);
      if (el) {
        item.append(cloneFace(el));
        return;
      }
      // not in this document: nothing to clone, so a plain chip
      face = { title: '', type: 'chip' };
      item.dataset['ghost'] = 'chip';
    }
    if (face.type === 'html') {
      let shadow = item.attachShadow({ mode: 'open' });
      if (!face.css) {
        // markup sent without its stylesheet still reads as a card: no
        // control chrome, icons and images in bounds
        let base = document.createElement('style');
        base.textContent =
          ':host{display:block;padding:12px}button,svg{display:none}img{max-width:100%;height:auto}';
        shadow.append(base);
      } else if (!UNSAFE_CSS.test(face.css)) {
        let style = document.createElement('style');
        style.textContent = face.css;
        shadow.append(style);
      }
      shadow.append(sanitizeFace(face.html));
      return;
    }
    let title = document.createElement('span');
    title.dataset['ghostTitle'] = '';
    title.textContent = face.title;
    item.append(title);
    if (face.count && face.count > 1) {
      let count = document.createElement('span');
      count.dataset['ghostCount'] = '';
      count.textContent = String(face.count);
      item.append(count);
    }
  }

  /** a page rect in the layer's coordinates: by its corner, at its size */
  private local(rect: Rect): Rect {
    let space = this.options.space;
    if (!space) {
      return rect;
    }
    let p = space.toLocal({ x: rect.x, y: rect.y });
    return { ...rect, x: p.x, y: p.y };
  }

  /**
   * Stand at a page rect, or, given the pointer, with the grip under it (on
   * a plane, where its ray meets the plane), at the size the face is easing
   * into. `again` re-places from the last pointer as the space moves.
   */
  private follow(rect: Rect, again = false): void {
    if (!again) {
      this.target = rect;
      this.reshape(rect.w, rect.h);
    }
    this.stand();
  }

  private stand(): void {
    let { point, grip } = this;
    let space = this.options.space;
    let size = this.shape ?? this.target;
    if (point && grip) {
      let p = space ? space.toLocal(point) : point;
      this.place({
        h: size.h,
        w: size.w,
        x: p.x - grip.x * size.w,
        y: p.y - grip.y * size.h,
      });
    } else {
      this.place({ ...this.local(this.target), h: size.h, w: size.w });
    }
  }

  /** ease the face's size toward w × h, a frame at a time */
  private reshape(w: number, h: number): void {
    let shape = this.shape;
    if (!shape || this.reduced) {
      this.stopShaping();
      this.shape = { h, w };
      return;
    }
    if (this.shaping || (shape.w === w && shape.h === h)) {
      return;
    }
    let tick = (now: number) => {
      let run = this.shaping;
      let current = this.shape;
      if (!run || !current) {
        return;
      }
      let dt = run.last ? now - run.last : 16;
      run.last = now;
      let k = 1 - Math.exp(-dt / SHAPE_TAU);
      let { w: tw, h: th } = this.target;
      current.w += (tw - current.w) * k;
      current.h += (th - current.h) * k;
      if (Math.abs(tw - current.w) < 0.5 && Math.abs(th - current.h) < 0.5) {
        current.w = tw;
        current.h = th;
        this.shaping = null;
      } else {
        run.frame = requestAnimationFrame(tick);
      }
      this.stand();
    };
    this.shaping = { frame: requestAnimationFrame(tick), last: 0 };
  }

  private stopShaping(): void {
    if (this.shaping) {
      cancelAnimationFrame(this.shaping.frame);
      this.shaping = null;
    }
  }

  private place(rect: Rect): void {
    this.rect = rect;
    let item = this.item;
    if (!item) {
      return;
    }
    item.style.transform = `translate(${rect.x}px, ${rect.y}px)`;
    item.style.width = `${rect.w}px`;
    item.style.height = `${rect.h}px`;
    this.options.space?.placed?.();
  }

  /**
   * Fly to `to`, easing out of the lift's pose on the way, and answer once
   * there: the broker then reveals the item, under the face, so the face
   * fades over the item itself and the place never dips to transparent.
   */
  private async settle(to: Rect): Promise<void> {
    let item = this.item;
    if (!item) {
      return;
    }
    let { ease = 'cubic-bezier(0.2, 0, 0, 1)', timing = {} } = this.options;
    let reduced = this.reduced;
    let from = this.rect;
    to = this.local(to);
    this.stopShaping();
    this.unframe?.();
    this.unframe = null;
    let travel = item.animate(
      [
        {
          height: `${from.h}px`,
          transform: `translate(${from.x}px, ${from.y}px)`,
          width: `${from.w}px`,
        },
        {
          height: `${to.h}px`,
          transform: `translate(${to.x}px, ${to.y}px)`,
          width: `${to.w}px`,
        },
      ],
      {
        duration: reduced ? 0 : (timing.land ?? 280),
        easing: ease,
        fill: 'forwards',
      },
    );
    // the face's own pose (a tilt, a grow, the app's lift) eases back to
    // none as it travels, so it lands square, at the item's size
    // (always: a pose still playing in, or one about to start, ends here)
    let face = item.firstElementChild as HTMLElement | null;
    face?.animate(
      [{ transform: getComputedStyle(face).transform }, { transform: 'none' }],
      {
        duration: reduced ? 0 : (timing.land ?? 280),
        easing: ease,
        fill: 'forwards',
      },
    );
    await travel.finished.catch(() => undefined);
    void this.fadeOut(item, timing.fade ?? 120);
  }

  /** fade the landed face over what was revealed under it, then clear */
  private async fadeOut(item: HTMLElement, duration: number): Promise<void> {
    let fade = item.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration,
      easing: 'ease-in',
      fill: 'forwards',
    });
    await fade.finished.catch(() => undefined);
    if (this.item === item) {
      this.clear();
    }
  }

  private clear(): void {
    this.offered = null;
    this.stopShaping();
    this.shape = null;
    this.unframe?.();
    this.unframe = null;
    this.item?.remove();
    this.item = null;
    this.options.space?.placed?.();
    let root = this.root;
    if (root?.matches(':popover-open')) {
      root.hidePopover();
    }
  }
}

/**
 * A ghost layer standing on a plane of a plane stack: points convert by
 * inverting the plane's projection, the face follows as the stack moves,
 * and shadows redraw as it does.
 */
export function planeSpace<Id extends string>(
  stack: PlaneStack<Id>,
  plane: Id,
): GhostSpace {
  return {
    measure: (fn) => stack.read(fn),
    onFrame: (fn) => stack.onFrame(fn),
    placed: () => stack.invalidate(),
    toLocal: (p) => stack.toStage(plane, p.x, p.y),
  };
}
