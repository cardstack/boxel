// Pretui — overlay territory (foundation pass, merge-sequence step 3).
// Ported from Web Awesome's overlay layer (MIT, (c) Fonticons), re-cut for
// realm constraints: wa-popup's floating-ui positioning becomes a ~50-line
// measuring modifier (flip + shift + align) that only ever runs while an
// overlay is open — so it never executes during prerender; wa-dialog/
// wa-drawer ride the native <dialog> top layer (focus trap, Escape via
// 'cancel', stacking — no JS dismissible-stack needed); Popover generalizes
// the Select backdrop-close pattern. Entry/exit motion is pure CSS via
// @starting-style (Motion Rule: encodes open state; reduced-motion gets the
// end state).
//
// Pretui — overlay plumbing shared by Popup, Dialog, Drawer and Popover:
// placement aliases, the measuring anchor modifier, the open-arg aliases and
// the native <dialog> modal behaviour. Not a component.
import { modifier } from 'ember-modifier';
import { firstDefined } from '../pretui-primitives';

export type PopupPlacement =
  | 'top'
  | 'top-start'
  | 'top-end'
  | 'bottom'
  | 'bottom-start'
  | 'bottom-end'
  | 'left'
  | 'left-start'
  | 'left-end'
  | 'right'
  | 'right-start'
  | 'right-end';

const GUTTER = 8;

// ── Placement alias layer (react-ecosystem-gap.md, step 1) ───────────────
// Four kits spell one idea four ways. Radix splits it into `side` + `align`;
// Mantine calls the composite `position`; Vaul/shadcn's Drawer calls it
// `direction`; everyone else writes `placement`. Pretui's canonical arg
// stays `@placement`, and every other spelling resolves into it here.
//
// Logical `start`/`end` are accepted and mapped to physical left/right for
// LTR — the direction the whole kit is travelling. When the popup placement
// enum itself goes logical, only this table changes.
export type PlacementArgs = {
  placement?: string;
  side?: string;
  align?: string;
  position?: string;
  direction?: string;
};

const SIDE_ALIASES: Record<string, Side> = {
  top: 'top',
  bottom: 'bottom',
  left: 'left',
  right: 'right',
  start: 'left',
  end: 'right',
  'inline-start': 'left',
  'inline-end': 'right',
  'block-start': 'top',
  'block-end': 'bottom',
  before: 'left',
  after: 'right',
  up: 'top',
  down: 'bottom',
};
const ALIGN_ALIASES: Record<string, string> = {
  center: '',
  centre: '',
  middle: '',
  start: '-start',
  end: '-end',
  top: '-start',
  bottom: '-end',
  left: '-start',
  right: '-end',
};

/** Split a composite placement without shredding `inline-start`. */
function splitPlacement(p: string): [string, string | undefined] {
  if (SIDE_ALIASES[p]) {
    return [p, undefined];
  }
  let i = p.lastIndexOf('-');
  return i === -1 ? [p, undefined] : [p.slice(0, i), p.slice(i + 1)];
}

export function resolvePlacement(
  args: PlacementArgs,
  fallback: PopupPlacement,
): PopupPlacement {
  let composite = firstDefined(
    args.placement,
    args.position,
    args.direction,
    args.side,
  );
  let [sideToken, alignToken] = composite
    ? splitPlacement(composite)
    : [undefined, undefined];
  let side = SIDE_ALIASES[sideToken ?? ''];
  if (!side) {
    return fallback;
  }
  let align = ALIGN_ALIASES[alignToken ?? args.align ?? 'center'] ?? '';
  return (side + align) as PopupPlacement;
}

/** Drawer's placement is already logical, and has no `top` edge. */
export type DrawerPlacement = 'start' | 'end' | 'bottom';
const DRAWER_PLACEMENTS: Record<string, DrawerPlacement> = {
  start: 'start',
  end: 'end',
  bottom: 'bottom',
  left: 'start',
  right: 'end',
  'inline-start': 'start',
  'inline-end': 'end',
  'block-end': 'bottom',
  down: 'bottom',
};

