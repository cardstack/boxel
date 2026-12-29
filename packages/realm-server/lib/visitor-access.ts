import { existsSync } from 'fs';
import { join } from 'path';
import type { DBAdapter, Realm } from '@cardstack/runtime-common';
import {
  codeRefWithAbsoluteIdentifier,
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
  rri,
  type HostRoute,
  type PathSpecifier,
} from '@cardstack/runtime-common';
import {
  ANONYMOUS_VISITOR,
  isVisitorRule,
  predicateSource,
  VISITOR_RULE_SOURCE,
  type VisitorAccessRule,
} from '@cardstack/runtime-common/visitor-rules';
import { homePage } from './anonymous-home-page.ts';
import { realmHoldsExtensionlessSourceModule } from './realm-routing.ts';

// What the Host URLs wizard needs to put a realm's site on the web: which
// cards its button makes public (`visitorAccess`), and the policy rules that
// make exactly those cards public (`proposeVisitorAccess`).
//
// The button makes the home card public and every card a visitor comes to from
// it, except a card the policy already has a rule for. That rule is someone's
// decision about who may see the card, such as signed-in users only, so the
// wizard leaves the card as the rule has it, whatever the rule allows. The
// home card is public even then: a realm served at a host URL must let
// visitors who aren't signed in read its home card and load that card's code
// (ADR 033 §1.6). Every other card stays private.
//
// A rule names each card by its own file, never by a folder: a folder includes
// its subfolders, and a type its subtypes (ADR 038 §1.1), so either would also
// open cards the wizard never listed, and cards added later. A new card
// therefore stays hidden until a rule names it too.
//
// A rule the wizard wrote is known by its mark and its form (`isVisitorRule`).
// Every other rule is someone else's.
//
// This module only proposes rules. It writes nothing: the wizard writes the
// rules through the realm, as any other change to the policy card is written,
// and the realm decides every read by them as it decides any other.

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

// How many cards the walk from the home card visits at most. A card past this
// limit stays private.
const MAX_CARDS_WALKED = 500;

export interface VisitorAccessCard {
  id: string;
  title?: string;
  typeName?: string;
  // What the card is once the wizard's rules are written: public, left to the
  // policy rule that covers it, or private.
  access: 'public' | 'policy' | 'private';
  // Whether a visitor who isn't signed in may see the card now.
  isPublic: boolean;
}

export interface VisitorAccessReport {
  homeCardId?: string;
  // Set when a routing rule redirects `/`: the realm then serves no home card,
  // and there is nothing to make public.
  redirectTo?: string;
  // Whether the realm's permissions let everyone read the whole realm.
  everyoneCanRead: boolean;
  // The policy card the realm's pointer names, when it names one, and whether
  // that card is stored in this realm. The wizard changes only a policy card
  // in this realm, since one in another realm can govern other realms too, so
  // for one elsewhere the report lists no cards.
  policyCard?: string;
  policyCardInRealm: boolean;
  // Every card in the realm, except its config card and its policy card.
  cards: VisitorAccessCard[];
  // The files other than code, such as images, that the wizard's rules make
  // public because a public card shows them, by their path in the realm.
  files: string[];
  // Whether the site leads to more cards than the walk visited, or a page's
  // search returned more than its render recorded.
  truncated: boolean;
  // Whether a page of the site hasn't been rendered since it last changed.
  // What a page shows is known only from its render, so a card the site leads
  // to may be missing until then.
  isRendering: boolean;
  // Whether the policy already holds exactly the wizard's rules, so there is
  // nothing to save. False for rules the site has outgrown, such as after the
  // home card links to one more card, and for ones that open a folder.
  isSaved: boolean;
}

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
  // Whether those searches returned more cards than the render recorded.
  searchTruncated: boolean;
  // Whether it is still to be rendered since it was last indexed.
  isRendering: boolean;
  // What its own relationships link to, as URLs.
  links: Set<string>;
  title: string | undefined;
  typeName: string | undefined;
}

