import { existsSync } from 'fs';
import { join } from 'path';
import type { DBAdapter, Realm } from '@cardstack/runtime-common';
import {
  addExplicitParens,
  codeRefFromInternalKey,
  codeRefWithAbsoluteIdentifier,
  executableExtensions,
  fetchRealmPermissions,
  hasExecutableExtension,
  param,
  parsePathSpecifier,
  pathSpecifierMatches,
  query,
  rri,
  separatedByCommas,
  type Expression,
  type PathSpecifier,
} from '@cardstack/runtime-common';
import {
  ANONYMOUS_VISITOR,
  isVisitorRule,
  VISITOR_RULE_SOURCE,
  type VisitorAccessRule,
} from '@cardstack/runtime-common/visitor-rules';
import { cardModules, homePage } from './anonymous-home-page.ts';

// What the Host URLs wizard needs to open a realm's home page to visitors who
// aren't signed in: the policy rules that make it public, and the cards it
// shows that would still be hidden, which the wizard warns about.
//
// The rules open the home card, the code it loads, and the images it links to
// itself. A realm served at a host URL must let visitors read its home card and
// load that card's code (ADR 033 §1.6). Every other card stays as the policy
// has it. Policy rules only ever add access (ADR 024), so a card the wizard
// opened to everyone could not be limited to signed-in users by a later rule.
//
// A rule names each file by its own path, never by a folder, which would also
// open what is added there later (ADR 038 §1.1).
//
// This module only proposes rules. It writes nothing: the wizard writes the
// rules through the realm, as any other change to the policy card is written.

// The types the wizard's rules are written on. The home card's rule is on the
// card's own type: one on `CardDef` would have the policy warn about the code of
// every other card in the realm (`policy-module-access.ts`). A module's source
// is matched on `TsFileDef`, which `GtsFileDef` descends from, and an image on
// `ImageDef`.
const CARD_DEF = { module: '@cardstack/base/card-api', name: 'CardDef' };
const IMAGE_DEF = { module: '@cardstack/base/card-api', name: 'ImageDef' };
const TS_FILE_DEF = {
  module: '@cardstack/base/ts-file-def',
  name: 'TsFileDef',
};

// The pages a realm has until someone gives it another home page. Both list
// every card in the realm with searches their templates run, which leave no
// trace on the card itself.
const DEFAULT_HOME_PAGES = [
  { module: '@cardstack/base/workspace', name: 'Workspace' },
  { module: '@cardstack/base/cards-grid', name: 'CardsGrid' },
];

// How many hidden cards the report names. Their count is always whole.
const MAX_NAMED_CARDS = 100;

export interface HiddenCard {
  id: string;
  title: string;
}

export interface VisitorAccessReport {
  // The policy card the realm's pointer names, when it names one, and whether
  // that card is stored in this realm. The wizard changes only a policy card
  // in this realm, since one in another realm can govern other realms too, so
  // for one elsewhere the report holds no cards and no rules.
  policyCard?: string;
  policyCardInRealm: boolean;
  // The cards and files in this realm that the home card links to or finds with
  // a query field, or every card for a default home page, that no policy rule
  // names. Visitors can't see them, and nobody has decided that they
  // shouldn't. Images are left out, as the rules open the linked ones. A card
  // that another template finds with a search of its own isn't known here.
  hiddenCards: HiddenCard[];
  hiddenCardCount: number;
  // The rules that make the home page public.
  homePageRules: VisitorAccessRule[];
}

