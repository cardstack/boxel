/**
 * Presses — what a person last pressed, as a source the engine reads.
 *
 * A document-level tracker (listeners, not timers), like the gesture one,
 * keeps the element a pointer last went down on, or the one Enter or Space
 * was pressed on. A region that declares `@press` takes it in its next pass:
 * when exactly one element of the declared role arrives, it came out of the
 * thing that was pressed. The engine lifts a skin of that thing into the
 * region's orphan layer as the arrival's counterpart, so the source's own
 * face rides the flight and crosses into the card (ADR 007 §1.2: the engine
 * observes the press and owns the skin; nothing in the app calls motion).
 */
import { copyOf, ownIds, stillOf } from './copy.ts';
import { type MeasureSpace, within } from './space.ts';

interface Press {
  at: number;
  /**
   * The boxes of what was pressed and the elements around it, read at the
   * press itself: what a press opens changes the layout around the thing
   * pressed in the very pass that answers it, so the thing's box as it was
   * pressed is only to be had now
   */
  boxes: Map<Element, DOMRect>;
  /**
   * The opaque fill each of those elements painted, read at the press too:
   * the thing pressed can be gone by the pass that answers it, and a
   * detached element has no computed style
   */
  fills: Map<Element, string | undefined>;
  /** the region that takes presses the target was in, at the press */
  region: Element | undefined;
  target: Element;
}

/** how far up from what was pressed a source can be */
const SOURCE_DEPTH = 12;

/**
 * The measure space of each region that takes presses, by its root: a press
 * inside one is read in that region's space (stage space, ADR 011), the
 * same space as every other box the region measures, so a press on a tilted
 * plane in the 3D view lands where the region will look for it
 */
const spaces = new Map<Element, MeasureSpace | undefined>();

/**
 * what each region that takes presses takes a still of, by its root, and
 * the still's header (`PressSpec.still`, `PressSpec.header`)
 */
const stills = new Map<Element, { header?: string; still: string }>();

/**
 * What each region that opens a card out of the thing pressed (`skin:
 * false`) copies a face of, by its root (`PressSpec.source`)
 */
const faceSources = new Map<Element, string>();

/**
 * a region that declares `@press` registers its root and space, and what it
 * takes a still of; returns the release
 */
export function pressSpace(
  root: Element,
  space: MeasureSpace | undefined,
  still?: string,
  header?: string,
  faceSource?: string,
): () => void {
  spaces.set(root, space);
  if (still) {
    stills.set(root, { header, still });
  }
  if (faceSource) {
    faceSources.set(root, faceSource);
  }
  return () => {
    if (spaces.get(root) === space) {
      spaces.delete(root);
      stills.delete(root);
      faceSources.delete(root);
    }
  };
}

/**
 * A face copied at the pointer going down, ahead of the click that opens
 * what it is pressed on: copying a thing's face costs a style read of every
 * element in it, and between a pointer going down and the click the main
 * thread is idle for as long as the press, so the copy is made then and the
 * pass that answers the click takes it (`takeFace`). Enter and Space have
 * no such wait; their pass copies on the spot.
 */
let face: {
  at: number;
  copy: HTMLElement;
  element: Element;
  height: number;
  width: number;
} | null = null;

/**
 * An empty click-overlay `<button>` (e.g. `.tile-open` over `.door-face`,
 * `.feed-card`, or `.job-cell`) has no visual face of its own. Promote it
 * to its sibling `[data-boxel-card-id]` or its parent container so the
 * flight captures the real tile's box, face, and return identity.
 */
function promoteOverlayButton(found: Element, root: Element): Element {
  if (
    found.tagName === 'BUTTON' &&
    found.childElementCount === 0 &&
    !found.textContent?.trim() &&
    found.parentElement &&
    found.parentElement.childElementCount > 1 &&
    root.contains(found.parentElement)
  ) {
    return (
      found.parentElement.querySelector('[data-boxel-card-id]') ??
      found.parentElement
    );
  }
  return found;
}

function copyFaceAt(press: Press) {
  face = null;
  const root = press.region;
  const selector = root && faceSources.get(root);
  const matched = selector ? press.target.closest(selector) : null;
  if (!root || !matched || !root.contains(matched)) {
    return;
  }
  const found = promoteOverlayButton(matched, root);
  const element = surfaceOf(found);
  const box =
    press.boxes.get(element) ??
    press.boxes.get(found) ??
    press.boxes.get(matched);
  if (!(element instanceof HTMLElement) || !box || box.width < 1) {
    return;
  }
  const size = { height: box.height, width: box.width };
  face = {
    at: performance.now(),
    copy: copyOf(element, size),
    element,
    ...size,
  };
}

