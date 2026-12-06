/**
 * Occlusion: what an opaque surface covers stops rendering.
 *
 * An occluder is an element that, once it stands opaque over the whole
 * stage, hides everything painted under it: the planes below its own, and,
 * on its own plane, what comes before it in document order (document order
 * is paint order, ADR 014 §1.2). What it covers is kept as it is, only not
 * drawn and not reachable: `visibility: hidden`, so the browser paints and
 * composites none of it and its backdrop filters cost nothing, and `inert`,
 * so neither the hand nor the keys reach it. Its layout is kept, not
 * dropped (no `content-visibility`): uncovered, it shows in the frame it is
 * given back, with nothing to lay out again. What comes after it, over it,
 * is untouched.
 *
 * Occlusion holds only while the occluder covers: from the moment it has
 * landed (no animation running on it) over the whole stage, opaque, until
 * it is told it no longer covers, at which point everything comes back in
 * the same frame, before it starts to leave.
 */

const OCCLUDED = 'data-choreo-occluded';
const WAS_INERT = 'data-choreo-occluded-inert';

let styled = false;

/** the one rule that takes an occluded element out of rendering */
function ensureStyle(): void {
  if (styled) {
    return;
  }
  styled = true;
  let style = document.createElement('style');
  style.setAttribute('data-choreo-occlusion', '');
  style.textContent = `[${OCCLUDED}] { visibility: hidden; }`;
  document.head.append(style);
}

/** what an occluder covers: under it on its own plane, and the planes below */
export function coveredBy(
  el: HTMLElement,
  host: HTMLElement,
  below: HTMLElement[],
): HTMLElement[] {
  let covered = [...below];
  for (let at: HTMLElement = el; at !== host; ) {
    let parent = at.parentElement;
    if (!parent) {
      break;
    }
    for (
      let before = at.previousElementSibling;
      before;
      before = before.previousElementSibling
    ) {
      if (
        before instanceof HTMLElement &&
        !(before instanceof HTMLStyleElement)
      ) {
        covered.push(before);
      }
    }
    at = parent;
  }
  return covered;
}

/**
 * A computed colour's alpha: `rgb(r, g, b)` is opaque, `rgba(r, g, b, a)`
 * and `color(… / a)` say it, and anything else (a keyword, transparent) is
 * read as clear
 */
export function alphaOf(color: string): number {
  let rgb = /^rgba?\(([^)]*)\)$/.exec(color);
  if (rgb) {
    let parts = rgb[1]!.split(/[\s,/]+/).filter(Boolean);
    return parts.length > 3 ? parseFloat(parts[3]!) : 1;
  }
  let slash = /\/\s*([\d.]+)(%?)\s*\)$/.exec(color);
  if (slash) {
    return parseFloat(slash[1]!) / (slash[2] ? 100 : 1);
  }
  return color.startsWith('color(') ? 1 : 0;
}

/** does it stand opaque over the whole of `over`? */
export function covers(el: HTMLElement, over: DOMRect): boolean {
  let style = getComputedStyle(el);
  if (Number(style.opacity) < 1 || style.visibility === 'hidden') {
    return false;
  }
  if (alphaOf(style.backgroundColor) < 1) {
    return false;
  }
  let box = el.getBoundingClientRect();
  return (
    box.left <= over.left + 0.5 &&
    box.top <= over.top + 0.5 &&
    box.right >= over.right - 0.5 &&
    box.bottom >= over.bottom - 0.5
  );
}

/** take them out of rendering and reach; returns what puts them back */
export function occlude(els: HTMLElement[]): () => void {
  ensureStyle();
  let taken: HTMLElement[] = [];
  for (let el of els) {
    if (el.hasAttribute(OCCLUDED)) {
      continue;
    }
    if (el.inert) {
      el.setAttribute(WAS_INERT, '');
    }
    el.setAttribute(OCCLUDED, '');
    el.inert = true;
    taken.push(el);
  }
  return () => {
    for (let el of taken) {
      el.removeAttribute(OCCLUDED);
      if (el.hasAttribute(WAS_INERT)) {
        el.removeAttribute(WAS_INERT);
      } else {
        el.inert = false;
      }
    }
  };
}

/** every animation on it, finished: it has landed */
export async function landed(el: HTMLElement): Promise<void> {
  for (;;) {
    let running = el
      .getAnimations()
      .filter((a) => a.playState === 'running' || a.pending);
    if (!running.length) {
      return;
    }
    await Promise.all(running.map((a) => a.finished.catch(() => undefined)));
  }
}
