/**
 * The drag protocol (docs/adr/017-carry-across-documents-through-a-broker-onto-a-ghost-layer.md):
 * the record a drag carries and the messages its roles send. Everything
 * here is plain data that survives structured cloning, because any of it
 * may cross a document edge (§1.3).
 *
 *   source  → broker   lift (request), move, release, cancel
 *   broker  → source   restore, released
 *   broker  → target   over (request), leave, adopt (request), reveal
 *   broker  → ghost    show (request), follow, land (request), home (request), hide
 *
 * Geometry on the wire is in the coordinates of the document that sends or
 * receives it; the broker converts between a surface's coordinates and the
 * page with the rect it assigned that surface (§1.5).
 */

export interface Point {
  x: number;
  y: number;
}

export interface Rect {
  h: number;
  w: number;
  x: number;
  y: number;
}

/** what a target may do with what is carried; the source permits, the target picks */
export type Effect = 'copy' | 'link' | 'move';

/**
 * How the ghost layer draws what is carried, without the source's DOM.
 *
 * - `element`: the source's own element, which the ghost layer clones. Only
 *   when the source and the ghost layer share a document (§1.3); a client
 *   on any other link sends `html` instead.
 * - `html`: markup, such as a card's prerendered fitted HTML, which the
 *   ghost layer sanitizes before it shows it (§1.4).
 * - `chip`: a title, and a count for several items.
 */
export type GhostFace =
  // `ref` names the element in this document's registry (ghost-face.ts)
  | { ref?: string; type: 'element' }
  | { css?: string; html: string; type: 'html' }
  | { count?: number; title: string; type: 'chip' };

/** what a drag carries: inert, cloneable, the same in every document */
export interface Carried {
  /** the effects the source permits, in its order of preference */
  effects: Effect[];
  face: GhostFace;
  /** where the item stood when lifted, in the source's coordinates */
  from: Rect;
  /** where the pointer gripped it, as a fraction of its box */
  grip: Point;
  /** what is carried: cards, files, anything the app names by id */
  items: { id: string; realm?: string }[];
  kind: string;
}

/** a target's answer to `over` */
export interface Offer {
  effect: Effect | null;
  /** where the item would land, in the target document's coordinates */
  preview?: Rect;
  target: string | null;
}

/** what a drag came to, reported once, as soon as it is decided (§1.7) */
export type Outcome =
  | {
      carried: Carried;
      effect: Effect;
      kind: 'dropped';
      source: string;
      surface: string;
      target: string;
    }
  | { carried: Carried; kind: 'cancelled'; source: string };

export const PROTOCOL_VERSION = 1;

/**
 * One message on a link. A request carries `id`; its reply carries `re`
 * with `ok`, and `body` or `error`.
 */
export interface Envelope {
  body?: unknown;
  error?: string;
  id?: number;
  kind: string;
  ok?: boolean;
  re?: number;
  v: number;
}

export function isEnvelope(value: unknown): value is Envelope {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Envelope).v === PROTOCOL_VERSION &&
    typeof (value as Envelope).kind === 'string'
  );
}

export function contains(r: Rect, p: Point): boolean {
  return p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
}

export function offset(r: Rect, by: Point): Rect {
  return { ...r, x: r.x + by.x, y: r.y + by.y };
}