export async function visitorAccess(
  realm: Realm,
  dbAdapter: DBAdapter,
): Promise<VisitorAccessReport | { refused: string }> {
  let permissions = await fetchRealmPermissions(dbAdapter, new URL(realm.url));
  let everyoneCanRead = Boolean(permissions['*']?.includes('read'));
  let policyCard = (await realm.getRealmPolicy())?.card;
  let policyCardInRealm = isPolicyCardInRealm(realm, policyCard);
  let base = { everyoneCanRead, policyCard, policyCardInRealm };
  let nothing = {
    cards: [],
    files: [],
    truncated: false,
    isRendering: false,
    isSaved: false,
  };

  let home = await homePage(realm);
  if ('redirectTo' in home) {
    return { ...base, ...nothing, redirectTo: home.redirectTo };
  }
  if (policyCard && !policyCardInRealm) {
    return { ...base, ...nothing, homeCardId: home.cardId };
  }
  let plan = await planFor(realm, dbAdapter, home.cardId, policyCard);
  if ('refused' in plan) {
    return plan;
  }
  let { policy, publicIds } = plan;
  return {
    ...base,
    homeCardId: home.cardId,
    cards: plan.cards.map((row) => {
      let id = row.url.href;
      return {
        id,
        ...(row.title ? { title: row.title } : {}),
        ...(row.typeName ? { typeName: row.typeName } : {}),
        access: publicIds.has(id)
          ? 'public'
          : matches(realm, policy.covered, row)
            ? 'policy'
            : 'private',
        isPublic: everyoneCanRead || matches(realm, policy.opened, row),
      };
    }),
    files: plan.files,
    truncated: plan.truncated,
    isRendering: plan.isRendering,
    isSaved: !everyoneCanRead && sameRules(policy.wizardRules, plan.rules),
  };
}

// The rules that make the site's cards public, with the files and code they
// need, or why there are none. `publicIds` names the cards the caller was
// shown. When the wizard would now make other cards public, because a card or
// the policy changed since, there are none.
export async function proposeVisitorAccess(
  realm: Realm,
  dbAdapter: DBAdapter,
  publicIds: string[],
): Promise<{ rules: VisitorAccessRule[] } | { refused: string }> {
  let home = await homePage(realm);
  if ('redirectTo' in home) {
    return {
      refused: `This workspace's home page redirects to ${home.redirectTo}, so there is no home page to make public.`,
    };
  }
  let policyCard = (await realm.getRealmPolicy())?.card;
  if (policyCard && !isPolicyCardInRealm(realm, policyCard)) {
    return {
      refused: `This workspace's policy card, ${policyCard}, is stored in another workspace, so it can't be changed from here.`,
    };
  }
  let plan = await planFor(realm, dbAdapter, home.cardId, policyCard);
  if ('refused' in plan) {
    return plan;
  }
  let shown = new Set(publicIds);
  if (
    shown.size !== plan.publicIds.size ||
    [...shown].some((id) => !plan.publicIds.has(id))
  ) {
    return {
      refused:
        'The cards your site leads to have changed since they were listed.',
    };
  }

  // The rules are judged as the realm judges a read, so a card whose file the
  // rules failed to name, or named too widely, stops the save.
  let opened = await Promise.all(
    plan.rules.map((rule) => matcherOf(realm, rule, realm.url)),
  );
  let wrong = plan.cards.find(
    (row) => matches(realm, opened, row) !== plan.publicIds.has(row.url.href),
  );
  return wrong
    ? {
        refused: `No rules can make exactly these cards public, because of ${wrong.url.href}, so nothing was changed.`,
      }
    : { rules: plan.rules };
}

interface VisitorAccessPlan {
  // Every card the report lists.
  cards: IndexRow[];
  policy: StoredPolicy;
  publicIds: Set<string>;
  files: string[];
  truncated: boolean;
  isRendering: boolean;
  rules: VisitorAccessRule[];
}

