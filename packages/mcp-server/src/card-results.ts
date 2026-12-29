// How the tools answer with a card or a search result, from the JSON:API
// resources `RealmAccess` carries. `boxel_search_cards` answers each card as
// `cardOf` shapes it, and `search` names each result as `entryOf` does, as
// ChatGPT's `search`/`fetch` convention names an item. They read the
// resource's JSON alone and import nothing from the realm's code
// (ADR 057 §1.1).

import type { JsonApiDocument, JsonApiResource } from './realm-access.ts';

// A card as the tools answer it: its URL (`id`), its path in its realm, the
// definition it adopts from, and its fields as the realm serializes them.
export interface ToolCard {
  id: string;
  // The card's URL with its realm's URL taken off the front. Left out when
  // the resource doesn't say its realm.
  path?: string;
  type?: { module: string; name: string };
  attributes: Record<string, unknown>;
  relationships: Record<string, unknown>;
}

// An item to open, as ChatGPT's `search`/`fetch` convention names it: its
// URL, its title, and the link that opens it in the Boxel app. A card's or
// file's own URL opens it in the app, so the two are one URL. `kind` says
// whether it is a card or a file, as the AI assistant's entry search says it.
export interface ToolEntry {
  id: string;
  title: string;
  url: string;
  kind?: EntryKind;
}

export type EntryKind = 'card' | 'file';

export function cardOf(resource: JsonApiResource): ToolCard | undefined {
  let { id } = resource;
  if (typeof id !== 'string') {
    return undefined;
  }
  let path = pathIn(id, resource.meta);
  let type = typeOf(id, resource.meta);
  return {
    id,
    ...(path !== undefined ? { path } : {}),
    ...(type ? { type } : {}),
    attributes: resource.attributes ?? {},
    relationships: resource.relationships ?? {},
  };
}

export function entryOf(
  id: string,
  title: string,
  kind?: EntryKind,
): ToolEntry {
  return { id, title, url: id, ...(kind ? { kind } : {}) };
}

// A card's or a file's title: the card's own (`cardTitle`), a file's name,
// or else the last segment of its URL.
export function titleOf(resource: JsonApiResource | undefined, id: string) {
  let attributes = resource?.attributes ?? {};
  for (let key of ['cardTitle', 'name']) {
    let value = attributes[key];
    if (typeof value === 'string' && value.trim() !== '') {
      return value;
    }
  }
  return lastSegment(id);
}

// The item each entry of an entry search names, in the order of the entries,
// with the entry's id where the item isn't included: an entry search answers
// each result as an `entry` whose `item` relationship names the card or file
// it found, carried in `included`: a card (`card`) or a file (`file-meta`),
// carried as `kind`. A relevance-sorted search gives each entry its score
// (`meta._matchRelevance`), carried as `relevance`.
export function itemsOf(document: JsonApiDocument): {
  id: string;
  item?: JsonApiResource;
  kind?: EntryKind;
  relevance?: number;
}[] {
  let entries = Array.isArray(document.data) ? document.data : [];
  let included = new Map<string, JsonApiResource>();
  for (let resource of document.included ?? []) {
    if (typeof resource.id === 'string') {
      included.set(`${resource.type} ${resource.id}`, resource);
    }
  }
  return entries.flatMap((entry) => {
    let linkage = (entry.relationships?.item as { data?: unknown } | undefined)
      ?.data as { type?: unknown; id?: unknown } | undefined;
    let id =
      typeof linkage?.id === 'string'
        ? linkage.id
        : typeof entry.id === 'string'
          ? entry.id
          : undefined;
    if (id === undefined) {
      return [];
    }
    let item =
      typeof linkage?.type === 'string'
        ? included.get(`${linkage.type} ${id}`)
        : undefined;
    let relevance = entry.meta?._matchRelevance;
    let kind: EntryKind | undefined =
      linkage?.type === 'file-meta'
        ? 'file'
        : linkage?.type === 'card'
          ? 'card'
          : undefined;
    return [
      {
        id,
        ...(item ? { item } : {}),
        ...(kind ? { kind } : {}),
        ...(typeof relevance === 'number' ? { relevance } : {}),
      },
    ];
  });
}

function pathIn(
  id: string,
  meta: Record<string, unknown> | undefined,
): string | undefined {
  let realmURL = meta?.realmURL;
  if (typeof realmURL !== 'string' || !id.startsWith(realmURL)) {
    return undefined;
  }
  return id.slice(realmURL.length);
}

// The definition the card adopts from. A module the realm wrote relative to
// the card is resolved against the card's URL; any other (a URL, or a
// well-known realm's prefix form such as `@cardstack/base/`) is kept as
// the realm wrote it, since that is its canonical form (ADR 002 §1.3).
function typeOf(
  id: string,
  meta: Record<string, unknown> | undefined,
): { module: string; name: string } | undefined {
  let adoptsFrom = meta?.adoptsFrom as
    | { module?: unknown; name?: unknown }
    | undefined;
  if (
    typeof adoptsFrom?.module !== 'string' ||
    typeof adoptsFrom.name !== 'string'
  ) {
    return undefined;
  }
  let module = adoptsFrom.module;
  if (module.startsWith('./') || module.startsWith('../')) {
    try {
      module = new URL(module, id).href;
    } catch {
      // Kept as the realm wrote it.
    }
  }
  return { module, name: adoptsFrom.name };
}

function lastSegment(id: string): string {
  let segments = id.split('/').filter(Boolean);
  return decodeURIComponentSafe(segments[segments.length - 1] ?? id);
}

function decodeURIComponentSafe(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}
