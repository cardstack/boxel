// What a realm answers an operator who asks how its derived fields stand,
// for the whole realm. A card's own read says how its fields stand, in its
// document's `meta.annotations`.

import {
  refreshedByItself,
  selfRefreshing,
} from '../derived-fields/field-state.ts';
import type { DerivedFieldsStatus } from '../derived-fields/refresh.ts';
import type { RefusedRule, DerivedFieldRule, UnresolvedType } from './rules.ts';
import type { FieldStatus } from './watches.ts';

// One rule field of a card.
export interface CardFieldStatus {
  field: string;
  ruleId: string;
  lag: DerivedFieldRule['lag']['kind'];
  // False for a field nothing is kept for yet: the card has not been given
  // its watches, which happens when it is first indexed.
  watched: boolean;
  // Whether the field is due a refresh the realm will run by itself. A field
  // with nothing kept is.
  pending: boolean;
  // Whether the field is out of date until somebody reads it fresh: it is
  // due and only a fresh read refreshes it, or a field it reads, at some
  // depth, is.
  behind: boolean;
  // When the field became due, whichever of the two it is, in milliseconds
  // since the epoch, or null.
  pendingSince: number | null;
  lastRunAt: number | null;
  lastError: unknown;
}

// The rule fields of a card whose index row lists `types`, with what is kept
// for each.
export function cardFieldStatus(
  rules: Iterable<DerivedFieldRule>,
  types: string[],
  kept: FieldStatus[],
): CardFieldStatus[] {
  let byRule = new Map(kept.map((status) => [status.ruleId, status]));
  let all = [...rules];
  let refreshing = selfRefreshing(all);
  let fields: CardFieldStatus[] = [];
  for (let rule of all) {
    let status = byRule.get(rule.id);
    if (!status && !types.includes(rule.ownerType)) {
      continue;
    }
    let due = status ? status.pendingSince !== null : true;
    let owed =
      due &&
      (!status || refreshedByItself(refreshing, rule.id, status.computed));
    fields.push({
      field: rule.field,
      ruleId: rule.id,
      lag: rule.lag.kind,
      watched: status !== undefined,
      pending: owed,
      behind: (status?.behind ?? false) || (due && !owed),
      pendingSince: status?.pendingSince ?? null,
      lastRunAt: status?.lastRunAt ?? null,
      lastError: status?.lastError ?? null,
    });
  }
  return fields.sort((a, b) => a.field.localeCompare(b.field));
}

export function realmStatusDocument(
  realmURL: string,
  status: DerivedFieldsStatus,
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
      type: 'derived-field-status',
      id: realmURL,
      attributes: { ...status, degraded, refused, unresolved },
    },
  };
}
