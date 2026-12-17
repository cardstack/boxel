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
import type { PgAdapter } from '@cardstack/postgres';
import { resetCatalogRealms } from '../handlers/handle-fetch-catalog-realms.ts';
import {
  anonymousStatus,
  checkAnonymousHomePage,
} from '../lib/anonymous-home-page.ts';
import {
  ANONYMOUS_VISITOR,
  TS_FILE_DEF,
  visitorAccess,
  type VisitorAccessRule,
} from '../lib/visitor-access.ts';
import type { RealmHttpServer as Server } from '../server.ts';
import {
  closeServer,
  createVirtualNetwork,
  matrixURL,
  realmConfigCardJSON,
  runTestRealmServerWithRealms,
  setupDB,
  setupTestDatabaseTemplate,
} from './helpers/index.ts';
import { setupCatalogTestSubset } from './helpers/catalog-test-subset.ts';

// Two realms that hold the same small site, readable only by their owner:
// - Site names no policy. The tests read what it can open to visitors who
//   aren't signed in.
// - Opened holds the same cards, and its policy holds exactly the rules the
//   dialog proposes for "the home card and the cards it leads to". The tests
//   read what a visitor who isn't signed in may read under them.
//
// The home card links to two posts, each post links to its author, and a
// draft post and a second author are linked from nothing.
const SITE = 'http://127.0.0.1:4444/visitor-site/';
const OPENED = 'http://127.0.0.1:4444/visitor-opened/';
const OWNER = '@owner:localhost';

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

// The rules the dialog proposes for "the home card and the cards it leads
// to" in a realm holding the site.
function linkedRules(realmURL: string): VisitorAccessRule[] {
  let grant = (operation: 'read' | 'readSource') => [
    { operation, where: ANONYMOUS_VISITOR },
  ];
  return [
    {
      targetType: { module: `${realmURL}author`, name: 'Author' },
      paths: ['people/'],
      grants: grant('read'),
    },
    {
      targetType: { module: `${realmURL}home`, name: 'Home' },
      paths: ['index.json'],
      grants: grant('read'),
    },
    {
      targetType: { module: `${realmURL}post`, name: 'Post' },
      paths: ['posts/'],
      grants: grant('read'),
    },
    {
      targetType: TS_FILE_DEF,
      paths: ['author.gts', 'home.gts', 'post.gts'],
      grants: grant('readSource'),
    },
  ];
}

module(basename(import.meta.filename), function (hooks) {
  let realms: Realm[] = [];
  let server: Server;

  setupCatalogTestSubset(hooks);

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
            'policy.json': JSON.stringify({
              data: {
                type: 'card',
                attributes: { rules: linkedRules(OPENED) },
                meta: { adoptsFrom: REALM_POLICY },
              },
            }),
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
    assert.false(linked.preview.truncated);
  });

  test('"only the home card" opens the home card by its own file, and says which links stay closed', async function (assert) {
    let report = await visitorAccess(realm(SITE), db);
    let home = report.options.home!;

    let cardRules = home.rules.filter(
      ({ grants }) => grants[0].operation === 'read',
    );
    assert.deepEqual(cardRules, [
      {
        targetType: { module: `${SITE}home`, name: 'Home' },
        paths: ['index.json'],
        grants: [{ operation: 'read', where: ANONYMOUS_VISITOR }],
      },
    ]);
    assert.true(
      home.rules.some(
        ({ targetType, paths }) =>
          targetType.name === TS_FILE_DEF.name && paths.includes('home.gts'),
      ),
      "the home card's module is opened",
    );
    assert.deepEqual(
      home.preview.opened.map(({ id }) => id),
      [`${SITE}index`],
    );
    assert.strictEqual(home.preview.privateCount, 5);
    assert.deepEqual(
      home.preview.refusedLinks.map(({ to }) => to).sort(),
      [`${SITE}posts/first`, `${SITE}posts/second`],
      "the home card's links to the posts are named as refused",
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
});
