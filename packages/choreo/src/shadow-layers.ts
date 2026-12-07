/**
 * Shadows for a plane stack (`PlaneStack`), drawn while it is spread, and at
 * any pose for an element lifted off its plane (`PlaneStack.lift`): flat,
 * planes have nothing to cast onto each other, but a lifted element stands
 * above them all the same.
 *
 * Every plane is parallel and the light is directional, so what a caster on
 * plane i throws onto a lower plane j is its own rounded box on j, offset
 * along the light by the gap between them, blurred more and fainter the
 * further it falls: the Gaussian of a rounded box, the maths of a CSS
 * box-shadow. Darkness also scales with how far the stack is spread, so
 * shadows fade in and out with the camera instead of sharpening as the planes
 * close and vanishing when they meet.
 *
 * Each plane that receives shadow carries its own layer: a canvas inside the
 * plane host, above the plane's own content, drawn flat in stage space. CSS
 * projects it with its plane and paints every higher plane over it, so a
 * shadow is hidden under whatever stands above it by the same paint order
 * that draws the stack. Nothing has to mirror the CSS from outside it: an
 * overlay above every plane must cut each higher surface out of the shadows
 * frame by frame, and any frame it lags shows as a hole trailing whatever
 * moves.
 */
import { PLANE_GAP } from './stack-camera.ts';
import type { Camera3DState, Rect } from './types.ts';

/** one shadow-casting element: its plane, its depth and its stage box */
export interface ShadowSource {
  el: Element;
  /** the plane index it stands at, fractional while its plane moves */
  index: number;
  /**
   * How many plane gaps it stands above its plane (`PlaneStack.lift`): it
   * casts as if that high at any pose, at full darkness. Zero for most.
   */
  lift?: number;
  plane: string;
  /** its own corner radius, so a shadow's corners match its caster's */
  radius: number;
  rect: Rect;
}

export interface ShadowFrame {
  /** each receiving plane's depth, fractional while it moves */
  depthOf: (plane: string) => number;
  height: number;
  /** the camera, which turns a light fixed in the room (`Light.fixed`) */
  pose?: Camera3DState;
  /** measured by the caller only when they may have changed */
  sources: ShadowSource[];
  /** how far apart the planes stand, from 0 (flat) to 1 */
  spread: number;
  width: number;
}

/**
 * A directional light, in the stack's own space: the direction toward it,
 * with z toward the viewer. A caster's shadow falls away from it.
 */
export interface Light {
  /**
   * What the light stays fixed to as the camera turns: the stack, so every
   * shadow turns with its plane (the default), or the room (`'view'`), so
   * shadows slide across the planes as they tilt and swing under it
   * (`LitShadows`). Its direction is in that space.
   */
  fixed?: 'stack' | 'view';
  x: number;
  y: number;
  z: number;
}

/** the light never grazes flatter than this, so no shadow runs off to infinity */
const MIN_Z = 0.25;

/**
 * The direction toward the light in the planes' own space at `pose`: a light
 * fixed in the room (`fixed: 'view'`) turns against the planes' rotation; a
 * light fixed to the stack is the same at every pose.
 */
export function lightAt(light: Light, pose: Camera3DState): Light {
  if (light.fixed !== 'view') {
    return light;
  }
  // the planes' rotation (`planeMatrix`), undone: what the room's light is
  // to a plane that has turned under it
  const turn = new DOMMatrix()
    .rotateSelf(pose.pitch, 0, 0)
    .rotateSelf(0, 0, pose.yaw)
    .inverse();
  const p = turn.transformPoint(new DOMPoint(light.x, light.y, light.z, 0));
  return { x: p.x, y: p.y, z: Math.max(MIN_Z, p.z) };
}

/** above and to the upper left, so shadows fall down and to the right however the camera turns */
export const DEFAULT_LIGHT: Light = { x: -0.16, y: -0.26, z: 1 };
/**
 * A caster throws two shadows, as an object under real light does: a
 * contact shadow, tight and darker, close under it, a third of the way along
 * the light; and an ambient one, wide and faint, falling the whole way with
 * the light. Each has a blur at contact and a growth per px of distance, a
 * darkness at contact and the distance over which it halves. Both are a cool
 * deep ink rather than black, which reads as shade, not as a hole.
 */
const CONTACT = {
  along: 0.35,
  sigma: 1.5,
  grow: 0.035,
  opacity: 0.2,
  half: 240,
};
const AMBIENT = { along: 1, sigma: 6, grow: 0.12, opacity: 0.14, half: 560 };
const INK = '16 20 38';

export class ShadowLayers {
  private drawn = new Map<string, string>();
  private layers = new Map<string, HTMLCanvasElement>();
  private light: Light;

  constructor(light: Light = DEFAULT_LIGHT) {
    this.light = light;
  }

  /**
   * Give a plane host its shadow layer. It goes first among the host's
   * children, ahead of anything a template renders there, and stacks above
   * them. Returns the detach.
   */
  attach(plane: string, host: HTMLElement): () => void {
    const canvas = document.createElement('canvas');
    canvas.hidden = true;
    canvas.setAttribute('aria-hidden', 'true');
    canvas.style.cssText =
      'position:absolute;inset:0;width:100%;height:100%;z-index:1;pointer-events:none';
    // the layer stacks within its own plane, never above a higher one
    host.style.isolation = 'isolate';
    host.prepend(canvas);
    this.layers.set(plane, canvas);
    this.drawn.delete(plane);
    return () => {
      canvas.remove();
      if (this.layers.get(plane) === canvas) {
        this.layers.delete(plane);
        this.drawn.delete(plane);
      }
    };
  }