export function resolveDrawerPlacement(
  args: PlacementArgs,
  fallback: DrawerPlacement = 'end',
): DrawerPlacement {
  let raw = firstDefined(
    args.placement,
    args.position,
    args.direction,
    args.side,
  );
  return (raw ? DRAWER_PLACEMENTS[raw] : undefined) ?? fallback;
}

/** Every spelling of "is this layer showing". */
export type OpenArgs = {
  open?: boolean;
  isOpen?: boolean;
  opened?: boolean;
};
export function resolveOpen(args: OpenArgs): boolean | undefined {
  return firstDefined(args.open, args.isOpen, args.opened);
}

type Side = 'top' | 'bottom' | 'left' | 'right';
const OPPOSITE: Record<Side, Side> = {
  top: 'bottom',
  bottom: 'top',
  left: 'right',
  right: 'left',
};

export function positionPopup(
  a: DOMRect,
  w: number,
  h: number,
  placement: PopupPlacement,
  distance: number,
) {
  let [side, align] = placement.split('-') as [Side, string | undefined];
  let vw = window.innerWidth;
  let vh = window.innerHeight;
  let space: Record<Side, number> = {
    top: a.top - distance,
    bottom: vh - a.bottom - distance,
    left: a.left - distance,
    right: vw - a.right - distance,
  };
  let need = side === 'top' || side === 'bottom' ? h : w;
  if (space[side] < need && space[OPPOSITE[side]] >= need) {
    side = OPPOSITE[side];
  }
  let top = 0;
  let left = 0;
  if (side === 'top') top = a.top - h - distance;
  if (side === 'bottom') top = a.bottom + distance;
  if (side === 'left') left = a.left - w - distance;
  if (side === 'right') left = a.right + distance;
  if (side === 'top' || side === 'bottom') {
    left =
      align === 'start'
        ? a.left
        : align === 'end'
          ? a.right - w
          : a.left + a.width / 2 - w / 2;
    left = Math.min(Math.max(left, GUTTER), Math.max(vw - w - GUTTER, GUTTER));
  } else {
    top =
      align === 'start'
        ? a.top
        : align === 'end'
          ? a.bottom - h
          : a.top + a.height / 2 - h / 2;
    top = Math.min(Math.max(top, GUTTER), Math.max(vh - h - GUTTER, GUTTER));
  }
  // `side` is the one it placed on: the opposite of the placement's when
  // that side had no room.
  return { top, left, side };
}

// Sent by `inTopLayer` on a panel it shows again, so `anchorTo` places it
// before the browser paints it.
const SHOWN_AGAIN = 'pretui-shown-again';