export async function visitorAccess(
  realm: Realm,
  dbAdapter: DBAdapter,
): Promise<VisitorAccessReport | { refused: string }> {
  let policyCard = (await realm.getRealmPolicy())?.card;
  let policyCardInRealm = policyCard
    ? realm.paths.inRealm(new URL(policyCard))
    : false;
  let policy = { policyCard, policyCardInRealm };

  let home = await homePage(realm);
  // A realm whose root redirects serves no home card.
  if ('redirectTo' in home || (policyCard && !policyCardInRealm)) {
    return {
      ...policy,
      hiddenCards: [],
      hiddenCardCount: 0,
      homePageRules: [],
    };
  }
  let rules = policyCard ? await storedRules(realm, policyCard) : [];
  if (!rules) {
    return {
      refused: `The workspace's policy card, ${policyCard}, could not be read. Fix the card, then try again.`,
    };
  }
  let card = await realm.realmIndexQueryEngine.instance(new URL(home.cardId));
  if (!card) {
    return { refused: `The home page, ${home.cardId}, could not be read.` };
  }

  let named = await matchersOf(realm, rules, policyCard);
  let namedByOthers = await matchersOf(
    realm,
    rules.filter((rule) => !isVisitorRule(rule)),
    policyCard,
  );
  let imageKeys = await realm.realmIndexQueryEngine.typeKeysFor({
    module: rri(IMAGE_DEF.module),
    name: IMAGE_DEF.name,
  });
  let isImage = ({ types }: CardRow) =>
    imageKeys.some((key) => types.includes(key));
  let linked = await linkedRows(
    realm,
    dbAdapter,
    linksOf(realm, home.cardId, card.instance?.relationships),
  );
  let permissions = await fetchRealmPermissions(dbAdapter, new URL(realm.url));
  let everyoneCanRead = Boolean(permissions['*']?.includes('read'));
  let hidden = everyoneCanRead
    ? []
    : [
        ...linked,
        ...(await foundRows(realm, dbAdapter, home.cardId, card.types ?? [])),
      ].filter(
        (row, i, rows) =>
          !isImage(row) &&
          !matches(named, row) &&
          // Nobody means these for visitors, and no rule can open the last two.
          ![home.cardId, policyCard, `${realm.url}realm`].includes(row.id) &&
          rows.findIndex(({ path }) => path === row.path) === i,
      );

  return {
    ...policy,
    hiddenCards: hidden
      .slice(0, MAX_NAMED_CARDS)
      .map(({ id, title }) => ({ id, title })),
    hiddenCardCount: hidden.length,
    homePageRules: rulesFor({
      homeType: codeRefFromInternalKey(card.types?.[0]) ?? CARD_DEF,
      homeCard: `${realm.paths.local(new URL(home.cardId))}.json`,
      modules: (await cardModules(realm, home.cardId)).map((url) =>
        modulePath(realm, new URL(url)),
      ),
      // An image another rule names is left to that rule.
      images: linked
        .filter((row) => isImage(row) && !matches(namedByOthers, row))
        .map(({ path }) => path),
    }),
  };
}

// The rules of the realm's policy as its card holds them, or undefined when the
// card can't be read.
async function storedRules(
  realm: Realm,
  policyCard: string,
): Promise<object[] | undefined> {
  let stored = await realm.realmIndexQueryEngine.instanceSource(
    new URL(policyCard),
  );
  if (!stored?.instance) {
    return undefined;
  }
  let rules = stored.instance.attributes?.rules ?? [];
  return Array.isArray(rules)
    ? rules.filter((rule) => rule && typeof rule === 'object')
    : undefined;
}

// The cards the home page shows because a search finds them: every card in the
// realm for a default home page, and otherwise what its query fields find.
async function foundRows(
  realm: Realm,
  dbAdapter: DBAdapter,
  homeCard: string,
  homeTypes: string[],
): Promise<CardRow[]> {
  let defaultKeys = await Promise.all(
    DEFAULT_HOME_PAGES.map(({ module, name }) =>
      realm.realmIndexQueryEngine.typeKeysFor({ module: rri(module), name }),
    ),
  );
  if (defaultKeys.flat().some((key) => homeTypes.includes(key))) {
    let rows = await indexRows(dbAdapter, realm, [`AND type = 'instance'`]);
    return rows.map((row) => cardRow(realm, row));
  }
  let found = await realm.realmIndexQueryEngine.cardDocument(
    new URL(homeCard),
    { loadLinks: true, resolveLinksOnly: true },
  );
  if (found?.type !== 'doc') {
    return [];
  }
  let ids = Object.values(found.doc.data.relationships ?? {})
    .flat()
    .filter((relationship) => relationship?.links?.search)
    .flatMap((relationship) => relationship.data ?? [])
    .flatMap((data) => ('id' in data && data.id ? [data.id] : []));
  return await linkedRows(realm, dbAdapter, urlsInRealm(realm, homeCard, ids));
}

// The URLs in this realm that a card's own relationships link to. A
// query-backed field links to nothing itself: its search finds its cards
// (`foundRows`).
function linksOf(
  realm: Realm,
  id: string,
  relationships: object | undefined,
): URL[] {
  let references = Object.values(relationships ?? {})
    .flat()
    .flatMap((relationship) => {
      let { self, search } = (relationship?.links ?? {}) as {
        self?: string | null;
        search?: string | null;
      };
      return self && !search ? [self] : [];
    });
  return urlsInRealm(realm, id, references);
}

// What a card's references name in this realm, other than the card itself.
function urlsInRealm(realm: Realm, id: string, references: string[]): URL[] {
  let links = new Map<string, URL>();
  for (let reference of references) {
    let url: URL;
    try {
      url = /^\.{0,2}\//.test(reference)
        ? new URL(reference, id)
        : realm.virtualNetwork.toURL(reference);
    } catch {
      continue;
    }
    if (url.href !== id && realm.paths.inRealm(url)) {
      links.set(url.href, url);
    }
  }
  return [...links.values()];
}