  hide(): void {
    for (const [plane, canvas] of this.layers) {
      canvas.hidden = true;
      this.drawn.delete(plane);
    }
  }

  render({ depthOf, height, pose, sources, spread, width }: ShadowFrame): void {
    const light = pose ? lightAt(this.light, pose) : this.light;
    const gap = PLANE_GAP * spread;
    const dpr = Math.min(window.devicePixelRatio, 2);
    for (const [plane, canvas] of this.layers) {
      const depth = depthOf(plane);
      // what this plane has to receive shadow: what stands on it, not what
      // is lifted off it. A lifted element stands above its plane, so the
      // plane's shadows fall under it, never on it; this layer paints over
      // everything on its plane, so shade received there would veil the
      // lifted element itself, and dim a pane summoned over the board
      const surfaces = sources.filter((s) => s.plane === plane && !s.lift);
      const above = sources.filter((s) => s.plane === plane && s.lift);
      const casts = sources.flatMap((s) => {
        const lift = s.lift ?? 0;
        // a lifted caster stands above its own plane at any pose, so it
        // casts even flat, onto its plane and those below
        if (s.index < depth || (gap === 0 && !lift)) {
          return [];
        }
        const dz = (s.index - depth) * gap + lift * PLANE_GAP;
        const presence = lift ? 1 : Math.min(1, spread);
        return dz >= 1 && presence > 0 ? [{ dz, presence, s }] : [];
      });
      if (!surfaces.length || !casts.length) {
        canvas.hidden = true;
        this.drawn.delete(plane);
        continue;
      }
      const key = [width, height, dpr, gap, light.x, light.y, light.z];
      for (const { radius, rect: r } of surfaces) {
        key.push(r.x, r.y, r.width, r.height, radius);
      }
      key.push(-1);
      for (const { dz, presence, s } of casts) {
        key.push(
          dz,
          presence,
          s.rect.x,
          s.rect.y,
          s.rect.width,
          s.rect.height,
          s.radius,
        );
      }
      const frameKey = key.join(',');
      if (this.drawn.get(plane) === frameKey) {
        continue;
      }
      this.drawn.set(plane, frameKey);
      for (const { radius, rect: r } of above) {
        key.push(-2, r.x, r.y, r.width, r.height, radius);
      }
      draw(canvas, {
        above,
        casts,
        dpr,
        height,
        light,
        surfaces,
        width,
      });
      canvas.hidden = false;
    }
  }
}

function draw(
  canvas: HTMLCanvasElement,
  {
    above,
    casts,
    dpr,
    height,
    light,
    surfaces,
    width,
  }: {
    /** what is lifted off this plane: the layer never shades over it */
    above: ShadowSource[];
    /** each cast's darkness: the stack's spread, 0 to 1, or full when lifted */
    casts: { dz: number; presence: number; s: ShadowSource }[];
    dpr: number;
    height: number;
    light: Light;
    surfaces: ShadowSource[];
    width: number;
  },
): void {
  const w = Math.round(width * dpr);
  const h = Math.round(height * dpr);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext('2d')!;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalCompositeOperation = 'source-over';
  ctx.clearRect(0, 0, w, h);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  // Each shadow is a blurred copy of its caster's box. The box itself is
  // drawn off the canvas and only its shadow thrown back in, so the shadow is
  // all that lands. A canvas shadow's offset and blur are in device pixels,
  // and its blur is twice the Gaussian's sigma.
  const away = width + height;
  ctx.fillStyle = '#000';
  ctx.shadowOffsetX = away * dpr;
  ctx.shadowOffsetY = 0;
  for (const { dz, presence, s } of casts) {
    const r = s.rect;
    for (const part of [AMBIENT, CONTACT]) {
      const sigma = part.sigma + dz * part.grow;
      const fall = dz * part.along;
      ctx.shadowBlur = sigma * 2 * dpr;
      ctx.shadowColor = `rgb(${INK} / ${(presence * part.opacity) / (1 + dz / part.half)})`;
      ctx.beginPath();
      ctx.roundRect(
        r.x + (-light.x / light.z) * fall - away,
        r.y + (-light.y / light.z) * fall,
        r.width,
        r.height,
        s.radius,
      );
      ctx.fill();
    }
  }

  // Shadow falls only on what this plane has to receive it.
  ctx.shadowColor = 'transparent';
  ctx.globalCompositeOperation = 'destination-in';
  ctx.beginPath();
  for (const { radius, rect: r } of surfaces) {
    ctx.roundRect(r.x, r.y, r.width, r.height, radius);
  }
  ctx.fill();

  // and never where something lifted off the plane stands over a surface
  // that receives it: the lifted thing is above the shade, not under it
  if (above.length) {
    ctx.globalCompositeOperation = 'destination-out';
    ctx.beginPath();
    for (const { radius, rect: r } of above) {
      ctx.roundRect(r.x, r.y, r.width, r.height, radius);
    }
    ctx.fill();
  }
}
