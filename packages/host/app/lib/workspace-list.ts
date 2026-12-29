import {
  ri,
  type RealmHostURL,
  type RealmIdentifier,
} from '@cardstack/runtime-common';
import { smallBackgroundURL } from '@cardstack/runtime-common/realm-display-defaults';

import config from '@cardstack/host/config/environment';
import {
  catalogRealmURL,
  leadWith,
  publishedRealmURLsFromInfo,
} from '@cardstack/host/lib/utils';

// How the dashboard lists workspaces and catalogs and navigates their tiles.

interface RealmDates {
  createdAt?: string | null;
  lastPublishedAt?: string | Record<string, string> | null;
}

interface RealmSites {
  hostURLs?: RealmHostURL[];
  lastPublishedAt?: string | Record<string, string> | null;
}

// Where a workspace is on the web (ADR 033 §1.9): its host URLs, the
// canonical one first, then its published copies, most recently published
// first. A copy at the same address as a host URL is listed once.
export function siteURLs(info: RealmSites): string[] {
  let hostURLs = [...(info.hostURLs ?? [])]
    .sort((a, b) => Number(b.isCanonical) - Number(a.isCanonical))
    .map(({ url }) => url);
  return [...new Set([...hostURLs, ...publishedRealmURLsFromInfo(info)])];
}

// Hosted: mounted at a host URL, or published.
export function isHostedRealm(info: RealmSites): boolean {
  return siteURLs(info).length > 0;
}

// A workspace's wallpaper as a CSS background image, for the dashboard's tiles
// and the rail's favorites alike. These draw it far smaller than 4K, so a
// default wallpaper comes from its 1280px copy, not the original.
export function wallpaperImage(
  backgroundURL: string | null | undefined,
): string | undefined {
  return backgroundURL
    ? `url("${smallBackgroundURL(backgroundURL)}")`
    : undefined;
}

// Newest first. Realms without a valid createdAt (e.g. a broken/orphaned realm
// reference) sort to the end rather than clumping at the front.
export function sortByCreatedAtDesc<T extends string>(
  urls: T[],
  infoFor: (url: T) => RealmDates,
): T[] {
  let times = new Map(
    urls.map((url) => {
      let createdAt = infoFor(url).createdAt;
      let time = createdAt ? new Date(createdAt).getTime() : NaN;
      return [url, Number.isNaN(time) ? null : time];
    }),
  );
  return [...urls].sort((a, b) => {
    let aTime = times.get(a) ?? null;
    let bTime = times.get(b) ?? null;
    if (aTime === null && bTime === null) {
      return 0;
    }
    if (aTime === null) {
      return 1;
    }
    if (bTime === null) {
      return -1;
    }
    return bTime - aTime;
  });
}

// The boxel-homepage realm is a catalog in production, but not one to list.
export function listedCatalogRealmURLs<T extends string>(urls: T[]): T[] {
  if (config.environment !== 'production') {
    return urls;
  }
  return urls.filter((url) => !url.includes('/boxel-homepage/'));
}

// The listed catalogs as the dashboard orders them: newest first, except the
// Boxel catalog, which always leads.
export function orderedCatalogRealmURLs<T extends string>(
  urls: T[],
  infoFor: (url: T) => RealmDates,
): T[] {
  return leadWith(
    sortByCreatedAtDesc(listedCatalogRealmURLs(urls), infoFor),
    catalogRealmURL(),
  );
}

// The favorites among the listed workspaces and catalogs, so a favorite
// whose realm was archived or removed isn't shown.
export function listedFavoriteRealmIdentifiers(
  favorites: string[],
  workspaces: RealmIdentifier[],
  catalogs: RealmIdentifier[],
): RealmIdentifier[] {
  let listed = new Set<string>([
    ...workspaces,
    ...listedCatalogRealmURLs(catalogs),
  ]);
  return favorites.filter((url) => listed.has(url)).map(ri);
}

