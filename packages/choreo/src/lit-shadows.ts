/**
 * Shadows lit by a light that stays put while the stack turns under it: the
 * stack's pose turns the light into the planes' own space, so as the planes
 * tilt and swing, every shadow slides, lengthens and softens across what it
 * falls on, the way a model turned under a desk lamp does.
 *
 * Each shadow is an element of its own, not a plane-sized canvas painted
 * every frame: a caster's rounded box in a cool ink, blurred once into a
 * small canvas of its own when the casters change, standing on the plane it
 * falls on, inside a clip of the surface that receives it. What changes
 * with the pose is only where it stands (`translate`) and how dark it is
 * (`opacity`): no filter runs per frame, the compositor moves and fades a
 * finished texture. At rest and on a gesture the
 * stack writes them inline (`render`); through a camera flight they are
 * platform animations sampled from the flight's own curve, on its clock
 * (`flight`, ADR 007 §1.4), so a shadow never trails its plane by a frame.
 *
 * A caster on plane i throws its box onto a lower plane j, offset along the
 * light by the gap between them, as a contact shadow (tight, dark, a third
 * of the way along the light) and an ambient one (wide, faint, the whole way
 * along), each fainter the further it falls. Darkness scales with the
 * stack's spread, so shadows come and go with the camera.
 */
import {
  type Light,
  lightAt,
  type ShadowFrame,
  type ShadowSource,
} from './shadow-layers.ts';
import { PLANE_GAP, spreadOf } from './stack-camera.ts';
import type { Camera3DState, Rect } from './types.ts';

// Soft rather than dark: a wide penumbra that grows quickly with distance,
// and a faint contact shadow close under the caster
const CONTACT = { along: 0.3, sigma: 3, grow: 0.05, opacity: 0.1, half: 300 };
const AMBIENT = { along: 1, sigma: 16, grow: 0.16, opacity: 0.16, half: 800 };
const PARTS = [AMBIENT, CONTACT] as const;
// a cool deep blue, multiplied into what it falls on: shade deepens the
// picture's own colour and leaves white paper a clean blue-grey, where a
// black veil would dull both
const INK = 'rgb(44 54 104)';
/**
 * One texture of shadow on one receiving surface: every caster that stands
 * the same height above it, in one part. They all slide by the same offset
 * and fade by the same amount, so they are one layer for the compositor,
 * however many cast.
 */
interface Sprite {
  el: HTMLCanvasElement;
  /** how many planes the caster stands above the receiver */
  gaps: number;
  /** how many plane gaps it is lifted off its own plane (`PlaneStack.lift`) */
  lift: number;
  part: (typeof PARTS)[number];
}

interface Layer {
  box: HTMLElement;
  key: string;
  sprites: Sprite[];
}

export class LitShadows {
  private layers = new Map<string, Layer>();
  private light: Light;

  constructor(light: Light) {
    this.light = light;
  }

  /** give a plane host its shadow layer, above the plane's own content; returns the detach */
  attach(plane: string, host: HTMLElement): () => void {
    const box = document.createElement('div');
    box.hidden = true;
    box.setAttribute('aria-hidden', 'true');
    box.setAttribute('data-choreo-shadows', '');
    box.style.cssText =
      'position:absolute;inset:0;z-index:1;pointer-events:none;overflow:hidden;mix-blend-mode:multiply';
    // the layer stacks within its own plane, never above a higher one
    host.style.isolation = 'isolate';
    host.prepend(box);
    const layer = { box, key: '', sprites: [] };
    this.layers.set(plane, layer);
    return () => {
      box.remove();
      if (this.layers.get(plane) === layer) {
        this.layers.delete(plane);
      }
    };
  }

