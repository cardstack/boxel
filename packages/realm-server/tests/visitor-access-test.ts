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
import { visitorAccess } from '../lib/visitor-access.ts';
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

// Two realms that hold the same small site, readable only by their owner. Site
// names no policy. Opened holds a policy with the wizard's own rules, and one
// someone wrote by hand that opens the second post to signed-in users.
//
// The home card links to two posts, a photo and a document, and a query-backed
// field of it finds an author. The first post links to another author, and a
// draft is linked from nothing.
const SITE = 'http://127.0.0.1:4444/visitor-site/';
const OPENED = 'http://127.0.0.1:4444/visitor-opened/';
const OWNER = '@owner:localhost';

const REALM_POLICY = {
  module: rri('@cardstack/catalog/realm-policy/realm-policy'),
  name: 'RealmPolicy',
};

const AUTHOR_MODULE = `
  import { contains, field, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Author extends CardDef {
    @field name = contains(StringField);
  }
`;

const POST_MODULE = `
  import { contains, field, linksTo, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  import { Author } from "./author";
  export class Post extends CardDef {
    @field headline = contains(StringField);
    @field author = linksTo(Author);
    @field cardTitle = contains(StringField, {
      computeVia: function (this: Post) {
        return this.headline;
      },
    });
  }
`;

const NOTE_MODULE = `
  import { contains, field, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Note extends CardDef {
    @field text = contains(StringField);
  }
`;

const HOME_MODULE = `
  import { contains, field, linksTo, linksToMany, CardDef, Component, FileDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  import ImageDef from "@cardstack/base/image-file-def";
  import { Author } from "./author";
  import { Post } from "./post";
  export class Home extends CardDef {
    @field headline = contains(StringField);
    @field posts = linksToMany(Post);
    @field photo = linksTo(ImageDef);
    @field terms = linksTo(FileDef);
    @field featured = linksToMany(() => Author, {
      query: { filter: { eq: { name: 'Bob' } } },
    });
    static isolated = class Isolated extends Component<typeof this> {
      <template>
        <h1><@fields.headline /></h1>
        <@fields.photo />
        <@fields.posts />
      </template>
    };
  }
`;

const PHOTO = `<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><rect width="2" height="2" /></svg>`;

function card(
  module: string,
  name: string,
  attributes: Record<string, unknown>,
  links: Record<string, string> = {},
) {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes,
      relationships: Object.fromEntries(
        Object.entries(links).map(([field, self]) => [
          field,
          { links: { self } },
        ]),
      ),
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
        'posts.0': './posts/first',
        'posts.1': './posts/second',
        photo: './photos/hero.svg',
        terms: './terms.md',
      },
    ),
    'photos/hero.svg': PHOTO,
    'terms.md': '# Terms\n',
    'posts/first.json': card(
      '../post',
      'Post',
      { headline: 'First' },
      { author: '../people/ada' },
    ),
    'posts/second.json': card('../post', 'Post', { headline: 'Second' }),
    'posts/draft.json': card('../post', 'Post', { headline: 'Draft' }),
    'people/ada.json': card('../author', 'Author', { name: 'Ada' }),
    'people/bob.json': card('../author', 'Author', { name: 'Bob' }),
  };
}

function rule(
  module: string,
  name: string,
  paths: string[],
  operation: 'read' | 'readSource',
): VisitorAccessRule {
  return {
    targetType: { module, name },
    paths,
    // Once for a visitor who isn't signed in, and once for a signed-in user.
    grants: [{ operation, where: ANONYMOUS_VISITOR }, { operation }],
    source: VISITOR_RULE_SOURCE,
  };
}

// The rules that open a realm's home card and its code, and with them its photo.
function homeAndCode(realmURL: string) {
  return [
    rule(`${realmURL}home`, 'Home', ['index.json'], 'read'),
    rule(
      '@cardstack/base/ts-file-def',
      'TsFileDef',
      ['author.gts', 'home.gts', 'post.gts'],
      'readSource',
    ),
  ];
}
function homePageRules(realmURL: string) {
  return [
    ...homeAndCode(realmURL),
    rule(
      '@cardstack/base/card-api',
      'ImageDef',
      ['photos/hero.svg'],
      'readSource',
    ),
  ];
}

const POST = { module: './post', name: 'Post' };

