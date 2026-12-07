/**
 * Stacking, computed (ADR 014). The orchestrator is the only code that
 * writes a z-index: planes are ordered by the plane stack, and within a
 * plane each region orders its participants by what they declare (their
 * order in a group, `data-choreo-order`) and by what they are doing. No
 * component picks a number; every number comes out of `stackOf`.
 *
 * Every stacked participant is its own stacking context, so these numbers
 * only ever compete with their siblings in one context: a stack's cards
 * against each other, never against a stack elsewhere.
 */

/** what a participant is doing, lowest to highest */
export type Stratum =
  /** standing where it belongs, by its declared order */
  | 'rest'
  /** the receiving half of a crossing: the new face of a thing */
  | 'received'
  /** the old face of a thing, dissolving over its new one */
  | 'counterpart'
  /** going back into the thing it came from, over everything it crosses */
  | 'home';

/** how far apart the strata stand: room for a group's whole order */
const STRATUM = 1000;

/**
 * What a member of a group is made of while it moves, inside its own layer
 * (a stack's card, isolated, so these only stack against each other): the
 * live element, the still it steps back as (`PressSpec.still`), and that
 * still's header, which travels on its own to where the member's header
 * lands
 */
export type Part = 'live' | 'still' | 'header';

/**
 * A scene's depth (ADR 014 §1.4), declared by the orchestration that plays
 * it and injected into its region (`<Choreo @depth>`): the order, back to
 * front, of what is drawn inside one member's layer (`within`), and of
 * what crosses a group over every member of it (`over`). The engine
 * computes every z-index from it; no number is chosen anywhere else.
 * Each list names every one of its kinds exactly once.
 */
export interface Depth {
  over: readonly Exclude<Stratum, 'rest'>[];
  within: readonly Part[];
}

/** the depth a region that declares none plays by */
export const DEFAULT_DEPTH: Depth = {
  over: ['received', 'counterpart', 'home'],
  within: ['live', 'still', 'header'],
};

const STRATA = ['received', 'counterpart', 'home'] as const;
const PARTS = ['live', 'still', 'header'] as const;

/** a declared depth, checked: every kind named, once */
export function depthOf(depth: Depth | undefined): Depth {
  if (!depth) {
    return DEFAULT_DEPTH;
  }
  const whole = (list: readonly string[], kinds: readonly string[]) =>
    list.length === kinds.length && kinds.every((k) => list.includes(k));
  if (!whole(depth.over, STRATA) || !whole(depth.within, PARTS)) {
    throw new Error(
      `choreo: a depth names each of ${STRATA.join(', ')} in \`over\` and ` +
        `each of ${PARTS.join(', ')} in \`within\`, once`,
    );
  }
  return depth;
}

/** a participant's z-index: its stratum, then its order within it */
export function stackOf(
  stratum: Stratum,
  order = 0,
  depth: Depth = DEFAULT_DEPTH,
): number {
  const within = Math.max(0, Math.min(STRATUM - 2, Math.round(order)));
  const rank =
    stratum === 'rest'
      ? 0
      : depth.over.indexOf(stratum as Exclude<Stratum, 'rest'>) + 1;
  return rank * STRATUM + within + 1;
}

/**
 * A frosted skin closing under its receiver (compile.ts, the frost rule):
 * beneath everything that stands at rest in its stacking context, so every
 * face and row the receiver carries is drawn over it, while it still draws
 * over the planes below its own
 */
export const UNDER = -1;

/** a part's z-index inside its member's layer */
export function partOf(part: Part, depth: Depth = DEFAULT_DEPTH): number {
  return depth.within.indexOf(part) + 1;
}

/**
 * Inside a flyer that carries a face (`Sprite.face`), above the flyer's
 * own content (which is isolated, so it stacks as one): the plate, then
 * the face over it
 */
export const CARRIED = { face: 2, plate: 1 } as const;

/** a participant's declared order in its group, if it declares one */
export function declaredOrder(element: Element): number | undefined {
  const raw = element.getAttribute('data-choreo-order');
  if (raw === null || raw === '') {
    return undefined;
  }
  const order = Number(raw);
  return Number.isFinite(order) ? order : undefined;
}

/**
 * Stand a participant at rest by its declared order: its z-index, and its
 * own stacking context so nothing inside it stacks against anything
 * outside it. A participant that declares no order is left to document
 * order.
 */
export function restack(element: HTMLElement) {
  const order = declaredOrder(element);
  if (order === undefined) {
    return;
  }
  element.style.zIndex = String(stackOf('rest', order));
  element.style.isolation = 'isolate';
}

/**
 * How far apart, as a fraction of the gap between two planes, a group's
 * layers stand when depth shows
 */
export const SUBLAYER = 0.1;
/** the farthest a group's top layer stands: a taller group closes up */
export const SUBLAYER_REACH = 0.6;

/** how far above its plane, in plane gaps, a layer of order `order` stands */
export function sublayerOf(order: number): number {
  return (Math.max(0, order) + 1) * SUBLAYER;
}
