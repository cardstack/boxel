// The addresses a realm's sitemap lists: each card the realm's host routes
// serve that the visitor can read, once, at its canonical address.
//
// The server never holds a loaded card (ADR 015 §1.1), so the cards come
// from the index, as the visitor, and each card's address comes from
// `hostRouteCanonicalAddress`, the one reverse lookup from the index:
//
// - a fixed card route names its card, which is listed when the visitor can
//   load it;
// - a card id template serves every card whose id fits its pattern, found
//   among every card the visitor can read;
// - a field match serves the cards of its type that pass its `where`, found
//   with one search for them.
//
// Each route's cards are listed once, before any address is worked out, and
// `hostRouteCanonicalAddress` reads a field match's cards from those lists
// instead of searching for each card again. So the cost is a few searches
// for each dynamic route, plus a load for each fixed route and for each
// parent link a nested card id template reads.
//
// A card that fits no route that may be canonical gets no address and isn't
// listed: a card served only by an alias (`"statusCode": 301`), and a card
// of a nested route whose link to its parent only the parent holds. Two
// cards with the same value share an address, which is listed once.

import {
  hostRouteCanonicalAddress,
  hostRouteChildLinkField,
  type HostRouteFindCard,
  type HostRouteFindCardRequest,
  type HostRouteIndexedCard,
} from './host-route-canonical-address.ts';
import { canonicalCandidateChains } from './host-route-address.ts';
import type { HostRouteLoad } from './host-route-resolver.ts';
import type { HostRoute } from './host-routes.ts';
import type { Filter } from './query.ts';
import { matchCardIdPattern } from './route-pattern.ts';

// The most URLs one sitemap lists. The sitemap protocol allows 50,000 URLs
// and 50 MB in one file. This is well under both, so that working out the
// sitemap stays a bounded amount of work for one request: every card is
// read from the index, and its address worked out, each time the sitemap is
// asked for. A realm that serves more cards gets the first ones in route
// order, and the rest are left out.
export const HOST_ROUTE_SITEMAP_MAX_URLS = 5_000;

// One card as `listCards` lists it.
export interface HostRouteListedCard extends HostRouteIndexedCard {
  // When the card last changed, in seconds since the epoch, when the index
  // says.
  lastModified?: number;
}

export interface HostRouteListCardsRequest {
  // The cards to list. `undefined` lists every card in the routing realm.
  filter: Filter | undefined;
  valueFields: readonly string[];
  linkFields: readonly string[];
  // The most cards to list.
  limit: number;
}

export interface HostRouteListedCards {
  // The cards the visitor can read that match the filter, in the order the
  // index sorts a search with no sort of its own.
  cards: readonly HostRouteListedCard[];
  // `false` when `limit` left cards out.
  complete: boolean;
}

// Lists cards in the routing realm, as the visitor. Rejects when a search
// fails or is refused, as `HostRouteLoad` does.
export type HostRouteListCards = (
  request: HostRouteListCardsRequest,
) => Promise<HostRouteListedCards>;

export interface HostRouteSitemapOptions {
  // The validated routes (`Realm.getHostRoutes()`).
  routes: readonly HostRoute[];
  // The URL the realm is served at, ending with `/`.
  realmURL: URL;
  load: HostRouteLoad;
  findCard: HostRouteFindCard;
  listCards: HostRouteListCards;
  // Defaults to `HOST_ROUTE_SITEMAP_MAX_URLS`.
  maxURLs?: number;
}

export interface HostRouteSitemapEntry {
  // The canonical address, as `hostRouteCanonicalAddress` gives it: a path
  // from the realm root.
  address: string;
  // When the card last changed, in seconds since the epoch, when the index
  // says.
  lastModified?: number;
}

export interface HostRouteSitemap {
  // In route order, then in the order each route's cards are listed.
  entries: HostRouteSitemapEntry[];
  // `false` when the cap left addresses out.
  complete: boolean;
}

interface Candidate {
  // Whether the card came from a search as the visitor, so the visitor can
  // read it. A fixed route's card is loaded first to find out.
  readable: boolean;
  lastModified: number | undefined;
}

interface Listing {
  cards: Map<string, HostRouteListedCard>;
  complete: boolean;
}

