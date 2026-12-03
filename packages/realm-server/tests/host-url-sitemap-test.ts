import QUnit from 'qunit';
const { module, test } = QUnit;
import supertest from 'supertest';
import type { SuperTest, Test } from 'supertest';
import { basename, join } from 'path';
import { dirSync } from 'tmp';
import { param, query, rri } from '@cardstack/runtime-common';
import type {
  QueuePublisher,
  QueueRunner,
  Realm,
  RealmPermissions,
} from '@cardstack/runtime-common';
import type { PgAdapter } from '@cardstack/postgres';
import { resetCatalogRealms } from '../handlers/handle-fetch-catalog-realms.ts';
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

// The sitemap and robots.txt a host URL serves, from two realms:
// - Site: everyone may read it. A fixed route serves its index card at `/`,
//   an alias serves posts by id at `/p/:id`, a field match serves the
//   published posts at `/posts/:slug`, and a card id template serves the
//   cards under `Person/` at `/people/:id`. It is served at the root of its
//   canonical host, and under a path prefix on another host.
// - Governed: only its owner may read it, and its policy, in the Org realm,
//   opens its Home cards to reads and searches by visitors who aren't signed
//   in, and nothing else. Fixed routes serve a Home card at `/about` and a
//   Secret card at `/secret`, and a card id template serves the cards under
//   `docs/`.
// - Org: only its owner may read it, and it has no policy, so it refuses a
//   visitor's search. A card id template serves its policy cards.
const SITE = 'http://127.0.0.1:4444/sitemap-site/';
const GOVERNED = 'http://127.0.0.1:4444/sitemap-governed/';
const ORG = 'http://127.0.0.1:4444/sitemap-org/';
const GOVERNED_POLICY = `${ORG}policies/governed`;
const OWNER = '@owner:localhost';

const SITE_HOST = 'site.localhost';
const OTHER_HOST = 'other.localhost';
const OTHER_PREFIX = '/blog/';
const GOVERNED_HOST = 'governed.localhost';
const ORG_HOST = 'org.localhost';

const REALM_POLICY = {
  module: rri('@cardstack/catalog/realm-policy/realm-policy'),
  name: 'RealmPolicy',
};

const HOME_MODULE = `
  import { contains, field, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Home extends CardDef {
    @field headline = contains(StringField);
  }
`;

const POST_MODULE = `
  import { contains, field, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Post extends CardDef {
    @field slug = contains(StringField);
    @field status = contains(StringField);
  }
`;

const SECRET_MODULE = `
  import { contains, field, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Secret extends CardDef {
    @field note = contains(StringField);
  }
`;

function card(module: string, name: string, attributes: object) {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes,
      meta: { adoptsFrom: { module, name } },
    },
  });
}

function withRoutes(
  configJSON: string,
  rules: object[],
  relationships: Record<string, string>,
) {
  let doc = JSON.parse(configJSON);
  doc.data.attributes.hostRoutingRules = rules;
  doc.data.relationships = Object.fromEntries(
    Object.entries(relationships).map(([key, self]) => [
      key,
      { links: { self } },
    ]),
  );
  return JSON.stringify(doc);
}

const SITE_CONFIG = withRoutes(
  realmConfigCardJSON({ name: 'Site' }),
  [
    { path: '/' },
    { path: '/p/:id', card: './Post/:id', statusCode: 301 },
    {
      path: '/posts/:slug',
      type: { module: './post', name: 'Post' },
      where: { eq: { status: 'published' } },
      match: { slug: ':slug' },
    },
    { path: '/people/:id', card: './Person/:id' },
  ],
  { 'hostRoutingRules.0.instance': './index' },
);

const GOVERNED_CONFIG = withRoutes(
  realmConfigCardJSON({ name: 'Governed', policy: GOVERNED_POLICY }),
  [
    { path: '/about' },
    { path: '/secret' },
    { path: '/docs/:id', card: './docs/:id' },
  ],
  {
    'hostRoutingRules.0.instance': './about',
    'hostRoutingRules.1.instance': './secret',
  },
);

const ORG_CONFIG = withRoutes(
  realmConfigCardJSON({ name: 'Org' }),
  [{ path: '/policies/:id', card: './policies/:id' }],
  {},
);

