// Deciding which owners a change concerns, and building the query a refresh
// runs. Everything here is pure: it reads rules and documents and touches no
// database. The tests of a filter, a key and a sort order are the kernel's
// own functions, so the server and the kernel cannot disagree about them.

import type { CodeRef } from '../code-ref.ts';
import type { Filter as SearchFilter, Query } from '../query.ts';
import type { CardResource } from '../resource-types.ts';
import {
  canon,
  compareSort,
  get,
  keysOf,
  matchesFilter,
  TODAY,
} from './kernel.ts';
import type { Doc, Filter } from './kernel.ts';
import { ruleTypeRef, type DerivedFieldRule } from './rules.ts';

// A key with several parts is its parts in order, joined by a character no
// JSON text holds unescaped.
export const KEY_SEPARATOR = '\u0001';

const THIS = '$this.';

// One change to one card, as matching sees it.
export interface ChangeFact {
  // The card's file URL, which is the URL its index row is keyed by.
  url: string;
  // The card's type and every type above it, as the index row lists them.
  types: string[];
  // `refresh` is a filled value that moved, which is a change to the owner.
  kind: 'create' | 'update' | 'delete' | 'refresh';
  // The top-level fields that changed. Not read for a create or a delete.
  changed: string[];
  // The card's search doc before and after. A create has no `old`, a delete
  // no `new`.
  old?: Doc;
  new?: Doc;
  // Set for a change that was held for its card's index pass. `old` is then
  // the card as its file held it before the write, which is not always what
  // the index held just before the pass: a later write to the same card may
  // have patched the row in between, so the row passed through a state made
  // of the old value of this write's fields and the new value of that
  // write's. A refresh may have read the card in that state, and neither
  // `old` nor `new` describes it. So such a change is matched by key alone,
  // and wakes every owner its keys reach without testing the filter or the
  // page.
  oldUnseen?: true;
  // Changed fields the card's index row does not hold yet as the write left
  // them: the row patch could not write them, and the card's index pass
  // will. A rule that reads one is not matched against this change. It is
  // matched when the pass has landed, by the change that names the fields
  // in `landed`.
  unwritten?: string[];
  // Set for a change held for its card's index pass only because of these
  // fields. Every rule that reads none of them was matched at the write.
  landed?: string[];
}

// Whether a change is this rule's to match now, as a change to a card the
// rule queries: not while a field the rule reads is still to be written by
// the card's pass, and not again for a rule that was matched at the write.
export function matchedNow(rule: DerivedFieldRule, fact: ChangeFact): boolean {
  if (!fact.unwritten && !fact.landed) {
    return true;
  }
  let reads = new Set(
    [
      ...rule.readsPaths,
      ...rule.joinKeys.map((k) => k.queriedPath),
      ...(rule.sort ? [rule.sort.by] : []),
    ].map(top),
  );
  if (fact.unwritten?.some((name) => reads.has(name))) {
    return false;
  }
  return !fact.landed || fact.landed.some((name) => reads.has(name));
}

// The same for a change to a card that owns the rule's field: not while a
// field the owner's key or transform reads is still to be written.
export function ownerReadNow(
  rule: DerivedFieldRule,
  fact: ChangeFact,
): boolean {
  if (!fact.unwritten) {
    return true;
  }
  let reads = new Set([...rule.ownerPaths, ...rule.ownerReads].map(top));
  return !fact.unwritten.some((name) => reads.has(name));
}

const top = (path: string) => path.split('.')[0];

// Every top-level search-doc field some rule reads off a queried card or
// binds from an owner. A write's old values are read back for these, so the
// card can be tested as it was.
export function fieldsRulesRead(rules: Iterable<DerivedFieldRule>): string[] {
  let names = new Set<string>();
  for (let rule of rules) {
    for (let path of [
      ...rule.readsPaths,
      ...rule.ownerPaths,
      ...rule.ownerReads,
      ...rule.joinKeys.map((k) => k.queriedPath),
      ...(rule.sort ? [rule.sort.by] : []),
    ]) {
      names.add(top(path));
    }
  }
  return [...names];
}

// An owner's key for a rule: its value for each part of the join key. Null
// for a rule with no equality on the owner, whose owners are all matched.
export function ownerKey(
  rule: DerivedFieldRule,
  doc: Doc | undefined,
): string | null {
  if (rule.joinKeys.length === 0) {
    return null;
  }
  return rule.joinKeys
    .map((k) => canon(get(doc, k.ownerPath) ?? null))
    .join(KEY_SEPARATOR);
}

