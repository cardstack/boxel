import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename, join } from 'path';
import { dirSync } from 'tmp';
import {
  SupportedMimeType,
  rri,
  type QueuePublisher,
  type QueueRunner,
  type Realm,
  type RealmPermissions,
} from '@cardstack/runtime-common';
import { CLIENT_IP_HEADER } from '@cardstack/runtime-common/anonymous-access';
import type { PgAdapter } from '@cardstack/postgres';
import { resetCatalogRealms } from '../handlers/handle-fetch-catalog-realms.ts';
import {
  anonymousStatus,
  checkAnonymousHomePage,
} from '../lib/anonymous-home-page.ts';
import {
  ANONYMOUS_VISITOR,
  TS_FILE_DEF,
  VISITOR_RULE_SOURCE,
  visitorAccess,
  type VisitorAccessFoundType,
  type VisitorAccessRule,
} from '../lib/visitor-access.ts';
import { visitorHostRouteLookups } from '../lib/host-route-lookups.ts';
import type { RealmHttpServer as Server } from '../server.ts';
import {
  closeServer,
  createJWT,
  createVirtualNetwork,
  matrixURL,
  realmConfigCardJSON,
  runTestRealmServerWithRealms,
  setupDB,
  setupTestDatabaseTemplate,
} from './helpers/index.ts';
import { setupCatalogTestSubset } from './helpers/catalog-test-subset.ts';
import {
  prerenderedHtmlRowFor,
  settlePrerenderHtmlJobs,
} from './helpers/indexing.ts';
import { installRealmServerAssertOwnRealmServerBypassPatch } from './helpers/prerender-page-patches.ts';

// Realms that hold the same small site, readable only by their owner:
// - Site names no policy. The tests read what it can open to visitors who
//   aren't signed in.
// - Opened holds the same cards, and its policy holds exactly the rules the
//   dialog proposes for "the home card and the cards it leads to", and two
//   rules someone wrote by hand. One opens a folder of drafts, where a draft
//   links to an author stored outside every opened folder; the other's
//   condition the preview can't judge. The tests read what a visitor who isn't
//   signed in may read under them.
// - Routed holds the site with a field-match route for posts and a card id
//   route for people, and names no policy.
// - Routed Opened holds the same, and its policy holds exactly the rules the
//   dialog proposes for it.
// - Querying holds the site with a home card whose query-backed field names
//   the second author, and its policy lets a visitor read the home card.
// - Getting holds the site with a home card that lists every author with
//   `getCards`, and a third author beside the linked one in `people/`.
//
// The home card links to two posts, each post links to its author, and a
// draft post and a second author are linked from nothing.
const SITE = 'http://127.0.0.1:4444/visitor-site/';
const OPENED = 'http://127.0.0.1:4444/visitor-opened/';
const ROUTED = 'http://127.0.0.1:4444/visitor-routed/';
const ROUTED_OPENED = 'http://127.0.0.1:4444/visitor-routed-opened/';
const QUERYING = 'http://127.0.0.1:4444/visitor-querying/';
const SEARCHING = 'http://127.0.0.1:4444/visitor-searching/';
const SEARCHING_LINKS = 'http://127.0.0.1:4444/visitor-searching-links/';
const GETTING = 'http://127.0.0.1:4444/visitor-getting/';
const OWNER = '@owner:localhost';
// The address the realm server sets on a visitor's request. The realm refuses
// a visitor who isn't signed in when the request has no address.
const VISITOR_HEADERS = { [CLIENT_IP_HEADER]: '192.0.2.10' };

const REALM_POLICY = {
  module: rri('@cardstack/catalog/realm-policy/realm-policy'),
  name: 'RealmPolicy',
};

const AUTHOR_MODULE = `
  import { contains, field, CardDef, Component } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Author extends CardDef {
    @field name = contains(StringField);
    static embedded = class Embedded extends Component<typeof this> {
      <template><@fields.name /></template>
    };
  }
`;

const POST_MODULE = `
  import { contains, field, linksTo, CardDef, Component } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  import { Author } from "./author";
  export class Post extends CardDef {
    @field headline = contains(StringField);
    @field author = linksTo(Author);
    static embedded = class Embedded extends Component<typeof this> {
      <template><h2><@fields.headline /></h2><@fields.author /></template>
    };
  }
`;

const HOME_MODULE = `
  import { contains, field, linksToMany, CardDef, Component } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  import { Post } from "./post";
  export class Home extends CardDef {
    @field headline = contains(StringField);
    @field posts = linksToMany(Post);
    static isolated = class Isolated extends Component<typeof this> {
      <template>
        <h1><@fields.headline /></h1>
        <@fields.posts />
      </template>
    };
  }
`;

