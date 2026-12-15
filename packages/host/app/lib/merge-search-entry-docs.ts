import {
  combineSearchEntryResults,
  makeSortComparator,
  type EntryCollectionDocument,
  type SearchEntryWireQuery,
} from '@cardstack/runtime-common';

type Sort = NonNullable<Parameters<typeof makeSortComparator>[0]>;

const ITEM_PREFIX = 'item.';

function stripItemPrefix(path: string): string {
  return path.startsWith(ITEM_PREFIX) ? path.slice(ITEM_PREFIX.length) : path;
}

// Merges the documents several realms answered for one query into the one a
// single realm would have: data in the query's sort order, totals summed.
// Each entry is ordered by the values of its `item` resource, the way the
// realm's own ORDER BY orders its rows. An entry whose item the documents
// don't carry has no value to sort on and falls to URL order.
export function mergeSearchEntryDocs(
  docs: EntryCollectionDocument[],
  sort: SearchEntryWireQuery['sort'],
  attemptedRealmCount: number,
): EntryCollectionDocument {
  let combined = combineSearchEntryResults(docs, attemptedRealmCount);
  if (!sort?.length) {
    return combined;
  }
  let items = new Map<string, any>();
  for (let resource of combined.included ?? []) {
    items.set(`${resource.type}:${resource.id}`, resource);
  }
  let itemOf = (entry: EntryCollectionDocument['data'][number]) => {
    let ref = entry.relationships?.item?.data;
    return ref ? items.get(`${ref.type}:${ref.id}`) : undefined;
  };
  let expressions = sort.map((expression) => ({
    by: stripItemPrefix(expression.by),
    ...(expression['item.on'] ? { on: expression['item.on'] } : {}),
    ...(expression.direction ? { direction: expression.direction } : {}),
  })) as Sort;
  let compare = makeSortComparator<EntryCollectionDocument['data'][number]>(
    expressions,
    (entry, expression) => {
      let item = itemOf(entry);
      if (!item) {
        return null;
      }
      if ('on' in expression && expression.on) {
        let value: any = item.attributes;
        for (let segment of expression.by.split('.')) {
          value = value?.[segment];
        }
        return value ?? null;
      }
      switch (expression.by) {
        case 'lastModified':
          return item.meta?.lastModified ?? null;
        case 'createdAt':
          return item.meta?.resourceCreatedAt ?? null;
        case 'cardURL':
          return entry.id;
        default:
          return null;
      }
    },
    (entry) => entry.id,
  );
  combined.data = [...combined.data].sort(compare);
  return combined;
}
