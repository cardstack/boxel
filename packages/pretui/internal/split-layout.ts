// Pretui — the sizing math behind SplitPanes: a layout is one percentage per
// pane, adding up to 100. Nothing here reads the DOM.

export interface PaneConstraints {
  /** Below its minimum, the pane closes to 0 instead of stopping there. */
  collapsible: boolean;
  defaultSize?: number;
  minSize?: number;
  maxSize?: number;
}

// Sizes come from dividing pixels, so they're compared and stored to this
// many decimal places.
const PRECISION = 10;

function round(size: number): number {
  return parseFloat(size.toFixed(PRECISION));
}

function same(a: number, b: number): boolean {
  return a.toFixed(PRECISION) === b.toFixed(PRECISION);
}

function total(layout: number[]): number {
  return layout.reduce((sum, size) => sum + size, 0);
}

export function sameLayout(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((size, i) => same(size, b[i]!));
}

/** The size nearest `size` that the pane can take. */
function fit(
  size: number,
  { collapsible, minSize = 0, maxSize = 100 }: PaneConstraints,
): number {
  if (size < minSize && !same(size, minSize)) {
    size = collapsible ? 0 : minSize;
  }
  return round(Math.min(maxSize, size));
}

/** Where the panes start: each at its default size, with what's left shared
 * equally by the panes that set none, then fitted to their constraints. */
export function defaultLayout(panes: PaneConstraints[]): number[] {
  let layout = fittedDefaults(panes);
  if (same(total(layout), 100)) {
    return layout;
  }
  // The others can't always fill the room a closed pane leaves, and a layout
  // that doesn't add up to 100 refuses every move, so then none starts closed.
  let open = fittedDefaults(
    panes.map((pane) => ({ ...pane, collapsible: false })),
  );
  return same(total(open), 100) ? open : layout;
}

function fittedDefaults(panes: PaneConstraints[]): number[] {
  let unsized = panes.filter((pane) => pane.defaultSize == null).length;
  let left = 100 - total(panes.map((pane) => pane.defaultSize ?? 0));
  let wanted = panes.map((pane) => pane.defaultSize ?? left / unsized);
  let sum = total(wanted);
  if (!same(sum, 100)) {
    // With nothing to scale, the panes share the group equally.
    wanted = wanted.map((size) =>
      same(sum, 0) ? 100 / panes.length : (100 / sum) * size,
    );
  }
  let layout = wanted.map((size, i) => fit(size, panes[i]!));
  let spare = total(wanted) - total(layout);
  for (let i = 0; i < layout.length && !same(spare, 0); i++) {
    let size = fit(layout[i]! + spare, panes[i]!);
    // Rounding can leave a sliver, which mustn't close a pane that's at its
    // minimum.
    if (size === 0 && Math.abs(spare) < 1e-6) {
      continue;
    }
    spare -= size - layout[i]!;
    layout[i] = size;
  }
  return layout;
}

/**
 * Moves the divider after pane `index` by `delta` percent, from where it was
 * in `start`. The pane it moves away from grows, and the panes it moves
 * toward give up the room, nearest first, each down to its own limit.
 *
 * `current` is the layout on screen, which differs from `start` partway
 * through a gesture. It's returned when the move can't be made.
 */
export function moveDivider({
  current,
  delta,
  index,
  panes,
  start = current,
}: {
  current: number[];
  delta: number;
  index: number;
  panes: PaneConstraints[];
  start?: number[];
}): number[] {
  if (same(delta, 0)) {
    return start;
  }
  let forward = delta > 0;
  let growing = forward ? index : index + 1;
  let shrinking = forward ? index + 1 : index;
  // Panes shrink from the divider outward in the direction of travel, and any
  // growth the nearest pane can't take goes outward on the other side.
  let ahead = forward ? 1 : -1;
  // Rounded as sizes are, or a sliver left over would close a pane that's at
  // its minimum.
  let distance = round(Math.abs(delta));

  let growthRoom = 0;
  for (let i = growing; i >= 0 && i < panes.length; i -= ahead) {
    growthRoom += fit(100, panes[i]!) - start[i]!;
  }
  distance = Math.min(distance, Math.abs(growthRoom));

  // A closed pane opens at its minimum, however short the move.
  if (start[growing] === 0) {
    distance = Math.max(distance, panes[growing]!.minSize ?? 0);
  }

  let next = [...start];
  let freed = 0;
  for (
    let i = shrinking;
    i >= 0 && i < panes.length && freed < distance && !same(freed, distance);
    i += ahead
  ) {
    let size = fit(start[i]! - (distance - freed), panes[i]!);
    freed += start[i]! - size;
    next[i] = size;
  }
  if (sameLayout(current, next)) {
    return current;
  }

  // A pane that closed freed more than the move asked for.
  for (
    let i = growing;
    i >= 0 && i < panes.length && !same(freed, 0);
    i -= ahead
  ) {
    let size = fit(next[i]! + freed, panes[i]!);
    freed -= size - next[i]!;
    next[i] = size;
  }

  return same(total(next), 100) ? next : current;
}