/**
 * The addresses of the cards the routes serve that the visitor can read,
 * each once, at its canonical address. Rejects with what a lookup rejects
 * with.
 */
export async function hostRouteSitemap(
  options: HostRouteSitemapOptions,
): Promise<HostRouteSitemap> {
  let { routes, realmURL, load, listCards } = options;
  let maxURLs = options.maxURLs ?? HOST_ROUTE_SITEMAP_MAX_URLS;

  // The cards each field match serves, by the request the canonical
  // address makes for them (`findCardKey`).
  let listings = new Map<string, Listing>();
  let everyCard: Promise<HostRouteListedCards> | undefined;
  let candidates = new Map<string, Candidate>();
  let addCandidate = (cardHref: string, candidate: Candidate) => {
    let existing = candidates.get(cardHref);
    if (!existing) {
      candidates.set(cardHref, candidate);
    } else if (candidate.readable) {
      existing.readable = true;
      existing.lastModified ??= candidate.lastModified;
    }
  };

  for (let chain of canonicalCandidateChains(routes)) {
    let route = chain[chain.length - 1]!;
    switch (route.kind) {
      case 'fixed-card':
        addCandidate(route.cardHref, {
          readable: false,
          lastModified: undefined,
        });
        break;
      case 'card-id': {
        everyCard ??= listCards({
          filter: undefined,
          valueFields: [],
          linkFields: [],
          limit: maxURLs,
        });
        for (let card of (await everyCard).cards) {
          let url = parseURL(card.cardHref);
          if (url && matchCardIdPattern(route.card, url, realmURL)) {
            addCandidate(card.cardHref, {
              readable: true,
              lastModified: card.lastModified,
            });
          }
        }
        break;
      }
      case 'field-match': {
        let link = hostRouteChildLinkField(route);
        let request = {
          type: route.type,
          where: route.where,
          valueFields: route.match.map((m) => m.field),
          linkFields: link ? [link] : [],
        };
        let key = findCardKey(request);
        if (!listings.has(key)) {
          let listed = await listCards({
            filter: route.where
              ? { on: route.type, every: [route.where] }
              : { type: route.type },
            ...request,
            limit: maxURLs,
          });
          listings.set(key, {
            cards: new Map(listed.cards.map((card) => [card.cardHref, card])),
            complete: listed.complete,
          });
        }
        for (let card of listings.get(key)!.cards.values()) {
          addCandidate(card.cardHref, {
            readable: true,
            lastModified: card.lastModified,
          });
        }
        break;
      }
      case 'redirect':
        break;
    }
  }

  // A field match whose cards are all listed answers from its list. One
  // whose list the cap cut short searches for a card it doesn't hold.
  let findCard: HostRouteFindCard = async (request) => {
    let listing = listings.get(findCardKey(request));
    let card = listing?.cards.get(request.cardHref);
    if (card || listing?.complete) {
      return card;
    }
    return await options.findCard(request);
  };

  let entries: HostRouteSitemapEntry[] = [];
  let addresses = new Set<string>();
  for (let [cardHref, candidate] of candidates) {
    if (entries.length >= maxURLs) {
      return { entries, complete: false };
    }
    if (!candidate.readable && !(await load({ cardHref, linkFields: [] }))) {
      continue;
    }
    let canonical = await hostRouteCanonicalAddress(cardHref, {
      routes,
      realmURL,
      load,
      findCard,
    });
    if (!canonical || addresses.has(canonical.address)) {
      continue;
    }
    addresses.add(canonical.address);
    entries.push({
      address: canonical.address,
      ...(candidate.lastModified !== undefined
        ? { lastModified: candidate.lastModified }
        : {}),
    });
  }
  let listsComplete =
    (!everyCard || (await everyCard).complete) &&
    [...listings.values()].every((listing) => listing.complete);
  return { entries, complete: listsComplete };
}

// The key a field match's request for one card is listed under: everything
// in the request except the card.
function findCardKey(
  request: Omit<HostRouteFindCardRequest, 'cardHref'>,
): string {
  return JSON.stringify([
    request.type.module,
    request.type.name,
    request.where ?? null,
    request.valueFields,
    request.linkFields,
  ]);
}

function parseURL(href: string): URL | undefined {
  try {
    return new URL(href);
  } catch {
    return undefined;
  }
}
