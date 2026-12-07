import type { LooseCardResource, Relationship } from './index.ts';
import { relationshipEntries } from './relationship-utils.ts';

// Each relationship the patch names replaces the stored one whole, so a link
// can be cleared, a list can shrink or empty, and a field that changed between
// linksTo and linksToMany takes its new shape. Relationships the patch leaves
// out are kept, and so is a stored linksTo the patch names only by a local id.
//
// The links of a containsMany's items are the exception to "left out is kept".
// They are keyed by the item's position (`<field>.<n>.<link>`), and a patch
// replaces an array attribute whole, so position `n` of the patch's array is
// not known to be the item the stored link at `n` belonged to: an item may
// have moved there, or the array may no longer reach that far. So when
// `patchedAttributes` replaces an array, the patch speaks for its items'
// links as well, the way it does for their attributes and their
// `meta.fields` (see `clearReplacedArrayFieldMeta`): a stored link under one
// of that array's items stays only if the patch names it.
export function mergeRelationships(
  relData: LooseCardResource['relationships'],
  otherRelData: LooseCardResource['relationships'],
  patchedAttributes?: Record<string, unknown>,
): LooseCardResource['relationships'] {
  let stored = _formatForMerge(relData);
  let patchedRelationships = _formatForMerge(normalizeEmptyLists(otherRelData));
  let patched = Object.entries(patchedRelationships).filter(
    ([fieldName, value]) =>
      !(
        Object.prototype.hasOwnProperty.call(stored, fieldName) &&
        namesOnlyLocalId(value)
      ),
  );
  let replacedArrays = replacedArrayPaths(patchedAttributes);
  let kept =
    replacedArrays.length === 0
      ? stored
      : Object.fromEntries(
          Object.entries(stored).filter(
            ([fieldName]) =>
              Object.prototype.hasOwnProperty.call(
                patchedRelationships,
                fieldName,
              ) ||
              !replacedArrays.some((path) => isItemLinkOf(fieldName, path)),
          ),
        );
  return _revertMergeFormat({ ...kept, ...Object.fromEntries(patched) });
}

// Sets a resource's relationships to what a patch leaves: the stored ones
// merged with the patch's, with the patch's attributes settling the links of
// the arrays they replace (see `mergeRelationships`). When none are left, the
// resource has no `relationships`, never an empty one.
export function applyPatchedRelationships(
  resource: { relationships?: LooseCardResource['relationships'] },
  patch: {
    attributes?: Record<string, unknown>;
    relationships?: LooseCardResource['relationships'];
  },
): void {
  if (!resource.relationships && !patch.relationships) {
    return;
  }
  let merged = mergeRelationships(
    resource.relationships,
    patch.relationships,
    patch.attributes,
  );
  if (merged && Object.keys(merged).length !== 0) {
    resource.relationships = merged;
  } else {
    delete resource.relationships;
  }
}

// The dotted paths of the attributes a patch replaces whole: every array, and
// every null. The links of the items of such a path go (see `isItemLinkOf`):
// a replaced array's items are new, and a nulled containsMany has none. A
// link of a nulled compound field itself, such as `address.country`, has no
// item index, so it stays. An object is
// merged rather than replaced, so its members are walked, which is how the
// containsMany of a contained field (`address.phones`) is found. Nothing under
// an array is walked, since the array's own path already covers its items.
function replacedArrayPaths(
  attributes: Record<string, unknown> | undefined,
  prefix = '',
): string[] {
  let paths: string[] = [];
  for (let [name, value] of Object.entries(attributes ?? {})) {
    let path = `${prefix}${name}`;
    if (value === null || Array.isArray(value)) {
      paths.push(path);
    } else if (typeof value === 'object') {
      paths.push(
        ...replacedArrayPaths(value as Record<string, unknown>, `${path}.`),
      );
    }
  }
  return paths;
}

// True for a link held by an item of the array at `arrayPath`, at any depth:
// `<arrayPath>.<n>.<more>`. A linksToMany's own members are `<field>.<n>` with
// nothing after the index, and merge under `<field>`, so they never match.
function isItemLinkOf(fieldName: string, arrayPath: string): boolean {
  return (
    fieldName.startsWith(`${arrayPath}.`) &&
    /^\d+\./.test(fieldName.slice(arrayPath.length + 1))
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