// A move is refused when it would close or open a pane and the others can't
// balance the room that takes. These are the moves that work at the distances
// where a pane on either side reaches one of its limits, shortest first.
function stops(
  layout: number[],
  panes: PaneConstraints[],
  index: number,
  toward: 'start' | 'end',
): { distance: number; layout: number[] }[] {
  let sign = toward === 'start' ? -1 : 1;
  let distances: number[] = [];
  let passed = 0;
  let shrinking = toward === 'start' ? index : index + 1;
  for (let i = shrinking; i >= 0 && i < panes.length; i += sign) {
    let { collapsible, minSize = 0 } = panes[i]!;
    distances.push(passed + layout[i]! - minSize);
    passed += collapsible ? layout[i]! : layout[i]! - minSize;
    distances.push(passed);
  }
  passed = 0;
  let growing = toward === 'start' ? index + 1 : index;
  for (let i = growing; i >= 0 && i < panes.length; i -= sign) {
    let { minSize = 0, maxSize = 100 } = panes[i]!;
    distances.push(passed + minSize - layout[i]!);
    passed += maxSize - layout[i]!;
    distances.push(passed);
  }
  return distances
    .filter((distance) => distance > 0)
    .sort((a, b) => a - b)
    .map((distance) => ({
      distance,
      layout: moveDivider({
        current: layout,
        delta: sign * distance,
        index,
        panes,
      }),
    }))
    .filter((stop) => !sameLayout(stop.layout, layout));
}

/** The layout with the divider after pane `index` as far as it goes: toward
 * the start, that pane at its smallest; toward the end, at its largest. */
export function moveDividerToLimit(
  layout: number[],
  panes: PaneConstraints[],
  index: number,
  toward: 'start' | 'end',
): number[] {
  let sign = toward === 'start' ? -1 : 1;
  let furthest = layout;
  // Of the moves that take the pane as far, the shortest disturbs the other
  // panes least.
  for (let { layout: next } of stops(layout, panes, index, toward)) {
    if ((next[index]! - furthest[index]!) * sign > 0) {
      furthest = next;
    }
  }
  return furthest;
}

/** Moves the divider after pane `index` one step. When the full step is
 * refused, it goes as far as it can within the step, or else to the nearest
 * place past it. */
export function stepDivider(
  layout: number[],
  panes: PaneConstraints[],
  index: number,
  delta: number,
): number[] {
  let next = moveDivider({ current: layout, delta, index, panes });
  if (!sameLayout(next, layout)) {
    return next;
  }
  let reachable = stops(layout, panes, index, delta < 0 ? 'start' : 'end');
  let within = reachable.filter(({ distance }) => distance <= Math.abs(delta));
  return (within.at(-1) ?? reachable[0])?.layout ?? layout;
}

/**
 * Opens a closed first or last pane at `wanted`, or else its default size, its
 * minimum, or half the group, or as near that as there's room for. The other
 * panes make room from the divider outward, each down to its own minimum, or
 * to half its size when it sets none. Undefined when they can't free the
 * pane's minimum.
 */
export function openPane(
  layout: number[],
  panes: PaneConstraints[],
  index: number,
  wanted?: number,
): number[] | undefined {
  let { defaultSize, maxSize = 100, minSize = 0 } = panes[index]!;
  let target = Math.min(
    Math.max(wanted || defaultSize || minSize || 50, minSize),
    maxSize,
  );
  let next = [...layout];
  let step = index === 0 ? 1 : -1;
  let room = 0;
  for (
    let i = index + step;
    i >= 0 && i < next.length && room < target;
    i += step
  ) {
    let size = next[i]!;
    let keep = panes[i]!.minSize ?? size / 2;
    let give = Math.min(Math.max(size - keep, 0), target - room);
    next[i] = round(size - give);
    room += give;
  }
  if (room <= 0 || room < minSize) {
    return undefined;
  }
  // The pane takes what the others' rounded sizes leave, since a layout that
  // doesn't add up to 100 refuses every later move.
  next[index] = 0;
  next[index] = round(100 - total(next));
  return next;
}