// The second post is for signed-in users.
const SIGNED_IN_ONLY = {
  targetType: POST,
  paths: ['posts/second.json'],
  grants: [{ operation: 'read' }],
};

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
            'policy.json': policyJSON([
              SIGNED_IN_ONLY,
              ...homePageRules(OPENED),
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

  // The status a visitor who isn't signed in gets for a card or file.
  function visitorRead(path: string, accept?: string) {
    return anonymousStatus(
      realm(OPENED),
      `${OPENED}${path}`,
      accept ?? SupportedMimeType.CardJson,
    );
  }

  // The status a signed-in user who isn't a member of the realm gets.
  async function strangerRead(path: string) {
    let response = await realm(OPENED).handle(
      new Request(`${OPENED}${path}`, {
        headers: {
          Accept: SupportedMimeType.CardJson,
          Authorization: `Bearer ${createJWT(realm(OPENED), '@stranger:localhost')}`,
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

  // The titles of the cards the report warns about in Opened, under a policy
  // with these rules.
  async function hiddenUnder(rules: unknown[]) {
    await realm(OPENED).write('policy.json', policyJSON(rules));
    return (await reportOf(OPENED)).hiddenCards.map(({ title }) => title);
  }

  test('with no policy, the rules open the home page alone, and what it shows is hidden', async function (assert) {
    let report = await reportOf(SITE);

    assert.strictEqual(report.policyCard, undefined);
    assert.false(report.policyCardInRealm);
    assert.deepEqual(report.homePageRules, homePageRules(SITE));
    assert.deepEqual(
      report.hiddenCards
        .map(({ id, title }) => [id.slice(SITE.length), title])
        .sort(),
      [
        ['people/bob', 'Untitled Card'],
        ['posts/first', 'First'],
        ['posts/second', 'Second'],
        ['terms.md', 'terms.md'],
      ],
      'what it links to and what its query field finds, but not the photo the rules open or a link of a linked card',
    );
    assert.strictEqual(report.hiddenCardCount, 4);
  });

  test('a linked card a policy rule names is not listed as hidden', async function (assert) {
    let report = await reportOf(OPENED);
    assert.strictEqual(report.policyCard, `${OPENED}policy`);
    assert.true(report.policyCardInRealm);
    assert.deepEqual(report.hiddenCards.map(({ title }) => title).sort(), [
      'First',
      'Untitled Card',
      'terms.md',
    ]);
    assert.deepEqual(
      report.homePageRules,
      homePageRules(OPENED),
      'the wizard proposes its own rules again',
    );
  });

  test('a default home page shows every card, so each one no rule names is hidden', async function (assert) {
    for (let [module, name] of [
      ['@cardstack/base/workspace', 'Workspace'],
      ['@cardstack/base/cards-grid', 'CardsGrid'],
    ]) {
      await realm(OPENED).write('index.json', card(module, name, {}));
      let { hiddenCards, hiddenCardCount } = await reportOf(OPENED);
      assert.deepEqual(
        hiddenCards.map(({ id }) => id.slice(OPENED.length)),
        ['people/ada', 'people/bob', 'posts/draft', 'posts/first'],
        `${name}: not the page itself, the realm’s settings, its policy or the post a rule names`,
      );
      assert.strictEqual(hiddenCardCount, 4);
    }
  });

  test('under the rules, a visitor sees the home page and its photo, and nothing it links to', async function (assert) {
    let check = await checkAnonymousHomePage(realm(OPENED));
    assert.true(check.anonymousCanView, JSON.stringify(check));
    assert.strictEqual(
      await visitorRead('photos/hero.svg', SupportedMimeType.All),
      200,
    );
    for (let path of ['posts/first', 'posts/second', 'posts/draft']) {
      assert.notStrictEqual(await visitorRead(path), 200, path);
    }
    assert.notStrictEqual(
      await visitorRead('terms.md', SupportedMimeType.All),
      200,
    );
  });

  test('the home page’s rules don’t warn about the code of other cards', async function (assert) {
    // A card whose code the home page doesn't load, so no rule opens it.
    await realm(OPENED).write('note.gts', NOTE_MODULE);
    await realm(OPENED).write(
      'notes/one.json',
      card('../note', 'Note', { text: 'One' }),
    );
    let { homePageRules: proposed } = await reportOf(OPENED);
    await realm(OPENED).write('policy.json', policyJSON(proposed));
    let issues = (await realm(OPENED).getCompiledPolicy())?.issues ?? [];
    assert.deepEqual(
      issues.filter(({ code }) => code === 'module-not-granted'),
      [],
    );
  });

  test('a rule for signed-in users holds for a card the home page links to', async function (assert) {
    assert.strictEqual(await strangerRead('index'), 200);
    assert.strictEqual(await strangerRead('posts/second'), 200);
    assert.notStrictEqual(await strangerRead('posts/first'), 200);
  });

  test('a rule names a card whatever it allows, and more when its type or path can’t be read', async function (assert) {
    let cases: [object, string[], string][] = [
      [
        { targetType: POST },
        ['Untitled Card', 'terms.md'],
        'a rule that allows nothing',
      ],
      [
        { targetType: null, paths: ['posts/'] },
        ['Untitled Card', 'terms.md'],
        'any type',
      ],
      [
        { targetType: POST, paths: ['a/*'] },
        ['Untitled Card', 'terms.md'],
        'any path',
      ],
      [
        { targetType: null, paths: [] },
        ['First', 'Second', 'Untitled Card', 'terms.md'],
        'a blank rule names nothing',
      ],
    ];
    for (let [rule, hidden, why] of cases) {
      assert.deepEqual(
        (await hiddenUnder([{ ...rule, grants: [] }])).sort(),
        hidden,
        why,
      );
    }
  });

  test('a photo another rule names is left to that rule', async function (assert) {
    await hiddenUnder([
      {
        targetType: { module: '@cardstack/base/card-api', name: 'FileDef' },
        paths: ['photos/'],
        grants: [{ operation: 'readSource' }],
      },
    ]);
    assert.deepEqual(
      (await reportOf(OPENED)).homePageRules,
      homeAndCode(OPENED),
    );
  });

  test('a workspace everyone can read hides nothing', async function (assert) {
    await query(db, [
      `INSERT INTO realm_user_permissions (realm_url, username, read, write, realm_owner) VALUES (`,
      param(SITE),
      `, '*', true, false, false)`,
    ]);
    assert.deepEqual((await reportOf(SITE)).hiddenCards, []);
  });

  test('a policy card that can’t be read is refused', async function (assert) {
    await query(db, [
      `DELETE FROM boxel_index WHERE url =`,
      param(`${OPENED}policy.json`),
    ]);
    let report = await visitorAccess(realm(OPENED), db);
    assert.deepEqual(Object.keys(report), ['refused']);
  });
});
