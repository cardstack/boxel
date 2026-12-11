// The rows a transform keyed inside a list is handed, with the list cut to the
// owner's own items. A field whose filter ties the owner to a value inside the
// items of a list must read, of that list, only the items that carry the
// owner's value (the ADR that declares a derived field, §1.1), and a write
// that changes only other items of the list does not refresh it. So the
// other items are of no use to the transform, and handing them over is most
// of its cost: a player's games carry every player's line.

import type { Doc, Json } from './kernel.ts';
import { get, same } from './kernel.ts';
import type { DerivedFieldRule } from './rules.ts';

const top = (path: string) => path.split('.')[0];

// The list a rule's key lies inside, the path of the key within an item, and
// the owner's path the key is bound to. Undefined when the rule has no such
// key, or selects the list other than whole.
function keyedList(
  rule: DerivedFieldRule,
): { list: string; keyPath: string; ownerPath: string } | undefined {
  // A join key is a conjunct of the filter, so every row the search finds
  // has at least one item that carries the owner's value.
  let inList = rule.joinKeys.filter((key) => key.queriedPath.includes('.'));
  if (inList.length !== 1) {
    return undefined;
  }
  let [{ queriedPath, ownerPath }] = inList;
  let list = top(queriedPath);
  // Only a list selected whole is cut: a path inside it would be read
  // without the key to cut it by.
  if (
    !rule.select.includes(list) ||
    rule.select.some((path) => path !== list && top(path) === list)
  ) {
    return undefined;
  }
  return { list, keyPath: queriedPath.slice(list.length + 1), ownerPath };
}

export function ownItemsOnly(
  rule: DerivedFieldRule,
  rows: Doc[],
  owner: Doc,
): Doc[] {
  let keyed = keyedList(rule);
  if (!keyed) {
    return rows;
  }
  let { list, keyPath, ownerPath } = keyed;
  let want = get(owner, ownerPath);
  return rows.map((row) => {
    let items = row[list];
    if (!Array.isArray(items)) {
      return row;
    }
    return {
      ...row,
      [list]: items.filter((item: Json) => {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) {
          return false;
        }
        // As the kernel's filter test reads a key: a list holds it when any
        // of its values is it.
        let have = get(item as Doc, keyPath);
        return Array.isArray(have)
          ? have.some((value) => same(value, want))
          : same(have ?? null, want ?? null);
      }),
    };
  });
}