// A home card whose query-backed field names an author that nothing links to.
const QUERYING_HOME_MODULE = `
  import { contains, field, linksToMany, CardDef, Component } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  import { Post } from "./post";
  import { Author } from "./author";
  export class Home extends CardDef {
    @field headline = contains(StringField);
    @field posts = linksToMany(Post);
    @field featured = linksToMany(() => Author, {
      query: { filter: { eq: { name: 'Bob' } } },
    });
    static isolated = class Isolated extends Component<typeof this> {
      <template>
        <h1><@fields.headline /></h1>
        <@fields.posts />
      </template>
    };
  }
`;

// A home card whose template runs its own search for the authors, and so
// draws the second author, whom nothing links to. Who asks decides what the
// search returns: the realm's render reads every card, and a visitor reads
// only what the policy opens.
const SEARCHING_HOME_MODULE = `
  import { contains, field, linksToMany, CardDef, Component } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  import { Post } from "./post";
  export class Home extends CardDef {
    @field headline = contains(StringField);
    @field posts = linksToMany(Post);
    static isolated = class Isolated extends Component<typeof this> {
      get query() {
        return {
          filter: {
            'item.on': {
              module: new URL('./author', import.meta.url).href,
              name: 'Author',
            },
          },
          realms: [new URL('./', import.meta.url).href],
        };
      }
      <template>
        <h1><@fields.headline /></h1>
        <@fields.posts />
        {{#if @context.searchResultsComponent}}
          <@context.searchResultsComponent @query={{this.query}} @mode="none" as |results|>
            {{#each results.entries as |entry|}}
              <span class="found">{{entry.id}}</span>
            {{/each}}
          </@context.searchResultsComponent>
        {{/if}}
      </template>
    };
  }
`;

// A home card whose template lists every author with `getCards`: Ada, whom
// its posts link to, and Bob and Carol, whom nothing links to. Carol is
// stored beside Ada in `people/`.
const GETTING_HOME_MODULE = `
  import { contains, field, linksToMany, CardDef, Component } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  import { Post } from "./post";
  export class Home extends CardDef {
    @field headline = contains(StringField);
    @field posts = linksToMany(Post);
    static isolated = class Isolated extends Component<typeof this> {
      authors = this.args.context?.getCards
        ? this.args.context.getCards(
            this,
            () => ({
              filter: {
                type: { module: new URL('./author', import.meta.url).href, name: 'Author' },
              },
            }),
            () => [new URL('./', import.meta.url).href],
          )
        : undefined;
      <template>
        <h1><@fields.headline /></h1>
        <@fields.posts />
        {{#each this.authors.instances as |author|}}
          <span class="found">{{author.id}}</span>
        {{/each}}
      </template>
    };
  }
`;

// A home card whose template runs two searches: one for the author Ada, whom
// the home card's posts link to, and one for the post headlined "Third",
// which nothing links to and which links the author Bob.
const SEARCHING_LINKS_HOME_MODULE = `
  import { contains, field, linksToMany, CardDef, Component } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  import { Post } from "./post";
  export class Home extends CardDef {
    @field headline = contains(StringField);
    @field posts = linksToMany(Post);
    static isolated = class Isolated extends Component<typeof this> {
      get realms() {
        return [new URL('./', import.meta.url).href];
      }
      get authorQuery() {
        return {
          filter: {
            'item.on': { module: new URL('./author', import.meta.url).href, name: 'Author' },
            eq: { 'item.name': 'Ada' },
          },
          realms: this.realms,
        };
      }
      get postQuery() {
        return {
          filter: {
            'item.on': { module: new URL('./post', import.meta.url).href, name: 'Post' },
            eq: { 'item.headline': 'Third' },
          },
          realms: this.realms,
        };
      }
      <template>
        <h1><@fields.headline /></h1>
        <@fields.posts />
        {{#if @context.searchResultsComponent}}
          <@context.searchResultsComponent @query={{this.authorQuery}} @mode="none" as |results|>
            {{#each results.entries as |entry|}}
              <span class="found">{{entry.id}}</span>
            {{/each}}
          </@context.searchResultsComponent>
          <@context.searchResultsComponent @query={{this.postQuery}} @mode="none" as |results|>
            {{#each results.entries as |entry|}}
              <span class="found">{{entry.id}}</span>
            {{/each}}
          </@context.searchResultsComponent>
        {{/if}}
      </template>
    };
  }
`;

