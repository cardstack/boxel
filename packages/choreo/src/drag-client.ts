/**
 * DragClient: one document's end of the drag protocol (ADR 017). It makes
 * that document's elements sources and targets, and answers the broker for
 * them. It is the same on any link, direct or across a document edge,
 * except for one thing: a source's own element is a face only when the
 * ghost layer shares its document (§1.3); on any other link the client
 * sends the element's markup instead.
 *
 *   drag = new DragClient(link);
 *
 *   <article {{drag.source carried=this.carried onRelease=this.released}}>
 *   <section {{drag.target id='shelf' accepts=this.accepts}}>
 *
 * A source keeps pointer capture from lift to release (§1.1), hides nothing
 * itself (it is marked `data-drag-source="held"` once the ghost has drawn
 * it, and the app styles that), and is restored on any failure (§1.6).
 *
 * A target is found under the point the broker sends, in this document's
 * coordinates (§1.5): by its element's box, or by `resolve`, which is where
 * a plane stack's stage-space test goes (ADR 011 §1.6).
 */
import { modifier } from 'ember-modifier';

import type { DragLink } from './drag-link.ts';
import type {
  Carried,
  Effect,
  GhostFace,
  Offer,
  Point,
  Rect,
} from './drag-protocol.ts';
import { contains } from './drag-protocol.ts';
import { registerFaceElement, releaseFaceElement } from './ghost-face.ts';

/** what a source says it carries; the client adds where it stood and the grip */
export type Carrying = Omit<Carried, 'face' | 'from' | 'grip'> & {
  face?: GhostFace;
};

export interface SourceArgs {
  carried: Carrying | (() => Carrying);
  /** the element the ghost draws, when it isn't the pressed one (default the pressed element) */
  faceElement?: Element;
  /** where the item stands, in this document's coordinates (default the element's box) */
  from?: Rect;
  /**
   * Where the press gripped it, as a fraction of its box (default measured
   * on the page). A plane-stack source measures it in stage space, where
   * the page's distances are not the plane's once the camera tilts.
   */
  grip?: Point;
  /** once the ghost has drawn it: the original may now hide */
  onLift?: () => void;
  /** a target took it */
  onRelease?: (r: { effect: Effect; surface: string; target: string }) => void;
  /** it went back where it was */
  onRestore?: () => void;
  /** how far, in px, the pointer travels while pressed before it lifts (default 6) */
  threshold?: number;
}

export interface TargetArgs {
  /** whether it takes this, and how; an effect the source doesn't permit is refused */
  accepts: (carried: Carried) => Effect | null;
  /** it takes it: where the item lands, in this document's coordinates (default its box) */
  adopt?: (carried: Carried, effect: Effect) => Rect | void;
  id: string;
  /** what is carried came over it, or left (null) */
  onOver?: (carried: Carried | null) => void;
  /** where the item would land in it, for the ghost to take that shape; none keeps its own */
  preview?: (carried: Carried) => Rect | null;
  /** the ghost has landed: the item may show */
  reveal?: () => void;
}

export interface DragClientOptions {
  /** for a target `resolve` found: whether it takes this, and how */
  accepts?: (target: string, carried: Carried) => Effect | null;
  /** for a target `resolve` found: it takes it, and where the item lands */
  adopt?: (target: string, carried: Carried, effect: Effect) => Rect;
  /** for a target `resolve` found: what is carried came over it, or left it (null) */
  onOver?: (target: string | null, carried: Carried | null) => void;
  /**
   * for a target `resolve` found: where the item would land there, in this
   * document's coordinates, so the ghost takes that shape while it is over
   * it (the offer's `preview`); none keeps the shape it was lifted at
   */
  preview?: (target: string, carried: Carried) => Rect | null;
  /**
   * Instead of element boxes: the target at a point in this document's
   * coordinates, such as a plane stack's stage-space test (`stageResolve`).
   * A target it names that no element registered is answered by
   * `accepts`, `adopt` and `reveal` here.
   */
  resolve?: (point: Point, carried: Carried) => string | null;
  /** for a target `resolve` found: the ghost has landed, so the item may show */
  reveal?: (target: string) => void;
}

