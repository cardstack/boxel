// Pretui — structure/scroll: the viewport family.
//
// Three components, in dependency order:
//
//   Scroller       a scroll container that TELLS you it is clipped
//   Carousel       a scroll-snap track with keyboard, dots and a status
//                  line — composed ON Scroller, not beside it
//   ZoomableFrame  a zoom-and-pan viewport around framed content
//
// `Scroller` is deliberately first and deliberately small: "content
// continues past this edge" is a fact half the kit's collections need, and
// before this it was re-solved (or skipped) per component. `Carousel`
// consumes it rather than reimplementing edge detection: the primitive is
// built before its consumers.
//
// ── The realm's timer law, and how the whole file obeys it ───────────────
//
// No `setTimeout`, no `setInterval`, no rAF loop, no `Date.now()`, no
// `Math.random()`. Everything reactive here is either an EVENT LISTENER or
// an OBSERVER, every one owned by an `ember-modifier` that removes or
// disconnects it in the destructor:
//
//   scroll / pointer* / wheel / keydown   listeners  (removed on teardown)
//   ResizeObserver                        overflow + geometry (disconnected)
//   IntersectionObserver                  which slide is showing (disconnected)
//
// The one place a timer would be idiomatic — carousel auto-advance — is
// therefore NOT SHIPPED, and that is a deliberate, stated decision rather
// than an omission: a re-arming timer blocks `await settled()` and hangs the
// test suite for every agent working in this realm. The accessibility
// guidance ("must not auto-advance without consent, and `prefers-
// reduced-motion` suppresses it entirely") is satisfied by construction, and
// `@onIndexChange` is the seam a host outside the realm can drive.
//
// Pretui — shared helpers for Scroller, Carousel, ZoomableFrame and Drawer: reduced motion, scroll behaviour, clamp, overflow watching.

// ── Shared helpers ───────────────────────────────────────────────────────

/** True when the reader has asked the platform for less motion. */
function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/** Reduced motion lands on the END STATE — an instant jump, never a frozen
 * midpoint (Law 5). */
export function scrollBehavior(): ScrollBehavior {
  return prefersReducedMotion() ? 'auto' : 'smooth';
}

export function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/** The nearest ancestor that scrolls, or null for the viewport — what a
 * pane-local observer or sticky element measures against. */
export function scrollParent(el: HTMLElement): HTMLElement | null {
  let node = el.parentElement;
  while (node) {
    let style = getComputedStyle(node);
    if (SCROLLS.test(style.overflowY + ' ' + style.overflowX)) {
      return node;
    }
    node = node.parentElement;
  }
  return null;
}

const SCROLLS = /(auto|scroll|overlay)/;

/** Calls `update` a frame after the element's scrollable overflow, or whether
 * Tab reaches a control in it, may have changed, and once after it starts
 * watching. An `update` that changes the element's own tabindex runs again, so
 * it must write only when its result changes. Returns the teardown. */
export function watchContentSize(
  element: HTMLElement,
  update: () => void,
): () => void {
  // Content can change size without a scroll ever happening — a lazy image
  // landing, a theme change altering the type scale. Observing the viewport
  // AND its content covers both directions. Content inserted later can grow
  // the scroll extent while every observed box keeps its size (a slide
  // appended to a full-width flex track), so DOM changes re-measure too and
  // hand new direct children to the resize observer.
  // observer callbacks coalesce into one measurement per frame; the frame
  // is owned here and cancelled on teardown
  let frame: number | undefined;
  let schedule = () => {
    if (frame !== undefined) {
      return;
    }
    frame = requestAnimationFrame(() => {
      frame = undefined;
      update();
    });
  };
  let observer = new ResizeObserver(schedule);
  let observeChildren = () => {
    for (let child of Array.from(element.children)) {
      observer.observe(child);
    }
  };
  observer.observe(element);
  observeChildren();
  let mutations = new MutationObserver(() => {
    observeChildren();
    schedule();
  });
  mutations.observe(element, {
    childList: true,
    subtree: true,
    characterData: true,
    attributeFilter: [
      'class',
      'disabled',
      'hidden',
      'href',
      'style',
      'tabindex',
    ],
  });
  return () => {
    observer.disconnect();
    mutations.disconnect();
    if (frame !== undefined) {
      cancelAnimationFrame(frame);
    }
  };
}