function card(
  module: string,
  name: string,
  attributes: Record<string, unknown>,
  relationships: Record<string, { links: { self: string } }> = {},
) {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes,
      relationships,
      meta: { adoptsFrom: { module, name } },
    },
  });
}

function siteFiles(realmJSON: string) {
  return {
    'realm.json': realmJSON,
    'author.gts': AUTHOR_MODULE,
    'post.gts': POST_MODULE,
    'home.gts': HOME_MODULE,
    'index.json': card(
      './home',
      'Home',
      { headline: 'Welcome' },
      {
        'posts.0': { links: { self: './posts/first' } },
        'posts.1': { links: { self: './posts/second' } },
      },
    ),
    'posts/first.json': card(
      '../post',
      'Post',
      { headline: 'First' },
      { author: { links: { self: '../people/ada' } } },
    ),
    'posts/second.json': card(
      '../post',
      'Post',
      { headline: 'Second' },
      { author: { links: { self: '../people/ada' } } },
    ),
    'posts/draft.json': card('../post', 'Post', { headline: 'Draft' }),
    'people/ada.json': card('../author', 'Author', { name: 'Ada' }),
    'secret/bob.json': card('../author', 'Author', { name: 'Bob' }),
  };
}

// The routes of the routed realms: a field-match route that finds a post by
// its headline, and a card id route for the cards under `people/`.
const HOST_ROUTING_RULES = [
  {
    path: '/posts/:headline',
    type: { module: './post', name: 'Post' },
    match: { headline: ':headline' },
  },
  { path: '/people/:id', card: './people/:id' },
];

function routedRealmJSON(name: string, policy?: string) {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes: {
        cardInfo: { name },
        hostRoutingRules: HOST_ROUTING_RULES,
        ...(policy ? { policy } : {}),
      },
      meta: {
        adoptsFrom: {
          module: rri('@cardstack/base/realm-config'),
          name: 'RealmConfig',
        },
      },
    },
  });
}

// The dialog writes each grant once for a visitor who isn't signed in and once
// with no condition, for a signed-in user.
function grant(operation: 'read' | 'query' | 'readSource') {
  return [{ operation, where: ANONYMOUS_VISITOR }, { operation }];
}

// The rules the dialog proposes for "the home card and the cards it leads
// to" in a realm holding the site.
function linkedRules(realmURL: string): VisitorAccessRule[] {
  let source = VISITOR_RULE_SOURCE;
  return [
    {
      targetType: { module: `${realmURL}author`, name: 'Author' },
      paths: ['people/'],
      grants: grant('read'),
      source,
    },
    {
      targetType: { module: `${realmURL}home`, name: 'Home' },
      paths: ['index.json'],
      grants: grant('read'),
      source,
    },
    {
      targetType: { module: `${realmURL}post`, name: 'Post' },
      paths: ['posts/'],
      grants: grant('read'),
      source,
    },
    {
      targetType: TS_FILE_DEF,
      paths: ['author.gts', 'home.gts', 'post.gts'],
      grants: grant('readSource'),
      source,
    },
  ];
}

// The rules the dialog proposes in a realm holding the routed site: the
// field-match route's type can be searched, and the card id route's folder
// is opened whatever its cards' types.
function routedRules(realmURL: string): VisitorAccessRule[] {
  let source = VISITOR_RULE_SOURCE;
  return [
    {
      targetType: { module: `${realmURL}author`, name: 'Author' },
      paths: ['people/'],
      grants: grant('read'),
      source,
    },
    {
      targetType: { module: `${realmURL}home`, name: 'Home' },
      paths: ['index.json'],
      grants: grant('read'),
      source,
    },
    {
      targetType: { module: `${realmURL}post`, name: 'Post' },
      paths: ['posts/'],
      grants: [...grant('read'), ...grant('query')],
      source,
    },
    {
      targetType: { module: '@cardstack/base/card-api', name: 'CardDef' },
      paths: ['people/'],
      grants: grant('read'),
      source,
    },
    {
      targetType: TS_FILE_DEF,
      paths: ['author.gts', 'home.gts', 'post.gts'],
      grants: grant('readSource'),
      source,
    },
  ];
}

// Rules someone wrote by hand in Opened's policy, which carry no source: one
// opens the drafts folder, and one's condition names a visitor who isn't
// signed in in a way the preview doesn't judge.
function handWrittenRules(realmURL: string) {
  return [
    {
      targetType: { module: `${realmURL}post`, name: 'Post' },
      paths: ['drafts/'],
      grants: [{ operation: 'read', where: ANONYMOUS_VISITOR }],
    },
    {
      targetType: { module: `${realmURL}author`, name: 'Author' },
      paths: ['people/'],
      grants: [{ operation: 'read', where: 'actor() != "anonymous"' }],
    },
  ];
}