interface CardRow extends HiddenCard {
  // The path of its stored file in the realm.
  path: string;
  // Every type key in its adoption chain.
  types: string[];
}

// What the index holds for each link. A link to nothing is left out.
async function linkedRows(
  realm: Realm,
  dbAdapter: DBAdapter,
  links: URL[],
): Promise<CardRow[]> {
  if (links.length === 0) {
    return [];
  }
  let hrefs = addExplicitParens(
    separatedByCommas(links.map(({ href }): Expression => [param(href)])),
  ) as Expression;
  let rows = await indexRows(dbAdapter, realm, [
    `AND type IN ('instance', 'file') AND (url IN`,
    ...hrefs,
    `OR file_alias IN`,
    ...hrefs,
    `)`,
  ]);
  return links.flatMap((link) => {
    // A card's `.json` file has a row of its own beside the card's.
    let found = rows.filter(
      ({ url, file_alias }) => url === link.href || file_alias === link.href,
    );
    let row = found.find(({ type }) => type === 'instance') ?? found[0];
    if (!row) {
      return [];
    }
    return [{ ...cardRow(realm, row), id: link.href }];
  });
}

interface IndexRow {
  url: string;
  file_alias: string | null;
  type: 'instance' | 'file';
  types: string[] | null;
  title: string | null;
}

async function indexRows(
  dbAdapter: DBAdapter,
  realm: Realm,
  condition: Expression,
): Promise<IndexRow[]> {
  return (await query(dbAdapter, [
    `SELECT url, file_alias, type, types, search_doc->>'cardTitle' AS title`,
    `FROM boxel_index WHERE realm_url =`,
    param(realm.url),
    `AND is_deleted IS NOT TRUE`,
    ...condition,
    `ORDER BY url`,
  ])) as unknown as IndexRow[];
}

function cardRow(realm: Realm, { url, types, title }: IndexRow): CardRow {
  let path = realm.paths.local(realm.virtualNetwork.toURL(url));
  return {
    id: url.replace(/\.json$/, ''),
    title: title || path,
    path,
    types: types ?? [],
  };
}

// The cards and files a rule names: those whose adoption chain holds one of
// its type's keys, stored where its path limit allows. Without `keys` or
// `paths`, the rule names any type or any path.
interface Matcher {
  keys?: string[];
  paths?: PathSpecifier;
}

function matches(matchers: Matcher[], { types, path }: CardRow): boolean {
  return matchers.some(
    ({ keys, paths }) =>
      (!keys || keys.some((key) => types.includes(key))) &&
      (!paths || pathSpecifierMatches(paths, path, 'file')),
  );
}

// What the rules name, whatever they allow. A type or a path limit that can't
// be read is left out, so a matcher names more than the rule's author can have
// meant, never less. A rule still blank, with neither a type nor a path, names
// nothing yet. Relative modules resolve against the policy card.
async function matchersOf(
  realm: Realm,
  rules: { targetType?: unknown; paths?: unknown }[],
  policyCard: string | undefined,
): Promise<Matcher[]> {
  let matchers: Matcher[] = [];
  for (let { targetType, paths } of rules) {
    let { module, name } = (targetType ?? {}) as Record<string, unknown>;
    let keys =
      typeof module === 'string' && typeof name === 'string'
        ? await realm.realmIndexQueryEngine.typeKeysFor(
            codeRefWithAbsoluteIdentifier(
              { module: rri(module), name },
              new URL(policyCard ?? realm.url),
              undefined,
              realm.virtualNetwork,
            ),
          )
        : undefined;
    let hasPaths = Array.isArray(paths) && paths.length > 0;
    if (keys || hasPaths) {
      matchers.push({ keys, paths: hasPaths ? specifierOf(paths) : undefined });
    }
  }
  return matchers;
}

// A path limit as written, or undefined when it can't be read.
function specifierOf(paths: unknown): PathSpecifier | undefined {
  if (!Array.isArray(paths) || !paths.every((p) => typeof p === 'string')) {
    return undefined;
  }
  let parsed = parsePathSpecifier(paths);
  return parsed.ok ? parsed.specifier : undefined;
}

// The rules that make the home page public: `read` on its card, and
// `readSource` on its code and its images.
function rulesFor({
  homeType,
  homeCard,
  modules,
  images,
}: {
  homeType: VisitorAccessRule['targetType'];
  homeCard: string;
  modules: string[];
  images: string[];
}): VisitorAccessRule[] {
  return (
    [
      [homeType, 'read', [homeCard]],
      // The card can't be shown without its code, so the code is opened even
      // when another rule names it.
      [TS_FILE_DEF, 'readSource', modules],
      [IMAGE_DEF, 'readSource', images],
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
