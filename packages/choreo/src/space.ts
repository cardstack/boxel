/**
 * The coordinate contract (packages/choreo-gallery/realm/docs/planes-and-cameras.md).
 *
 * A plane's camera is pure arithmetic over frozen numbers: with
 * transform-origin pinned at 0 0, the applied transform is
 * `translate(x + (1−z)·P) scale(z)` for aim point P (§6.3). Because it
 * is arithmetic, it is invertible WITHOUT reading the DOM — and these
 * two inverses are the whole compositor ⇄ plane-local ⇄ viewport
 * conversion: cross-plane flights, cross-plane hit testing, and
 * eventually cross-plane drag all reduce to them.
 *
 * A plane that scrolls adds its scroll offset to the same arithmetic —
 * the one place a DOM read (the scroll position) legitimately enters,
 * read once per conversion, never per frame.
 */
import type { CameraState, Rect } from './types.ts';

export interface PlanePoint {
  x: number;
  y: number;
}

const ORIGIN: PlanePoint = { x: 0, y: 0 };

/**
 * The translate the camera actually applies at aim point `aim` — the
 * same algebra `applyCamera` paints with. At z = 1 the aim term
 * vanishes: an unpanned camera is exactly the identity.
 */
export function appliedCamera(
  cam: CameraState,
  aim: PlanePoint = ORIGIN,
): PlanePoint {
  return {
    x: cam.x + (1 - cam.zoom) * aim.x,
    y: cam.y + (1 - cam.zoom) * aim.y,
  };
}

/** plane-local box → page space, through the plane's camera and scroll */
export function toPage(
  local: Rect,
  cam: CameraState,
  aim: PlanePoint = ORIGIN,
  scroll: PlanePoint = ORIGIN,
): Rect {
  const applied = appliedCamera(cam, aim);
  return {
    height: local.height * cam.zoom,
    width: local.width * cam.zoom,
    x: (local.x - scroll.x) * cam.zoom + applied.x,
    y: (local.y - scroll.y) * cam.zoom + applied.y,
  };
}

/** page-space box → the plane's local space: `(page − applied)/z + scroll` */
export function toLocal(
  page: Rect,
  cam: CameraState,
  aim: PlanePoint = ORIGIN,
  scroll: PlanePoint = ORIGIN,
): Rect {
  const applied = appliedCamera(cam, aim);
  return {
    height: page.height / cam.zoom,
    width: page.width / cam.zoom,
    x: (page.x - applied.x) / cam.zoom + scroll.x,
    y: (page.y - applied.y) / cam.zoom + scroll.y,
  };
}

/**
 * A space a region measures in instead of the page: the flat layout a stack
 * of planes shares, whatever 3D camera shows it
 * (docs/adr/011-measure-plane-motion-in-stage-space.md). `read` lays the DOM
 * out in that space, runs `fn`, and puts it back before returning. Nothing is
 * painted in between, so nobody ever sees the flat layout.
 *
 * Every box the region reads goes through it, so a move inside a tilted plane
 * and a far match between planes at different depths are both computed in
 * one space, and land exactly.
 */
export interface MeasureSpace {
  read<T>(fn: () => T): T;
  /**
   * `el` arrived from plane `plane` (ADR 014 §1.7): while that plane is on
   * its way down, `el` rides it down to its own depth
   */
  ride?(el: HTMLElement, plane: string): void;
  /**
   * The layer a leaver of crop scope `scope` is locked in: cropped as the
   * scope crops, above every layer in it, at any depth, stacked at
   * `zIndex`, which the region computes from its declared depth
   */
  scopeLayer?(scope: HTMLElement, zIndex?: number): HTMLElement;
  /**
   * Sub-plane depth (ADR 014): stand `el` a `fraction` of a plane gap above
   * the plane it is drawn on, while depth shows, so a group (a stack's cards)
   * is a stack of planes within its plane. Zero or less lets it go.
   */
  sublayer?(el: HTMLElement, fraction: number): void;
}

/** run `fn` in `space`, or straight against the page when there is none */
export function within<T>(space: MeasureSpace | undefined, fn: () => T): T {
  return space ? space.read(fn) : fn();
}