/**
 * The face copied at the pointer going down for `element` at `size`, if it
 * is fresh and of that size, and forget it; null otherwise
 */
export function takeFace(
  element: Element,
  size: { height: number; width: number },
): HTMLElement | null {
  const f = face;
  face = null;
  if (
    !f ||
    f.element !== element ||
    performance.now() - f.at > FRESH ||
    Math.abs(f.width - size.width) > 1 ||
    Math.abs(f.height - size.height) > 1
  ) {
    return null;
  }
  return f.copy;
}

/**
 * The still a press took: what the participant it was on looked like at the
 * press, before the render that answers it. A click (or Enter or Space) is
 * read in the capture phase, ahead of the app's own handler, so the still is
 * always of the state before the press changed anything; a pointerdown that
 * only selects, scrolls or drags takes none.
 */
interface Still {
  at: number;
  copy: HTMLElement;
  element: Element;
  /**
   * The still's header, taken out of it to travel on its own: a frozen copy
   * of it, the box it stood in at the press (in the region's space), and
   * how to find the participant's new header after the pass
   */
  header?: { box: DOMRect; copy: HTMLElement; selector: string };
  root: Element;
}

/** what a press's still hands the region (`takeStill`) */
export type TakenStill = Pick<Still, 'copy' | 'header'>;

let still: Still | null = null;

function takeStillOn(target: Element) {
  // the innermost region around the target that takes stills decides
  let root: Element | undefined;
  let element: HTMLElement | undefined;
  let spec: { header?: string; still: string } | undefined;
  for (const [r, declared] of stills) {
    if (!r.contains(target) || (root && !root.contains(r))) {
      continue;
    }
    const el = target.closest(declared.still);
    if (el instanceof HTMLElement && r.contains(el)) {
      root = r;
      element = el;
      spec = declared;
    }
  }
  if (!root || !element || !spec) {
    still = null;
    return;
  }
  const copy = stillOf(element);
  still = {
    at: performance.now(),
    copy,
    element,
    header: spec.header
      ? headerOf(root, element, copy, spec.header)
      : undefined,
    root,
  };
}

/**
 * Take the header out of a still: a copy of the still's own (frozen with
 * it) travels on its own, and the still keeps an unseen one in its place,
 * so the body does not reflow
 */
function headerOf(
  root: Element,
  element: HTMLElement,
  copy: HTMLElement,
  selector: string,
): Still['header'] {
  const source = element.querySelector<HTMLElement>(selector);
  const inCopy = copy.querySelector<HTMLElement>(selector);
  if (!source || !inCopy) {
    return undefined;
  }
  const box = within(spaces.get(root), () => source.getBoundingClientRect());
  if (box.width < 1 || box.height < 1) {
    return undefined;
  }
  const header = inCopy.cloneNode(true) as HTMLElement;
  ownIds(header);
  header.setAttribute('aria-hidden', 'true');
  header.setAttribute('inert', '');
  header.setAttribute('data-choreo-still-header', '');
  inCopy.style.visibility = 'hidden';
  return { box, copy: header, selector };
}

function recordClick(event: MouseEvent) {
  if (event.target instanceof Element) {
    takeStillOn(event.target);
  }
}

/**
 * The still of `element` a press in `root` took, if it is fresh, and forget
 * it; null otherwise
 */
export function takeStill(root: Element, element: Element): TakenStill | null {
  if (
    !still ||
    still.root !== root ||
    still.element !== element ||
    performance.now() - still.at > FRESH
  ) {
    return null;
  }
  const { copy, header } = still;
  still = null;
  // taken, it is about to be mounted beside its source: its ids its own now
  ownIds(copy);
  return { copy, header };
}

