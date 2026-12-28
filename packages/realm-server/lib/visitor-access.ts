import { existsSync } from 'fs';
import { join } from 'path';
import type {
  DBAdapter,
  Realm,
  RealmResourceIdentifier,
} from '@cardstack/runtime-common';
import {
  executableExtensions,
  HostRoutesReadError,
  codeRefFromInternalKey,
  fetchRealmPermissions,
  hasExecutableExtension,
  isScopedCSSRequest,
  param,
  parsePathSpecifier,
  pathSpecifierMatches,
  prerenderedJoin,
  query,
  type HostRoute,
  type PathSpecifier,
} from '@cardstack/runtime-common';
import { cardModules, homePage } from './anonymous-home-page.ts';
import { realmHoldsExtensionlessSourceModule } from './realm-routing.ts';

// What the Host URLs dialog offers to open to visitors who aren't signed in,
// and what each choice would show them.
//
// A realm served at a host URL must let those visitors read its home card and
// load that card's code (ADR 033 §1.6). Opening the whole realm does that, but
// also opens every draft and private card in it. The dialog offers a narrower
// opening, written as rules in the realm's policy: the home card, the cards
// the realm's routes serve, and every card in this realm a visitor reaches
// from them by following links, with the files they show and the code they
// load. A type a field-match route serves is opened to a visitor's searches
// too, since the route finds its card with one.
//
// A card's template can also run its own search. The realm renders its cards
// as itself, so the search finds cards a visitor can't. The render stores the
// cards each search returned with the card's prerendered HTML, and records a
// dep on each one it loaded rather than showed from its HTML. A page drawn
// for a visitor runs the same search, and shows only what the rules open
// (ADR 062), so a type whose search results the rules open is opened to
// searches as well as reads. A search result that no link leads to from the
// home card or a route is a found card. Its type is not opened unless the
// person opening the site chooses it: the report lists each such type with
// its found cards, and the walk leaves out the found cards of the types not
// chosen, with the cards only they link to. A found card in a folder the
// rules open for the linked cards of its type is opened anyway, so it is
// listed apart, as no choice. When nothing is chosen, the realm's own rules
// decide: a type stays chosen when the dialog's saved rules open it to
// searches in any folder its found cards are stored in.
//
// Nothing narrower is offered. A visitor's read leaves out the linked cards
// they may not read (ADR 062 §1.5), so opening only the home card would show
// it with every card it links to left out.
//
// A card rule names a card type and the folders its reached cards are stored
// in, so a card of that type added to one of those folders later is opened
// too, as a new post is. A card stored at the realm's root is named by its own
// file, since naming the root would open every card of its type.
//
// Every rule the dialog writes carries `source: VISITOR_RULE_SOURCE`, which is
// how it finds its own rules again. Every other rule is someone else's.
//
// This module only proposes rules, and says which cards they would open. It
// writes nothing: the dialog writes the rules through the realm, as any other
// change to the policy card is written, and the realm decides every read by
// them as it decides any other.

// The dialog writes each grant twice: once with this condition, and once with
// no condition. A grant admits a visitor who isn't signed in only when its
// condition names one, and a grant with no condition admits every signed-in
// user, so together they open what they name to everyone. Without the second
// grant, a signed-in user who isn't a member of the realm would see less than
// a visitor who isn't signed in.
export const ANONYMOUS_VISITOR = 'actor() == "anonymous"';

// The `source` of every rule the dialog writes.
export const VISITOR_RULE_SOURCE = 'host-urls-dialog' as const;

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

export type VisitorAccessOption = 'linked';

export interface VisitorAccessRule {
  targetType: { module: string; name: string };
  paths: string[];
  grants: { operation: 'read' | 'query' | 'readSource'; where?: string }[];
  source: typeof VISITOR_RULE_SOURCE;
}

export interface VisitorAccessCard {
  id: string;
  title?: string;
}

export interface VisitorAccessLink {
  from: string;
  to: string;
}

// A type whose cards only a search in a card's template shows, which the
// rules open only when it is chosen.
export interface VisitorAccessFoundType {
  targetType: { module: RealmResourceIdentifier; name: string };
  // Whether this report's rules and preview open it.
  included: boolean;
  // The cards of this type a search found, and how many there are.
  cards: VisitorAccessCard[];
  count: number;
  // The paths its rule names: folders, so that a card of this type added to
  // one later is opened too, or the file of a card at the realm's root.
  paths: string[];
}

