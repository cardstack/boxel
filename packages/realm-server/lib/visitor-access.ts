import { existsSync } from 'fs';
import { join } from 'path';
import type { DBAdapter, Realm } from '@cardstack/runtime-common';
import {
  executableExtensions,
  HostRoutesReadError,
  codeRefFromInternalKey,
  fetchRealmPermissions,
  hasExecutableExtension,
  isScopedCSSRequest,
  param,
  prerenderedJoin,
  query,
  type HostRoute,
} from '@cardstack/runtime-common';
import { cardModules, homePage } from './anonymous-home-page.ts';
import { realmHoldsExtensionlessSourceModule } from './realm-routing.ts';

// What the Host URLs dialog offers to open to visitors who aren't signed in,
// and what each choice would show them.
//
// A realm served at a host URL must let those visitors read its home card and
// load that card's code (ADR 033 §1.6). Opening the whole realm does that, but
// also opens every draft and private card in it. The dialog offers two
// narrower openings, each written as rules in the realm's policy:
//
// - `linked`: the home card, the cards the realm's routes serve, and every
//   card in this realm a visitor reaches from them by following links, with
//   the files they show and the code they load.
// - `home`: the home card only, with the files it shows and the code it
//   loads.
//
// A card rule names a card type and the folders its reached cards are stored
// in, so a card of that type added to one of those folders later is opened
// too, as a new post is. A card stored at the realm's root is named by its own
// file, since naming the root would open every card of its type.
//
// This module only proposes rules, and says which cards they would open. It
// writes nothing: the dialog writes the rules through the realm, as any other
// change to the policy card is written, and the realm decides every read by
// them as it decides any other.

// The condition every grant the dialog writes carries. A grant admits a
// visitor who isn't signed in only when its condition names one.
export const ANONYMOUS_VISITOR = 'actor() == "anonymous"';

// The types the dialog's code and file rules are written on. A module's
// source is matched on `TsFileDef`, which `GtsFileDef` descends from, and
// every other file on `FileDef`.
export const TS_FILE_DEF = {
  module: '@cardstack/base/ts-file-def',
  name: 'TsFileDef',
};
export const FILE_DEF = {
  module: '@cardstack/base/file-api',
  name: 'FileDef',
};

// How many cards the walk from the home card visits at most. A realm whose
// cards link to more than this is opened as far as the walk got, and the
// report says it stopped short.
const MAX_CARDS_WALKED = 500;

// How many cards the preview names in each of its lists. The counts are
// always whole.
const MAX_CARDS_LISTED = 100;

export type VisitorAccessOption = 'linked' | 'home';

export interface VisitorAccessRule {
  targetType: { module: string; name: string };
  paths: string[];
  grants: { operation: 'read' | 'readSource'; where: string }[];
}

export interface VisitorAccessCard {
  id: string;
  title?: string;
}

export interface VisitorAccessLink {
  from: string;
  to: string;
}

export interface VisitorAccessPreview {
  // The cards in this realm the rules would let a visitor read.
  opened: VisitorAccessCard[];
  openedCount: number;
  // The cards in this realm they would still be refused.
  private: VisitorAccessCard[];
  privateCount: number;
  // Links from an opened card to a card in this realm the rules leave
  // closed. A visitor following one is refused.
  refusedLinks: VisitorAccessLink[];
  // Whether the walk from the home card stopped before it reached every
  // linked card.
  truncated: boolean;
}

export interface VisitorAccessProposal {
  rules: VisitorAccessRule[];
  preview: VisitorAccessPreview;
}

export interface VisitorAccessReport {
  homeCardId?: string;
  // Set when a routing rule redirects `/`: the realm then serves no home card,
  // and there is nothing to propose.
  redirectTo?: string;
  // Whether the realm's permissions let everyone read the whole realm.
  everyoneCanRead: boolean;
  // The policy card the realm's pointer names, when it names one, and whether
  // that card is stored in this realm. The dialog changes only a policy card
  // in this realm, since one in another realm can govern other realms too.
  policyCard?: string;
  policyCardInRealm: boolean;
  options: Partial<Record<VisitorAccessOption, VisitorAccessProposal>>;
}

interface IndexRow {
  url: URL;
  kind: 'instance' | 'file';
  // The card's own type key, first in its adoption chain.
  typeKey: string | undefined;
  // Every type key in its adoption chain.
  types: string[];
  // Its deps on both index channels: what its index visit read, and what its
  // prerendered HTML needs. A link the card's template renders is recorded
  // only in the second.
  deps: string[];
  title: string | undefined;
}