function pressOn(target: Element): Press {
  // the innermost registered region around the target decides the space
  let space: MeasureSpace | undefined;
  let deepest: Element | undefined;
  for (const [root, s] of spaces) {
    if (root.contains(target) && (!deepest || deepest.contains(root))) {
      deepest = root;
      space = s;
    }
  }
  // the chain read is what a pass could ask for: from the thing pressed up
  // to the region that will answer, at most SOURCE_DEPTH deep, each box
  // and fill once. A press outside every region opens nothing a region
  // measures, so nothing is read for it.
  const read = () => {
    const boxes = new Map<Element, DOMRect>();
    const record = (node: Element) => {
      const raw = node.getBoundingClientRect();
      boxes.set(node, visibleRect(node, deepest, raw) ?? raw);
    };
    let el: Element | null = deepest ? target : null;
    for (let i = 0; el && i < SOURCE_DEPTH; i++, el = el.parentElement) {
      record(el);
      if (el === deepest) {
        break;
      }
    }
    if (deepest) {
      const promoted = promoteOverlayButton(target, deepest);
      if (promoted !== target) {
        record(promoted);
        const promotedSurface = surfaceOf(promoted);
        if (promotedSurface !== promoted) {
          record(promotedSurface);
        }
      }
    }
    return boxes;
  };
  const boxes = within(space, read);
  const fills = new Map<Element, string | undefined>();
  for (const el of boxes.keys()) {
    fills.set(el, solidOf(el));
  }
  return { at: performance.now(), boxes, fills, region: deepest, target };
}

/** an element's background colour, if it paints an opaque one */
export function solidOf(el: Element): string | undefined {
  const bg = getComputedStyle(el).backgroundColor;
  const alpha = /rgba?\([^)]*?,\s*([\d.]+)\)/.exec(bg);
  return bg !== 'transparent' && (!alpha || Number(alpha[1]) > 0.9)
    ? bg
    : undefined;
}

let last: Press | null = null;
let tracking = false;

function recordPointer(event: PointerEvent) {
  if (event.target instanceof Element) {
    last = pressOn(event.target);
    if (event.button === 0 && event.isPrimary) {
      copyFaceAt(last);
    }
  }
}

function recordKey(event: KeyboardEvent) {
  if (
    (event.key === 'Enter' || event.key === ' ') &&
    event.target instanceof Element
  ) {
    last = pressOn(event.target);
    takeStillOn(event.target);
  }
}

/** idempotent; the first <Choreo> turns it on */
export function trackPresses() {
  if (tracking || typeof window === 'undefined') {
    return;
  }
  tracking = true;
  window.addEventListener('pointerdown', recordPointer, {
    capture: true,
    passive: true,
  });
  window.addEventListener('keydown', recordKey, {
    capture: true,
    passive: true,
  });
  window.addEventListener('click', recordClick, {
    capture: true,
    passive: true,
  });
}

/** what a region declares about presses: which arrival takes one, from what */
export interface PressSpec {
  /**
   * Inside a still, its header (a card's title strip): taken out of the
   * still to travel on its own from where it was to where the
   * participant's new header lands, crossing into a copy of that one, so a
   * header that changes form (a buried card's strip) changes on the way
   * rather than at the landing
   */
  header?: string;
  /**
   * An attribute that names what the source is (a card's id). What the
   * press opened can make the source's own element re-render away, a tile
   * swapping to its compact face as the card it is on narrows, so a return
   * finds the thing again by this name rather than losing its address
   */
  identity?: string;
  /** the role of the participant that comes out of a press */
  role: string;
  /**
   * false: the arrival is not paired with the source; it opens out of it
   * by its own steps (`c.opening`, Move `@from={{c.returnAddress}}`) and
   * keeps it as its return address, the source itself taking the handover
   * at both ends. Default true
   */
  skin?: boolean;
  /** what counts as a source: the nearest match to what was pressed */
  source: string;
  /**
   * The participant a press is on that may step back as one unit: a still
   * of it is taken at the press (a click, Enter or Space), and if the pass
   * that answers the press moves and narrows it (a card covered by what it
   * opened, stepping back into its stack), the still flies in its place,
   * scaled as one unit, and the live element shows at the landing (ADR 007
   * §1.5). Nothing narrowing takes the still: it is let go.
   */
  still?: string;
}

/** a press older than this opened nothing: a card arrives on its own */
const FRESH = 1500;

/**
 * The surface a press came out of, inside `root`, with its box as it was
 * pressed, and forget the press; null
 * when there was none, it is stale, or it was outside the region (a rail
 * button switching screensets is no card's source).
 */