export interface VisitorAccessPreview {
  // The cards in this realm a visitor would see: the cards the rules let a
  // visitor read or find, and the cards they link to that the rules let a
  // visitor read, which a read carries with it.
  opened: VisitorAccessCard[];
  openedCount: number;
  // The cards in this realm a visitor would not see.
  private: VisitorAccessCard[];
  privateCount: number;
  // Links from a card a visitor sees to a card in this realm the rules don't
  // let them read. The card is left out of the one that links to it, so its
  // field reads as empty.
  refusedLinks: VisitorAccessLink[];
  // The files that aren't modules, such as images, that the rules open
  // because a card a visitor sees shows them, by their path in the realm.
  files: string[];
  fileCount: number;
  // Whether the walk from the home card stopped before it reached every card
  // they link to or their query-backed fields name.
  truncated: boolean;
  // How many grants in the policy's other rules may admit a visitor who isn't
  // signed in on a condition the preview can't judge. The cards they open are
  // not counted above.
  unjudgedGrants: number;
}

export interface VisitorAccessProposal {
  rules: VisitorAccessRule[];
  preview: VisitorAccessPreview;
  foundTypes: VisitorAccessFoundType[];
  // The found cards in a folder the rules open for the linked cards of their
  // type, which the rules open whatever is chosen, by type.
  foundInOpenFolders: VisitorAccessFoundType[];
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
  // The cards a search in its templates returned when its HTML was rendered
  // (`diagnostics.templateSearchResults`).
  searched: string[];
  title: string | undefined;
}

