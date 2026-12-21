// Pretui — top-layer plumbing for the menus (Menu, Menubar, ContextMenu):
// showing a panel in the top layer, closing it when its anchor goes out of
// view, and deciding whether focus goes back when it closes on its own. Kept
// apart from `overlay.gts`, which the secure origin ships, so the origin
// doesn't ship these: it uses none of them. Not a component.
import { modifier } from 'ember-modifier';
import { SHOWN_AGAIN } from './overlay';

// Shows an anchored overlay in the top layer as a manual popover: above every
// stacking context and outside every clipping or containing ancestor, while
// it stays where it was rendered in the DOM, so it keeps its theme and its
// delegated events. Removing it from the document closes it. Put it before
// `anchorTo` on the same element, so that measures the shown box.
//
// Set here, not in markup: a closed popover is display: none, and Glimmer
// installs an element's modifiers after its children's, so a row focused on
// the panel's first render must find the panel already displayed.
//
// Moving it in the document, as a keyed list does when it reorders, hides it
// too, with no event, and drops the focus inside it. Its size then drops to
// nothing, and `onHidden` runs so its owner closes it: shown again, it would
// sit where its anchor was, beside whatever took that place. An owner that
// keeps it open anyway, as one driving the open state itself may, gets it
// shown again on the next frame, and `anchorTo` places it beside its anchor
// again: showing it from the observer's own callback would resize what the
// observer watches, and the browser reports that as a loop error.
export const inTopLayer = modifier(
  (el: HTMLElement, [onHidden]: [() => void]) => {
    el.popover = 'manual';
    el.showPopover();
    let hidden = () => el.isConnected && !el.matches(':popover-open');
    let frame = 0;
    let watch = new ResizeObserver(() => {
      if (hidden()) {
        onHidden();
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => {
          if (hidden()) {
            el.showPopover();
            el.dispatchEvent(new Event(SHOWN_AGAIN));
          }
        });
      }
    });
    watch.observe(el);
    return () => {
      watch.disconnect();
      cancelAnimationFrame(frame);
    };
  },
);

// Runs `onOut` once `target` goes out of view: scrolled off the page, or out
// of a scroll container that clips it. An overlay in the top layer escapes
// every clip, so its owner closes it then, rather than leave it beside
// nothing. Only a move out of view counts, so a target that starts out of
// view doesn't close its overlay as it opens.
export const whenOutOfView = modifier(
  (
    _el: HTMLElement,
    [target, onOut]: [HTMLElement | undefined, () => void],
  ) => {
    if (!target) {
      return;
    }
    let seen = false;
    let watch = new IntersectionObserver((entries) => {
      for (let entry of entries) {
        if (entry.isIntersecting) {
          seen = true;
        } else if (seen) {
          onOut();
          return;
        }
      }
    });
    watch.observe(target);
    return () => watch.disconnect();
  },
);

// True when focus is inside `el`, or has dropped to the body, as it does when
// the focused element is removed or moved. An overlay that closes on its own
// gives focus back only then, never taking it from something else.
export function holdsFocus(el: HTMLElement | undefined): boolean {
  let active = document.activeElement;
  return !active || active === document.body || !!el?.contains(active);
}