export function takePress(
  root: Element,
  source: string,
  identity?: string,
): {
  box: DOMRect | undefined;
  element: Element;
  /** set when the thing is gone: its fill, read at the press */
  fill?: string;
} | null {
  if (!last || performance.now() - last.at > FRESH) {
    return null;
  }
  const { boxes, fills, target } = last;
  if (target.isConnected) {
    if (!root.contains(target)) {
      return null;
    }
    const matched = target.closest(source);
    if (!matched || !root.contains(matched)) {
      return null;
    }
    const found = promoteOverlayButton(matched, root);
    const surface = surfaceOf(found);
    const box = boxes.get(surface) ?? boxes.get(found) ?? boxes.get(matched);
    last = null;
    return {
      box,
      element: surface,
    };
  }
  // what was pressed re-rendered away in the very pass that answers the
  // press (a tile swapping to its compact face as the card it is on steps
  // back into a small place on a stack). Found again by its name if it is
  // still there; otherwise the thing as it was pressed stands for itself:
  // its detached element (a face is cloned from it), the box it had, and
  // the fill it painted, all read at the press
  if (last.region !== root) {
    return null;
  }
  const was = target.closest(source);
  if (!was) {
    return null;
  }
  const box = boxes.get(was);
  const name = identity ? was.getAttribute(identity) : null;
  const again =
    name !== null && identity
      ? [...root.querySelectorAll(`[${identity}="${CSS.escape(name)}"]`)].find(
          (el) => el.matches(source),
        )
      : undefined;
  last = null;
  if (again) {
    return { box, element: surfaceOf(again) };
  }
  return { box, element: was, fill: fillOf(was, box, boxes, fills) };
}

/**
 * The fill a thing that is gone was seen in, from what the press read: the
 * innermost of what was pressed and its ancestors up to the thing that
 * painted an opaque fill over most of it, else the nearest fill behind it
 */
function fillOf(
  thing: Element,
  box: DOMRect | undefined,
  boxes: Map<Element, DOMRect>,
  fills: Map<Element, string | undefined>,
): string | undefined {
  const area = box ? box.width * box.height : 0;
  let inside = true;
  let behind: string | undefined;
  for (const [el, fill] of fills) {
    if (inside && fill) {
      const r = boxes.get(el);
      if (r && r.width * r.height >= area * 0.7) {
        return fill;
      }
    }
    if (!inside && fill) {
      behind ??= fill;
    }
    if (el === thing) {
      inside = false;
    }
  }
  return behind;
}

/**
 * Intersect an element's rect with any clipping scroll/overflow ancestors
 * inside `root`, so a tile partially clipped at the edge of a scrollable card
 * opens from and returns to its visible slot rather than poking out over the
 * viewport.
 */
export function visibleRect(
  el: Element,
  root: Element | null | undefined,
  raw: DOMRect,
): DOMRect | null {
  let { bottom, left, right, top } = raw;
  const clips = (v: string) =>
    v === 'hidden' || v === 'auto' || v === 'scroll' || v === 'clip';
  for (let p = el.parentElement; p && p !== root; p = p.parentElement) {
    const cs = getComputedStyle(p);
    const cx = clips(cs.overflowX);
    const cy = clips(cs.overflowY);
    if (!cx && !cy) {
      continue;
    }
    const r = p.getBoundingClientRect();
    if (cx) {
      left = Math.max(left, r.left);
      right = Math.min(right, r.right);
    }
    if (cy) {
      top = Math.max(top, r.top);
      bottom = Math.min(bottom, r.bottom);
    }
  }
  const w = right - left;
  const h = bottom - top;
  if (w < 1 || h < 1) {
    return null;
  }
  return new DOMRect(left, top, w, h);
}

/**
 * The one box a source actually paints: a wrapper laid out with
 * `display: contents` has none, so its single real child stands for it.
 * Several children are ambiguous, and the wrapper stays.
 */
function surfaceOf(element: Element): Element {
  if (getComputedStyle(element).display !== 'contents') {
    return element;
  }
  const children = [...element.children].filter(
    (child) => !['STYLE', 'SCRIPT', 'TEMPLATE'].includes(child.tagName),
  );
  return children.length === 1 ? surfaceOf(children[0]!) : element;
}

/**
 * The thing a press opened a sprite out of: where an opening sprite starts
 * (`@from`), and where a returning one flies home to (`@to`)
 */
export interface ReturnRef {
  returnAddress: true;
}

export const RETURN_ADDRESS: ReturnRef = { returnAddress: true };

export function isReturnRef(value: unknown): value is ReturnRef {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { returnAddress?: unknown }).returnAddress === true
  );
}

/** test-support: forget everything between tests */
export function resetPresses() {
  last = null;
  still = null;
  face = null;
}
