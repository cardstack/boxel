import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename, join } from 'path';
import { dirSync } from 'tmp';
import {
  SupportedMimeType,
  param,
  query,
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
  FILE_DEF,
  TS_FILE_DEF,
  VISITOR_RULE_SOURCE,
  proposeVisitorAccess,
  visitorAccess,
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
import { settlePrerenderHtmlJobs } from './helpers/indexing.ts';
import { installRealmServerAssertOwnRealmServerBypassPatch } from './helpers/prerender-page-patches.ts';

// Realms that hold the same small site, readable only by their owner:
// - Site names no policy. The tests read its cards and the rules the wizard
//   proposes for a choice of them.
// - Opened holds the same cards, and its policy holds exactly the rules the
//   wizard proposes when the owner makes the home card, the first post and its
//   author public and the second post visible to signed-in users, and two
//   rules someone wrote by hand. One opens a folder of drafts; the other's
//   condition the report can't judge. The tests read what a visitor may read
//   under them.
// - Routed holds the site with a field-match route for posts and a card id
//   route for people, and its policy holds the rules the wizard proposes for
//   the home card and the first post.
// - Querying holds the site with a home card whose query-backed field names
//   the second author, and its policy holds the rules the wizard proposes for
//   the home card and that author.
// - Searching holds the site with a home card whose template lists the authors
//   with `getCards` and the notes with the search results component, and names
//   no policy.
//
// The home card links to two posts. Each post links to its author, and the
// second post shows a photo. Linked from nothing are a second author, a draft
// post in the posts' folder, one in a folder below it, and a note whose type
// descends from the posts'. The home card's file is named by its own rule in
// each, so a card the choice leaves out is one a rule must not open.
const SITE = 'http://127.0.0.1:4444/visitor-site/';
const OPENED = 'http://127.0.0.1:4444/visitor-opened/';
const ROUTED = 'http://127.0.0.1:4444/visitor-routed/';
const QUERYING = 'http://127.0.0.1:4444/visitor-querying/';
const SEARCHING = 'http://127.0.0.1:4444/visitor-searching/';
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
  import ImageDef from "@cardstack/base/image-file-def";
  import { Author } from "./author";
  export class Post extends CardDef {
    @field headline = contains(StringField);
    @field author = linksTo(Author);
    @field photo = linksTo(ImageDef);
    static embedded = class Embedded extends Component<typeof this> {
      <template>
        <h2><@fields.headline /></h2>
        <@fields.author />
        <@fields.photo />
      </template>
    };
  }
  export class Note extends Post {}
`;

const PHOTO = `<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><rect width="2" height="2" /></svg>`;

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

// A home card whose template runs two searches, one through each way a
// template has: `getCards` for the authors, and the search results component
// for the notes.
const SEARCHING_HOME_MODULE = `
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
      get notes() {
        return {
          filter: {
            'item.on': { module: new URL('./post', import.meta.url).href, name: 'Note' },
          },
          realms: [new URL('./', import.meta.url).href],
        };
      }
      <template>
        <h1><@fields.headline /></h1>
        <@fields.posts />
        {{#each this.authors.instances as |author|}}
          <span>{{author.id}}</span>
        {{/each}}
        {{#if @context.searchResultsComponent}}
          <@context.searchResultsComponent @query={{this.notes}} @mode="none" as |results|>
            {{#each results.entries as |entry|}}
              <span>{{entry.id}}</span>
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
      {
        author: { links: { self: '../people/ada' } },
        photo: { links: { self: '../photos/second.svg' } },
      },
    ),
    'photos/second.svg': PHOTO,
    'posts/draft.json': card('../post', 'Post', { headline: 'Draft' }),
    'posts/later/idea.json': card('../../post', 'Post', { headline: 'Idea' }),
    'posts/note.json': card('../post', 'Note', { headline: 'Private note' }),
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

function routedRealmJSON(name: string, policy: string) {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes: {
        cardInfo: { name },
        hostRoutingRules: HOST_ROUTING_RULES,
        policy,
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

const CARD_DEF = { module: '@cardstack/base/card-api', name: 'CardDef' };
const MODULES = ['author.gts', 'home.gts', 'post.gts'];

function rule(
  targetType: VisitorAccessRule['targetType'],
  paths: string[],
  grants: VisitorAccessRule['grants'],
): VisitorAccessRule {
  return { targetType, paths, grants, source: VISITOR_RULE_SOURCE };
}

// The rules the wizard proposes in Opened.
const OPENED_RULES = [
  rule(
    CARD_DEF,
    ['index.json', 'people/ada.json', 'posts/first.json'],
    grant('read'),
  ),
  rule(TS_FILE_DEF, MODULES, grant('readSource')),
  rule(CARD_DEF, ['posts/second.json'], [{ operation: 'read' }]),
  rule(FILE_DEF, ['photos/second.svg'], [{ operation: 'readSource' }]),
];

// The rules the wizard proposes in Routed: the field-match route finds its
// post with a search, so the post can be searched.
const ROUTED_RULES = [
  rule(CARD_DEF, ['index.json', 'posts/first.json'], grant('read')),
  rule(CARD_DEF, ['posts/first.json'], grant('query')),
  rule(TS_FILE_DEF, MODULES, grant('readSource')),
];

// The rules the wizard proposes in Querying: the home card's query-backed
// field finds the author with a search.
const QUERYING_RULES = [
  rule(CARD_DEF, ['index.json', 'secret/bob.json'], grant('read')),
  rule(CARD_DEF, ['secret/bob.json'], grant('query')),
  rule(TS_FILE_DEF, MODULES, grant('readSource')),
];

// Rules someone wrote by hand in Opened's policy, which carry no source: one
// opens the drafts folder, and one's condition names a visitor who isn't
// signed in in a way the report doesn't judge.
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

  // A rendered page searches only a realm its own server lists. The patch is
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
              ...OPENED_RULES,
              ...handWrittenRules(OPENED),
            ]),
          },
          permissions: { ...ownerOnly },
        },
        {
          realmURL: new URL(ROUTED),
          fileSystem: {
            ...siteFiles(routedRealmJSON('Routed', `${ROUTED}policy`)),
            'policy.json': policyJSON(ROUTED_RULES),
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
            'policy.json': policyJSON(QUERYING_RULES),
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

  // The status a visitor who isn't signed in gets for a card or file.
  function visitorRead(realmURL: string, path: string, accept?: string) {
    return anonymousStatus(
      realm(realmURL),
      `${realmURL}${path}`,
      accept ?? SupportedMimeType.CardJson,
    );
  }

  // The status a signed-in user who isn't a member of the realm gets.
  async function strangerRead(
    realmURL: string,
    path: string,
    accept: string = SupportedMimeType.CardJson,
  ) {
    let response = await realm(realmURL).handle(
      new Request(`${realmURL}${path}`, {
        headers: {
          Accept: accept,
          Authorization: `Bearer ${createJWT(realm(realmURL), '@stranger:localhost')}`,
        },
      }),
    );
    response?.nodeStream?.destroy();
    await response?.body?.cancel().catch(() => undefined);
    return response?.status;
  }

  async function rulesFor(
    realmURL: string,
    choice: { public: string[]; signedIn?: string[] },
  ) {
    let ids = (paths: string[] = []) => paths.map((p) => `${realmURL}${p}`);
    return await proposeVisitorAccess(realm(realmURL), db, {
      public: ids(choice.public),
      signedIn: ids(choice.signedIn),
    });
  }

  test('a realm with no policy lists every card as private, with how a visitor would reach it', async function (assert) {
    let report = await visitorAccess(realm(SITE), db);

    assert.strictEqual(report.homeCardId, `${SITE}index`);
    assert.false(report.everyoneCanRead);
    assert.strictEqual(report.policyCard, undefined);
    assert.false(report.policyCardInRealm);
    assert.deepEqual(
      Object.fromEntries(
        report.cards.map(({ id, reachedBy }) => [
          id.slice(SITE.length),
          reachedBy,
        ]),
      ),
      {
        index: 'home',
        'people/ada': 'link',
        'posts/draft': undefined,
        'posts/first': 'link',
        'posts/later/idea': undefined,
        'posts/note': undefined,
        'posts/second': 'link',
        'secret/bob': undefined,
      },
    );
    assert.true(report.cards.every(({ isPublic }) => !isPublic));
    assert.false(report.truncated);

    let first = report.cards.find(({ id }) => id === `${SITE}posts/first`)!;
    assert.strictEqual(first.typeName, 'Post');
    assert.true(
      first.excerpt?.includes('First'),
      `the excerpt holds the card's text (${first.excerpt})`,
    );
    assert.false(
      first.excerpt?.includes('Ada'),
      'and leaves out the text of the cards it links to',
    );
  });

  test('with nothing chosen, only the home card is opened, with its code and no file of a card left private', async function (assert) {
    assert.deepEqual(await rulesFor(SITE, { public: [] }), {
      rules: [
        rule(CARD_DEF, ['index.json'], grant('read')),
        rule(TS_FILE_DEF, MODULES, grant('readSource')),
      ],
    });
  });

  test('the proposed rules name each chosen card and what it needs by its own file, for its own audience', async function (assert) {
    assert.deepEqual(
      await rulesFor(OPENED, {
        public: ['posts/first', 'people/ada'],
        signedIn: ['posts/second'],
      }),
      { rules: OPENED_RULES },
    );
  });

  test('a chosen card a route or a page finds with a search can be searched', async function (assert) {
    assert.deepEqual(await rulesFor(ROUTED, { public: ['posts/first'] }), {
      rules: ROUTED_RULES,
    });
    assert.deepEqual(await rulesFor(QUERYING, { public: ['secret/bob'] }), {
      rules: QUERYING_RULES,
    });
  });

  test('a card that is not in the realm is refused', async function (assert) {
    assert.deepEqual(await rulesFor(SITE, { public: ['posts/gone'] }), {
      refused: `${SITE}posts/gone is not a card in this workspace. Reload the list of cards and choose again.`,
    });
  });

  test('under the proposed rules, a visitor reads the public cards and nothing else', async function (assert) {
    let check = await checkAnonymousHomePage(realm(OPENED));
    assert.true(
      check.anonymousCanView,
      `the home page passes the check (${JSON.stringify(check)})`,
    );
    for (let path of ['index', 'posts/first', 'people/ada']) {
      assert.strictEqual(await visitorRead(OPENED, path), 200, path);
      assert.strictEqual(await strangerRead(OPENED, path), 200, path);
    }
    for (let path of [
      'posts/draft',
      'posts/later/idea',
      'posts/note',
      'secret/bob',
    ]) {
      assert.notStrictEqual(await visitorRead(OPENED, path), 200, path);
      assert.notStrictEqual(await strangerRead(OPENED, path), 200, path);
    }
  });

  test('a card opened to signed-in users is refused to a visitor, and so is its photo', async function (assert) {
    assert.notStrictEqual(await visitorRead(OPENED, 'posts/second'), 200);
    assert.strictEqual(await strangerRead(OPENED, 'posts/second'), 200);
    let photo = 'photos/second.svg';
    assert.notStrictEqual(
      await visitorRead(OPENED, photo, SupportedMimeType.All),
      200,
    );
    assert.strictEqual(
      await strangerRead(OPENED, photo, SupportedMimeType.All),
      200,
    );
  });

  test('a card added next to a public card stays private', async function (assert) {
    let opened = realm(OPENED);
    await opened.write(
      'posts/new.json',
      card('../post', 'Post', { headline: 'New' }),
    );
    assert.notStrictEqual(await visitorRead(OPENED, 'posts/new'), 200);

    let report = await visitorAccess(opened, db);
    let added = report.cards.find(({ id }) => id === `${OPENED}posts/new`);
    assert.false(added?.isPublic, 'the report lists it as private');
  });

  test('a visitor finds a public post by its route, and not a private one', async function (assert) {
    let post = { module: rri(`${ROUTED}post`), name: 'Post' };
    let { search } = visitorHostRouteLookups({
      realm: realm(ROUTED),
      visitorHeaders: VISITOR_HEADERS,
    });
    let find = async (headline: string) =>
      (
        await search({
          type: post,
          filter: { on: post, eq: { headline } },
          linkFields: [],
        })
      ).map(({ cardHref }) => cardHref);
    assert.deepEqual(await find('First'), [`${ROUTED}posts/first`]);
    assert.deepEqual(await find('Second'), []);
  });

  test("a public card's query-backed field shows a visitor the public card it finds", async function (assert) {
    let response = await realm(QUERYING).handle(
      new Request(`${QUERYING}index`, {
        headers: { ...VISITOR_HEADERS, Accept: SupportedMimeType.CardJson },
      }),
    );
    assert.strictEqual(response?.status, 200);
    let doc = JSON.parse(await response!.text()) as {
      included?: { id: string }[];
    };
    let sent = (doc.included ?? []).map(({ id }) => id);
    assert.true(sent.includes(`${QUERYING}secret/bob`), 'the author is sent');
    assert.false(
      sent.includes(`${QUERYING}posts/first`),
      'a linked post nobody chose is left out',
    );

    let report = await visitorAccess(realm(QUERYING), db);
    assert.strictEqual(
      report.cards.find(({ id }) => id === `${QUERYING}secret/bob`)?.reachedBy,
      'search',
    );
  });

  test('a card a search in the home card’s template returns is reached by it, and can be searched once it is public', async function (assert) {
    await settlePrerenderHtmlJobs(db, SEARCHING, { timeout: 120_000 });

    let report = await visitorAccess(realm(SEARCHING), db);
    let reachedBy = Object.fromEntries(
      report.cards.map((each) => [
        each.id.slice(SEARCHING.length),
        each.reachedBy,
      ]),
    );
    assert.strictEqual(
      reachedBy['secret/bob'],
      'search',
      'an author only getCards lists',
    );
    assert.strictEqual(
      reachedBy['posts/note'],
      'search',
      'a note only the search results component lists',
    );
    assert.strictEqual(
      reachedBy['posts/draft'],
      undefined,
      'a card no search returns',
    );

    let proposal = await rulesFor(SEARCHING, { public: ['secret/bob'] });
    assert.deepEqual(
      'rules' in proposal
        ? proposal.rules.filter(({ grants }) =>
            grants.some(({ operation }) => operation === 'query'),
          )
        : proposal,
      [rule(CARD_DEF, ['secret/bob.json'], grant('query'))],
      'only the public card can be searched',
    );
  });

  test('a site that leads to more than 500 cards lists them all, and says it stopped following links', async function (assert) {
    // The cards are index rows copied from the first post, which the home
    // card's row then names.
    let extra = 510;
    await query(db, [
      `INSERT INTO boxel_index
       SELECT (jsonb_populate_record(i, jsonb_build_object(
         'url', replace(i.url, 'posts/first', 'posts/extra-' || n),
         'file_alias', replace(i.file_alias, 'posts/first', 'posts/extra-' || n)
       ))).*
       FROM boxel_index i, generate_series(1,`,
      param(extra),
      `) n WHERE i.type = 'instance' AND i.url =`,
      param(`${SITE}posts/first.json`),
    ]);
    await query(db, [
      `UPDATE boxel_index SET deps = deps || (
         SELECT jsonb_agg(url) FROM boxel_index WHERE realm_url =`,
      param(SITE),
      `AND url LIKE '%/posts/extra-%'
       ) WHERE type = 'instance' AND url =`,
      param(`${SITE}index.json`),
    ]);

    let report = await visitorAccess(realm(SITE), db);
    assert.true(report.truncated);
    let extras = report.cards.filter(({ id }) => id.includes('/extra-'));
    assert.strictEqual(extras.length, extra, 'every card is listed');
    assert.strictEqual(
      report.cards.filter(({ reachedBy }) => reachedBy).length,
      500,
      'the walk reached 500',
    );

    let unreached = extras.find(({ reachedBy }) => !reachedBy)!;
    let proposal = await rulesFor(SITE, {
      public: [unreached.id.slice(SITE.length)],
    });
    assert.deepEqual(
      'rules' in proposal ? proposal.rules[0].paths : proposal,
      ['index.json', `${unreached.id.slice(SITE.length)}.json`],
      'a card past the limit can still be made public',
    );
  });

  test('the report says which cards are public now, and which another rule opens', async function (assert) {
    let report = await visitorAccess(realm(OPENED), db);

    assert.strictEqual(report.policyCard, `${OPENED}policy`);
    assert.true(report.policyCardInRealm);
    let ids = (cards: { id: string }[]) =>
      cards.map(({ id }) => id.slice(OPENED.length));
    assert.deepEqual(ids(report.cards.filter(({ isPublic }) => isPublic)), [
      'drafts/wip',
      'index',
      'people/ada',
      'posts/first',
    ]);
    assert.deepEqual(
      ids(report.cards.filter(({ openedByOtherRule }) => openedByOtherRule)),
      ['drafts/wip'],
    );
    assert.false(
      ids(report.cards).includes('policy'),
      'the policy card is not one to choose',
    );
    assert.strictEqual(
      report.unjudgedGrants,
      1,
      'the grant whose condition the report does not judge is counted',
    );
  });
});