  /**
   * Build the shadows ahead of any pose, hidden: what casts and what
   * receives decides them, not the camera, so a flight that lifts off finds
   * them drawn and only moves them. When given an IdleDeadline, yields
   * between planes once the idle budget is low and returns true if more
   * planes remain to be built on a subsequent idle slice.
   */
  prepare(
    frame: ShadowFrame & { gapScale: number },
    deadline?: IdleDeadline,
    startIndex = 0,
  ): number {
    let i = 0;
    for (const [plane, layer] of this.layers) {
      if (i++ < startIndex) {
        continue;
      }
      this.build(plane, layer, frame);
      if (deadline && deadline.timeRemaining() < 4) {
        return i;
      }
    }
    return -1;
  }

  hide(): void {
    for (const layer of this.layers.values()) {
      layer.box.hidden = true;
    }
  }

  /** stand every shadow where the pose puts it, inline */
  render(frame: ShadowFrame & { gapScale: number; pose: Camera3DState }): void {
    const light = lightAt(this.light, frame.pose);
    for (const [plane, layer] of this.layers) {
      this.build(plane, layer, frame);
      if (!layer.sprites.length) {
        layer.box.hidden = true;
        continue;
      }
      layer.box.hidden = false;
      for (const sprite of layer.sprites) {
        const { opacity, translate } = place(sprite, light, frame.spread);
        sprite.el.style.translate = translate;
        sprite.el.style.opacity = opacity;
      }
    }
  }

  /**
   * The shadows through a camera flight: each one's place and darkness at
   * every sample of the curve, as keyframes on the flight's timing, set to
   * where it stands. Returns the animations, which the flight owns.
   */
  flight(
    frame: ShadowFrame & { gapScale: number; pose: Camera3DState },
    samples: Camera3DState[],
    options: KeyframeAnimationOptions,
    at: number,
  ): Animation[] {
    const animations: Animation[] = [];
    const offsets = samples.map((_, i) => i / (samples.length - 1));
    for (const [plane, layer] of this.layers) {
      this.build(plane, layer, frame);
      layer.box.hidden = !layer.sprites.length;
      for (const sprite of layer.sprites) {
        const frames = samples.map((pose, i) => ({
          easing: 'linear',
          offset: offsets[i],
          ...place(
            sprite,
            lightAt(this.light, pose),
            spreadOf(pose) * frame.gapScale,
          ),
        }));
        const a = sprite.el.animate(frames, options);
        a.currentTime = at;
        animations.push(a);
      }
    }
    return animations;
  }

  /**
   * The plane's shadows as elements: on each receiving surface, one per
   * part per height the casters stand at, rebuilt only when what casts or
   * receives has changed, never for a new pose
   */
  private build(
    plane: string,
    layer: Layer,
    { depthOf, gapScale, sources }: ShadowFrame & { gapScale: number },
  ): void {
    const depth = depthOf(plane);
    const surfaces = sources.filter((s) => s.plane === plane && !s.lift);
    const casts = sources.filter((s) => {
      const lift = s.lift ?? 0;
      return s.index > depth || lift > 0;
    });
    const key = JSON.stringify([
      gapScale,
      surfaces.map((s) => [s.rect, s.radius]),
      casts.map((s) => [s.rect, s.radius, s.index - depth, s.lift ?? 0]),
    ]);
    if (key === layer.key) {
      return;
    }
    layer.key = key;
    layer.box.replaceChildren();
    layer.sprites = [];
    for (const surface of surfaces) {
      const clip = document.createElement('div');
      const r = surface.rect;
      clip.style.cssText =
        `position:absolute;left:${r.x}px;top:${r.y}px;width:${r.width}px;` +
        `height:${r.height}px;border-radius:${surface.radius}px;overflow:hidden`;
      // the casters that move as one: the same height above this plane
      const heights = new Map<string, ShadowSource[]>();
      for (const caster of casts) {
        const at = `${caster.index - depth}|${caster.lift ?? 0}`;
        heights.set(at, [...(heights.get(at) ?? []), caster]);
      }
      for (const group of heights.values()) {
        const gaps = group[0]!.index - depth;
        const lift = group[0]!.lift ?? 0;
        // the furthest it falls, at full spread: its blur, and its reach
        const far = (Math.max(0, gaps) * gapScale + lift) * PLANE_GAP;
        for (const part of PARTS) {
          const sigma = part.sigma + far * part.grow;
          const reach = far * part.along + margin(sigma);
          const near = group.filter((c) => overlaps(c.rect, r, reach));
          if (!near.length) {
            continue;
          }
          const { el, x, y } = blurred(near, sigma);
          el.style.left = `${x - r.x}px`;
          el.style.top = `${y - r.y}px`;
          clip.append(el);
          layer.sprites.push({ el, gaps, lift, part });
        }
      }
      if (clip.childElementCount) {
        layer.box.append(clip);
      }
    }
  }
}