function boxOf(el: Element): Rect {
  let r = el.getBoundingClientRect();
  return { h: r.height, w: r.width, x: r.left, y: r.top };
}

export class DragClient {
  private held: {
    args: SourceArgs;
    el: HTMLElement;
    ref?: string;
    stop: () => void;
  } | null = null;
  private link: DragLink;
  private options: DragClientOptions;
  private over: string | null = null;
  private targets = new Map<string, { args: TargetArgs; el: HTMLElement }>();

  constructor(link: DragLink, options: DragClientOptions = {}) {
    this.link = link;
    this.options = options;
    link.on<{ carried: Carried; point: Point }>('over', (b) =>
      this.offer(b.carried, b.point),
    );
    link.on<{ target: string | null }>('leave', (b) => this.leave(b.target));
    link.on<{ carried: Carried; effect: Effect; target: string }>(
      'adopt',
      (b) => this.adopt(b.carried, b.effect, b.target),
    );
    link.on<{ target: string }>('reveal', (b) => {
      let spec = this.targets.get(b.target);
      if (spec) {
        spec.args.reveal?.();
      } else {
        this.options.reveal?.(b.target);
      }
    });
    link.on('restore', () => this.finish((args) => args.onRestore?.()));
    link.on<{ effect: Effect; surface: string; target: string }>(
      'released',
      (b) => this.finish((args) => args.onRelease?.(b)),
    );
  }

  /** an element that can be picked up */
  source = modifier<{
    Args: { Named: SourceArgs };
    Element: HTMLElement;
  }>((el, _positional, args) => {
    let down = (e: PointerEvent) => this.press(e, el, args);
    el.addEventListener('pointerdown', down);
    return () => el.removeEventListener('pointerdown', down);
  });

