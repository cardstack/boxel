/**
 * The scope a participant belongs to (ADR 018 §1.2, §1.3): in the operator,
 * the screenset on screen. The orchestration declares it as data on an
 * ancestor, `data-choreo-scope` naming the scope and `data-choreo-crossing`
 * the roles that may pair across a change of it (space separated), and the
 * engine reads it. A leaver's scope is the one it stood in before the pass,
 * an arrival's the one it stands in after, so a pass that changes the
 * scope (a crossing) pairs only what the new scope declares may cross.
 * Outside any scope, everything pairs as it always has.
 */
import type { Sprite } from './types.ts';

export interface Scope {
  /** the roles that may pair across a change of scope */
  crossing: ReadonlySet<string>;
  name: string;
}

export const SCOPE = 'data-choreo-scope';
export const CROSSING = 'data-choreo-crossing';

/** the scope `el` stands in now, if any */
export function scopeOf(el: Element): Scope | undefined {
  const holder = el.closest(`[${SCOPE}]`);
  const name = holder?.getAttribute(SCOPE);
  if (!holder || !name) {
    return undefined;
  }
  return {
    crossing: new Set(
      (holder.getAttribute(CROSSING) ?? '').split(/\s+/).filter(Boolean),
    ),
    name,
  };
}

/**
 * Whether a leaver and an arrival of the same identity may be paired as
 * one thing: within one scope, always (§1.2); across a change of scope,
 * only when the arrival's scope declares its role crossing (§1.3)
 */
export function mayPair(sender: Sprite, receiver: Sprite): boolean {
  const from = sender.scope;
  const to = receiver.scope;
  if (!from || !to || from.name === to.name) {
    return true;
  }
  return receiver.role !== null && to.crossing.has(receiver.role);
}