// The owner keys a queried card's document reaches: for each part of the key
// one of the values the document holds there, in every combination. A list
// reaches an owner through any of its values. Empty when a part has no value.
export function reachedKeys(
  rule: DerivedFieldRule,
  doc: Doc | undefined,
): string[] {
  if (!doc || rule.joinKeys.length === 0) {
    return [];
  }
  let keys = [''];
  for (let [n, part] of rule.joinKeys.entries()) {
    let values = [...new Set(keysOf(doc, part.queriedPath))];
    keys = keys.flatMap((key) =>
      values.map((value) => (n === 0 ? value : key + KEY_SEPARATOR + value)),
    );
  }
  return keys;
}

// Every queried path a filter tests.
function filterPaths(filter: Filter | undefined): string[] {
  if (!filter) {
    return [];
  }
  if ('every' in filter) {
    return filter.every.flatMap(filterPaths);
  }
  if ('any' in filter) {
    return filter.any.flatMap(filterPaths);
  }
  if ('not' in filter) {
    return filterPaths(filter.not);
  }
  return Object.keys(
    'eq' in filter ? filter.eq : 'in' in filter ? filter.in : filter.range,
  );
}

// The owner keys whose own items of a list a change altered, for a rule keyed
// by a value inside the items of a list of compounds: a game's box score
// keyed by `lines.player`. Such a rule's transform is taken to read, of that
// list, the items that carry the owner's key and no others, so an owner
// whose items are the same before and after is not concerned by the change.
// Without this, one changed item reaches every owner the list names, because
// the list holds the same key values before and after.
//
// Undefined when that reasoning does not hold, and the caller then takes
// every key the card reaches, old or new: the card was created or deleted,
// what it held before is not known, the key runs through no list of
// compounds or through more than one part of it, a field outside the list
// that the rule reads, or keys by, changed with it, or the rule's filter or
// sort reads something else inside the list. A filter on a list holds when
// any item passes it, so another owner's item can decide it.
export function changedKeys(
  rule: DerivedFieldRule,
  fact: ChangeFact,
): string[] | undefined {
  let { old, new: now } = fact;
  if (
    (fact.kind !== 'update' && fact.kind !== 'refresh') ||
    !old ||
    !now ||
    fact.oldUnseen
  ) {
    return undefined;
  }
  let changed = new Set(fact.changed);
  // Each list is its items as objects, or undefined when it is anything else.
  let itemsOf = (doc: Doc, name: string): Doc[] | undefined => {
    let held = doc[name];
    if (held === null || held === undefined) {
      return [];
    }
    return Array.isArray(held) &&
      held.every(
        (item) =>
          item !== null && typeof item === 'object' && !Array.isArray(item),
      )
      ? held
      : undefined;
  };
  // The one part of the key that lies inside a changed list.
  let inList = rule.joinKeys.filter((part) =>
    changed.has(top(part.queriedPath)),
  );
  if (inList.length !== 1 || !inList[0].queriedPath.includes('.')) {
    return undefined;
  }
  let list = top(inList[0].queriedPath);
  let keyPath = inList[0].queriedPath.slice(list.length + 1);
  let before = itemsOf(old, list);
  let after = itemsOf(now, list);
  if (!before || !after || before.length + after.length === 0) {
    return undefined;
  }
  // Everything else the rule reads of the card is as it was, and inside
  // the list its filter tests the key alone, once, and its sort reads
  // nothing.
  if (
    rule.readsPaths.some(
      (path) => top(path) !== list && changed.has(top(path)),
    ) ||
    // The one test inside the list is the equality the key comes from.
    filterPaths(rule.filter).filter((path) => top(path) === list).length !==
      1 ||
    (rule.sort !== undefined && top(rule.sort.by) === list)
  ) {
    return undefined;
  }
  // What the rule reads of an item: all of it when it selects the list
  // whole, otherwise the values at the paths it names inside it.
  let within = [inList[0].queriedPath, ...rule.select].filter(
    (path) => top(path) === list,
  );
  let whole = within.includes(list);
  let leaves = [...new Set(within.map((path) => path.slice(list.length + 1)))]
    .filter((path) => path !== '')
    .sort();
  let byKey = (items: Doc[]): Map<string, string[]> | undefined => {
    let found = new Map<string, string[]>();
    for (let item of items) {
      let value = get(item, keyPath);
      if (value === null || value === undefined) {
        continue;
      }
      // A key that is itself a list or an object is not one item's value.
      if (typeof value === 'object') {
        return undefined;
      }
      let key = canon(value);
      let read = whole
        ? canon(item)
        : canon(leaves.map((path) => get(item, path) ?? null));
      found.set(key, [...(found.get(key) ?? []), read]);
    }
    return found;
  };
  let was = byKey(before);
  let is = byKey(after);
  if (!was || !is) {
    return undefined;
  }
  let moved = [...new Set([...was.keys(), ...is.keys()])].filter(
    (key) =>
      (was!.get(key) ?? []).join('\n') !== (is!.get(key) ?? []).join('\n'),
  );
  // The other parts of the key did not change, so either document gives them.
  let keys = [''];
  for (let [n, part] of rule.joinKeys.entries()) {
    let values =
      part === inList[0] ? moved : [...new Set(keysOf(now, part.queriedPath))];
    keys = keys.flatMap((key) =>
      values.map((value) => (n === 0 ? value : key + KEY_SEPARATOR + value)),
    );
  }
  return keys;
}