  /**
   * A press that may become a drag: it lifts once the pointer has travelled
   * the threshold while pressed, and a release before then is a click,
   * which lifts nothing. For a source that isn't one element with the
   * modifier on it. Returns false for a press that can't lift.
   */
  press(event: PointerEvent, el: HTMLElement, args: SourceArgs): boolean {
    if (event.button !== 0 || this.held) {
      return false;
    }
    let start = { x: event.clientX, y: event.clientY };
    let threshold = args.threshold ?? 6;
    let move = (m: PointerEvent) => {
      if (Math.hypot(m.clientX - start.x, m.clientY - start.y) < threshold) {
        return;
      }
      stopWatching();
      this.lift(el, args, event, m);
    };
    // a press that may lift owns the pointer: no text selection or native
    // drag starts from it, since either takes the pointer for its own and
    // the browser cancels the press (Safari selects the text under it and
    // drags that), and a selection would ride the lifted face
    let refuse = (e: Event) => e.preventDefault();
    let stopWatching = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stopWatching);
      window.removeEventListener('pointercancel', stopWatching);
      window.removeEventListener('selectstart', refuse);
      window.removeEventListener('dragstart', refuse);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stopWatching);
    window.addEventListener('pointercancel', stopWatching);
    window.addEventListener('selectstart', refuse);
    window.addEventListener('dragstart', refuse);
    return true;
  }

  /** an element things can be dropped on */
  target = modifier<{
    Args: { Named: TargetArgs };
    Element: HTMLElement;
  }>((el, _positional, args) => {
    this.targets.set(args.id, { args, el });
    return () => {
      if (this.targets.get(args.id)?.el === el) {
        this.targets.delete(args.id);
      }
    };
  });

  private lift(
    el: HTMLElement,
    args: SourceArgs,
    press: PointerEvent,
    now: PointerEvent,
  ): void {
    let carrying =
      typeof args.carried === 'function' ? args.carried() : args.carried;
    let from = args.from ?? boxOf(el);
    let faceEl = args.faceElement ?? el;
    // whatever was selected before the press stays behind
    window.getSelection()?.removeAllRanges();
    let face = carrying.face ?? { type: 'element' as const };
    let ref: string | undefined;
    if (face.type === 'element') {
      if (this.link.direct) {
        ref = registerFaceElement(faceEl);
        face = { ref, type: 'element' };
      } else {
        // across a document edge the element can't go; its markup can
        face = { html: faceEl.outerHTML, type: 'html' };
      }
    }
    let carried: Carried = {
      ...carrying,
      face,
      from,
      grip: args.grip ?? {
        x: from.w ? (press.clientX - from.x) / from.w : 0.5,
        y: from.h ? (press.clientY - from.y) / from.h : 0.5,
      },
    };
    try {
      el.setPointerCapture(now.pointerId);
    } catch {
      // a synthetic pointer can't be captured; the window listeners still hear it
    }
    let point = (e: PointerEvent) => ({ x: e.clientX, y: e.clientY });
    let move = (e: PointerEvent) => this.link.post('move', { point: point(e) });
    let up = () => this.link.post('release');
    let cancel = () => this.link.post('cancel');
    let key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        cancel();
      }
    };
    // and while held, nothing it passes over is selected or dragged
    let refuse = (e: Event) => e.preventDefault();
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', key);
    window.addEventListener('selectstart', refuse);
    window.addEventListener('dragstart', refuse);
    let stop = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('keydown', key);
      window.removeEventListener('selectstart', refuse);
      window.removeEventListener('dragstart', refuse);
      try {
        el.releasePointerCapture(now.pointerId);
      } catch {
        // already released
      }
    };
    this.held = { args, el, ref, stop };
    this.link
      .request('lift', { carried, point: point(now) })
      .then(() => {
        if (this.held?.el === el) {
          // only now, with the ghost drawn, may the original hide (§1.6)
          el.dataset['dragSource'] = 'held';
          args.onLift?.();
        }
      })
      .catch(() => this.finish((a) => a.onRestore?.()));
  }

  private finish(then: (args: SourceArgs) => void): void {
    let held = this.held;
    if (!held) {
      return;
    }
    this.held = null;
    held.stop();
    if (held.ref) {
      releaseFaceElement(held.ref);
    }
    delete held.el.dataset['dragSource'];
    then(held.args);
  }

  private targetAt(point: Point, carried: Carried): string | null {
    if (this.options.resolve) {
      return this.options.resolve(point, carried);
    }
    // the last registered stands on top
    let found: string | null = null;
    for (let [id, { el }] of this.targets) {
      if (contains(boxOf(el), point)) {
        found = id;
      }
    }
    return found;
  }

  private offer(carried: Carried, point: Point): Offer {
    let id = this.targetAt(point, carried);
    let spec = id ? this.targets.get(id) : undefined;
    let effect: Effect | null = null;
    if (id && spec) {
      effect = spec.args.accepts(carried);
    } else if (id && this.options.resolve) {
      effect = this.options.accepts?.(id, carried) ?? null;
    }
    if (effect && !carried.effects.includes(effect)) {
      effect = null;
    }
    if (!id || !effect) {
      this.leave(this.over);
      return { effect: null, target: null };
    }
    if (this.over !== id) {
      this.leave(this.over);
      this.over = id;
      if (spec) {
        spec.el.dataset['dragOver'] = effect;
        spec.args.onOver?.(carried);
      } else {
        this.options.onOver?.(id, carried);
      }
    }
    let preview = spec
      ? spec.args.preview?.(carried)
      : this.options.preview?.(id, carried);
    return preview ? { effect, preview, target: id } : { effect, target: id };
  }

  private leave(id: string | null): void {
    if (!id || this.over !== id) {
      return;
    }
    this.over = null;
    let spec = this.targets.get(id);
    if (spec) {
      delete spec.el.dataset['dragOver'];
      spec.args.onOver?.(null);
    } else {
      this.options.onOver?.(null, null);
    }
  }

  private adopt(
    carried: Carried,
    effect: Effect,
    target: string,
  ): { landed: Rect } {
    let spec = this.targets.get(target);
    if (!spec) {
      let adopt = this.options.adopt;
      if (!this.options.resolve || !adopt) {
        throw new Error(`no target ${target}`);
      }
      this.leave(target);
      return { landed: adopt(target, carried, effect) };
    }
    this.leave(target);
    let landed = spec.args.adopt?.(carried, effect) ?? boxOf(spec.el);
    return { landed };
  }
}