export async function visitorAccess(
  realm: Realm,
  dbAdapter: DBAdapter,
): Promise<VisitorAccessReport> {
  let permissions = await fetchRealmPermissions(dbAdapter, new URL(realm.url));
  let everyoneCanRead = Boolean(permissions['*']?.includes('read'));
  let pointer = await realm.getRealmPolicy();
  let policyCard = pointer?.card;
  let policyCardInRealm = policyCard
    ? realm.paths.inRealm(new URL(policyCard))
    : false;
  let base = { everyoneCanRead, policyCard, policyCardInRealm };

  let home = await homePage(realm);
  if ('redirectTo' in home) {
    return { ...base, redirectTo: home.redirectTo, options: {} };
  }
  let homeCardId = home.cardId;
  let rows = await indexRows(realm, dbAdapter);
  let routes = await routeSeeds(realm);

  let homeReach = await reach(realm, rows, [homeCardId], { follow: false });
  let linkedReach = await reach(realm, rows, [homeCardId, ...routes.cardIds], {
    follow: true,
  });

  let homeRules = rulesFor(realm, rows, homeReach, {
    exactCards: true,
    routeTypes: [],
    routeFolders: [],
  });
  let linkedRules = rulesFor(realm, rows, linkedReach, {
    exactCards: false,
    routeTypes: routes.typeKeys,
    routeFolders: routes.folders,
  });

  return {
    ...base,
    homeCardId,
    options: {
      linked: {
        rules: linkedRules,
        preview: preview(
          realm,
          rows,
          linkedRules,
          linkedReach.truncated,
          policyCard,
        ),
      },
      home: {
        rules: homeRules,
        preview: preview(realm, rows, homeRules, false, policyCard),
      },
    },
  };
}

// Every card and file the realm's index holds, keyed by URL. A card is keyed
// by its id, without `.json`, as links name it.
async function indexRows(
  realm: Realm,
  dbAdapter: DBAdapter,
): Promise<Map<string, IndexRow>> {
  let result = (await query(dbAdapter, [
    `SELECT i.url, i.type, i.types, i.deps, ph.deps AS render_deps,`,
    `i.search_doc->>'cardTitle' AS title`,
    `FROM boxel_index AS i ${prerenderedJoin()}`,
    `WHERE i.realm_url =`,
    param(realm.url),
    `AND i.type IN ('instance', 'file') AND i.is_deleted IS NOT TRUE`,
  ])) as {
    url: string;
    type: 'instance' | 'file';
    types: string[] | string | null;
    deps: string[] | string | null;
    render_deps: string[] | string | null;
    title: string | null;
  }[];
  let rows = new Map<string, IndexRow>();
  for (let row of result) {
    let url: URL;
    try {
      url = realm.virtualNetwork.toURL(row.url);
    } catch {
      continue;
    }
    let types = jsonList(row.types);
    let key =
      row.type === 'instance' ? url.href.replace(/\.json$/, '') : url.href;
    rows.set(key, {
      url: new URL(key),
      kind: row.type,
      typeKey: types[0],
      types,
      deps: [...new Set([...jsonList(row.deps), ...jsonList(row.render_deps)])],
      title: row.title ?? undefined,
    });
  }
  return rows;
}

