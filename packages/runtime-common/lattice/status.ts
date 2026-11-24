// What a realm answers when asked how its filled fields stand: for the whole
// realm, and for one card.

import type { LatticeStatus } from './refresh.ts';
import type { RefusedRule, ServerRule, UnresolvedType } from './rules.ts';
import type { FieldStatus } from './watches.ts';

// One rule field of a card.
export interface CardFieldStatus {
  field: string;
  ruleId: string;
  lag: ServerRule['lag']['kind'];
  // False for a field nothing is kept for yet: the card has not been given
  // its watches, which happens when it is first indexed.
  watched: boolean;
  // Whether the field is due a refresh. A field with nothing kept is.
  pending: boolean;
  // Milliseconds since the epoch, or null.
  pendingSince: number | null;
  lastRunAt: number | null;
  lastError: unknown;
}

// The rule fields of a card whose index row lists `types`, with what is kept
// for each.
export function cardFieldStatus(
  rules: Iterable<ServerRule>,
  types: string[],
  kept: FieldStatus[],
): CardFieldStatus[] {
  let byRule = new Map(kept.map((status) => [status.ruleId, status]));
  let fields: CardFieldStatus[] = [];
  for (let rule of rules) {
    let status = byRule.get(rule.id);
    if (!status && !types.includes(rule.ownerType)) {
      continue;
    }
    fields.push({
      field: rule.field,
      ruleId: rule.id,
      lag: rule.lag.kind,
      watched: status !== undefined,
      pending: status ? status.pendingSince !== null : true,
      pendingSince: status?.pendingSince ?? null,
      lastRunAt: status?.lastRunAt ?? null,
      lastError: status?.lastError ?? null,
    });
  }
  return fields.sort((a, b) => a.field.localeCompare(b.field));
}

export function realmStatusDocument(
  realmURL: string,
  status: LatticeStatus,
  refused: RefusedRule[],
  // The card types whose definitions could not be had, so whose rules are
  // not known.
  unresolved: UnresolvedType[] = [],
  // True while a type whose rules matter is among them: the rules shown are
  // the ones known, which may not be all of them, and fields of the missing
  // type's rules are not being refreshed by a process that never knew them.
  degraded = false,
) {
  return {
    data: {
      type: 'lattice-status',
      id: realmURL,
      attributes: { ...status, degraded, refused, unresolved },
    },
  };
}

export function cardStatusDocument(url: string, fields: CardFieldStatus[]) {
  return {
    data: {
      type: 'lattice-card-status',
      id: url,
      attributes: { fields },
    },
  };
}