export async function visitorAccess(
  realm: Realm,
  dbAdapter: DBAdapter,
  // The found types to open, by type key (`<module>/<name>`). Undefined
  // chooses the ones the dialog's saved rules open to searches.
  chosenTypes?: string[],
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
  let kept = policyCardInRealm
    ? await keptRules(realm, policyCard!)
    : { matchers: [], unjudgedGrants: 0, searchedByDialog: new Map() };

  let linksByCard = new Map<string, Promise<CardLinks>>();
  let linksOf = (id: string) => {
    let links = linksByCard.get(id);
    if (!links) {
      links = cardLinks(realm, rows, id);
      linksByCard.set(id, links);
    }
    return links;
  };
  let queryTargets = async (id: string) => (await linksOf(id)).queryResults;
  // Each walk reads every card's modules, and a proposal walks more than
  // once, so each card's are read once.
  let modulesByCard = new Map<string, Promise<string[]>>();
  let modulesOf = (id: string) => {
    let modules = modulesByCard.get(id);
    if (!modules) {
      modules = cardModules(realm, id);
      modulesByCard.set(id, modules);
    }
    return modules;
  };

  let seeds = [
    homeCardId,
    ...routes.cardIds,
    ...routeServedCards(realm, rows, routes),
  ];
  let fullReach = await reach(realm, rows, seeds, queryTargets, modulesOf);
  let walk = (skip: Set<string>) =>
    skip.size > 0
      ? reach(realm, rows, seeds, queryTargets, modulesOf, skip)
      : Promise.resolve(fullReach);
  // The found cards: what a template's search returned that no link and no
  // query-backed field leads to from the seeds. A card a found card links to
  // is not found itself: it is walked when the found card is. A found card
  // past the walk's limit is found too, so it is never opened unchosen.
  let linked = await linkedFromSeeds(rows, seeds, fullReach, linksOf);
  let found = [...searchResults(realm, rows, fullReach.cards)]
    .filter((id) => !linked.has(id))
    .sort();
  // A rule names folders, so a found card in a folder the rules open for the
  // other cards of its type is opened whatever is chosen. Only the found
  // cards outside those folders are a choice. Opening a folder can walk more
  // cards, which open more folders, so this repeats until nothing changes.
  let inOpenFolder = new Set<string>();
  let unchosenReach: Reach;
  for (;;) {
    let choosable = found.filter((id) => !inOpenFolder.has(id));
    unchosenReach = await walk(new Set(choosable));
    let open = cardPathsByType(realm, rows, unchosenReach, routes.typeKeys);
    let more = choosable.filter((id) =>
      open
        .get(rows.get(id)!.typeKey ?? '')
        ?.has(pathFor(cardLocalPath(realm, id))),
    );
    if (more.length === 0) {
      break;
    }
    more.forEach((id) => inOpenFolder.add(id));
  }
  let byType = (ids: string[]) => {
    let result = new Map<string, string[]>();
    for (let id of ids) {
      let typeKey = rows.get(id)!.typeKey;
      if (typeKey) {
        result.set(typeKey, [...(result.get(typeKey) ?? []), id]);
      }
    }
    return result;
  };
  let foundByType = byType(found.filter((id) => !inOpenFolder.has(id)));
  let foundPaths = (ids: string[]) =>
    new Set(ids.map((id) => pathFor(cardLocalPath(realm, id))));
  // With nothing chosen, a type stays chosen when the dialog's saved rules
  // open it to searches in any of its found cards' folders. A found card in
  // a folder they don't open yet is opened when the rules are saved again.
  let chosen = new Set(
    [...foundByType]
      .filter(([key, ids]) => {
        if (chosenTypes) {
          return chosenTypes.includes(key);
        }
        let searchedPaths = kept.searchedByDialog.get(key);
        return (
          searchedPaths !== undefined &&
          [...foundPaths(ids)].some((path) => searchedPaths.has(path))
        );
      })
      .map(([key]) => key),
  );
  // The walk again, without the found cards of the types not chosen.
  let skipped = new Set(
    [...foundByType]
      .filter(([key]) => !chosen.has(key))
      .flatMap(([, ids]) => ids),
  );
  let linkedReach = chosen.size > 0 ? await walk(skipped) : unchosenReach;
  // A template's search shows a visitor only what a `query` grant opens, so
  // every type whose search results the rules open is opened to searches:
  // the chosen found types, and a type whose results are linked.
  let searchedTypes = new Set<string>();
  for (let id of searchResults(realm, rows, linkedReach.cards)) {
    let typeKey = rows.get(id)!.typeKey;
    if (typeKey && linkedReach.cards.has(id)) {
      searchedTypes.add(typeKey);
    }
  }
  let linkedRules = rulesFor(realm, rows, linkedReach, routes, searchedTypes);
  let foundTypesOf = (
    ids: Map<string, string[]>,
    included: (typeKey: string) => boolean,
  ) => {
    let result: VisitorAccessFoundType[] = [];
    for (let [typeKey, typeIds] of ids) {
      let ref = codeRefFromInternalKey(typeKey);
      if (!ref) {
        continue;
      }
      result.push({
        targetType: { module: ref.module, name: ref.name },
        included: included(typeKey),
        cards: typeIds.slice(0, MAX_CARDS_LISTED).map((id) => ({
          id,
          ...(rows.get(id)?.title ? { title: rows.get(id)!.title } : {}),
        })),
        count: typeIds.length,
        paths: sortedPaths(foundPaths(typeIds)),
      });
    }
    return result;
  };
  let foundTypes = foundTypesOf(foundByType, (key) => chosen.has(key));
  let foundInOpenFolders = foundTypesOf(
    byType(found.filter((id) => inOpenFolder.has(id))),
    () => true,
  );

  return {
    ...base,
    homeCardId,
    options: {
      linked: {
        rules: linkedRules,
        preview: await preview(realm, rows, {
          rules: linkedRules,
          kept,
          files: linkedReach.files,
          truncated: linkedReach.truncated,
          policyCard,
        }),
        foundTypes,
        foundInOpenFolders,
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
    `ph.diagnostics->'templateSearchResults' AS searched,`,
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
    searched: string[] | string | null;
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
      searched: jsonList(row.searched),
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

// The cards the realm's dynamic routes serve now: every card of a type a
// field-match route serves, and every card stored under a folder a card id
// route serves. The walk starts from them as it does from the home card, so
// the code and files they need are opened too.
function routeServedCards(
  realm: Realm,
  rows: Map<string, IndexRow>,
  routes: RouteSeeds,
): string[] {
  let served: string[] = [];
  for (let row of rows.values()) {
    if (row.kind !== 'instance') {
      continue;
    }
    let local = cardLocalPath(realm, row.url.href);
    if (
      routes.typeKeys.some((key) => row.types.includes(key)) ||
      routes.folders.some((folder) => local.startsWith(folder))
    ) {
      served.push(row.url.href);
    }
  }
  return served;
}

// A grant in a rule the dialog didn't write that admits a visitor who isn't
// signed in to read a card: its type key, and the path limits of its rule and
// of the grant itself.
interface CardMatcher {
  key: string;
  paths: PathSpecifier[];
  // `read` and `query` send a card with its link closure and the results of
  // its query-backed fields. `readSource` sends only the card's own file.
  operation: 'read' | 'query' | 'readSource';
}

interface KeptRules {
  matchers: CardMatcher[];
  unjudgedGrants: number;
  // The types the dialog's own rules open to searches, by type key, with the
  // paths those rules name.
  searchedByDialog: Map<string, Set<string>>;
}

// The grants in the policy's other rules that may admit a visitor who isn't
// signed in to a card: `read`, `query` and `readSource`. A grant admits such a
// visitor only when its condition names `"anonymous"`, so one with no
// condition is left out. One with exactly the dialog's condition opens what
// its rule names, and the preview counts it. One whose condition names a
// visitor who isn't signed in some other way, such as with other terms beside
// it, can't be judged here, and is only counted.
async function keptRules(realm: Realm, policyCard: string): Promise<KeptRules> {
  let result: KeptRules = {
    matchers: [],
    unjudgedGrants: 0,
    searchedByDialog: new Map(),
  };
  let source = await realm.realmIndexQueryEngine.instanceSource(
    new URL(policyCard),
  );
  let rules = (source?.instance?.attributes as { rules?: unknown } | undefined)
    ?.rules;
  if (!Array.isArray(rules)) {
    return result;
  }
  for (let rule of rules) {
    if (!rule || typeof rule !== 'object') {
      continue;
    }
    let { targetType, paths, grants, source } = rule as Record<string, unknown>;
    if (!Array.isArray(grants)) {
      continue;
    }
    let key = typeKeyOf(targetType, policyCard);
    if (source === VISITOR_RULE_SOURCE) {
      if (
        key &&
        grants.some(
          (grant) =>
            (grant as { operation?: unknown } | null)?.operation === 'query',
        )
      ) {
        let searchedPaths = result.searchedByDialog.get(key) ?? new Set();
        for (let path of Array.isArray(paths) ? paths : []) {
          if (typeof path === 'string') {
            searchedPaths.add(path);
          }
        }
        result.searchedByDialog.set(key, searchedPaths);
      }
      continue;
    }
    let rulePaths = specifierOf(paths);
    for (let grant of grants) {
      if (!grant || typeof grant !== 'object') {
        continue;
      }
      let {
        operation,
        where,
        paths: grantPaths,
      } = grant as Record<string, unknown>;
      if (
        operation !== 'read' &&
        operation !== 'query' &&
        operation !== 'readSource'
      ) {
        continue;
      }
      let condition = predicateSource(where);
      if (!condition?.includes('"anonymous"')) {
        continue;
      }
      let ownPaths = specifierOf(grantPaths);
      if (condition === ANONYMOUS_VISITOR && key && rulePaths && ownPaths) {
        result.matchers.push({
          key,
          paths: [rulePaths, ownPaths],
          operation,
        });
      } else {
        result.unjudgedGrants++;
      }
    }
  }
  return result;
}

// A predicate is stored either as its source or as `{ bxl, snapshot }`. An
// empty one is no condition.
function predicateSource(where: unknown): string | undefined {
  let source =
    typeof where === 'string'
      ? where
      : where && typeof where === 'object' && 'bxl' in where
        ? (where as { bxl: unknown }).bxl
        : undefined;
  return typeof source === 'string' && source.trim() !== ''
    ? source.trim()
    : undefined;
}

// A rule's type as the index keys it, with a relative module resolved against
// the policy card, as the policy resolves it.
function typeKeyOf(
  targetType: unknown,
  policyCard: string,
): string | undefined {
  if (!targetType || typeof targetType !== 'object') {
    return undefined;
  }
  let { module, name } = targetType as Record<string, unknown>;
  if (typeof module !== 'string' || typeof name !== 'string') {
    return undefined;
  }
  let resolved = module.startsWith('.')
    ? new URL(module, policyCard).href
    : module;
  return `${resolved}/${name}`;
}

// A path limit as written, or undefined when it can't be read, which leaves
// the whole rule out as the realm leaves it out.
function specifierOf(paths: unknown): PathSpecifier | undefined {
  if (paths === undefined || paths === null) {
    return { prefixes: [] };
  }
  if (!Array.isArray(paths) || !paths.every((p) => typeof p === 'string')) {
    return undefined;
  }
  let parsed = parsePathSpecifier(paths);
  return parsed.ok ? parsed.specifier : undefined;
}

interface Reach {
  cards: Set<string>;
  files: Set<string>;
  modules: Set<string>;
  truncated: boolean;
}

// The cards, files and modules in this realm that serving the seed cards
// needs, leaving out the cards in `skip`. Every card in this realm a seed's
// deps or template searches name is walked in turn. A card's deps (both index
// channels, see `IndexRow`) name the cards it links to and the files it
// shows, as well as its modules (see `cardModules`). The rules open every
// card walked, so a read of each answers its query-backed fields, and the
// cards they name are walked too.
async function reach(
  realm: Realm,
  rows: Map<string, IndexRow>,
  seeds: string[],
  queryTargets: (id: string) => Promise<IndexRow[]>,
  modulesOf: (id: string) => Promise<string[]>,
  skip: Set<string> = new Set(),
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
    if (result.cards.has(id) || skip.has(id)) {
      continue;
    }
    if (result.cards.size >= MAX_CARDS_WALKED) {
      result.truncated = true;
      break;
    }
    result.cards.add(id);
    for (let module of await modulesOf(id)) {
      result.modules.add(module);
    }
    let row = rows.get(id)!;
    for (let dep of [...row.deps, ...row.searched]) {
      let url = depURL(realm, dep);
      if (!url) {
        continue;
      }
      let target = rowFor(rows, url);
      if (target?.kind === 'file' && !isModule(realm, target.url)) {
        result.files.add(target.url.href);
      } else if (target?.kind === 'instance') {
        queue.push(target.url.href);
      }
    }
    for (let target of await queryTargets(id)) {
      queue.push(target.url.href);
    }
  }
  return result;
}

interface CardLinks {
  // The cards in this realm the card links to.
  links: IndexRow[];
  // The cards in this realm its query-backed fields name, as a read of the
  // card answers them. The read sends them with the card, but no index dep
  // records them, because they change whenever the query's matches do. Only
  // the read's own card has its query-backed fields answered: a card linked
  // into the read is sent without them.
  queryResults: IndexRow[];
}

// The cards in this realm the card `id` links to and its query-backed fields
// name, from one read of the card.
async function cardLinks(
  realm: Realm,
  rows: Map<string, IndexRow>,
  id: string,
): Promise<CardLinks> {
  let result = await realm.realmIndexQueryEngine.cardDocument(new URL(id), {
    loadLinks: true,
    resolveLinksOnly: true,
  });
  let targets: CardLinks = { links: [], queryResults: [] };
  if (result?.type !== 'doc') {
    return targets;
  }
  for (let relationship of Object.values(result.doc.data.relationships ?? {})) {
    let { links, data } = relationship as {
      links?: { self?: string | null; search?: string | null };
      data?: { id?: string } | { id?: string }[] | null;
    };
    // A query-backed field is the one whose relationship names its search.
    // A link names its card in `data` when the read resolved it, and
    // otherwise only in `links.self`.
    let list = links?.search ? targets.queryResults : targets.links;
    let ids = data
      ? (Array.isArray(data) ? data : [data]).map(({ id: target }) => target)
      : links?.search
        ? []
        : [links?.self];
    for (let target of ids) {
      if (!target) {
        continue;
      }
      let url: URL;
      try {
        // The document names a card in this realm relative to `id`.
        url = /^\.{0,2}\//.test(target)
          ? new URL(target, id)
          : realm.virtualNetwork.toURL(target);
      } catch {
        continue;
      }
      let row = realm.paths.inRealm(url) ? rowFor(rows, url) : undefined;
      if (row?.kind === 'instance') {
        list.push(row);
      }
    }
  }
  return targets;
}

// The cards in this realm that a search in the template of one of the `cards`
// returned when the card's HTML was rendered, whether or not a walk reached
// them.
function searchResults(
  realm: Realm,
  rows: Map<string, IndexRow>,
  cards: Iterable<string>,
): Set<string> {
  let result = new Set<string>();
  for (let id of cards) {
    for (let searched of rows.get(id)!.searched) {
      let url = depURL(realm, searched);
      let row = url ? rowFor(rows, url) : undefined;
      if (row?.kind === 'instance') {
        result.add(row.url.href);
      }
    }
  }
  return result;
}

// The cards the walk reached that links and query-backed fields lead to from
// the seeds.
async function linkedFromSeeds(
  rows: Map<string, IndexRow>,
  seeds: string[],
  reached: Reach,
  linksOf: (id: string) => Promise<CardLinks>,
): Promise<Set<string>> {
  let linked = new Set<string>();
  let queue = seeds.filter((id) => reached.cards.has(id));
  while (queue.length > 0) {
    let id = queue.shift()!;
    if (linked.has(id)) {
      continue;
    }
    linked.add(id);
    let { links, queryResults } = await linksOf(id);
    for (let row of [...links, ...queryResults]) {
      if (reached.cards.has(row.url.href) && rows.has(row.url.href)) {
        queue.push(row.url.href);
      }
    }
  }
  return linked;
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
function pathFor(local: string): string {
  let slash = local.lastIndexOf('/');
  if (slash === -1) {
    return local;
  }
  return local.slice(0, slash + 1);
}

function cardLocalPath(realm: Realm, id: string): string {
  return `${realm.paths.local(new URL(id))}.json`;
}

// The paths the card rules name for each type, by type key: the folders the
// reached cards are stored in.
function cardPathsByType(
  realm: Realm,
  rows: Map<string, IndexRow>,
  reached: Reach,
  routeTypes: string[],
): Map<string, Set<string>> {
  let pathsByType = new Map<string, Set<string>>();
  let addPath = (typeKey: string, path: string) => {
    let paths = pathsByType.get(typeKey) ?? new Set<string>();
    paths.add(path);
    pathsByType.set(typeKey, paths);
  };
  for (let id of reached.cards) {
    let typeKey = rows.get(id)?.typeKey;
    if (typeKey) {
      addPath(typeKey, pathFor(cardLocalPath(realm, id)));
    }
  }
  // A type a route serves is opened in every folder its cards are stored in
  // now, so each page the route serves can be read, and found by the search
  // the route resolves with: a search runs only under a `query` grant.
  for (let typeKey of routeTypes) {
    for (let row of rows.values()) {
      if (row.kind === 'instance' && row.types.includes(typeKey)) {
        addPath(typeKey, pathFor(cardLocalPath(realm, row.url.href)));
      }
    }
  }
  return pathsByType;
}

function rulesFor(
  realm: Realm,
  rows: Map<string, IndexRow>,
  reached: Reach,
  { typeKeys: routeTypes, folders: routeFolders }: RouteSeeds,
  // The types a template's search shows: a search runs only under a `query`
  // grant, so without one the search finds nothing when the page is drawn
  // for a visitor.
  searchedTypes: Set<string>,
): VisitorAccessRule[] {
  let grant = (operation: 'read' | 'query' | 'readSource') => [
    { operation, where: ANONYMOUS_VISITOR },
    { operation },
  ];

  // Card rules, one for each type, naming where its cards are stored.
  let pathsByType = cardPathsByType(realm, rows, reached, routeTypes);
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
      grants:
        routeTypes.includes(typeKey) || searchedTypes.has(typeKey)
          ? [...grant('read'), ...grant('query')]
          : grant('read'),
      source: VISITOR_RULE_SOURCE,
    });
  }
  // A card id route names its cards by folder, whatever their type.
  if (routeFolders.length > 0) {
    rules.push({
      targetType: { module: '@cardstack/base/card-api', name: 'CardDef' },
      paths: sortedPaths(new Set(routeFolders)),
      grants: grant('read'),
      source: VISITOR_RULE_SOURCE,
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
      source: VISITOR_RULE_SOURCE,
    });
  }
  // Each file is named by its own path. `FileDef` matches every file that is
  // not a module, so a folder would open the folder's other files too.
  if (reached.files.size > 0) {
    let paths = new Set<string>();
    for (let file of reached.files) {
      paths.add(realm.paths.local(new URL(file)));
    }
    rules.push({
      targetType: FILE_DEF,
      paths: sortedPaths(paths),
      grants: grant('readSource'),
      source: VISITOR_RULE_SOURCE,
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

// The cards a visitor would see under the proposed rules and the policy's
// other rules, judged as the realm judges a read: a card rule covers a card
// whose adoption chain holds the rule's type and whose stored path the rule's
// paths cover. A card a visitor can read or find with a search carries the
// cards it links to that they may read too, and leaves out the rest (ADR 062
// §1.5). Its query-backed fields answer with what the visitor's own search
// finds, which are cards the rules already open.
async function preview(
  realm: Realm,
  rows: Map<string, IndexRow>,
  {
    rules,
    kept,
    files,
    truncated,
    policyCard,
  }: {
    rules: VisitorAccessRule[];
    kept: KeptRules;
    files: Set<string>;
    truncated: boolean;
    policyCard: string | undefined;
  },
): Promise<VisitorAccessPreview> {
  // The realm's config card and its policy card are never opened by a grant,
  // so the preview counts neither among the cards a visitor is refused.
  let infrastructure = (row: IndexRow) =>
    cardLocalPath(realm, row.url.href) === 'realm.json' ||
    row.url.href === policyCard?.replace(/\.json$/, '');
  let matchers: CardMatcher[] = [
    ...rules.flatMap((rule) =>
      rule.grants.map(({ operation }) => ({
        key: `${rule.targetType.module}/${rule.targetType.name}`,
        paths: [specifierOf(rule.paths) ?? { prefixes: [] }],
        operation,
      })),
    ),
    ...kept.matchers,
  ];
  let matches = (row: IndexRow, operations: CardMatcher['operation'][]) => {
    let local = cardLocalPath(realm, row.url.href);
    return matchers.some(
      ({ key, paths, operation }) =>
        operations.includes(operation) &&
        row.types.includes(key) &&
        paths.every((specifier) =>
          pathSpecifierMatches(specifier, local, 'file'),
        ),
    );
  };
  // The cards a visitor can open on their own, the cards a read or a search
  // sends with their closure, and the cards whose file alone can be read.
  let readable = new Set<string>();
  let roots = new Set<string>();
  let sourceOnly = new Set<string>();
  for (let row of rows.values()) {
    if (row.kind !== 'instance' || infrastructure(row)) {
      continue;
    }
    let id = row.url.href;
    if (matches(row, ['read'])) {
      readable.add(id);
    }
    if (matches(row, ['read', 'query'])) {
      roots.add(id);
    } else if (matches(row, ['readSource'])) {
      sourceOnly.add(id);
    }
  }
  let linksFrom = (row: IndexRow) => {
    let targets: IndexRow[] = [];
    for (let dep of row.deps) {
      let url = depURL(realm, dep);
      let target = url ? rowFor(rows, url) : undefined;
      if (target?.kind === 'instance' && !infrastructure(target)) {
        targets.push(target);
      }
    }
    return targets;
  };
  let seen = new Set([...roots, ...sourceOnly]);
  let queue = [...roots];
  let refusedLinks: VisitorAccessLink[] = [];
  while (queue.length > 0) {
    let id = queue.shift()!;
    for (let target of linksFrom(rows.get(id)!)) {
      let to = target.url.href;
      if (!readable.has(to)) {
        refusedLinks.push({ from: id, to });
        continue;
      }
      if (!seen.has(to)) {
        seen.add(to);
        queue.push(to);
      }
    }
  }
  let opened: IndexRow[] = [];
  let closed: IndexRow[] = [];
  for (let row of rows.values()) {
    if (row.kind !== 'instance' || infrastructure(row)) {
      continue;
    }
    (seen.has(row.url.href) ? opened : closed).push(row);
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
    files: [...files]
      .map((file) => realm.paths.local(new URL(file)))
      .sort()
      .slice(0, MAX_CARDS_LISTED),
    fileCount: files.size,
    truncated,
    unjudgedGrants: kept.unjudgedGrants,
  };
}
