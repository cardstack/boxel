// How many index rows each type a rule with no key queries has, and the lag
// such a rule runs at because of it.
//
// A rule with no equality on its owner has no owner to look up from a
// change: each refresh is a search of the whole queried type. While the type
// is small that search is a few milliseconds, and the rule runs at the lag
// its author wrote. Once the type has grown to `SMALL_TYPE_ROWS` rows, a rule
// written to run at once is held to at most one refresh a second instead, so
// a stream of writes is not a stream of whole-type searches.
//
// The sizes are counted from the index when the refresher reconciles, and
// kept up to date in between from the creates and deletes it is handed. A
// change can be handed twice (once at the write, again when its card's index
// pass lands), so each card's net move since the count is kept, not a running
// total: a second create of the same card adds nothing. That record is
// bounded; past `MOVES_BEFORE_RECOUNT` cards the type is counted again.

import type { Expression } from '../expression.ts';
import { param } from '../expression.ts';
import type { ChangeFact } from './match.ts';
import type { DerivedFieldRule } from './rules.ts';
import type { Run } from './watches.ts';

// Below this many rows of the queried type, a rule with no key runs at the
// lag it declares. From the in-process measurement of the refresh searches
// (`derived-fields-s0-bench-test.ts`, module "keyless"): reading every row of a
// type of 2,000 cards of about 1.5 KB takes 17 ms (p95 20 ms), a count or a
// filtered or sorted read of it 2 to 8 ms; at 5,000 the whole read is 45 ms.
export const SMALL_TYPE_ROWS = 2000;

// The lag a rule with no key is held to on a large type.
export const HELD_LAG_MS = 1000;

const MOVES_BEFORE_RECOUNT = 1000;

interface Size {
  counted: number;
  // Each card created or deleted since the count: +1 for one that is there
  // now and was not counted, -1 for one that was counted and is gone.
  moves: Map<string, 1 | -1>;
}

// Whether a rule could be held: it reads cards, has no key, and its author
// asked for it at once. A rule kept in the database from before lags were
// held by size says so with `lagHeld`.
export function holdable(rule: DerivedFieldRule): boolean {
  return rule.holdable ?? rule.lagHeld;
}

export class TypeSizes {
  // The size at or above which a rule with no key is held. Replaceable so a
  // test can cross it with a handful of cards.
  smallTypeRows = SMALL_TYPE_ROWS;
  #sizes = new Map<string, Size>();
  #stale = new Set<string>();

  // The number of index rows of the type, or undefined before it is counted.
  rowsOf(type: string): number | undefined {
    let size = this.#sizes.get(type);
    if (!size) {
      return undefined;
    }
    let rows = size.counted;
    for (let move of size.moves.values()) {
      rows += move;
    }
    return Math.max(0, rows);
  }

  // Takes the creates and deletes of changes handed to the refresher.
  note(facts: ChangeFact[]): void {
    for (let fact of facts) {
      if (fact.kind !== 'create' && fact.kind !== 'delete') {
        continue;
      }
      for (let type of fact.types) {
        let size = this.#sizes.get(type);
        if (!size) {
          continue;
        }
        let move = size.moves.get(fact.url);
        if (fact.kind === 'create') {
          if (move === -1) {
            size.moves.delete(fact.url);
          } else {
            size.moves.set(fact.url, 1);
          }
        } else if (move === 1) {
          size.moves.delete(fact.url);
        } else {
          size.moves.set(fact.url, -1);
        }
        if (size.moves.size >= MOVES_BEFORE_RECOUNT) {
          this.#stale.add(type);
        }
      }
    }
  }

  // Counts the queried types of the rules that could be held: those never
  // counted, those whose record of moves is full, and, with `again`, those
  // listed there. One statement for all of them.
  async count(
    run: Run,
    realmURL: string,
    rules: Iterable<DerivedFieldRule>,
    again: (type: string) => boolean = () => false,
  ): Promise<void> {
    let wanted = new Set<string>();
    for (let rule of rules) {
      let type = rule.queriedType;
      if (
        type !== undefined &&
        holdable(rule) &&
        (!this.#sizes.has(type) || this.#stale.has(type) || again(type))
      ) {
        wanted.add(type);
      }
    }
    if (wanted.size === 0) {
      return;
    }
    let types = [...wanted].sort();
    let rows = (await run([
      `SELECT t.type, (
          SELECT COUNT(*)::int FROM boxel_index i
           WHERE i.realm_url =`,
      param(realmURL),
      `AND i.type = 'instance' AND i.is_deleted IS NOT TRUE
             AND COALESCE(i.types, '[]'::jsonb) @> jsonb_build_array(t.type)
        ) AS rows
         FROM jsonb_array_elements_text(`,
      param(JSON.stringify(types)),
      `::jsonb) AS t(type)`,
    ] as Expression)) as { type: string; rows: number }[];
    for (let { type, rows: counted } of rows) {
      this.#sizes.set(type, { counted: Number(counted), moves: new Map() });
      this.#stale.delete(type);
    }
  }

  // The rules with each one that could be held given the lag its type's size
  // calls for. A type not counted yet is taken as large.
  apply(rules: Map<string, DerivedFieldRule>): Map<string, DerivedFieldRule> {
    let applied = new Map<string, DerivedFieldRule>();
    for (let [id, rule] of rules) {
      if (!holdable(rule)) {
        applied.set(id, rule);
        continue;
      }
      let rows = this.rowsOf(rule.queriedType!);
      let held = rows === undefined || rows >= this.smallTypeRows;
      applied.set(id, {
        ...rule,
        holdable: true,
        lag: held
          ? { kind: 'period', ms: HELD_LAG_MS }
          : { kind: 'zero', ms: 0 },
        lagHeld: held,
      });
    }
    return applied;
  }
}
