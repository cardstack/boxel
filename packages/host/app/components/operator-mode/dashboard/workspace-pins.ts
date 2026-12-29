import {
  baseRRI,
  RealmPaths,
  relationshipEntries,
  resolveRRIReference,
  rri,
  trimJsonExtension,
  type CardResource,
  type FileMetaResource,
  type RealmResourceIdentifier,
  type Relationship,
  type SearchEntryWireQuery,
} from '@cardstack/runtime-common';

import { getSearchEntriesResource } from '@cardstack/host/resources/search-entries';

import type { RealmEventContent } from '@cardstack/base/matrix-event';

const PIN_FIELD = 'entryPoints';
const WORKSPACE_TYPE = { module: baseRRI('workspace'), name: 'Workspace' };

// A workspace's pins are the `entryPoints` links of its Workspace card, the
// realm's index card, which its Home shows and lets editors change. They're
// read from the search index rather than the card, so no card code loads,
// and the search's realm subscriptions keep them current as they're edited.
// One search reads the index cards of every workspace asked for.
export class WorkspacePins {
  #resource: ReturnType<typeof getSearchEntriesResource>;
  #cardIdsByItem = new WeakMap<object, RealmResourceIdentifier[]>();

  // `getRealmURLs` names the workspaces to read, by realm URL. While it
  // names none, nothing is fetched.
  constructor(parent: object, getRealmURLs: () => string[]) {
    this.#resource = getSearchEntriesResource(
      parent,
      () => {
        let realmURLs = getRealmURLs();
        return realmURLs.length > 0 ? indexCardsQuery(realmURLs) : undefined;
      },
      {
        refreshOn: (event) =>
          getRealmURLs().some((realmURL) =>
            indexCardReindexed(event, realmURL),
          ),
        refreshPromptly: true,
      },
    );
  }

  // The workspace's pinned cards' ids, in the order it lists them, each once.
  // A realm whose index card isn't a Workspace has none. A pin naming the
  // Workspace card itself, which only a file edit or the AI can create, is
  // left out.
  cardIdsOf(realmURL: string): RealmResourceIdentifier[] {
    let item = this.#indexCardOf(realmURL)?.item;
    if (!item) {
      return [];
    }
    // The same row keeps the same ids array, so a desk isn't handed a new
    // one when another workspace's pins are read.
    let cardIds = this.#cardIdsByItem.get(item);
    if (!cardIds) {
      cardIds = pinnedCardIds(item);
      this.#cardIdsByItem.set(item, cardIds);
    }
    return cardIds;
  }

  // Whether the realm's index card is a Workspace, and so can hold pins:
  // undefined until a search that includes the realm answers, and while a
  // search runs, unless the answer it holds has the realm's Workspace card.
  isWorkspace(realmURL: string): boolean | undefined {
    if (this.#indexCardOf(realmURL)) {
      return true;
    }
    if (this.#resource.isLoading || this.failed) {
      return undefined;
    }
    return this.#resource.entriesQuery?.realms?.includes(realmURL) &&
      !this.#leftOut(realmURL)
      ? false
      : undefined;
  }

  // Whether the search failed for the realm: the whole search failed, or the
  // realm alone failed while the others answered.
  failedFor(realmURL: string): boolean {
    return (
      this.failed ||
      (!this.#resource.isLoading &&
        this.#resource.entriesQuery?.realms?.includes(realmURL) === true &&
        !this.#indexCardOf(realmURL) &&
        this.#leftOut(realmURL))
    );
  }

  // A realm that fails to mount or search while the others answer leaves the
  // answer marked incomplete, and leaves itself out of the per-realm totals.
  #leftOut(realmURL: string): boolean {
    let { meta } = this.#resource;
    return (
      meta.incomplete === true && meta.realmTotals?.[realmURL] === undefined
    );
  }

  // Whether the search has answered, and holds that answer: a refresh keeps
  // it while it runs, and a search that fails outright drops it.
  get answered(): boolean {
    return this.#resource.entriesQuery !== undefined;
  }

  // Whether the last search failed with no earlier answer to fall back on.
  // A refresh that fails keeps the answer it refreshed.
  get failed(): boolean {
    return (
      !this.#resource.isLoading &&
      !this.answered &&
      (this.#resource.errors?.length ?? 0) > 0
    );
  }

  #indexCardOf(realmURL: string) {
    return this.#resource.entries.find((entry) => entry.realmUrl === realmURL);
  }
}

// Each realm's index card, when it's a Workspace, with only its pins: a
// sparse item carries the links without expanding the cards they point to.
function indexCardsQuery(realmURLs: string[]): SearchEntryWireQuery {
  return {
    realms: realmURLs,
    cardUrls: realmURLs.map(indexCardURL),
    filter: { 'item.on': WORKSPACE_TYPE },
    scope: 'cards',
    fields: { entry: [`item.${PIN_FIELD}`] },
  };
}

function indexCardURL(realmURL: string): string {
  return new RealmPaths(new URL(realmURL)).fileURL('index.json').href;
}

// Pins can only move when the index card is reindexed: a write to it, which
// also covers its other fields, or a reindex of the realm that rewrites it.
// On the split index path, an edit to a pinned card re-renders the index
// card's HTML without reindexing it, so it isn't one of these. The fused path
// (SQLite) reindexes it, which only costs an extra search.
export function indexCardReindexed(
  event: RealmEventContent,
  realmURL: string,
): boolean {
  return cardsReindexed(event, [indexCardURL(realmURL)]);
}

// Whether an incremental index pass rewrote any of these cards, named by URL
// with or without `.json`.
export function cardsReindexed(
  event: RealmEventContent,
  cardURLs: string[],
): boolean {
  if (event.eventName !== 'index' || event.indexType !== 'incremental') {
    return false;
  }
  // A pass too large to list what it invalidated may have moved any card of
  // its realm.
  if ('realmWide' in event) {
    return true;
  }
  let cards = new Set(cardURLs.map(trimJsonExtension));
  return (event.invalidations ?? []).some((url) =>
    cards.has(trimJsonExtension(url)),
  );
}

function pinnedCardIds(
  item: CardResource | FileMetaResource | undefined,
): RealmResourceIdentifier[] {
  let base = item?.id ?? item?.links?.self;
  if (!base) {
    return [];
  }
  let indexCardId = rri(trimJsonExtension(base));
  // The realm's root URL also names its index card.
  let itself = [indexCardId, rri(resolveRRIReference('./', indexCardId))];
  return relationshipEntries(item?.relationships)
    .filter(
      (entry): entry is typeof entry & { index: number } =>
        entry.fieldName === PIN_FIELD && entry.index !== undefined,
    )
    .sort((a, b) => a.index - b.index)
    .flatMap(({ relationship }) => {
      let id = linkedId(relationship, rri(base));
      return id && !itself.includes(id) ? [id] : [];
    })
    .filter((id, index, ids) => ids.indexOf(id) === index);
}

// A relative link joins the index card's id; a link naming another realm,
// by URL or registered prefix, is kept in its own form.
function linkedId(
  relationship: Relationship,
  base: RealmResourceIdentifier,
): RealmResourceIdentifier | undefined {
  let data = Array.isArray(relationship.data)
    ? relationship.data[0]
    : relationship.data;
  let ref =
    (data && 'id' in data ? data.id : undefined) ?? relationship.links?.self;
  if (!ref) {
    return undefined;
  }
  try {
    return rri(trimJsonExtension(resolveRRIReference(ref, base)));
  } catch {
    return undefined;
  }
}