// What the wizard's button would do to the realm as it is now.
async function planFor(
  realm: Realm,
  dbAdapter: DBAdapter,
  homeCardId: string,
  policyCard: string | undefined,
): Promise<VisitorAccessPlan | { refused: string }> {
  let policy = await storedPolicy(realm, policyCard);
  if (!policy) {
    return {
      refused: `The workspace's policy card, ${policyCard}, could not be read, so the cards it has rules for are unknown. Fix the card, then try again.`,
    };
  }
  let rows = await indexRows(realm, dbAdapter);
  let cards = cardRows(realm, rows, policyCard);
  if (!cards.some(({ url }) => url.href === homeCardId)) {
    return { refused: `The home page, ${homeCardId}, could not be read.` };
  }
  let site = await siteCards(realm, rows, cards, homeCardId, policy);
  let publicRows = cards.filter(({ url }) => site.publicIds.has(url.href));
  let files = [
    ...new Set(
      publicRows.flatMap((row) =>
        filesOf(realm, rows, row, site.publicIds, policy),
      ),
    ),
  ].sort();
  return {
    cards,
    policy,
    publicIds: site.publicIds,
    files,
    truncated: site.truncated,
    isRendering: site.isRendering,
    rules: rulesFor(realm, publicRows, site.searched, files),
  };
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
    `ph.diagnostics->'templateSearchResultsTruncated' AS search_truncated,`,
    // A card whose index entry failed isn't rendered until it is fixed, so it
    // isn't waited for.
    `(i.has_error IS NOT TRUE AND (ph.url IS NULL OR ph.generation < i.generation)) AS is_rendering,`,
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
    search_truncated: boolean | string | null;
    is_rendering: boolean | number | null;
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
      searchTruncated: String(row.search_truncated) === 'true',
      isRendering: Boolean(row.is_rendering),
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

// The cards the wizard lists, in order of their ids. No grant opens the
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

// What the realm's routes serve, so that every page of the site is walked, not
// only the pages the home card links to. A route's status page
// cards are included, since a visitor is shown them.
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

// The cards and files a rule names: those whose adoption chain holds one of
// its type's keys, stored where every one of its path limits allows. Without
// `keys`, the rule names any type.
interface Matcher {
  keys?: string[];
  paths: PathSpecifier[];
}

// Whether any of the matchers names the row, judged as the realm judges which
// rules govern a read.
function matches(realm: Realm, matchers: Matcher[], row: IndexRow): boolean {
  let local =
    row.kind === 'instance'
      ? cardLocalPath(realm, row.url.href)
      : realm.paths.local(row.url);
  return matchers.some(
    ({ keys, paths }) =>
      (!keys || keys.some((key) => row.types.includes(key))) &&
      paths.every((specifier) =>
        pathSpecifierMatches(specifier, local, 'file'),
      ),
  );
}

// What a rule names. A type or a path limit that can't be read is left out, so
// the matcher names more than the rule's author can have meant, never less.
// Relative modules resolve against `relativeTo`, the policy card.
async function matcherOf(
  realm: Realm,
  rule: { targetType?: unknown; paths?: unknown },
  relativeTo: string,
): Promise<Matcher> {
  let { module, name } = (rule.targetType ?? {}) as Record<string, unknown>;
  let keys =
    typeof module === 'string' && typeof name === 'string'
      ? await realm.realmIndexQueryEngine.typeKeysFor(
          codeRefWithAbsoluteIdentifier(
            { module: rri(module), name },
            new URL(relativeTo),
            undefined,
            realm.virtualNetwork,
          ),
        )
      : undefined;
  let paths = specifierOf(rule.paths);
  return { ...(keys ? { keys } : {}), paths: paths ? [paths] : [] };
}

interface StoredPolicy {
  // The rules the wizard wrote.
  wizardRules: VisitorAccessRule[];
  // What every other rule names, whatever the rule allows.
  covered: Matcher[];
  // What a visitor who isn't signed in may see under any of the rules, and
  // under the ones the wizard didn't write.
  opened: Matcher[];
  openedByOthers: Matcher[];
}

// The realm's policy as its card holds it, or undefined when the card can't be
// read. A realm that names no policy card has no rules.
//
// `opened` holds the grants that show a card to a visitor who isn't signed in:
// `read` and `query`, which send the card, and `readSource`, which sends its
// file, each with exactly the condition the wizard writes. A grant that admits
// such a visitor on some other condition isn't counted, since what it opens
// can't be told from here.
async function storedPolicy(
  realm: Realm,
  policyCard: string | undefined,
): Promise<StoredPolicy | undefined> {
  let policy: StoredPolicy = {
    wizardRules: [],
    covered: [],
    opened: [],
    openedByOthers: [],
  };
  if (!policyCard) {
    return policy;
  }
  let stored = await realm.realmIndexQueryEngine.instanceSource(
    new URL(policyCard),
  );
  let rules = (stored?.instance?.attributes as { rules?: unknown } | undefined)
    ?.rules;
  if (!stored?.instance || (rules != null && !Array.isArray(rules))) {
    return undefined;
  }
  for (let rule of (rules ?? []) as unknown[]) {
    if (!rule || typeof rule !== 'object') {
      continue;
    }
    let { targetType, paths, grants } = rule as Record<string, unknown>;
    let isWizards = isVisitorRule(rule);
    let matcher = await matcherOf(realm, { targetType, paths }, policyCard);
    let isReadable = Boolean(matcher.keys && matcher.paths.length);
    let namesPaths =
      matcher.paths.length > 0 && Array.isArray(paths) && paths.length > 0;
    if (isWizards) {
      policy.wizardRules.push(rule as VisitorAccessRule);
    } else if (matcher.keys || namesPaths) {
      // A rule still blank, with neither a type nor a path, says nothing yet.
      policy.covered.push(matcher);
    }
    for (let grant of Array.isArray(grants) ? grants : []) {
      let {
        operation,
        where,
        paths: grantPaths,
      } = (grant ?? {}) as Record<string, unknown>;
      let ownPaths = specifierOf(grantPaths);
      if (
        isReadable &&
        ownPaths &&
        (operation === 'read' ||
          operation === 'query' ||
          operation === 'readSource') &&
        predicateSource(where) === ANONYMOUS_VISITOR
      ) {
        let opened = { ...matcher, paths: [...matcher.paths, ownPaths] };
        policy.opened.push(opened);
        if (!isWizards) {
          policy.openedByOthers.push(opened);
        }
      }
    }
  }
  return policy;
}

// Whether two lists hold the same rules in the same order, however a grant's
// condition is stored.
function sameRules(a: VisitorAccessRule[], b: VisitorAccessRule[]): boolean {
  let written = (rules: VisitorAccessRule[]) =>
    JSON.stringify(
      rules.map(({ targetType: { module, name }, paths, grants }) => [
        module,
        name,
        paths,
        grants.map(({ operation, where }) => [
          operation,
          predicateSource(where) ?? null,
        ]),
      ]),
    );
  return written(a) === written(b);
}

// A path limit as written, or undefined when it can't be read.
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

// The cards the wizard makes public: the home card, and every card a visitor
// comes to from it or from a page a route serves, by links and by searches,
// except those a rule the wizard didn't write covers. The walk doesn't go on
// from such a card unless its rule lets everyone see it: what only a card
// visitors can't see leads to isn't on the site.
//
// `searched` holds the cards that a search on a page returns, which a
// visitor's own search must find.
async function siteCards(
  realm: Realm,
  rows: Map<string, IndexRow>,
  cards: IndexRow[],
  homeCardId: string,
  policy: StoredPolicy,
): Promise<{
  publicIds: Set<string>;
  searched: Set<string>;
  truncated: boolean;
  isRendering: boolean;
}> {
  let listed = new Set(cards.map(({ url }) => url.href));
  let isLeftToPolicy = (row: IndexRow) =>
    row.url.href !== homeCardId && matches(realm, policy.covered, row);
  let isHidden = (row: IndexRow) =>
    isLeftToPolicy(row) && !matches(realm, policy.openedByOthers, row);

  let routes = await routeSeeds(realm);
  let publicIds = new Set<string>();
  let searched = new Set(
    cards
      .filter(({ types }) => routes.typeKeys.some((key) => types.includes(key)))
      .map(({ url }) => url.href),
  );
  let truncated = false;
  let isRendering = false;
  let visited = new Set<string>();
  let queue = [
    homeCardId,
    ...routes.cardIds,
    ...routeServedCards(realm, rows, routes),
  ];
  for (let next = 0; next < queue.length; next++) {
    let id = queue[next];
    if (visited.has(id) || !listed.has(id)) {
      continue;
    }
    if (visited.size >= MAX_CARDS_WALKED) {
      truncated = true;
      break;
    }
    visited.add(id);
    let row = rows.get(id)!;
    if (isHidden(row)) {
      continue;
    }
    if (!isLeftToPolicy(row)) {
      publicIds.add(id);
    }
    truncated ||= row.searchTruncated;
    isRendering ||= row.isRendering;
    for (let found of await searchedCards(realm, rows, row)) {
      searched.add(found);
      queue.push(found);
    }
    for (let target of neededRows(realm, rows, row, isHidden)) {
      if (target.kind === 'instance') {
        queue.push(target.url.href);
      }
    }
  }
  return { publicIds, searched, truncated, isRendering };
}

// The cards and files a row's deps name, without those that only a hidden card
// needs. A card's deps include what the cards it links to need, so one it
// shows and a hidden one it links to needs too is kept only when the card
// links to it itself.
function neededRows(
  realm: Realm,
  rows: Map<string, IndexRow>,
  row: IndexRow,
  isHidden: (card: IndexRow) => boolean,
): IndexRow[] {
  let targets = depRows(realm, rows, row);
  let behindHidden = new Set(
    targets
      .filter((target) => target.kind === 'instance' && isHidden(target))
      .flatMap((card) => depRows(realm, rows, card)),
  );
  return targets.filter(
    (target) => row.links.has(target.url.href) || !behindHidden.has(target),
  );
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

// The rules that make the cards public, at most four: `read` on the cards,
// `query` on those a visitor's own search must find, and `readSource` on the
// code and the other files they need.
function rulesFor(
  realm: Realm,
  cards: IndexRow[],
  searched: Set<string>,
  files: string[],
): VisitorAccessRule[] {
  let local = (row: IndexRow) => cardLocalPath(realm, row.url.href);
  return (
    [
      [CARD_DEF, 'read', cards.map(local)],
      [
        CARD_DEF,
        'query',
        cards.filter(({ url }) => searched.has(url.href)).map(local),
      ],
      // The cards can't be shown without their code, so it is opened even when
      // another rule names it.
      [
        TS_FILE_DEF,
        'readSource',
        cards.flatMap((row) => modulesOf(realm, row)),
      ],
      [FILE_DEF, 'readSource', files],
    ] as const
  )
    .filter(([, , paths]) => paths.length > 0)
    .map(([targetType, operation, paths]) => ({
      targetType,
      paths: [...new Set(paths)].map(exactPath).sort(),
      grants: [{ operation, where: ANONYMOUS_VISITOR }, { operation }],
      source: VISITOR_RULE_SOURCE,
    }));
}

// The stored modules in this realm that rendering the card loads, by their
// path in the realm. The home page check (`cardModules`) reads the same deps.
function modulesOf(realm: Realm, row: IndexRow): string[] {
  return row.deps.flatMap((dep) => {
    let url = depURL(realm, dep);
    return url && isModule(realm, url) ? [modulePath(realm, url)] : [];
  });
}

// The files that aren't modules, such as images, that a public card shows, by
// their path in the realm: none that only a card visitors can't see needs, and
// none another rule covers.
function filesOf(
  realm: Realm,
  rows: Map<string, IndexRow>,
  row: IndexRow,
  publicIds: Set<string>,
  policy: StoredPolicy,
): string[] {
  return neededRows(realm, rows, row, ({ url }) => !publicIds.has(url.href))
    .filter(
      (target) =>
        target.kind === 'file' &&
        !isModule(realm, target.url) &&
        !matches(realm, policy.covered, target),
    )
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