function policyJSON(rules: unknown[]) {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes: { rules },
      meta: { adoptsFrom: REALM_POLICY },
    },
  });
}

module(basename(import.meta.filename), function (hooks) {
  let realms: Realm[] = [];
  let server: Server;

  setupCatalogTestSubset(hooks);

  // The host checks that a search goes to the realm server it was configured
  // with, and these realms are served from a test origin. The patch has to be
  // in place before the realms first index, so a home card's search runs.
  let pagePatch: { restore: () => Promise<void> } | undefined;
  hooks.before(function () {
    pagePatch = installRealmServerAssertOwnRealmServerBypassPatch();
  });
  hooks.after(async function () {
    await pagePatch?.restore();
  });

  function realm(url: string): Realm {
    return realms.find((candidate) => candidate.url === url)!;
  }

  async function start({
    dbAdapter,
    publisher,
    runner,
  }: {
    dbAdapter: PgAdapter;
    publisher: QueuePublisher;
    runner: QueueRunner;
  }) {
    let ownerOnly: RealmPermissions = {
      [OWNER]: ['read', 'write', 'realm-owner'],
    };
    let result = await runTestRealmServerWithRealms({
      virtualNetwork: createVirtualNetwork(),
      realmsRootPath: join(dirSync().name, 'realm_server_1'),
      realms: [
        {
          realmURL: new URL(SITE),
          fileSystem: siteFiles(realmConfigCardJSON({ name: 'Site' })),
          permissions: { ...ownerOnly },
        },
        {
          realmURL: new URL(OPENED),
          fileSystem: {
            ...siteFiles(
              realmConfigCardJSON({
                name: 'Opened',
                policy: `${OPENED}policy`,
              }),
            ),
            'drafts/wip.json': card(
              '../post',
              'Post',
              { headline: 'Work in progress' },
              { author: { links: { self: '../secret/bob' } } },
            ),
            'policy.json': policyJSON([
              ...linkedRules(OPENED),
              ...handWrittenRules(OPENED),
            ]),
          },
          permissions: { ...ownerOnly },
        },
        {
          realmURL: new URL(ROUTED),
          fileSystem: siteFiles(routedRealmJSON('Routed')),
          permissions: { ...ownerOnly },
        },
        {
          realmURL: new URL(ROUTED_OPENED),
          fileSystem: {
            ...siteFiles(
              routedRealmJSON('Routed Opened', `${ROUTED_OPENED}policy`),
            ),
            'policy.json': policyJSON(routedRules(ROUTED_OPENED)),
          },
          permissions: { ...ownerOnly },
        },
        {
          realmURL: new URL(SEARCHING),
          fileSystem: {
            ...siteFiles(realmConfigCardJSON({ name: 'Searching' })),
            'home.gts': SEARCHING_HOME_MODULE,
          },
          permissions: { ...ownerOnly },
        },
        {
          realmURL: new URL(SEARCHING_LINKS),
          fileSystem: {
            ...siteFiles(realmConfigCardJSON({ name: 'Searching Links' })),
            'home.gts': SEARCHING_LINKS_HOME_MODULE,
            'drafts/third.json': card(
              '../post',
              'Post',
              { headline: 'Third' },
              { author: { links: { self: '../secret/bob' } } },
            ),
          },
          permissions: { ...ownerOnly },
        },
        {
          realmURL: new URL(GETTING),
          fileSystem: {
            ...siteFiles(realmConfigCardJSON({ name: 'Getting' })),
            'home.gts': GETTING_HOME_MODULE,
            'people/carol.json': card('../author', 'Author', { name: 'Carol' }),
          },
          permissions: { ...ownerOnly },
        },
        {
          realmURL: new URL(QUERYING),
          fileSystem: {
            ...siteFiles(
              realmConfigCardJSON({
                name: 'Querying',
                policy: `${QUERYING}policy`,
              }),
            ),
            'home.gts': QUERYING_HOME_MODULE,
            'policy.json': policyJSON([
              {
                targetType: { module: `${QUERYING}home`, name: 'Home' },
                paths: ['index.json'],
                grants: [{ operation: 'read', where: ANONYMOUS_VISITOR }],
              },
            ]),
          },
          permissions: { ...ownerOnly },
        },
      ],
      dbAdapter,
      publisher,
      runner,
      matrixURL,
    });
    server = result.testRealmHttpServer;
    realms = result.realms;
  }

  async function stop() {
    for (let each of realms) {
      each.__testOnlyClearCaches();
      each.unsubscribe();
    }
    await closeServer(server);
    resetCatalogRealms();
  }

  let templateDatabase = setupTestDatabaseTemplate(hooks, {
    key: import.meta.filename,
    build: async (args) => {
      await start(args);
      return stop;
    },
  });

  let db: PgAdapter;
  setupDB(hooks, {
    templateDatabase,
    beforeEach: async (dbAdapter, publisher, runner) => {
      db = dbAdapter;
      await start({ dbAdapter, publisher, runner });
    },
    afterEach: stop,
  });

  test('a realm with no policy is reported as closed, with no policy card', async function (assert) {
    let report = await visitorAccess(realm(SITE), db);

    assert.strictEqual(report.homeCardId, `${SITE}index`);
    assert.false(report.everyoneCanRead);
    assert.strictEqual(report.policyCard, undefined);
    assert.false(report.policyCardInRealm);
  });

  test('"the home card and the cards it leads to" opens the linked cards by type and folder, and their code', async function (assert) {
    let report = await visitorAccess(realm(SITE), db);
    let linked = report.options.linked!;

    assert.deepEqual(linked.rules, linkedRules(SITE));
    assert.deepEqual(
      linked.preview.opened.map(({ id }) => id),
      [
        `${SITE}index`,
        `${SITE}people/ada`,
        `${SITE}posts/draft`,
        `${SITE}posts/first`,
        `${SITE}posts/second`,
      ],
      'the linked cards are opened, and so is a card stored beside them',
    );
    assert.deepEqual(
      linked.preview.private.map(({ id }) => id),
      [`${SITE}secret/bob`],
      'a card of an opened type in another folder stays private',
    );
    assert.deepEqual(linked.preview.refusedLinks, []);
    assert.deepEqual(
      linked.foundTypes,
      [],
      'an author reached through a post counts as linked, not found',
    );
    assert.false(linked.preview.truncated);
    assert.strictEqual(linked.preview.unjudgedGrants, 0);
  });

  test('a field-match route is opened to searches, and the cards the routes serve are walked', async function (assert) {
    let report = await visitorAccess(realm(ROUTED), db);
    let linked = report.options.linked!;

    assert.deepEqual(linked.rules, routedRules(ROUTED));
    assert.deepEqual(
      linked.preview.opened.map(({ id }) => id),
      [
        `${ROUTED}index`,
        `${ROUTED}people/ada`,
        `${ROUTED}posts/draft`,
        `${ROUTED}posts/first`,
        `${ROUTED}posts/second`,
      ],
    );
  });

  test('under the proposed rules, a visitor can search the type a field-match route serves', async function (assert) {
    let post = { module: rri(`${ROUTED_OPENED}post`), name: 'Post' };
    let { search } = visitorHostRouteLookups({
      realm: realm(ROUTED_OPENED),
      visitorHeaders: VISITOR_HEADERS,
    });
    let found = await search({
      type: post,
      filter: { on: post, eq: { headline: 'First' } },
      linkFields: [],
    });
    assert.deepEqual(
      found.map(({ cardHref }) => cardHref),
      [`${ROUTED_OPENED}posts/first`],
      'the route finds its post',
    );
  });

  test('a realm whose policy holds the proposed rules lets a visitor read the linked cards and nothing else', async function (assert) {
    let opened = realm(OPENED);

    let check = await checkAnonymousHomePage(opened);
    assert.true(
      check.anonymousCanView,
      `the home page passes the check (${JSON.stringify(check)})`,
    );

    let read = (path: string) =>
      anonymousStatus(opened, `${OPENED}${path}`, SupportedMimeType.CardJson);
    assert.strictEqual(await read('posts/first'), 200, 'a linked post');
    assert.strictEqual(await read('people/ada'), 200, 'its author');
    assert.notStrictEqual(
      await read('secret/bob'),
      200,
      'an author stored outside the opened folders',
    );

    // A signed-in user who isn't a member of the realm sees what a visitor
    // who isn't signed in sees.
    let signedInRead = async (path: string) => {
      let response = await opened.handle(
        new Request(`${OPENED}${path}`, {
          headers: {
            Accept: SupportedMimeType.CardJson,
            Authorization: `Bearer ${createJWT(opened, '@stranger:localhost')}`,
          },
        }),
      );
      response?.nodeStream?.destroy();
      await response?.body?.cancel().catch(() => undefined);
      return response?.status;
    };
    assert.strictEqual(
      await signedInRead('posts/first'),
      200,
      'a signed-in user reads a linked post',
    );
    assert.notStrictEqual(
      await signedInRead('secret/bob'),
      200,
      'but not an author stored outside the opened folders',
    );

    let report = await visitorAccess(opened, db);
    assert.strictEqual(report.policyCard, `${OPENED}policy`);
    assert.true(report.policyCardInRealm);
    assert.false(
      report.options.linked!.preview.opened.some(
        ({ id }) => id === `${OPENED}policy`,
      ),
      'the policy card is not counted among the cards',
    );
    assert.false(
      report.options.linked!.preview.private.some(
        ({ id }) => id === `${OPENED}policy`,
      ),
      'nor among the private ones',
    );
  });

  test('a card a visitor may read leaves out the cards it links to that they may not read, which the preview counts as private', async function (assert) {
    let opened = realm(OPENED);

    let response = await opened.handle(
      new Request(`${OPENED}drafts/wip`, {
        headers: { ...VISITOR_HEADERS, Accept: SupportedMimeType.CardJson },
      }),
    );
    assert.strictEqual(response?.status, 200, 'the hand-opened draft');
    let doc = JSON.parse(await response!.text()) as {
      included?: { id: string }[];
    };
    assert.false(
      (doc.included ?? []).some(({ id }) => id === `${OPENED}secret/bob`),
      'its author, whom a visitor may not read, is left out',
    );
    assert.notStrictEqual(
      await anonymousStatus(
        opened,
        `${OPENED}secret/bob`,
        SupportedMimeType.CardJson,
      ),
      200,
      'the author can not be read on its own',
    );

    let preview = (await visitorAccess(opened, db)).options.linked!.preview;
    let openedIds = preview.opened.map(({ id }) => id);
    assert.true(
      openedIds.includes(`${OPENED}drafts/wip`),
      'the hand-written rule is judged with the proposed ones',
    );
    assert.false(
      openedIds.includes(`${OPENED}secret/bob`),
      'a linked card a visitor may not read is not seen',
    );
    assert.true(
      preview.private.some(({ id }) => id === `${OPENED}secret/bob`),
      'it is counted as private',
    );
    assert.deepEqual(preview.refusedLinks, [
      { from: `${OPENED}drafts/wip`, to: `${OPENED}secret/bob` },
    ]);
    assert.strictEqual(
      preview.unjudgedGrants,
      1,
      'the grant whose condition the preview does not judge is counted',
    );
  });

  test("a search in the home card's template lists the types it finds, and opens one only when it is chosen", async function (assert) {
    let searching = realm(SEARCHING);
    await settlePrerenderHtmlJobs(db, SEARCHING, { timeout: 120_000 });
    // Render the home card again now that every author has its HTML, so the
    // search shows Bob from his HTML and the render loads no author, as on a
    // running site.
    await searching.write(
      'index.json',
      card(
        './home',
        'Home',
        { headline: 'Welcome back' },
        {
          'posts.0': { links: { self: './posts/first' } },
          'posts.1': { links: { self: './posts/second' } },
        },
      ),
    );
    await settlePrerenderHtmlJobs(db, SEARCHING, { timeout: 120_000 });
    let home = await prerenderedHtmlRowFor(db, `${SEARCHING}index.json`);
    let html = home?.isolated_html ?? '';
    assert.true(
      html.includes('Welcome back'),
      `the home card rendered again: ${html}`,
    );
    assert.true(
      html.includes(`${SEARCHING}secret/bob`),
      `the render drew the author the search found: ${html}`,
    );
    assert.true(
      (
        (home?.diagnostics as { templateSearchResults?: string[] } | null)
          ?.templateSearchResults ?? []
      ).some((id) => id.endsWith('secret/bob')),
      'the row records the author the search returned',
    );
    let author = { module: rri(`${SEARCHING}author`), name: 'Author' };
    let authorRule = (linked: { rules: VisitorAccessRule[] }) =>
      linked.rules.find(({ targetType }) => targetType.name === 'Author');

    let linked = (await visitorAccess(searching, db)).options.linked!;
    assert.deepEqual(
      linked.foundTypes,
      [
        {
          targetType: author,
          included: false,
          // Author declares no title.
          cards: [{ id: `${SEARCHING}secret/bob`, title: 'Untitled Card' }],
          count: 1,
          paths: ['secret/'],
        },
      ],
      'only the author nothing links to is listed, and not chosen',
    );
    assert.deepEqual(
      linked.preview.private.map(({ id }) => id),
      [`${SEARCHING}secret/bob`],
      'an author found only by the search stays private',
    );
    assert.deepEqual(
      authorRule(linked),
      {
        targetType: author,
        paths: ['people/'],
        grants: [...grant('read'), ...grant('query')],
        source: VISITOR_RULE_SOURCE,
      },
      'the linked author is opened to searches too, so the search shows a visitor the author it may read',
    );

    let chosen = (
      await visitorAccess(searching, db, [`${SEARCHING}author/Author`])
    ).options.linked!;
    assert.true(chosen.foundTypes[0]?.included, 'the author type is chosen');
    assert.deepEqual(chosen.preview.private, []);
    assert.deepEqual(
      authorRule(chosen),
      {
        targetType: author,
        paths: ['people/', 'secret/'],
        grants: [...grant('read'), ...grant('query')],
        source: VISITOR_RULE_SOURCE,
      },
      'the chosen type can be read and searched where its cards are stored',
    );
    assert.deepEqual(
      chosen.rules.find(({ targetType }) => targetType.name === 'Post')?.grants,
      grant('read'),
      'a type reached only by links is not opened to searches',
    );

    await searching.write('policy.json', policyJSON(linked.rules));
    await searching.write(
      'realm.json',
      realmConfigCardJSON({ name: 'Searching', policy: `${SEARCHING}policy` }),
    );
    let savedUnchosen = (await visitorAccess(searching, db)).options.linked!;
    assert.false(
      savedUnchosen.foundTypes[0]?.included,
      "a type the saved rules open to searches only where its found cards aren't stays unchosen",
    );
    assert.deepEqual(savedUnchosen.rules, linked.rules);

    await searching.write('policy.json', policyJSON(chosen.rules));
    let saved = (await visitorAccess(searching, db)).options.linked!;
    assert.true(
      saved.foundTypes[0]?.included,
      'a type the saved rules open to searches stays chosen',
    );
    assert.deepEqual(saved.rules, chosen.rules);
  });

  test('a card a found card links to is opened with it, and is not listed as found', async function (assert) {
    let searchingLinks = realm(SEARCHING_LINKS);
    await settlePrerenderHtmlJobs(db, SEARCHING_LINKS, { timeout: 120_000 });
    let home = await prerenderedHtmlRowFor(db, `${SEARCHING_LINKS}index.json`);
    let searched =
      (home?.diagnostics as { templateSearchResults?: string[] } | null)
        ?.templateSearchResults ?? [];
    assert.true(
      searched.some((id) => id.endsWith('drafts/third')),
      `the row records the post the search returned: ${searched}`,
    );
    let bob = `${SEARCHING_LINKS}secret/bob`;
    let third = `${SEARCHING_LINKS}drafts/third`;
    let rule = (linked: { rules: VisitorAccessRule[] }, name: string) =>
      linked.rules.find(({ targetType }) => targetType.name === name);

    let linked = (await visitorAccess(searchingLinks, db)).options.linked!;
    assert.deepEqual(
      linked.foundTypes.map(({ targetType, cards, paths }) => ({
        name: targetType.name,
        ids: cards.map(({ id }) => id),
        paths,
      })),
      [{ name: 'Post', ids: [third], paths: ['drafts/'] }],
      'only the post the search found is listed, not the author it links to',
    );
    let privateIds = linked.preview.private.map(({ id }) => id);
    assert.true(privateIds.includes(third), 'the unchosen post stays private');
    assert.true(
      privateIds.includes(bob),
      'so does the author only the unchosen post links to',
    );
    assert.deepEqual(rule(linked, 'Author')?.paths, ['people/']);

    let chosen = (
      await visitorAccess(searchingLinks, db, [`${SEARCHING_LINKS}post/Post`])
    ).options.linked!;
    assert.true(chosen.foundTypes[0]?.included, 'the post type is chosen');
    let openedIds = chosen.preview.opened.map(({ id }) => id);
    assert.true(openedIds.includes(third), 'the chosen post is opened');
    assert.true(
      openedIds.includes(bob),
      'and the author it links to is opened with it',
    );
    assert.deepEqual(rule(chosen, 'Author')?.paths, ['people/', 'secret/']);
    assert.deepEqual(
      rule(chosen, 'Post'),
      {
        targetType: { module: `${SEARCHING_LINKS}post`, name: 'Post' },
        paths: ['drafts/', 'posts/'],
        grants: [...grant('read'), ...grant('query')],
        source: VISITOR_RULE_SOURCE,
      },
      'the chosen type can be read and searched where its cards are stored',
    );
  });

  test('a search whose results are all linked keeps its type open to searches, and lists nothing', async function (assert) {
    let searchingLinks = realm(SEARCHING_LINKS);
    await settlePrerenderHtmlJobs(db, SEARCHING_LINKS, { timeout: 120_000 });
    let home = await prerenderedHtmlRowFor(db, `${SEARCHING_LINKS}index.json`);
    let searched =
      (home?.diagnostics as { templateSearchResults?: string[] } | null)
        ?.templateSearchResults ?? [];
    assert.true(
      searched.some((id) => id.endsWith('people/ada')),
      `the row records the author the search returned: ${searched}`,
    );

    let linked = (await visitorAccess(searchingLinks, db)).options.linked!;
    assert.false(
      linked.foundTypes.some(({ targetType }) => targetType.name === 'Author'),
      'a type whose search results are all linked gets no choice',
    );
    assert.deepEqual(
      linked.rules.find(({ targetType }) => targetType.name === 'Author'),
      {
        targetType: { module: `${SEARCHING_LINKS}author`, name: 'Author' },
        paths: ['people/'],
        grants: [...grant('read'), ...grant('query')],
        source: VISITOR_RULE_SOURCE,
      },
      'its type is opened to searches, so the search shows a visitor the linked author',
    );
  });

  test('a card getCards lists is found, and a found card in a folder the linked cards open is shown with no choice', async function (assert) {
    let getting = realm(GETTING);
    await settlePrerenderHtmlJobs(db, GETTING, { timeout: 120_000 });
    let home = await prerenderedHtmlRowFor(db, `${GETTING}index.json`);
    let searched =
      (home?.diagnostics as { templateSearchResults?: string[] } | null)
        ?.templateSearchResults ?? [];
    assert.true(
      searched.some((id) => id.endsWith('secret/bob')),
      `the row records the authors getCards returned: ${searched}`,
    );
    let summary = (types: VisitorAccessFoundType[]) =>
      types.map(({ targetType, cards, paths }) => ({
        name: targetType.name,
        ids: cards.map(({ id }) => id),
        paths,
      }));
    let authorRule = (linked: { rules: VisitorAccessRule[] }) =>
      linked.rules.find(({ targetType }) => targetType.name === 'Author');

    let linked = (await visitorAccess(getting, db)).options.linked!;
    assert.deepEqual(
      summary(linked.foundTypes),
      [{ name: 'Author', ids: [`${GETTING}secret/bob`], paths: ['secret/'] }],
      "only the author outside the linked authors' folder is a choice",
    );
    assert.deepEqual(
      summary(linked.foundInOpenFolders),
      [{ name: 'Author', ids: [`${GETTING}people/carol`], paths: ['people/'] }],
      "the author in the linked authors' folder is listed as shown anyway",
    );
    assert.deepEqual(authorRule(linked)?.paths, ['people/']);
    assert.true(
      linked.preview.private.some(({ id }) => id === `${GETTING}secret/bob`),
      'the unchosen author stays private',
    );

    // Saving the unchosen proposal leaves the type unchosen.
    await getting.write('policy.json', policyJSON(linked.rules));
    await getting.write(
      'realm.json',
      realmConfigCardJSON({ name: 'Getting', policy: `${GETTING}policy` }),
    );
    let saved = (await visitorAccess(getting, db)).options.linked!;
    assert.false(
      saved.foundTypes[0]?.included,
      'a folder opened for the linked authors does not choose the type',
    );
    assert.deepEqual(saved.rules, linked.rules);
  });

  test("a card a visitor may read answers its query-backed fields with what the visitor's own search finds, and the proposed rules open what they name", async function (assert) {
    let querying = realm(QUERYING);

    let response = await querying.handle(
      new Request(`${QUERYING}index`, {
        headers: { ...VISITOR_HEADERS, Accept: SupportedMimeType.CardJson },
      }),
    );
    assert.strictEqual(response?.status, 200, 'the home card');
    let doc = JSON.parse(await response!.text()) as {
      included?: { id: string }[];
    };
    let sent = (doc.included ?? []).map(({ id }) => id);
    assert.false(
      sent.includes(`${QUERYING}secret/bob`),
      "the author its query-backed field names isn't sent, since a visitor's search doesn't find it",
    );

    let linked = (await visitorAccess(querying, db)).options.linked!;
    let privateIds = linked.preview.private.map(({ id }) => id);
    assert.deepEqual(
      sent.filter((id) => privateIds.includes(id)),
      [],
      'no card the read sends is listed as private',
    );
    assert.true(
      linked.preview.opened.some(({ id }) => id === `${QUERYING}secret/bob`),
      'the author is listed as seen',
    );
    assert.true(
      linked.rules.some(
        ({ targetType, paths }) =>
          targetType.name === 'Author' && paths.includes('secret/'),
      ),
      'the proposed rules open the author where it is stored',
    );
  });
});
