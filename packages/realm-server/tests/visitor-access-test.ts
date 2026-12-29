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
import {
  ANONYMOUS_VISITOR,
  VISITOR_RULE_SOURCE,
  type VisitorAccessRule,
} from '@cardstack/runtime-common/visitor-rules';
import type { PgAdapter } from '@cardstack/postgres';
import { resetCatalogRealms } from '../handlers/handle-fetch-catalog-realms.ts';
import {
  anonymousStatus,
  checkAnonymousHomePage,
} from '../lib/anonymous-home-page.ts';
import {
  FILE_DEF,
  TS_FILE_DEF,
  proposeVisitorAccess,
  visitorAccess,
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
// - Site names no policy. The tests read which of its cards the wizard makes
//   public, and with which rules.
// - Opened holds a policy with two rules someone wrote by hand and the
//   wizard's own. One opens the second post to signed-in users only; the other
//   opens a folder of drafts to everyone. The tests read what a visitor may
//   read under them.
// - Routed holds the site with a field-match route for posts and a card id
//   route for people, and its policy opens the second post to signed-in users
//   only, beside the wizard's rules.
// - Querying holds the site with a home card whose query-backed field names
//   the second author, and a policy like Routed's.
// - Searching holds the site with a home card whose template lists the authors
//   with `getCards` and the notes with the search results component, and names
//   no policy.
//
// The home card links to two posts. Each post links to its author, and the
// second post shows a photo. Linked from nothing are a second author, a draft
// post in the posts' folder, one in a folder below it, and a note whose type
// descends from the posts'. In Opened the second post's author is the second
// author, so only a post visitors can't see leads to him.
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

// A rule someone wrote by hand, which carries no source: the second post is
// for signed-in users.
function signedInOnly(realmURL: string) {
  return {
    targetType: { module: `${realmURL}post`, name: 'Post' },
    paths: ['posts/second.json'],
    grants: [{ operation: 'read' }],
  };
}

// Another, which opens the drafts folder to everyone.
const DRAFTS_RULE = {
  targetType: { module: './post', name: 'Post' },
  paths: ['drafts/'],
  grants: [{ operation: 'read', where: ANONYMOUS_VISITOR }],
};

// The rules the wizard proposes in Opened.
const OPENED_RULES = [
  rule(
    CARD_DEF,
    ['index.json', 'people/ada.json', 'posts/first.json'],
    grant('read'),
  ),
  rule(TS_FILE_DEF, MODULES, grant('readSource')),
];

// The rules the wizard proposes in Routed, where a visitor also comes to every
// post by its route. The route finds its post with a search, so the posts can
// be searched.
const ROUTED_POSTS = [
  'posts/draft.json',
  'posts/first.json',
  'posts/later/idea.json',
  'posts/note.json',
];
const ROUTED_RULES = [
  rule(
    CARD_DEF,
    ['index.json', 'people/ada.json', ...ROUTED_POSTS],
    grant('read'),
  ),
  rule(CARD_DEF, ROUTED_POSTS, grant('query')),
  rule(TS_FILE_DEF, MODULES, grant('readSource')),
];

// The rules the wizard proposes in Querying: the home card's query-backed
// field finds the author with a search.
const QUERYING_RULES = [
  rule(
    CARD_DEF,
    ['index.json', 'people/ada.json', 'posts/first.json', 'secret/bob.json'],
    grant('read'),
  ),
  rule(CARD_DEF, ['secret/bob.json'], grant('query')),
  rule(TS_FILE_DEF, MODULES, grant('readSource')),
];

function refusalOf(answer: object | { refused: string }): string | undefined {
  return 'refused' in answer ? answer.refused : undefined;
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
            'posts/second.json': card(
              '../post',
              'Post',
              { headline: 'Second' },
              {
                author: { links: { self: '../secret/bob' } },
                photo: { links: { self: '../photos/second.svg' } },
              },
            ),
            'policy.json': policyJSON([
              signedInOnly(OPENED),
              DRAFTS_RULE,
              ...OPENED_RULES,
            ]),
          },
          permissions: { ...ownerOnly },
        },
        {
          realmURL: new URL(ROUTED),
          fileSystem: {
            ...siteFiles(routedRealmJSON('Routed', `${ROUTED}policy`)),
            'policy.json': policyJSON([signedInOnly(ROUTED), ...ROUTED_RULES]),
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
              signedInOnly(QUERYING),
              ...QUERYING_RULES,
            ]),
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

  async function reportOf(realmURL: string) {
    let report = await visitorAccess(realm(realmURL), db);
    if ('refused' in report) {
      throw new Error(report.refused);
    }
    return report;
  }

  // The paths of the cards the report lists with `access`.
  async function cardsWith(
    realmURL: string,
    access: 'public' | 'policy' | 'private',
  ) {
    return (await reportOf(realmURL)).cards
      .filter((each) => each.access === access)
      .map(({ id }) => id.slice(realmURL.length));
  }

  // The rules proposed for the cards the report lists as public.
  async function proposedRules(realmURL: string) {
    return await proposeVisitorAccess(
      realm(realmURL),
      db,
      (await cardsWith(realmURL, 'public')).map((path) => `${realmURL}${path}`),
    );
  }

  // Replaces the hand-written rules of Opened's policy.
  async function writeOpenedPolicy(rules: unknown[]) {
    await realm(OPENED).write('policy.json', policyJSON(rules));
  }

  test('with no policy, the home card and every card it leads to are to be made public, and the rest stay private', async function (assert) {
    let report = await reportOf(SITE);

    assert.strictEqual(report.homeCardId, `${SITE}index`);
    assert.false(report.everyoneCanRead);
    assert.strictEqual(report.policyCard, undefined);
    assert.false(report.policyCardInRealm);
    assert.deepEqual(
      Object.fromEntries(
        report.cards.map(({ id, access }) => [id.slice(SITE.length), access]),
      ),
      {
        index: 'public',
        'people/ada': 'public',
        'posts/draft': 'private',
        'posts/first': 'public',
        'posts/later/idea': 'private',
        'posts/note': 'private',
        'posts/second': 'public',
        'secret/bob': 'private',
      },
    );
    assert.true(
      report.cards.every(({ isPublic }) => !isPublic),
      'nothing is public yet',
    );
    assert.deepEqual(report.files, ['photos/second.svg']);
    assert.false(report.truncated);
    assert.false(report.isSaved);
    assert.strictEqual(
      report.cards.find(({ id }) => id === `${SITE}posts/first`)?.typeName,
      'Post',
    );
  });

  test('the proposed rules name each public card and what it needs by its own file', async function (assert) {
    assert.deepEqual(await proposedRules(SITE), {
      rules: [
        rule(
          CARD_DEF,
          [
            'index.json',
            'people/ada.json',
            'posts/first.json',
            'posts/second.json',
          ],
          grant('read'),
        ),
        rule(TS_FILE_DEF, MODULES, grant('readSource')),
        rule(FILE_DEF, ['photos/second.svg'], grant('readSource')),
      ],
    });
  });

  test('a card a rule someone wrote covers is left to it, with its photo and what only it leads to', async function (assert) {
    assert.deepEqual(await cardsWith(OPENED, 'policy'), [
      'drafts/wip',
      'posts/second',
    ]);
    assert.true(
      (await cardsWith(OPENED, 'private')).includes('secret/bob'),
      'the author only the second post leads to stays private',
    );
    assert.deepEqual((await reportOf(OPENED)).files, []);
    assert.deepEqual(await proposedRules(OPENED), { rules: OPENED_RULES });
  });

  test('a card a route or a page finds with a search can be searched', async function (assert) {
    assert.deepEqual(await proposedRules(ROUTED), { rules: ROUTED_RULES });
    assert.deepEqual(await proposedRules(QUERYING), { rules: QUERYING_RULES });
  });

  test('no rules are proposed when the cards to make public are not the ones listed', async function (assert) {
    for (let paths of [
      ['index'],
      ['index', 'people/ada', 'posts/first', 'posts/second', 'secret/bob'],
    ]) {
      let proposal = await proposeVisitorAccess(
        realm(SITE),
        db,
        paths.map((path) => `${SITE}${path}`),
      );
      assert.true(
        refusalOf(proposal)?.includes('have changed'),
        paths.join(', '),
      );
    }
  });

  test('a rule covers a card whatever it allows, however it names the type, and never the home card', async function (assert) {
    for (let grants of [
      [{ operation: 'read', where: 'actor() == "@friend:localhost"' }],
      [{ operation: 'read', where: { bxl: 'actor() != "anonymous"' } }],
      [{ operation: 'update' }],
      [],
    ]) {
      await writeOpenedPolicy([
        { targetType: { module: './post', name: 'Post' }, paths: [], grants },
      ]);
      assert.deepEqual(
        await cardsWith(OPENED, 'public'),
        ['index'],
        JSON.stringify(grants),
      );
    }

    await writeOpenedPolicy([
      { targetType: CARD_DEF, grants: [{ operation: 'read' }] },
    ]);
    assert.deepEqual(await cardsWith(OPENED, 'public'), ['index']);
    assert.deepEqual(await cardsWith(OPENED, 'private'), []);
  });

  test('a rule whose type or path can’t be read covers all it could mean, and a blank one nothing', async function (assert) {
    await writeOpenedPolicy([
      { targetType: null, paths: ['posts/'], grants: [] },
      {
        targetType: { module: './author', name: 'Author' },
        paths: ['people/*'],
        grants: [],
      },
      { targetType: null, paths: [], grants: [] },
    ]);
    assert.deepEqual(await cardsWith(OPENED, 'public'), ['index']);
    assert.deepEqual(await cardsWith(OPENED, 'private'), ['drafts/wip']);
  });

  test('a file another rule covers is not made public with the card that shows it', async function (assert) {
    await writeOpenedPolicy([
      {
        targetType: FILE_DEF,
        paths: ['photos/'],
        grants: [{ operation: 'readSource' }],
      },
    ]);
    assert.true((await cardsWith(OPENED, 'public')).includes('posts/second'));
    assert.deepEqual((await reportOf(OPENED)).files, []);
  });

  test('a wizard rule someone changed is theirs, and covers its cards', async function (assert) {
    let [cards, modules] = OPENED_RULES;
    let edited = {
      ...cards,
      paths: ['posts/first.json'],
      grants: [
        {
          operation: 'read',
          where: ANONYMOUS_VISITOR,
          rateLimitRequests: '5',
        },
      ],
    };
    await writeOpenedPolicy([edited, modules]);

    let first = (await reportOf(OPENED)).cards.find(
      ({ id }) => id === `${OPENED}posts/first`,
    )!;
    assert.strictEqual(first.access, 'policy');
    assert.true(first.isPublic, 'the changed rule still opens it');
    assert.true(
      (await cardsWith(OPENED, 'public')).includes('people/ada'),
      'the walk goes on from a card visitors can see',
    );
  });

  test('the wizard’s rules are saved only while they are exactly the ones it would write', async function (assert) {
    assert.true((await reportOf(OPENED)).isSaved);

    await realm(OPENED).write(
      'index.json',
      card(
        './home',
        'Home',
        { headline: 'Welcome' },
        {
          'posts.0': { links: { self: './posts/first' } },
          'posts.1': { links: { self: './posts/second' } },
          'posts.2': { links: { self: './posts/draft' } },
        },
      ),
    );
    // The links a page shows are recorded when it is next rendered.
    await settlePrerenderHtmlJobs(db, OPENED, { timeout: 120_000 });
    assert.false(
      (await reportOf(OPENED)).isSaved,
      'the home card leads to one more card',
    );
  });

  test('a wizard rule that opens a folder doesn’t count as saved', async function (assert) {
    let [cards, modules] = OPENED_RULES;
    await writeOpenedPolicy([
      signedInOnly(OPENED),
      { ...cards, paths: ['index.json', 'people/', 'posts/'] },
      modules,
    ]);

    let report = await reportOf(OPENED);
    assert.false(report.isSaved);
    let draft = report.cards.find(({ id }) => id === `${OPENED}posts/draft`);
    assert.true(draft?.isPublic, 'the folder opens a draft now');
    assert.strictEqual(draft?.access, 'private', 'a save makes it private');
  });

  test('a policy card that can’t be read stops the wizard', async function (assert) {
    await query(db, [
      `DELETE FROM boxel_index WHERE url =`,
      param(`${OPENED}policy.json`),
    ]);
    let report = await visitorAccess(realm(OPENED), db);
    assert.true(refusalOf(report)?.includes(`${OPENED}policy`));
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

  test('a card left to signed-in users is refused to a visitor, and so is its photo', async function (assert) {
    assert.notStrictEqual(await visitorRead(OPENED, 'posts/second'), 200);
    assert.strictEqual(await strangerRead(OPENED, 'posts/second'), 200);
    assert.notStrictEqual(
      await visitorRead(OPENED, 'photos/second.svg', SupportedMimeType.All),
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

    let report = await reportOf(OPENED);
    let added = report.cards.find(({ id }) => id === `${OPENED}posts/new`);
    assert.false(added?.isPublic, 'the report lists it as private');
    assert.strictEqual(added?.access, 'private');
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
      sent.includes(`${QUERYING}posts/second`),
      'a linked post for signed-in users is left out',
    );
  });

  test('a card a search in the home card’s template returns is made public with it, and can be searched', async function (assert) {
    await settlePrerenderHtmlJobs(db, SEARCHING, { timeout: 120_000 });

    assert.deepEqual(
      await cardsWith(SEARCHING, 'private'),
      ['posts/draft', 'posts/later/idea'],
      'an author only getCards lists and a note only the search results component lists are public, and a card no search returns is not',
    );

    let proposal = await proposedRules(SEARCHING);
    assert.deepEqual(
      'rules' in proposal
        ? proposal.rules.filter(({ grants }) =>
            grants.some(({ operation }) => operation === 'query'),
          )
        : proposal,
      [
        rule(
          CARD_DEF,
          ['people/ada.json', 'posts/note.json', 'secret/bob.json'],
          grant('query'),
        ),
      ],
      'only the cards the searches return can be searched',
    );

    assert.false((await reportOf(SEARCHING)).truncated);
    await query(db, [
      `UPDATE prerendered_html SET diagnostics = diagnostics || '{"templateSearchResultsTruncated": true}'::jsonb WHERE url =`,
      param(`${SEARCHING}index.json`),
    ]);
    assert.true(
      (await reportOf(SEARCHING)).truncated,
      'a search that returned more than was recorded is reported',
    );
  });

  test('the report says when a page of the site is still to be rendered', async function (assert) {
    let forget = async (path: string) =>
      await query(db, [
        `DELETE FROM prerendered_html WHERE url =`,
        param(`${SITE}${path}`),
      ]);
    await settlePrerenderHtmlJobs(db, SITE, { timeout: 120_000 });
    assert.false((await reportOf(SITE)).isRendering, 'all are rendered');

    await forget('posts/draft.json');
    assert.false(
      (await reportOf(SITE)).isRendering,
      'a card the site doesn’t lead to isn’t waited for',
    );

    // A home card indexed again since its render shows what the render did not.
    await query(db, [
      `UPDATE boxel_index SET generation = generation + 1 WHERE type = 'instance' AND url =`,
      param(`${SITE}index.json`),
    ]);
    assert.true((await reportOf(SITE)).isRendering, 'the render is older');

    await forget('index.json');
    assert.true((await reportOf(SITE)).isRendering, 'there is no render');
  });

  test('a site that leads to more than 500 cards makes 500 public, and says there are more', async function (assert) {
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

    let report = await reportOf(SITE);
    assert.true(report.truncated);
    let extras = report.cards.filter(({ id }) => id.includes('/extra-'));
    assert.strictEqual(extras.length, extra, 'every card is listed');
    assert.strictEqual((await cardsWith(SITE, 'public')).length, 500);
    assert.true('rules' in (await proposedRules(SITE)));
  });

  test('the report says which cards are public now', async function (assert) {
    let report = await reportOf(OPENED);

    assert.strictEqual(report.policyCard, `${OPENED}policy`);
    assert.true(report.policyCardInRealm);
    assert.deepEqual(
      report.cards
        .filter(({ isPublic }) => isPublic)
        .map(({ id }) => id.slice(OPENED.length)),
      ['drafts/wip', 'index', 'people/ada', 'posts/first'],
    );
    assert.false(
      report.cards.some(({ id }) => id === `${OPENED}policy`),
      'the policy card is not listed',
    );
  });
});