// Names every unreachable server: trusted servers are few in practice, so a
// comma-joined list stays readable.
export function unreachableRealmServersMessage(
  serverURLs: string[],
  isRetrying: boolean,
): string {
  let hosts = serverURLs.map((serverURL) => {
    try {
      return new URL(serverURL).host;
    } catch {
      return serverURL;
    }
  });
  let reason = `Couldn’t reach ${hosts.join(', ')}. Some workspaces may be missing`;
  return isRetrying
    ? `${reason} — retrying…`
    : `${reason} — reload to try again.`;
}

// Favorite tiles span the Your Workspaces row: two tiles' width for every
// three that fit per row, rounded up. Null before a tile has been measured.
export function favoritesTileWidth(
  gridWidth: number,
  tileWidth: number,
  gap: number,
): number | null {
  if (!tileWidth) {
    return null;
  }
  let perRow = Math.max(1, Math.floor((gridWidth + gap) / (tileWidth + gap)));
  let slots = Math.ceil(perRow / 2);
  let rowWidth = perRow * tileWidth + (perRow - 1) * gap;
  return (rowWidth - (slots - 1) * gap) / slots;
}

// What an item in the keyboard walk shows as: the `[data-nav-frame]` around
// its stop, as a story's card is around its headline, or else the stop itself.
// Scrolling and measuring the item go by its frame.
export function navFrame(stop: HTMLElement): HTMLElement {
  return stop.closest<HTMLElement>('[data-nav-frame]') ?? stop;
}

// Brings the whole item into view, then its stop, so the stop still shows
// when the item is taller than the view.
export function scrollNavItemIntoView(stop: HTMLElement) {
  navFrame(stop).scrollIntoView({ block: 'nearest' });
  stop.scrollIntoView({ block: 'nearest' });
}

// From the item at `currentIndex`, finds the nearest row of items in
// `direction`, each measured by its frame, and returns the index of the one
// whose horizontal center is closest. Undefined when there is no row that way.
export function nearestNavIndexInRow(
  container: HTMLElement,
  currentIndex: number,
  direction: 1 | -1,
): number | undefined {
  let tiles = [
    ...container.querySelectorAll<HTMLElement>('[data-nav-index]'),
  ].map((element) => ({
    index: Number(element.dataset.navIndex),
    rect: navFrame(element).getBoundingClientRect(),
  }));
  let current = tiles.find((tile) => tile.index === currentIndex);
  if (!current) {
    return undefined;
  }
  let currentCenterX = current.rect.left + current.rect.width / 2;
  let candidates = tiles.filter((tile) =>
    direction === 1
      ? tile.rect.top > current.rect.top + 1
      : tile.rect.top < current.rect.top - 1,
  );
  if (candidates.length === 0) {
    return undefined;
  }
  // Tiles in the nearest row share (near-)identical tops.
  let targetRowTop =
    direction === 1
      ? Math.min(...candidates.map((tile) => tile.rect.top))
      : Math.max(...candidates.map((tile) => tile.rect.top));
  let rowTiles = candidates.filter(
    (tile) => Math.abs(tile.rect.top - targetRowTop) <= 1,
  );
  let distance = (tile: (typeof tiles)[number]) =>
    Math.abs(tile.rect.left + tile.rect.width / 2 - currentCenterX);
  return rowTiles.reduce((closest, tile) =>
    distance(tile) < distance(closest) ? tile : closest,
  ).index;
}

// Less than half of it shows within the window and every scroller around it,
// so a sliver at an edge still counts as off screen.
export function isOffScreen(element: HTMLElement): boolean {
  let { top, bottom, height } = element.getBoundingClientRect();
  let shownTop = Math.max(top, 0);
  let shownBottom = Math.min(bottom, window.innerHeight);
  for (let el = element.parentElement; el; el = el.parentElement) {
    if (getComputedStyle(el).overflowY !== 'visible') {
      let clip = el.getBoundingClientRect();
      shownTop = Math.max(shownTop, clip.top);
      shownBottom = Math.min(shownBottom, clip.bottom);
    }
  }
  return shownBottom - shownTop < height / 2;
}