// Positions the popup against its anchor and keeps it placed across scroll/
// resize (listeners live only while the popup is rendered — the modifier's
// cleanup removes them on close). Exported as the kit's shared anchored-
// positioning primitive: the same offset/flip/shift behavior floating-ui's
// middleware provides, measured against the REAL panel box — floating-ui
// itself is not realm-importable, and boxel-ui's Velcro path portals to the
// app root, outside the theme island.
export const anchorTo = modifier(
  (
    el: HTMLElement,
    [anchor, placement, distance, matchWidth, scale]: [
      HTMLElement | undefined,
      PopupPlacement,
      number,
      boolean,
      (number | undefined)?,
    ],
  ) => {
    if (!anchor) return;
    let apply = () => {
      // `relativeScale` — a panel anchored inside a zoomable surface
      // (NodeCanvas, Board) has to scale WITH the surface. It is applied as a
      // `transform`, never CSS `zoom`: `zoom` also scales the positional
      // top/left this modifier writes, so a panel at `top: 200px; zoom: .8`
      // paints at 160px and slides off its anchor. `transform` leaves the
      // used position alone, and getBoundingClientRect reports post-transform
      // boxes, so the flip/shift maths below measures the box the reader
      // sees once the panel settles. Clamped 0.4–2.5 (the fork's range).
      let settledScale = 1;
      if (scale !== undefined && scale !== 1) {
        settledScale = Math.min(2.5, Math.max(0.4, scale));
        el.style.transformOrigin = 'top left';
        el.style.transform = `scale(${settledScale})`;
      }
      if (matchWidth) {
        el.style.minWidth = `${anchor.getBoundingClientRect().width}px`;
      }
      // A popover the browser hid has no box to measure. It's placed again
      // when `inTopLayer` shows it again.
      if (el.popover && !el.matches(':popover-open')) {
        return;
      }
      let { width, height } = settledSize(el, settledScale);
      let p = positionPopup(
        anchor.getBoundingClientRect(),
        width,
        height,
        placement,
        distance,
      );
      el.style.top = `${p.top}px`;
      el.style.left = `${p.left}px`;
    };
    apply();
    window.addEventListener('scroll', apply, { capture: true, passive: true });
    window.addEventListener('resize', apply);
    el.addEventListener(SHOWN_AGAIN, apply);
    return () => {
      window.removeEventListener('scroll', apply, true);
      window.removeEventListener('resize', apply);
      el.removeEventListener(SHOWN_AGAIN, apply);
      // A run that still scales sets the transform again, so a scale that
      // returns to 1 leaves none behind to misplace the panel.
      if (scale !== undefined && scale !== 1) {
        el.style.removeProperty('transform');
        el.style.removeProperty('transform-origin');
      }
    };
  },
);

// The panel's box at the scale it settles at. A panel measured mid-way
// through an opening transition reads smaller than it will be, and stays
// placed for that size until something measures it again, so its own
// current scale is divided out: its `transform` and its individual `scale`
// property, which `transform` doesn't include. An ancestor's transform
// stays in.
function settledSize(el: HTMLElement, settledScale: number) {
  let r = el.getBoundingClientRect();
  let style = getComputedStyle(el);
  let m =
    style.transform === 'none'
      ? undefined
      : new DOMMatrixReadOnly(style.transform);
  let [scaleX, scaleY] = individualScale(style.scale);
  let sx = (m ? Math.hypot(m.a, m.b) : 1) * scaleX;
  let sy = (m ? Math.hypot(m.c, m.d) : 1) * scaleY;
  return {
    width: sx ? (r.width / sx) * settledScale : r.width,
    height: sy ? (r.height / sy) * settledScale : r.height,
  };
}

// The computed `scale` property is `none`, or one to three numbers. One
// number scales both axes. A mirroring scale doesn't change the box's size.
function individualScale(value: string): [number, number] {
  if (!value || value === 'none') {
    return [1, 1];
  }
  let [x, y = x] = value.split(/\s+/).map(parseFloat);
  return [Math.abs(x), Math.abs(y)];
}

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

// Provided by a surface whose rules a wormholed popup would break: a modal
// <dialog> makes everything outside it inert, and an editor that commits on
// blur reads focus moving into the wormhole as leaving. Select renders its
// list in place under it. Consumed at creation, which is the only time
// ember-basic-dropdown reads @renderInPlace.
export const POPUPS_IN_PLACE = 'pretui-popups-in-place';

// Keeps the native <dialog>'s modal state in sync with the controlled @open
// arg, and owns its 'cancel' (Escape) and 'click' (backdrop) listeners —
// attached here rather than with {{on}} because the lint rule
// no-invalid-interactive rejects template listeners on <dialog>. showModal()
// promotes to the top layer: focus trap, Escape, ::backdrop, and stacking
// all come from the platform.
export const modalBehavior = modifier(
  (
    el: HTMLDialogElement,
    [open, onCancel, onClick]: [
      boolean | undefined,
      (e: Event) => void,
      (e: Event) => void,
    ],
  ) => {
    if (open && !el.open) {
      el.showModal();
    } else if (!open && el.open) {
      el.close();
    }
    el.addEventListener('cancel', onCancel);
    el.addEventListener('click', onClick);
    return () => {
      el.removeEventListener('cancel', onCancel);
      el.removeEventListener('click', onClick);
    };
  },
);