function setPath(doc: Doc, path: string, value: unknown): void {
  let parts = path.split('.');
  let at = doc;
  for (let part of parts.slice(0, -1)) {
    at[part] =
      at[part] !== null && typeof at[part] === 'object' ? at[part] : {};
    at = at[part];
  }
  at[parts[parts.length - 1]] = value;
}

// The owner fields a key stands for, as a document a filter can bind from.
export function ownerOfKey(rule: DerivedFieldRule, key: string): Doc {
  let owner: Doc = {};
  let parts = key.split(KEY_SEPARATOR);
  for (let [n, part] of rule.joinKeys.entries()) {
    setPath(owner, part.ownerPath, JSON.parse(parts[n]));
  }
  return owner;
}

// Whether the rule's filter binds an owner field that is not part of its key.
// When it does not, the key alone says what a filter test needs of the owner.
export function filterNeedsOwner(rule: DerivedFieldRule): boolean {
  let keyed = new Set(rule.joinKeys.map((k) => k.ownerPath));
  return rule.ownerPaths.some((path) => !keyed.has(path));
}

// Whether a change to these fields can alter what the rule reads of the card.
export function touches(rule: DerivedFieldRule, fact: ChangeFact): boolean {
  if (fact.kind === 'create' || fact.kind === 'delete' || !fact.old) {
    return true;
  }
  let changed = new Set(fact.changed);
  return rule.readsPaths.some((path) => changed.has(top(path)));
}

// Interest: whether the card is in the owner's scan, as it was or as it is.
// The scan is the rule's whole filter with the owner's values bound.
export function interested(
  rule: DerivedFieldRule,
  owner: Doc,
  fact: ChangeFact,
  today: number,
): boolean {
  // A filter on the date is trusted only for the day a field was computed
  // on, which this does not track, so such a rule is always woken.
  if (!rule.filter || rule.usesToday || fact.oldUnseen) {
    return true;
  }
  // An owner with an empty value where the filter binds one reads nothing.
  // It is woken as before, so it settles on its empty value.
  if (rule.ownerPaths.some((path) => get(owner, path) == null)) {
    return true;
  }
  let passes = (doc: Doc | undefined) =>
    !!doc && matchesFilter(rule.filter, doc, owner, today);
  return passes(fact.old) || passes(fact.new);
}

// Threshold: for a sorted, limited rule whose page is full and current,
// whether the card's sort value, old or new, is at or better than the last
// row the page kept. A tie reaches it.
export function reachesPage(
  rule: DerivedFieldRule,
  watch: {
    pending: boolean;
    threshold: { score: unknown; members: number } | null;
  },
  fact: ChangeFact,
): boolean {
  if (
    rule.limit === undefined ||
    !rule.sort ||
    !watch.threshold ||
    fact.oldUnseen
  ) {
    return true;
  }
  // While a change is pending the page may have moved past the mark.
  if (watch.pending || watch.threshold.members < rule.limit) {
    return true;
  }
  let { by, direction } = rule.sort;
  let score = watch.threshold.score;
  let reaches = (doc: Doc | undefined) =>
    !!doc && compareSort(get(doc, by), score, direction) <= 0;
  return reaches(fact.old) || reaches(fact.new);
}