function jsonList(value: string[] | string | null): string[] {
  if (!value) {
    return [];
  }
  if (Array.isArray(value)) {
    return value;
  }
  try {
    let parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

interface RouteSeeds {
  // Cards a fixed route serves.
  cardIds: string[];
  // Types a field-match route serves cards of.
  typeKeys: string[];
  // Folders a card id route serves cards from, by the literal part of its
  // card id pattern.
  folders: string[];
}

// What the realm's routes serve, so that every page of the site is opened,
// not only the pages the home card links to. A route's status page cards are
// opened too, since a visitor is shown them.
async function routeSeeds(realm: Realm): Promise<RouteSeeds> {
  let seeds: RouteSeeds = { cardIds: [], typeKeys: [], folders: [] };
  let validation;
  try {
    validation = await realm.getHostRoutes();
  } catch (e) {
    if (e instanceof HostRoutesReadError) {
      return seeds;
    }
    throw e;
  }
  let visit = (routes: readonly HostRoute[]) => {
    for (let route of routes) {
      if (route.kind === 'fixed-card') {
        seeds.cardIds.push(route.cardHref);
      } else if (route.kind === 'field-match') {
        seeds.typeKeys.push(route.typeKey);
      } else if (route.kind === 'card-id') {
        let literal: string[] = [];
        for (let segment of route.card.segments) {
          if (segment.kind !== 'literal') {
            break;
          }
          literal.push(segment.value);
        }
        // A pattern with no literal folder names cards anywhere in the realm,
        // which a folder can't express. Its cards are opened where the walk
        // reaches them.
        if (literal.length > 0 && literal.length < route.card.segments.length) {
          seeds.folders.push(`${literal.join('/')}/`);
        }
      }
      visit(route.routes);
    }
  };
  visit(validation.routes);
  for (let card of Object.values(validation.statusCards ?? {})) {
    if (card) {
      seeds.cardIds.push(card);
    }
  }
  return seeds;
}

interface Reach {
  cards: Set<string>;
  files: Set<string>;
  modules: Set<string>;
  truncated: boolean;
}

// The cards, files and modules in this realm that serving the seed cards
// needs. With `follow`, every card in this realm a seed's deps name is walked
// in turn. A card's deps (both index channels, see `IndexRow`) name the
// cards it links to and the files it shows, as well as its modules (see
// `cardModules`).
async function reach(
  realm: Realm,
  rows: Map<string, IndexRow>,
  seeds: string[],
  { follow }: { follow: boolean },
): Promise<Reach> {
  let result: Reach = {
    cards: new Set(),
    files: new Set(),
    modules: new Set(),
    truncated: false,
  };
  let queue = seeds.filter((id) => rows.get(id)?.kind === 'instance');
  while (queue.length > 0) {
    let id = queue.shift()!;
    if (result.cards.has(id)) {
      continue;
    }
    if (result.cards.size >= MAX_CARDS_WALKED) {
      result.truncated = true;
      break;
    }
    result.cards.add(id);
    for (let module of await cardModules(realm, id)) {
      result.modules.add(module);
    }
    for (let dep of rows.get(id)!.deps) {
      let url = depURL(realm, dep);
      if (!url) {
        continue;
      }
      let target = rowFor(rows, url);
      if (target?.kind === 'file' && !isModule(realm, target.url)) {
        result.files.add(target.url.href);
      } else if (target?.kind === 'instance' && follow) {
        queue.push(target.url.href);
      }
    }
  }
  return result;
}

// The row a dep names. A card's `.json` file has a file row as well as the
// card's own, and a dep that names the file names the card.
function rowFor(rows: Map<string, IndexRow>, url: URL): IndexRow | undefined {
  let card = rows.get(url.href.replace(/\.json$/, ''));
  return card?.kind === 'instance' ? card : rows.get(url.href);
}

// A dep as a URL in this realm, or undefined for scoped CSS and for anything
// outside the realm, whose own realm decides it.
function depURL(realm: Realm, dep: string): URL | undefined {
  if (isScopedCSSRequest(dep)) {
    return undefined;
  }
  let url: URL;
  try {
    url = realm.virtualNetwork.toURL(dep);
  } catch {
    return undefined;
  }
  return realm.paths.inRealm(url) ? url : undefined;
}

function isModule(realm: Realm, url: URL): boolean {
  return (
    hasExecutableExtension(url.pathname) ||
    realmHoldsExtensionlessSourceModule(realm, url)
  );
}

// The realm path a rule names for a card or file: the folder it is stored in,
// or, at the realm's root, its own file.
function pathFor(local: string, exact: boolean): string {
  let slash = local.lastIndexOf('/');
  if (exact || slash === -1) {
    return local;
  }
  return local.slice(0, slash + 1);
}

function cardLocalPath(realm: Realm, id: string): string {
  return `${realm.paths.local(new URL(id))}.json`;
}

function rulesFor(
  realm: Realm,
  rows: Map<string, IndexRow>,
  reached: Reach,
  {
    exactCards,
    routeTypes,
    routeFolders,
  }: { exactCards: boolean; routeTypes: string[]; routeFolders: string[] },
): VisitorAccessRule[] {
  let grant = (operation: 'read' | 'readSource') => [
    { operation, where: ANONYMOUS_VISITOR },
  ];

  // Card rules, one for each type, naming where its cards are stored.
  let pathsByType = new Map<string, Set<string>>();
  let addPath = (typeKey: string, path: string) => {
    let paths = pathsByType.get(typeKey) ?? new Set<string>();
    paths.add(path);
    pathsByType.set(typeKey, paths);
  };
  for (let id of reached.cards) {
    let typeKey = rows.get(id)?.typeKey;
    if (typeKey) {
      addPath(typeKey, pathFor(cardLocalPath(realm, id), exactCards));
    }
  }
  // A type a route serves is opened in every folder its cards are stored in
  // now, so each page the route serves can be read.
  for (let typeKey of routeTypes) {
    for (let row of rows.values()) {
      if (row.kind === 'instance' && row.types.includes(typeKey)) {
        addPath(typeKey, pathFor(cardLocalPath(realm, row.url.href), false));
      }
    }
  }
  let rules: VisitorAccessRule[] = [];
  for (let [typeKey, paths] of [...pathsByType].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    let ref = codeRefFromInternalKey(typeKey);
    if (!ref) {
      continue;
    }
    rules.push({
      targetType: { module: ref.module, name: ref.name },
      paths: sortedPaths(paths),
      grants: grant('read'),
    });
  }
  // A card id route names its cards by folder, whatever their type.
  if (routeFolders.length > 0) {
    rules.push({
      targetType: { module: '@cardstack/base/card-api', name: 'CardDef' },
      paths: sortedPaths(new Set(routeFolders)),
      grants: grant('read'),
    });
  }
  if (reached.modules.size > 0) {
    let paths = new Set<string>();
    for (let module of reached.modules) {
      paths.add(modulePath(realm, new URL(module)));
    }
    rules.push({
      targetType: TS_FILE_DEF,
      paths: sortedPaths(paths),
      grants: grant('readSource'),
    });
  }
  if (reached.files.size > 0) {
    let paths = new Set<string>();
    for (let file of reached.files) {
      paths.add(pathFor(realm.paths.local(new URL(file)), exactCards));
    }
    rules.push({
      targetType: FILE_DEF,
      paths: sortedPaths(paths),
      grants: grant('readSource'),
    });
  }
  return rules;
}

// The stored file a module is: its own path when it names its extension, and
// otherwise the file the realm serves for it. The realm matches a module's
// source read on the path of the file it reads, extension and all.
function modulePath(realm: Realm, url: URL): string {
  let local = realm.paths.local(url);
  if (hasExecutableExtension(local) || !realm.dir) {
    return local;
  }
  for (let candidate of executableExtensions.flatMap((extension) => [
    `${local}${extension}`,
    `${local}/index${extension}`,
  ])) {
    if (existsSync(join(realm.dir, candidate))) {
      return candidate;
    }
  }
  return local;
}

function sortedPaths(paths: Set<string>): string[] {
  return [...paths].sort();
}

// Whether a realm path a rule names covers a card's stored path: a folder
// covers what is stored beneath it, and a file covers itself.
function covers(path: string, local: string): boolean {
  return path.endsWith('/') ? local.startsWith(path) : local === path;
}

// The cards the rules open, judged as the realm judges a read: a card rule
// covers a card whose adoption chain holds the rule's type and whose stored
// path the rule's paths cover.
function preview(
  realm: Realm,
  rows: Map<string, IndexRow>,
  rules: VisitorAccessRule[],
  truncated: boolean,
  policyCard: string | undefined,
): VisitorAccessPreview {
  // The realm's config card and its policy card are never opened by a grant,
  // so the preview counts neither among the cards a visitor is refused.
  let infrastructure = (row: IndexRow) =>
    cardLocalPath(realm, row.url.href) === 'realm.json' ||
    row.url.href === policyCard?.replace(/\.json$/, '');
  let cardRules = rules
    .filter(
      (rule) => rule.targetType !== TS_FILE_DEF && rule.targetType !== FILE_DEF,
    )
    .map((rule) => ({
      key: `${rule.targetType.module}/${rule.targetType.name}`,
      paths: rule.paths,
    }));
  let opened: IndexRow[] = [];
  let closed: IndexRow[] = [];
  for (let row of rows.values()) {
    if (row.kind !== 'instance') {
      continue;
    }
    if (infrastructure(row)) {
      continue;
    }
    let local = cardLocalPath(realm, row.url.href);
    let isOpened = cardRules.some(
      ({ key, paths }) =>
        row.types.includes(key) && paths.some((path) => covers(path, local)),
    );
    (isOpened ? opened : closed).push(row);
  }
  let openedIds = new Set(opened.map((row) => row.url.href));
  let refusedLinks: VisitorAccessLink[] = [];
  for (let row of opened) {
    for (let dep of row.deps) {
      let url = depURL(realm, dep);
      if (!url) {
        continue;
      }
      let target = rowFor(rows, url);
      if (
        target?.kind === 'instance' &&
        !openedIds.has(target.url.href) &&
        !infrastructure(target)
      ) {
        refusedLinks.push({ from: row.url.href, to: target.url.href });
      }
    }
  }
  let card = (row: IndexRow): VisitorAccessCard => ({
    id: row.url.href,
    ...(row.title ? { title: row.title } : {}),
  });
  let byId = (a: IndexRow, b: IndexRow) => a.url.href.localeCompare(b.url.href);
  return {
    opened: opened.sort(byId).slice(0, MAX_CARDS_LISTED).map(card),
    openedCount: opened.length,
    private: closed.sort(byId).slice(0, MAX_CARDS_LISTED).map(card),
    privateCount: closed.length,
    refusedLinks: refusedLinks.slice(0, MAX_CARDS_LISTED),
    truncated,
  };
}
