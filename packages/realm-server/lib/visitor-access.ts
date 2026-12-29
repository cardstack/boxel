import { existsSync } from 'fs';
import { join } from 'path';
import type { DBAdapter, Realm } from '@cardstack/runtime-common';
import {
  executableExtensions,
  HostRoutesReadError,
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
import { homePage } from './anonymous-home-page.ts';
import { realmHoldsExtensionlessSourceModule } from './realm-routing.ts';

// What the Host URLs wizard needs to let an owner choose which cards visitors
// who aren't signed in can see: the realm's cards and how a visitor would
// reach each one (`visitorAccess`), and the policy rules that make exactly the
// chosen cards public (`proposeVisitorAccess`).
//
// A realm served at a host URL must let those visitors read its home card and
// load that card's code (ADR 033 §1.6), so the home card is always public.
// Every other card is public only when it is chosen. A visitor's page leaves
// out the cards it links to that they may not read (ADR 062 §1.5), so a home
// card can be public while the cards it shows are not.
//
// A rule names each card by its own file, never by a folder: a folder includes
// its subfolders, and a type its subtypes (ADR 038 §1.1), so either would also
// open cards nobody chose, and cards added later. A new card therefore stays
// hidden until it is chosen too.
//
// Every rule the wizard writes carries `source: VISITOR_RULE_SOURCE`, which is
// how it finds its own rules again. Every other rule is someone else's.
//
// This module only proposes rules. It writes nothing: the wizard writes the
// rules through the realm, as any other change to the policy card is written,
// and the realm decides every read by them as it decides any other.

// The wizard writes each grant that opens something to everyone twice: once
// with this condition, and once with no condition. A grant admits a visitor
// who isn't signed in only when its condition names one, and a grant with no
// condition admits every signed-in user. Without the second grant, a signed-in
// user who isn't a member of the realm would see less than a visitor who isn't
// signed in.
export const ANONYMOUS_VISITOR = 'actor() == "anonymous"';

// The `source` of every rule the wizard writes.
export const VISITOR_RULE_SOURCE = 'host-urls-dialog' as const;

// The types the wizard's rules are written on. The paths of a card rule name
// single files, so `CardDef` opens those cards and no others. A module's
// source is matched on `TsFileDef`, which `GtsFileDef` descends from, and
// every other file on `FileDef`.
const CARD_DEF = { module: '@cardstack/base/card-api', name: 'CardDef' };
export const TS_FILE_DEF = {
  module: '@cardstack/base/ts-file-def',
  name: 'TsFileDef',
};
export const FILE_DEF = {
  module: '@cardstack/base/file-api',
  name: 'FileDef',
};

// How many cards the walk from the home card visits at most. The report lists
// every card in the realm whether or not the walk got to it, so a card past
// this limit is only listed without how it is reached.
const MAX_CARDS_WALKED = 500;

const MAX_EXCERPT_CHARS = 200;

export interface VisitorAccessRule {
  targetType: { module: string; name: string };
  paths: string[];
  grants: { operation: 'read' | 'query' | 'readSource'; where?: string }[];
  source: typeof VISITOR_RULE_SOURCE;
}

// How a visitor comes to a card: it is the home card, a route serves it, a
// card they reach links to it, or a search on a card they reach returns it.
export type VisitorCardReach = 'home' | 'route' | 'link' | 'search';

export interface VisitorAccessCard {
  id: string;
  title?: string;
  typeName?: string;
  // Absent for a card the walk didn't reach.
  reachedBy?: VisitorCardReach;
  // The start of the card's text, for the cards the walk reached.
  excerpt?: string;
  // Whether a visitor who isn't signed in may see the card now.
  isPublic: boolean;
  // Whether a policy rule the wizard didn't write opens the card, so the
  // wizard can't hide it.
  openedByOtherRule: boolean;
}

export interface VisitorAccessReport {
  homeCardId?: string;
  // Set when a routing rule redirects `/`: the realm then serves no home card,
  // and there is nothing to choose.
  redirectTo?: string;
  // Whether the realm's permissions let everyone read the whole realm.
  everyoneCanRead: boolean;
  // The policy card the realm's pointer names, when it names one, and whether
  // that card is stored in this realm. The wizard changes only a policy card
  // in this realm, since one in another realm can govern other realms too.
  policyCard?: string;
  policyCardInRealm: boolean;
  // Every card in the realm, except its config card and its policy card.
  cards: VisitorAccessCard[];
  // The paths the realm's routes serve, such as `/posts/:slug`.
  routes: string[];
  // Whether the walk stopped at `MAX_CARDS_WALKED`.
  truncated: boolean;
  // How many grants in the policy's other rules may admit a visitor who isn't
  // signed in on a condition this module can't judge. The cards they open are
  // not marked public above.
  unjudgedGrants: number;
}

// The cards to open, by id: to everyone, and to signed-in users only. Every
// card in neither list stays private. The home card is always opened to
// everyone.
export interface VisitorAccessChoice {
  public: string[];
  signedIn: string[];
}

export type VisitorAccessProposal =
  | { rules: VisitorAccessRule[] }
  | { refused: string };

type Audience = 'public' | 'signed-in';

interface IndexRow {
  url: URL;
  kind: 'instance' | 'file';
  // Every type key in its adoption chain.
  types: string[];
  // Its deps on both index channels: what its index visit read, and what its
  // prerendered HTML needs. A link the card's template renders is recorded
  // only in the second. They include what the cards it links to need.
  deps: string[];
  // The cards a search in its templates returned when it was last rendered.
  searchResults: string[];
  // What its own relationships link to, as URLs.
  links: Set<string>;
  title: string | undefined;
  typeName: string | undefined;
}

export async function visitorAccess(
  realm: Realm,
  dbAdapter: DBAdapter,
): Promise<VisitorAccessReport> {
  let permissions = await fetchRealmPermissions(dbAdapter, new URL(realm.url));
  let everyoneCanRead = Boolean(permissions['*']?.includes('read'));
  let policyCard = (await realm.getRealmPolicy())?.card;
  let policyCardInRealm = isPolicyCardInRealm(realm, policyCard);
  let base = { everyoneCanRead, policyCard, policyCardInRealm };

  let home = await homePage(realm);
  if ('redirectTo' in home) {
    return {
      ...base,
      redirectTo: home.redirectTo,
      cards: [],
      routes: [],
      truncated: false,
      unjudgedGrants: 0,
    };
  }
  let homeCardId = home.cardId;
  let rows = await indexRows(realm, dbAdapter);
  let routes = await routeSeeds(realm);
  let policy = policyCardInRealm
    ? await policyMatchers(realm, policyCard!)
    : { wizard: [], others: [], unjudgedGrants: 0 };

  let { cards: reached, truncated } = await reach(realm, rows, [
    { id: homeCardId, by: 'home' },
    ...[...routes.cardIds, ...routeServedCards(realm, rows, routes)].map(
      (id) => ({ id, by: 'route' as const }),
    ),
  ]);
  let excerpts = await cardExcerpts(realm, dbAdapter, reached);

  let cards = cardRows(realm, rows, policyCard).map((row) => {
    let id = row.url.href;
    let local = cardLocalPath(realm, id);
    let openedByOtherRule = opens(policy.others, row, local);
    let reachedBy = reached.get(id);
    let excerpt = excerpts.get(id);
    return {
      id,
      ...(row.title ? { title: row.title } : {}),
      ...(row.typeName ? { typeName: row.typeName } : {}),
      ...(reachedBy ? { reachedBy } : {}),
      ...(excerpt ? { excerpt } : {}),
      isPublic:
        everyoneCanRead ||
        openedByOtherRule ||
        opens(policy.wizard, row, local),
      openedByOtherRule,
    };
  });

  return {
    ...base,
    homeCardId,
    cards,
    routes: routes.paths,
    truncated,
    unjudgedGrants: policy.unjudgedGrants,
  };
}

// The rules that open exactly the chosen cards, with the files and code each
// needs, or why there are none. With nothing chosen, they open the home card
// alone.
export async function proposeVisitorAccess(
  realm: Realm,
  dbAdapter: DBAdapter,
  choice: VisitorAccessChoice,
): Promise<VisitorAccessProposal> {
  let home = await homePage(realm);
  if ('redirectTo' in home) {
    return {
      refused: `This workspace's home page redirects to ${home.redirectTo}, so there is no home page to make public.`,
    };
  }
  let rows = await indexRows(realm, dbAdapter);
  let cards = cardRows(realm, rows, (await realm.getRealmPolicy())?.card);
  let known = new Set(cards.map(({ url }) => url.href));
  let chosen: Record<Audience, Set<string>> = {
    public: new Set([home.cardId, ...choice.public]),
    'signed-in': new Set(choice.signedIn),
  };
  for (let id of chosen.public) {
    chosen['signed-in'].delete(id);
  }
  let unknown = [...chosen.public, ...chosen['signed-in']].find(
    (id) => !known.has(id),
  );
  if (unknown) {
    return {
      refused: `${unknown} is not a card in this workspace. Reload the list of cards and choose again.`,
    };
  }

  let rules = await rulesFor(realm, rows, chosen, await routeSeeds(realm));

  // The rules are judged as the realm judges a read, so a card whose file the
  // rules failed to name, or named too widely, stops the save.
  let opened = matchersOf(rules);
  for (let row of cards) {
    let id = row.url.href;
    let local = cardLocalPath(realm, id);
    let isPublic = opens(opened.public, row, local);
    let isOpen = isPublic || opens(opened['signed-in'], row, local);
    if (
      isPublic !== chosen.public.has(id) ||
      isOpen !== (chosen.public.has(id) || chosen['signed-in'].has(id))
    ) {
      return {
        refused: `${id} can't be shown or hidden exactly as chosen, so nothing was changed.`,
      };
    }
  }
  return { rules };
}

function isPolicyCardInRealm(
  realm: Realm,
  policyCard: string | undefined,
): boolean {
  return policyCard ? realm.paths.inRealm(new URL(policyCard)) : false;
}

// Every card and file the realm's index holds, keyed by URL. A card is keyed
// by its id, without `.json`, as links name it.
async function indexRows(
  realm: Realm,
  dbAdapter: DBAdapter,
): Promise<Map<string, IndexRow>> {
  let result = (await query(dbAdapter, [
    `SELECT i.url, i.type, i.types, i.deps, ph.deps AS render_deps,`,
    `ph.diagnostics->'templateSearchResults' AS search_results,`,
    `i.pristine_doc->'relationships' AS relationships,`,
    `i.search_doc->>'cardTitle' AS title,`,
    `i.search_doc->>'_cardType' AS type_name`,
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
    search_results: string[] | string | null;
    relationships: Record<string, unknown> | null;
    title: string | null;
    type_name: string | null;
  }[];
  let rows = new Map<string, IndexRow>();
  for (let row of result) {
    let url: URL;
    try {
      url = realm.virtualNetwork.toURL(row.url);
    } catch {
      continue;
    }
    let key =
      row.type === 'instance' ? url.href.replace(/\.json$/, '') : url.href;
    rows.set(key, {
      url: new URL(key),
      kind: row.type,
      types: jsonList(row.types),
      deps: [...new Set([...jsonList(row.deps), ...jsonList(row.render_deps)])],
      searchResults: jsonList(row.search_results),
      links: linksOf(realm, key, row.relationships),
      title: row.title ?? undefined,
      typeName: row.type_name ?? undefined,
    });
  }
  return rows;
}

// What a stored card's relationships link to, as URLs.
function linksOf(
  realm: Realm,
  id: string,
  relationships: Record<string, unknown> | null,
): Set<string> {
  let links = new Set<string>();
  for (let relationship of Object.values(relationships ?? {}).flat()) {
    let self = (
      relationship as { links?: { self?: string | null } } | null | undefined
    )?.links?.self;
    let url = self ? resolved(realm, self, id) : undefined;
    if (url) {
      links.add(url.href);
    }
  }
  return links;
}

// A reference as a URL, resolved against the card that holds it when it is
// relative.
function resolved(realm: Realm, ref: string, from: string): URL | undefined {
  try {
    return /^\.{0,2}\//.test(ref)
      ? new URL(ref, from)
      : realm.virtualNetwork.toURL(ref);
  } catch {
    return undefined;
  }
}

// The cards an owner chooses among, in order of their ids. No grant opens the
// realm's config card or its policy card, so they are left out.
function cardRows(
  realm: Realm,
  rows: Map<string, IndexRow>,
  policyCard: string | undefined,
): IndexRow[] {
  return [...rows.values()]
    .filter(
      (row) =>
        row.kind === 'instance' &&
        cardLocalPath(realm, row.url.href) !== 'realm.json' &&
        row.url.href !== policyCard?.replace(/\.json$/, ''),
    )
    .sort((a, b) => a.url.href.localeCompare(b.url.href));
}

// The start of each reached card's own text, by card id.
async function cardExcerpts(
  realm: Realm,
  dbAdapter: DBAdapter,
  reached: Map<string, VisitorCardReach>,
): Promise<Map<string, string>> {
  let result = (await query(dbAdapter, [
    `SELECT url, search_doc FROM boxel_index WHERE realm_url =`,
    param(realm.url),
    `AND type = 'instance' AND is_deleted IS NOT TRUE`,
  ])) as { url: string; search_doc: Record<string, unknown> | null }[];
  let excerpts = new Map<string, string>();
  for (let { url, search_doc: doc } of result) {
    let id: string;
    try {
      id = realm.virtualNetwork.toURL(url).href.replace(/\.json$/, '');
    } catch {
      continue;
    }
    if (doc && reached.has(id)) {
      excerpts.set(id, excerptOf(doc));
    }
  }
  return excerpts;
}

// The text in a card's search doc, without what the card's title already says
// and without the cards it links to, which the search doc holds as objects
// with an `id`.
function excerptOf(doc: Record<string, unknown>): string {
  let parts: string[] = [];
  let title = doc.cardTitle;
  let visit = (value: unknown) => {
    if (typeof value === 'string') {
      if (value.trim() && value !== title) {
        parts.push(value.trim());
      }
    } else if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (value && typeof value === 'object' && !('id' in value)) {
      Object.values(value).forEach(visit);
    }
  };
  for (let [key, value] of Object.entries(doc)) {
    if (key !== 'id' && !key.startsWith('_')) {
      visit(value);
    }
  }
  return [...new Set(parts)]
    .join(' ')
    .replace(/\s+/g, ' ')
    .slice(0, MAX_EXCERPT_CHARS);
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
  // The full path of each route that serves a card.
  paths: string[];
  // Cards a fixed route serves.
  cardIds: string[];
  // Types a field-match route serves cards of.
  typeKeys: string[];
  // Folders a card id route serves cards from, by the literal part of its
  // card id pattern.
  folders: string[];
}

// What the realm's routes serve, so that every page of the site is listed as
// reached, not only the pages the home card links to. A route's status page
// cards are included, since a visitor is shown them.
async function routeSeeds(realm: Realm): Promise<RouteSeeds> {
  let seeds: RouteSeeds = { paths: [], cardIds: [], typeKeys: [], folders: [] };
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
      if (route.kind !== 'redirect') {
        seeds.paths.push(route.fullPath);
      }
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
        // which says nothing about any one of them.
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
// route serves. The walk starts from them as it does from the home card.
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

// A grant that opens cards: the type key of its rule, the path limits of its
// rule and of the grant itself.
interface CardMatcher {
  key: string;
  paths: PathSpecifier[];
}

// Whether any of the grants opens the card stored at `local`, judged as the
// realm judges a read: a rule covers a card whose adoption chain holds the
// rule's type and whose stored path the rule's paths cover.
function opens(matchers: CardMatcher[], row: IndexRow, local: string): boolean {
  return matchers.some(
    ({ key, paths }) =>
      row.types.includes(key) &&
      paths.every((specifier) =>
        pathSpecifierMatches(specifier, local, 'file'),
      ),
  );
}

// What the rules the wizard proposes open, by audience.
function matchersOf(
  rules: VisitorAccessRule[],
): Record<Audience, CardMatcher[]> {
  let result: Record<Audience, CardMatcher[]> = { public: [], 'signed-in': [] };
  for (let { targetType, paths, grants } of rules) {
    let specifier = specifierOf(paths);
    if (!specifier) {
      continue;
    }
    for (let { where } of grants) {
      result[where === ANONYMOUS_VISITOR ? 'public' : 'signed-in'].push({
        key: `${targetType.module}/${targetType.name}`,
        paths: [specifier],
      });
    }
  }
  return result;
}

interface PolicyMatchers {
  // What the wizard's own rules open to a visitor who isn't signed in.
  wizard: CardMatcher[];
  // What the policy's other rules open to one.
  others: CardMatcher[];
  unjudgedGrants: number;
}

// The policy's grants that may show a card to a visitor who isn't signed in:
// `read` and `query`, which send the card, and `readSource`, which sends its
// file. A grant admits such a visitor only when its condition names
// `"anonymous"`, so one with no condition is left out. One with exactly the
// wizard's condition opens what its rule names. One whose condition names a
// visitor who isn't signed in some other way, such as with other terms beside
// it, can't be judged here, and is only counted.
async function policyMatchers(
  realm: Realm,
  policyCard: string,
): Promise<PolicyMatchers> {
  let result: PolicyMatchers = { wizard: [], others: [], unjudgedGrants: 0 };
  let stored = await realm.realmIndexQueryEngine.instanceSource(
    new URL(policyCard),
  );
  let rules = (stored?.instance?.attributes as { rules?: unknown } | undefined)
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
        result[source === VISITOR_RULE_SOURCE ? 'wizard' : 'others'].push({
          key,
          paths: [rulePaths, ownPaths],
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

// The cards in this realm a visitor could reach from the seeds, by id, each
// with how the walk first came to it. A card's deps (both index channels, see
// `IndexRow`) name the cards it links to. A search on the card names more:
// one its template runs, which its last render recorded, and one a
// query-backed field runs, which a read of the card answers.
async function reach(
  realm: Realm,
  rows: Map<string, IndexRow>,
  seeds: { id: string; by: VisitorCardReach }[],
): Promise<{ cards: Map<string, VisitorCardReach>; truncated: boolean }> {
  let cards = new Map<string, VisitorCardReach>();
  let queue = seeds.filter(({ id }) => rows.get(id)?.kind === 'instance');
  for (let next = 0; next < queue.length; next++) {
    let { id, by } = queue[next];
    if (cards.has(id)) {
      continue;
    }
    if (cards.size >= MAX_CARDS_WALKED) {
      return { cards, truncated: true };
    }
    cards.set(id, by);
    let row = rows.get(id)!;
    let found = new Set(await searchedCards(realm, rows, row));
    for (let target of depRows(realm, rows, row)) {
      let targetId = target.url.href;
      if (target.kind === 'instance' && !found.has(targetId)) {
        queue.push({ id: targetId, by: 'link' });
      }
    }
    for (let targetId of found) {
      queue.push({ id: targetId, by: 'search' });
    }
  }
  return { cards, truncated: false };
}

// The ids of the cards in this realm that a search on the card returns: the
// searches in its templates, and those of its query-backed fields.
async function searchedCards(
  realm: Realm,
  rows: Map<string, IndexRow>,
  row: IndexRow,
): Promise<string[]> {
  let targets = await queryFieldTargets(realm, rows, row.url.href);
  for (let ref of row.searchResults) {
    let url = depURL(realm, ref);
    let target = url ? rowFor(rows, url) : undefined;
    if (target?.kind === 'instance') {
      targets.push(target);
    }
  }
  return targets.map(({ url }) => url.href);
}

// The cards and files in this realm that a row's deps name.
function depRows(
  realm: Realm,
  rows: Map<string, IndexRow>,
  row: IndexRow,
): IndexRow[] {
  return row.deps.flatMap((dep) => {
    let url = depURL(realm, dep);
    let target = url ? rowFor(rows, url) : undefined;
    return target && target !== row ? [target] : [];
  });
}

// The cards in this realm that the query-backed fields of the card `id` name,
// as a read of the card answers them. The read sends them with the card, but
// no index dep records them, because they change whenever the query's
// matches do. Only the read's own card has its query-backed fields answered:
// a card linked into the read is sent without them.
async function queryFieldTargets(
  realm: Realm,
  rows: Map<string, IndexRow>,
  id: string,
): Promise<IndexRow[]> {
  let result = await realm.realmIndexQueryEngine.cardDocument(new URL(id), {
    loadLinks: true,
    resolveLinksOnly: true,
  });
  if (result?.type !== 'doc') {
    return [];
  }
  let targets: IndexRow[] = [];
  for (let relationship of Object.values(result.doc.data.relationships ?? {})) {
    let { links, data } = relationship as {
      links?: { search?: string | null };
      data?: { id?: string } | { id?: string }[] | null;
    };
    // A query-backed field is the one whose relationship names its search.
    if (!links?.search || !data) {
      continue;
    }
    for (let { id: target } of Array.isArray(data) ? data : [data]) {
      // The document names a card in this realm relative to `id`.
      let url = target ? resolved(realm, target, id) : undefined;
      let row = url && realm.paths.inRealm(url) ? rowFor(rows, url) : undefined;
      if (row?.kind === 'instance') {
        targets.push(row);
      }
    }
  }
  return targets;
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

function cardLocalPath(realm: Realm, id: string): string {
  return `${realm.paths.local(new URL(id))}.json`;
}

// The rules that open the chosen cards to their audience, in at most four
// rules for each: `read` on the cards, `query` on those a visitor's own search
// must find, and `readSource` on the code and the other files they need.
async function rulesFor(
  realm: Realm,
  rows: Map<string, IndexRow>,
  chosen: Record<Audience, Set<string>>,
  routes: RouteSeeds,
): Promise<VisitorAccessRule[]> {
  let open = new Set([...chosen.public, ...chosen['signed-in']]);

  // A search runs only under a `query` grant. A field-match route finds its
  // card with one, and so do the searches on a page.
  let searched = new Set<string>();
  for (let id of open) {
    let row = rows.get(id)!;
    if (routes.typeKeys.some((key) => row.types.includes(key))) {
      searched.add(id);
    }
    for (let target of await searchedCards(realm, rows, row)) {
      searched.add(target);
    }
  }

  let rules: VisitorAccessRule[] = [];
  let publicPaths = new Set<string>();
  for (let audience of ['public', 'signed-in'] as const) {
    let add = (
      targetType: VisitorAccessRule['targetType'],
      operation: 'read' | 'query' | 'readSource',
      locals: string[],
    ) => {
      let paths = [...new Set(locals)].map(exactPath).sort();
      if (paths.length > 0) {
        rules.push({
          targetType,
          paths,
          grants:
            audience === 'public'
              ? [{ operation, where: ANONYMOUS_VISITOR }, { operation }]
              : [{ operation }],
          source: VISITOR_RULE_SOURCE,
        });
      }
    };
    let ids = [...chosen[audience]];
    let local = (id: string) => cardLocalPath(realm, id);
    add(CARD_DEF, 'read', ids.map(local));
    add(CARD_DEF, 'query', ids.filter((id) => searched.has(id)).map(local));

    // What everyone may load isn't repeated for signed-in users.
    let notPublic = (path: string) => !publicPaths.has(path);
    let needed = ids.map((id) => rows.get(id)!);
    let modules = needed
      .flatMap((row) => modulesOf(realm, row))
      .filter(notPublic);
    let files = needed
      .flatMap((row) => filesOf(realm, rows, row, open))
      .filter(notPublic);
    add(TS_FILE_DEF, 'readSource', modules);
    add(FILE_DEF, 'readSource', files);
    if (audience === 'public') {
      publicPaths = new Set([...modules, ...files]);
    }
  }
  return rules;
}

// The stored modules in this realm that rendering the card loads, by their
// path in the realm. The home page check (`cardModules`) reads the same deps.
function modulesOf(realm: Realm, row: IndexRow): string[] {
  return row.deps.flatMap((dep) => {
    let url = depURL(realm, dep);
    return url && isModule(realm, url) ? [modulePath(realm, url)] : [];
  });
}

// The files that aren't modules, such as images, that the card shows, by their
// path in the realm. A card's deps include the files of the cards it links to,
// so a file that a card nobody opened needs is left out, unless the card links
// to it itself.
function filesOf(
  realm: Realm,
  rows: Map<string, IndexRow>,
  row: IndexRow,
  open: Set<string>,
): string[] {
  let targets = depRows(realm, rows, row);
  let isFile = (target: IndexRow) =>
    target.kind === 'file' && !isModule(realm, target.url);
  let hidden = new Set(
    targets
      .filter(({ kind, url }) => kind === 'instance' && !open.has(url.href))
      .flatMap((card) => depRows(realm, rows, card))
      .filter(isFile),
  );
  return targets
    .filter(isFile)
    .filter((file) => row.links.has(file.url.href) || !hidden.has(file))
    .map((file) => realm.paths.local(file.url));
}

// The path a rule names one stored file by. A rule's path is decoded as a URL's
// is, and reserves `*` and `:`, so those and `%` are escaped (see
// `path-specifier.ts`).
function exactPath(local: string): string {
  return local.replace(/%/g, '%25').replace(/\*/g, '%2A').replace(/:/g, '%3A');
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