/** how far a blur of `sigma` reaches past its box */
function margin(sigma: number): number {
  return Math.ceil(sigma * 3);
}

/**
 * Casters' rounded boxes blurred into one canvas, once: each box is drawn
 * off the canvas and only its shadow thrown back in, so overlapping casters
 * shade as one, as real shadows do, rather than darkening twice. A wide blur
 * is drawn at half resolution and loses nothing to it, at a quarter of the
 * memory. Returns the canvas and where it stands in stage space.
 */
function blurred(
  casters: ShadowSource[],
  sigma: number,
): { el: HTMLCanvasElement; x: number; y: number } {
  const m = margin(sigma);
  const x = Math.min(...casters.map((c) => c.rect.x)) - m;
  const y = Math.min(...casters.map((c) => c.rect.y)) - m;
  const width =
    Math.max(...casters.map((c) => c.rect.x + c.rect.width)) + m - x;
  const height =
    Math.max(...casters.map((c) => c.rect.y + c.rect.height)) + m - y;
  // a blur hides resolution: the wider it is, the fewer pixels it needs
  const scale = sigma >= 24 ? 0.25 : sigma >= 8 ? 0.5 : 1;
  const el = document.createElement('canvas');
  el.width = Math.ceil(width * scale);
  el.height = Math.ceil(height * scale);
  el.style.cssText =
    `position:absolute;width:${width}px;height:${height}px;` +
    'will-change:translate,opacity';
  const ctx = el.getContext('2d');
  if (ctx) {
    const away = el.width + el.height;
    ctx.scale(scale, scale);
    ctx.fillStyle = '#000';
    ctx.shadowColor = INK;
    // a canvas shadow's blur and offset are in device pixels, and its blur
    // is twice the Gaussian's sigma
    ctx.shadowBlur = sigma * 2 * scale;
    ctx.shadowOffsetX = away;
    ctx.beginPath();
    for (const { radius, rect } of casters) {
      ctx.roundRect(
        rect.x - x - away / scale,
        rect.y - y,
        rect.width,
        rect.height,
        radius,
      );
    }
    ctx.fill();
  }
  return { el, x, y };
}

/** where a shadow stands and how dark it is, under `light` at `spread` */
function place(
  { gaps, lift, part }: Sprite,
  light: Light,
  spread: number,
): { opacity: string; translate: string } {
  const dz = (Math.max(0, gaps) * spread + lift) * PLANE_GAP;
  const presence = lift ? 1 : Math.min(1, spread);
  const fall = dz * part.along;
  const x = (-light.x / light.z) * fall;
  const y = (-light.y / light.z) * fall;
  const opacity = dz < 1 ? 0 : (presence * part.opacity) / (1 + dz / part.half);
  return {
    opacity: opacity.toFixed(4),
    translate: `${x.toFixed(2)}px ${y.toFixed(2)}px`,
  };
}

function overlaps(a: Rect, b: Rect, by: number): boolean {
  return (
    a.x - by < b.x + b.width &&
    a.x + a.width + by > b.x &&
    a.y - by < b.y + b.height &&
    a.y + a.height + by > b.y
  );
}