function bind(value: unknown, owner: Doc, today: number): unknown {
  if (value === TODAY) {
    return today;
  }
  if (typeof value === 'string' && value.startsWith(THIS)) {
    return get(owner, value.slice(THIS.length)) ?? null;
  }
  return value;
}

// A rule's filter as the realm's search takes it, with the owner's values and
// today's day number in place of `$this` and `$today`.
function boundFilter(filter: Filter, owner: Doc, today: number): SearchFilter {
  if ('every' in filter) {
    return { every: filter.every.map((f) => boundFilter(f, owner, today)) };
  }
  if ('any' in filter) {
    return { any: filter.any.map((f) => boundFilter(f, owner, today)) };
  }
  if ('not' in filter) {
    return { not: boundFilter(filter.not, owner, today) };
  }
  if ('eq' in filter) {
    return {
      eq: Object.fromEntries(
        Object.entries(filter.eq).map(([path, v]) => [
          path,
          bind(v, owner, today),
        ]),
      ),
    } as SearchFilter;
  }
  if ('in' in filter) {
    return {
      in: Object.fromEntries(
        Object.entries(filter.in).map(([path, vs]) => [
          path,
          vs.map((v) => bind(v, owner, today)),
        ]),
      ),
    } as SearchFilter;
  }
  return {
    range: Object.fromEntries(
      Object.entries(filter.range).map(([path, bounds]) => [
        path,
        Object.fromEntries(
          Object.entries(bounds).map(([op, v]) => [op, bind(v, owner, today)]),
        ),
      ]),
    ),
  } as SearchFilter;
}

// The search one owner's refresh runs. A rule with no transform and no limit
// needs only how many rows match, so it asks for none of them, unless it is
// a live query, whose value is the rows' ids.
export function refreshQuery(
  rule: DerivedFieldRule,
  owner: Doc,
  today: number,
): Query {
  let on = ruleTypeRef(rule.queriedType!) as CodeRef;
  let filter: SearchFilter = rule.filter
    ? ({ on, ...boundFilter(rule.filter, owner, today) } as SearchFilter)
    : { type: on };
  let countOnly =
    rule.transform === undefined && rule.limit === undefined && !rule.standIn;
  return {
    filter,
    ...(rule.sort && !countOnly
      ? { sort: [{ by: rule.sort.by, on, direction: rule.sort.direction }] }
      : {}),
    ...(countOnly
      ? { page: { size: 0 } }
      : rule.limit !== undefined
        ? { page: { size: rule.limit } }
        : {}),
  };
}

// A found card as a rule reads it: its fields by name, a link as the linked
// card's id, and its file URL.
export function docOfCard(card: CardResource): Doc {
  let id = String(card.id ?? '');
  let doc: Doc = { ...(card.attributes ?? {}) };
  for (let [key, value] of Object.entries(card.relationships ?? {})) {
    let self = (value as { links?: { self?: unknown } } | null)?.links?.self;
    let link: Doc | null = null;
    if (typeof self === 'string') {
      try {
        link = { id: new URL(self, id).href };
      } catch {
        link = { id: self };
      }
    }
    let dot = key.indexOf('.');
    if (dot < 0) {
      doc[key] = link;
    } else {
      // A link to many cards is stored one key a card: `friends.0`.
      let name = key.slice(0, dot);
      let list = Array.isArray(doc[name]) ? doc[name] : (doc[name] = []);
      list[Number(key.slice(dot + 1))] = link;
    }
  }
  doc.id = id;
  doc.url = `${id}.json`;
  return doc;
}

// The rows a transform is handed: each row's URL and the selected fields.
// The URL is the card's own, as a link to it or a read of it spells it, not
// the `.json` file the index keys its row by.
export function selected(rule: DerivedFieldRule, docs: Doc[]): Doc[] {
  return docs.map((doc) =>
    Object.fromEntries([
      [
        'url',
        typeof doc.url === 'string' ? doc.url.replace(/\.json$/, '') : doc.url,
      ],
      ...rule.select.map((path) => [path, get(doc, path) ?? null]),
    ]),
  );
}