// Opens the governed realm's Home cards to reads and searches by visitors who
// aren't signed in.
const GOVERNED_POLICY_CARD = JSON.stringify({
  data: {
    type: 'card',
    attributes: {
      rules: [
        {
          targetType: { module: `${GOVERNED}home`, name: 'Home' },
          grants: [
            { operation: 'read', where: 'actor() == "anonymous"' },
            { operation: 'query', where: 'actor() == "anonymous"' },
          ],
        },
      ],
    },
    meta: { adoptsFrom: REALM_POLICY },
  },
});

function locs(xml: string): string[] {
  return [...xml.matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1]);
}

module(basename(import.meta.filename), function (hooks) {
  let realms: Realm[] = [];
  let server: Server;
  let request: SuperTest<Test>;
  let db: PgAdapter;

  setupCatalogTestSubset(hooks);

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
          fileSystem: {
            'realm.json': SITE_CONFIG,
            'home.gts': HOME_MODULE,
            'post.gts': POST_MODULE,
            'index.json': card('./home', 'Home', { headline: 'Home' }),
            'Post/hello.json': card('../post', 'Post', {
              slug: 'hello-world',
              status: 'published',
            }),
            'Post/draft.json': card('../post', 'Post', {
              slug: 'draft',
              status: 'draft',
            }),
            'Person/robin.json': card('../home', 'Home', {
              headline: 'Robin',
            }),
          },
          permissions: { '*': ['read'], ...ownerOnly },
        },
        {
          realmURL: new URL(GOVERNED),
          fileSystem: {
            'realm.json': GOVERNED_CONFIG,
            'home.gts': HOME_MODULE,
            'secret.gts': SECRET_MODULE,
            'about.json': card('./home', 'Home', { headline: 'About' }),
            'secret.json': card('./secret', 'Secret', { note: 'Secret' }),
            'docs/guide.json': card('../home', 'Home', { headline: 'Guide' }),
            'docs/private.json': card('../secret', 'Secret', {
              note: 'Private',
            }),
          },
          permissions: { ...ownerOnly },
        },
        {
          realmURL: new URL(ORG),
          fileSystem: {
            'realm.json': ORG_CONFIG,
            'policies/governed.json': GOVERNED_POLICY_CARD,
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
    request = supertest(server);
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

  async function realmIdFor(realmURL: string): Promise<string> {
    let rows = (await query(db, [
      `SELECT id FROM realm_registry WHERE url =`,
      param(realmURL),
    ])) as { id: string }[];
    if (rows[0]) {
      return rows[0].id;
    }
    rows = (await query(db, [
      `INSERT INTO realm_registry (url, kind, disk_id, owner_username) VALUES (`,
      param(realmURL),
      `, 'source', `,
      param(`test/${realmURL}`),
      `, 'owner') RETURNING id`,
    ])) as { id: string }[];
    return rows[0].id;
  }

  async function addHostURL(
    realmURL: string,
    host: string,
    pathPrefix: string,
    isCanonical: boolean,
  ) {
    await query(db, [
      `INSERT INTO realm_host_urls (realm_id, kind, host, path_prefix, is_canonical, created_by) VALUES (`,
      param(await realmIdFor(realmURL)),
      `, 'site-name', `,
      param(host),
      `, `,
      param(pathPrefix),
      `, `,
      param(isCanonical),
      `, `,
      param(OWNER),
      `)`,
    ]);
  }

  let templateDatabase = setupTestDatabaseTemplate(hooks, {
    key: import.meta.filename,
    build: async (args) => {
      await start(args);
      return stop;
    },
  });

  setupDB(hooks, {
    templateDatabase,
    beforeEach: async (dbAdapter, publisher, runner) => {
      db = dbAdapter;
      await start({ dbAdapter, publisher, runner });
      await addHostURL(SITE, SITE_HOST, '/', true);
      await addHostURL(SITE, OTHER_HOST, OTHER_PREFIX, false);
      await addHostURL(GOVERNED, GOVERNED_HOST, '/', true);
      await addHostURL(ORG, ORG_HOST, '/', true);
    },
    afterEach: stop,
  });

  function get(path: string, host: string) {
    return request.get(path).set('Host', host).set('Accept', '*/*');
  }

  test('the sitemap lists each routed card once, at its canonical address', async function (assert) {
    let response = await get('/sitemap.xml', SITE_HOST);

    assert.strictEqual(response.status, 200, response.text);
    assert.true(
      /^application\/xml/.test(response.headers['content-type']),
      'it is XML',
    );
    assert.deepEqual(
      locs(response.text),
      [
        `http://${SITE_HOST}/`,
        `http://${SITE_HOST}/posts/hello-world`,
        `http://${SITE_HOST}/people/robin`,
      ],
      'the fixed route, the published post at its field match and not at its alias, and the card id route; the draft, which only the alias serves, is left out',
    );
    assert.true(
      /<url><loc>[^<]*<\/loc><lastmod>\d{4}-\d{2}-\d{2}T[^<]+<\/lastmod><\/url>/.test(
        response.text,
      ),
      'a card listed from a search carries when it last changed',
    );
  });

  test('a sitemap on a host URL that is not canonical lists addresses on the canonical host URL', async function (assert) {
    let response = await get(`${OTHER_PREFIX}sitemap.xml`, OTHER_HOST);

    assert.strictEqual(response.status, 200, response.text);
    assert.deepEqual(locs(response.text), [
      `http://${SITE_HOST}/`,
      `http://${SITE_HOST}/posts/hello-world`,
      `http://${SITE_HOST}/people/robin`,
    ]);
  });

  test('the sitemap leaves out cards a visitor who is not signed in may not read', async function (assert) {
    let response = await get('/sitemap.xml', GOVERNED_HOST);

    assert.strictEqual(response.status, 200, response.text);
    assert.deepEqual(locs(response.text), [
      `http://${GOVERNED_HOST}/about`,
      `http://${GOVERNED_HOST}/docs/guide`,
    ]);
    assert.true(
      /^private\b/.test(response.headers['cache-control']),
      'a realm without public read can list different cards to different visitors',
    );
  });

  test('a realm that refuses a visitor its search lists no cards it would find with one', async function (assert) {
    let response = await get('/sitemap.xml', ORG_HOST);

    assert.strictEqual(response.status, 200, response.text);
    assert.deepEqual(locs(response.text), []);
  });

  test('the sitemap carries an ETag, and a request that names it gets a 304', async function (assert) {
    let first = await get('/sitemap.xml', SITE_HOST);
    let etag = first.headers['etag'];
    assert.ok(etag, 'the sitemap has an ETag');
    assert.true(
      /^public\b/.test(first.headers['cache-control']),
      'a shared cache may keep it',
    );

    let second = await get('/sitemap.xml', SITE_HOST).set(
      'If-None-Match',
      etag,
    );
    assert.strictEqual(second.status, 304);

    let site = realms.find((r) => r.url === SITE)!;
    await site.write(
      'Person/sam.json',
      card('../home', 'Home', { headline: 'Sam' }),
    );
    let third = await get('/sitemap.xml', SITE_HOST).set('If-None-Match', etag);
    assert.strictEqual(third.status, 200, 'a new card changes the ETag');
    assert.true(locs(third.text).includes(`http://${SITE_HOST}/people/sam`));
  });

  test('robots.txt allows every crawler and names the sitemap on the canonical host URL', async function (assert) {
    let response = await get('/robots.txt', SITE_HOST);
    assert.strictEqual(response.status, 200, response.text);
    assert.strictEqual(
      response.text,
      `User-agent: *\nAllow: /\nSitemap: http://${SITE_HOST}/sitemap.xml\n`,
    );

    let other = await get(`${OTHER_PREFIX}robots.txt`, OTHER_HOST);
    assert.strictEqual(other.status, 200, other.text);
    assert.true(
      other.text.includes(`Sitemap: http://${SITE_HOST}/sitemap.xml\n`),
      'a host URL that is not canonical names the canonical sitemap',
    );
  });

  test('a robots.txt the realm holds is served instead', async function (assert) {
    let site = realms.find((r) => r.url === SITE)!;
    let own = 'User-agent: *\nDisallow: /private\n';
    await site.write('robots.txt', own);

    let response = await get('/robots.txt', SITE_HOST);
    assert.strictEqual(response.status, 200, response.text);
    assert.strictEqual(response.text, own);
  });
});
