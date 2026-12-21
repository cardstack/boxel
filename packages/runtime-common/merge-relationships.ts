import type { LooseCardResource, Relationship } from './index.ts';
import { relationshipEntries } from './relationship-utils.ts';

// Each relationship the patch names replaces the stored one whole, so a link
// can be cleared, a list can shrink or empty, and a field that changed between
// linksTo and linksToMany takes its new shape. Relationships the patch leaves
// out are kept, and so is a stored linksTo the patch names only by a local id.
//
// One exception: a link of a containsMany item the array no longer has. Such
// links are keyed by the item's position (`<field>.<n>.<link>`), and when
// `patchedAttributes` replaces the array with a shorter one, no item is left at
// position `n` to hold the link, so it goes unless the patch names it. The
// links of the items the array still has are kept, as for any relationship.
export function mergeRelationships(
  relData: LooseCardResource['relationships'],
  otherRelData: LooseCardResource['relationships'],
  patchedAttributes?: Record<string, unknown>,
): LooseCardResource['relationships'] {
  let stored = withoutLinksPastArrayEnds(
    _formatForMerge(relData),
    arrayLengths(patchedAttributes),
  );
  let patched = Object.entries(
    _formatForMerge(normalizeEmptyLists(otherRelData)),
  ).filter(
    ([fieldName, value]) =>
      !(
        Object.prototype.hasOwnProperty.call(stored, fieldName) &&
        namesOnlyLocalId(value)
      ),
  );
  return _revertMergeFormat({ ...stored, ...Object.fromEntries(patched) });
}

// The length of every array a patch's attributes hold, by dotted path, the
// arrays inside its items included (`rules.0.routes`). `null` replaces a
// containsMany with no items. Objects are merged rather than replaced, so
// their members are walked too.
function arrayLengths(
  attributes: unknown,
  prefix = '',
  lengths = new Map<string, number>(),
): Map<string, number> {
  if (!attributes || typeof attributes !== 'object') {
    return lengths;
  }
  for (let [name, value] of Object.entries(attributes)) {
    let path = `${prefix}${name}`;
    if (value === null) {
      lengths.set(path, 0);
    } else if (Array.isArray(value)) {
      lengths.set(path, value.length);
      value.forEach((item, index) =>
        arrayLengths(item, `${path}.${index}.`, lengths),
      );
    } else if (typeof value === 'object') {
      arrayLengths(value, `${path}.`, lengths);
    }
  }
  return lengths;
}

// `stored` without the links held by an item past the end of an array in
// `lengths`: `<array>.<n>.<link>` with `n` at or after the array's length.
// A linksToMany's own members, `<field>.<n>`, have nothing after the index,
// so they are never taken for an item's link.
function withoutLinksPastArrayEnds(
  stored: Record<string, Relationship | Relationship[]>,
  lengths: Map<string, number>,
): Record<string, Relationship | Relationship[]> {
  if (lengths.size === 0) {
    return stored;
  }
  return Object.fromEntries(
    Object.entries(stored).filter(([fieldName]) => {
      for (let [path, length] of lengths) {
        if (!fieldName.startsWith(`${path}.`)) {
          continue;
        }
        let index = /^(\d+)\./.exec(fieldName.slice(path.length + 1));
        if (index && Number(index[1]) >= length) {
          return false;
        }
      }
      return true;
    }),
  );
}

// A linksTo whose card has only a local id, such as one another realm is
// still creating, doesn't say which stored card it points at yet. A list is
// replaced whole, like any other.
function namesOnlyLocalId(value: Relationship | Relationship[]): boolean {
  if (Array.isArray(value)) {
    return false;
  }
  let { data, links } = value ?? {};
  return (
    links === undefined &&
    data != null &&
    !Array.isArray(data) &&
    'lid' in data &&
    !('id' in data)
  );
}

// A patch can empty a linksToMany with `[]` or `{ data: [] }` as well as with
// `{ links: { self: null } }`, the form serialization writes, so the first two
// are rewritten to it. A `<field>.<n>` member and a query-backed relationship,
// which carries `links.search` or `meta` too, are left as they are.
function normalizeEmptyLists(
  relationships: LooseCardResource['relationships'],
): LooseCardResource['relationships'] {
  if (!relationships) {
    return relationships;
  }
  return Object.fromEntries(
    Object.entries(relationships).map(([key, value]) => [
      key,
      !INDEXED_KEY.test(key) && isEmptyList(value)
        ? { links: { self: null } }
        : value,
    ]),
  );
}

const INDEXED_KEY = /\.\d+$/;

function isEmptyList(value: Relationship | Relationship[]): boolean {
  if (Array.isArray(value)) {
    return value.length === 0;
  }
  let { data, links, meta } = value ?? {};
  return (
    Array.isArray(data) &&
    data.length === 0 &&
    meta === undefined &&
    (links === undefined ||
      (links.self == null && links.search == null && links.related == null))
  );
}

function _formatForMerge(
  resource: LooseCardResource['relationships'],
): Record<string, Relationship | Relationship[]> {
  let data: Record<string, Relationship | Relationship[]> = {};

  for (let entry of relationshipEntries(resource)) {
    if (entry.isPlural) {
      data[entry.fieldName] = Array.isArray(data[entry.fieldName])
        ? data[entry.fieldName]
        : [];
      (data[entry.fieldName] as Relationship[]).push(entry.relationship);
    } else {
      data[entry.fieldName] = entry.relationship;
    }
  }
  return data;
}

function _revertMergeFormat(
  data: Record<string, Relationship | Relationship[]>,
): LooseCardResource['relationships'] {
  let relationships: LooseCardResource['relationships'] = {};

  for (let [key, value] of Object.entries(data ?? {})) {
    if (Array.isArray(value)) {
      value.map((val, i) => {
        relationships![`${key}.${i}`] = val;
      });
    } else {
      relationships[key] = value;
    }
  }
  return relationships;
}
