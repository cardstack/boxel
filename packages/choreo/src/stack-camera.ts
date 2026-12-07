/**
 * The stack camera: how a `c.Camera3D` pose places each plane of a CSS plane
 * stack (`PlaneStack`). Pure arithmetic from a pose to one matrix per plane,
 * so the planes, their shadows and pointer input can't disagree.
 *
 * Coordinates are CSS pixels centred on the viewport (x right, y down, z
 * toward the viewer), the space of the stage's `perspective`. A plane is
 * named by its index, bottom first; an index may be fractional while a plane
 * moves between depths. The stack spreads around one `origin` plane, which
 * stays where it is drawn flat.
 */
import type { Camera3DState } from './types.ts';

export const PERSPECTIVE = 3600;
/** the pitch, in degrees, at which the stack is fully spread */
export const SPREAD_PITCH = 50;
/** the gap between neighbouring planes when fully spread, in px */
export const PLANE_GAP = 110;

export const REST_POSE: Camera3DState = {
  dolly: 1,
  pitch: 0,
  x: 0,
  y: 0,
  yaw: 0,
};

/**
 * How far apart the planes stand, 0 (flat) to 1. It is a function of the
 * pose's pitch, so the spread rides the camera's clock instead of having an
 * animation of its own: tilting the stack is what pulls it apart.
 */
export function spreadOf(pose: Camera3DState): number {
  const t = Math.min(1, Math.max(0, Math.abs(pose.pitch) / SPREAD_PITCH));
  return t * t * (3 - 2 * t);
}

export function isRest(pose: Camera3DState): boolean {
  return (
    Math.abs(pose.pitch) < 1e-3 &&
    Math.abs(pose.yaw) < 1e-3 &&
    Math.abs(pose.dolly - 1) < 1e-4 &&
    Math.abs(pose.x) < 1e-4 &&
    Math.abs(pose.y) < 1e-4
  );
}

/**
 * Plane `index`'s matrix in centred CSS space:
 * truck · scale(1/dolly) · rotateX(pitch) · rotateZ(yaw) · translateZ(z).
 * Yaw turns the stack in its own plane before the tilt, which gives the
 * exploded view its diamond; z is along the tilted normal.
 */
export function planeMatrix(
  pose: Camera3DState,
  index: number,
  viewportHeight: number,
  gapScale = 1,
  origin = 0,
): DOMMatrix {
  const z = (index - origin) * PLANE_GAP * spreadOf(pose) * gapScale;
  return new DOMMatrix()
    .translateSelf(pose.x * viewportHeight, pose.y * viewportHeight, 0)
    .scaleSelf(1 / pose.dolly, 1 / pose.dolly, 1 / pose.dolly)
    .rotateSelf(pose.pitch, 0, 0)
    .rotateSelf(0, 0, pose.yaw)
    .translateSelf(0, 0, z);
}

/** the CSS transform for a plane host whose box is the whole viewport */
export function planeCss(
  pose: Camera3DState,
  index: number,
  width: number,
  height: number,
  gapScale = 1,
  origin = 0,
): string {
  return new DOMMatrix()
    .translateSelf(width / 2, height / 2, 0)
    .multiplySelf(planeMatrix(pose, index, height, gapScale, origin))
    .translateSelf(-width / 2, -height / 2, 0)
    .toString();
}

/** stage space on plane `index` to the screen: the plane's matrix under the stage's perspective */
export function projection(
  pose: Camera3DState,
  index: number,
  width: number,
  height: number,
  gapScale = 1,
  origin = 0,
): DOMMatrix {
  const cx = width / 2;
  const cy = height / 2;
  const perspective = new DOMMatrix();
  perspective.m34 = -1 / PERSPECTIVE;
  return new DOMMatrix()
    .translateSelf(cx, cy, 0)
    .multiplySelf(perspective)
    .multiplySelf(planeMatrix(pose, index, height, gapScale, origin))
    .translateSelf(-cx, -cy, 0);
}

/**
 * A screen point (client px) to stage space on plane `index`: the inverse of
 * that plane's projection. The plane is a homography of the flat stage, so
 * the inverse is exact: two equations in the plane's x and y.
 */
export function screenToStage(
  pose: Camera3DState,
  index: number,
  width: number,
  height: number,
  x: number,
  y: number,
  gapScale = 1,
  origin = 0,
): { x: number; y: number } {
  if (isRest(pose)) {
    return { x, y };
  }
  const m = projection(pose, index, width, height, gapScale, origin);
  // screen = (m11·u + m21·v + m41, m12·u + m22·v + m42) / (m14·u + m24·v + m44)
  const a1 = m.m11 - x * m.m14;
  const b1 = m.m21 - x * m.m24;
  const c1 = x * m.m44 - m.m41;
  const a2 = m.m12 - y * m.m14;
  const b2 = m.m22 - y * m.m24;
  const c2 = y * m.m44 - m.m42;
  const det = a1 * b2 - a2 * b1;
  if (Math.abs(det) < 1e-9) {
    return { x, y };
  }
  return { x: (c1 * b2 - c2 * b1) / det, y: (a1 * c2 - a2 * c1) / det };
}

export interface StageRect {
  h: number;
  w: number;
  x: number;
  y: number;
}

/**
 * Frame a stage rect in 3D: the pose with `base`'s pitch and yaw whose dolly
 * and truck fit `rect`, as drawn on each of `planes`, inside the viewport
 * with `pad` to spare. The 3D counterpart of the 2D `c.Frame`. Solved by
 * projecting the corners and correcting a few times, since perspective makes
 * the fit only nearly linear in dolly.
 */
export function framePose(
  base: { pitch: number; yaw: number },
  rect: StageRect,
  planes: number[],
  width: number,
  height: number,
  pad: number,
  gapScale = 1,
  origin = 0,
): Camera3DState {
  let pose: Camera3DState = { ...base, dolly: 1, x: 0, y: 0 };
  const corners = [
    [rect.x, rect.y],
    [rect.x + rect.w, rect.y],
    [rect.x, rect.y + rect.h],
    [rect.x + rect.w, rect.y + rect.h],
  ] as const;
  for (let i = 0; i < 6; i++) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const index of planes) {
      const m = projection(pose, index, width, height, gapScale, origin);
      for (const [px, py] of corners) {
        const p = m.transformPoint(new DOMPoint(px, py, 0, 1));
        minX = Math.min(minX, p.x / p.w);
        maxX = Math.max(maxX, p.x / p.w);
        minY = Math.min(minY, p.y / p.w);
        maxY = Math.max(maxY, p.y / p.w);
      }
    }
    const fit = Math.max(
      (maxX - minX) / Math.max(1, width - pad * 2),
      (maxY - minY) / Math.max(1, height - pad * 2),
    );
    pose = {
      ...pose,
      dolly: pose.dolly * fit,
      x: pose.x + (width / 2 - (minX + maxX) / 2) / height,
      y: pose.y + (height / 2 - (minY + maxY) / 2) / height,
    };
  }
  return pose;
}
